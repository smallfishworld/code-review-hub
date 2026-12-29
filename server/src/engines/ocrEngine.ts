import { mkdirSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import type { CredentialService } from '../crypto/credentialService.js';
import type { LogService } from '../logs/logService.js';
import { OcrRunner, workCopyDir } from '../tasks/ocrRunner.js';
import { runSvn, SvnError } from '../vcs/svn.js';
import { runGit, gitRemote, gitResolveSha } from '../vcs/git.js';
import {
  buildOcrConfig,
  prepareOcrHomeSvnConfig,
  writeSvnSimpleCredential,
  readSvnSimpleRealms,
  resolveTaskProvider,
  type OcrConfigFile,
  type OcrProviderSettings,
} from '../providers/ocrProviderConfig.js';
import { prepareReviewWorkspace, sampleIdentifiers, validatedNode, vcsOptions } from './reviewWorkspace.js';
export { sampleIdentifiers, validatedNode } from './reviewWorkspace.js';
import { OCR_DEFAULTS, parseOcrConfig, type OcrConfig } from './ocrConfig.js';
import { buildOcrRuleText } from './reviewGuidelines.js';
import { workspaceKey } from '../repos/sourceVersion.js';
import { parseOcrReport } from '../tasks/reportService.js';
import { probeDependency } from '../deps/detector.js';
import { locateCommand } from '../deps/which.js';
import { runCapture } from '../providers/providerTester.js';
import type {
  EngineCapabilities,
  EngineProbe,
  EngineRawResult,
  NormalizedReport,
  PrepareContext,
  PrepareResult,
  ReviewEngine,
  ReviewRequest,
} from './types.js';

/**
 * The `ocr` CLI as the first ReviewEngine adapter (openspec D4).
 *
 * Process plumbing (spawn/kill/timeout/heartbeat) is REUSED from the shipped
 * tasks/ocrRunner.ts (`runOcr` is public); this adapter adds the engine
 * semantics on top:
 * - The checkout and HOME belong to an exclusive workspace slot. HOME holds
 *   task-specific MCP configuration and the slot's SVN authentication cache.
 * - probe() gates runtime features: ocr < 1.13 skips MCP config injection and
 *   `--requirement` memory injection (review continues without them).
 * - prepare() also collects the change set (files + sampled identifiers) as
 *   the retrieval input for project memory.
 * - The engine's concurrency settings (engine.config) become
 *   `--concurrency` / `--llm-max-concurrency`; the latter is skipped on an ocr
 *   build without the flag.
 */

/** Isolated HOME for the ocr child process and any VCS commands it starts. */
export function ocrHomeDir(dataDir: string, repoId: number, sourceVersion = 0, workspaceSlot = 0): string {
  return join(dataDir, 'ocr-home', workspaceKey(repoId, sourceVersion, workspaceSlot));
}

/** Features that require ocr >= 1.13. */
const VERSION_GATED = ['mcp', 'memory'];

/** Compare dotted version strings; missing segments count as 0. */
export function compareVersion(a: string, b: string): number {
  const pa = a.split('.').map((n) => Number(n) || 0);
  const pb = b.split('.').map((n) => Number(n) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

export interface OcrEngineOptions {
  dataDir: string;
  ocrBin?: string;
  taskTimeoutMs?: number;
  logs?: LogService;
}

export class OcrEngine implements ReviewEngine {
  readonly engineId: number;
  readonly name: string;
  readonly capabilities: EngineCapabilities = {
    vcs: ['svn', 'git'],
    revisionMode: 'single',
    fullFileScan: true,
    mcp: 'config-inject',
    memoryInjection: 'requirement',
    resume: false,
    streaming: false,
    minVersion: '1.13.0',
  };

  private degraded: string[] = [];
  private readonly config: OcrConfig;
  private readonly runner: OcrRunner;

  constructor(
    engineId: number,
    name: string,
    config: string,
    private readonly db: Database.Database,
    private readonly credentials: CredentialService,
    private readonly opts: OcrEngineOptions
  ) {
    this.engineId = engineId;
    this.name = name;
    this.config = parseEngineConfig(config, name, opts.logs);
    this.runner = new OcrRunner(db, credentials, {
      dataDir: opts.dataDir,
      ocrBin: opts.ocrBin,
      taskTimeoutMs: opts.taskTimeoutMs,
      logs: opts.logs,
    });
  }

  /** Resolve the ocr binary + version; gate MCP/memory on observed support. */
  async probe(signal?: AbortSignal): Promise<EngineProbe> {
    // Reuse the shipped dependency probe (deps/detector.ts) — it resolves the
    // binary via which() and runs `ocr --version` safely.
    const dep = await probeDependency('ocr', false, 10_000, undefined, signal);
    if (!dep.found || !dep.executable) {
      this.degraded = [];
      return { ok: false, degraded: [], version: dep.version, error: dep.error };
    }
    this.degraded = [];
    const version = dep.version?.match(/(\d+\.\d+\.\d+)/)?.[1] ?? dep.version;
    if (version && compareVersion(version, this.capabilities.minVersion ?? '0.0.0') < 0) {
      this.degraded = [...VERSION_GATED];
    }
    // Runtime capability check: memory injection needs `--background-file`
    // (1.13.x exposes requirement context as --background / --background-file,
    // NOT --requirement). Probe the review help text empirically.
    try {
      const located = await locateCommand('ocr');
      if (located.path) {
        const help = await runCapture(located.path, ['review', '--help'], {
          env: process.env as Record<string, string>,
          timeoutMs: 15_000,
          signal,
        });
        if (!help.output.includes('--background-file')) {
          if (!this.degraded.includes('memory')) this.degraded.push('memory');
        }
        // The request cap is specific to the SVN fork of ocr; on a build
        // without the flag the review would abort on an unknown option.
        if (!help.output.includes('--llm-max-concurrency')) {
          this.degraded.push('llm-concurrency');
        }
        if (!help.output.includes('--effort')) {
          this.degraded.push('effort');
        }
      }
    } catch {
      // help probe failed: keep version-based gating only
    }
    signal?.throwIfAborted();
    return { ok: true, degraded: [...this.degraded], version };
  }

  /** Prepare the working copy at the task node + collect the change set. */
  async prepare(ctx: PrepareContext): Promise<PrepareResult> {
    const { repoId, sourceVersion, workspaceSlot } = ctx.task;
    const workspacePath = workCopyDir(this.opts.dataDir, repoId, sourceVersion, workspaceSlot);
    const home = ocrHomeDir(this.opts.dataDir, repoId, sourceVersion, workspaceSlot);
    // The ocr HOME must exist BEFORE the SVN credential-seeding checkout so
    // svn writes into the store the ocr child will read (see
    // prepareOcrHomeSvnConfig). Git has no HOME dependency.
    prepareOcrHomeSvnConfig(home);
    const homeEnv = { HOME: home, USERPROFILE: home };

    try {
      if (ctx.auth.type === 'svn') {
        this.opts.logs?.info('task', `#${ctx.task.id} 同步 SVN 工作副本到 r${ctx.task.node}…`);
        await prepareReviewWorkspace(ctx, workspacePath, homeEnv);
        // Seed + rewrite the slot's svn credential store in plain format and
        // verify it works BEFORE the review: a wincrypt entry seeded by a
        // different svn build fails mid-review as an auth-prompt hang that
        // burns the whole timeout (observed in production logs). Failing here
        // surfaces the real cause within seconds instead. Seeding is NOT
        // inherited from workspaceInit: each workspace slot has its own HOME,
        // and the seeding checkout may have been skipped (copy already
        // exists), so the entry is forced here with explicit auth flags.
        await this.seedSvnCredentialsPlain(ctx, home, homeEnv);
        await this.verifySvnCredentials(ctx, ctx.auth.url, homeEnv);
      } else {
        this.opts.logs?.info('task', `#${ctx.task.id} 同步 Git 仓库到 ${ctx.task.node.slice(0, 10)}…`);
        await prepareReviewWorkspace(ctx, workspacePath);
      }
    } catch (err) {
      ctx.signal?.throwIfAborted();
      const reason = err instanceof Error ? err.message : String(err);
      this.opts.logs?.error('task', `#${ctx.task.id} 工作副本准备失败: ${reason}`);
      throw new Error(`工作副本准备失败: ${reason}`, { cause: err });
    }

    try {
      return { ...await this.collectChanges(ctx, workspacePath, homeEnv), workspacePath };
    } catch (err) {
      ctx.signal?.throwIfAborted();
      // Memory retrieval input is best-effort: never fail the review over it.
      const reason = err instanceof Error ? err.message : String(err);
      this.opts.logs?.info(
        'task',
        `#${ctx.task.id} 变更文件采集失败（记忆检索降级为全文匹配）: ${reason}`
      );
      return { changedFiles: [], identifiers: [], workspacePath };
    }
  }

  /** Changed files + identifier sampling for the reviewed node. */
  private async collectChanges(
    ctx: PrepareContext,
    wcDir: string,
    homeEnv: Record<string, string>
  ): Promise<PrepareResult> {
    const opts = vcsOptions(ctx);
    // svn diff --summarize prints ABSOLUTE paths when given an absolute
    // target; memory scope matching expects wc-relative paths, so normalize
    // everything (git diff-tree already prints repo-relative).
    const normalize = (p: string): string => {
      const norm = p.replace(/\\/g, '/').replace(/^[AMDR?!\s]+\s*/, '').trim();
      const wcPrefix = wcDir.replace(/\\/g, '/') + '/';
      return norm.startsWith(wcPrefix) ? norm.slice(wcPrefix.length) : norm;
    };
    if (ctx.auth.type === 'svn') {
      const rev = validatedNode('svn', ctx.task.node);
      const out = await runSvn(
        ['diff', '--summarize', '--change', rev, wcDir],
        { username: ctx.auth.username, password: ctx.auth.password },
        { ...opts, timeoutMs: 2 * 60_000, env: homeEnv }
      );
      const files = out.stdout
        .split(/\r?\n/)
        .map(normalize)
        .filter((l) => l.length > 0);
      let addedLines: string[];
      try {
        const diff = await runSvn(
          ['diff', '--change', rev, wcDir],
          { username: ctx.auth.username, password: ctx.auth.password },
          { ...opts, timeoutMs: 30_000, maxStdoutBytes: 64 * 1024, env: homeEnv }
        );
        addedLines = diff.stdout.split(/\r?\n/).filter((l) => l.startsWith('+') && !l.startsWith('+++'));
      } catch {
        ctx.signal?.throwIfAborted();
        addedLines = [];
      }
      return { changedFiles: files, identifiers: sampleIdentifiers(files, addedLines) };
    }
    // Compare merge commits against their first parent, as the monitor does.
    const gitOpts = {
      ...opts,
      cwd: wcDir,
      timeoutMs: 2 * 60_000,
      env: gitRemote(ctx.auth.url, ctx.auth).env,
    };
    const full = validatedNode('git', (await gitResolveSha(wcDir, ctx.task.node, gitOpts)) ?? ctx.task.node);
    const parent = await gitResolveSha(wcDir, `${full}^1`, gitOpts);
    const pathArgs = parent
      ? ['diff', '--name-only', '-z', parent, full]
      : ['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', '--root', full];
    const filesOut = await runGit(pathArgs, gitOpts);
    const files = filesOut.stdout.split('\0').filter(Boolean);
    let addedLines: string[] = [];
    if (parent) {
      const diff = await runGit(['diff', '-U0', parent, full], gitOpts);
      addedLines = diff.stdout.split(/\r?\n/).filter((l) => l.startsWith('+') && !l.startsWith('+++'));
    }
    return { changedFiles: files, identifiers: sampleIdentifiers(files, addedLines) };
  }

  /**
   * Ensure THIS slot's isolated HOME has a working plain-format svn.simple
   * entry for the repo realm:
   *
   * 1. Force-seed the store: run `svn info` WITH explicit auth and
   *    cacheAuth, so svn writes an entry for the realm even when the
   *    workspace checkout was skipped (existing copy) and nothing else
   *    would have seeded this slot's fresh HOME.
   * 2. Rewrite every realm entry in plain format with the platform's
   *    stored password: `--non-interactive` svn on Windows may write
   *    `passtype wincrypt` (DPAPI) entries — unreadable by a different
   *    svn build on the same host (observed in production).
   *
   * No-op for anonymous access (no username/password configured).
   */
  private async seedSvnCredentialsPlain(
    ctx: PrepareContext,
    home: string,
    homeEnv: Record<string, string>
  ): Promise<void> {
    const auth = { username: ctx.auth.username, password: ctx.auth.password };
    if (!auth.username || !auth.password) return;
    try {
      await runSvn(['info', ctx.auth.url], auth, {
        ...vcsOptions(ctx),
        timeoutMs: 60_000,
        env: homeEnv,
        cacheAuth: true,
      });
    } catch (err) {
      ctx.signal?.throwIfAborted();
      const reason = svnFailureDetail(err);
      throw new Error(`SVN 凭据写入失败（用户名或密码可能不正确）: ${reason}`, { cause: err });
    }
    for (const { realm } of readSvnSimpleRealms(home)) {
      if (!realm) continue;
      writeSvnSimpleCredential(home, realm, auth.username, auth.password);
      this.opts.logs?.info(
        'task',
        `#${ctx.task.id} SVN 凭据已按明文格式写入（realm: ${realm}）`
      );
    }
  }

  /**
   * Self-check that the isolated home's svn credentials actually work for a
   * non-interactive server round-trip — the exact failure mode that otherwise
   * only shows up as code_search auth storms 30 minutes into the review.
   */
  private async verifySvnCredentials(
    ctx: PrepareContext,
    url: string,
    homeEnv: Record<string, string>
  ): Promise<void> {
    // `svn info` against the repo URL exercises the credential store without
    // touching the working copy. No --username/--password: ocr's internal svn
    // calls run bare, so the store must answer on its own.
    try {
      await runSvn(['info', '--non-interactive', url], {}, {
        ...vcsOptions(ctx),
        timeoutMs: 60_000,
        env: homeEnv,
      });
    } catch (err) {
      ctx.signal?.throwIfAborted();
      const reason = svnFailureDetail(err);
      // A timeout is a server-reachability problem, not bad credentials —
      // do not send the operator chasing the wrong cause.
      const hint = /timed out/i.test(reason)
        ? 'SVN 服务器访问超时（网络问题，非凭据问题）'
        : 'SVN 凭据自检失败（ocr 内部 svn 将无法认证，请检查仓库的 SVN 用户名/密码配置）';
      throw new Error(`${hint}: ${reason}`, { cause: err });
    }
  }

  /** Execute one ocr review run; returns the report path on success. */
  async review(req: ReviewRequest, ctx: PrepareContext): Promise<EngineRawResult & { reportPath?: string }> {
    const commit = validatedNode(ctx.auth.type, ctx.task.node);
    const { repoId, sourceVersion, workspaceSlot } = ctx.task;
    const wcDir = workCopyDir(this.opts.dataDir, repoId, sourceVersion, workspaceSlot);
    ctx.signal?.throwIfAborted();
    const provider = resolveTaskProvider(this.db, this.credentials, ctx.task);
    const args = [
      'review',
      '--repo',
      wcDir,
      '--commit',
      commit,
      '--format',
      'json',
      '--output',
      req.reportPath,
      '--concurrency',
      String(this.config.concurrency),
    ];
    // Bound the request burst (see ocrConfig). Both `--llm-max-concurrency`
    // and `--effort` must stay ahead of the memory option below: the inline
    // fallback strips exactly the last two args.
    // The executor hands probe()'s findings to the request; the instance copy
    // covers callers that run probe() and review() themselves.
    const degraded = req.degraded ?? this.degraded;
    if (this.config.llmMaxConcurrency > 0 && !degraded.includes('llm-concurrency')) {
      args.push('--llm-max-concurrency', String(this.config.llmMaxConcurrency));
    }
    if (this.config.effort && !degraded.includes('effort')) {
      args.push('--effort', this.config.effort);
    }

    // Memory context (skipped when unsupported): real ocr 1.13.x exposes
    // requirement context as `--background-file <md>` — prefer the file form
    // (no command-line length/escaping issues) and fall back to inline
    // `--background <text>` when the file form is unavailable.
    const useRequirement = Boolean(req.requirementText) && !this.degraded.includes('memory');
    let tmpDir: string | null = null;
    if (useRequirement) {
      tmpDir = mkdtempSync(join(tmpdir(), 'crp-req-'));
      const file = join(tmpDir, 'background.md');
      writeFileSync(file, req.requirementText!, 'utf8');
      args.push('--background-file', file);
    }

    try {
      const result = await this.runOcrWithConfig(args, ctx, provider, req.mcpServers ?? null);
      ctx.signal?.throwIfAborted();
      const unsupported = /^(?:Error:\s*)?(?:unknown (?:flag|option)|unrecognized option)[^\r\n]*--background-file\b/m;
      if (result.exitCode === 0 || !useRequirement || process.platform === 'win32' ||
          !unsupported.test(result.error ?? '')) return result;
      // Retry only when the CLI rejected the file option before doing any work.
      const inlineArgs = args.slice(0, -2);
      inlineArgs.push('--background', req.requirementText!.slice(0, 6000));
      return await this.runOcrWithConfig(inlineArgs, ctx, provider, req.mcpServers ?? null);
    } finally {
      if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  /**
   * One runOcr invocation with the per-repo HOME config written just before
   * the process starts (provider + MCP servers). The workspace slot is leased
   * for the entire review, so another review cannot overwrite this config.
   */
  private async runOcrWithConfig(
    args: string[],
    ctx: PrepareContext,
    provider: OcrProviderSettings | null,
    mcpServers: Record<string, unknown> | null
  ): Promise<EngineRawResult & { reportPath?: string }> {
    const task = ctx.task;
    const home = ocrHomeDir(this.opts.dataDir, task.repoId, task.sourceVersion, task.workspaceSlot);
    this.writeHomeConfig(home, provider, mcpServers);
    const homeEnv = { HOME: home, USERPROFILE: home };
    const env = ctx.auth.type === 'git' ? gitRemote(ctx.auth.url, ctx.auth, homeEnv).env : homeEnv;
    return this.runner.runOcr(args, task.id, ctx.onSpawn, env, ctx.signal);
  }

  /**
   * Write the isolated ocr config.json for this task: the configured LLM
   * provider (when any) plus the repo's MCP servers (when the engine is not
   * version-degraded). Equivalent to prepareOcrHome + mcp_servers extension.
   */
  private writeHomeConfig(
    home: string,
    provider: OcrProviderSettings | null,
    mcpServers: Record<string, unknown> | null
  ): void {
    const config: OcrConfigFile & { mcp_servers?: Record<string, unknown> } = provider
      ? buildOcrConfig(provider)
      : {};
    if (mcpServers && !this.degraded.includes('mcp')) {
      config.mcp_servers = mcpServers;
    }
    const configDir = join(home, '.opencodereview');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'config.json'), JSON.stringify(config, null, 2), 'utf8');
    // Write rule.json into the isolated HOME instead of passing `--rule`:
    // repository-level `<repo>/.opencodereview/rule.json` keeps higher priority,
    // while OCR's noisy built-in rules are cleanly replaced in `focused` mode.
    const rulePath = join(configDir, 'rule.json');
    if (this.config.ruleMode === 'focused') {
      const ruleFile = {
        rules: [
          {
            path: '**/*',
            rule: buildOcrRuleText(this.config.instructions),
            merge_system_rule: false,
          },
        ],
      };
      writeFileSync(rulePath, JSON.stringify(ruleFile, null, 2), 'utf8');
    } else {
      const custom = this.config.instructions.trim();
      if (custom) {
        const ruleFile = {
          rules: [{ path: '**/*', rule: custom, merge_system_rule: true }],
        };
        writeFileSync(rulePath, JSON.stringify(ruleFile, null, 2), 'utf8');
      } else {
        rmSync(rulePath, { force: true });
      }
    }
    prepareOcrHomeSvnConfig(home);
  }

  /** Map ocr's native JSON to the unified issue model (tolerant per item). */
  normalize(raw: string): NormalizedReport {
    const parsed = parseOcrReport(raw, true);
    if (parsed.status && /^(?:error|fail(?:ed|ure)?|cancelled)$/i.test(parsed.status)) {
      throw new Error(parsed.message ?? `ocr 报告状态为 ${parsed.status}`);
    }
    return {
      summary: parsed.summary,
      issues: parsed.comments.map((c) => ({
        file: c.path,
        startLine: c.startLine,
        endLine: c.endLine,
        severity: c.severity,
        category: c.category,
        description: c.content ?? '',
        suggestion: c.suggestion,
      })),
    };
  }
}

/**
 * Settings of one ocr engine row. ocr is the default engine of every
 * existing install and its rows predate the settings, so a damaged row must
 * not take the engine down: fall back to the defaults and say so.
 */
function parseEngineConfig(raw: string, name: string, logs?: LogService): OcrConfig {
  try {
    return parseOcrConfig(JSON.parse(raw));
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    logs?.warn('task', `ocr 引擎「${name}」配置无法解析，已按默认值执行: ${reason}`);
    return { ...OCR_DEFAULTS };
  }
}

/**
 * Human-readable svn failure text. `SvnError.message` only carries
 * "svn <subcommand> exited with code N"; the actionable cause is on stderr
 * (E170001 auth, E170013 unreachable, E215004 wrong password …). Without
 * this, the task log says nothing an operator can act on.
 */
function svnFailureDetail(err: unknown): string {
  if (err instanceof SvnError) {
    const detail = err.stderr.trim();
    return detail ? `${err.message}: ${detail}` : err.message;
  }
  return err instanceof Error ? err.message : String(err);
}

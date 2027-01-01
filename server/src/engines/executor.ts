import type Database from 'better-sqlite3';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { CredentialService } from '../crypto/credentialService.js';
import type { LogService } from '../logs/logService.js';
import type { TaskExecutionResult, TaskRecord, TaskSpawnHandler } from '../tasks/taskQueue.js';
import { loadRepoAuth } from '../tasks/ocrRunner.js';
import { createEngine, getEngineRow, type EngineRow } from './registry.js';
import { resolveEngineForRepo, EngineResolveError } from './resolver.js';
import type { PrepareContext, PrepareResult, ReviewEngine } from './types.js';
import { collectEffectiveServers, buildOcrMcpServers, isBuiltinCodeGraph, recordMcpInjection } from '../mcp/injector.js';
import { prepareReviewCodeGraph } from '../mcp/codeGraph.js';
import { resolveTaskProvider } from '../providers/ocrProviderConfig.js';
import { resolveModelCapabilities } from './pi/piModelCatalog.js';
import { MemoryStore } from '../memory/store.js';
import { WikiStore } from '../memory/wikiStore.js';
import { assembleReviewContext } from '../memory/assembler.js';
import { recordMemoryInjection } from '../memory/inject.js';
import { runArchivalScan } from '../memory/evolve.js';
import { runReviewHookCommand } from './reviewHook.js';
import { matchSuppressions } from '../memory/suppressFilter.js';
import { verifyReviewIssues } from './verifier/reviewVerifier.js';

/**
 * The TaskQueue executor backed by the pluggable engine pipeline:
 *
 *   resolve engine (rule -> repo -> default) -> probe (version gating)
 *   -> prepare (workspace + change collection)
 *   -> memory retrieval + injection audit (engine must support it)
 *   -> MCP collect + config-inject (engine must support it)
 *   -> review -> validate and normalize its report
 *
 * All auxiliary steps (memory/MCP) are best-effort: they never turn a working
 * review into a failed task (spec: 记忆为空或引擎不支持 / 不支持 MCP 的引擎).
 */
export class EngineExecutor {
  private readonly memory: MemoryStore;
  private readonly wiki: WikiStore;

  constructor(
    private readonly db: Database.Database,
    private readonly credentials: CredentialService,
    private readonly opts: { dataDir: string; logs?: LogService }
  ) {
    this.memory = new MemoryStore(db, opts.dataDir);
    this.wiki = new WikiStore(db, opts.dataDir);
  }

  /** Executor callback for TaskQueue. */
  execute = async (
    task: TaskRecord,
    onSpawn: TaskSpawnHandler,
    signal: AbortSignal
  ): Promise<TaskExecutionResult> => {
    signal.throwIfAborted();
    const auth = loadRepoAuth(this.db, this.credentials, task.repoId, task.sourceVersion);
    let engine: ReviewEngine;
    let row: EngineRow;
    try {
      if (task.engineSelectionError) throw new EngineResolveError(task.engineSelectionError);
      if (task.engineId === undefined) {
        // Tasks queued before provenance was persisted use repo/default selection.
        row = resolveEngineForRepo(this.db, task.repoId, task.monitorRuleId).row;
        this.db.prepare('UPDATE task SET engine_id = ? WHERE id = ?').run(row.id, task.id);
      } else {
        const selected = getEngineRow(this.db, task.engineId);
        if (!selected) throw new EngineResolveError(`评审引擎 #${task.engineId} 不存在`);
        if (!selected.enabled) throw new EngineResolveError(`评审引擎 ${selected.name} 已停用`);
        row = selected;
      }
      engine = createEngine(row, this.db, this.credentials, this.opts);
    } catch (err) {
      const msg = err instanceof EngineResolveError ? err.message : String(err);
      this.opts.logs?.error('task', `#${task.id} 引擎解析失败: ${msg}`);
      return { exitCode: -1, error: msg, retryable: false };
    }
    if (!engine.capabilities.vcs.includes(auth.type)) {
      return { exitCode: -1, error: `引擎 ${engine.name} 不支持 ${auth.type} 仓库` };
    }
    const probe = await engine.probe(signal);
    signal.throwIfAborted();
    if (!probe.ok) {
      const msg = `引擎 ${row.name} 不可用: ${probe.error ?? '未知原因'}`;
      this.opts.logs?.error('task', `#${task.id} ${msg}`);
      return { exitCode: -1, error: msg, retryable: false };
    }
    if (probe.degraded.length > 0) {
      this.opts.logs?.info(
        'task',
        `#${task.id} 引擎 ${row.name} 部分能力不可用（版本过低或参数不支持），已跳过: ${probe.degraded.join(', ')}`
      );
    }

    const repoHooks = this.db
      .prepare('SELECT name, pre_review_command, post_review_command FROM repo WHERE id = ?')
      .get(task.repoId) as
      | { name: string; pre_review_command: string | null; post_review_command: string | null }
      | undefined;

    const context: PrepareContext = { task, auth, onSpawn, signal };
    let changes: PrepareResult;
    try {
      changes = await engine.prepare(context);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { exitCode: -1, error: msg, retryable: row.kind === 'pi' || row.kind === 'pi-cli' ? false : undefined };
    }
    signal.throwIfAborted();

    try {
      this.db
        .prepare('UPDATE task SET changed_files = ? WHERE id = ?')
        .run(JSON.stringify(changes.changedFiles), task.id);
    } catch {
      // Best-effort snapshot for lifecycle/implicit-verification jobs.
    }

    const hookCwd = changes.workspacePath ?? this.opts.dataDir;
    const baseHookEnv: Record<string, string> = {
      CRH_TASK_ID: String(task.id),
      CRH_REPO_ID: String(task.repoId),
      CRH_REPO_NAME: repoHooks?.name ?? '',
      CRH_REPO_TYPE: auth.type,
      CRH_REPO_URL: auth.url,
      CRH_REVIEW_NODE: task.node,
      CRH_WORKSPACE: hookCwd,
    };

    if (repoHooks?.pre_review_command) {
      this.opts.logs?.info('task', `#${task.id} 执行评审前命令: ${repoHooks.pre_review_command}`);
      const preRes = await runReviewHookCommand({
        phase: 'pre',
        command: repoHooks.pre_review_command,
        cwd: hookCwd,
        env: { ...baseHookEnv, CRH_HOOK_PHASE: 'pre' },
        signal,
        onSpawn,
      });
      signal.throwIfAborted();
      if (!preRes.ok) {
        this.opts.logs?.error(
          'task',
          `#${task.id} 评审前命令执行失败（继续执行评审）(${preRes.error ?? '未知错误'})`
        );
      } else {
        this.opts.logs?.info('task', `#${task.id} 评审前命令执行完成`);
      }
    }

    // 记忆检索注入（分层 Wiki + L2 校准账本，引擎支持且未被版本降级时）
    let requirementText: string | undefined;
    try {
      if (engine.capabilities.memoryInjection !== 'none' && !probe.degraded.includes('memory')) {
        runArchivalScan(this.memory, task.repoId); // 顺带演化：归档扫描
        const provider = resolveTaskProvider(this.db, this.credentials, task);
        const contextWindow = provider ? resolveModelCapabilities(provider).contextWindow : undefined;
        const assembled = assembleReviewContext(
          this.db,
          this.memory,
          this.wiki,
          task.repoId,
          changes,
          { contextWindow }
        );
        requirementText = assembled.text;
        if (assembled.entries.length > 0) {
          recordMemoryInjection(this.db, task.id, assembled.entries);
          this.memory.recordExposures(assembled.entries.map((e) => e.id));
        }
        if (assembled.wikiPages.length > 0) {
          this.wiki.recordExposures(assembled.wikiPages.map((p) => p.id));
        }
        if (assembled.entries.length > 0 || assembled.wikiPages.length > 0) {
          this.opts.logs?.info(
            'task',
            `#${task.id} 注入 ${assembled.wikiPages.length} 页 Wiki / ${assembled.entries.length} 条项目记忆 (${assembled.tokens}/${assembled.budget} tokens)`
          );
        }
      }
    } catch (err) {
      this.opts.logs?.info('task', `#${task.id} 记忆注入失败（不影响评审）: ${String(err)}`);
    }

    signal.throwIfAborted();
    const reportsDir = join(this.opts.dataDir, 'reports');
    mkdirSync(reportsDir, { recursive: true });
    const stagingDir = mkdtempSync(join(reportsDir, `.${task.id}-`));
    const reportPath = join(stagingDir, 'report.json');
    const memoryHitLogPath = join(stagingDir, 'memory-hits.jsonl');
    let reviewStatus: 'succeeded' | 'failed' = 'failed';
    let finalRawPath = '';
    try {
      // MCP 注入（config-inject 能力 + 未被版本降级时）
      let mcpServers: Record<string, unknown> | undefined;
      try {
        if (engine.capabilities.mcp === 'config-inject' && !probe.degraded.includes('mcp')) {
          let servers = collectEffectiveServers(this.db, task.repoId);
          let codeGraphArgs: [string, string] | undefined;
          if (servers.some(isBuiltinCodeGraph)) {
            try {
              if (!changes.workspacePath) throw new Error('引擎未提供本地工作副本');
              codeGraphArgs = await prepareReviewCodeGraph(this.opts.dataDir, task, changes.workspacePath, signal);
            } catch (err) {
              signal.throwIfAborted();
              servers = servers.filter((server) => !isBuiltinCodeGraph(server));
              const reason = err instanceof Error ? err.message.trim().split('\n').at(-1) : String(err);
              this.opts.logs?.warn('task', `#${task.id} CodeGraph 索引未就绪，本次跳过: ${reason}`);
            }
          }
          if (servers.length > 0) {
            mcpServers = buildOcrMcpServers(servers, {
              dataDir: this.opts.dataDir,
              repoId: task.repoId,
              codeGraphArgs,
              memoryHitLogPath,
            });
            recordMcpInjection(this.db, task.id, servers, row.kind === 'pi' || row.kind === 'pi-cli');
            this.opts.logs?.info('task', `#${task.id} 注入 ${servers.length} 个 MCP 服务器`);
          }
        }
      } catch (err) {
        this.opts.logs?.info('task', `#${task.id} MCP 注入失败（不影响评审）: ${String(err)}`);
      }

      signal.throwIfAborted();
      const result = await engine.review(
        { task, reportPath, requirementText, mcpServers, degraded: probe.degraded },
        context
      );
      signal.throwIfAborted();
      if (result.exitCode !== 0) return result;
      try {
        const normalized = engine.normalize(readFileSync(reportPath, 'utf8'));
        const supMatches = matchSuppressions(
          this.db,
          task.repoId,
          normalized.issues.map((i) => ({
            file: i.file,
            line: i.startLine,
            category: i.category,
            description: i.description,
          }))
        );
        const suppressedIndices = new Set<number>();
        supMatches.forEach((memId, idx) => {
          if (memId !== null && memId !== undefined) suppressedIndices.add(idx);
        });
        const verified = await verifyReviewIssues({
          db: this.db,
          credentials: this.credentials,
          task,
          auth,
          workspacePath: changes.workspacePath,
          requirementText,
          report: normalized,
          suppressedIndices,
          signal,
          logs: this.opts.logs,
        });
        const rawPath = join(reportsDir, `${task.id}.json`);
        renameSync(reportPath, rawPath);
        reviewStatus = 'succeeded';
        finalRawPath = rawPath;
        return {
          exitCode: 0,
          report: {
            rawPath,
            engineName: engine.name,
            ...verified.report,
            piStats: result.piStats,
            verifyStats: verified.stats,
          },
        };
      } catch (err) {
        if (signal.aborted) throw err;
        const reason = err instanceof Error ? err.message : String(err);
        return { exitCode: -1, error: `评审报告无效: ${reason}` };
      }
    } finally {
      flushMemoryHitLog(memoryHitLogPath, this.memory, this.wiki);
      if (repoHooks?.post_review_command && !signal.aborted) {
        this.opts.logs?.info('task', `#${task.id} 执行评审后命令: ${repoHooks.post_review_command}`);
        const postRes = await runReviewHookCommand({
          phase: 'post',
          command: repoHooks.post_review_command,
          cwd: hookCwd,
          env: {
            ...baseHookEnv,
            CRH_HOOK_PHASE: 'post',
            CRH_REVIEW_STATUS: reviewStatus,
            ...(finalRawPath ? { CRH_REPORT_PATH: finalRawPath } : {}),
          },
          signal,
          onSpawn,
        });
        if (!postRes.ok) {
          this.opts.logs?.error(
            'task',
            `#${task.id} 评审后命令执行失败 (${postRes.error ?? '未知错误'})`
          );
        } else {
          this.opts.logs?.info('task', `#${task.id} 评审后命令执行完成`);
        }
      }
      try {
        rmSync(stagingDir, { recursive: true, force: true });
      } catch (err) {
        this.opts.logs?.warn('task', `#${task.id} 清理报告临时目录失败: ${String(err)}`);
      }
    }
  };
}

/** Flush MCP `memory.query` hit log JSONL into SQLite `useful_hits` / `hits` counters. */
function flushMemoryHitLog(hitLogPath: string, memory: MemoryStore, wiki: WikiStore): void {
  if (!existsSync(hitLogPath)) return;
  try {
    const wikiIds = new Set<number>();
    const entryIds = new Set<number>();
    for (const line of readFileSync(hitLogPath, 'utf8').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed: { type?: unknown; id?: unknown };
      try {
        parsed = JSON.parse(trimmed) as { type?: unknown; id?: unknown };
      } catch {
        continue;
      }
      if (typeof parsed.id !== 'number' || !Number.isSafeInteger(parsed.id) || parsed.id <= 0) continue;
      if (parsed.type === 'wiki') wikiIds.add(parsed.id);
      else if (parsed.type === 'entry') entryIds.add(parsed.id);
    }
    if (wikiIds.size > 0) wiki.recordUsefulHits([...wikiIds]);
    if (entryIds.size > 0) memory.markUsed([...entryIds]);
  } catch {
    // Best-effort telemetry only.
  }
}

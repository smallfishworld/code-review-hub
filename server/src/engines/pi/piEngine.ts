import type Database from 'better-sqlite3';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { CredentialService } from '../../crypto/credentialService.js';
import { allowsEmptyApiKey, resolveProvider, type OcrProviderSettings } from '../../providers/ocrProviderConfig.js';
import type {
  EngineCapabilities, EngineProbe, EngineRawResult, NormalizedReport, PrepareContext,
  PrepareResult, ReviewEngine, ReviewRequest,
} from '../types.js';
import { startPiTimer } from './piTimer.js';
import { parsePiConfig, PI_DEFAULTS } from './piConfig.js';
import { preparePiReview } from './piDiff.js';
import { piLimitsFor } from './piLimits.js';
import { resolveModelCapabilities } from './piModelCatalog.js';
import { PI_PROTOCOLS, pickPiProvider } from './piSelection.js';
import { probePi, runPiJob } from './piRunner.js';
import { validatePiReport } from './piTools.js';
import type { PiConfig, PiLimits } from './contracts.js';
import { collectEffectiveServers, recordMcpToolStats } from '../../mcp/injector.js';
import { buildPiMcpServerSpecs } from './piMcpBridge.js';

export function parsePiReport(raw: string): NormalizedReport {
  return validatePiReport(JSON.parse(raw));
}

/** Constructed by the registry for one execution attempt only. */
export class PiEngine implements ReviewEngine {
  readonly config: PiConfig;
  readonly capabilities: EngineCapabilities;
  private prepared?: Awaited<ReturnType<typeof preparePiReview>>;
  private provider?: OcrProviderSettings;
  private limits?: PiLimits;
  private codeGraph?: { workspace: string; indexName: string };
  private deadline?: AbortSignal;
  private clearDeadline?: () => void;

  constructor(
    readonly engineId: number,
    readonly name: string,
    config: string,
    private readonly db: Database.Database,
    private readonly credentials: CredentialService,
    private readonly dataDir: string
  ) {
    this.config = parsePiConfig(JSON.parse(config));
    this.capabilities = {
      vcs: ['svn', 'git'], revisionMode: 'single', fullFileScan: true,
      mcp: 'config-inject', memoryInjection: this.config.useMemory ? 'prompt' : 'none',
      streaming: false, resume: false,
    };
  }

  async probe(signal?: AbortSignal): Promise<EngineProbe> {
    signal?.throwIfAborted();
    return probePi();
  }

  async prepare(ctx: PrepareContext): Promise<PrepareResult> {
    const { task } = ctx;
    if (task.providerLabel && !task.providerId) throw new Error('任务分配的 Pi 模型已删除');
    const id = task.providerId ?? pickPiProvider(this.db, task.repoId).providerId;
    const provider = resolveProvider(this.db, this.credentials, id);
    if (!provider || !PI_PROTOCOLS.has(provider.protocol)) throw new Error('Pi 模型不存在或协议不受支持');
    if (!provider.apiKey?.trim() && !allowsEmptyApiKey(provider.apiBase)) throw new Error('Pi 模型缺少 API 密钥');
    this.provider = provider;
    const controller = new AbortController();
    this.clearDeadline = startPiTimer(this.config.timeoutSec, () => controller.abort(new Error('Pi 评审超时')));
    const timeout = controller.signal;
    this.deadline = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
    const caps = resolveModelCapabilities(provider, this.config);
    this.limits = piLimitsFor(caps.contextWindow, this.config.chunkKiB, caps.maxOutputTokens);
    this.prepared = await preparePiReview(this.dataDir, { ...ctx, signal: this.deadline }, {
      limits: this.limits,
      mode: this.config.mode,
      ignorePatterns: this.config.ignorePatterns,
      unreviewable: this.config.unreviewable,
      largeHunks: this.config.largeHunks,
      maxChunks: this.config.maxChunks,
      maxPatchKiB: this.config.maxPatchKiB,
    }).catch((error) => {
      this.clearDeadline?.();
      throw error;
    });

    return this.prepared;
  }

  async review(req: ReviewRequest, ctx: PrepareContext): Promise<EngineRawResult> {
    if (!this.prepared || !this.provider || !this.limits) return { exitCode: -1, retryable: false, error: 'Pi 评审尚未准备' };
    try {
      const { workspacePath, chunks, skipped, diffIndex } = this.prepared;
      const tracePath = join(this.dataDir, 'reports', `${req.task.id}.pi-trace.jsonl`);
      const mcpServers = req.mcpServers
        ? buildPiMcpServerSpecs(req.mcpServers, collectEffectiveServers(this.db, req.task.repoId))
        : undefined;
      const saveStats = this.db.prepare("UPDATE task SET pi_stats = ? WHERE id = ? AND status = 'running'");
      const reply = await runPiJob({
        workspacePath, chunks, skippedFiles: skipped, diffIndex, tracePath, codeGraph: this.codeGraph,
        mcpServers,
        provider: this.provider, config: this.config, limits: this.limits,
        node: req.task.node, commitMessage: req.task.commitMessage,
        memory: this.config.useMemory ? req.requirementText : undefined,
      }, this.deadline, ctx.onSpawn, (stats) => {
        try {
          saveStats.run(JSON.stringify(stats), req.task.id);
        } catch {
          // A transient checkpoint failure must not escape the IPC event handler.
        }
      });
      if (!reply.ok && reply.stats) saveStats.run(JSON.stringify(reply.stats), req.task.id);
      ctx.signal?.throwIfAborted();
      if (this.deadline?.aborted) return { exitCode: -1, retryable: false, error: 'Pi 评审超时' };
      if (!reply.ok) return { exitCode: -1, error: reply.error, retryable: reply.retryable, failure: reply.failure };
      if (reply.result.mcpToolStats) {
        try {
          recordMcpToolStats(this.db, req.task.id, reply.result.mcpToolStats);
        } catch {
          // Best-effort audit persistence.
        }
      }
      writeFileSync(req.reportPath, JSON.stringify(reply.result.report), { mode: 0o600 });
      return { exitCode: 0, piStats: reply.result.stats };
    } catch (err) {
      ctx.signal?.throwIfAborted();
      const error = this.deadline?.aborted ? 'Pi 评审超时' : err instanceof Error ? err.message : String(err);
      return { exitCode: -1, retryable: false, error };
    } finally {
      this.clearDeadline?.();
    }
  }

  normalize(raw: string): NormalizedReport {
    return parsePiReport(raw);
  }
}

/**
 * Test the full tool-calling path without exposing repository files, instructions
 * or memory. Reasoning follows the engine so the test reflects a real review.
 */
export async function testPiProvider(
  provider: OcrProviderSettings, signal: AbortSignal, config: PiConfig = PI_DEFAULTS
): Promise<EngineProbe> {
  const probe = probePi();
  if (!probe.ok) return probe;
  if (!PI_PROTOCOLS.has(provider.protocol)) return { ...probe, ok: false, error: 'Pi 不支持该模型协议' };
  const workspacePath = mkdtempSync(join(tmpdir(), 'crh-pi-test-'));
  try {
    writeFileSync(join(workspacePath, 'example.txt'), 'hello\n');
    const caps = resolveModelCapabilities(provider, config);
    const reply = await runPiJob({
      workspacePath, node: 'test', provider,
      chunks: [{ changedFiles: ['example.txt'], diff: '--- /dev/null\n+++ b/example.txt\n@@ -0,0 +1 @@\n+hello\n' }],
      limits: piLimitsFor(caps.contextWindow, config.chunkKiB, caps.maxOutputTokens),
      config: {
        ...config, mode: 'legacy-chunk', useMemory: false, instructions: '', maxTurns: 3,
        timeoutSec: Math.min(config.timeoutSec, 120),
      },
    }, signal, () => {});
    return reply.ok ? probe : { ...probe, ok: false, error: reply.error };
  } finally {
    rmSync(workspacePath, { recursive: true, force: true });
  }
}

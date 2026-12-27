import type Database from 'better-sqlite3';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CredentialService } from '../../crypto/credentialService.js';
import { allowsEmptyApiKey, resolveProvider, type OcrProviderSettings } from '../../providers/ocrProviderConfig.js';
import type {
  EngineCapabilities, EngineProbe, EngineRawResult, NormalizedReport, PrepareContext,
  PrepareResult, ReviewEngine, ReviewRequest,
} from '../types.js';
import { preparePiReview } from '../pi/piDiff.js';
import { parsePiReport } from '../pi/piEngine.js';
import { piLimitsFor } from '../pi/piLimits.js';
import { resolveModelCapabilities } from '../pi/piModelCatalog.js';
import { PI_PROTOCOLS, pickPiProvider } from '../pi/piSelection.js';
import { startPiTimer } from '../pi/piTimer.js';
import type { PiLimits } from '../pi/contracts.js';
import { collectEffectiveServers, recordMcpToolStats } from '../../mcp/injector.js';
import { buildPiMcpServerSpecs } from '../pi/piMcpBridge.js';
import { parsePiCliConfig, type PiCliConfig } from './piCliConfig.js';
import { PI_CLI_MIN_VERSION, probePiCli, runPiCliJob } from './piCliRunner.js';

/**
 * Unbundled local `pi` CLI review engine adapter (Track 2).
 *
 * Uses the host machine's installed `pi` CLI in headless `--mode rpc` with
 * isolated `PI_CODING_AGENT_DIR` and Hub's read-only review extension, adding
 * zero weight to Code Review Hub's offline packages.
 */
export class PiCliEngine implements ReviewEngine {
  readonly config: PiCliConfig;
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
    this.config = parsePiCliConfig(JSON.parse(config));
    this.capabilities = {
      vcs: ['svn', 'git'],
      revisionMode: 'single',
      fullFileScan: true,
      mcp: 'config-inject',
      memoryInjection: this.config.useMemory ? 'prompt' : 'none',
      streaming: false,
      resume: false,
      minVersion: PI_CLI_MIN_VERSION,
    };
  }

  async probe(signal?: AbortSignal): Promise<EngineProbe> {
    return probePiCli(this.config.piBin, signal);
  }

  async prepare(ctx: PrepareContext): Promise<PrepareResult> {
    const { task } = ctx;
    if (this.config.credentialMode === 'hub-provider') {
      if (task.providerLabel && !task.providerId) throw new Error('任务分配的 Pi 模型已删除');
      const id = task.providerId ?? pickPiProvider(this.db, task.repoId).providerId;
      const provider = resolveProvider(this.db, this.credentials, id);
      if (!provider || !PI_PROTOCOLS.has(provider.protocol)) throw new Error('Pi 模型不存在或协议不受支持');
      if (!provider.apiKey?.trim() && !allowsEmptyApiKey(provider.apiBase)) throw new Error('Pi 模型缺少 API 密钥');
      this.provider = provider;
      const caps = resolveModelCapabilities(provider);
      this.limits = piLimitsFor(caps.contextWindow, 0, caps.maxOutputTokens);
    } else {
      this.limits = piLimitsFor(128_000, 0, 16_384);
    }

    const controller = new AbortController();
    this.clearDeadline = startPiTimer(this.config.timeoutSec, () => controller.abort(new Error('Pi CLI 评审超时')));
    const timeout = controller.signal;
    this.deadline = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;

    this.prepared = await preparePiReview(this.dataDir, { ...ctx, signal: this.deadline }, {
      limits: this.limits,
      mode: 'autonomous',
      ignorePatterns: this.config.ignorePatterns,
      unreviewable: this.config.unreviewable,
      maxPatchKiB: this.config.maxPatchKiB,
    }).catch((error) => {
      this.clearDeadline?.();
      throw error;
    });

    return this.prepared;
  }

  async review(req: ReviewRequest, ctx: PrepareContext): Promise<EngineRawResult> {
    if (!this.prepared || !this.prepared.diffIndex || !this.limits) {
      return { exitCode: -1, retryable: false, error: 'Pi CLI 评审尚未准备' };
    }
    try {
      const tracePath = join(this.dataDir, 'reports', `${req.task.id}.pi-trace.jsonl`);
      const mcpServers = req.mcpServers
        ? buildPiMcpServerSpecs(req.mcpServers, collectEffectiveServers(this.db, req.task.repoId))
        : undefined;
      const saveStats = this.db.prepare("UPDATE task SET pi_stats = ? WHERE id = ? AND status = 'running'");
      const reply = await runPiCliJob(
        {
          workspacePath: this.prepared.workspacePath,
          diff: this.prepared.chunks[0]?.diff ?? '',
          changedFiles: this.prepared.changedFiles,
          skippedFiles: this.prepared.skipped,
          diffIndex: this.prepared.diffIndex,
          limits: this.limits,
          tracePath,
          codeGraph: this.codeGraph,
          mcpServers,
          memory: this.config.useMemory ? req.requirementText : undefined,
          node: req.task.node,
          commitMessage: req.task.commitMessage,
          provider: this.provider,
          config: this.config,
        },
        this.deadline,
        ctx.onSpawn,
        (stats) => {
          try {
            saveStats.run(JSON.stringify(stats), req.task.id);
          } catch {
            // Transient checkpoint failure must not escape progress handler.
          }
        }
      );
      if (!reply.ok && reply.stats) saveStats.run(JSON.stringify(reply.stats), req.task.id);
      ctx.signal?.throwIfAborted();
      if (this.deadline?.aborted) return { exitCode: -1, retryable: false, error: 'Pi CLI 评审超时' };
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
      const error = this.deadline?.aborted ? 'Pi CLI 评审超时' : err instanceof Error ? err.message : String(err);
      return { exitCode: -1, retryable: false, error };
    } finally {
      this.clearDeadline?.();
    }
  }

  normalize(raw: string): NormalizedReport {
    return parsePiReport(raw);
  }
}

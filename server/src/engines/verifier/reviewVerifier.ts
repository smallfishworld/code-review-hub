import type Database from 'better-sqlite3';
import type { CredentialService } from '../../crypto/credentialService.js';
import type { LogService } from '../../logs/logService.js';
import { formatSeverityBreakdown } from '../../tasks/reportService.js';
import type { NormalizedIssue, NormalizedReport, VerifyStats } from '../types.js';
import { runAgentVerification } from './agentVerifier.js';
import type { VerifierRepoAuth } from './contextExtractor.js';
import {
  needsConciseRewrite,
  runContextVerification,
  type VerifierBatchItem,
  type VerifierCandidateVerdict,
} from './contextVerifier.js';
import {
  resolveEffectiveVerifierConfig,
  resolveVerifierProvider,
  type VerifierConfig,
} from './verifierConfig.js';

const SEVERITY_RANK: Record<string, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
};
const MAX_AUTO_ESCALATIONS = 10;
const LOW_CONFIDENCE_ESCALATION = 0.8;

function effectiveVerdictOf(v: VerifierCandidateVerdict): 'keep' | 'downgrade' | 'reject' {
  if (v.attribution === false || v.factVerified === false) {
    return 'reject';
  }
  return v.verdict;
}

function escalationPriority(
  c: VerifierBatchItem,
  v: VerifierCandidateVerdict | undefined,
  config: VerifierConfig
): number {
  const sev = (c.issue.severity ?? '').trim().toLowerCase();
  const isHighRisk = sev === 'critical' || sev === 'high';
  if (!v) return isHighRisk ? 1 : 0;
  if (v.needDeepCheck) return 1;
  const threshold = rejectThresholdFor(c.issue, config);
  const eff = effectiveVerdictOf(v);
  if (eff === 'reject' && v.confidence < threshold) return 2;
  if (isHighRisk) return 3;
  if (eff !== 'reject' && v.confidence < LOW_CONFIDENCE_ESCALATION) return 4;
  return 0;
}

export function buildVerifiedSummary(issues: NormalizedIssue[]): string {
  const active = issues.filter((i) => i.verifyStatus !== 'rejected');
  if (active.length === 0) return '未发现缺陷';
  const breakdown = formatSeverityBreakdown(active);
  return `发现 ${active.length} 个缺陷${breakdown ? `（${breakdown}）` : ''}`;
}

export function rejectThresholdFor(issue: NormalizedIssue, config: VerifierConfig): number {
  const sev = (issue.severity ?? '').trim().toLowerCase();
  const cat = (issue.category ?? '').trim().toLowerCase();
  if (sev === 'critical' || cat === 'security') {
    return config.highRiskRejectConfidence;
  }
  return config.minRejectConfidence;
}

export interface VerifyReviewOptions {
  db: Database.Database;
  credentials: CredentialService;
  task: { id: number; repoId: number; node: string; providerId?: number };
  auth: VerifierRepoAuth;
  workspacePath?: string;
  requirementText?: string;
  report: NormalizedReport;
  /** Indices already suppressed deterministically by project memory (skipped by verifier). */
  suppressedIndices?: Set<number>;
  signal?: AbortSignal;
  logs?: LogService;
  /** Optional explicit config override (used by manual reverify endpoint / tests). */
  configOverride?: VerifierConfig;
}

export interface VerifyReviewOutcome {
  report: NormalizedReport;
  stats: VerifyStats;
}

/**
 * Engine-agnostic post-review LLM verification pass.
 *
 * Modes:
 *  - `auto` (default): fast `context` pass on all active candidates, then
 *    escalates `critical`/`high`, `needDeepCheck`, or uncertain rejections to
 *    read-only `agent` verification.
 *  - `context`: single-pass diff + ±60 line window + memory verification.
 *  - `agent`: direct read-only tool-assisted verification for all candidates.
 *
 * Fail-open: any non-abort error preserves original issues untouched and
 * records the reason in `stats.error`.
 */
export async function verifyReviewIssues(opts: VerifyReviewOptions): Promise<VerifyReviewOutcome> {
  const startedAt = Date.now();
  const config = opts.configOverride ?? resolveEffectiveVerifierConfig(opts.db, opts.task.repoId);
  const suppressed = opts.suppressedIndices ?? new Set<number>();
  const candidates: VerifierBatchItem[] = [];

  opts.report.issues.forEach((issue, index) => {
    if (!suppressed.has(index)) {
      candidates.push({ index, issue });
    }
  });

  if (!config.enabled) {
    return {
      report: opts.report,
      stats: {
        enabled: false,
        mode: config.mode,
        providerLabel: null,
        inputCount: candidates.length,
        keptCount: candidates.length,
        downgradedCount: 0,
        rejectedCount: 0,
        deepCheckedCount: 0,
        rewrittenCount: 0,
        elapsedMs: Date.now() - startedAt,
        skippedReason: 'disabled',
      },
    };
  }

  if (candidates.length === 0) {
    return {
      report: opts.report,
      stats: {
        enabled: true,
        mode: config.mode,
        providerLabel: null,
        inputCount: 0,
        keptCount: 0,
        downgradedCount: 0,
        rejectedCount: 0,
        deepCheckedCount: 0,
        rewrittenCount: 0,
        elapsedMs: Date.now() - startedAt,
        skippedReason: 'no_issues',
      },
    };
  }

  const provider = resolveVerifierProvider(opts.db, opts.credentials, opts.task, config);
  if (!provider) {
    return {
      report: opts.report,
      stats: {
        enabled: true,
        mode: config.mode,
        providerLabel: null,
        inputCount: candidates.length,
        keptCount: candidates.length,
        downgradedCount: 0,
        rejectedCount: 0,
        deepCheckedCount: 0,
        rewrittenCount: 0,
        elapsedMs: Date.now() - startedAt,
        skippedReason: 'no_provider',
      },
    };
  }

  let inputTokens = 0;
  let outputTokens = 0;
  let toolCalls = 0;
  let deepCheckedCount = 0;
  const finalVerdicts = new Map<number, VerifierCandidateVerdict>();

  try {
    opts.logs?.info(
      'task',
      `#${opts.task.id} 启动二次核对（模式=${config.mode}，模型=${provider.label}，候选=${candidates.length}）`
    );

    if (config.mode === 'agent' && opts.workspacePath) {
      const agentRes = await runAgentVerification({
        settings: provider.settings,
        auth: opts.auth,
        node: opts.task.node,
        workspacePath: opts.workspacePath,
        requirementText: opts.requirementText,
        candidates,
        allowDowngrade: config.allowDowngrade,
        allowRewrite: config.allowRewrite,
        maxTurns: config.maxAgentTurns,
        timeoutSec: config.agentTimeoutSec,
        signal: opts.signal,
      });
      inputTokens += agentRes.inputTokens;
      outputTokens += agentRes.outputTokens;
      toolCalls += agentRes.toolCalls;
      deepCheckedCount = candidates.length;
      for (const [idx, v] of agentRes.verdicts) finalVerdicts.set(idx, v);
    } else {
      // Fast context pass for 'context' mode, 'auto' stage 1, or 'agent' without local workspace.
      const ctxRes = await runContextVerification({
        settings: provider.settings,
        auth: opts.auth,
        node: opts.task.node,
        workspacePath: opts.workspacePath,
        requirementText: opts.requirementText,
        candidates,
        allowDowngrade: config.allowDowngrade,
        allowRewrite: config.allowRewrite,
        timeoutSec: config.contextTimeoutSec,
        signal: opts.signal,
      });
      inputTokens += ctxRes.inputTokens;
      outputTokens += ctxRes.outputTokens;
      for (const [idx, v] of ctxRes.verdicts) finalVerdicts.set(idx, v);

      if (config.mode === 'auto' && opts.workspacePath) {
        const escalate = candidates
          .map((item) => ({
            item,
            priority: escalationPriority(item, finalVerdicts.get(item.index), config),
          }))
          .filter((entry) => entry.priority > 0)
          .sort((a, b) => a.priority - b.priority || a.item.index - b.item.index)
          .slice(0, MAX_AUTO_ESCALATIONS)
          .map((entry) => entry.item);

        if (escalate.length > 0) {
          opts.signal?.throwIfAborted();
          opts.logs?.info(
            'task',
            `#${opts.task.id} 智能分级升级 ${escalate.length} 条存疑/高危缺陷至深度查证`
          );
          try {
            const agentRes = await runAgentVerification({
              settings: provider.settings,
              auth: opts.auth,
              node: opts.task.node,
              workspacePath: opts.workspacePath,
              requirementText: opts.requirementText,
              candidates: escalate,
              allowDowngrade: config.allowDowngrade,
              allowRewrite: config.allowRewrite,
              maxTurns: config.maxAgentTurns,
              timeoutSec: config.agentTimeoutSec,
              signal: opts.signal,
              stage1Hints: finalVerdicts,
            });
            inputTokens += agentRes.inputTokens;
            outputTokens += agentRes.outputTokens;
            toolCalls += agentRes.toolCalls;
            deepCheckedCount = escalate.length;
            for (const [idx, v] of agentRes.verdicts) {
              finalVerdicts.set(idx, v);
            }
          } catch (agentErr) {
            if (opts.signal?.aborted) throw agentErr;
            // Fail-open on stage 2: retain stage 1 verdicts cleanly.
            opts.logs?.warn(
              'task',
              `#${opts.task.id} 深度查证失败，回退至首轮核对结论: ${agentErr instanceof Error ? agentErr.message : String(agentErr)}`
            );
          }
        }
      }
    }
  } catch (err) {
    if (opts.signal?.aborted) throw err;
    const message = err instanceof Error ? err.message : String(err);
    opts.logs?.warn('task', `#${opts.task.id} 二次核对异常，保留原始评审结果 (fail-open): ${message}`);
    const untouched = opts.report.issues.map((issue, idx) =>
      suppressed.has(idx) ? issue : { ...issue, verifyStatus: 'error' as const, verifyReason: '二次核对失败，已保留原结果' }
    );
    return {
      report: { ...opts.report, issues: untouched },
      stats: {
        enabled: true,
        mode: config.mode,
        providerLabel: provider.label,
        inputCount: candidates.length,
        keptCount: candidates.length,
        downgradedCount: 0,
        rejectedCount: 0,
        deepCheckedCount,
        rewrittenCount: 0,
        elapsedMs: Date.now() - startedAt,
        inputTokens,
        outputTokens,
        ...(toolCalls > 0 ? { toolCalls } : {}),
        error: message.slice(0, 300),
      },
    };
  }

  let keptCount = 0;
  let downgradedCount = 0;
  let rejectedCount = 0;
  let rewrittenCount = 0;

  const updatedIssues: NormalizedIssue[] = opts.report.issues.map((issue, index) => {
    if (suppressed.has(index)) return issue;
    const v = finalVerdicts.get(index);
    if (!v) {
      keptCount++;
      return { ...issue, verifyStatus: 'kept' };
    }

    const threshold = rejectThresholdFor(issue, config);
    const effectiveVerdict = effectiveVerdictOf(v);
    const nextIssue: NormalizedIssue = { ...issue };
    let status: NormalizedIssue['verifyStatus'] = 'kept';
    let reason = v.reason;

    if (effectiveVerdict === 'reject') {
      if (v.confidence >= threshold) {
        status = 'rejected';
        rejectedCount++;
      } else {
        status = 'kept';
        keptCount++;
        reason = `置信度未达驳回阈值（${Math.round(v.confidence * 100)}% < ${Math.round(threshold * 100)}%），已保留待人工确认：${v.reason}`;
      }
    } else if (effectiveVerdict === 'downgrade' && config.allowDowngrade && v.severity) {
      const oldSev = (issue.severity ?? '').trim().toLowerCase();
      const oldRank = SEVERITY_RANK[oldSev] ?? 0;
      const newRank = SEVERITY_RANK[v.severity] ?? 0;
      if (oldRank > 0 && newRank > 0 && newRank < oldRank) {
        nextIssue.originalSeverity = oldSev;
        nextIssue.severity = v.severity;
        status = 'downgraded';
        downgradedCount++;
      } else {
        keptCount++;
      }
    } else {
      keptCount++;
    }

    if (
      status !== 'rejected' &&
      config.allowRewrite &&
      v.rewrittenDescription &&
      needsConciseRewrite(issue.description)
    ) {
      nextIssue.description = v.rewrittenDescription;
      rewrittenCount++;
    }

    nextIssue.verifyStatus = status;
    nextIssue.verifyReason = reason;
    nextIssue.verifyConfidence = Math.round(v.confidence * 100) / 100;
    return nextIssue;
  });

  const summary =
    rejectedCount > 0 || downgradedCount > 0
      ? buildVerifiedSummary(updatedIssues)
      : opts.report.summary;

  const stats: VerifyStats = {
    enabled: true,
    mode: config.mode,
    providerLabel: provider.label,
    inputCount: candidates.length,
    keptCount,
    downgradedCount,
    rejectedCount,
    deepCheckedCount,
    rewrittenCount,
    elapsedMs: Date.now() - startedAt,
    inputTokens,
    outputTokens,
    ...(toolCalls > 0 ? { toolCalls } : {}),
  };

  opts.logs?.info(
    'task',
    `#${opts.task.id} 二次核对完成：保留 ${keptCount} · 降级 ${downgradedCount} · 拦截 ${rejectedCount}${deepCheckedCount ? ` · 深度查证 ${deepCheckedCount}` : ''} (${stats.elapsedMs}ms)`
  );

  return {
    report: { ...opts.report, summary, issues: updatedIssues },
    stats,
  };
}

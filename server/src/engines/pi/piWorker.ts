import type { PiJob, PiMcpToolStats, PiReply, PiResult, PiStats } from './contracts.js';
import type { NormalizedIssue } from '../types.js';
import { canRetry, type ReviewFailure } from '../../tasks/rateLimit.js';
import { createPiStats, PiReviewError, runPiReview, scrubPiError } from './piRuntime.js';
import { skippedFilesNote } from './piPaths.js';
import { mergePiIssues } from './piTools.js';

export { skippedFilesNote } from './piPaths.js';

// One process per task. Autonomous mode runs a single session for the whole node;
// legacy-chunk mode gives each chunk a separate conversation under one turn budget.
async function review(job: PiJob, signal: AbortSignal, stats: PiStats): Promise<PiResult> {
  const { chunks, skippedFiles = [], ...input } = job;
  if (job.diffIndex) {
    signal.throwIfAborted();
    stats.chunks = 1;
    stats.chunk = 1;
    const result = await runPiReview(
      {
        ...input,
        diff: chunks[0]?.diff ?? '',
        changedFiles: job.diffIndex.files.map((f) => f.file),
        skippedFiles,
      },
      signal,
      stats,
      (progress) => { if (process.connected) process.send!({ progress }); }
    );
    const note = skippedFilesNote(skippedFiles, job.config.language);
    return {
      report: {
        summary: [result.report.summary, note].filter(Boolean).join('\n'),
        issues: mergePiIssues(result.report.issues),
      },
      stats: result.stats,
      ...(result.mcpToolStats ? { mcpToolStats: result.mcpToolStats } : {}),
    };
  }

  const summaries = new Set<string>();
  const issues: NormalizedIssue[] = [];
  const mergedMcpStats: PiMcpToolStats = {};
  if (!chunks.length) throw new Error('没有可评审的补丁');
  for (const [index, chunk] of chunks.entries()) {
    signal.throwIfAborted();
    // Reserve one final submission for each remaining patch.
    const maxTurns = job.config.maxTurns - stats.turns - (chunks.length - index - 1);
    if (maxTurns < 1) {
      throw new Error('剩余 Agent 轮数不足以评审全部补丁，请提高最大轮数或拆分提交');
    }
    stats.chunk = index + 1;
    const part = await runPiReview(
      { ...input, ...chunk, skippedFiles, config: { ...job.config, maxTurns } }, signal, stats,
      (progress) => { if (process.connected) process.send!({ progress }); }
    );
    summaries.add(part.report.summary);
    issues.push(...part.report.issues);
    if (part.mcpToolStats) {
      for (const [srv, s] of Object.entries(part.mcpToolStats)) {
        const cur = mergedMcpStats[srv] ??= { calls: 0, failures: 0 };
        cur.calls += s.calls;
        cur.failures += s.failures;
      }
    }
  }
  // The same finding may be reported by two chunks with different severities.
  return {
    report: { summary: [...summaries, skippedFilesNote(skippedFiles, job.config.language)].filter(Boolean).join('\n'), issues: mergePiIssues(issues) },
    stats,
    ...(Object.keys(mergedMcpStats).length > 0 ? { mcpToolStats: mergedMcpStats } : {}),
  };
}

const abort = new AbortController();
process.once('disconnect', () => abort.abort());
process.once('SIGTERM', () => abort.abort());
let started = false;
process.on('message', async (msg: unknown) => {
  if (!msg || typeof msg !== 'object') return;
  if ('type' in msg && (msg as { type?: string }).type === 'abort') {
    abort.abort();
    return;
  }
  if (started || !('config' in msg)) return;
  started = true;
  const job = msg as PiJob;
  let reply: PiReply;
  const stats = createPiStats(job);
  try {
    reply = { ok: true, result: await review(job, abort.signal, stats) };
  } catch (err) {
    const error = scrubPiError(err, job.provider.apiKey).slice(0, 600);
    const failure: ReviewFailure = (err instanceof PiReviewError && err.failure) || {
      kind: /ECONNRESET|ECONNREFUSED|ETIMEDOUT|fetch failed|temporarily unavailable/i.test(error)
        ? 'transient' : 'permanent',
    };
    reply = {
      ok: false,
      stats,
      error,
      failure,
      retryable: canRetry(failure),
    };
  }
  if (process.connected) process.send!(reply, () => process.disconnect?.());
});

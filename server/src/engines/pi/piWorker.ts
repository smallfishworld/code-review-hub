import type { PiJob, PiReply, PiResult, PiStats } from './contracts.js';
import type { NormalizedIssue } from '../types.js';
import { canRetry, type ReviewFailure } from '../../tasks/rateLimit.js';
import { PiReviewError, runPiReview, scrubPiError } from './piRuntime.js';
import { mergePiIssues } from './piTools.js';

/** Appended to the summary when unreviewable files were left out of the patch. */
export function skippedFilesNote(files: string[], language: string): string {
  if (files.length === 0) return '';
  return /中|zh|chinese/i.test(language)
    ? `未纳入评审的文件（二进制或受保护路径）：${files.join('、')}`
    : `Not reviewed (binary or protected paths): ${files.join(', ')}`;
}

// One process per task. Each chunk gets a new conversation, but all chunks
// share one time and turn budget. Failed chunks never produce partial reports.
async function review(job: PiJob, signal: AbortSignal): Promise<PiResult> {
  const { chunks, skippedFiles = [], ...input } = job;
  const summaries = new Set<string>();
  const issues: NormalizedIssue[] = [];
  const stats: PiStats = {
    turns: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0, files: new Set(chunks.flatMap((chunk) => chunk.changedFiles)).size,
  };
  if (!chunks.length) throw new Error('没有可评审的补丁');
  for (const [index, chunk] of chunks.entries()) {
    signal.throwIfAborted();
    // Reserve one final submission for each remaining patch.
    const maxTurns = job.config.maxTurns - stats.turns - (chunks.length - index - 1);
    if (maxTurns < 1) {
      throw new Error('剩余 Agent 轮数不足以评审全部补丁，请提高最大轮数或拆分提交');
    }
    const part = await runPiReview({ ...input, ...chunk, skippedFiles, config: { ...job.config, maxTurns } }, signal);
    summaries.add(part.report.summary);
    issues.push(...part.report.issues);
    stats.turns += part.stats.turns;
    stats.toolCalls += part.stats.toolCalls;
    stats.inputTokens += part.stats.inputTokens;
    stats.outputTokens += part.stats.outputTokens;
  }
  // The same finding may be reported by two chunks with different severities.
  return {
    report: { summary: [...summaries, skippedFilesNote(skippedFiles, job.config.language)].filter(Boolean).join('\n'), issues: mergePiIssues(issues) },
    stats,
  };
}

const abort = new AbortController();
process.once('disconnect', () => abort.abort());
process.once('message', async (job: PiJob) => {
  let reply: PiReply;
  try {
    reply = { ok: true, result: await review(job, abort.signal) };
  } catch (err) {
    const error = scrubPiError(err, job.provider.apiKey).slice(0, 600);
    const failure: ReviewFailure = (err instanceof PiReviewError && err.failure) || {
      kind: /ECONNRESET|ECONNREFUSED|ETIMEDOUT|fetch failed|temporarily unavailable/i.test(error)
        ? 'transient' : 'permanent',
    };
    reply = {
      ok: false,
      error,
      failure,
      retryable: canRetry(failure),
    };
  }
  if (process.connected) process.send!(reply, () => process.disconnect?.());
});

/**
 * Failure text that reports a model request rejected for rate limiting
 * (HTTP 429). A gateway quota recovers per minute, so a review failed this
 * way is worth rerunning — but only after waiting out the quota window, not
 * after the usual few seconds.
 */
const RATE_LIMIT_RE = /\b429\b|rate[_ ]?limit|调用频率|too many requests/i;

/** Whether a failure reason reports rate limiting. */
export function isRateLimitedFailure(error: string | null | undefined): boolean {
  return Boolean(error) && RATE_LIMIT_RE.test(error!);
}

/**
 * An ocr error line that reports rate limiting. Anchored on the prefixes ocr
 * uses when a model request fails a group: its failure summary also prints a
 * retry report that mentions recovered retries ("rate limited"), and only a
 * request that actually failed the review justifies the wait.
 */
const RATE_LIMITED_OCR_LINE_RE =
  /^(?:\[ocr\]\s*)?(?:LLM completion error:|Review filter failed for group|Subtask error for group|Round \d+ failed for group).*?(?:\b429\b|rate[_ ]?limit|调用频率|too many requests)/i;

/** Whether one complete ocr output line reports a rate-limited request. */
export function isRateLimitedOcrLine(line: string): boolean {
  return RATE_LIMITED_OCR_LINE_RE.test(line);
}

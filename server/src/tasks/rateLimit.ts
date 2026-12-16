/** Only normalized, non-sensitive failure metadata crosses the engine boundary. */
export type ReviewFailure =
  | { kind: 'rate-limit'; retryAfterMs?: number }
  | { kind: 'quota-exhausted' | 'environment' | 'transient' | 'permanent' };

export interface FailureHints {
  failure?: ReviewFailure;
  retryable?: boolean;
  /** Compatibility with executors that can explicitly rule out a 429. */
  rateLimited?: boolean;
}

const QUOTA = /\b(?:insufficient_quota|billing_hard_limit_reached|insufficient_balance|credit_balance_too_low)\b|余额不足|额度已耗尽/i;
const LIMIT = /\brate[ _-]limit(?:ed|ing|_error|_exceeded)?\b|\btoo many requests\b|调用频率.*(?:超限|过高)/i;
const STATUS = /^(?:HTTP(?:\/[\d.]+)?\s+)?([45]\d\d)(?=[:\s]|$)/i;
const MODEL_ERROR = /^(?:\[ocr\]\s*)?(?:LLM completion error:|LLM call failed:)\s*/i;
const ENDPOINT = /^POST "https?:\/\/[^"]+":\s*/i;
const ENVIRONMENT = /review incomplete|read SVN revision file|svn cat|svn info url|SVN 服务器访问超时|SVN 凭据|工作副本准备失败|CodeGraph .*失败|无法启动 ocr|仓库地址协议/i;

/** Retry-After is either delay-seconds or an HTTP date, never a number scraped from a log. */
export function parseRetryAfter(value: string | undefined, now = Date.now()): number | undefined {
  const raw = value?.trim();
  if (!raw) return undefined;
  if (/^\d+$/.test(raw)) return Math.min(Number(raw) * 1000, Number.MAX_SAFE_INTEGER);
  if (!/^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(raw)) return undefined;
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

/** Inspect the provider error, not the complete CLI transcript or arbitrary task metadata. */
export function modelFailure(reason: string, status?: number, retryAfterMs?: number): ReviewFailure | undefined {
  if (QUOTA.test(reason)) return { kind: 'quota-exhausted' };
  if (status === 429 || ((status === undefined || status < 400) && LIMIT.test(reason))) {
    return { kind: 'rate-limit', retryAfterMs };
  }
  if (status !== undefined && status >= 400) {
    return { kind: status === 408 || status >= 500 ? 'transient' : 'permanent' };
  }
  return undefined;
}

// OCR quotes its group label with Go %q. The label is a file path, not part
// of the error. Filter failures and later-round warnings keep prior findings.
const FAILED_GROUP = /^(?:\[ocr\]\s*)?Subtask error for group "(?:[^"\\]|\\.)*":\s*(.*)$/i;
export function ocrLineFailure(line: string): ReviewFailure | undefined {
  const group = FAILED_GROUP.exec(line);
  const cause = group?.[1] ?? line;
  if (!group && !MODEL_ERROR.test(line)) return undefined;
  if (group && ENVIRONMENT.test(cause) && !MODEL_ERROR.test(cause)) return { kind: 'environment' };
  const reason = cause.replace(MODEL_ERROR, '').replace(ENDPOINT, '');
  const status = STATUS.exec(reason)?.[1];
  if (reason === cause && !status && !/^(?:too many requests\b|rate[ _-]limit|调用频率)/i.test(reason)) return undefined;
  return modelFailure(reason, status ? Number(status) : undefined);
}

// A complete rerun cannot fix a permanent failure in another group, even
// if some groups were also throttled. The order of parallel output can vary.
const PRIORITY = { transient: 1, 'rate-limit': 2, environment: 3, permanent: 4, 'quota-exhausted': 5 };
export function mergeFailure(current?: ReviewFailure, next?: ReviewFailure): ReviewFailure | undefined {
  return next && (!current || PRIORITY[next.kind] > PRIORITY[current.kind]) ? next : current;
}

/** Last resort for text-only adapters, never used for an explicit negative result. */
function textFailure(error: string): ReviewFailure | undefined {
  let failure: ReviewFailure | undefined;
  for (const line of error.split(/\r?\n/)) {
    const providerJson = /^\{.*"(?:code|type)"\s*:\s*"(?:rate_limit_(?:error|exceeded)|insufficient_quota)"/i.test(line);
    const reason = line.replace(ENDPOINT, '');
    const status = STATUS.exec(reason)?.[1];
    const direct = providerJson || reason !== line || /^(?:HTTP(?:\/[\d.]+)? 429\b|429 Too Many Requests\b|Too many requests\b|rate limited\b)/i.test(line);
    failure = mergeFailure(failure, direct ? modelFailure(reason, status ? Number(status) : undefined) : ocrLineFailure(line));
  }
  return failure;
}

export function isRateLimitedFailure(error: string | null | undefined): boolean {
  return !!error && textFailure(error)?.kind === 'rate-limit';
}

export function classifyFailure(hints: FailureHints, error: string | null, exitCode: number | null): ReviewFailure {
  if (hints.failure) return hints.failure;
  if (hints.rateLimited === true) return { kind: 'rate-limit' };
  if (hints.rateLimited === undefined && error) {
    const inferred = textFailure(error);
    if (inferred) return inferred;
  }
  if (hints.retryable === true) return { kind: 'transient' };
  if (error && ENVIRONMENT.test(error)) return { kind: 'environment' };
  return { kind: !error && exitCode === 0 ? 'permanent' : 'transient' };
}

export function canRetry(failure: ReviewFailure): boolean {
  return failure.kind === 'transient' || failure.kind === 'rate-limit';
}

/** A null delay means do not retry. Don't shorten an excessive server delay to fit a timer. */
export function retryDelay(
  failure: ReviewFailure, attempt: number, ordinaryMs: number, baseMs: number
): number | null {
  if (!canRetry(failure)) return null;
  if (failure.kind !== 'rate-limit') return ordinaryMs;
  if (failure.retryAfterMs !== undefined) {
    return failure.retryAfterMs >= 0 && failure.retryAfterMs <= 15 * 60_000 ? failure.retryAfterMs : null;
  }
  const delay = baseMs * 2 ** attempt;
  return Math.min(300_000, delay + Math.floor(Math.random() * delay * 0.1));
}

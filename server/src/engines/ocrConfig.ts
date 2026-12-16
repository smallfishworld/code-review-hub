/**
 * Per-engine settings of the `ocr` adapter, stored in `engine.config`.
 *
 * Both fields map 1:1 onto `ocr review` flags and bound how many model
 * requests one review may have in flight. ocr itself defaults to 8 parallel
 * file groups with no cap on in-flight requests, which overruns the
 * per-minute quota (QPM) of most LLM gateways and fails the review with
 * HTTP 429.
 */
export interface OcrConfig {
  /** `--concurrency`: max concurrent file-group subtasks. */
  concurrency: number;
  /** `--llm-max-concurrency`: max in-flight model requests per review process; 0 = unlimited. */
  llmMaxConcurrency: number;
}

export const OCR_DEFAULTS: Readonly<OcrConfig> = { concurrency: 8, llmMaxConcurrency: 4 };

/** Upper bound of both fields; catches typos without limiting real needs. */
const MAX_CONCURRENCY = 64;

/** Validate and normalize engine.config for an ocr engine row. */
export function parseOcrConfig(input: unknown): OcrConfig {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('ocr 配置必须是对象');
  if (Object.keys(input).some((key) => !Object.hasOwn(OCR_DEFAULTS, key))) {
    throw new Error('ocr 配置包含未知字段');
  }
  const config = { ...OCR_DEFAULTS, ...input };
  if (!Number.isInteger(config.concurrency) || config.concurrency < 1 || config.concurrency > MAX_CONCURRENCY) {
    throw new Error('分组并发数须为 1 到 64 的整数');
  }
  if (
    !Number.isInteger(config.llmMaxConcurrency) ||
    config.llmMaxConcurrency < 0 ||
    config.llmMaxConcurrency > MAX_CONCURRENCY
  ) {
    throw new Error('LLM 请求并发上限须为 0 到 64 的整数（0 表示不限制）');
  }
  return config;
}

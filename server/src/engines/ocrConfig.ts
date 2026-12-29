/**
 * Per-engine settings of the `ocr` adapter, stored in `engine.config`.
 *
 * Concurrency fields map 1:1 onto `ocr review` flags and bound how many model
 * requests one review may have in flight. ocr itself defaults to 8 parallel
 * file groups with no cap on in-flight requests, which overruns the
 * per-minute quota (QPM) of most LLM gateways and fails the review with
 * HTTP 429.
 *
 * `ruleMode`, `effort`, and `instructions` control false-positive reduction
 * and concise output formatting via the isolated `$HOME/.opencodereview/rule.json`.
 */
export type OcrRuleMode = 'focused' | 'builtin';
export type OcrEffort = '' | 'low' | 'medium' | 'high';

export interface OcrConfig {
  /** `--concurrency`: max concurrent file-group subtasks. */
  concurrency: number;
  /** `--llm-max-concurrency`: max in-flight model requests per review process; 0 = unlimited. */
  llmMaxConcurrency: number;
  /** `focused` replaces ocr's noisy built-in rules; `builtin` keeps them. */
  ruleMode: OcrRuleMode;
  /** `--effort`: review effort preset; empty string leaves ocr's default. */
  effort: OcrEffort;
  /** Optional custom review instructions appended to the isolated rule.json. */
  instructions: string;
}

export const OCR_DEFAULTS: Readonly<OcrConfig> = {
  concurrency: 8,
  llmMaxConcurrency: 4,
  ruleMode: 'focused',
  effort: '',
  instructions: '',
};

/** Upper bound of both concurrency fields; catches typos without limiting real needs. */
const MAX_CONCURRENCY = 64;
const MAX_INSTRUCTIONS_LEN = 8000;
const VALID_RULE_MODES = new Set<string>(['focused', 'builtin']);
const VALID_EFFORTS = new Set<string>(['', 'low', 'medium', 'high']);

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
  if (typeof config.ruleMode !== 'string' || !VALID_RULE_MODES.has(config.ruleMode)) {
    throw new Error('规则模式须为 focused 或 builtin');
  }
  if (typeof config.effort !== 'string' || !VALID_EFFORTS.has(config.effort)) {
    throw new Error('审查深度须为空或 low / medium / high');
  }
  if (typeof config.instructions !== 'string' || config.instructions.length > MAX_INSTRUCTIONS_LEN) {
    throw new Error('自定义评审规则须为不超过 8000 字符的文本');
  }
  return config;
}

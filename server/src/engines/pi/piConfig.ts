import type { PiConfig } from './contracts.js';

export const PI_DEFAULTS: Readonly<PiConfig> = {
  mode: 'legacy-chunk',
  language: '简体中文',
  thinkingLevel: 'medium',
  maxTurns: 500,
  tokenBudget: 0,
  timeoutSec: 3600,
  useMemory: true,
  instructions: '',
  reasoning: 'auto',
  contextWindow: 128_000,
  maxOutputTokens: 0,
  unreviewable: 'fail',
  largeHunks: 'split',
  maxChunks: 100,
  maxPatchKiB: 3200,
  chunkKiB: 0,
  maxTokensField: 'default',
  ignorePatterns: [],
};

/** Keep provider credentials and arbitrary CLI/extension settings out of engine.config. */
export function parsePiConfig(input: unknown): PiConfig {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Pi 配置必须是对象');
  if (Object.keys(input).some((key) => !Object.hasOwn(PI_DEFAULTS, key))) {
    throw new Error('Pi 配置包含未知字段');
  }
  const config = { ...PI_DEFAULTS, ...input };
  if (!['legacy-chunk', 'autonomous'].includes(config.mode as string)) {
    throw new Error('Pi 运行模式无效');
  }
  if (typeof config.language !== 'string' || !config.language.trim()) {
    throw new Error('评审语言不能为空');
  }
  if (!['off', 'low', 'medium', 'high'].includes(config.thinkingLevel)) {
    throw new Error('无效的推理强度');
  }
  const minTurns = config.mode === 'autonomous' ? 0 : 1;
  if (!Number.isSafeInteger(config.maxTurns) || config.maxTurns < minTurns) {
    throw new Error(config.mode === 'autonomous'
      ? '自主评审模式下 Agent 最大轮数须为非负整数（0 表示不限制）'
      : 'Agent 最大轮数须为正整数');
  }
  if (!Number.isSafeInteger(config.tokenBudget) || config.tokenBudget < 0) {
    throw new Error('Token 预算须为非负安全整数');
  }
  if (!Number.isSafeInteger(config.timeoutSec) || config.timeoutSec < 30) {
    throw new Error('超时时间须为至少 30 秒的整数');
  }
  if (typeof config.useMemory !== 'boolean') throw new Error('项目记忆开关须为布尔值');
  if (typeof config.instructions !== 'string') {
    throw new Error('自定义评审规则须为文本');
  }
  if (!['auto', 'supported', 'none'].includes(config.reasoning as string)) {
    throw new Error('推理能力声明无效');
  }
  if (!Number.isSafeInteger(config.contextWindow) || config.contextWindow < 2048) {
    throw new Error('上下文窗口须为至少 2048 的整数');
  }
  if (
    !Number.isSafeInteger(config.maxOutputTokens) ||
    (config.maxOutputTokens !== 0 && config.maxOutputTokens < 256)
  ) {
    throw new Error('单次最大输出须为 0（自动）或至少 256 的整数');
  }
  if (!['fail', 'skip'].includes(config.unreviewable as string)) {
    throw new Error('不可评审内容处理方式无效');
  }
  if (!Number.isSafeInteger(config.maxChunks) || config.maxChunks < 1) {
    throw new Error('补丁块数上限须为正整数');
  }
  if (!Number.isSafeInteger(config.maxPatchKiB) || config.maxPatchKiB < 1) {
    throw new Error('补丁采集上限须为正整数');
  }
  if (!Number.isSafeInteger(config.chunkKiB) || config.chunkKiB < 0) {
    throw new Error('单块容量须为非负整数，0 表示自动');
  }
  if (!['fail', 'split'].includes(config.largeHunks as string)) {
    throw new Error('超大差异段处理方式无效');
  }
  if (!['default', 'max_tokens'].includes(config.maxTokensField as string)) {
    throw new Error('输出上限参数无效');
  }
  if (!Array.isArray(config.ignorePatterns) || config.ignorePatterns.some((p) => typeof p !== 'string' || p.length > 200)) {
    throw new Error('忽略路径模式须为字符串数组');
  }
  return {
    ...config,
    language: config.language.trim(),
    ignorePatterns: config.ignorePatterns.map((p) => p.trim()).filter(Boolean),
  };
}

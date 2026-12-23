import type { PiConfig } from './contracts.js';

export const MAX_CHUNKS = 1000;
export const MAX_PATCH_KIB = 16384;

export const PI_DEFAULTS: Readonly<PiConfig> = {
  language: '简体中文',
  thinkingLevel: 'medium',
  maxTurns: 200,
  tokenBudget: 0,
  timeoutSec: 3600,
  useMemory: true,
  instructions: '',
  reasoning: 'auto',
  contextWindow: 128_000,
  unreviewable: 'fail',
  largeHunks: 'split',
  maxChunks: 100,
  maxPatchKiB: 3200,
  maxTokensField: 'default',
};

/** Keep provider credentials and arbitrary CLI/extension settings out of engine.config. */
export function parsePiConfig(input: unknown): PiConfig {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Pi 配置必须是对象');
  if (Object.keys(input).some((key) => !Object.hasOwn(PI_DEFAULTS, key))) {
    throw new Error('Pi 配置包含未知字段');
  }
  const config = { ...PI_DEFAULTS, ...input };
  if (typeof config.language !== 'string' || !config.language.trim() || config.language.length > 40) {
    throw new Error('评审语言须为 1 到 40 个字符');
  }
  if (!['off', 'low', 'medium', 'high'].includes(config.thinkingLevel)) {
    throw new Error('无效的推理强度');
  }
  if (!Number.isInteger(config.maxTurns) || config.maxTurns < 1 || config.maxTurns > 1000) {
    throw new Error('Agent 最大轮数须为 1 到 1000 的整数');
  }
  if (!Number.isSafeInteger(config.tokenBudget) || config.tokenBudget < 0) {
    throw new Error('Token 预算须为非负安全整数');
  }
  if (!Number.isInteger(config.timeoutSec) || config.timeoutSec < 30 || config.timeoutSec > 7200) {
    throw new Error('超时时间须为 30 到 7200 秒的整数');
  }
  if (typeof config.useMemory !== 'boolean') throw new Error('项目记忆开关须为布尔值');
  if (typeof config.instructions !== 'string' || config.instructions.length > 8000) {
    throw new Error('自定义评审规则最多 8000 个字符');
  }
  if (!['auto', 'supported', 'none'].includes(config.reasoning as string)) {
    throw new Error('推理能力声明无效');
  }
  if (!Number.isInteger(config.contextWindow) || config.contextWindow < 2048 || config.contextWindow > 2_000_000) {
    throw new Error('上下文窗口须为 2048 到 2000000 的整数');
  }
  if (!['fail', 'skip'].includes(config.unreviewable as string)) {
    throw new Error('不可评审内容处理方式无效');
  }
  if (!Number.isInteger(config.maxChunks) || config.maxChunks < 1 || config.maxChunks > MAX_CHUNKS) {
    throw new Error(`补丁块数上限须为 1 到 ${MAX_CHUNKS} 的整数`);
  }
  if (!Number.isInteger(config.maxPatchKiB) || config.maxPatchKiB < 1 || config.maxPatchKiB > MAX_PATCH_KIB) {
    throw new Error(`补丁采集上限须为 1 到 ${MAX_PATCH_KIB} KiB 的整数`);
  }
  if (!['fail', 'split'].includes(config.largeHunks as string)) {
    throw new Error('超大差异段处理方式无效');
  }
  if (!['default', 'max_tokens'].includes(config.maxTokensField as string)) {
    throw new Error('输出上限参数无效');
  }
  return { ...config, language: config.language.trim() };
}

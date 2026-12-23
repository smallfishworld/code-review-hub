export type PiCliCredentialMode = 'hub-provider' | 'local-pi';

export interface PiCliConfig {
  language: string;
  thinkingLevel: 'off' | 'low' | 'medium' | 'high';
  timeoutSec: number;
  useMemory: boolean;
  instructions: string;
  unreviewable: 'fail' | 'skip';
  maxPatchKiB: number;
  /** 'hub-provider' isolates PI_CODING_AGENT_DIR with Hub's provider; 'local-pi' reuses host Pi login. */
  credentialMode: PiCliCredentialMode;
  /** Optional explicit path or command name for `pi`; empty = search PATH for `pi`. */
  piBin: string;
  /** Additional glob/filename patterns skipped from review. */
  ignorePatterns: string[];
}

export const PI_CLI_DEFAULTS: Readonly<PiCliConfig> = {
  language: '简体中文',
  thinkingLevel: 'medium',
  timeoutSec: 3600,
  useMemory: true,
  instructions: '',
  unreviewable: 'skip',
  maxPatchKiB: 3200,
  credentialMode: 'hub-provider',
  piBin: '',
  ignorePatterns: [],
};

const UNSAFE_BIN_CHARS = /[\0\r\n;&|`$<>]/;

export function parsePiCliConfig(input: unknown): PiCliConfig {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('本机 Pi CLI 配置必须是对象');
  }
  if (Object.keys(input).some((key) => !Object.hasOwn(PI_CLI_DEFAULTS, key))) {
    throw new Error('本机 Pi CLI 配置包含未知字段');
  }
  const config = { ...PI_CLI_DEFAULTS, ...input };
  if (typeof config.language !== 'string' || !config.language.trim()) {
    throw new Error('评审语言不能为空');
  }
  if (!['off', 'low', 'medium', 'high'].includes(config.thinkingLevel)) {
    throw new Error('无效的推理强度');
  }
  if (!Number.isSafeInteger(config.timeoutSec) || config.timeoutSec < 30) {
    throw new Error('超时时间须为至少 30 秒的整数');
  }
  if (typeof config.useMemory !== 'boolean') throw new Error('项目记忆开关须为布尔值');
  if (typeof config.instructions !== 'string') throw new Error('自定义评审规则须为文本');
  if (!['fail', 'skip'].includes(config.unreviewable as string)) {
    throw new Error('不可评审内容处理方式无效');
  }
  if (!Number.isSafeInteger(config.maxPatchKiB) || config.maxPatchKiB < 1) {
    throw new Error('补丁采集上限须为正整数');
  }
  if (!['hub-provider', 'local-pi'].includes(config.credentialMode as string)) {
    throw new Error('凭据模式无效');
  }
  if (typeof config.piBin !== 'string' || config.piBin.length > 500 || UNSAFE_BIN_CHARS.test(config.piBin)) {
    throw new Error('Pi 可执行路径无效');
  }
  if (!Array.isArray(config.ignorePatterns) || config.ignorePatterns.some((p) => typeof p !== 'string' || p.length > 200)) {
    throw new Error('忽略路径模式须为字符串数组');
  }
  return {
    ...config,
    language: config.language.trim(),
    piBin: config.piBin.trim(),
    ignorePatterns: config.ignorePatterns.map((p) => p.trim()).filter(Boolean),
  };
}

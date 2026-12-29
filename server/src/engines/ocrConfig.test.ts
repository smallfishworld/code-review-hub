import { OCR_DEFAULTS, parseOcrConfig } from './ocrConfig.js';
import { describe, expect, it } from 'vitest';

describe('ocr engine config', () => {
  it('fills an empty config with the defaults, so engines created before the settings exist are capped too', () => {
    expect(parseOcrConfig({})).toEqual(OCR_DEFAULTS);
    expect(parseOcrConfig({ llmMaxConcurrency: 0 })).toEqual({
      ...OCR_DEFAULTS,
      llmMaxConcurrency: 0,
    });
    expect(parseOcrConfig({ ruleMode: 'builtin', effort: 'low', instructions: 'Check SQL' })).toEqual({
      concurrency: 8,
      llmMaxConcurrency: 4,
      ruleMode: 'builtin',
      effort: 'low',
      instructions: 'Check SQL',
    });
  });

  it('rejects anything that is not a settings object', () => {
    for (const input of [null, undefined, 'concurrency', 4, [], [{ concurrency: 2 }]]) {
      expect(() => parseOcrConfig(input)).toThrow('ocr 配置必须是对象');
    }
  });

  it('rejects unknown fields instead of storing arbitrary CLI settings', () => {
    expect(() => parseOcrConfig({ concurrency: 2, apiKey: 'secret' })).toThrow('ocr 配置包含未知字段');
  });

  it.each([
    ['concurrency', 0], ['concurrency', 65], ['concurrency', 2.5], ['concurrency', '4'], ['concurrency', null],
    ['llmMaxConcurrency', -1], ['llmMaxConcurrency', 65], ['llmMaxConcurrency', 1.5], ['llmMaxConcurrency', '0'],
    ['ruleMode', 'strict'], ['ruleMode', null], ['ruleMode', 1],
    ['effort', 'extreme'], ['effort', null], ['effort', 'HIGH'],
    ['instructions', 123], ['instructions', null], ['instructions', 'x'.repeat(8001)],
  ])('rejects an invalid %s value %j', (key, value) => {
    expect(() => parseOcrConfig({ [key]: value })).toThrow();
  });

  it('names the valid range in the message', () => {
    expect(() => parseOcrConfig({ concurrency: 0 })).toThrow('分组并发数须为 1 到 64 的整数');
    expect(() => parseOcrConfig({ llmMaxConcurrency: 65 })).toThrow('LLM 请求并发上限须为 0 到 64 的整数（0 表示不限制）');
    expect(() => parseOcrConfig({ ruleMode: 'invalid' })).toThrow('规则模式须为 focused 或 builtin');
    expect(() => parseOcrConfig({ effort: 'invalid' })).toThrow('审查深度须为空或 low / medium / high');
    expect(() => parseOcrConfig({ instructions: 'a'.repeat(8001) })).toThrow('自定义评审规则须为不超过 8000 字符的文本');
  });
});

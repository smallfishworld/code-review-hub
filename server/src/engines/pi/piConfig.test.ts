import { DEFAULT_CONTEXT_WINDOW, completionRoom, estimateTokens, piLimitsFor } from './piLimits.js';
import { PI_DEFAULTS, parsePiConfig } from './piConfig.js';
import { describe, expect, it } from 'vitest';

const limits = (contextWindow: number, rest: object) => ({ contextWindow, ...rest });

describe('Pi engine config', () => {
  it('fills missing fields and keeps explicit policies', () => {
    expect(parsePiConfig({})).toEqual(PI_DEFAULTS);
    expect(parsePiConfig({ language: ' English ' })).toMatchObject({ language: 'English' });
    const local = parsePiConfig({
      reasoning: 'supported', contextWindow: 8192, unreviewable: 'skip', largeHunks: 'split', maxTokensField: 'max_tokens',
    });
    expect(local).toMatchObject({
      reasoning: 'supported', contextWindow: 8192, unreviewable: 'skip', largeHunks: 'split', maxTokensField: 'max_tokens',
    });
  });

  it.each([
    ['maxChunks', 0], ['maxChunks', 1001], ['maxChunks', 1.5], ['maxPatchKiB', -1], ['maxPatchKiB', 16385],
    ['maxTurns', 1001], ['tokenBudget', -1], ['tokenBudget', 2.5],
    ['reasoning', 'yes'], ['reasoning', true], ['contextWindow', 2047], ['contextWindow', 2_000_001],
    ['contextWindow', 8192.5], ['unreviewable', 'ignore'], ['largeHunks', 'truncate'], ['maxTokensField', 'max_completion_tokens'],
  ])('rejects an invalid %s value %j', (key, value) => {
    expect(() => parsePiConfig({ [key]: value })).toThrow();
  });
});

describe('Pi prompt limits', () => {
  it('allocates 64000 bytes at the default context window', () => {
    expect(piLimitsFor(DEFAULT_CONTEXT_WINDOW)).toEqual(limits(128_000, {
      chunkBytes: 64_000, memoryChars: 20_000, toolChars: 14_000, maxTokens: 8192,
    }));
  });

  it.each([
    [8192, { chunkBytes: 4096, memoryChars: 1280, toolChars: 3000, maxTokens: 8192 }],
    [4096, { chunkBytes: 2048, memoryChars: 640, toolChars: 3000, maxTokens: 4096 }],
    [32768, { chunkBytes: 16 * 1024, memoryChars: 5120, toolChars: 3584, maxTokens: 8192 }],
    [2048, { chunkBytes: 2048, memoryChars: 320, toolChars: 3000, maxTokens: 2048 }],
  ])('shrinks every budget for a %i-token window', (window, expected) => {
    expect(piLimitsFor(window)).toEqual(limits(window, expected));
  });

  it('defaults to splitting and caps large windows at 128 KiB', () => {
    expect(parsePiConfig({})).toMatchObject({ largeHunks: 'split', maxChunks: 100, maxPatchKiB: 3200 });
    expect(parsePiConfig({ largeHunks: 'fail' }).largeHunks).toBe('fail');
    expect(piLimitsFor(262_144).chunkBytes).toBe(128 * 1024);
    expect(piLimitsFor(2_000_000).chunkBytes).toBe(128 * 1024);
  });

  it('caps a completion to the room left after the prompt', () => {
    const small = piLimitsFor(4096);
    // A short prompt leaves the rest of the window to the completion.
    expect(completionRoom(small, 1350)).toBe(2490);
    // A long prompt binds: only what is left of the window is requested.
    expect(completionRoom(small, 3000)).toBe(840);
    expect(completionRoom(small, 4090)).toBe(0);
    expect(completionRoom(small, 5000)).toBe(0);
    // A large window never binds: the configured ceiling is used as in V1.
    expect(completionRoom(piLimitsFor(DEFAULT_CONTEXT_WINDOW), 60_000)).toBe(8192);
  });

  it('counts CJK text as about one token per character and Latin as four characters per token', () => {
    expect(estimateTokens('ab cd')).toBeCloseTo(1.25);
    expect(estimateTokens('评审意见')).toBeCloseTo(4);
  });
});

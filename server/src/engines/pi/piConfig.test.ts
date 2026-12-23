import { DEFAULT_CONTEXT_WINDOW, completionRoom, estimateTokens, piLimitsFor } from './piLimits.js';
import { PI_DEFAULTS, parsePiConfig } from './piConfig.js';
import { startPiTimer } from './piTimer.js';
import { describe, expect, it, vi } from 'vitest';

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
    ['maxChunks', 0], ['maxChunks', Number.MAX_SAFE_INTEGER + 1], ['maxChunks', 1.5], ['maxPatchKiB', -1], ['maxPatchKiB', 1.5], ['chunkKiB', -1], ['chunkKiB', 0.5],
    ['maxTurns', 1.5], ['maxTurns', Number.MAX_SAFE_INTEGER + 1], ['tokenBudget', -1], ['tokenBudget', 2.5],
    ['reasoning', 'yes'], ['reasoning', true], ['contextWindow', 2047], ['contextWindow', Infinity],
    ['contextWindow', 8192.5], ['unreviewable', 'ignore'], ['largeHunks', 'truncate'], ['maxTokensField', 'max_completion_tokens'],
  ])('rejects an invalid %s value %j', (key, value) => {
    expect(() => parsePiConfig({ [key]: value })).toThrow();
  });
});

describe('Pi prompt limits', () => {
  it('allocates 64000 bytes at the default context window', () => {
    expect(piLimitsFor(DEFAULT_CONTEXT_WINDOW)).toEqual(limits(128_000, {
      chunkBytes: 64_000, memoryChars: 20_000, toolChars: 14_000, maxTokens: 16_384,
    }));
  });

  it.each([
    [8192, { chunkBytes: 4096, memoryChars: 1280, toolChars: 3000, maxTokens: 8192 }],
    [4096, { chunkBytes: 2048, memoryChars: 640, toolChars: 3000, maxTokens: 4096 }],
    [32768, { chunkBytes: 16 * 1024, memoryChars: 5120, toolChars: 3584, maxTokens: 16_384 }],
    [2048, { chunkBytes: 2048, memoryChars: 320, toolChars: 3000, maxTokens: 2048 }],
  ])('shrinks every budget for a %i-token window', (window, expected) => {
    expect(piLimitsFor(window)).toEqual(limits(window, expected));
  });

  it('keeps explicit limits above old caps and defaults new engines to 500 turns', () => {
    expect(parsePiConfig({}).maxTurns).toBe(500);
    const custom = { maxTurns: 3000, maxChunks: 2000, maxPatchKiB: 65536, chunkKiB: 256,
      contextWindow: 3000000, timeoutSec: 3000000, instructions: 'x'.repeat(9000) };
    expect(parsePiConfig(custom)).toMatchObject(custom);
    expect(parsePiConfig({ maxTurns: 20 }).maxTurns).toBe(20);
  });

  it('schedules long timeouts in steps without expiring early and cancels the active step', () => {
    vi.useFakeTimers();
    try {
      const expire = vi.fn();
      const cancel = startPiTimer(3000000, expire);
      startPiTimer(3000000, expire);
      vi.advanceTimersByTime(2999999999);
      expect(expire).not.toHaveBeenCalled();
      cancel();
      vi.advanceTimersByTime(1);
      expect(expire).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('supports automatic and custom chunk sizes above 128 KiB', () => {
    expect(parsePiConfig({})).toMatchObject({ largeHunks: 'split', maxChunks: 100, maxPatchKiB: 3200 });
    expect(parsePiConfig({ largeHunks: 'fail' }).largeHunks).toBe('fail');
    expect(piLimitsFor(262_144).chunkBytes).toBe(128 * 1024);
    expect(piLimitsFor(2_000_000).chunkBytes).toBe(1_000_000);
    expect(piLimitsFor(128000, 256).chunkBytes).toBe(256 * 1024);
  });

  it('caps a completion to the room left after the prompt', () => {
    const small = piLimitsFor(4096);
    // A short prompt leaves the rest of the window to the completion.
    expect(completionRoom(small, 1350)).toBe(2490);
    // A long prompt binds: only what is left of the window is requested.
    expect(completionRoom(small, 3000)).toBe(840);
    expect(completionRoom(small, 4090)).toBe(0);
    expect(completionRoom(small, 5000)).toBe(0);
    // A large window never binds: the model output ceiling is used instead of the old 8,192 cap.
    expect(completionRoom(piLimitsFor(DEFAULT_CONTEXT_WINDOW), 60_000)).toBe(16_384);
  });

  it('counts CJK text as about one token per character and Latin as four characters per token', () => {
    expect(estimateTokens('ab cd')).toBeCloseTo(1.25);
    expect(estimateTokens('评审意见')).toBeCloseTo(4);
  });
});

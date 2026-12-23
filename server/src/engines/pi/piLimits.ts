import type { PiLimits } from './contracts.js';

/** Context window assumed when neither provider, catalog nor engine declares one. */
export const DEFAULT_CONTEXT_WINDOW = 128_000;
/** Default completion ceiling for standard models when model capability is unknown. */
export const DEFAULT_MAX_OUTPUT_TOKENS = 16_384;
/** Default completion ceiling for reasoning models (thinking shares the output budget). */
export const DEFAULT_REASONING_MAX_OUTPUT_TOKENS = 32_768;

const MIN_CHUNK_BYTES = 2 * 1024;
const LEGACY_MAX_MEMORY_CHARS = 20_000;
const LARGE_WINDOW_MAX_MEMORY_CHARS = 32_000;
const LEGACY_MAX_TOOL_CHARS = 14_000;
const LARGE_WINDOW_MAX_TOOL_CHARS = 36_000;
const MIN_TOOL_CHARS = 3_000;

/**
 * Leave room for line numbers, tools, subsequent conversation and the report.
 * Windows above 128k (e.g. 200k large models) scale toolChars up to 36,000 and
 * memoryChars up to 32,000 to avoid excessive paging turns on large source files.
 */
export function piLimitsFor(
  contextWindow: number,
  chunkKiB = 0,
  maxOutputTokens = DEFAULT_MAX_OUTPUT_TOKENS
): PiLimits {
  const outputCap = maxOutputTokens > 0 ? maxOutputTokens : DEFAULT_MAX_OUTPUT_TOKENS;
  const largeWindow = contextWindow > DEFAULT_CONTEXT_WINDOW;
  const maxMemory = largeWindow ? LARGE_WINDOW_MAX_MEMORY_CHARS : LEGACY_MAX_MEMORY_CHARS;
  const maxTool = largeWindow ? LARGE_WINDOW_MAX_TOOL_CHARS : LEGACY_MAX_TOOL_CHARS;
  const toolRatio = largeWindow ? 0.15 : 0.109375;
  return {
    contextWindow,
    chunkBytes: chunkKiB ? chunkKiB * 1024 : Math.max(MIN_CHUNK_BYTES, Math.floor(contextWindow / 2)),
    memoryChars: Math.min(maxMemory, Math.floor(contextWindow * 0.15625)),
    toolChars: Math.min(maxTool, Math.max(MIN_TOOL_CHARS, Math.floor(contextWindow * toolRatio))),
    maxTokens: Math.min(outputCap, contextWindow),
  };
}

const WIDE_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;

/** Rough token count: one per CJK character, a quarter per other character. */
export function estimateTokens(text: string): number {
  const wide = (text.match(WIDE_CHAR) ?? []).length;
  return wide + (text.length - wide) / 4;
}

/**
 * A response is given up on once it runs past this multiple of its output
 * limit. A legitimate completion never exceeds the limit itself; counting
 * twice as much leaves room for text whose tokens are longer than estimated.
 */
export function outputOverrunLimit(maxTokens: number): number {
  return maxTokens * 2;
}

/**
 * Largest completion for one request: the configured ceiling, or what is left
 * of the window after the prompt when that is smaller.
 */
export function completionRoom(limits: PiLimits, promptTokens: number): number {
  return Math.max(0, Math.min(limits.maxTokens, limits.contextWindow - Math.ceil(promptTokens) - 256));
}

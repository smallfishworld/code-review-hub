import type { PiLimits } from './contracts.js';

/** Context window assumed when the engine does not declare one. */
export const DEFAULT_CONTEXT_WINDOW = 128_000;

const MAX_CHUNK_BYTES = 32 * 1024;
const MIN_CHUNK_BYTES = 2 * 1024;
const MAX_MEMORY_CHARS = 20_000;
const MAX_TOOL_CHARS = 14_000;
const MIN_TOOL_CHARS = 3_000;
const MAX_OUTPUT_TOKENS = 8_192;

/**
 * Prompt budgets for a declared context window. The default window reproduces
 * the V1 limits exactly; smaller windows shrink each budget proportionally so
 * a local 4k–8k model still sees whole hunks instead of a silently truncated prompt.
 */
export function piLimitsFor(contextWindow: number): PiLimits {
  return {
    contextWindow,
    // Roughly one eighth of the window, counting 4 bytes per token.
    chunkBytes: Math.min(MAX_CHUNK_BYTES, Math.max(MIN_CHUNK_BYTES, Math.floor(contextWindow / 2))),
    memoryChars: Math.min(MAX_MEMORY_CHARS, Math.floor(contextWindow * 0.15625)),
    toolChars: Math.min(MAX_TOOL_CHARS, Math.max(MIN_TOOL_CHARS, Math.floor(contextWindow * 0.109375))),
    // The window, not a share of it: a thinking model may spend most of a small
    // window on one answer. What the prompt takes is cut per request, see completionRoom.
    maxTokens: Math.min(MAX_OUTPUT_TOKENS, contextWindow),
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
 * of the window after the prompt when that is smaller. Small local servers
 * keep generating past the end of their window and then derail.
 */
export function completionRoom(limits: PiLimits, promptTokens: number): number {
  return Math.max(0, Math.min(limits.maxTokens, limits.contextWindow - Math.ceil(promptTokens) - 256));
}

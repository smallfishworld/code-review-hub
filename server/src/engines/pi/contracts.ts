import type { ReviewFailure } from '../../tasks/rateLimit.js';
import type { OcrProviderSettings } from '../../providers/ocrProviderConfig.js';
import type { NormalizedReport } from '../types.js';

export interface PiConfig {
  language: string;
  thinkingLevel: 'off' | 'low' | 'medium' | 'high';
  maxTurns: number;
  tokenBudget: number;
  timeoutSec: number;
  useMemory: boolean;
  instructions: string;
  /** Whether the selected model reasons: auto = infer from its name (V1). */
  reasoning: 'auto' | 'supported' | 'none';
  /** Context window of the selected model in tokens. */
  contextWindow: number;
  /** Binary or protected-path files: fail the review, or skip them and say so. */
  unreviewable: 'fail' | 'skip';
  /** A single hunk larger than one chunk: fail the review, or split it by lines. */
  largeHunks: 'fail' | 'split';
  maxChunks: number;
  maxPatchKiB: number;
  chunkKiB: number;
  /** Chat Completions output-limit parameter; `max_tokens` is what Ollama-like servers honour. */
  maxTokensField: 'default' | 'max_tokens';
}

/** Prompt budgets derived from the declared context window. */
export interface PiLimits {
  /** The declared context window in tokens. */
  contextWindow: number;
  /** Maximum size of one patch chunk in bytes. */
  chunkBytes: number;
  /** Maximum characters of project memory placed in a prompt. */
  memoryChars: number;
  /** Maximum characters returned by one tool call. */
  toolChars: number;
  /** Largest completion the model may produce for one request. */
  maxTokens: number;
}

/** Only the selected model credential crosses IPC. No DB or VCS credentials. */
export interface PiInput {
  workspacePath: string;
  diff: string;
  /** Adjacent lines from a split hunk, excluded from report anchors. */
  boundaryContext?: string;
  changedFiles: string[];
  /** Files excluded from review because they are binary or protected. */
  skippedFiles?: string[];
  memory?: string;
  node: string;
  commitMessage?: string;
  provider: OcrProviderSettings;
  config: PiConfig;
  /** Missing only in direct calls from tests; defaults reproduce V1. */
  limits?: PiLimits;
}

export interface PiStats {
  turns: number;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
  files: number;
  maxTurns?: number;
  modelLabel?: string;
  chunks?: number;
  chunk?: number;
  rejected?: number;
  repeated?: number;
  exhausted?: boolean;
  toolCounts?: Record<string, number>;
}

export interface PiResult {
  report: NormalizedReport;
  stats: PiStats;
}

export type PiChunk = Pick<PiInput, 'diff' | 'changedFiles' | 'boundaryContext'>;

export interface PiJob extends Omit<PiInput, keyof PiChunk> {
  chunks: PiChunk[];
}

export type PiReply = { ok: true; result: PiResult } | { ok: false; stats?: PiStats; error: string; retryable: boolean; failure?: ReviewFailure };

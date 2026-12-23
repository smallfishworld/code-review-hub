import type { ReviewFailure } from '../../tasks/rateLimit.js';
import type { OcrProviderSettings } from '../../providers/ocrProviderConfig.js';
import type { NormalizedReport } from '../types.js';

export type PiReviewMode = 'legacy-chunk' | 'autonomous';

export interface PiConfig {
  /** 'autonomous' = single-session on-demand diff review; 'legacy-chunk' = chunked sessions. */
  mode: PiReviewMode;
  language: string;
  thinkingLevel: 'off' | 'low' | 'medium' | 'high';
  /** Maximum turns; 0 = unlimited (allowed in autonomous mode, guarded by stall breaker & timeout). */
  maxTurns: number;
  tokenBudget: number;
  timeoutSec: number;
  useMemory: boolean;
  instructions: string;
  /** Whether the selected model reasons: auto = infer from provider/catalog/name. */
  reasoning: 'auto' | 'supported' | 'none';
  /** Context window of the selected model in tokens (used when provider does not specify one). */
  contextWindow: number;
  /** Single-response output token ceiling; 0 = follow provider/catalog/default capability. */
  maxOutputTokens: number;
  /** Binary or protected-path files: fail the review, or skip them and say so. */
  unreviewable: 'fail' | 'skip';
  /** A single hunk larger than one chunk (legacy-chunk mode): fail, or split by lines. */
  largeHunks: 'fail' | 'split';
  maxChunks: number;
  maxPatchKiB: number;
  chunkKiB: number;
  /** Chat Completions output-limit parameter; `max_tokens` is what Ollama-like servers honour. */
  maxTokensField: 'default' | 'max_tokens';
  /** Additional glob/filename patterns skipped from autonomous diff review (e.g. generated files). */
  ignorePatterns: string[];
}

/** Prompt budgets derived from the declared context window and model output capability. */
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

export interface PiDiffHunk {
  index: number;
  header: string;
  /** Raw hunk text; omitted (empty string) in IPC payloads once `numbered` and anchors are computed. */
  text: string;
  numbered: string;
  oldStart: number;
  newStart: number;
  newEnd: number;
  bytes: number;
}

export interface PiDiffFileEntry {
  file: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  header: string;
  hunks: PiDiffHunk[];
  totalBytes: number;
  addedLines: number;
  removedLines: number;
  deleted: boolean;
  /** Pre-computed IPC-safe line anchors so workers need not re-parse the full diff. */
  anchorRanges?: Array<[number, number]>;
  anchorRemoved?: Array<[number, number]>;
}

export interface PiSkippedFile {
  file: string;
  reason: 'binary' | 'protected' | 'encoding' | 'ignored';
}

export interface PiDiffIndex {
  files: PiDiffFileEntry[];
  skipped: PiSkippedFile[];
  totalHunks: number;
  totalBytes: number;
  inlined: boolean;
  inlinedDiff?: string;
}

export type PiMcpServerSpec =
  | {
      name: string;
      transport: 'stdio';
      command: string;
      args: string[];
      env: Record<string, string>;
      toolAllowlist: string[] | null;
      timeoutSec: number;
    }
  | {
      name: string;
      transport: 'http';
      url: string;
      headers: Record<string, string>;
      toolAllowlist: string[] | null;
      timeoutSec: number;
    };

export type PiMcpToolStats = Record<string, { calls: number; failures: number }>;

/** Only the selected model credential crosses IPC. No DB or VCS credentials. */
export interface PiInput {
  workspacePath: string;
  diff: string;
  /** Adjacent lines from a split hunk, excluded from report anchors. */
  boundaryContext?: string;
  changedFiles: string[];
  /** Files excluded from review because they are binary, protected, undecodable or ignored. */
  skippedFiles?: string[];
  /** Indexed node-level diff used by autonomous single-session mode. */
  diffIndex?: PiDiffIndex;
  /** Optional trace output file path (`data/reports/<taskId>.pi-trace.jsonl`). */
  tracePath?: string;
  /** Optional CodeGraph index handle prepared for this task. */
  codeGraph?: { workspace: string; indexName: string };
  /** Effective MCP servers resolved by EngineExecutor (stdio/http, allowlist enforced per call). */
  mcpServers?: PiMcpServerSpec[];
  memory?: string;
  node: string;
  commitMessage?: string;
  provider: OcrProviderSettings;
  config: PiConfig;
  /** Missing only in direct calls from tests; defaults reproduce sensible caps. */
  limits?: PiLimits;
}

export interface PiStats {
  mode?: PiReviewMode | 'pi-cli';
  turns: number;
  llmRequests?: number;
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
  truncated?: number;
  compactions?: number;
  inSessionRetries?: number;
  draftIssues?: number;
  coverage?: { readHunks: number; totalHunks: number };
  finalStopReason?: string;
  lastError?: string;
  exhausted?: boolean;
  toolCounts?: Record<string, number>;
}

export interface PiResult {
  report: NormalizedReport;
  stats: PiStats;
  mcpToolStats?: PiMcpToolStats;
}

export type PiChunk = Pick<PiInput, 'diff' | 'changedFiles' | 'boundaryContext'>;

export interface PiJob extends Omit<PiInput, keyof PiChunk> {
  chunks: PiChunk[];
}

export type PiReply =
  | { ok: true; result: PiResult }
  | { ok: false; stats?: PiStats; error: string; retryable: boolean; failure?: ReviewFailure };

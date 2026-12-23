import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * Compact, secret-free JSONL execution trace for Pi and Pi-CLI reviews.
 * Never persists raw prompts, source code, chain-of-thought, credentials, or
 * raw tool arguments — only phase/request metadata suitable for task diagnostics.
 */
export interface PiTraceEvent {
  ts: string;
  kind:
    | 'phase'
    | 'llm_request'
    | 'tool'
    | 'compaction'
    | 'truncation'
    | 'retry'
    | 'draft_issue'
    | 'validation'
    | 'finish';
  message?: string;
  requestIndex?: number;
  maxTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  durationMs?: number;
  stopReason?: string;
  toolName?: string;
  ok?: boolean;
  count?: number;
}

export function appendPiTrace(tracePath: string | undefined, event: Omit<PiTraceEvent, 'ts'>): void {
  if (!tracePath) return;
  try {
    mkdirSync(dirname(tracePath), { recursive: true });
    const entry: PiTraceEvent = { ts: new Date().toISOString(), ...event };
    appendFileSync(tracePath, JSON.stringify(entry) + '\n', { encoding: 'utf8', mode: 0o600 });
  } catch {
    // Tracing is best-effort and must never interrupt a review.
  }
}

export function readPiTrace(tracePath: string, limit = 500): PiTraceEvent[] {
  if (!existsSync(tracePath)) return [];
  try {
    const lines = readFileSync(tracePath, 'utf8').split(/\r?\n/).filter(Boolean);
    const slice = lines.slice(-Math.max(1, limit));
    const events: PiTraceEvent[] = [];
    for (const line of slice) {
      try {
        const parsed = JSON.parse(line) as PiTraceEvent;
        if (parsed && typeof parsed.kind === 'string' && typeof parsed.ts === 'string') {
          events.push(parsed);
        }
      } catch {
        // Ignore malformed trailing lines.
      }
    }
    return events;
  } catch {
    return [];
  }
}

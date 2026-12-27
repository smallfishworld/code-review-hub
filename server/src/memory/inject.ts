import type Database from 'better-sqlite3';
import type { MemoryEntry } from './store.js';
import {
  ACCEPTED_RISK_NOTICE,
  estimateTokens,
  renderMemoryEntryBlock,
  renderMemoryHeader,
  type ReviewMemoryEntry,
} from './retrieval.js';

/**
 * Render the retrieved memory entries into the pre-review context text sent
 * to the engine and record the injection audit (memory_injection).
 */

export function renderMemoryContext(entries: ReviewMemoryEntry[]): string {
  if (entries.length === 0) return '';
  const lines: string[] = [...renderMemoryHeader(entries.length)];
  if (entries.some((entry) => entry.acceptedRisk)) {
    lines.push(...ACCEPTED_RISK_NOTICE);
  }
  for (const e of entries) {
    lines.push(...renderMemoryEntryBlock(e));
  }
  return lines.join('\n');
}

/** Persist injection audit + update hit counters. */
export function recordMemoryInjection(
  db: Database.Database,
  taskId: number,
  entries: MemoryEntry[]
): void {
  if (entries.length === 0) return;
  const insert = db.prepare(
    'INSERT OR REPLACE INTO memory_injection (task_id, memory_id) VALUES (?, ?)'
  );
  const tx = db.transaction(() => {
    for (const e of entries) insert.run(taskId, e.id);
  });
  tx();
}

/** Total token cost of a rendered context (for logs / assertions). */
export function contextTokens(entries: ReviewMemoryEntry[]): number {
  return estimateTokens(renderMemoryContext(entries));
}

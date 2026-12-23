import type Database from 'better-sqlite3';
import type { PiStats } from './contracts.js';

interface Sample {
  status: string;
  provider_label: string | null;
  pi_stats: string;
}

// Cap work on the server's SQLite connection and tell the UI when the sample was truncated.
const LIMIT = 5000;

export function piUsage(db: Database.Database, engineId: number, days: number) {
  const samples = db.prepare(`
    SELECT status, provider_label, pi_stats FROM task
    WHERE engine_id = ? AND status IN ('succeeded','failed') AND pi_stats IS NOT NULL
      AND finished_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?)
    ORDER BY finished_at DESC, id DESC LIMIT ?
  `).all(engineId, `-${days} days`, LIMIT + 1) as Sample[];
  const groups = new Map<string, ReturnType<typeof group>>();
  const total = group();
  for (const row of samples.slice(0, LIMIT)) {
    let stats: PiStats;
    try { stats = JSON.parse(row.pi_stats); } catch { continue; }
    if (!Number.isSafeInteger(stats?.turns) || stats.turns < 1) continue;
    const label = stats.modelLabel || row.provider_label || '—';
    const entry = groups.get(label) ?? group();
    groups.set(label, entry);
    for (const target of [entry, total]) {
      if (row.status === 'succeeded') target.success.push(stats.turns);
      else {
        target.failed++;
        if (stats.exhausted) target.exhausted++;
      }
      target.turns += stats.turns;
      target.llmRequests += stats.llmRequests || stats.turns;
      target.inputTokens += stats.inputTokens || 0;
      target.outputTokens += stats.outputTokens || 0;
      target.toolCalls += stats.toolCalls || 0;
      target.rejected += stats.rejected || 0;
      target.repeated += stats.repeated || 0;
      target.truncated += stats.truncated || 0;
      target.compactions += stats.compactions || 0;
      target.inSessionRetries += stats.inSessionRetries || 0;
    }
  }
  return {
    truncated: samples.length > LIMIT,
    total: summarize(total),
    models: Array.from(groups, ([label, value]) => ({ label, ...summarize(value) })),
  };
}

function group() {
  return {
    success: [] as number[], failed: 0, exhausted: 0, turns: 0, llmRequests: 0, toolCalls: 0,
    inputTokens: 0, outputTokens: 0, rejected: 0, repeated: 0, truncated: 0, compactions: 0, inSessionRetries: 0,
  };
}

function summarize({ success, ...counts }: ReturnType<typeof group>) {
  success.sort((a, b) => a - b);
  const n = success.length;
  return {
    ...counts, succeeded: n,
    min: success[0] ?? null, max: success.at(-1) ?? null,
    avg: n ? Math.round(success.reduce((sum, turns) => sum + turns, 0) * 10 / n) / 10 : null,
    p95: success[Math.ceil(0.95 * n) - 1] ?? null,
  };
}

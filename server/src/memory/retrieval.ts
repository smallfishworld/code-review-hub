import type Database from 'better-sqlite3';
import type { MemoryEntry, MemoryStore } from './store.js';
import { matchesScope } from './suppressFilter.js';

export { matchesScope } from './suppressFilter.js';

export const KIND_LABEL: Record<string, string> = {
  architecture: '项目架构',
  convention: '项目约定',
  pitfall: '已知坑点',
  suppression: '已确认误报（评审时无需重复报告此类问题）',
  history: '历史修复',
  glossary: '术语表',
};

export const ACCEPTED_RISK_NOTICE = [
  '评审已接受的风险时，先核对原问题的位置、行为和触发条件，再用当前代码验证不修复原因是否仍适用。原评审行号用于辅助定位。',
  '确认是同一问题后，仅在有证据表明原理由已失效，或触发条件、影响范围、严重程度发生实质变化时重新报告，并在报告中说明变化及证据。',
  '这项判断仅适用于已匹配的原问题。其他问题按常规标准评审。',
  '',
];

interface AcceptedRisk {
  file: string | null;
  line: number | null;
  node: string;
}

export interface ReviewMemoryEntry extends MemoryEntry {
  acceptedRisk?: AcceptedRisk;
}

/**
 * Pre-review memory retrieval (design D6): scope prefix matching union FTS
 * (or LIKE fallback) over the change set collected by the engine's prepare(),
 * scored by confidence x recency x hits, truncated to a token budget.
 *
 * Token estimation is mixed-script: ASCII ~4 chars/token, CJK ~1.5
 * chars/token (a plain chars/4 estimate under-counts Chinese text by 6-8x,
 * which would blow the injection budget — reports are forced Chinese).
 */
export class MemoryRetrieval {
  constructor(
    private readonly store: MemoryStore,
    private readonly db: Database.Database
  ) {}

  retrieve(
    repoId: number,
    input: { changedFiles: string[]; identifiers: string[] },
    opts: { budgetTokens?: number; limit?: number } = {}
  ): ReviewMemoryEntry[] {
    const budget = opts.budgetTokens ?? 1500;
    const changedFiles = new Set(input.changedFiles.map(normalizePath));
    const acceptedRisks = this.acceptedRisks(repoId);
    const candidates = new Map<number, ReviewMemoryEntry>();
    const consider = (e: MemoryEntry): void => {
      if (e.status !== 'active') return;
      if (e.confidence < 0.3) return; // 污染防护：低置信度不召回
      if (candidates.has(e.id)) return;
      const risk = acceptedRisks.get(e.id);
      if (risk && !risk.sameSource) return;
      candidates.set(e.id, risk
        ? { ...e, acceptedRisk: { file: risk.file, line: risk.line, node: risk.node } }
        : e);
    };

    // 1) scope prefix match over changed files
    for (const entry of this.store.list(repoId, { status: 'active' })) {
      const risk = acceptedRisks.get(entry.id);
      if (risk?.file) {
        if (changedFiles.has(risk.file)) consider(entry);
        continue;
      }
      if (!entry.scope) {
        consider(entry); // 全仓库作用域
        continue;
      }
      const hit = input.changedFiles.some((f) => matchesScope(f, entry.scope));
      if (hit) consider(entry);
    }

    // 2) full-text match on identifiers / file names / basenames
    const basenames = input.changedFiles
      .slice(0, 20)
      .map((f) => normalizePath(f).split('/').pop() ?? '')
      .filter(Boolean);
    const allTerms = [...new Set([
      ...input.identifiers.slice(0, 40),
      ...input.changedFiles.slice(0, 20),
      ...basenames,
    ].map((t) => t.trim()).filter(Boolean))];
    const longTerms = allTerms.filter((t) => t.length >= 3);
    const shortCjkTerms = allTerms.filter((t) => t.length === 2 && hasNonAscii(t));

    if (this.store.ftsAvailable()) {
      if (longTerms.length > 0) {
        for (const e of this.ftsMatch(repoId, longTerms)) consider(e);
      }
      if (shortCjkTerms.length > 0) {
        for (const e of this.likeMatch(repoId, shortCjkTerms)) consider(e);
      }
    } else {
      const likeTerms = [...longTerms, ...shortCjkTerms];
      if (likeTerms.length > 0) {
        for (const e of this.likeMatch(repoId, likeTerms)) consider(e);
      }
    }

    // 3) score + budget truncation (accounting for rendered header/wrapper cost)
    const scored = rankEntries([...candidates.values()], Date.now());
    const matchesChangedFile = (entry: ReviewMemoryEntry) =>
      Number(entry.acceptedRisk?.file != null && changedFiles.has(entry.acceptedRisk.file));
    scored.sort((a, b) =>
      matchesChangedFile(b.entry) - matchesChangedFile(a.entry) || b.score - a.score
    );

    const baseHeaderCost = estimateTokens(renderMemoryHeader(Math.max(1, scored.length)).join('\n') + '\n');
    const riskHeaderCost = estimateTokens(ACCEPTED_RISK_NOTICE.join('\n') + '\n');
    const picked: ReviewMemoryEntry[] = [];
    let used = 0;
    let hasRiskHeader = false;
    for (const s of scored) {
      const entryCost = estimateTokens(renderMemoryEntryBlock(s.entry).join('\n') + '\n');
      const headerDelta =
        (picked.length === 0 ? baseHeaderCost : 0) +
        (!hasRiskHeader && s.entry.acceptedRisk ? riskHeaderCost : 0);
      if (used + headerDelta + entryCost > budget) continue;
      picked.push(s.entry);
      used += headerDelta + entryCost;
      if (s.entry.acceptedRisk) hasRiskHeader = true;
    }
    return picked;
  }

  private acceptedRisks(repoId: number): Map<number, AcceptedRisk & { sameSource: number }> {
    const rows = this.db.prepare(
      `SELECT f.memory_id AS memoryId, i.file, i.line, t.node,
              t.source_version = r.source_version AS sameSource
       FROM review_feedback f
       JOIN task t ON t.id = f.task_id
       JOIN repo r ON r.id = t.repo_id
       JOIN report_issue i ON i.id = f.issue_id
       WHERE t.repo_id = ? AND f.verdict = 'wont_fix' AND f.memory_id IS NOT NULL
       ORDER BY f.id`
    ).all(repoId) as (AcceptedRisk & { memoryId: number; sameSource: number })[];
    return new Map(rows.map(({ memoryId, file, ...risk }) => [
      memoryId, { ...risk, file: file ? normalizePath(file) : null },
    ]));
  }

  /** FTS5 MATCH over title/body; batched OR queries (up to 20 terms per query). */
  private ftsMatch(repoId: number, terms: string[]): MemoryEntry[] {
    const out: MemoryEntry[] = [];
    const stmt = this.db.prepare(
      `SELECT memory_entry.* FROM memory_fts
       JOIN memory_entry ON memory_entry.id = memory_fts.rowid
       WHERE memory_fts MATCH ? AND memory_entry.repo_id = ? AND memory_entry.status = 'active'
         AND memory_entry.confidence >= 0.3
       LIMIT 50`
    );
    for (let i = 0; i < terms.length; i += 20) {
      const chunk = terms.slice(i, i + 20);
      const match = chunk.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ');
      const rows = stmt.all(match, repoId) as Record<string, unknown>[];
      for (const row of rows) out.push(fromRow(row));
    }
    return out;
  }

  /** Batched LIKE fallback when FTS5/trigram is unavailable (or for 2-char CJK terms). */
  private likeMatch(repoId: number, terms: string[]): MemoryEntry[] {
    const out: MemoryEntry[] = [];
    for (let i = 0; i < terms.length; i += 20) {
      const chunk = terms.slice(i, i + 20);
      const conds = chunk.map(() => '(title LIKE ? OR body LIKE ?)').join(' OR ');
      const params: string[] = [];
      for (const t of chunk) params.push(`%${t}%`, `%${t}%`);
      const rows = this.db
        .prepare(
          `SELECT * FROM memory_entry
           WHERE repo_id = ? AND status = 'active' AND confidence >= 0.3 AND (${conds})
           LIMIT 50`
        )
        .all(repoId, ...params) as Record<string, unknown>[];
      for (const row of rows) out.push(fromRow(row));
    }
    return out;
  }
}

function fromRow(row: Record<string, unknown>): MemoryEntry {
  return {
    id: row.id as number,
    repoId: row.repo_id as number,
    kind: row.kind as MemoryEntry['kind'],
    scope: (row.scope as string | null) ?? null,
    title: row.title as string,
    body: row.body as string,
    fingerprint: (row.fingerprint as string | null) ?? null,
    confidence: row.confidence as number,
    hits: row.hits as number,
    feedbackCount: row.feedback_count as number,
    status: row.status as MemoryEntry['status'],
    tier: row.tier === 'candidate' ? 'candidate' : 'verified',
    pinned: row.pinned === 1,
    exposures: typeof row.exposures === 'number' ? row.exposures : 0,
    symbol: (row.symbol as string | null) ?? null,
    keywords: (row.keywords as string | null) ?? null,
    anchorLine: (row.anchor_line as number | null) ?? null,
    stale: row.stale === 1,
    supersededByEntryId: (row.superseded_by_entry_id as number | null) ?? null,
    supersededByWikiId: (row.superseded_by_wiki_id as number | null) ?? null,
    sourceTaskId: (row.source_task_id as number | null) ?? null,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
    lastUsedAt: (row.last_used_at as string | null) ?? null,
  };
}

/** Exponential recency with a 90-day half-life (design D6). */
function recency(updatedAt: string, now: number): number {
  const ageMs = now - new Date(updatedAt).getTime();
  const days = Math.max(0, ageMs / 86_400_000);
  return Math.pow(0.5, days / 90);
}

/** Canonical ranking (confidence × recency × hits) — shared by injection and the MCP bridge. */
export function rankEntries<T extends MemoryEntry>(
  entries: T[],
  now: number
): { entry: T; score: number }[] {
  return entries.map((entry) => ({
    entry,
    score: entry.confidence * recency(entry.updatedAt, now) * Math.log2(2 + entry.hits),
  }));
}

/** Mixed-script token estimate: ASCII/4 + non-ASCII x1.5. */
export function estimateTokens(text: string): number {
  let ascii = 0;
  let nonAscii = 0;
  for (const ch of text) {
    if (ch.charCodeAt(0) < 128) ascii++;
    else nonAscii++;
  }
  return Math.ceil(ascii / 4) + Math.ceil(nonAscii * 1.5);
}

function hasNonAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) >= 128) return true;
  }
  return false;
}

function normalizePath(file: string): string {
  return file.replace(/\\/g, '/').replace(/^\.\//, '');
}

export function formatAcceptedRiskOrigin(risk: AcceptedRisk): string {
  const origin = `原评审节点 ${risk.node}`;
  if (!risk.file) return origin;
  const location = risk.line === null ? risk.file : `${risk.file}:${risk.line}`;
  return `${origin} · ${location}`;
}

export function renderMemoryHeader(count: number): string[] {
  return [
    '【项目背景（来自平台项目记忆，供评审参考）】',
    `共 ${count} 条，按相关性排序：`,
    '',
  ];
}

export function renderMemoryEntryBlock(e: ReviewMemoryEntry): string[] {
  const kind = e.acceptedRisk ? '已接受的风险' : KIND_LABEL[e.kind] ?? e.kind;
  const lines = [`### ${kind} — ${e.title}`];
  if (e.acceptedRisk) lines.push(formatAcceptedRiskOrigin(e.acceptedRisk));
  lines.push(e.body, '');
  return lines;
}

import type Database from 'better-sqlite3';

/**
 * Deterministic suppression (project-memory spec / design D6 suppressFilter).
 *
 * After normalization and BEFORE report rows are inserted, issues are
 * matched against the repo's active suppression entries by fingerprint.
 * Hits are marked (suppressed=1 + suppressed_by) — never deleted — so the
 * report detail can audit them. This runs regardless of whether the review
 * engine obeyed the injected suppression hints.
 */

export interface SuppressibleIssue {
  file?: string | null;
  line?: number | null;
  category?: string | null;
  description?: string | null;
}

export interface SuppressionRow {
  id: number;
  scope: string | null;
  fingerprint: string | null;
  symbol?: string | null;
  keywords?: string | null;
  anchor_line?: number | null;
  title?: string | null;
  body?: string | null;
  status?: string;
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'not', 'are', 'was', 'were',
  'been', 'have', 'has', 'had', 'can', 'could', 'will', 'would', 'should', 'may',
  'might', 'use', 'used', 'using', 'into', 'also', 'when', 'where', 'which', 'while',
  'then', 'than', 'null', 'undefined', 'true', 'false', 'line', 'file', 'err', 'error',
]);

/** Extract code symbol + normalized keywords (English words + CJK bigrams, max 24). */
export function extractIssueFeatures(issue: SuppressibleIssue): {
  symbol: string | null;
  keywords: string[];
} {
  const raw = issue.description ?? '';
  let symbol: string | null = null;
  const backtickMatch = /`([A-Za-z_][A-Za-z0-9_.-]{2,59})`/.exec(raw);
  if (backtickMatch) {
    symbol = backtickMatch[1];
  } else {
    const callMatch = /\b([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)?)\s*\(/.exec(raw);
    if (callMatch && callMatch[1].length >= 3 && callMatch[1].length <= 60) {
      symbol = callMatch[1];
    }
  }

  const cleaned = raw
    .replace(/line\s*\d+/gi, ' ')
    .replace(/第\s*\d+\s*行/g, ' ')
    .replace(/:\d+(-\d+)?/g, ' ');
  const kws = new Set<string>();
  const enMatches = cleaned.toLowerCase().match(/[a-z_][a-z0-9_]{2,}/g) ?? [];
  for (const w of enMatches) {
    if (!STOP_WORDS.has(w)) kws.add(w);
    if (kws.size >= 24) break;
  }
  if (kws.size < 24) {
    const cjkRuns = cleaned.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
    for (const run of cjkRuns) {
      for (let i = 0; i <= run.length - 2; i++) {
        kws.add(run.slice(i, i + 2));
        if (kws.size >= 24) break;
      }
      if (kws.size >= 24) break;
    }
  }
  return { symbol, keywords: [...kws].slice(0, 24) };
}

/** Jaccard similarity between two keyword arrays (0..1). */
export function keywordJaccard(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const setA = new Set(a.map((s) => s.toLowerCase()));
  const setB = new Set(b.map((s) => s.toLowerCase()));
  let inter = 0;
  for (const item of setA) {
    if (setB.has(item)) inter++;
  }
  const union = setA.size + setB.size - inter;
  return union === 0 ? 0 : inter / union;
}

function parseStoredKeywords(raw: string | null | undefined, fallbackText: string): {
  categories: string[];
  keywords: string[];
} {
  let tokens: string[] = [];
  if (raw && raw.trim()) {
    const trimmed = raw.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) tokens = parsed.filter((x): x is string => typeof x === 'string');
      } catch {
        tokens = trimmed.split(/[\s,]+/);
      }
    } else {
      tokens = trimmed.split(/[\s,]+/);
    }
  }
  const categories: string[] = [];
  const keywords: string[] = [];
  for (const t of tokens) {
    const low = t.trim().toLowerCase();
    if (!low) continue;
    if (low.startsWith('cat:')) {
      const cat = low.slice(4).trim();
      if (cat) categories.push(cat);
    } else {
      keywords.push(low);
    }
  }
  if (keywords.length === 0 && fallbackText.trim()) {
    return { categories, keywords: extractIssueFeatures({ description: fallbackText }).keywords };
  }
  return { categories, keywords };
}

function normRelPath(p: string): string {
  return p.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

/**
 * Multi-dimensional suppression matcher V2:
 *   Pass 1 (fast path): exact fingerprint + strict scope boundary.
 *   Pass 2 (semantic path): strict scope boundary + category tag match (if stored)
 *     + ((same symbol OR line within ±25) & Jaccard >= 0.50, OR exact file & Jaccard >= 0.60).
 */
export function findMatchingSuppression(
  db: Database.Database,
  repoId: number,
  issue: SuppressibleIssue
): number | null {
  const rows = db
    .prepare(
      `SELECT id, scope, fingerprint, symbol, keywords, anchor_line, title, body
       FROM memory_entry
       WHERE repo_id = ? AND kind = 'suppression' AND status = 'active' AND stale = 0
         AND fingerprint IS NOT NULL`
    )
    .all(repoId) as SuppressionRow[];
  if (rows.length === 0) return null;

  const file = issue.file ?? '';
  const normFile = normRelPath(file);
  const fp = issueFingerprint(issue);

  // Pass 1: exact fingerprint match
  if (fp) {
    const exact = rows.find((s) => s.fingerprint === fp && matchesScope(file, s.scope));
    if (exact) return exact.id;
  }

  // Pass 2: multi-dimensional semantic feature match
  if (!normFile) return null;
  const feat = extractIssueFeatures(issue);
  const issueCat = (issue.category ?? '').trim().toLowerCase();

  for (const s of rows) {
    if (!matchesScope(file, s.scope)) continue;
    const stored = parseStoredKeywords(s.keywords, `${s.title ?? ''} ${s.body ?? ''}`);
    if (stored.categories.length > 0 && (!issueCat || !stored.categories.includes(issueCat))) {
      continue;
    }
    const sim = keywordJaccard(feat.keywords, stored.keywords);
    const sameSymbol = Boolean(
      s.symbol && feat.symbol && s.symbol.toLowerCase() === feat.symbol.toLowerCase()
    );
    const nearLine =
      s.anchor_line != null && issue.line != null && Math.abs(s.anchor_line - issue.line) <= 25;
    if ((sameSymbol || nearLine) && sim >= 0.5) return s.id;
    const normScope = s.scope ? normRelPath(s.scope) : '';
    if (!sameSymbol && !nearLine && normScope && normScope === normFile && sim >= 0.6) {
      return s.id;
    }
  }
  return null;
}

/**
 * Issue fingerprint: normalized (file prefix + category + description) hash.
 * Normalization strips line numbers / whitespace / case so the same pattern
 * reported at different lines aggregates into one suppression entry.
 */
export function issueFingerprint(issue: SuppressibleIssue): string | null {
  const file = (issue.file ?? '').replace(/\\/g, '/').trim();
  if (!file) return null;
  const category = (issue.category ?? '').trim().toLowerCase();
  const desc = (issue.description ?? '')
    .replace(/line\s*\d+/gi, '')
    .replace(/第\s*\d+\s*行/g, '')
    .replace(/:\d+(-\d+)?/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .slice(0, 400);
  return hash(file + '|' + category + '|' + desc);
}

/** Stable non-crypto hash (FNV-1a) — dedup key, not a security boundary. */
export function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

function hash(text: string): string {
  return fnv1a(text);
}

/**
 * Strict path-boundary scope match shared by retrieval and suppression:
 * normalizes `\` -> `/`, trims whitespace, leading `./`, and trailing `/`.
 * Empty scope matches every file; otherwise exact path or directory prefix.
 */
export function matchesScope(filePath: string, scope: string | null | undefined): boolean {
  const normScope = (scope ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '');
  if (!normScope) return true;
  const normFile = filePath
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '');
  return normFile === normScope || normFile.startsWith(normScope + '/');
}

/**
 * Apply suppression to normalized issues. Returns the per-issue matched
 * suppression entry id (null = not suppressed). Caller persists the marker.
 */
export function matchSuppressions(
  db: Database.Database,
  repoId: number,
  issues: SuppressibleIssue[]
): (number | null)[] {
  return issues.map((issue) => findMatchingSuppression(db, repoId, issue));
}

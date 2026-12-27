import type Database from 'better-sqlite3';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { issueFingerprint } from './suppressFilter.js';

/**
 * Project memory store (openspec project-memory spec / design D6).
 *
 * SQLite is the source of truth; markdown under
 * `<DATA_DIR>/memory/<repo-id>/` is a projection humans can read and edit.
 * `reloadFromMarkdown()` re-imports edited files (matching by the id marker
 * in a leading HTML comment; unmarked sections become new entries).
 */

export type MemoryKind =
  | 'architecture'
  | 'convention'
  | 'pitfall'
  | 'suppression'
  | 'history'
  | 'glossary';

export type MemoryStatus = 'active' | 'archived' | 'rejected';

export type MemoryTier = 'candidate' | 'verified';

export type MemoryEvolutionAction =
  | 'wiki_bootstrap'
  | 'wiki_revise'
  | 'candidate_created'
  | 'candidate_promoted'
  | 'implicit_fix_verified'
  | 'bugfix_commit_learned'
  | 'compaction_merged'
  | 'confidence_decayed'
  | 'dead_scope_archived'
  | 'exposure_demoted';

export interface MemoryEvolutionInput {
  repoId: number;
  action: MemoryEvolutionAction;
  targetType: 'wiki' | 'entry';
  targetId: number;
  taskId?: number | null;
  detail: string;
}

export interface MemoryEntry {
  id: number;
  repoId: number;
  kind: MemoryKind;
  scope: string | null;
  title: string;
  body: string;
  /** Suppression fingerprint (file prefix + issue feature hash); others NULL. */
  fingerprint: string | null;
  confidence: number;
  hits: number;
  /** Human confirmations via the feedback loop (independent of hits). */
  feedbackCount: number;
  status: MemoryStatus;
  tier: MemoryTier;
  pinned: boolean;
  exposures: number;
  symbol: string | null;
  keywords: string | null;
  anchorLine: number | null;
  stale: boolean;
  supersededByEntryId: number | null;
  supersededByWikiId: number | null;
  sourceTaskId: number | null;
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string | null;
}

export interface MemoryInput {
  repoId: number;
  kind: MemoryKind;
  scope?: string | null;
  title: string;
  body: string;
  fingerprint?: string | null;
  confidence?: number;
  status?: MemoryStatus;
  tier?: MemoryTier;
  pinned?: boolean;
  symbol?: string | null;
  keywords?: string | null;
  anchorLine?: number | null;
  stale?: boolean;
  supersededByEntryId?: number | null;
  supersededByWikiId?: number | null;
  sourceTaskId?: number | null;
}

/** markdown 文件名（按类型组织）。 */
const KIND_FILES: Record<MemoryKind, string> = {
  architecture: 'architecture.md',
  convention: 'conventions.md',
  pitfall: 'pitfalls.md',
  suppression: 'suppressions.md',
  history: 'history.md',
  glossary: 'glossary.md',
};

export function memoryDir(dataDir: string, repoId: number): string {
  return join(dataDir, 'memory', String(repoId));
}

export class MemoryError extends Error {
  constructor(
    message: string,
    public readonly statusCode = 400
  ) {
    super(message);
  }
}

const KINDS = Object.keys(KIND_FILES) as MemoryKind[];

function rowToEntry(row: Record<string, unknown>): MemoryEntry {
  return {
    id: row.id as number,
    repoId: row.repo_id as number,
    kind: row.kind as MemoryKind,
    scope: (row.scope as string | null) ?? null,
    title: row.title as string,
    body: row.body as string,
    fingerprint: (row.fingerprint as string | null) ?? null,
    confidence: row.confidence as number,
    hits: row.hits as number,
    feedbackCount: row.feedback_count as number,
    status: row.status as MemoryStatus,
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

export class MemoryStore {
  constructor(
    private readonly db: Database.Database,
    private readonly dataDir: string
  ) {}

  /** FTS5 available? (v9 migration probes; LIKE fallback otherwise) */
  ftsAvailable(): boolean {
    const row = this.db
      .prepare("SELECT value FROM setting WHERE key = 'memory_fts_available'")
      .get() as { value: string } | undefined;
    return row?.value === '1';
  }

  list(repoId: number, opts: { kind?: MemoryKind; status?: MemoryStatus | 'all' } = {}): MemoryEntry[] {
    // 固定 SQL 变体（无动态 WHERE 拼接）。
    if (opts.kind && opts.status && opts.status !== 'all') {
      return this.query(
        'SELECT * FROM memory_entry WHERE repo_id = ? AND kind = ? AND status = ? ORDER BY kind, id',
        [repoId, opts.kind, opts.status]
      );
    }
    if (opts.kind) {
      return this.query(
        'SELECT * FROM memory_entry WHERE repo_id = ? AND kind = ? ORDER BY kind, id',
        [repoId, opts.kind]
      );
    }
    if (opts.status && opts.status !== 'all') {
      return this.query(
        'SELECT * FROM memory_entry WHERE repo_id = ? AND status = ? ORDER BY kind, id',
        [repoId, opts.status]
      );
    }
    return this.query('SELECT * FROM memory_entry WHERE repo_id = ? ORDER BY kind, id', [repoId]);
  }

  private query(sql: string, params: (string | number)[]): MemoryEntry[] {
    const rows = this.db.prepare(sql).all(...params) as Record<string, unknown>[];
    return rows.map(rowToEntry);
  }

  get(id: number): MemoryEntry | null {
    const row = this.db.prepare('SELECT * FROM memory_entry WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToEntry(row) : null;
  }

  create(input: MemoryInput): MemoryEntry {
    validateKind(input.kind);
    if (!input.title?.trim()) throw new MemoryError('标题不能为空');
    if (!input.body?.trim()) throw new MemoryError('正文不能为空');
    const confidence = clampConfidence(input.confidence ?? 0.5);
    if (input.kind === 'suppression' && !input.fingerprint) {
      throw new MemoryError('suppression 记忆必须包含误报指纹');
    }
    const info = this.db
      .prepare(
        `INSERT INTO memory_entry
           (repo_id, kind, scope, title, body, fingerprint, confidence, feedback_count, status,
            tier, pinned, symbol, keywords, anchor_line, stale, superseded_by_entry_id, superseded_by_wiki_id,
            source_task_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.repoId,
        input.kind,
        input.scope ?? null,
        input.title.trim(),
        input.body.trim(),
        input.fingerprint ?? null,
        confidence,
        0,
        input.status ?? 'active',
        input.tier ?? 'verified',
        input.pinned ? 1 : 0,
        input.symbol ?? null,
        input.keywords ?? null,
        input.anchorLine ?? null,
        input.stale ? 1 : 0,
        input.supersededByEntryId ?? null,
        input.supersededByWikiId ?? null,
        input.sourceTaskId ?? null
      );
    const entry = this.get(Number(info.lastInsertRowid))!;
    this.syncMarkdownFile(entry.repoId, entry.kind);
    return entry;
  }

  update(
    id: number,
    patch: Partial<
      Pick<
        MemoryInput,
        | 'kind'
        | 'scope'
        | 'title'
        | 'body'
        | 'confidence'
        | 'status'
        | 'fingerprint'
        | 'tier'
        | 'pinned'
        | 'symbol'
        | 'keywords'
        | 'anchorLine'
        | 'stale'
        | 'supersededByEntryId'
        | 'supersededByWikiId'
      >
    >,
    expectedRepoId?: number
  ): MemoryEntry {
    const current = this.get(id);
    if (!current || (expectedRepoId !== undefined && current.repoId !== expectedRepoId)) {
      throw new MemoryError('记忆条目不存在', 404);
    }
    const kind = patch.kind ?? current.kind;
    validateKind(kind);
    this.db
      .prepare(
        `UPDATE memory_entry SET kind = ?, scope = ?, title = ?, body = ?, fingerprint = ?,
           confidence = ?, status = ?, tier = ?, pinned = ?, symbol = ?, keywords = ?,
           anchor_line = ?, stale = ?, superseded_by_entry_id = ?, superseded_by_wiki_id = ?,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
         WHERE id = ?`
      )
      .run(
        kind,
        patch.scope !== undefined ? patch.scope : current.scope,
        (patch.title ?? current.title).trim() || current.title,
        (patch.body ?? current.body).trim() || current.body,
        patch.fingerprint !== undefined ? patch.fingerprint : current.fingerprint,
        patch.confidence !== undefined ? clampConfidence(patch.confidence) : current.confidence,
        patch.status ?? current.status,
        patch.tier ?? current.tier,
        patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : (current.pinned ? 1 : 0),
        patch.symbol !== undefined ? patch.symbol : current.symbol,
        patch.keywords !== undefined ? patch.keywords : current.keywords,
        patch.anchorLine !== undefined ? patch.anchorLine : current.anchorLine,
        patch.stale !== undefined ? (patch.stale ? 1 : 0) : (current.stale ? 1 : 0),
        patch.supersededByEntryId !== undefined ? patch.supersededByEntryId : current.supersededByEntryId,
        patch.supersededByWikiId !== undefined ? patch.supersededByWikiId : current.supersededByWikiId,
        id
      );
    // kind 可能变化：新旧两个 markdown 文件都要同步
    this.syncMarkdownFile(current.repoId, current.kind);
    this.syncMarkdownFile(current.repoId, kind);
    return this.get(id)!;
  }

  delete(id: number, expectedRepoId?: number): void {
    const current = this.get(id);
    if (!current || (expectedRepoId !== undefined && current.repoId !== expectedRepoId)) {
      throw new MemoryError('记忆条目不存在', 404);
    }
    this.db.prepare('DELETE FROM memory_entry WHERE id = ?').run(id);
    this.syncMarkdownFile(current.repoId, current.kind);
  }

  /** Context exposure bookkeeping: increments exposures WITHOUT bumping hits or last_used_at. */
  recordExposures(ids: number[]): void {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return;
    const stmt = this.db.prepare('UPDATE memory_entry SET exposures = exposures + 1 WHERE id = ?');
    const tx = this.db.transaction(() => {
      for (const id of unique) stmt.run(id);
    });
    tx();
  }

  /** Effective retrieval hit bookkeeping (e.g. MCP memory_get / confirmed use). */
  markUsed(ids: number[]): void {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return;
    const stmt = this.db.prepare(
      `UPDATE memory_entry
       SET hits = hits + 1, last_used_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
       WHERE id = ?`
    );
    const tx = this.db.transaction(() => {
      for (const id of unique) stmt.run(id);
    });
    tx();
  }

  /** Append one entry to memory_evolution_log for observability & audit. */
  logEvolution(entry: MemoryEvolutionInput): void {
    this.db
      .prepare(
        `INSERT INTO memory_evolution_log (repo_id, action, target_type, target_id, task_id, detail)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        entry.repoId,
        entry.action,
        entry.targetType,
        entry.targetId,
        entry.taskId ?? null,
        entry.detail.slice(0, 1000)
      );
  }

  /** Count recorded evolution events for one target and action (used for penalty cooldowns). */
  countEvolutionEvents(
    repoId: number,
    targetType: 'wiki' | 'entry',
    targetId: number,
    action: MemoryEvolutionAction
  ): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM memory_evolution_log
         WHERE repo_id = ? AND target_type = ? AND target_id = ? AND action = ?`
      )
      .get(repoId, targetType, targetId, action) as { n: number };
    return row.n;
  }

  /** Find by (repo, kind, title) — the markdown reload match key. */
  findByTitle(repoId: number, kind: MemoryKind, title: string): MemoryEntry | null {
    const row = this.db
      .prepare('SELECT id FROM memory_entry WHERE repo_id = ? AND kind = ? AND title = ? ORDER BY id LIMIT 1')
      .get(repoId, kind, title) as { id: number } | undefined;
    return row ? this.get(row.id) : null;
  }

  // --- markdown projection ----------------------------------------------------

  /** Write one kind's markdown file from the DB rows (projection). */
  private syncMarkdownFile(repoId: number, kind: MemoryKind): void {
    const dir = memoryDir(this.dataDir, repoId);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, KIND_FILES[kind]);
    const entries = this.list(repoId, { kind, status: 'active' });
    if (entries.length === 0) {
      if (existsSync(file)) rmSync(file);
      return;
    }
    const header = `# ${kind} — repo ${repoId}`;
    const parts: string[] = [header, ''];
    for (const e of entries) {
      const meta = JSON.stringify({
        id: e.id,
        scope: e.scope ?? null,
        fingerprint: e.fingerprint ?? null,
      });
      parts.push(`<!-- crh-entry: ${meta} -->`, `## ${e.title}`, '', e.body, '');
    }
    writeFileSync(file, parts.join('\n'), 'utf8');
  }

  /** Rewrite every kind's markdown (compaction / profile refresh). */
  syncAllMarkdown(repoId: number): void {
    for (const kind of KINDS) this.syncMarkdownFile(repoId, kind);
  }

  /**
   * Re-import markdown edited by hand. Sections match by `crh-entry` id first
   * (scoped to same repo & kind), falling back to (repo, kind, title). Active
   * entries missing from an existing markdown file are archived. SQLite stays
   * the source of truth for scope/status/confidence; files are rewritten
   * afterwards so titles and metadata comments stay canonical.
   */
  reloadFromMarkdown(repoId: number): { updated: number; created: number; archived?: number } {
    const dir = memoryDir(this.dataDir, repoId);
    let updated = 0;
    let created = 0;
    let archived = 0;
    for (const [kind, fileName] of Object.entries(KIND_FILES) as [MemoryKind, string][]) {
      const file = join(dir, fileName);
      if (!existsSync(file)) continue;
      const text = readFileSync(file, 'utf8');
      const existingActive = this.list(repoId, { kind, status: 'active' });
      const seenIds = new Set<number>();
      for (const section of splitSections(text)) {
        const title = section.title.trim();
        const body = section.body.trim();
        if (!title || !body) continue;
        let existing: MemoryEntry | null = null;
        if (section.id !== undefined) {
          const byId = this.get(section.id);
          if (byId && byId.repoId === repoId && byId.kind === kind) {
            existing = byId;
          }
        }
        if (!existing) {
          existing = this.findByTitle(repoId, kind, title);
        }
        if (existing) {
          seenIds.add(existing.id);
          this.update(existing.id, { title, body, kind, status: 'active' }, repoId);
          updated++;
        } else {
          const scope = section.scope ?? null;
          const fingerprint =
            kind === 'suppression'
              ? section.fingerprint ||
                issueFingerprint({
                  file: scope || 'manual',
                  category: 'manual',
                  description: `${title} ${body}`,
                })
              : (section.fingerprint ?? null);
          const entry = this.create({ repoId, kind, scope, title, body, fingerprint, confidence: 0.5 });
          seenIds.add(entry.id);
          created++;
        }
      }
      for (const entry of existingActive) {
        if (!seenIds.has(entry.id)) {
          this.update(entry.id, { status: 'archived' }, repoId);
          archived++;
        }
      }
    }
    this.syncAllMarkdown(repoId);
    return archived > 0 ? { updated, created, archived } : { updated, created };
  }
}

function validateKind(kind: MemoryKind): void {
  if (!KINDS.includes(kind)) {
    throw new MemoryError('记忆类型无效（必须是六类记忆之一）');
  }
}

function clampConfidence(v: number): number {
  if (!Number.isFinite(v)) return 0.5;
  return Math.min(0.99, Math.max(0.01, v));
}

interface EntryMeta {
  id?: number;
  scope?: string | null;
  fingerprint?: string | null;
}

interface MarkdownSection extends EntryMeta {
  title: string;
  body: string;
}

const ENTRY_META_RE = /^<!--\s*crh-entry:\s*(\{.*\})\s*-->$/;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

function parseEntryMeta(line: string): EntryMeta | null {
  const m = ENTRY_META_RE.exec(line.trim());
  if (!m) return null;
  try {
    const raw = JSON.parse(m[1]) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object') return null;
    const meta: EntryMeta = {};
    if (typeof raw.id === 'number' && Number.isSafeInteger(raw.id) && raw.id > 0) meta.id = raw.id;
    if (typeof raw.scope === 'string' || raw.scope === null) meta.scope = raw.scope;
    if (typeof raw.fingerprint === 'string' || raw.fingerprint === null) meta.fingerprint = raw.fingerprint;
    return meta;
  } catch {
    return null;
  }
}

/** Split a projection file into `## title` + body sections (fence-aware). */
function splitSections(text: string): MarkdownSection[] {
  const lines = text.split(/\r?\n/);
  const sections: MarkdownSection[] = [];
  let current: MarkdownSection | null = null;
  let pendingMeta: EntryMeta | null = null;
  let fence: { char: string; length: number } | null = null;

  for (const line of lines) {
    if (fence) {
      const closeMatch = FENCE_CLOSE_RE.exec(line);
      if (closeMatch && closeMatch[1][0] === fence.char && closeMatch[1].length >= fence.length) {
        fence = null;
      }
      if (current) current.body += (current.body ? '\n' : '') + line;
      continue;
    }

    const openMatch = FENCE_OPEN_RE.exec(line);
    if (openMatch) {
      const marker = openMatch[1];
      const info = openMatch[2];
      // Per CommonMark, backtick fence info strings cannot contain backticks.
      if (marker[0] !== '`' || !info.includes('`')) {
        fence = { char: marker[0], length: marker.length };
        pendingMeta = null;
        if (current) current.body += (current.body ? '\n' : '') + line;
        continue;
      }
    }

    const meta = parseEntryMeta(line);
    if (meta) {
      pendingMeta = meta;
      continue;
    }

    if (line.startsWith('## ')) {
      if (current) sections.push(current);
      current = {
        title: line.slice(3),
        body: '',
        ...(pendingMeta ?? {}),
      };
      pendingMeta = null;
      continue;
    }

    if (!current) continue;
    if (line.trim() !== '') pendingMeta = null;
    current.body += (current.body ? '\n' : '') + line;
  }
  if (current) sections.push(current);
  return sections;
}

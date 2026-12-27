import type Database from 'better-sqlite3';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { estimateTokens } from './retrieval.js';
import { MemoryError, memoryDir } from './store.js';

/**
 * L1 Project Wiki store (Memory 2.0): SQLite (`memory_wiki_page`) is the
 * source of truth; markdown files under `<DATA_DIR>/memory/<repo-id>/wiki/`
 * (`_index.md`, `_invariants.md`, `modules/<slug-tail>.md`) are human-editable
 * projections carrying a leading `crh-wiki` metadata comment.
 */

export type WikiPageKind = 'index' | 'invariants' | 'module';

export interface WikiPage {
  id: number;
  repoId: number;
  slug: string;
  pageKind: WikiPageKind;
  scope: string | null;
  title: string;
  body: string;
  pinned: boolean;
  stale: boolean;
  tokenCost: number;
  version: number;
  exposures: number;
  usefulHits: number;
  sourceCommit: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WikiPageInput {
  repoId: number;
  slug: string;
  pageKind: WikiPageKind;
  scope?: string | null;
  title: string;
  body: string;
  pinned?: boolean;
  stale?: boolean;
  sourceCommit?: string | null;
}

const PAGE_KINDS: WikiPageKind[] = ['index', 'invariants', 'module'];
const MODULE_SLUG_RE = /^modules\/[a-z0-9][a-z0-9._-]{0,79}$/;
const WIKI_META_RE = /^<!--\s*crh-wiki:\s*(\{.*\})\s*-->$/;

export function wikiDir(dataDir: string, repoId: number): string {
  return join(memoryDir(dataDir, repoId), 'wiki');
}

export function validateWikiSlug(slug: string): void {
  if (slug === '_index' || slug === '_invariants') return;
  if (MODULE_SLUG_RE.test(slug) && !slug.includes('..')) return;
  throw new MemoryError('Wiki slug 无效（仅支持 _index、_invariants 或 modules/<name>）', 400);
}

function validatePageKind(kind: WikiPageKind): void {
  if (!PAGE_KINDS.includes(kind)) {
    throw new MemoryError('Wiki pageKind 无效（必须是 index / invariants / module）', 400);
  }
}

function wikiFilePath(dataDir: string, repoId: number, slug: string): string {
  const dir = wikiDir(dataDir, repoId);
  if (slug === '_index' || slug === '_invariants') {
    return join(dir, `${slug}.md`);
  }
  const tail = slug.slice('modules/'.length);
  return join(dir, 'modules', `${tail}.md`);
}

function rowToWikiPage(row: Record<string, unknown>): WikiPage {
  return {
    id: row.id as number,
    repoId: row.repo_id as number,
    slug: row.slug as string,
    pageKind: row.page_kind as WikiPageKind,
    scope: (row.scope as string | null) ?? null,
    title: row.title as string,
    body: row.body as string,
    pinned: row.pinned === 1,
    stale: row.stale === 1,
    tokenCost: row.token_cost as number,
    version: row.version as number,
    exposures: row.exposures as number,
    usefulHits: row.useful_hits as number,
    sourceCommit: (row.source_commit as string | null) ?? null,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}

export function firstLineSummary(body: string, maxLen = 100): string {
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.replace(/^#+\s*/, '').replace(/^[-*]\s*/, '').trim();
    if (line) return line.length > maxLen ? line.slice(0, maxLen) + '…' : line;
  }
  return '';
}

export class WikiStore {
  constructor(
    private readonly db: Database.Database,
    private readonly dataDir: string
  ) {}

  ftsAvailable(): boolean {
    const row = this.db
      .prepare("SELECT value FROM setting WHERE key = 'memory_fts_available'")
      .get() as { value: string } | undefined;
    return row?.value === '1';
  }

  list(
    repoId: number,
    opts: { pageKind?: WikiPageKind; includeStale?: boolean } = {}
  ): WikiPage[] {
    const includeStale = opts.includeStale ?? true;
    let rows: Record<string, unknown>[];
    if (opts.pageKind && !includeStale) {
      rows = this.db
        .prepare(
          'SELECT * FROM memory_wiki_page WHERE repo_id = ? AND page_kind = ? AND stale = 0 ORDER BY page_kind, slug'
        )
        .all(repoId, opts.pageKind) as Record<string, unknown>[];
    } else if (opts.pageKind) {
      rows = this.db
        .prepare(
          'SELECT * FROM memory_wiki_page WHERE repo_id = ? AND page_kind = ? ORDER BY page_kind, slug'
        )
        .all(repoId, opts.pageKind) as Record<string, unknown>[];
    } else if (!includeStale) {
      rows = this.db
        .prepare(
          'SELECT * FROM memory_wiki_page WHERE repo_id = ? AND stale = 0 ORDER BY page_kind, slug'
        )
        .all(repoId) as Record<string, unknown>[];
    } else {
      rows = this.db
        .prepare('SELECT * FROM memory_wiki_page WHERE repo_id = ? ORDER BY page_kind, slug')
        .all(repoId) as Record<string, unknown>[];
    }
    return rows.map(rowToWikiPage);
  }

  get(id: number): WikiPage | null {
    const row = this.db
      .prepare('SELECT * FROM memory_wiki_page WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? rowToWikiPage(row) : null;
  }

  getBySlug(repoId: number, slug: string): WikiPage | null {
    const row = this.db
      .prepare('SELECT * FROM memory_wiki_page WHERE repo_id = ? AND slug = ?')
      .get(repoId, slug) as Record<string, unknown> | undefined;
    return row ? rowToWikiPage(row) : null;
  }

  upsert(
    input: WikiPageInput,
    opts?: { respectPinned?: boolean }
  ): { page: WikiPage; action: 'created' | 'updated' | 'skipped_pinned' } {
    validateWikiSlug(input.slug);
    validatePageKind(input.pageKind);
    const title = input.title?.trim() ?? '';
    const body = input.body?.trim() ?? '';
    if (!title) throw new MemoryError('Wiki 标题不能为空');
    if (!body) throw new MemoryError('Wiki 正文不能为空');
    const scope = input.scope !== undefined && input.scope !== null ? input.scope.trim() || null : null;
    const tokenCost = estimateTokens(body);

    const existing = this.getBySlug(input.repoId, input.slug);
    if (existing) {
      if (opts?.respectPinned && existing.pinned) {
        return { page: existing, action: 'skipped_pinned' };
      }
      const nextVersion = existing.version + 1;
      this.db
        .prepare(
          `UPDATE memory_wiki_page
           SET page_kind = ?, scope = ?, title = ?, body = ?, pinned = ?, stale = ?,
               token_cost = ?, version = ?, source_commit = ?,
               updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
           WHERE id = ?`
        )
        .run(
          input.pageKind,
          scope,
          title,
          body,
          input.pinned !== undefined ? (input.pinned ? 1 : 0) : (existing.pinned ? 1 : 0),
          input.stale !== undefined ? (input.stale ? 1 : 0) : (existing.stale ? 1 : 0),
          tokenCost,
          nextVersion,
          input.sourceCommit !== undefined ? input.sourceCommit : existing.sourceCommit,
          existing.id
        );
      const updated = this.get(existing.id)!;
      this.writeMarkdownFile(updated);
      return { page: updated, action: 'updated' };
    }

    const info = this.db
      .prepare(
        `INSERT INTO memory_wiki_page
           (repo_id, slug, page_kind, scope, title, body, pinned, stale, token_cost, version, source_commit)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`
      )
      .run(
        input.repoId,
        input.slug,
        input.pageKind,
        scope,
        title,
        body,
        input.pinned ? 1 : 0,
        input.stale ? 1 : 0,
        tokenCost,
        input.sourceCommit ?? null
      );
    const created = this.get(Number(info.lastInsertRowid))!;
    this.writeMarkdownFile(created);
    return { page: created, action: 'created' };
  }

  update(
    id: number,
    patch: Partial<Pick<WikiPageInput, 'pageKind' | 'scope' | 'title' | 'body' | 'pinned' | 'stale' | 'sourceCommit'>>,
    expectedRepoId?: number
  ): WikiPage {
    const current = this.get(id);
    if (!current || (expectedRepoId !== undefined && current.repoId !== expectedRepoId)) {
      throw new MemoryError('Wiki 页面不存在', 404);
    }
    const pageKind = patch.pageKind ?? current.pageKind;
    validatePageKind(pageKind);
    const title = patch.title !== undefined ? patch.title.trim() || current.title : current.title;
    const body = patch.body !== undefined ? patch.body.trim() || current.body : current.body;
    const contentChanged = title !== current.title || body !== current.body;
    const nextVersion = contentChanged ? current.version + 1 : current.version;
    const tokenCost = estimateTokens(body);
    const scope =
      patch.scope !== undefined
        ? patch.scope !== null
          ? patch.scope.trim() || null
          : null
        : current.scope;

    this.db
      .prepare(
        `UPDATE memory_wiki_page
         SET page_kind = ?, scope = ?, title = ?, body = ?, pinned = ?, stale = ?,
             token_cost = ?, version = ?, source_commit = ?,
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
         WHERE id = ?`
      )
      .run(
        pageKind,
        scope,
        title,
        body,
        patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : (current.pinned ? 1 : 0),
        patch.stale !== undefined ? (patch.stale ? 1 : 0) : (current.stale ? 1 : 0),
        tokenCost,
        nextVersion,
        patch.sourceCommit !== undefined ? patch.sourceCommit : current.sourceCommit,
        id
      );
    const updated = this.get(id)!;
    this.writeMarkdownFile(updated);
    return updated;
  }

  delete(id: number, expectedRepoId?: number): void {
    const current = this.get(id);
    if (!current || (expectedRepoId !== undefined && current.repoId !== expectedRepoId)) {
      throw new MemoryError('Wiki 页面不存在', 404);
    }
    this.db.prepare('DELETE FROM memory_wiki_page WHERE id = ?').run(id);
    const file = wikiFilePath(this.dataDir, current.repoId, current.slug);
    if (existsSync(file)) rmSync(file);
  }

  recordExposures(ids: number[]): void {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return;
    const stmt = this.db.prepare('UPDATE memory_wiki_page SET exposures = exposures + 1 WHERE id = ?');
    const tx = this.db.transaction(() => {
      for (const id of unique) stmt.run(id);
    });
    tx();
  }

  recordUsefulHits(ids: number[]): void {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return;
    const stmt = this.db.prepare('UPDATE memory_wiki_page SET useful_hits = useful_hits + 1 WHERE id = ?');
    const tx = this.db.transaction(() => {
      for (const id of unique) stmt.run(id);
    });
    tx();
  }

  /** Rebuild `_index` from non-stale `module` pages (unless `_index` is pinned). */
  rebuildIndex(repoId: number): WikiPage | null {
    const existing = this.getBySlug(repoId, '_index');
    if (existing?.pinned) return existing;

    const modules = this.list(repoId, { pageKind: 'module', includeStale: false });
    if (modules.length === 0) {
      if (existing) this.delete(existing.id, repoId);
      return null;
    }

    const lines = modules.map((p) => {
      const summary = firstLineSummary(p.body, 80);
      const scopeLabel = p.scope ? ` (${p.scope})` : '';
      return `- \`${p.slug}\`${scopeLabel}: ${p.title}${summary ? ` — ${summary}` : ''}`;
    });
    const res = this.upsert(
      {
        repoId,
        slug: '_index',
        pageKind: 'index',
        scope: null,
        title: '模块索引',
        body: lines.join('\n'),
        pinned: false,
      },
      { respectPinned: true }
    );
    return res.page;
  }

  private writeMarkdownFile(page: WikiPage): void {
    const file = wikiFilePath(this.dataDir, page.repoId, page.slug);
    mkdirSync(join(file, '..'), { recursive: true });
    const meta = JSON.stringify({
      slug: page.slug,
      pageKind: page.pageKind,
      scope: page.scope,
      pinned: page.pinned,
      version: page.version,
    });
    const content = `<!-- crh-wiki: ${meta} -->\n# ${page.title}\n\n${page.body}\n`;
    writeFileSync(file, content, 'utf8');
  }

  /** Re-import markdown wiki files edited by hand under `memory/<repoId>/wiki/`. */
  reloadFromMarkdown(repoId: number): { updated: number; created: number } {
    const root = wikiDir(this.dataDir, repoId);
    if (!existsSync(root)) return { updated: 0, created: 0 };

    const targets: { file: string; defaultSlug: string; defaultKind: WikiPageKind }[] = [
      { file: join(root, '_index.md'), defaultSlug: '_index', defaultKind: 'index' },
      { file: join(root, '_invariants.md'), defaultSlug: '_invariants', defaultKind: 'invariants' },
    ];
    const modDir = join(root, 'modules');
    if (existsSync(modDir)) {
      for (const name of readdirSync(modDir)) {
        if (!name.endsWith('.md')) continue;
        const base = name.slice(0, -3).toLowerCase();
        const slug = `modules/${base}`;
        if (!MODULE_SLUG_RE.test(slug) || slug.includes('..')) continue;
        targets.push({ file: join(modDir, name), defaultSlug: slug, defaultKind: 'module' });
      }
    }

    let updated = 0;
    let created = 0;
    for (const t of targets) {
      if (!existsSync(t.file)) continue;
      const parsed = parseWikiMarkdown(readFileSync(t.file, 'utf8'), t.defaultSlug, t.defaultKind);
      if (!parsed.body.trim()) continue;
      const res = this.upsert({
        repoId,
        slug: parsed.slug,
        pageKind: parsed.pageKind,
        scope: parsed.scope,
        title: parsed.title,
        body: parsed.body,
        pinned: parsed.pinned,
      });
      if (res.action === 'updated') updated++;
      else if (res.action === 'created') created++;
    }
    return { updated, created };
  }
}

function parseWikiMarkdown(
  raw: string,
  defaultSlug: string,
  defaultKind: WikiPageKind
): { slug: string; pageKind: WikiPageKind; scope: string | null; title: string; body: string; pinned?: boolean } {
  const lines = raw.split(/\r?\n/);
  let idx = 0;
  let slug = defaultSlug;
  let pageKind: WikiPageKind = defaultKind;
  let scope: string | null = null;
  let pinned: boolean | undefined;

  if (idx < lines.length) {
    const m = WIKI_META_RE.exec(lines[idx].trim());
    if (m) {
      idx++;
      try {
        const meta = JSON.parse(m[1]) as Record<string, unknown>;
        if (typeof meta.slug === 'string') {
          try {
            validateWikiSlug(meta.slug);
            slug = meta.slug;
          } catch {
            // keep default slug
          }
        }
        if (meta.pageKind === 'index' || meta.pageKind === 'invariants' || meta.pageKind === 'module') {
          pageKind = meta.pageKind;
        }
        if (typeof meta.scope === 'string' || meta.scope === null) {
          scope = meta.scope;
        }
        if (typeof meta.pinned === 'boolean') {
          pinned = meta.pinned;
        }
      } catch {
        // ignore malformed metadata comment
      }
    }
  }

  while (idx < lines.length && lines[idx].trim() === '') idx++;
  let title = slug;
  if (idx < lines.length && lines[idx].startsWith('# ')) {
    title = lines[idx].slice(2).trim() || slug;
    idx++;
  }
  const body = lines.slice(idx).join('\n').trim();
  return { slug, pageKind, scope, title, body, pinned };
}

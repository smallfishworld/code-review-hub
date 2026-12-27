import Database from 'better-sqlite3';
import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { rankEntries } from './retrieval.js';
import type { MemoryEntry } from './store.js';

/**
 * Read-only stdio MCP bridge for project memory (Memory 2.0).
 *
 * Spawned by review engines as `mcp_servers["memory.query"]`; configuration
 * arrives via env (CRP_DATA_DIR / CRP_REPO_ID / optional CRP_MEMORY_HIT_LOG),
 * and the tool parameters deliberately carry NO repo identifier: every query
 * is forced through `WHERE repo_id = ?`, so cross-repo reads are structurally
 * unreachable.
 *
 * The bridge opens the platform SQLite READ-ONLY (WAL multi-process reads are
 * safe) and exposes exactly five read-only tools. There are no write tools
 * by design — memory writes must stay inside the governed distillation /
 * feedback pipelines.
 */

export const BUILTIN_MEMORY_QUERY = 'memory.query';

export interface BridgeTools {
  wiki_list: (args: Record<string, unknown>) => Promise<string>;
  wiki_read: (args: { slug?: unknown }) => Promise<string>;
  memory_search: (args: {
    query?: unknown;
    kind?: unknown;
    includeCandidates?: unknown;
    limit?: unknown;
  }) => Promise<string>;
  memory_get: (args: { id?: unknown }) => Promise<string>;
  memory_stats: (args: Record<string, unknown>) => Promise<string>;
}

const BODY_LIMIT = 2000;
const WIKI_BODY_LIMIT = 8000;
const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 10;
const KINDS = ['architecture', 'convention', 'pitfall', 'suppression', 'history', 'glossary'];

function ftsAvailable(db: Database.Database): boolean {
  const row = db
    .prepare("SELECT value FROM setting WHERE key = 'memory_fts_available'")
    .get() as { value: string } | undefined;
  return row?.value === '1';
}

function entryFromRow(row: Record<string, unknown>): MemoryEntry {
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

function truncate(text: string, limit = BODY_LIMIT): string {
  return text.length > limit ? text.slice(0, limit) + '…' : text;
}

function firstSummary(body: string, maxLen = 100): string {
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.replace(/^#+\s*/, '').replace(/^[-*]\s*/, '').trim();
    if (line) return line.length > maxLen ? line.slice(0, maxLen) + '…' : line;
  }
  return '';
}

function recordHitLog(type: 'wiki' | 'entry', id: number): void {
  const hitLogPath = process.env.CRP_MEMORY_HIT_LOG;
  if (!hitLogPath) return;
  try {
    appendFileSync(hitLogPath, JSON.stringify({ type, id }) + '\n', 'utf8');
  } catch {
    // Best-effort telemetry only: never fail a tool call over hit logging.
  }
}

function toDto(e: MemoryEntry): Record<string, unknown> {
  return {
    id: e.id,
    kind: e.kind,
    title: e.title,
    scope: e.scope,
    body: truncate(e.body),
    confidence: Number(e.confidence.toFixed(2)),
    tier: e.tier,
    pinned: e.pinned,
    symbol: e.symbol,
    exposures: e.exposures,
    hits: e.hits,
    feedbackCount: e.feedbackCount,
    status: e.status,
    updatedAt: e.updatedAt,
    sourceTaskId: e.sourceTaskId,
  };
}

/** Create the read-only tool handlers bound to one repo scope. */
export function createBridgeTools(db: Database.Database, repoId: number): BridgeTools {
  return {
    async wiki_list() {
      const rows = db
        .prepare(
          `SELECT slug, page_kind, scope, title, token_cost, body
           FROM memory_wiki_page
           WHERE repo_id = ? AND stale = 0
           ORDER BY page_kind, slug`
        )
        .all(repoId) as {
        slug: string;
        page_kind: string;
        scope: string | null;
        title: string;
        token_cost: number;
        body: string;
      }[];
      const pages = rows.map((r) => ({
        slug: r.slug,
        pageKind: r.page_kind,
        scope: r.scope,
        title: r.title,
        tokenCost: r.token_cost,
        summary: firstSummary(r.body),
      }));
      return JSON.stringify({ count: pages.length, pages }, null, 1);
    },

    async wiki_read(args) {
      const slug = typeof args.slug === 'string' ? args.slug.trim() : '';
      if (!slug) return '请提供 slug 参数';
      const row = db
        .prepare(
          `SELECT id, slug, page_kind, scope, title, body, pinned, stale, token_cost, version, source_commit, updated_at
           FROM memory_wiki_page
           WHERE repo_id = ? AND slug = ?`
        )
        .get(repoId, slug) as
        | {
            id: number;
            slug: string;
            page_kind: string;
            scope: string | null;
            title: string;
            body: string;
            pinned: number;
            stale: number;
            token_cost: number;
            version: number;
            source_commit: string | null;
            updated_at: string;
          }
        | undefined;
      if (!row) return `未找到 slug=${slug} 的 Wiki 页面（或属于其他仓库）`;
      recordHitLog('wiki', row.id);
      return JSON.stringify(
        {
          id: row.id,
          slug: row.slug,
          pageKind: row.page_kind,
          scope: row.scope,
          title: row.title,
          body: truncate(row.body, WIKI_BODY_LIMIT),
          pinned: row.pinned === 1,
          stale: row.stale === 1,
          tokenCost: row.token_cost,
          version: row.version,
          sourceCommit: row.source_commit,
          updatedAt: row.updated_at,
        },
        null,
        1
      );
    },

    async memory_search(args) {
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      if (!query) return '请提供 query 搜索词';
      const kind = typeof args.kind === 'string' && KINDS.includes(args.kind) ? args.kind : null;
      const includeCandidates = args.includeCandidates === true;
      let limit = Number(args.limit);
      if (!Number.isFinite(limit)) limit = DEFAULT_LIMIT;
      limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(limit)));

      const terms = query.split(/\s+/).map((t) => t.trim()).filter(Boolean);
      const hasShortTerm = terms.some((t) => t.length < 3);
      // FTS trigram cannot index terms < 3 chars (e.g. 2-char CJK like "鉴权",
      // "死锁", "事务"). If any term is shorter than 3 chars, go straight to
      // LIKE (AND first, then OR fallback) so short terms are never dropped.
      let rows =
        !hasShortTerm && ftsAvailable(db)
          ? ftsSearch(db, repoId, query, kind, includeCandidates)
          : [];
      if (rows.length === 0) rows = likeSearch(db, repoId, query, kind, includeCandidates);
      const ranked = rankEntries(rows, Date.now()).sort((a, b) => b.score - a.score);
      if (ranked.length === 0) {
        return kind
          ? `该仓库没有匹配「${query}」的 ${kind} 类记忆`
          : `该仓库没有匹配「${query}」的记忆`;
      }
      const out = ranked.slice(0, limit).map((s) => toDto(s.entry));
      return JSON.stringify({ count: out.length, entries: out }, null, 1);
    },

    async memory_get(args) {
      const id = Number(args.id);
      if (!Number.isSafeInteger(id) || id <= 0) return 'id 必须是正整数';
      // repo_id is part of the predicate: another repo's id is unreachable.
      const row = db
        .prepare('SELECT * FROM memory_entry WHERE id = ? AND repo_id = ?')
        .get(id, repoId) as Record<string, unknown> | undefined;
      if (!row) return `未找到 id=${id} 的记忆（或属于其他仓库）`;
      const entry = entryFromRow(row);
      recordHitLog('entry', entry.id);
      return JSON.stringify(toDto(entry), null, 1);
    },

    async memory_stats() {
      const byKind: Record<string, number> = {};
      const rows = db
        .prepare(
          "SELECT kind, COUNT(*) AS n FROM memory_entry WHERE repo_id = ? AND status = 'active' GROUP BY kind"
        )
        .all(repoId) as unknown as { kind: string; n: number }[];
      let active = 0;
      for (const r of rows) {
        byKind[r.kind] = r.n;
        active += r.n;
      }
      const archived = (
        db
          .prepare("SELECT COUNT(*) AS n FROM memory_entry WHERE repo_id = ? AND status = 'archived'")
          .get(repoId) as { n: number }
      ).n;
      const wikiPages = (
        db
          .prepare('SELECT COUNT(*) AS n FROM memory_wiki_page WHERE repo_id = ? AND stale = 0')
          .get(repoId) as { n: number }
      ).n;
      const reviewCount = (
        db
          .prepare('SELECT value FROM setting WHERE key = ?')
          .get('memory_review_count_' + String(repoId)) as { value: string } | undefined
      )?.value;
      return JSON.stringify(
        {
          active,
          archived,
          wikiPages,
          byKind,
          ftsAvailable: ftsAvailable(db),
          reviewCount: reviewCount ? Number(reviewCount) : 0,
        },
        null,
        1
      );
    },
  };
}

/** FTS5 search: terms >= 3 chars (trigram minimum), double-quoted, AND. */
function ftsSearch(
  db: Database.Database,
  repoId: number,
  query: string,
  kind: string | null,
  includeCandidates: boolean
): MemoryEntry[] {
  const terms = query
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 3)
    .map((t) => `"${t.replace(/"/g, '""')}"`);
  if (terms.length === 0) return [];
  const match = terms.join(' ');
  const tierClause = includeCandidates ? '' : " AND memory_entry.tier = 'verified'";
  const rows = (
    kind
      ? db
          .prepare(
            `SELECT memory_entry.* FROM memory_fts
             JOIN memory_entry ON memory_entry.id = memory_fts.rowid
             WHERE memory_fts MATCH ? AND memory_entry.repo_id = ? AND memory_entry.status = 'active'
               AND memory_entry.confidence >= 0.3${tierClause} AND memory_entry.kind = ?
             LIMIT 20`
          )
          .all(match, repoId, kind)
      : db
          .prepare(
            `SELECT memory_entry.* FROM memory_fts
             JOIN memory_entry ON memory_entry.id = memory_fts.rowid
             WHERE memory_fts MATCH ? AND memory_entry.repo_id = ? AND memory_entry.status = 'active'
               AND memory_entry.confidence >= 0.3${tierClause}
             LIMIT 20`
          )
          .all(match, repoId)
  ) as Record<string, unknown>[];
  return rows.map(entryFromRow);
}

/** LIKE fallback: prefer AND across terms first, fall back to OR if AND yields 0 rows. */
function likeSearch(
  db: Database.Database,
  repoId: number,
  query: string,
  kind: string | null,
  includeCandidates: boolean
): MemoryEntry[] {
  const terms = query.split(/\s+/).map((t) => t.trim()).filter(Boolean);
  if (terms.length === 0) return [];
  const params: string[] = [];
  for (const t of terms) params.push(`%${t}%`, `%${t}%`);
  const tierClause = includeCandidates ? '' : " AND tier = 'verified'";
  const run = (op: 'AND' | 'OR'): Record<string, unknown>[] => {
    const conds = terms.map(() => '(title LIKE ? OR body LIKE ?)').join(` ${op} `);
    const sql =
      `SELECT * FROM memory_entry WHERE repo_id = ? AND status = 'active' AND confidence >= 0.3${tierClause}` +
      (kind ? ' AND kind = ?' : '') +
      ` AND (${conds}) LIMIT 20`;
    const args: (string | number)[] = kind ? [repoId, kind, ...params] : [repoId, ...params];
    return db.prepare(sql).all(...args) as Record<string, unknown>[];
  };
  const andRows = run('AND');
  const rows = andRows.length > 0 || terms.length === 1 ? andRows : run('OR');
  return rows.map(entryFromRow);
}

/** Tool declarations served on tools/list (standard MCP inputSchema). */
export const TOOL_DEFS = [
  {
    name: 'wiki_list',
    description: '列出本项目（当前仓库）所有未过期的分层 Wiki 页面（全局不变量、模块索引、各模块 Wiki 的 slug 与摘要）。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'wiki_read',
    description: '按 slug 读取本项目某张分层 Wiki 页面的完整内容（例如 _invariants、_index、modules/auth）。',
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: 'wiki_list 或索引中返回的页面 slug' },
      },
      required: ['slug'],
    },
  },
  {
    name: 'memory_search',
    description:
      '查询本项目（当前仓库）沉淀的项目记忆：项目约定、已知坑点、已确认误报（suppression）、历史修复等。用简短关键词搜索，例如 "空指针"、"logger 约定"、"误报"。默认仅搜索 verified 条目。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键词（支持中文；多个词用空格分隔为 AND，无命中时回退 OR）' },
        kind: {
          type: 'string',
          enum: KINDS,
          description: '可选：限定记忆类型',
        },
        includeCandidates: {
          type: 'boolean',
          description: '可选：是否包含观察期 candidate 记忆（默认 false）',
        },
        limit: { type: 'integer', description: '返回条数上限（默认 5，最大 10）' },
      },
      required: ['query'],
    },
  },
  {
    name: 'memory_get',
    description: '按 id 获取一条项目记忆的完整内容（正文、作用范围、层级、符号、曝光/命中统计、来源评审任务）。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'integer', description: 'memory_search 返回的条目 id' } },
      required: ['id'],
    },
  },
  {
    name: 'memory_stats',
    description: '查看本项目当前记忆库的统计（各类条目数、Wiki 页面数、全文检索可用性、已完成评审次数）。',
    inputSchema: { type: 'object', properties: {} },
  },
] as const;

/** Dispatch one tools/call. Never throws: failures become tool output text. */
export async function runTool(
  db: Database.Database,
  repoId: number,
  name: string,
  args: Record<string, unknown>
): Promise<string> {
  const tools = createBridgeTools(db, repoId);
  switch (name) {
    case 'wiki_list':
      return tools.wiki_list(args);
    case 'wiki_read':
      return tools.wiki_read(args);
    case 'memory_search':
      return tools.memory_search(args);
    case 'memory_get':
      return tools.memory_get(args);
    case 'memory_stats':
      return tools.memory_stats(args);
    default:
      return `未知工具: ${name}`;
  }
}

/** Open the platform database read-only; returns a reason string on failure. */
export function openReadonly(dataDir: string): { db?: Database.Database; error?: string } {
  // The platform db file is platform.db (openDatabase default; configurable
  // via DbOptions.fileName — that option doesn't reach the bridge env, so the
  // bridge tries both known names).
  const candidates = [join(dataDir, 'platform.db'), join(dataDir, 'app.db')];
  const dbPath = candidates.find((p) => existsSync(p));
  if (!dbPath) return { error: `记忆库文件不存在（尝试: ${candidates.join(', ')}）` };
  try {
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    db.pragma('busy_timeout = 3000');
    return { db };
  } catch (err) {
    return { error: `记忆库打开失败: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * stdio entry: newline-delimited JSON-RPC. Supports initialize / tools/list /
 * tools/call; notifications (no id) are ignored. ocr's MCP client speaks this
 * framing (verified live against codegraph serve --mcp).
 */
export async function main(): Promise<void> {
  const dataDir = process.env.CRP_DATA_DIR;
  const repoId = Number(process.env.CRP_REPO_ID);
  if (!dataDir || !Number.isSafeInteger(repoId) || repoId <= 0) {
    console.error(
      'memory-mcp-bridge 需要环境变量 CRP_DATA_DIR（平台数据目录）与 CRP_REPO_ID（仓库 id）；本进程由平台评审时自动注入，请勿手工启动。'
    );
    process.exit(1);
  }
  const opened = openReadonly(dataDir);
  if (!opened.db) {
    console.error(`memory-mcp-bridge: ${opened.error}`);
    process.exit(1);
  }
  const db = opened.db;

  const reply = (id: unknown, result: unknown): void => {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
  };
  const replyError = (id: unknown, code: number, message: string): void => {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n');
  };

  let buffer = '';
  // Serialize chunk processing: a slow tool call must never interleave with
  // the next chunk's replies (JSON-RPC responses stay in request order).
  let tail: Promise<void> = Promise.resolve();
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    tail = tail.then(() =>
      (async () => {
        buffer += chunk;
        for (;;) {
          const idx = buffer.indexOf('\n');
          if (idx === -1) break;
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (!line) continue;
          let msg: {
            id?: unknown;
            method?: string;
            params?: { name?: string; arguments?: Record<string, unknown> };
          };
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          if (!msg || typeof msg !== 'object') continue;
          if (msg.id === undefined || msg.id === null) continue; // notification
          switch (msg.method) {
            case 'initialize':
              reply(msg.id, {
                protocolVersion: '2024-11-05',
                capabilities: { tools: {} },
                serverInfo: { name: BUILTIN_MEMORY_QUERY, version: '1.0.0' },
              });
              break;
            case 'tools/list':
              reply(msg.id, { tools: TOOL_DEFS });
              break;
            case 'tools/call': {
              const name = msg.params?.name ?? '';
              const args = msg.params?.arguments ?? {};
              try {
                const text = await runTool(db, repoId, name, args);
                reply(msg.id, { content: [{ type: 'text', text }], isError: false });
              } catch (err) {
                const text = `记忆查询失败: ${err instanceof Error ? err.message : String(err)}`;
                reply(msg.id, { content: [{ type: 'text', text }], isError: false });
              }
              break;
            }
            default:
              replyError(msg.id, -32601, `method not found: ${msg.method ?? '(none)'}`);
          }
        }
      })()
    );
  });
  const shutdown = (): void => {
    db.close();
    process.exit(0);
  };
  process.stdin.on('end', shutdown);
  // A stdin error never fires 'end' — without this the bridge would hang
  // forever holding its readonly connection.
  process.stdin.on('error', shutdown);
}

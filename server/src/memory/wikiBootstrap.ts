import Database from 'better-sqlite3';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { CredentialService } from '../crypto/credentialService.js';
import { resolveProvider, resolveRepositoryProvider } from '../providers/ocrProviderConfig.js';
import { callLlm } from './distill.js';
import { estimateTokens } from './retrieval.js';
import { MemoryError, type MemoryStore } from './store.js';
import { validateWikiSlug, type WikiPage, type WikiStore } from './wikiStore.js';

/**
 * Cold-start workspace + CodeGraph scanner & L1 Wiki bootstrap (Memory 2.0).
 */

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.svn',
  'dist',
  'build',
  'target',
  'coverage',
  'vendor',
  '__pycache__',
  'out',
]);

const MANIFEST_FILES = [
  'package.json',
  'Cargo.toml',
  'go.mod',
  'pom.xml',
  'build.gradle',
  'CMakeLists.txt',
  'README.md',
];

const SOURCE_EXT_RE = /\.(?:[jt]sx?|mjs|cjs|py|go|rs|java|kt|scala|c|cc|cpp|h|hpp|cs|rb|php|swift|sql)$/i;

export interface ModuleCluster {
  scope: string;
  fileCount: number;
  sampleFiles: string[];
}

export interface WorkspaceScan {
  wcDir: string;
  topEntries: string[];
  manifests: { name: string; head: string }[];
  modules: ModuleCluster[];
  codeGraphHints: string[];
}

export interface BootstrapWikiResult {
  created: number;
  updated: number;
  skippedPinned: number;
  pages: WikiPage[];
}

/** Returns true if `dir` contains at least one entry besides `.git`/`.svn`. */
export function hasCheckedOutFiles(dir: string): boolean {
  try {
    const names = readdirSync(dir);
    return names.some((n) => n !== '.git' && n !== '.svn');
  } catch {
    return false;
  }
}

/**
 * Locate the most recently modified working copy for `repoId` across both
 * `<dataDir>/workcopies/` (production `workCopyDir`) and `<dataDir>/repos/`
 * (legacy / custom layouts), covering versioned and slotted variants:
 *   `${repoId}`, `${repoId}-v*`, `${repoId}-slot-*`, `${repoId}-v*-slot-*`,
 *   `${repoId}-s*`, `${repoId}-v*-s*`.
 */
export function findRepoWorkspace(dataDir: string, repoId: number): string | null {
  const matcher = new RegExp(`^${repoId}(?:-v\\d+)?(?:-slot-\\d+|-s\\d+)?$`);
  const roots = [join(dataDir, 'workcopies'), join(dataDir, 'repos')];
  let best: { path: string; mtimeMs: number } | null = null;

  for (const root of roots) {
    if (!existsSync(root)) continue;
    let names: string[];
    try {
      names = readdirSync(root);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!matcher.test(name)) continue;
      const full = join(root, name);
      try {
        const st = statSync(full);
        if (!st.isDirectory()) continue;
        if (!hasCheckedOutFiles(full)) continue;
        if (!best || st.mtimeMs > best.mtimeMs) {
          best = { path: full, mtimeMs: st.mtimeMs };
        }
      } catch {
        continue;
      }
    }
  }
  return best?.path ?? null;
}

/** Walk the working copy, read manifests, cluster source dirs, and probe CodeGraph read-only. */
export function scanWorkspaceModules(wcDir: string): WorkspaceScan {
  let topEntries: string[];
  try {
    topEntries = readdirSync(wcDir)
      .filter((n) => !n.startsWith('.'))
      .slice(0, 50);
  } catch {
    topEntries = [];
  }

  const manifests: { name: string; head: string }[] = [];
  for (const name of MANIFEST_FILES) {
    const file = join(wcDir, name);
    if (!existsSync(file)) continue;
    try {
      const head = readFileSync(file, 'utf8').slice(0, 1200);
      manifests.push({ name, head });
    } catch {
      // ignore unreadable manifest
    }
  }

  const dirStats = new Map<string, { count: number; samples: string[] }>();
  let visited = 0;
  const MAX_FILES = 2000;
  const MAX_DEPTH = 5;

  const walk = (absDir: string, relDir: string, depth: number): void => {
    if (visited >= MAX_FILES || depth > MAX_DEPTH) return;
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (visited >= MAX_FILES) break;
      const name = ent.name;
      if (name.startsWith('.') || SKIP_DIRS.has(name)) continue;
      const absChild = join(absDir, name);
      const relChild = relDir ? `${relDir}/${name}` : name;
      if (ent.isDirectory()) {
        walk(absChild, relChild, depth + 1);
      } else if (ent.isFile() && SOURCE_EXT_RE.test(name)) {
        visited++;
        const segs = relDir ? relDir.split('/') : [];
        // Cluster at 1-3 segments so monorepos (server/src/memory) stay granular
        const clusterKey = segs.length === 0 ? '.' : segs.slice(0, Math.min(3, segs.length)).join('/');
        const bucket = dirStats.get(clusterKey) ?? { count: 0, samples: [] };
        bucket.count++;
        if (bucket.samples.length < 5) bucket.samples.push(relChild);
        dirStats.set(clusterKey, bucket);
      }
    }
  };
  walk(wcDir, '', 0);

  const modules: ModuleCluster[] = [...dirStats.entries()]
    .filter(([scope]) => scope !== '.')
    .sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]))
    .slice(0, 15)
    .map(([scope, info]) => ({ scope, fileCount: info.count, sampleFiles: info.samples }));

  const codeGraphHints = probeCodeGraphHints(wcDir);
  return { wcDir, topEntries, manifests, modules, codeGraphHints };
}

/** Best-effort read-only probe of `.codegraph-crh-*\/codegraph.db` if present in `wcDir`. */
function probeCodeGraphHints(wcDir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(wcDir);
  } catch {
    return [];
  }
  const graphDir = names.find((n) => n.startsWith('.codegraph-crh-'));
  if (!graphDir) return [];
  const dbPath = join(wcDir, graphDir, 'codegraph.db');
  if (!existsSync(dbPath)) return [];

  let gdb: Database.Database | undefined;
  try {
    gdb = new Database(dbPath, { readonly: true, fileMustExist: true });
    const tables = new Set(
      (gdb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[])
        .map((r) => r.name)
    );
    const hints: string[] = [];
    // Attempt safe read-only extraction across known CodeGraph schema shapes.
    const nodeTable = tables.has('nodes') ? 'nodes' : tables.has('symbols') ? 'symbols' : null;
    if (nodeTable) {
      const cols = new Set(
        (gdb.prepare(`PRAGMA table_info(${nodeTable})`).all() as { name: string }[]).map((c) => c.name)
      );
      if (cols.has('file_path') && cols.has('name')) {
        const rows = gdb
          .prepare(`SELECT name, file_path FROM ${nodeTable} WHERE file_path IS NOT NULL LIMIT 15`)
          .all() as { name: string; file_path: string }[];
        for (const r of rows) hints.push(`symbol: ${r.name} @ ${r.file_path}`);
      } else if (cols.has('file') && cols.has('name')) {
        const rows = gdb
          .prepare(`SELECT name, file FROM ${nodeTable} WHERE file IS NOT NULL LIMIT 15`)
          .all() as { name: string; file: string }[];
        for (const r of rows) hints.push(`symbol: ${r.name} @ ${r.file}`);
      }
    }
    return hints.slice(0, 20);
  } catch {
    return [];
  } finally {
    try {
      gdb?.close();
    } catch {
      // ignore close errors
    }
  }
}

export function buildWikiBootstrapPrompt(scan: WorkspaceScan): string {
  const lines: string[] = [
    '你是代码评审平台的项目 Wiki 初始化器。根据以下仓库结构摘要，生成一份精炼、准确的分层 Wiki JSON 对象。',
    '只输出一个 JSON 对象，不要输出任何其他文字。格式如下：',
    '{',
    '  "invariants": { "title": "全局不变量与架构红线", "body": "..." },',
    '  "modules": [',
    '    {',
    '      "slug": "modules/auth",',
    '      "scope": "server/src/auth",',
    '      "title": "认证与权限模块",',
    '      "body": "### 职责边界\\n...\\n\\n### 核心状态与不变量\\n...\\n\\n### 变更联动点 (Change Coupling)\\n...\\n\\n### 模块专属 Checklist\\n..."',
    '    }',
    '  ]',
    '}',
    '约束：',
    '1. invariants 正文控制在 600 token 以内，只写全仓库级红线、构建与测试约束、安全边界。',
    '2. modules 选取 6–15 个最核心的源码目录（或根据实际目录数少于 6 个时全选），slug 必须为 modules/<小写字母数字._->。',
    '3. 每个 module 的 body 严格包含 4 个小节：职责边界、核心状态与不变量、变更联动点 (Change Coupling)、模块专属 Checklist。',
    '',
    '顶层文件/目录: ' + (scan.topEntries.join(', ') || '（空）'),
  ];

  if (scan.modules.length > 0) {
    lines.push('', '核心源码目录聚类:');
    for (const m of scan.modules) {
      lines.push(`- ${m.scope} (${m.fileCount} files, e.g. ${m.sampleFiles.slice(0, 3).join(', ')})`);
    }
  }

  for (const m of scan.manifests) {
    lines.push('', `--- ${m.name} (头部) ---`, m.head);
  }

  if (scan.codeGraphHints.length > 0) {
    lines.push('', 'CodeGraph 符号参考:', ...scan.codeGraphHints);
  }

  return lines.join('\n');
}

function normalizeModuleSlug(raw: string, fallbackScope: string | null): string {
  const cleaned = (raw || fallbackScope || 'module')
    .toLowerCase()
    .replace(/^modules\//, '')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/^[^a-z0-9]+|[-_.]+$/g, '')
    .slice(0, 72);
  const slug = `modules/${cleaned || 'module'}`;
  validateWikiSlug(slug);
  return slug;
}

function truncateToTokens(text: string, maxTokens: number): string {
  if (estimateTokens(text) <= maxTokens) return text;
  const out: string[] = [];
  let used = 0;
  for (const line of text.split(/\r?\n/)) {
    const cost = estimateTokens(line + '\n');
    if (out.length > 0 && used + cost > maxTokens) break;
    out.push(line);
    used += cost;
  }
  return out.join('\n').trim();
}

interface ParsedBootstrapPayload {
  invariants?: { title: string; body: string };
  modules: { slug: string; scope: string | null; title: string; body: string }[];
}

export function parseWikiBootstrapOutput(text: string): ParsedBootstrapPayload {
  const answer = text.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, '').trim();
  const objStart = answer.indexOf('{');
  const objEnd = answer.lastIndexOf('}');
  if (objStart !== -1 && objEnd > objStart) {
    try {
      const parsed = JSON.parse(answer.slice(objStart, objEnd + 1)) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const result: ParsedBootstrapPayload = { modules: [] };
        if (parsed.invariants && typeof parsed.invariants === 'object') {
          const inv = parsed.invariants as Record<string, unknown>;
          const title = typeof inv.title === 'string' && inv.title.trim() ? inv.title.trim() : '全局不变量与架构红线';
          const body = typeof inv.body === 'string' ? inv.body.trim() : '';
          if (body) result.invariants = { title, body: truncateToTokens(body, 600) };
        }
        if (Array.isArray(parsed.modules)) {
          for (const item of parsed.modules.slice(0, 15)) {
            if (!item || typeof item !== 'object') continue;
            const m = item as Record<string, unknown>;
            const scope = typeof m.scope === 'string' && m.scope.trim() ? m.scope.trim() : null;
            const title = typeof m.title === 'string' ? m.title.trim() : '';
            const body = typeof m.body === 'string' ? m.body.trim() : '';
            if (!title || !body) continue;
            const slug = normalizeModuleSlug(typeof m.slug === 'string' ? m.slug : '', scope);
            result.modules.push({ slug, scope, title, body });
          }
        }
        if (result.invariants || result.modules.length > 0) return result;
      }
    } catch {
      // fall through to array fallback
    }
  }

  // Legacy array fallback (keeps compatibility with simpler models returning JSON arrays)
  const arrStart = answer.indexOf('[');
  const arrEnd = answer.lastIndexOf(']');
  if (arrStart !== -1 && arrEnd > arrStart) {
    const arr = JSON.parse(answer.slice(arrStart, arrEnd + 1)) as Record<string, unknown>[];
    if (Array.isArray(arr) && arr.length > 0) {
      const invLines: string[] = [];
      for (const raw of arr.slice(0, 8)) {
        const title = typeof raw.title === 'string' ? raw.title.trim() : '';
        const body = typeof raw.body === 'string' ? raw.body.trim() : '';
        if (title && body) invLines.push(`- **${title}**: ${body}`);
      }
      if (invLines.length > 0) {
        return {
          invariants: {
            title: '全局不变量与架构红线',
            body: truncateToTokens(invLines.join('\n'), 600),
          },
          modules: [],
        };
      }
    }
  }

  throw new Error('模型输出不是有效的 Wiki JSON 结构');
}

/**
 * Generate or refresh L1 Wiki pages (`_invariants`, `modules/*`, `_index`) for a repo.
 * Skips pages marked `pinned = 1`. Logs a `wiki_bootstrap` evolution entry.
 */
export async function bootstrapRepoWiki(
  db: Database.Database,
  credentials: CredentialService,
  store: MemoryStore,
  wikiStore: WikiStore,
  dataDir: string,
  repoId: number
): Promise<BootstrapWikiResult> {
  const repo = db.prepare('SELECT id, name FROM repo WHERE id = ?').get(repoId) as
    | { id: number; name: string }
    | undefined;
  if (!repo) throw new MemoryError('仓库不存在', 404);

  const wcDir = findRepoWorkspace(dataDir, repoId);
  if (!wcDir) {
    throw new MemoryError('工作副本尚未初始化，请先触发一次评审或等待预热完成', 409);
  }

  const provider =
    resolveRepositoryProvider(db, credentials, repoId) ?? resolveProvider(db, credentials);
  if (!provider) {
    throw new MemoryError('未配置 LLM Provider', 409);
  }

  const scan = scanWorkspaceModules(wcDir);
  const prompt = buildWikiBootstrapPrompt(scan);
  const maxTokens = provider.maxOutputTokens ? Math.min(4000, provider.maxOutputTokens) : 4000;
  const text = await callLlm({
    apiBase: provider.apiBase,
    apiKey: provider.apiKey,
    model: provider.model,
    protocol: provider.protocol,
    prompt,
    maxTokens,
    maxTokensField: provider.maxTokensField,
    disableThinking: true,
  });

  const payload = parseWikiBootstrapOutput(text);
  let created = 0;
  let updated = 0;
  let skippedPinned = 0;
  const pages: WikiPage[] = [];

  const record = (res: { page: WikiPage; action: 'created' | 'updated' | 'skipped_pinned' }): void => {
    if (res.action === 'created') created++;
    else if (res.action === 'updated') updated++;
    else skippedPinned++;
    pages.push(res.page);
  };

  if (payload.invariants) {
    record(
      wikiStore.upsert(
        {
          repoId,
          slug: '_invariants',
          pageKind: 'invariants',
          scope: null,
          title: payload.invariants.title,
          body: payload.invariants.body,
        },
        { respectPinned: true }
      )
    );
  }

  for (const mod of payload.modules) {
    record(
      wikiStore.upsert(
        {
          repoId,
          slug: mod.slug,
          pageKind: 'module',
          scope: mod.scope,
          title: mod.title,
          body: mod.body,
        },
        { respectPinned: true }
      )
    );
  }

  const indexPage = wikiStore.rebuildIndex(repoId);
  if (indexPage && !pages.some((p) => p.id === indexPage.id)) {
    pages.push(indexPage);
  }

  const logTargetId = indexPage?.id ?? pages[0]?.id ?? 0;
  if (logTargetId > 0) {
    store.logEvolution({
      repoId,
      action: 'wiki_bootstrap',
      targetType: 'wiki',
      targetId: logTargetId,
      detail: `bootstrap completed: created=${created}, updated=${updated}, skippedPinned=${skippedPinned}, scannedModules=${scan.modules.length}`,
    });
  }

  return { created, updated, skippedPinned, pages };
}

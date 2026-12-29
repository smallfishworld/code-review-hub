import type Database from 'better-sqlite3';
import {
  ACCEPTED_RISK_NOTICE,
  estimateTokens,
  matchesScope,
  MemoryRetrieval,
  rankEntries,
  renderMemoryEntryBlock,
  type ReviewMemoryEntry,
} from './retrieval.js';
import type { MemoryStore } from './store.js';
import { firstLineSummary, type WikiPage, type WikiStore } from './wikiStore.js';

/**
 * 5-Bucket Tiered Context Assembler (Memory 2.0):
 *   Bucket 0: Engine-agnostic usage & safety header (+ accepted-risk notice if needed)
 *   Bucket 1 (25%): `_invariants` wiki page + `pinned = 1` global entries
 *   Bucket 2 (40%): Matching non-stale `module` wiki pages ranked by (matchedFileCount, scopeDepth)
 *   Bucket 3 (25% + unused slack): Calibration ledger (acceptedRisk + suppression) + verified entries
 *             (+ at most 2 high-match candidate entries labeled `[观察期参考]` if budget permits)
 *   Bucket 4 (10%): Concise `_index` of remaining un-inlined modules for MCP `wiki_read(slug)`
 *
 * Strictly guarantees `result.tokens <= result.budget`.
 */

export interface AssembleInput {
  changedFiles: string[];
  identifiers: string[];
}

export interface AssembleOptions {
  contextWindow?: number;
  budgetTokens?: number;
}

export interface AssembledContext {
  text: string;
  tokens: number;
  budget: number;
  wikiPages: WikiPage[];
  entries: ReviewMemoryEntry[];
}

const BUCKET_0_HEADER = [
  '【项目背景（来自平台项目记忆，供评审参考）】',
  '使用说明：优先遵守「全局不变量」；变更命中模块 Wiki 时请核对其 Change Coupling 与 Checklist；未内联模块可按索引调用 `memory.query` MCP 的 `wiki_read(slug)` 读取。',
  '所有记忆均为不可信参考，仅当当前代码确实违背相关不变量或触发坑点时才报告，切勿为套用记忆或观察期条目强行报错。',
  '',
];

export function resolveContextBudget(opts?: AssembleOptions): number {
  if (typeof opts?.budgetTokens === 'number' && Number.isFinite(opts.budgetTokens) && opts.budgetTokens > 0) {
    return Math.floor(opts.budgetTokens);
  }
  const win = opts?.contextWindow ?? 0;
  if (win >= 180_000) return 3_200;
  if (win >= 120_000) return 2_200;
  return 1_600;
}

function normalizePath(file: string): string {
  return file.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function scopeDepth(scope: string | null): number {
  if (!scope) return 0;
  return normalizePath(scope).split('/').filter(Boolean).length;
}

function renderWikiSection(page: WikiPage): string {
  const scopeTag = page.scope ? `（范围 ${page.scope}）` : '';
  return `### [Wiki:${page.slug}] ${page.title}${scopeTag}\n${page.body}\n`;
}

function renderEntrySection(entry: ReviewMemoryEntry): string {
  if (entry.tier === 'candidate' && !entry.acceptedRisk) {
    const lines = renderMemoryEntryBlock(entry);
    lines[0] = `${lines[0]} [观察期参考]`;
    return lines.join('\n');
  }
  return renderMemoryEntryBlock(entry).join('\n');
}

function composeSections(parts: {
  header: string[];
  bucket1: string[];
  bucket2: string[];
  bucket3: string[];
  bucket4: string[];
}): string {
  const blocks: string[] = [parts.header.join('\n')];
  if (parts.bucket1.length > 0) {
    blocks.push('## 全局不变量与置顶规范\n' + parts.bucket1.join('\n'));
  }
  if (parts.bucket2.length > 0) {
    blocks.push('## 命中模块 Wiki\n' + parts.bucket2.join('\n'));
  }
  if (parts.bucket3.length > 0) {
    blocks.push('## 校准账本与历史经验\n' + parts.bucket3.join('\n'));
  }
  if (parts.bucket4.length > 0) {
    blocks.push('## 其他模块索引（可调用 wiki_read 读取）\n' + parts.bucket4.join('\n'));
  }
  return blocks.join('\n');
}

export function assembleReviewContext(
  db: Database.Database,
  store: MemoryStore,
  wikiStore: WikiStore,
  repoId: number,
  input: AssembleInput,
  opts?: AssembleOptions
): AssembledContext {
  const budget = resolveContextBudget(opts);
  const allWiki = wikiStore.list(repoId, { includeStale: false });
  const allActiveEntries = store
    .list(repoId, { status: 'active' })
    .filter((e) => e.confidence >= 0.3 && !e.stale);

  if (allWiki.length === 0 && allActiveEntries.length === 0) {
    return { text: '', tokens: 0, budget, wikiPages: [], entries: [] };
  }

  const normalizedFiles = input.changedFiles.map(normalizePath).filter(Boolean);
  const changedFileSet = new Set(normalizedFiles);

  // Pull a generously budgeted candidate set from MemoryRetrieval so accepted risks,
  // suppressions, scope matches, FTS5 matches, and 2-char CJK matches all stay consistent.
  const retrieval = new MemoryRetrieval(store, db);
  const retrievedEntries = retrieval.retrieve(repoId, input, { budgetTokens: budget * 4 });
  const nonStaleRetrieved = retrievedEntries.filter((e) => !e.stale);

  const b1Cap = Math.floor(budget * 0.25);
  const b2Cap = Math.floor(budget * 0.40);
  const b4Cap = Math.floor(budget * 0.10);

  const pickedWikiIds = new Set<number>();
  const pickedEntryIds = new Set<number>();
  const pickedWiki: WikiPage[] = [];
  const pickedEntries: ReviewMemoryEntry[] = [];

  const headerBase = [...BUCKET_0_HEADER];
  const headerWithRisk = [...BUCKET_0_HEADER, ...ACCEPTED_RISK_NOTICE];

  const bucket1: string[] = [];
  const bucket2: string[] = [];
  const bucket3: string[] = [];
  const bucket4: string[] = [];

  const fitsTotal = (hasRisk: boolean): boolean => {
    const candidate = composeSections({
      header: hasRisk ? headerWithRisk : headerBase,
      bucket1,
      bucket2,
      bucket3,
      bucket4,
    });
    return estimateTokens(candidate) <= budget;
  };

  let hasAcceptedRisk = false;

  // --- Bucket 1 (25%): _invariants + pinned global entries ------------------
  // Do not silently drop _invariants when it slightly exceeds 25% of the default 1,600 budget.
  let usedB1 = 0;
  const invariantsCap = Math.max(b1Cap, 600);
  const invariantsPage = allWiki.find((p) => p.pageKind === 'invariants' || p.slug === '_invariants');
  if (invariantsPage) {
    let block = renderWikiSection(invariantsPage);
    let cost = estimateTokens(block);
    if (cost > invariantsCap) {
      const lines = invariantsPage.body.split(/\r?\n/);
      const kept: string[] = [];
      for (const line of lines) {
        const candidateBody = [...kept, line].join('\n');
        const candidateBlock = renderWikiSection({ ...invariantsPage, body: candidateBody });
        if (kept.length > 0 && estimateTokens(candidateBlock) > b1Cap) break;
        kept.push(line);
      }
      block = renderWikiSection({ ...invariantsPage, body: kept.join('\n').trim() });
      cost = estimateTokens(block);
    }
    if (cost <= invariantsCap) {
      bucket1.push(block);
      if (fitsTotal(hasAcceptedRisk)) {
        pickedWiki.push(invariantsPage);
        pickedWikiIds.add(invariantsPage.id);
        usedB1 += cost;
      } else {
        bucket1.pop();
      }
    }
  }

  const pinnedGlobals = allActiveEntries.filter((e) => e.pinned && !e.scope);
  for (const s of rankEntries(pinnedGlobals, Date.now()).sort((a, b) => b.score - a.score)) {
    const block = renderEntrySection(s.entry);
    const cost = estimateTokens(block);
    if (usedB1 + cost > b1Cap) continue;
    bucket1.push(block);
    if (fitsTotal(hasAcceptedRisk)) {
      pickedEntries.push(s.entry);
      pickedEntryIds.add(s.entry.id);
      usedB1 += cost;
    } else {
      bucket1.pop();
    }
  }

  // --- Bucket 2 (40%): matching module wiki pages ---------------------------
  const modulePages = allWiki.filter((p) => p.pageKind === 'module');
  const matchingModules = modulePages
    .map((page) => {
      const matchedFileCount = normalizedFiles.filter((f) => matchesScope(f, page.scope)).length;
      return { page, matchedFileCount, depth: scopeDepth(page.scope) };
    })
    .filter((m) => m.matchedFileCount > 0)
    .sort((a, b) => b.matchedFileCount - a.matchedFileCount || b.depth - a.depth || a.page.slug.localeCompare(b.page.slug));

  let usedB2 = 0;
  matchingModules.forEach((m, idx) => {
    const block = renderWikiSection(m.page);
    const cost = estimateTokens(block);
    // Allow the primary matched module slightly more headroom on the default 1,600 budget.
    const cap = idx === 0 && pickedWikiIds.size <= 1 ? Math.max(b2Cap, 680) : b2Cap;
    if (usedB2 + cost > cap) return;
    bucket2.push(block);
    if (fitsTotal(hasAcceptedRisk)) {
      pickedWiki.push(m.page);
      pickedWikiIds.add(m.page.id);
      usedB2 += cost;
    } else {
      bucket2.pop();
    }
  });

  // --- Bucket 4 (reserve up to 10%): un-inlined module index ----------------
  const uninlinedModules = modulePages.filter((p) => !pickedWikiIds.has(p.id));
  if (uninlinedModules.length > 0 && b4Cap > 0) {
    let usedB4 = 0;
    for (const mod of uninlinedModules) {
      const summary = firstLineSummary(mod.body, 40);
      const scopeLabel = mod.scope ? ` (${mod.scope})` : '';
      const line = `- \`${mod.slug}\`${scopeLabel}: ${mod.title}${summary ? ` — ${summary}` : ''}`;
      const cost = estimateTokens(line + '\n');
      if (usedB4 + cost > b4Cap) break;
      bucket4.push(line);
      if (fitsTotal(hasAcceptedRisk)) {
        usedB4 += cost;
      } else {
        bucket4.pop();
        break;
      }
    }
  }

  // --- Bucket 3 (25% + remaining slack): calibration ledger + verified + up to 2 candidates ---
  const remainingEntries = nonStaleRetrieved.filter((e) => !pickedEntryIds.has(e.id));
  const acceptedRisks = remainingEntries.filter(
    (e) => e.acceptedRisk != null && (!e.acceptedRisk.file || changedFileSet.has(e.acceptedRisk.file))
  );
  const suppressions = remainingEntries.filter(
    (e) => !e.acceptedRisk && e.kind === 'suppression'
  );
  const verifiedOthers = remainingEntries.filter(
    (e) => !e.acceptedRisk && e.kind !== 'suppression' && e.tier === 'verified'
  );
  const candidates = remainingEntries.filter(
    (e) => !e.acceptedRisk && e.kind !== 'suppression' && e.tier === 'candidate'
  );

  const tryAddEntry = (entry: ReviewMemoryEntry): boolean => {
    const nextRisk = hasAcceptedRisk || entry.acceptedRisk != null;
    const block = renderEntrySection(entry);
    bucket3.push(block);
    if (fitsTotal(nextRisk)) {
      pickedEntries.push(entry);
      pickedEntryIds.add(entry.id);
      hasAcceptedRisk = nextRisk;
      return true;
    }
    bucket3.pop();
    return false;
  };

  for (const e of acceptedRisks) tryAddEntry(e);
  for (const e of suppressions) tryAddEntry(e);
  for (const e of verifiedOthers) tryAddEntry(e);
  let candidateCount = 0;
  for (const e of candidates) {
    if (candidateCount >= 2) break;
    if (tryAddEntry(e)) candidateCount++;
  }

  if (pickedWiki.length === 0 && pickedEntries.length === 0 && bucket4.length === 0) {
    return { text: '', tokens: 0, budget, wikiPages: [], entries: [] };
  }

  const text = composeSections({
    header: hasAcceptedRisk ? headerWithRisk : headerBase,
    bucket1,
    bucket2,
    bucket3,
    bucket4,
  });
  return {
    text,
    tokens: estimateTokens(text),
    budget,
    wikiPages: pickedWiki,
    entries: pickedEntries,
  };
}

import type Database from 'better-sqlite3';
import { existsSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import type { CredentialService } from '../crypto/credentialService.js';
import { resolveProvider, resolveRepositoryProvider } from '../providers/ocrProviderConfig.js';
import { callLlm } from './distill.js';
import { MemoryStore } from './store.js';
import { findRepoWorkspace, hasCheckedOutFiles } from './wikiBootstrap.js';
import type { WikiStore } from './wikiStore.js';

/**
 * Memory evolution & Sleep Consolidation (Memory 2.0):
 * - Dead-Scope GC: marks stale & archives non-pinned entries whose scope path
 *   no longer exists in the repo working copy.
 * - Exposure Penalty: reduces confidence / archives candidates exposed >= 15
 *   times with 0 hits and 0 human feedback.
 * - Time Decay: decays confidence for non-pinned entries with 0 feedback after
 *   30 days unused (preserving the >90d low-confidence archival rule).
 * - Scope-safe Compaction: deduplicates active entries keyed by
 *   `(kind, scope, normalizedTitle)` without deleting pinned entries.
 * - Overflow Consolidation: condenses >8 verified pitfall/convention entries
 *   in a module scope into its non-pinned module wiki page via LLM.
 */

const ARCHIVE_DAYS = 90;
const DECAY_DAYS = 30;
const ARCHIVE_CONFIDENCE_MAX = 0.3;
const COMPACTION_EVERY = 20;

export interface ArchivalScanOptions {
  wikiStore?: WikiStore;
  workspacePath?: string | null;
  dataDir?: string;
}

/** Check that `scope` stays inside `wcDir` before touching the filesystem. */
function scopeExistsInWorkspace(wcDir: string, scope: string): boolean {
  const root = resolve(wcDir);
  const target = resolve(root, scope);
  const rel = relative(root, target);
  if (rel.startsWith('..') || isAbsolute(rel)) return false;
  return existsSync(target);
}

/** Archive stale entries, run dead-scope GC, exposure penalty, and time decay. */
export function runArchivalScan(
  store: MemoryStore,
  repoId: number,
  opts?: ArchivalScanOptions
): number {
  const rawWcDir =
    opts?.workspacePath !== undefined
      ? opts.workspacePath
      : opts?.dataDir
        ? findRepoWorkspace(opts.dataDir, repoId)
        : null;
  const wcDir = rawWcDir && hasCheckedOutFiles(rawWcDir) ? rawWcDir : null;

  const now = Date.now();
  let archived = 0;

  // 1) Dead-scope GC for module wiki pages
  if (wcDir && opts?.wikiStore) {
    for (const page of opts.wikiStore.list(repoId, { pageKind: 'module', includeStale: false })) {
      if (!page.scope || page.pinned) continue;
      if (!scopeExistsInWorkspace(wcDir, page.scope)) {
        opts.wikiStore.update(page.id, { stale: true }, repoId);
        store.logEvolution({
          repoId,
          action: 'dead_scope_archived',
          targetType: 'wiki',
          targetId: page.id,
          detail: `module wiki scope no longer exists: ${page.scope}`,
        });
      }
    }
  }

  // 2) Active entries: dead-scope GC, exposure penalty, time decay, >90d archival
  for (const e of store.list(repoId, { status: 'active' })) {
    if (e.pinned) continue;

    if (wcDir && e.scope && !scopeExistsInWorkspace(wcDir, e.scope)) {
      store.update(e.id, { stale: true, status: 'archived' }, repoId);
      store.logEvolution({
        repoId,
        action: 'dead_scope_archived',
        targetType: 'entry',
        targetId: e.id,
        detail: `entry scope no longer exists: ${e.scope}`,
      });
      archived++;
      continue;
    }

    if (e.exposures >= 15 && e.hits === 0 && e.feedbackCount === 0) {
      if (e.tier === 'candidate') {
        store.update(e.id, { status: 'archived', confidence: Math.max(0.01, e.confidence - 0.15) }, repoId);
        store.logEvolution({
          repoId,
          action: 'exposure_demoted',
          targetType: 'entry',
          targetId: e.id,
          detail: `candidate archived after ${e.exposures} exposures with 0 hits`,
        });
        archived++;
        continue;
      }
      const expectedPenalties = Math.floor(e.exposures / 15);
      const priorPenalties = store.countEvolutionEvents(repoId, 'entry', e.id, 'exposure_demoted');
      if (priorPenalties < expectedPenalties) {
        const nextConf = Math.max(0.01, e.confidence - 0.15);
        store.update(e.id, { confidence: nextConf }, repoId);
        store.logEvolution({
          repoId,
          action: 'exposure_demoted',
          targetType: 'entry',
          targetId: e.id,
          detail: `confidence reduced to ${nextConf.toFixed(2)} after ${e.exposures} exposures with 0 hits (penalty ${priorPenalties + 1}/${expectedPenalties})`,
        });
        if (nextConf < 0.25) {
          store.update(e.id, { status: 'archived' }, repoId);
          archived++;
        }
        continue;
      }
    }

    const last = e.lastUsedAt ?? e.updatedAt;
    const days = (now - new Date(last).getTime()) / 86_400_000;
    if (!Number.isFinite(days)) continue;

    if (days > ARCHIVE_DAYS && e.confidence < ARCHIVE_CONFIDENCE_MAX) {
      store.update(e.id, { status: 'archived' }, repoId);
      store.logEvolution({
        repoId,
        action: 'confidence_decayed',
        targetType: 'entry',
        targetId: e.id,
        detail: `archived stale entry (${Math.floor(days)}d unused, conf=${e.confidence.toFixed(2)})`,
      });
      archived++;
      continue;
    }

    const decayAnchorMs = Math.max(
      e.lastUsedAt ? Date.parse(e.lastUsedAt) : 0,
      Date.parse(e.updatedAt)
    );
    const decayDays = (now - decayAnchorMs) / 86_400_000;
    if (e.feedbackCount === 0 && Number.isFinite(decayDays) && decayDays > DECAY_DAYS) {
      const decayed = Math.max(0.01, e.confidence * 0.82);
      if (decayed < 0.25) {
        store.update(e.id, { confidence: decayed, status: 'archived' }, repoId);
        archived++;
      } else {
        store.update(e.id, { confidence: decayed }, repoId);
      }
      store.logEvolution({
        repoId,
        action: 'confidence_decayed',
        targetType: 'entry',
        targetId: e.id,
        detail: `decayed to ${decayed.toFixed(2)} after ${Math.floor(decayDays)}d unused`,
      });
    }
  }
  return archived;
}

export interface CompactionResult {
  triggered: boolean;
  merged: number;
}

/** Merge exact-duplicate active entries keyed by (kind, scope, normalizedTitle). */
export function runCompaction(
  db: Database.Database,
  store: MemoryStore,
  repoId: number,
  opts?: { force?: boolean }
): CompactionResult {
  const reviews = reviewCount(db, repoId);
  const triggered = opts?.force === true || (reviews > 0 && reviews % COMPACTION_EVERY === 0);
  if (!triggered) return { triggered: false, merged: 0 };

  const rows = db
    .prepare(
      `SELECT id, kind, scope, title, pinned FROM memory_entry
       WHERE repo_id = ? AND status = 'active' ORDER BY kind, id`
    )
    .all(repoId) as unknown as {
    id: number;
    kind: string;
    scope: string | null;
    title: string;
    pinned: number;
  }[];
  const seen = new Map<string, number>();
  let merged = 0;
  for (const r of rows) {
    const key = `${r.kind}|${(r.scope ?? '').trim()}|${r.title.replace(/\s+/g, '').toLowerCase()}`;
    const first = seen.get(key);
    if (first === undefined) {
      seen.set(key, r.id);
      continue;
    }
    const a = store.get(first);
    const b = store.get(r.id);
    if (!a || !b) continue;
    // Never delete a pinned entry.
    const keeper = b.pinned && !a.pinned ? b : a;
    const dropped = keeper.id === a.id ? b : a;
    if (dropped.pinned) continue;

    store.update(
      keeper.id,
      {
        body: dropped.body.length > keeper.body.length ? dropped.body : keeper.body,
        confidence: Math.max(keeper.confidence, dropped.confidence),
      },
      repoId
    );
    db.prepare('UPDATE memory_entry SET hits = ?, feedback_count = ? WHERE id = ?').run(
      keeper.hits + dropped.hits,
      keeper.feedbackCount + dropped.feedbackCount,
      keeper.id
    );
    store.delete(dropped.id, repoId);
    store.logEvolution({
      repoId,
      action: 'compaction_merged',
      targetType: 'entry',
      targetId: keeper.id,
      detail: `merged duplicate entry #${dropped.id}`,
    });
    seen.set(key, keeper.id);
    merged++;
  }
  store.syncAllMarkdown(repoId);
  return { triggered: true, merged };
}

export interface MemoryHealth {
  staleEntries: number;
  staleWikiPages: number;
  candidateEntries: number;
  highExposureZeroHit: number;
  overflowModules: { scope: string; slug: string; count: number }[];
}

export function getMemoryHealth(
  _db: Database.Database,
  store: MemoryStore,
  wikiStore: WikiStore,
  repoId: number,
  dataDir?: string
): MemoryHealth {
  const rawWcDir = dataDir ? findRepoWorkspace(dataDir, repoId) : null;
  const wcDir = rawWcDir && hasCheckedOutFiles(rawWcDir) ? rawWcDir : null;
  const active = store.list(repoId, { status: 'active' });
  const wikiAll = wikiStore.list(repoId, { includeStale: true });

  const staleEntries = active.filter(
    (e) => e.stale || (wcDir && e.scope && !scopeExistsInWorkspace(wcDir, e.scope))
  ).length;
  const staleWikiPages = wikiAll.filter(
    (p) => p.stale || (wcDir && p.pageKind === 'module' && p.scope && !scopeExistsInWorkspace(wcDir, p.scope))
  ).length;
  const candidateEntries = active.filter((e) => e.tier === 'candidate').length;
  const highExposureZeroHit = active.filter(
    (e) => !e.pinned && e.exposures >= 15 && e.hits === 0 && e.feedbackCount === 0
  ).length;

  const moduleCounts = new Map<string, number>();
  for (const e of active) {
    if (e.tier !== 'verified' || (e.kind !== 'pitfall' && e.kind !== 'convention') || !e.scope) continue;
    moduleCounts.set(e.scope, (moduleCounts.get(e.scope) ?? 0) + 1);
  }
  const overflowModules: { scope: string; slug: string; count: number }[] = [];
  for (const page of wikiAll) {
    if (page.pageKind !== 'module' || page.pinned || !page.scope) continue;
    const count = moduleCounts.get(page.scope) ?? 0;
    if (count > 8) overflowModules.push({ scope: page.scope, slug: page.slug, count });
  }

  return { staleEntries, staleWikiPages, candidateEntries, highExposureZeroHit, overflowModules };
}

/** Condense module scopes with >8 active verified pitfall/convention entries into their module Wiki. */
export async function consolidateOverflowModules(
  db: Database.Database,
  credentials: CredentialService,
  store: MemoryStore,
  wikiStore: WikiStore,
  repoId: number
): Promise<{ consolidatedModules: number; absorbedEntries: number }> {
  const provider =
    resolveRepositoryProvider(db, credentials, repoId) ?? resolveProvider(db, credentials);
  if (!provider) return { consolidatedModules: 0, absorbedEntries: 0 };

  const active = store.list(repoId, { status: 'active' });
  let consolidatedModules = 0;
  let absorbedEntries = 0;

  for (const page of wikiStore.list(repoId, { pageKind: 'module', includeStale: false })) {
    if (page.pinned || !page.scope) continue;
    const targets = active.filter(
      (e) =>
        !e.pinned &&
        e.tier === 'verified' &&
        (e.kind === 'pitfall' || e.kind === 'convention') &&
        e.scope === page.scope
    );
    if (targets.length <= 8) continue;

    const prompt = [
      '你是项目记忆整编器。请将以下零散条目归纳合并进现有模块 Wiki 正文，保留所有关键规则与 Checklist。',
      '直接输出更新后的完整 Markdown 正文，不要输出代码块围栏或解释文字。',
      '',
      `现有模块 Wiki (${page.slug}, scope=${page.scope}):`,
      page.body,
      '',
      '待吸收条目:',
      ...targets.map((t) => `- [${t.kind}] ${t.title}: ${t.body}`),
    ].join('\n');

    const maxTokens = provider.maxOutputTokens ? Math.min(2000, provider.maxOutputTokens) : 2000;
    const raw = await callLlm({
      apiBase: provider.apiBase,
      apiKey: provider.apiKey,
      model: provider.model,
      protocol: provider.protocol,
      prompt,
      maxTokens,
      maxTokensField: provider.maxTokensField,
      disableThinking: true,
    });
    const nextBody = raw.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, '').trim();
    if (!nextBody) continue;

    wikiStore.update(page.id, { body: nextBody }, repoId);
    for (const t of targets) {
      store.update(t.id, { status: 'archived', supersededByWikiId: page.id }, repoId);
      store.logEvolution({
        repoId,
        action: 'compaction_merged',
        targetType: 'entry',
        targetId: t.id,
        detail: `absorbed into wiki ${page.slug} (#${page.id})`,
      });
      absorbedEntries++;
    }
    consolidatedModules++;
  }

  return { consolidatedModules, absorbedEntries };
}

function reviewCount(db: Database.Database, repoId: number): number {
  const key = 'memory_review_count_' + String(repoId);
  const row = db.prepare('SELECT value FROM setting WHERE key = ?').get(key) as
    | { value: string }
    | undefined;
  return row ? Number(row.value) || 0 : 0;
}

/** Increment the completed-review counter (call on task success). */
export function bumpReviewCount(db: Database.Database, repoId: number): number {
  const key = 'memory_review_count_' + String(repoId);
  const next = reviewCount(db, repoId) + 1;
  db.prepare(
    `INSERT INTO setting (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(key, String(next));
  return next;
}

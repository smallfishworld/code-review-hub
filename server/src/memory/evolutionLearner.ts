import type Database from 'better-sqlite3';
import type { CredentialService } from '../crypto/credentialService.js';
import { estimateTokens, matchesScope } from './retrieval.js';
import type { MemoryStore } from './store.js';
import type { WikiStore } from './wikiStore.js';

/**
 * Fast-Loop B: Implicit commit verification & bugfix commit detection (Memory 2.0).
 */

const BUGFIX_PREFIX_RE = /^(?:fix|bugfix|hotfix)(?:\([^)]+\))?:/i;
const HIGH_SEVERITIES = new Set(['critical', 'high', 'medium']);

export function isBugfixCommit(
  commitMessage?: string | null,
  changedFiles: string[] = []
): boolean {
  if (!commitMessage || changedFiles.length < 1 || changedFiles.length > 8) return false;
  const msg = commitMessage.trim();
  return BUGFIX_PREFIX_RE.test(msg) || msg.includes('修复');
}

function normPath(file: string): string {
  return file.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

/**
 * Compare up to 5 recent succeeded tasks of the same `(repo_id, source_version)`
 * before `currentTaskId`. For any un-suppressed high/critical/medium issue on a
 * file touched by `changedFiles` (and not marked false_positive/wont_fix), if
 * `currentTaskId` did not re-report the same category within ±15 lines on that
 * file, log `implicit_fix_verified` and promote matching `candidate` entries
 * injected into that prior task to `verified`.
 */
export function runImplicitFixVerification(
  db: Database.Database,
  store: MemoryStore,
  repoId: number,
  currentTaskId: number,
  changedFiles: string[]
): { verifiedIssues: number; promotedEntries: number } {
  const normChanged = new Set(changedFiles.map(normPath).filter(Boolean));
  if (normChanged.size === 0) return { verifiedIssues: 0, promotedEntries: 0 };

  const currentTask = db
    .prepare('SELECT source_version FROM task WHERE id = ? AND repo_id = ?')
    .get(currentTaskId, repoId) as { source_version: number } | undefined;
  if (!currentTask) return { verifiedIssues: 0, promotedEntries: 0 };

  const currentIssues = db
    .prepare(
      `SELECT ri.file, ri.line, ri.category
       FROM report_issue ri JOIN report r ON r.id = ri.report_id
       WHERE r.task_id = ? AND ri.suppressed = 0`
    )
    .all(currentTaskId) as { file: string | null; line: number | null; category: string | null }[];

  const stillReported = (file: string, line: number | null, category: string | null): boolean => {
    const nf = normPath(file);
    const cat = (category ?? '').trim().toLowerCase();
    return currentIssues.some((ci) => {
      if (!ci.file || normPath(ci.file) !== nf) return false;
      if ((ci.category ?? '').trim().toLowerCase() !== cat) return false;
      if (line == null || ci.line == null) return true;
      return Math.abs(ci.line - line) <= 15;
    });
  };

  const priorTasks = db
    .prepare(
      `SELECT id FROM task
       WHERE repo_id = ? AND source_version = ? AND status = 'succeeded' AND id < ?
       ORDER BY id DESC LIMIT 5`
    )
    .all(repoId, currentTask.source_version, currentTaskId) as { id: number }[];

  let verifiedIssues = 0;
  let promotedEntries = 0;
  const promotedIds = new Set<number>();

  for (const prior of priorTasks) {
    const priorIssues = db
      .prepare(
        `SELECT ri.id, ri.file, ri.line, ri.severity, ri.category
         FROM report_issue ri
         JOIN report r ON r.id = ri.report_id
         WHERE r.task_id = ? AND ri.suppressed = 0
           AND NOT EXISTS (
             SELECT 1 FROM review_feedback rf
             WHERE rf.issue_id = ri.id AND rf.verdict IN ('false_positive', 'wont_fix')
           )`
      )
      .all(prior.id) as {
      id: number;
      file: string | null;
      line: number | null;
      severity: string | null;
      category: string | null;
    }[];

    const injectedCandidates = db
      .prepare(
        `SELECT me.id, me.scope, me.confidence
         FROM memory_injection mi
         JOIN memory_entry me ON me.id = mi.memory_id
         WHERE mi.task_id = ? AND me.repo_id = ? AND me.status = 'active' AND me.tier = 'candidate'`
      )
      .all(prior.id, repoId) as { id: number; scope: string | null; confidence: number }[];

    for (const pi of priorIssues) {
      if (!pi.file) continue;
      const sev = (pi.severity ?? '').trim().toLowerCase();
      if (!HIGH_SEVERITIES.has(sev)) continue;
      const nf = normPath(pi.file);
      if (!normChanged.has(nf)) continue;
      if (stillReported(nf, pi.line, pi.category)) continue;

      verifiedIssues++;
      store.logEvolution({
        repoId,
        action: 'implicit_fix_verified',
        targetType: 'entry',
        targetId: pi.id,
        taskId: currentTaskId,
        detail: `task #${prior.id} issue #${pi.id} (${sev} ${pi.category ?? 'general'}) not re-reported on ${nf}`,
      });

      for (const cand of injectedCandidates) {
        if (promotedIds.has(cand.id)) continue;
        if (!matchesScope(nf, cand.scope)) continue;
        const nextConf = Math.max(cand.confidence, 0.65);
        store.update(cand.id, { tier: 'verified', confidence: nextConf }, repoId);
        store.logEvolution({
          repoId,
          action: 'candidate_promoted',
          targetType: 'entry',
          targetId: cand.id,
          taskId: currentTaskId,
          detail: `promoted by implicit fix verification of task #${prior.id} issue #${pi.id} on ${nf}`,
        });
        promotedIds.add(cand.id);
        promotedEntries++;
      }
    }
  }

  return { verifiedIssues, promotedEntries };
}

/**
 * Append a verified design note from a substantive false-positive feedback
 * (`note.length >= 8`) into the deepest matching non-pinned module wiki page.
 * Respects `pinned` and the 600-token cap; logs `wiki_revise`.
 */
export async function enrichModuleWikiFromFalsePositive(
  _db: Database.Database,
  _credentials: CredentialService | undefined,
  store: MemoryStore,
  wikiStore: WikiStore,
  repoId: number,
  info: { file: string | null; note: string; taskId?: number | null }
): Promise<boolean> {
  const note = info.note.replace(/\s+/g, ' ').trim();
  if (note.length < 8 || !info.file) return false;

  const modules = wikiStore
    .list(repoId, { pageKind: 'module', includeStale: false })
    .filter((p) => !p.pinned && p.scope && matchesScope(info.file!, p.scope))
    .sort((a, b) => {
      const da = normPath(a.scope!).split('/').filter(Boolean).length;
      const db = normPath(b.scope!).split('/').filter(Boolean).length;
      return db - da;
    });

  const target = modules[0];
  if (!target) return false;
  if (target.body.includes(note)) return false;

  const bullet = `- [已确认设计约定] ${note}`;
  const candidateBody = `${target.body.trim()}\n${bullet}`;
  if (estimateTokens(candidateBody) > 600) return false;

  wikiStore.update(target.id, { body: candidateBody }, repoId);
  store.logEvolution({
    repoId,
    action: 'wiki_revise',
    targetType: 'wiki',
    targetId: target.id,
    taskId: info.taskId ?? null,
    detail: `appended false-positive design note to ${target.slug}`,
  });
  return true;
}

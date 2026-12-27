import type Database from 'better-sqlite3';
import {
  extractIssueFeatures,
  findMatchingSuppression,
  issueFingerprint,
  keywordJaccard,
} from './suppressFilter.js';
import { matchesScope } from './suppressFilter.js';
import { MemoryStore, type MemoryEntry } from './store.js';

/**
 * Issue feedback loop 2.0:
 * - `false_positive`: matches existing suppression via multi-dimensional V2
 *   matcher (aggregating reworded reports) or creates a verified suppression
 *   with symbol/keywords/anchorLine. Feedback count boosts confidence every 3rd
 *   confirmation.
 * - `fixed`: no longer spams `history` rows; promotes injected `candidate`
 *   entries matching `issue.file`, and crystallizes a verified `pitfall` when
 *   `saveAsPitfall` is set or >= 2 `fixed` feedbacks accumulate for the same
 *   module scope + category.
 * - `wont_fix`: records an accepted risk as a verified `pitfall` with symbol /
 *   keywords / anchorLine.
 * - Supports `revokeFeedback` and atomic `overwrite: true` rollback.
 */

export class FeedbackError extends Error {
  constructor(
    message: string,
    public readonly statusCode = 400
  ) {
    super(message);
  }
}

export type FeedbackVerdict = 'false_positive' | 'fixed' | 'valid' | 'wont_fix';

export interface FeedbackOperator {
  userId?: number | null;
  operatorName?: string | null;
  clientIp?: string | null;
  clientInfo?: string | null;
}

export interface FeedbackInput {
  issueId: number;
  verdict: FeedbackVerdict;
  note?: string;
  overwrite?: boolean;
  saveAsPitfall?: boolean;
  operator?: FeedbackOperator;
}

export interface FeedbackOutcome {
  feedbackId: number;
  memoryId: number | null;
  /** What happened to the memory entry: created | reinforced | none. */
  memoryAction: 'created' | 'reinforced' | 'none';
  memory: MemoryEntry | null;
}

export interface RevokeFeedbackOutcome {
  revoked: boolean;
  rolledBackMemoryId: number | null;
}

const CONFIRM_STEP = 3; // 每 3 次人工确认提升一次置信度
const CONFIDENCE_STEP = 0.1;
const CONFIDENCE_MAX = 0.95;

export function processFeedback(
  db: Database.Database,
  store: MemoryStore,
  taskId: number,
  input: FeedbackInput
): FeedbackOutcome {
  if (input.note != null && typeof input.note !== 'string') {
    throw new FeedbackError('原因必须为文本');
  }
  const note = input.note?.trim();
  if (input.verdict === 'wont_fix' && (!note || note.length > 500)) {
    throw new FeedbackError('请填写不修复原因（1–500 字符）');
  }
  return db.transaction(writeFeedback).immediate(db, store, taskId, { ...input, note });
}

/** Revoke a non-'valid' feedback verdict and roll back its linked memory entry. */
export function revokeFeedback(
  db: Database.Database,
  store: MemoryStore,
  taskId: number,
  issueId: number
): RevokeFeedbackOutcome {
  return db.transaction(doRevokeFeedback).immediate(db, store, taskId, issueId);
}

function doRevokeFeedback(
  db: Database.Database,
  store: MemoryStore,
  taskId: number,
  issueId: number
): RevokeFeedbackOutcome {
  const existing = db
    .prepare(
      `SELECT id, verdict, memory_id FROM review_feedback
       WHERE task_id = ? AND issue_id = ? AND verdict != 'valid'
       ORDER BY id DESC LIMIT 1`
    )
    .get(taskId, issueId) as
    | { id: number; verdict: FeedbackVerdict; memory_id: number | null }
    | undefined;
  if (!existing) return { revoked: false, rolledBackMemoryId: null };

  rollbackFeedbackRow(db, store, existing);
  return { revoked: true, rolledBackMemoryId: existing.memory_id };
}

function rollbackFeedbackRow(
  db: Database.Database,
  store: MemoryStore,
  row: { id: number; verdict: FeedbackVerdict; memory_id: number | null }
): void {
  db.prepare('DELETE FROM review_feedback WHERE id = ?').run(row.id);
  if (!row.memory_id) return;
  const entry = store.get(row.memory_id);
  if (!entry) return;
  const refs = (
    db.prepare('SELECT COUNT(*) AS n FROM review_feedback WHERE memory_id = ?').get(row.memory_id) as {
      n: number;
    }
  ).n;

  if (row.verdict === 'false_positive') {
    const nextCount = Math.max(0, entry.feedbackCount - 1);
    bumpFeedbackCount(db, row.memory_id, nextCount);
    if (nextCount === 0 && refs === 0) {
      store.update(row.memory_id, { status: 'archived' });
    }
  } else if ((row.verdict === 'wont_fix' || row.verdict === 'fixed') && refs === 0) {
    store.update(row.memory_id, { status: 'archived' });
  }
}

function modulePrefix(file: string | null): string | null {
  if (!file) return null;
  const parts = file.trim().replace(/\\/g, '/').replace(/^\.\//, '').split('/').filter(Boolean);
  if (parts.length === 0) return null;
  return parts.slice(0, 2).join('/');
}

function serializeKeywords(keywords: string[], category: string | null): string | null {
  const tokens: string[] = [];
  if (category && category.trim()) tokens.push(`cat:${category.trim().toLowerCase()}`);
  for (const kw of keywords) {
    const low = kw.trim().toLowerCase();
    if (low && !tokens.includes(low)) tokens.push(low);
  }
  return tokens.length > 0 ? tokens.join(',') : null;
}

function writeFeedback(
  db: Database.Database,
  store: MemoryStore,
  taskId: number,
  input: FeedbackInput
): FeedbackOutcome {
  const task = db.prepare('SELECT repo_id FROM task WHERE id = ?').get(taskId) as
    | { repo_id: number }
    | undefined;
  if (!task) throw new FeedbackError('任务不存在', 404);
  const issue = db
    .prepare(
      `SELECT ri.id, ri.file, ri.line, ri.category, ri.description
       FROM report_issue ri JOIN report r ON r.id = ri.report_id
       WHERE ri.id = ? AND r.task_id = ?`
    )
    .get(input.issueId, taskId) as
    | { id: number; file: string | null; line: number | null; category: string | null; description: string }
    | undefined;
  if (!issue) throw new FeedbackError('该任务下不存在此 issue', 404);

  const existing = db
    .prepare(
      `SELECT id, memory_id, verdict FROM review_feedback
       WHERE issue_id = ? AND (verdict = ? OR (verdict != 'valid' AND ? != 'valid'))
       ORDER BY (verdict = ?) DESC, id DESC LIMIT 1`
    )
    .get(input.issueId, input.verdict, input.verdict, input.verdict) as
    | { id: number; memory_id: number | null; verdict: FeedbackVerdict }
    | undefined;
  if (existing) {
    if (existing.verdict !== input.verdict) {
      if (!input.overwrite) {
        throw new FeedbackError('此问题已记录其他处理结果', 409);
      }
      rollbackFeedbackRow(db, store, existing);
    } else {
      const memory = existing.memory_id ? store.get(existing.memory_id) : null;
      return {
        feedbackId: existing.id,
        memoryId: existing.memory_id,
        memoryAction: 'none',
        memory,
      };
    }
  }

  let memoryId: number | null = null;
  let action: FeedbackOutcome['memoryAction'] = 'none';
  const description = issue.description.replace(/\s+/g, ' ').trim();
  const noteTitle = input.note?.replace(/\s+/g, ' ');
  const feat = extractIssueFeatures({
    file: issue.file,
    line: issue.line,
    category: issue.category,
    description: issue.description,
  });
  const serializedKeywords = serializeKeywords(feat.keywords, issue.category);

  if (input.verdict === 'false_positive') {
    const fp = issueFingerprint({
      file: issue.file,
      category: issue.category,
      description: issue.description,
    });
    if (fp) {
      const matchedId = findMatchingSuppression(db, task.repo_id, {
        file: issue.file,
        line: issue.line,
        category: issue.category,
        description: issue.description,
      });
      const fallbackRow =
        matchedId === null
          ? (db
              .prepare(
                `SELECT id FROM memory_entry
                 WHERE repo_id = ? AND kind = 'suppression' AND fingerprint = ? AND status IN ('active','archived')
                 ORDER BY id LIMIT 1`
              )
              .get(task.repo_id, fp) as { id: number } | undefined)
          : undefined;
      const targetId = matchedId ?? fallbackRow?.id ?? null;

      if (targetId !== null) {
        const entry = store.get(targetId)!;
        const count = entry.feedbackCount + 1;
        const confidence =
          count % CONFIRM_STEP === 0
            ? Math.min(CONFIDENCE_MAX, entry.confidence + CONFIDENCE_STEP)
            : entry.confidence;
        store.update(targetId, {
          status: entry.status === 'archived' ? 'active' : entry.status,
          tier: 'verified',
          confidence,
          symbol: entry.symbol ?? feat.symbol,
          keywords: entry.keywords ?? serializedKeywords,
          anchorLine: entry.anchorLine ?? issue.line,
        });
        bumpFeedbackCount(db, targetId, count);
        memoryId = targetId;
        action = 'reinforced';
      } else {
        const entry = store.create({
          repoId: task.repo_id,
          kind: 'suppression',
          scope: modulePrefix(issue.file),
          title: noteTitle || description.slice(0, 60) || '误报模式',
          body: issue.description,
          fingerprint: fp,
          confidence: 0.7,
          tier: 'verified',
          symbol: feat.symbol,
          keywords: serializedKeywords,
          anchorLine: issue.line,
          sourceTaskId: taskId,
        });
        bumpFeedbackCount(db, entry.id, 1);
        memoryId = entry.id;
        action = 'created';
      }
    }
  } else if (input.verdict === 'fixed') {
    // Promote any candidate entries injected into this task matching issue.file
    if (issue.file) {
      const injectedCandidates = db
        .prepare(
          `SELECT me.id, me.scope, me.confidence
           FROM memory_injection mi
           JOIN memory_entry me ON me.id = mi.memory_id
           WHERE mi.task_id = ? AND me.repo_id = ? AND me.status = 'active' AND me.tier = 'candidate'`
        )
        .all(taskId, task.repo_id) as { id: number; scope: string | null; confidence: number }[];
      for (const cand of injectedCandidates) {
        if (!matchesScope(issue.file, cand.scope)) continue;
        store.update(
          cand.id,
          { tier: 'verified', confidence: Math.max(cand.confidence, 0.65) },
          task.repo_id
        );
        store.logEvolution({
          repoId: task.repo_id,
          action: 'candidate_promoted',
          targetType: 'entry',
          targetId: cand.id,
          taskId,
          detail: `promoted by fixed feedback on issue #${issue.id}`,
        });
      }
    }

    const scopePrefix = modulePrefix(issue.file);
    let shouldCrystallize = input.saveAsPitfall === true;
    if (!shouldCrystallize && scopePrefix) {
      const priorFixed = db
        .prepare(
          `SELECT ri.file, ri.category
           FROM review_feedback rf
           JOIN report_issue ri ON ri.id = rf.issue_id
           JOIN task t ON t.id = rf.task_id
           WHERE t.repo_id = ? AND rf.verdict = 'fixed'`
        )
        .all(task.repo_id) as { file: string | null; category: string | null }[];
      const sameModuleCat = priorFixed.filter(
        (r) =>
          modulePrefix(r.file) === scopePrefix &&
          (r.category ?? '').trim().toLowerCase() === (issue.category ?? '').trim().toLowerCase()
      ).length;
      // Including the current click -> >= 2 total
      if (sameModuleCat + 1 >= 2) {
        const existingPitfalls = store
          .list(task.repo_id, { kind: 'pitfall', status: 'active' })
          .filter((p) => !scopePrefix || matchesScope(issue.file ?? scopePrefix, p.scope));
        const dup = existingPitfalls.some((p) => {
          const pKws = p.keywords
            ? p.keywords.split(',').filter((k) => !k.startsWith('cat:'))
            : extractIssueFeatures({ description: `${p.title} ${p.body}` }).keywords;
          return keywordJaccard(feat.keywords, pKws) >= 0.5;
        });
        if (!dup) shouldCrystallize = true;
      }
    }

    if (shouldCrystallize) {
      const entry = store.create({
        repoId: task.repo_id,
        kind: 'pitfall',
        scope: scopePrefix ?? issue.file ?? null,
        title: noteTitle || description.slice(0, 60) || '高频修复坑点',
        body: issue.description,
        confidence: 0.65,
        tier: 'verified',
        symbol: feat.symbol,
        keywords: serializedKeywords,
        anchorLine: issue.line,
        sourceTaskId: taskId,
      });
      memoryId = entry.id;
      action = 'created';
    }
  } else if (input.verdict === 'wont_fix') {
    const reason = (input.note ?? '').split(/\r?\n/).map((line) => `> ${line}`).join('\n');
    const entry = store.create({
      repoId: task.repo_id,
      kind: 'pitfall',
      scope: issue.file?.replace(/\\/g, '/') ?? null,
      title: `不修复 #${issue.id} · ${description.slice(0, 60)}`,
      body: `已确认的问题：${description.slice(0, 300)}\n\n不修复原因：\n${reason}`,
      confidence: 0.7,
      tier: 'verified',
      symbol: feat.symbol,
      keywords: serializedKeywords,
      anchorLine: issue.line,
      sourceTaskId: taskId,
    });
    memoryId = entry.id;
    action = 'created';
  }

  const op = input.operator;
  const info = db
    .prepare(
      `INSERT INTO review_feedback
         (task_id, issue_id, verdict, memory_id, note, user_id, operator_name, client_ip, client_info)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      taskId,
      input.issueId,
      input.verdict,
      memoryId,
      input.note ?? null,
      op?.userId && op.userId > 0 ? op.userId : null,
      op?.operatorName?.trim().slice(0, 120) || null,
      op?.clientIp?.trim().slice(0, 80) || null,
      op?.clientInfo?.trim().slice(0, 300) || null
    );
  return {
    feedbackId: Number(info.lastInsertRowid),
    memoryId,
    memoryAction: action,
    memory: memoryId ? store.get(memoryId) : null,
  };
}

function bumpFeedbackCount(db: Database.Database, memoryId: number, count: number): void {
  db.prepare('UPDATE memory_entry SET feedback_count = ? WHERE id = ?').run(count, memoryId);
}

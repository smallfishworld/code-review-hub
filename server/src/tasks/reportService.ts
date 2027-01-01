import type Database from 'better-sqlite3';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { matchSuppressions, issueFingerprint } from '../memory/suppressFilter.js';
import type { FeedbackVerdict } from '../memory/feedback.js';
import type { PiStats } from '../engines/pi/contracts.js';
import { validatePiReport } from '../engines/pi/piTools.js';
import type { NormalizedReport, VerifyStats, VerifyStatus } from '../engines/types.js';
import { formatDefectId } from './defectId.js';

/**
 * Persists normalized reports and can rebuild indexes from historical ocr JSON.
 *
 * ocr (open-code-review-svn) writes a `jsonOutput` object:
 *   { status, message?, summary?: {files_reviewed, comments, total_tokens,
 *     input_tokens, output_tokens, elapsed, ...}, comments: [{
 *       path, content, suggestion_code?, existing_code?, start_line,
 *       end_line, category?, severity? }], ... }
 *
 * The raw JSON is already stored at `data/reports/<task-id>.json` by the
 * runner (ocr's --output flag). For historical reports, parse failures
 * keep the raw file and mark parsed_ok = 0.
 */

export interface ReportComment {
  path?: string;
  content?: string;
  suggestion?: string;
  startLine?: number;
  endLine?: number;
  severity?: string;
  category?: string;
  verifyStatus?: VerifyStatus;
  verifyReason?: string;
  verifyConfidence?: number;
  originalSeverity?: string;
}

export interface ParsedReport {
  status?: string;
  message?: string;
  /** Human-readable one-line summary derived from ocr output. */
  summary: string;
  issueCount: number;
  comments: ReportComment[];
}

const SEVERITY_LABELS: [string, string][] = [
  ['critical', '严重'],
  ['high', '高危'],
  ['medium', '中危'],
  ['low', '低危'],
];

export function formatSeverityBreakdown(items: readonly { severity?: string | null }[]): string {
  const counts = new Map<string, number>();
  for (const item of items) {
    const key = (item.severity ?? '').trim().toLowerCase();
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const parts: string[] = [];
  for (const [key, label] of SEVERITY_LABELS) {
    const count = counts.get(key);
    if (count) parts.push(`${label} ${count}`);
  }
  return parts.join('、');
}

/** Tolerant per-issue parsing, with optional validation for new engine output. */
export function parseOcrReport(rawJson: string, requireReview = false): ParsedReport {
  const data = JSON.parse(rawJson) as Record<string, unknown>;
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('报告根节点不是 JSON 对象');
  }

  const rawComments = Array.isArray(data.comments) ? data.comments : [];
  const comments: ReportComment[] = rawComments
    .filter((c): c is Record<string, unknown> => c !== null && typeof c === 'object')
    .map((c) => ({
      path: typeof c.path === 'string' ? c.path : undefined,
      content: typeof c.content === 'string' ? c.content : undefined,
      suggestion: typeof c.suggestion_code === 'string' ? c.suggestion_code : undefined,
      startLine: typeof c.start_line === 'number' ? c.start_line : undefined,
      endLine: typeof c.end_line === 'number' ? c.end_line : undefined,
      severity: typeof c.severity === 'string' ? c.severity : undefined,
      category: typeof c.category === 'string' ? c.category : undefined,
    }));

  const summaryObj =
    data.summary !== null && typeof data.summary === 'object' && !Array.isArray(data.summary)
      ? (data.summary as Record<string, unknown>)
      : undefined;
  if (requireReview && !Array.isArray(data.comments) && !summaryObj) {
    throw new Error('ocr 报告缺少评审摘要或意见列表');
  }
  const filesReviewed = typeof summaryObj?.files_reviewed === 'number' ? summaryObj.files_reviewed : undefined;

  const message = typeof data.message === 'string' ? data.message : undefined;
  const status = typeof data.status === 'string' ? data.status : undefined;
  const breakdown = formatSeverityBreakdown(comments);
  let summary = comments.length === 0
    ? '未发现缺陷'
    : `发现 ${comments.length} 个缺陷${breakdown ? `（${breakdown}）` : ''}`;
  if (filesReviewed !== undefined) {
    summary = `评审 ${filesReviewed} 个文件，${summary}`;
  }

  return { status, message, summary, issueCount: comments.length, comments };
}

export interface StoredReport {
  taskId: number;
  summary: string | null;
  issueCount: number;
  rawPath: string;
  parsedOk: boolean;
  /** Engine that produced the report (null = historical task). */
  engine: string | null;
  verifyStats: VerifyStats | null;
  createdAt: string;
}

export interface CompletedReviewReport extends NormalizedReport {
  piStats?: PiStats;
  verifyStats?: VerifyStats;
  rawPath: string;
  engineName: string;
}

interface IssueFeedback {
  verdict: Exclude<FeedbackVerdict, 'valid'>;
  note: string | null;
  operatorName?: string | null;
  clientIp?: string | null;
  clientInfo?: string | null;
}

export interface StoredIssue {
  id: number;
  defectId: string;
  fingerprint: string | null;
  file: string | null;
  line: number | null;
  /** Optional end line (engines that report a range). */
  endLine: number | null;
  severity: string | null;
  /** ocr issue category (bug/security/performance/maintainability/…). */
  category: string | null;
  description: string;
  /** ocr's suggested replacement code, when provided. */
  suggestion: string | null;
  /** Deterministic suppression marker + the memory entry that matched. */
  suppressed: boolean;
  suppressedBy: number | null;
  verifyStatus: VerifyStatus | null;
  verifyReason: string | null;
  verifyConfidence: number | null;
  originalSeverity: string | null;
}

function parseVerifyStatsJson(raw: unknown): VerifyStats | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    return JSON.parse(raw) as VerifyStats;
  } catch {
    return null;
  }
}

function rowToReport(row: Record<string, unknown>): StoredReport {
  return {
    taskId: row.task_id as number,
    summary: (row.summary as string | null) ?? null,
    issueCount: row.issue_count as number,
    rawPath: row.raw_path as string,
    parsedOk: row.parsed_ok === 1,
    engine: (row.engine as string | null) ?? null,
    verifyStats: parseVerifyStatsJson(row.verify_stats),
    createdAt: row.created_at as string,
  };
}

export class ReportService {
  constructor(private readonly db: Database.Database) {}

  /** Persist the adapter's normalized result as part of the task's terminal transaction. */
  indexNormalizedReport(taskId: number, report: CompletedReviewReport): StoredReport {
    if (!statSync(report.rawPath, { throwIfNoEntry: false })?.isFile()) throw new Error('报告文件不存在');
    const comments = report.issues.map((issue): ReportComment => ({
      path: issue.file,
      content: issue.description,
      suggestion: issue.suggestion,
      startLine: issue.startLine,
      endLine: issue.endLine,
      severity: issue.severity,
      category: issue.category,
      verifyStatus: issue.verifyStatus,
      verifyReason: issue.verifyReason,
      verifyConfidence: issue.verifyConfidence,
      originalSeverity: issue.originalSeverity,
    }));
    this.upsert(
      taskId,
      report.rawPath,
      report.summary,
      comments.length,
      true,
      comments,
      report.engineName,
      report.verifyStats ?? null
    );
    this.updateSuppressedCount(taskId);
    this.recomputeActiveIssueCount(taskId);
    return this.get(taskId)!;
  }

  /** Reconcile tasks completed by earlier versions before report indexing was atomic. */
  recoverLegacyIndexes(dataDir: string): void {
    const tasks = this.db.prepare(
      `SELECT task.id FROM task LEFT JOIN report ON report.task_id = task.id
       WHERE task.status = 'succeeded' AND report.id IS NULL`
    ).all() as { id: number }[];
    for (const { id } of tasks) {
      if (this.indexTaskReport(id, join(dataDir, 'reports', `${id}.json`))) continue;
      this.db.prepare("UPDATE task SET status = 'failed', error = '历史评审报告缺失' WHERE id = ?").run(id);
    }
  }

  /**
   * Parse the raw report file of a finished task and index it, then apply
   * deterministic suppression (project-memory spec): issues matching an
   * active suppression fingerprint are flagged (suppressed=1 + suppressed_by)
   * and excluded from issue_count. Safe to call for failed tasks (no report
   * file → no-op).
   */
  indexTaskReport(taskId: number, rawPath: string): StoredReport | null {
    if (!existsSync(rawPath)) return null;
    let raw: string;
    try {
      raw = readFileSync(rawPath, 'utf8');
    } catch {
      // unreadable file: record as unparsed so the UI can flag it
      return this.upsert(taskId, rawPath, null, 0, false, undefined, this.engineNameOf(taskId));
    }

    try {
      const engine = this.db.prepare(
        'SELECT e.name, e.kind FROM task t JOIN engine e ON e.id = t.engine_id WHERE t.id = ?'
      ).get(taskId) as { name: string; kind: string } | undefined;
      if (engine?.kind === 'pi' || engine?.kind === 'pi-cli') {
        return this.indexNormalizedReport(taskId, {
          ...validatePiReport(JSON.parse(raw)), rawPath, engineName: engine.name,
        });
      }
      const parsed = parseOcrReport(raw);
      const engineName = engine?.name ?? null;
      this.upsert(taskId, rawPath, parsed.summary, parsed.comments.length, true, parsed.comments, engineName);
      this.updateSuppressedCount(taskId);
      return this.get(taskId);
    } catch {
      // succeeded-but-raw: keep the file, index as unparsed
      return this.upsert(
        taskId,
        rawPath,
        `报告解析失败（原文已保留）: ${raw.slice(0, 200)}`,
        0,
        false,
        undefined,
        this.engineNameOf(taskId)
      );
    }
  }

  private updateSuppressedCount(taskId: number): void {
    this.applySuppression(taskId);
    this.recomputeActiveIssueCount(taskId);
  }

  /** Recompute active issue_count (excludes suppressed and rejected-by-verifier rows). */
  recomputeActiveIssueCount(taskId: number): number {
    const report = this.db.prepare('SELECT id FROM report WHERE task_id = ?').get(taskId) as
      | { id: number }
      | undefined;
    if (!report) return 0;
    const count = (
      this.db
        .prepare(
          `SELECT COUNT(*) FROM report_issue
           WHERE report_id = ? AND suppressed = 0 AND COALESCE(verify_status, '') != 'rejected'`
        )
        .pluck()
        .get(report.id) as number
    ) ?? 0;
    this.db.prepare('UPDATE report SET issue_count = ? WHERE id = ?').run(count, report.id);
    return count;
  }

  /** Restore an issue previously rejected by the secondary LLM verifier. */
  restoreRejectedIssue(taskId: number, issueId: number): { issueCount: number; summary: string } | null {
    const report = this.db.prepare('SELECT id, verify_stats FROM report WHERE task_id = ?').get(taskId) as
      | { id: number; verify_stats: string | null }
      | undefined;
    if (!report) return null;
    const info = this.db
      .prepare(
        `UPDATE report_issue
         SET verify_status = 'restored'
         WHERE id = ? AND report_id = ? AND verify_status = 'rejected'`
      )
      .run(issueId, report.id);
    if (info.changes === 0) return null;

    const active = this.issues(taskId, { sortBySeverity: true });
    const breakdown = formatSeverityBreakdown(active);
    const summary = active.length === 0
      ? '未发现缺陷'
      : `发现 ${active.length} 个缺陷${breakdown ? `（${breakdown}）` : ''}`;
    const stats = parseVerifyStatsJson(report.verify_stats);
    if (stats) {
      stats.rejectedCount = Math.max(0, stats.rejectedCount - 1);
      stats.keptCount += 1;
      this.db
        .prepare('UPDATE report SET issue_count = ?, summary = ?, verify_stats = ? WHERE id = ?')
        .run(active.length, summary, JSON.stringify(stats), report.id);
    } else {
      this.db
        .prepare('UPDATE report SET issue_count = ?, summary = ? WHERE id = ?')
        .run(active.length, summary, report.id);
    }
    return { issueCount: active.length, summary };
  }

  /** Persist manual re-verification results back onto existing report_issue rows. */
  applyVerificationUpdate(
    taskId: number,
    updates: {
      id: number;
      severity?: string;
      description: string;
      verifyStatus?: VerifyStatus;
      verifyReason?: string;
      verifyConfidence?: number;
      originalSeverity?: string;
    }[],
    verifyStats: VerifyStats
  ): StoredReport | null {
    const report = this.db.prepare('SELECT id FROM report WHERE task_id = ?').get(taskId) as
      | { id: number }
      | undefined;
    if (!report) return null;
    const updateStmt = this.db.prepare(
      `UPDATE report_issue
       SET severity = ?, description = ?, verify_status = ?, verify_reason = ?,
           verify_confidence = ?, original_severity = ?
       WHERE id = ? AND report_id = ?`
    );
    this.db.transaction(() => {
      for (const u of updates) {
        updateStmt.run(
          u.severity ?? null,
          u.description,
          u.verifyStatus ?? null,
          u.verifyReason ?? null,
          u.verifyConfidence ?? null,
          u.originalSeverity ?? null,
          u.id,
          report.id
        );
      }
      const active = this.issues(taskId, { sortBySeverity: true });
      const breakdown = formatSeverityBreakdown(active);
      const summary = active.length === 0
        ? '未发现缺陷'
        : `发现 ${active.length} 个缺陷${breakdown ? `（${breakdown}）` : ''}`;
      this.db
        .prepare('UPDATE report SET issue_count = ?, summary = ?, verify_stats = ? WHERE id = ?')
        .run(active.length, summary, JSON.stringify(verifyStats), report.id);
    })();
    return this.get(taskId);
  }

  /** Engine display name for a task (null → 历史任务，报告页显示 ocr（历史）). */
  private engineNameOf(taskId: number): string | null {
    const row = this.db
      .prepare(
        `SELECT e.name FROM task t JOIN engine e ON e.id = t.engine_id WHERE t.id = ?`
      )
      .get(taskId) as { name: string } | undefined;
    return row?.name ?? null;
  }

  /**
   * Deterministic suppression pass over a freshly indexed report: mark issues
   * whose (file + category + description) fingerprint matches an active
   * suppression memory. Returns the number of suppressed issues.
   */
  private applySuppression(taskId: number): number {
    const report = this.get(taskId);
    if (!report) return 0;
    const issues = this.issues(taskId, { includeSuppressed: true });
    if (issues.length === 0) return 0;
    const task = this.db.prepare('SELECT repo_id FROM task WHERE id = ?').get(taskId) as
      | { repo_id: number }
      | undefined;
    if (!task) return 0;
    const matches = matchSuppressions(
      this.db,
      task.repo_id,
      issues.map((i) => ({ file: i.file, line: i.line, category: i.category, description: i.description }))
    );
    const mark = this.db.prepare(
      'UPDATE report_issue SET suppressed = 1, suppressed_by = ? WHERE id = ? AND suppressed = 0'
    );
    const hitMemory = this.db.prepare(
      `UPDATE memory_entry
       SET hits = hits + 1, last_used_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
       WHERE id = ?`
    );
    let count = 0;
    const hitIds = new Set<number>();
    const tx = this.db.transaction(() => {
      issues.forEach((issue, idx) => {
        const memoryId = matches[idx];
        if (memoryId !== null && memoryId !== undefined) {
          const info = mark.run(memoryId, issue.id);
          if (info.changes > 0) {
            count++;
            hitIds.add(memoryId);
          }
        }
      });
      for (const id of hitIds) hitMemory.run(id);
    });
    tx();
    return count;
  }

  /** Insert or replace the report row + issue rows in one transaction. */
  private upsert(
    taskId: number,
    rawPath: string,
    summary: string | null,
    issueCount: number,
    parsedOk: boolean,
    comments?: ReportComment[],
    engineName: string | null = null,
    verifyStats: VerifyStats | null = null
  ): StoredReport {
    const tx = this.db.transaction(() => {
      const existing = this.db.prepare('SELECT id FROM report WHERE task_id = ?').get(taskId) as
        | { id: number }
        | undefined;
      if (existing) {
        this.db.prepare('DELETE FROM report WHERE id = ?').run(existing.id); // cascades issues
      }
      const info = this.db
        .prepare(
          `INSERT INTO report (task_id, summary, issue_count, raw_path, parsed_ok, engine, verify_stats)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(taskId, summary, issueCount, rawPath, parsedOk ? 1 : 0, engineName, verifyStats ? JSON.stringify(verifyStats) : null);
      const reportId = Number(info.lastInsertRowid);
      if (comments) {
        const insertIssue = this.db
          .prepare(
            `INSERT INTO report_issue (
               report_id, file, line, end_line, severity, category, description, suggestion, fingerprint,
               verify_status, verify_reason, verify_confidence, original_severity
             )
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          );
        // Engines occasionally emit the same finding twice (observed: ocr's
        // double agent pass records one code_comment per pass). Report views
        // must not show duplicates: identical (file, line, category,
        // normalized description) is collapsed to the first occurrence.
        const seen = new Set<string>();
        let inserted = 0;
        for (const c of comments) {
          const key = [
            (c.path ?? '').replace(/\\/g, '/').trim().toLowerCase(),
            c.startLine ?? c.endLine ?? null,
            (c.category ?? '').trim().toLowerCase(),
            (c.content ?? '').replace(/\s+/g, ' ').trim().toLowerCase(),
          ].join('|');
          if (seen.has(key)) continue;
          seen.add(key);
          const line = c.startLine ?? c.endLine ?? null;
          const fingerprint = issueFingerprint({
            file: c.path ?? null,
            line,
            category: c.category ?? null,
            description: c.content ?? '',
          });
          insertIssue.run(
            reportId,
            c.path ?? null,
            line,
            c.endLine ?? null,
            c.severity ?? null,
            c.category ?? null,
            c.content ?? '',
            c.suggestion ?? null,
            fingerprint,
            c.verifyStatus ?? null,
            c.verifyReason ?? null,
            c.verifyConfidence ?? null,
            c.originalSeverity ?? null
          );
          inserted++;
        }
        if (inserted !== comments.length) {
          this.db
            .prepare('UPDATE report SET issue_count = ? WHERE id = ?')
            .run(inserted, reportId);
        }
      }
    });
    tx();
    return this.get(taskId)!;
  }

  /** Report index row for a task (null if none). */
  get(taskId: number): StoredReport | null {
    const row = this.db.prepare('SELECT * FROM report WHERE task_id = ?').get(taskId) as Record<
      string,
      unknown
    > | undefined;
    return row ? rowToReport(row) : null;
  }

  /**
   * Issue list for a task's report. Suppressed issues are hidden by default
   * (报告视图与通知不含被抑制条目); report detail passes includeSuppressed.
   * Report views sort by severity; other callers keep the original issue order.
   */
  issues(
    taskId: number,
    opts: { includeSuppressed?: boolean; sortBySeverity?: boolean } = {}
  ): StoredIssue[] {
    const row = this.db.prepare('SELECT id FROM report WHERE task_id = ?').get(taskId) as
      | { id: number }
      | undefined;
    if (!row) return [];
    const visibleOnly = opts.includeSuppressed
      ? ''
      : " AND suppressed = 0 AND COALESCE(verify_status, '') != 'rejected'";
    const severityOrder = opts.sortBySeverity
      ? `CASE lower(trim(severity))
          WHEN 'critical' THEN 0
          WHEN 'high' THEN 1
          WHEN 'medium' THEN 2
          WHEN 'low' THEN 3
          ELSE 4
        END, `
      : '';
    const rows = this.db
      .prepare(`SELECT * FROM report_issue WHERE report_id = ?${visibleOnly} ORDER BY ${severityOrder}id`)
      .all(row.id) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: r.id as number,
      defectId: formatDefectId(r.id as number),
      fingerprint: (r.fingerprint as string | null) ?? null,
      file: (r.file as string | null) ?? null,
      line: (r.line as number | null) ?? null,
      endLine: (r.end_line as number | null) ?? null,
      severity: (r.severity as string | null) ?? null,
      category: (r.category as string | null) ?? null,
      description: r.description as string,
      suggestion: (r.suggestion as string | null) ?? null,
      suppressed: r.suppressed === 1,
      suppressedBy: (r.suppressed_by as number | null) ?? null,
      verifyStatus: (r.verify_status as VerifyStatus | null) ?? null,
      verifyReason: (r.verify_reason as string | null) ?? null,
      verifyConfidence: typeof r.verify_confidence === 'number' ? r.verify_confidence : null,
      originalSeverity: (r.original_severity as string | null) ?? null,
    }));
  }

  /** Full detail: index row + parsed issues + suppressed/rejected audit lists + raw JSON text. */
  detail(taskId: number): {
    report: StoredReport;
    issues: (StoredIssue & { feedback?: IssueFeedback })[];
    suppressedIssues: (StoredIssue & { feedback?: IssueFeedback })[];
    rejectedIssues: (StoredIssue & { feedback?: IssueFeedback })[];
    raw: string | null;
  } | null {
    const report = this.get(taskId);
    if (!report) return null;
    let raw: string | null;
    try {
      raw = readFileSync(report.rawPath, 'utf8');
    } catch {
      raw = null;
    }
    const feedbackRows = this.db.prepare(
      `SELECT issue_id, verdict, note, operator_name, client_ip, client_info
       FROM review_feedback WHERE task_id = ? AND verdict != 'valid' ORDER BY id`
    ).all(taskId) as {
      issue_id: number;
      verdict: Exclude<FeedbackVerdict, 'valid'>;
      note: string | null;
      operator_name: string | null;
      client_ip: string | null;
      client_info: string | null;
    }[];
    const feedbackByIssue = new Map(
      feedbackRows.map((f) => [
        f.issue_id,
        {
          verdict: f.verdict,
          note: f.note,
          ...(f.operator_name ? { operatorName: f.operator_name } : {}),
          ...(f.client_ip ? { clientIp: f.client_ip } : {}),
          ...(f.client_info ? { clientInfo: f.client_info } : {}),
        },
      ])
    );
    const all = this.issues(taskId, { includeSuppressed: true, sortBySeverity: true }).map((issue) => {
      const feedback = feedbackByIssue.get(issue.id);
      return feedback ? { ...issue, feedback } : issue;
    });
    return {
      report,
      issues: all.filter((i) => !i.suppressed && i.verifyStatus !== 'rejected'),
      suppressedIssues: all.filter((i) => i.suppressed),
      rejectedIssues: all.filter((i) => !i.suppressed && i.verifyStatus === 'rejected'),
      raw,
    };
  }
}

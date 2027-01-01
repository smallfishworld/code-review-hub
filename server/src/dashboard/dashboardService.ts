import type Database from 'better-sqlite3';
import type { AuthUser } from '../auth/authenticator.js';
import { formatDefectId, parseDefectIdQuery } from '../tasks/defectId.js';

export type DefectVerdict = 'pending' | 'fixed' | 'false_positive' | 'wont_fix';

export interface DashboardFilter {
  repoIds?: number[];
  authors?: string[];
  engines?: string[];
  severities?: string[];
  categories?: string[];
  verdicts?: DefectVerdict[];
  days?: number;
  from?: string;
  to?: string;
  fromNode?: string;
  toNode?: string;
  q?: string;
  mine?: boolean;
  includeSuppressed?: boolean;
  user?: AuthUser | null;
}

export interface NodeFilterInfo {
  mode: 'svn' | 'git' | 'mixed';
  resolved: boolean;
  fromNode: string | null;
  toNode: string | null;
  warning?: string;
}

export interface MyMatchInfo {
  aliases: string[];
  configured: boolean;
}

export interface DashboardLiveStatus {
  runningTasks: number;
  runningItems: {
    id: number;
    repoId: number;
    repoName: string;
    node: string;
    author: string | null;
    engineName: string;
    startedAt: string | null;
  }[];
  queuedTasks: number;
  todayCompleted: number;
  recentFailures24h: number;
  activeRepos: number;
  totalRepos: number;
  activeMonitors: number;
  serverTime: string;
}

export interface BreakdownRow {
  key: string;
  count: number;
}

export interface RepoBreakdownRow {
  repoId: number;
  repoName: string;
  repoType: string;
  tasks: number;
  issues: number;
  pending: number;
  fixed: number;
  falsePositive: number;
  wontFix: number;
  critical: number;
  high: number;
  fixRate: number;
  falsePositiveRate: number;
}

export interface AuthorBreakdownRow {
  author: string;
  tasks: number;
  issues: number;
  pending: number;
  fixed: number;
  falsePositive: number;
  wontFix: number;
  critical: number;
  high: number;
  fixRate: number;
  falsePositiveRate: number;
}

export interface EngineBreakdownRow {
  engine: string;
  tasks: number;
  issues: number;
  pending: number;
  fixed: number;
  falsePositive: number;
  wontFix: number;
  fixRate: number;
  falsePositiveRate: number;
}

export interface TrendRow {
  date: string;
  total: number;
  pending: number;
  fixed: number;
  falsePositive: number;
  wontFix: number;
}

export interface DashboardOverview {
  kpi: {
    totalTasks: number;
    succeededTasks: number;
    failedTasks: number;
    totalIssues: number;
    uniqueFingerprints: number;
    fixedCount: number;
    falsePositiveCount: number;
    wontFixCount: number;
    pendingCount: number;
    criticalCount: number;
    highCount: number;
    mediumCount: number;
    lowCount: number;
    fixRate: number;
    falsePositiveRate: number;
    resolutionRate: number;
    verifyRejectedCount: number;
    verifyDowngradedCount: number;
    verifyRestoredCount: number;
    verifyInterceptRate: number;
  };
  bySeverity: BreakdownRow[];
  byCategory: BreakdownRow[];
  byVerdict: BreakdownRow[];
  byEngine: EngineBreakdownRow[];
  byRepo: RepoBreakdownRow[];
  byAuthor: AuthorBreakdownRow[];
  trend: TrendRow[];
  filterOptions: {
    repos: { id: number; name: string; type: string }[];
    authors: string[];
    engines: string[];
    categories: string[];
    severities: string[];
  };
  myMatchInfo: MyMatchInfo | null;
  nodeFilterInfo: NodeFilterInfo | null;
}

export interface DashboardIssueItem {
  id: number;
  defectId: string;
  fingerprint: string | null;
  taskId: number;
  repoId: number;
  repoName: string;
  repoType: string;
  node: string;
  author: string | null;
  engineName: string;
  commitDate: string;
  commitMessage: string | null;
  file: string | null;
  line: number | null;
  endLine: number | null;
  severity: string | null;
  category: string | null;
  description: string;
  suggestion: string | null;
  verdict: DefectVerdict;
  feedbackNote: string | null;
  feedbackOperator: string | null;
  feedbackAt: string | null;
  suppressed: boolean;
}

export interface DashboardIssueList {
  total: number;
  items: DashboardIssueItem[];
  myMatchInfo: MyMatchInfo | null;
  nodeFilterInfo: NodeFilterInfo | null;
}

export interface DashboardNodeOption {
  node: string;
  repoId: number;
  repoName: string;
  repoType: string;
  author: string | null;
  commitDate: string;
  commitMessage: string | null;
  issueCount: number;
}

const EFFECTIVE_TIME_SQL = "COALESCE(NULLIF(t.commit_date, ''), t.created_at)";
const ENGINE_NAME_SQL = "COALESCE(e.name, rp.engine, 'ocr')";
const REPO_NAME_SQL = "COALESCE(r.name, 'repo#' || t.repo_id)";
const REPO_TYPE_SQL = "COALESCE(r.type, '')";
const LATEST_FEEDBACK_JOIN = `
  LEFT JOIN (
    SELECT f1.issue_id, f1.verdict, f1.note, f1.operator_name, f1.created_at
    FROM review_feedback f1
    WHERE f1.verdict != 'valid'
      AND f1.id = (
        SELECT MAX(f2.id) FROM review_feedback f2
        WHERE f2.issue_id = f1.issue_id AND f2.verdict != 'valid'
      )
  ) fb ON fb.issue_id = ri.id
`;
const EFFECTIVE_VERDICT_SQL = "COALESCE(fb.verdict, 'pending')";
const SEVERITY_ORDER_SQL = `
  CASE lower(trim(COALESCE(ri.severity, '')))
    WHEN 'critical' THEN 0
    WHEN 'high' THEN 1
    WHEN 'medium' THEN 2
    WHEN 'low' THEN 3
    ELSE 4
  END
`;
const SVN_REV_RE = /^[rR]?(\d+)$/;
const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const SEVERITY_LABELS: Record<string, string> = {
  critical: '严重',
  high: '高危',
  medium: '中危',
  low: '低危',
};
const VERDICT_LABELS: Record<string, string> = {
  pending: '待处理',
  fixed: '已修复',
  false_positive: '误报',
  wont_fix: '不修复',
};
const CATEGORY_LABELS: Record<string, string> = {
  bug: '缺陷',
  security: '安全',
  performance: '性能',
  maintainability: '可维护性',
  test: '测试',
  style: '规范',
  documentation: '文档/注释',
  other: '其他',
};

function parseSvnRev(raw: string): number | null {
  const m = SVN_REV_RE.exec(raw.trim());
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function parseDateBound(raw: string, endOfDay: boolean): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const dMatch = DATE_ONLY_RE.exec(trimmed);
  if (dMatch) {
    const year = Number(dMatch[1]);
    const month = Number(dMatch[2]) - 1;
    const day = Number(dMatch[3]);
    const dt = endOfDay
      ? new Date(year, month, day, 23, 59, 59, 999)
      : new Date(year, month, day, 0, 0, 0, 0);
    if (Number.isNaN(dt.getTime())) return null;
    return dt.toISOString();
  }
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}

function rate(num: number, den: number): number {
  if (den <= 0) return 0;
  return Math.round((num / den) * 1000) / 10;
}

function csvCell(value: unknown): string {
  const raw = value === null || value === undefined ? '' : String(value);
  // Neutralize spreadsheet formula injection while keeping normal negative numbers clean.
  const neutralized = /^[=+\-@\t\r]/.test(raw) && !/^-\d+(?:\.\d+)?$/.test(raw) ? `'${raw}` : raw;
  return `"${neutralized.replace(/"/g, '""')}"`;
}

export function resolveMyMatchInfo(user: AuthUser | null | undefined): MyMatchInfo {
  if (!user) return { aliases: [], configured: false };
  if (user.vcsAuthors && user.vcsAuthors.length > 0) {
    return { aliases: user.vcsAuthors, configured: true };
  }
  const seen = new Set<string>();
  const aliases: string[] = [];
  const push = (v: string | null | undefined) => {
    const trimmed = (v ?? '').trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    aliases.push(trimmed);
  };
  push(user.username);
  push(user.displayName);
  if (user.email && user.email.includes('@')) {
    push(user.email.split('@')[0]);
  }
  return { aliases, configured: false };
}

interface BuiltWhere {
  taskWhere: string;
  taskParams: unknown[];
  issueWhere: string;
  issueParams: unknown[];
  myMatchInfo: MyMatchInfo | null;
  nodeFilterInfo: NodeFilterInfo | null;
}

export class DashboardService {
  constructor(private readonly db: Database.Database) {}

  getLiveStatus(): DashboardLiveStatus {
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0).toISOString();
    const last24h = new Date(now.getTime() - 24 * 3600_000).toISOString();

    const runningTasks = (
      this.db.prepare("SELECT COUNT(*) FROM task WHERE status = 'running'").pluck().get() as number
    ) ?? 0;
    const queuedTasks = (
      this.db.prepare("SELECT COUNT(*) FROM task WHERE status = 'queued'").pluck().get() as number
    ) ?? 0;
    const todayCompleted = (
      this.db
        .prepare(
          `SELECT COUNT(*) FROM task
           WHERE status = 'succeeded'
             AND julianday(COALESCE(NULLIF(finished_at, ''), created_at)) >= julianday(?)`
        )
        .pluck()
        .get(startOfToday) as number
    ) ?? 0;
    const recentFailures24h = (
      this.db
        .prepare(
          `SELECT COUNT(*) FROM task
           WHERE status = 'failed'
             AND julianday(COALESCE(NULLIF(finished_at, ''), created_at)) >= julianday(?)`
        )
        .pluck()
        .get(last24h) as number
    ) ?? 0;
    const totalRepos = (
      this.db.prepare('SELECT COUNT(*) FROM repo').pluck().get() as number
    ) ?? 0;
    const activeRepos = (
      this.db.prepare('SELECT COUNT(*) FROM repo WHERE enabled = 1').pluck().get() as number
    ) ?? 0;
    const activeMonitors = (
      this.db.prepare('SELECT COUNT(*) FROM monitor_rule WHERE enabled = 1').pluck().get() as number
    ) ?? 0;

    const runningRows = this.db
      .prepare(
        `SELECT t.id, t.repo_id, ${REPO_NAME_SQL} AS repo_name, t.node, t.author,
                COALESCE(e.name, 'ocr') AS engine_name, t.started_at
         FROM task t
         LEFT JOIN repo r ON r.id = t.repo_id
         LEFT JOIN engine e ON e.id = t.engine_id
         WHERE t.status = 'running'
         ORDER BY COALESCE(t.started_at, t.created_at) DESC, t.id DESC
         LIMIT 5`
      )
      .all() as {
      id: number;
      repo_id: number;
      repo_name: string;
      node: string;
      author: string | null;
      engine_name: string;
      started_at: string | null;
    }[];

    return {
      runningTasks,
      runningItems: runningRows.map((row) => ({
        id: row.id,
        repoId: row.repo_id,
        repoName: row.repo_name,
        node: row.node,
        author: row.author,
        engineName: row.engine_name,
        startedAt: row.started_at,
      })),
      queuedTasks,
      todayCompleted,
      recentFailures24h,
      activeRepos,
      totalRepos,
      activeMonitors,
      serverTime: now.toISOString(),
    };
  }

  getOverview(filter: DashboardFilter = {}): DashboardOverview {
    const built = this.buildWhere(filter);

    const taskStats = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total_tasks,
           SUM(CASE WHEN t.status = 'succeeded' THEN 1 ELSE 0 END) AS succeeded_tasks,
           SUM(CASE WHEN t.status = 'failed' THEN 1 ELSE 0 END) AS failed_tasks
         FROM task t
         LEFT JOIN repo r ON r.id = t.repo_id
         LEFT JOIN report rp ON rp.task_id = t.id
         LEFT JOIN engine e ON e.id = t.engine_id
         WHERE ${built.taskWhere}`
      )
      .get(...built.taskParams) as {
      total_tasks: number;
      succeeded_tasks: number | null;
      failed_tasks: number | null;
    };

    const kpiRow = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total_issues,
           COUNT(DISTINCT COALESCE(ri.fingerprint, 'id:' || ri.id)) AS unique_fingerprints,
           SUM(CASE WHEN ${EFFECTIVE_VERDICT_SQL} = 'fixed' THEN 1 ELSE 0 END) AS fixed_count,
           SUM(CASE WHEN ${EFFECTIVE_VERDICT_SQL} = 'false_positive' THEN 1 ELSE 0 END) AS fp_count,
           SUM(CASE WHEN ${EFFECTIVE_VERDICT_SQL} = 'wont_fix' THEN 1 ELSE 0 END) AS wont_fix_count,
           SUM(CASE WHEN ${EFFECTIVE_VERDICT_SQL} = 'pending' THEN 1 ELSE 0 END) AS pending_count,
           SUM(CASE WHEN lower(trim(COALESCE(ri.severity,''))) = 'critical' THEN 1 ELSE 0 END) AS critical_count,
           SUM(CASE WHEN lower(trim(COALESCE(ri.severity,''))) = 'high' THEN 1 ELSE 0 END) AS high_count,
           SUM(CASE WHEN lower(trim(COALESCE(ri.severity,''))) = 'medium' THEN 1 ELSE 0 END) AS medium_count,
           SUM(CASE WHEN lower(trim(COALESCE(ri.severity,''))) = 'low' THEN 1 ELSE 0 END) AS low_count
         FROM report_issue ri
         JOIN report rp ON rp.id = ri.report_id
         JOIN task t ON t.id = rp.task_id
         LEFT JOIN repo r ON r.id = t.repo_id
         LEFT JOIN engine e ON e.id = t.engine_id
         ${LATEST_FEEDBACK_JOIN}
         WHERE ${built.issueWhere}`
      )
      .get(...built.issueParams) as Record<string, number | null>;

    const totalIssues = Number(kpiRow.total_issues ?? 0);
    const fixedCount = Number(kpiRow.fixed_count ?? 0);
    const fpCount = Number(kpiRow.fp_count ?? 0);
    const wontFixCount = Number(kpiRow.wont_fix_count ?? 0);
    const pendingCount = Number(kpiRow.pending_count ?? 0);

    const bySeverity = (
      this.db
        .prepare(
          `SELECT COALESCE(NULLIF(lower(trim(ri.severity)), ''), 'unknown') AS key, COUNT(*) AS count
           FROM report_issue ri
           JOIN report rp ON rp.id = ri.report_id
           JOIN task t ON t.id = rp.task_id
           LEFT JOIN repo r ON r.id = t.repo_id
           LEFT JOIN engine e ON e.id = t.engine_id
           ${LATEST_FEEDBACK_JOIN}
           WHERE ${built.issueWhere}
           GROUP BY key
           ORDER BY CASE key
             WHEN 'critical' THEN 0
             WHEN 'high' THEN 1
             WHEN 'medium' THEN 2
             WHEN 'low' THEN 3
             ELSE 4
           END, count DESC`
        )
        .all(...built.issueParams) as BreakdownRow[]
    );

    const byCategory = (
      this.db
        .prepare(
          `SELECT COALESCE(NULLIF(lower(trim(ri.category)), ''), 'other') AS key, COUNT(*) AS count
           FROM report_issue ri
           JOIN report rp ON rp.id = ri.report_id
           JOIN task t ON t.id = rp.task_id
           LEFT JOIN repo r ON r.id = t.repo_id
           LEFT JOIN engine e ON e.id = t.engine_id
           ${LATEST_FEEDBACK_JOIN}
           WHERE ${built.issueWhere}
           GROUP BY key
           ORDER BY count DESC, key ASC`
        )
        .all(...built.issueParams) as BreakdownRow[]
    );

    const byVerdict = (
      this.db
        .prepare(
          `SELECT ${EFFECTIVE_VERDICT_SQL} AS key, COUNT(*) AS count
           FROM report_issue ri
           JOIN report rp ON rp.id = ri.report_id
           JOIN task t ON t.id = rp.task_id
           LEFT JOIN repo r ON r.id = t.repo_id
           LEFT JOIN engine e ON e.id = t.engine_id
           ${LATEST_FEEDBACK_JOIN}
           WHERE ${built.issueWhere}
           GROUP BY key
           ORDER BY CASE key
             WHEN 'pending' THEN 0
             WHEN 'fixed' THEN 1
             WHEN 'false_positive' THEN 2
             WHEN 'wont_fix' THEN 3
             ELSE 4
           END`
        )
        .all(...built.issueParams) as BreakdownRow[]
    );

    const repoTaskRows = this.db
      .prepare(
        `SELECT t.repo_id, ${REPO_NAME_SQL} AS repo_name, ${REPO_TYPE_SQL} AS repo_type, COUNT(*) AS tasks
         FROM task t
         LEFT JOIN repo r ON r.id = t.repo_id
         LEFT JOIN report rp ON rp.task_id = t.id
         LEFT JOIN engine e ON e.id = t.engine_id
         WHERE ${built.taskWhere}
         GROUP BY t.repo_id, repo_name, repo_type`
      )
      .all(...built.taskParams) as { repo_id: number; repo_name: string; repo_type: string; tasks: number }[];
    const repoTaskMap = new Map(repoTaskRows.map((x) => [x.repo_id, x]));

    const repoIssueRows = this.db
      .prepare(
        `SELECT
           t.repo_id,
           ${REPO_NAME_SQL} AS repo_name,
           ${REPO_TYPE_SQL} AS repo_type,
           COUNT(*) AS issues,
           SUM(CASE WHEN ${EFFECTIVE_VERDICT_SQL} = 'pending' THEN 1 ELSE 0 END) AS pending,
           SUM(CASE WHEN ${EFFECTIVE_VERDICT_SQL} = 'fixed' THEN 1 ELSE 0 END) AS fixed,
           SUM(CASE WHEN ${EFFECTIVE_VERDICT_SQL} = 'false_positive' THEN 1 ELSE 0 END) AS fp,
           SUM(CASE WHEN ${EFFECTIVE_VERDICT_SQL} = 'wont_fix' THEN 1 ELSE 0 END) AS wont_fix,
           SUM(CASE WHEN lower(trim(COALESCE(ri.severity,''))) = 'critical' THEN 1 ELSE 0 END) AS critical,
           SUM(CASE WHEN lower(trim(COALESCE(ri.severity,''))) = 'high' THEN 1 ELSE 0 END) AS high
         FROM report_issue ri
         JOIN report rp ON rp.id = ri.report_id
         JOIN task t ON t.id = rp.task_id
         LEFT JOIN repo r ON r.id = t.repo_id
         LEFT JOIN engine e ON e.id = t.engine_id
         ${LATEST_FEEDBACK_JOIN}
         WHERE ${built.issueWhere}
         GROUP BY t.repo_id, repo_name, repo_type
         ORDER BY pending DESC, issues DESC`
      )
      .all(...built.issueParams) as {
      repo_id: number;
      repo_name: string;
      repo_type: string;
      issues: number;
      pending: number;
      fixed: number;
      fp: number;
      wont_fix: number;
      critical: number;
      high: number;
    }[];

    const hasIssueFilters = Boolean(
      filter.severities?.length || filter.categories?.length || filter.verdicts?.length || filter.q?.trim()
    );
    const repoMap = new Map<number, RepoBreakdownRow>();
    if (!hasIssueFilters) {
      for (const rt of repoTaskRows) {
        repoMap.set(rt.repo_id, {
          repoId: rt.repo_id,
          repoName: rt.repo_name,
          repoType: rt.repo_type,
          tasks: rt.tasks,
          issues: 0,
          pending: 0,
          fixed: 0,
          falsePositive: 0,
          wontFix: 0,
          critical: 0,
          high: 0,
          fixRate: 0,
          falsePositiveRate: 0,
        });
      }
    }
    for (const ri of repoIssueRows) {
      const tasks = repoTaskMap.get(ri.repo_id)?.tasks ?? 0;
      repoMap.set(ri.repo_id, {
        repoId: ri.repo_id,
        repoName: ri.repo_name,
        repoType: ri.repo_type,
        tasks,
        issues: ri.issues,
        pending: ri.pending,
        fixed: ri.fixed,
        falsePositive: ri.fp,
        wontFix: ri.wont_fix,
        critical: ri.critical,
        high: ri.high,
        fixRate: rate(ri.fixed, ri.issues),
        falsePositiveRate: rate(ri.fp, ri.issues),
      });
    }
    const byRepo = Array.from(repoMap.values()).sort(
      (a, b) => b.pending - a.pending || b.issues - a.issues || b.tasks - a.tasks
    );

    const authorTaskRows = this.db
      .prepare(
        `SELECT COALESCE(NULLIF(TRIM(t.author), ''), '未知') AS author, COUNT(*) AS tasks
         FROM task t
         LEFT JOIN repo r ON r.id = t.repo_id
         LEFT JOIN report rp ON rp.task_id = t.id
         LEFT JOIN engine e ON e.id = t.engine_id
         WHERE ${built.taskWhere}
         GROUP BY author`
      )
      .all(...built.taskParams) as { author: string; tasks: number }[];
    const authorTaskMap = new Map(authorTaskRows.map((x) => [x.author, x.tasks]));

    const authorIssueRows = this.db
      .prepare(
        `SELECT
           COALESCE(NULLIF(TRIM(t.author), ''), '未知') AS author,
           COUNT(*) AS issues,
           SUM(CASE WHEN ${EFFECTIVE_VERDICT_SQL} = 'pending' THEN 1 ELSE 0 END) AS pending,
           SUM(CASE WHEN ${EFFECTIVE_VERDICT_SQL} = 'fixed' THEN 1 ELSE 0 END) AS fixed,
           SUM(CASE WHEN ${EFFECTIVE_VERDICT_SQL} = 'false_positive' THEN 1 ELSE 0 END) AS fp,
           SUM(CASE WHEN ${EFFECTIVE_VERDICT_SQL} = 'wont_fix' THEN 1 ELSE 0 END) AS wont_fix,
           SUM(CASE WHEN lower(trim(COALESCE(ri.severity,''))) = 'critical' THEN 1 ELSE 0 END) AS critical,
           SUM(CASE WHEN lower(trim(COALESCE(ri.severity,''))) = 'high' THEN 1 ELSE 0 END) AS high
         FROM report_issue ri
         JOIN report rp ON rp.id = ri.report_id
         JOIN task t ON t.id = rp.task_id
         LEFT JOIN repo r ON r.id = t.repo_id
         LEFT JOIN engine e ON e.id = t.engine_id
         ${LATEST_FEEDBACK_JOIN}
         WHERE ${built.issueWhere}
         GROUP BY author
         ORDER BY pending DESC, issues DESC, author ASC`
      )
      .all(...built.issueParams) as {
      author: string;
      issues: number;
      pending: number;
      fixed: number;
      fp: number;
      wont_fix: number;
      critical: number;
      high: number;
    }[];

    const byAuthor: AuthorBreakdownRow[] = authorIssueRows.map((row) => ({
      author: row.author,
      tasks: authorTaskMap.get(row.author) ?? 0,
      issues: row.issues,
      pending: row.pending,
      fixed: row.fixed,
      falsePositive: row.fp,
      wontFix: row.wont_fix,
      critical: row.critical,
      high: row.high,
      fixRate: rate(row.fixed, row.issues),
      falsePositiveRate: rate(row.fp, row.issues),
    }));

    const engineTaskRows = this.db
      .prepare(
        `SELECT ${ENGINE_NAME_SQL} AS engine, COUNT(*) AS tasks
         FROM task t
         LEFT JOIN repo r ON r.id = t.repo_id
         LEFT JOIN report rp ON rp.task_id = t.id
         LEFT JOIN engine e ON e.id = t.engine_id
         WHERE ${built.taskWhere}
         GROUP BY engine`
      )
      .all(...built.taskParams) as { engine: string; tasks: number }[];
    const engineTaskMap = new Map(engineTaskRows.map((x) => [x.engine, x.tasks]));

    const engineIssueRows = this.db
      .prepare(
        `SELECT
           ${ENGINE_NAME_SQL} AS engine,
           COUNT(*) AS issues,
           SUM(CASE WHEN ${EFFECTIVE_VERDICT_SQL} = 'pending' THEN 1 ELSE 0 END) AS pending,
           SUM(CASE WHEN ${EFFECTIVE_VERDICT_SQL} = 'fixed' THEN 1 ELSE 0 END) AS fixed,
           SUM(CASE WHEN ${EFFECTIVE_VERDICT_SQL} = 'false_positive' THEN 1 ELSE 0 END) AS fp,
           SUM(CASE WHEN ${EFFECTIVE_VERDICT_SQL} = 'wont_fix' THEN 1 ELSE 0 END) AS wont_fix
         FROM report_issue ri
         JOIN report rp ON rp.id = ri.report_id
         JOIN task t ON t.id = rp.task_id
         LEFT JOIN repo r ON r.id = t.repo_id
         LEFT JOIN engine e ON e.id = t.engine_id
         ${LATEST_FEEDBACK_JOIN}
         WHERE ${built.issueWhere}
         GROUP BY engine
         ORDER BY issues DESC, engine ASC`
      )
      .all(...built.issueParams) as {
      engine: string;
      issues: number;
      pending: number;
      fixed: number;
      fp: number;
      wont_fix: number;
    }[];

    const engineMap = new Map<string, EngineBreakdownRow>();
    if (!hasIssueFilters) {
      for (const et of engineTaskRows) {
        engineMap.set(et.engine, {
          engine: et.engine,
          tasks: et.tasks,
          issues: 0,
          pending: 0,
          fixed: 0,
          falsePositive: 0,
          wontFix: 0,
          fixRate: 0,
          falsePositiveRate: 0,
        });
      }
    }
    for (const ei of engineIssueRows) {
      engineMap.set(ei.engine, {
        engine: ei.engine,
        tasks: engineTaskMap.get(ei.engine) ?? 0,
        issues: ei.issues,
        pending: ei.pending,
        fixed: ei.fixed,
        falsePositive: ei.fp,
        wontFix: ei.wont_fix,
        fixRate: rate(ei.fixed, ei.issues),
        falsePositiveRate: rate(ei.fp, ei.issues),
      });
    }
    const byEngine = Array.from(engineMap.values()).sort(
      (a, b) => b.issues - a.issues || b.tasks - a.tasks
    );

    const trend = this.db
      .prepare(
        `SELECT
           strftime('%Y-%m-%d', ${EFFECTIVE_TIME_SQL}, 'localtime') AS date,
           COUNT(*) AS total,
           SUM(CASE WHEN ${EFFECTIVE_VERDICT_SQL} = 'pending' THEN 1 ELSE 0 END) AS pending,
           SUM(CASE WHEN ${EFFECTIVE_VERDICT_SQL} = 'fixed' THEN 1 ELSE 0 END) AS fixed,
           SUM(CASE WHEN ${EFFECTIVE_VERDICT_SQL} = 'false_positive' THEN 1 ELSE 0 END) AS falsePositive,
           SUM(CASE WHEN ${EFFECTIVE_VERDICT_SQL} = 'wont_fix' THEN 1 ELSE 0 END) AS wontFix
         FROM report_issue ri
         JOIN report rp ON rp.id = ri.report_id
         JOIN task t ON t.id = rp.task_id
         LEFT JOIN repo r ON r.id = t.repo_id
         LEFT JOIN engine e ON e.id = t.engine_id
         ${LATEST_FEEDBACK_JOIN}
         WHERE ${built.issueWhere}
         GROUP BY date
         ORDER BY date ASC`
      )
      .all(...built.issueParams) as TrendRow[];

    const verifyRow = this.db
      .prepare(
        `SELECT
           SUM(CASE WHEN ri.verify_status = 'rejected' THEN 1 ELSE 0 END) AS rejected_count,
           SUM(CASE WHEN ri.verify_status = 'downgraded' THEN 1 ELSE 0 END) AS downgraded_count,
           SUM(CASE WHEN ri.verify_status = 'restored' THEN 1 ELSE 0 END) AS restored_count
         FROM report_issue ri
         JOIN report rp ON rp.id = ri.report_id
         JOIN task t ON t.id = rp.task_id
         LEFT JOIN repo r ON r.id = t.repo_id
         LEFT JOIN engine e ON e.id = t.engine_id
         WHERE ri.suppressed = 0 AND ${built.taskWhere}`
      )
      .get(...built.taskParams) as {
      rejected_count: number | null;
      downgraded_count: number | null;
      restored_count: number | null;
    };
    const verifyRejectedCount = Number(verifyRow.rejected_count ?? 0);
    const verifyDowngradedCount = Number(verifyRow.downgraded_count ?? 0);
    const verifyRestoredCount = Number(verifyRow.restored_count ?? 0);

    const filterOptions = this.loadFilterOptions();

    return {
      kpi: {
        totalTasks: Number(taskStats.total_tasks ?? 0),
        succeededTasks: Number(taskStats.succeeded_tasks ?? 0),
        failedTasks: Number(taskStats.failed_tasks ?? 0),
        totalIssues,
        uniqueFingerprints: Number(kpiRow.unique_fingerprints ?? 0),
        fixedCount,
        falsePositiveCount: fpCount,
        wontFixCount,
        pendingCount,
        criticalCount: Number(kpiRow.critical_count ?? 0),
        highCount: Number(kpiRow.high_count ?? 0),
        mediumCount: Number(kpiRow.medium_count ?? 0),
        lowCount: Number(kpiRow.low_count ?? 0),
        fixRate: rate(fixedCount, totalIssues),
        falsePositiveRate: rate(fpCount, totalIssues),
        resolutionRate: rate(fixedCount + fpCount + wontFixCount, totalIssues),
        verifyRejectedCount,
        verifyDowngradedCount,
        verifyRestoredCount,
        verifyInterceptRate: rate(verifyRejectedCount, totalIssues + verifyRejectedCount),
      },
      bySeverity,
      byCategory,
      byVerdict,
      byEngine,
      byRepo,
      byAuthor,
      trend,
      filterOptions,
      myMatchInfo: built.myMatchInfo,
      nodeFilterInfo: built.nodeFilterInfo,
    };
  }

  listIssues(
    filter: DashboardFilter & {
      limit?: number;
      offset?: number;
      sortBy?: 'recent' | 'severity' | 'id';
    } = {}
  ): DashboardIssueList {
    const built = this.buildWhere(filter);
    const limit = Math.min(Math.max(Number.isFinite(filter.limit) ? Math.floor(filter.limit!) : 20, 1), 200);
    const offset = Math.max(Number.isFinite(filter.offset) ? Math.floor(filter.offset!) : 0, 0);

    const total = (
      this.db
        .prepare(
          `SELECT COUNT(*)
           FROM report_issue ri
           JOIN report rp ON rp.id = ri.report_id
           JOIN task t ON t.id = rp.task_id
           LEFT JOIN repo r ON r.id = t.repo_id
           LEFT JOIN engine e ON e.id = t.engine_id
           ${LATEST_FEEDBACK_JOIN}
           WHERE ${built.issueWhere}`
        )
        .pluck()
        .get(...built.issueParams) as number
    ) ?? 0;

    let orderBy: string;
    if (filter.sortBy === 'severity') {
      orderBy = `${SEVERITY_ORDER_SQL}, julianday(${EFFECTIVE_TIME_SQL}) DESC, ri.id DESC`;
    } else if (filter.sortBy === 'id') {
      orderBy = 'ri.id DESC';
    } else {
      orderBy = `julianday(${EFFECTIVE_TIME_SQL}) DESC, ${SEVERITY_ORDER_SQL}, ri.id DESC`;
    }

    const rows = this.db
      .prepare(
        `SELECT
           ri.id,
           ri.fingerprint,
           ri.file,
           ri.line,
           ri.end_line,
           ri.severity,
           ri.category,
           ri.description,
           ri.suggestion,
           ri.suppressed,
           t.id AS task_id,
           t.repo_id,
           ${REPO_NAME_SQL} AS repo_name,
           ${REPO_TYPE_SQL} AS repo_type,
           t.node,
           t.author,
           ${ENGINE_NAME_SQL} AS engine_name,
           ${EFFECTIVE_TIME_SQL} AS commit_date,
           t.commit_message,
           ${EFFECTIVE_VERDICT_SQL} AS verdict,
           fb.note AS feedback_note,
           fb.operator_name AS feedback_operator,
           fb.created_at AS feedback_at
         FROM report_issue ri
         JOIN report rp ON rp.id = ri.report_id
         JOIN task t ON t.id = rp.task_id
         LEFT JOIN repo r ON r.id = t.repo_id
         LEFT JOIN engine e ON e.id = t.engine_id
         ${LATEST_FEEDBACK_JOIN}
         WHERE ${built.issueWhere}
         ORDER BY ${orderBy}
         LIMIT ? OFFSET ?`
      )
      .all(...built.issueParams, limit, offset) as Record<string, unknown>[];

    const items: DashboardIssueItem[] = rows.map((row) => ({
      id: row.id as number,
      defectId: formatDefectId(row.id as number),
      fingerprint: (row.fingerprint as string | null) ?? null,
      taskId: row.task_id as number,
      repoId: row.repo_id as number,
      repoName: row.repo_name as string,
      repoType: row.repo_type as string,
      node: row.node as string,
      author: (row.author as string | null) ?? null,
      engineName: row.engine_name as string,
      commitDate: row.commit_date as string,
      commitMessage: (row.commit_message as string | null) ?? null,
      file: (row.file as string | null) ?? null,
      line: (row.line as number | null) ?? null,
      endLine: (row.end_line as number | null) ?? null,
      severity: (row.severity as string | null) ?? null,
      category: (row.category as string | null) ?? null,
      description: row.description as string,
      suggestion: (row.suggestion as string | null) ?? null,
      verdict: row.verdict as DefectVerdict,
      feedbackNote: (row.feedback_note as string | null) ?? null,
      feedbackOperator: (row.feedback_operator as string | null) ?? null,
      feedbackAt: (row.feedback_at as string | null) ?? null,
      suppressed: row.suppressed === 1,
    }));

    return {
      total,
      items,
      myMatchInfo: built.myMatchInfo,
      nodeFilterInfo: built.nodeFilterInfo,
    };
  }

  listNodes(opts: { repoIds?: number[]; q?: string; limit?: number } = {}): {
    items: DashboardNodeOption[];
  } {
    const conds: string[] = ["(t.status = 'succeeded' OR rp.id IS NOT NULL)"];
    const params: unknown[] = [];

    if (opts.repoIds && opts.repoIds.length > 0) {
      const ph = opts.repoIds.map(() => '?').join(', ');
      conds.push(`t.repo_id IN (${ph})`);
      params.push(...opts.repoIds);
    }

    const q = opts.q?.trim().toLowerCase() ?? '';
    if (q) {
      const like = `%${q}%`;
      conds.push(
        `(LOWER(t.node) LIKE ? OR LOWER(COALESCE(t.author, '')) LIKE ? OR LOWER(COALESCE(t.commit_message, '')) LIKE ? OR LOWER(${REPO_NAME_SQL}) LIKE ?)`
      );
      params.push(like, like, like, like);
    }

    const limit = Math.min(Math.max(Number.isFinite(opts.limit) ? Math.floor(opts.limit!) : 50, 1), 200);
    const rows = this.db
      .prepare(
        `SELECT
           t.node,
           t.repo_id,
           ${REPO_NAME_SQL} AS repo_name,
           ${REPO_TYPE_SQL} AS repo_type,
           MAX(t.id) AS latest_task_id,
           MAX(t.author) AS author,
           MAX(${EFFECTIVE_TIME_SQL}) AS effective_commit_date,
           MAX(julianday(${EFFECTIVE_TIME_SQL})) AS effective_commit_jd,
           MAX(t.commit_message) AS commit_message,
           MAX(COALESCE(rp.issue_count, 0)) AS issue_count
         FROM task t
         LEFT JOIN repo r ON r.id = t.repo_id
         LEFT JOIN report rp ON rp.task_id = t.id
         WHERE ${conds.join(' AND ')}
         GROUP BY t.repo_id, t.node
         ORDER BY effective_commit_jd DESC, latest_task_id DESC
         LIMIT ?`
      )
      .all(...params, limit) as {
      node: string;
      repo_id: number;
      repo_name: string;
      repo_type: string;
      author: string | null;
      effective_commit_date: string;
      commit_message: string | null;
      issue_count: number;
    }[];

    return {
      items: rows.map((row) => ({
        node: row.node,
        repoId: row.repo_id,
        repoName: row.repo_name,
        repoType: row.repo_type,
        author: row.author ?? null,
        commitDate: row.effective_commit_date,
        commitMessage: row.commit_message ?? null,
        issueCount: Number(row.issue_count ?? 0),
      })),
    };
  }

  exportIssuesCsv(filter: DashboardFilter = {}): string {
    const result = this.listIssues({ ...filter, limit: 10_000, offset: 0, sortBy: 'severity' });
    const header = [
      '缺陷ID',
      '仓库',
      '类型',
      '上库节点',
      '提交人',
      '提交时间',
      '评审引擎',
      '文件路径',
      '行号',
      '严重等级',
      '缺陷类型',
      '处理状态',
      '处理备注',
      '操作人',
      '问题描述',
      '修改建议',
      '逻辑指纹',
      '任务ID',
    ];
    const lines = [header.map(csvCell).join(',')];
    for (const item of result.items) {
      const lineRange =
        item.line === null
          ? ''
          : item.endLine && item.endLine !== item.line
            ? `${item.line}-${item.endLine}`
            : String(item.line);
      const sev = item.severity ? (SEVERITY_LABELS[item.severity.toLowerCase()] ?? item.severity) : '';
      const cat = item.category ? (CATEGORY_LABELS[item.category.toLowerCase()] ?? item.category) : '';
      lines.push(
        [
          item.defectId,
          item.repoName,
          item.repoType.toUpperCase(),
          item.node,
          item.author ?? '',
          item.commitDate,
          item.engineName,
          item.file ?? '',
          lineRange,
          sev,
          cat,
          VERDICT_LABELS[item.verdict] ?? item.verdict,
          item.feedbackNote ?? '',
          item.feedbackOperator ?? '',
          item.description,
          item.suggestion ?? '',
          item.fingerprint ?? '',
          item.taskId,
        ]
          .map(csvCell)
          .join(',')
      );
    }
    return '\uFEFF' + lines.join('\r\n');
  }

  private loadFilterOptions() {
    const repos = this.db
      .prepare(
        `SELECT r.id, r.name, r.type
         FROM repo r
         UNION
         SELECT t.repo_id AS id, ${REPO_NAME_SQL} AS name, ${REPO_TYPE_SQL} AS type
         FROM task t
         LEFT JOIN repo r ON r.id = t.repo_id
         WHERE r.id IS NULL
         GROUP BY t.repo_id
         ORDER BY name ASC`
      )
      .all() as { id: number; name: string; type: string }[];

    const authors = (
      this.db
        .prepare(
          `SELECT DISTINCT TRIM(author) AS author FROM task
           WHERE author IS NOT NULL AND TRIM(author) != ''
           ORDER BY author ASC`
        )
        .pluck()
        .all() as string[]
    );

    const engines = (
      this.db
        .prepare(
          `SELECT DISTINCT name FROM (
             SELECT name FROM engine
             UNION
             SELECT DISTINCT ${ENGINE_NAME_SQL} AS name
             FROM task t
             LEFT JOIN report rp ON rp.task_id = t.id
             LEFT JOIN engine e ON e.id = t.engine_id
           )
           WHERE name IS NOT NULL AND TRIM(name) != ''
           ORDER BY name ASC`
        )
        .pluck()
        .all() as string[]
    );

    const categories = (
      this.db
        .prepare(
          `SELECT DISTINCT lower(trim(category)) AS cat FROM report_issue
           WHERE suppressed = 0 AND category IS NOT NULL AND trim(category) != ''
           ORDER BY cat ASC`
        )
        .pluck()
        .all() as string[]
    );

    const severities = ['critical', 'high', 'medium', 'low'];

    return { repos, authors, engines, categories, severities };
  }

  private buildWhere(filter: DashboardFilter): BuiltWhere {
    const taskConds: string[] = ['1 = 1'];
    const taskParams: unknown[] = [];
    const issueConds: string[] = [];
    const issueParams: unknown[] = [];

    if (!filter.includeSuppressed) {
      issueConds.push("ri.suppressed = 0 AND COALESCE(ri.verify_status, '') != 'rejected'");
    }

    if (filter.repoIds && filter.repoIds.length > 0) {
      const ph = filter.repoIds.map(() => '?').join(', ');
      taskConds.push(`t.repo_id IN (${ph})`);
      taskParams.push(...filter.repoIds);
    }

    let myMatchInfo: MyMatchInfo | null = null;
    if (filter.mine) {
      myMatchInfo = resolveMyMatchInfo(filter.user);
      if (myMatchInfo.aliases.length > 0) {
        const ph = myMatchInfo.aliases.map(() => '?').join(', ');
        taskConds.push(`LOWER(TRIM(COALESCE(t.author, ''))) IN (${ph})`);
        taskParams.push(...myMatchInfo.aliases.map((a) => a.toLowerCase()));
      } else {
        taskConds.push('1 = 0');
      }
    } else if (filter.authors && filter.authors.length > 0) {
      const ph = filter.authors.map(() => '?').join(', ');
      taskConds.push(`LOWER(TRIM(COALESCE(t.author, ''))) IN (${ph})`);
      taskParams.push(...filter.authors.map((a) => a.trim().toLowerCase()));
    }

    if (filter.engines && filter.engines.length > 0) {
      const ph = filter.engines.map(() => '?').join(', ');
      taskConds.push(`LOWER(TRIM(${ENGINE_NAME_SQL})) IN (${ph})`);
      taskParams.push(...filter.engines.map((e) => e.trim().toLowerCase()));
    }

    // Time range filter (always normalized via SQLite julianday for UTC/offset/SQLite mixed formats).
    const fromIso = filter.from
      ? parseDateBound(filter.from, false)
      : filter.days && filter.days > 0
        ? new Date(Date.now() - filter.days * 86400_000).toISOString()
        : null;
    const toIso = filter.to ? parseDateBound(filter.to, true) : null;

    if (fromIso) {
      taskConds.push(`julianday(${EFFECTIVE_TIME_SQL}) >= julianday(?)`);
      taskParams.push(fromIso);
    }
    if (toIso) {
      taskConds.push(`julianday(${EFFECTIVE_TIME_SQL}) <= julianday(?)`);
      taskParams.push(toIso);
    }

    // Node range filter (SVN integer revision range OR Git SHA prefix commit-time window).
    const fromNode = filter.fromNode?.trim() || '';
    const toNode = filter.toNode?.trim() || '';
    let nodeFilterInfo: NodeFilterInfo | null = null;
    if (fromNode || toNode) {
      const nodeResult = this.applyNodeFilter(fromNode, toNode, filter.repoIds);
      taskConds.push(nodeResult.sql);
      taskParams.push(...nodeResult.params);
      nodeFilterInfo = nodeResult.info;
    }

    // Issue-level filters.
    if (filter.severities && filter.severities.length > 0) {
      const ph = filter.severities.map(() => '?').join(', ');
      issueConds.push(`LOWER(TRIM(COALESCE(ri.severity, ''))) IN (${ph})`);
      issueParams.push(...filter.severities.map((s) => s.trim().toLowerCase()));
    }

    if (filter.categories && filter.categories.length > 0) {
      const ph = filter.categories.map(() => '?').join(', ');
      issueConds.push(`LOWER(TRIM(COALESCE(NULLIF(ri.category, ''), 'other'))) IN (${ph})`);
      issueParams.push(...filter.categories.map((c) => c.trim().toLowerCase()));
    }

    if (filter.verdicts && filter.verdicts.length > 0) {
      const ph = filter.verdicts.map(() => '?').join(', ');
      issueConds.push(`${EFFECTIVE_VERDICT_SQL} IN (${ph})`);
      issueParams.push(...filter.verdicts);
    }

    const q = filter.q?.trim() ?? '';
    if (q) {
      const like = `%${q.toLowerCase()}%`;
      const parsedId = parseDefectIdQuery(q);
      if (parsedId !== null) {
        issueConds.push(
          `(ri.id = ? OR LOWER(COALESCE(ri.file, '')) LIKE ? OR LOWER(ri.description) LIKE ? OR LOWER(t.node) LIKE ? OR LOWER(COALESCE(t.author, '')) LIKE ? OR LOWER(${REPO_NAME_SQL}) LIKE ? OR LOWER(COALESCE(ri.fingerprint, '')) LIKE ?)`
        );
        issueParams.push(parsedId, like, like, like, like, like, like);
      } else {
        issueConds.push(
          `(LOWER(COALESCE(ri.file, '')) LIKE ? OR LOWER(ri.description) LIKE ? OR LOWER(t.node) LIKE ? OR LOWER(COALESCE(t.author, '')) LIKE ? OR LOWER(${REPO_NAME_SQL}) LIKE ? OR LOWER(COALESCE(ri.fingerprint, '')) LIKE ?)`
        );
        issueParams.push(like, like, like, like, like, like);
      }
    }

    const taskWhere = taskConds.join(' AND ');
    const issueWhere = [...taskConds, ...issueConds].join(' AND ');
    return {
      taskWhere,
      taskParams,
      issueWhere,
      issueParams: [...taskParams, ...issueParams],
      myMatchInfo,
      nodeFilterInfo,
    };
  }

  private applyNodeFilter(
    fromNode: string,
    toNode: string,
    repoIds?: number[]
  ): { sql: string; params: unknown[]; info: NodeFilterInfo } {
    const repoTypes = this.detectRepoTypes(repoIds);
    const hasSvn = repoTypes.has('svn');
    const hasGit = repoTypes.has('git');
    const fromRev = fromNode ? parseSvnRev(fromNode) : null;
    const toRev = toNode ? parseSvnRev(toNode) : null;
    const allNumeric = (!fromNode || fromRev !== null) && (!toNode || toRev !== null);

    // SVN integer revision mode (when not exclusively targeting Git repos).
    if (!((hasGit && !hasSvn)) && allNumeric) {
      let lo = fromRev;
      let hi = toRev;
      if (lo !== null && hi !== null && lo > hi) {
        [lo, hi] = [hi, lo];
      }
      const normNodeExpr =
        "CASE WHEN t.node LIKE 'r%' OR t.node LIKE 'R%' THEN substr(t.node, 2) ELSE t.node END";
      const isNumericSql = `(${normNodeExpr} != '' AND ${normNodeExpr} NOT GLOB '*[^0-9]*')`;
      const conds = [isNumericSql];
      const params: unknown[] = [];
      if (lo !== null) {
        conds.push(`CAST(${normNodeExpr} AS INTEGER) >= ?`);
        params.push(lo);
      }
      if (hi !== null) {
        conds.push(`CAST(${normNodeExpr} AS INTEGER) <= ?`);
        params.push(hi);
      }
      const isMixed = hasSvn && hasGit;
      return {
        sql: `(${conds.join(' AND ')})`,
        params,
        info: {
          mode: isMixed ? 'mixed' : 'svn',
          resolved: true,
          fromNode: fromNode || null,
          toNode: toNode || null,
          ...(isMixed
            ? { warning: '当前按 SVN 版本号区间过滤；如需按 Git 提交范围过滤，请先选择对应 Git 仓库' }
            : {}),
        },
      };
    }

    // Git SHA prefix mode (exact prefix match when single identical SHA; else commit-time window).
    const cleanFrom = fromNode.toLowerCase();
    const cleanTo = toNode.toLowerCase();
    if (cleanFrom && cleanTo && cleanFrom === cleanTo) {
      return {
        sql: 'LOWER(t.node) LIKE ?',
        params: [`${cleanFrom}%`],
        info: {
          mode: 'git',
          resolved: true,
          fromNode: fromNode || null,
          toNode: toNode || null,
        },
      };
    }

    const resolveJd = (prefix: string): number | null => {
      const repoClause = repoIds && repoIds.length > 0 ? ` AND t.repo_id IN (${repoIds.map(() => '?').join(', ')})` : '';
      const row = this.db
        .prepare(
          `SELECT julianday(${EFFECTIVE_TIME_SQL}) AS jd
           FROM task t
           WHERE LOWER(t.node) LIKE ?${repoClause}
           ORDER BY jd DESC
           LIMIT 1`
        )
        .get(`${prefix}%`, ...(repoIds ?? [])) as { jd: number | null } | undefined;
      return row?.jd ?? null;
    };

    const jdFrom = cleanFrom ? resolveJd(cleanFrom) : null;
    const jdTo = cleanTo ? resolveJd(cleanTo) : null;

    if ((cleanFrom && jdFrom === null) || (cleanTo && jdTo === null)) {
      return {
        sql: '1 = 0',
        params: [],
        info: {
          mode: hasSvn && hasGit ? 'mixed' : 'git',
          resolved: false,
          fromNode: fromNode || null,
          toNode: toNode || null,
          warning: '未找到匹配的已评审节点，请检查节点前缀或先选择对应仓库',
        },
      };
    }

    const isMixed = hasSvn && hasGit;
    if (jdFrom !== null && jdTo !== null) {
      const lo = Math.min(jdFrom, jdTo);
      const hi = Math.max(jdFrom, jdTo);
      return {
        sql: `(julianday(${EFFECTIVE_TIME_SQL}) BETWEEN ? AND ?)`,
        params: [lo, hi],
        info: {
          mode: isMixed ? 'mixed' : 'git',
          resolved: true,
          fromNode: fromNode || null,
          toNode: toNode || null,
          ...(isMixed
            ? { warning: '当前按所选 Git 节点提交时间区间过滤（建议先选择单仓以获得精确范围）' }
            : {}),
        },
      };
    }
    if (jdFrom !== null) {
      return {
        sql: `(julianday(${EFFECTIVE_TIME_SQL}) >= ?)`,
        params: [jdFrom],
        info: {
          mode: isMixed ? 'mixed' : 'git',
          resolved: true,
          fromNode: fromNode || null,
          toNode: null,
        },
      };
    }
    return {
      sql: `(julianday(${EFFECTIVE_TIME_SQL}) <= ?)`,
      params: [jdTo],
      info: {
        mode: isMixed ? 'mixed' : 'git',
        resolved: true,
        fromNode: null,
        toNode: toNode || null,
      },
    };
  }

  private detectRepoTypes(repoIds?: number[]): Set<string> {
    if (repoIds && repoIds.length > 0) {
      const ph = repoIds.map(() => '?').join(', ');
      const rows = this.db
        .prepare(`SELECT DISTINCT lower(type) AS t FROM repo WHERE id IN (${ph})`)
        .pluck()
        .all(...repoIds) as string[];
      return new Set(rows);
    }
    const rows = this.db
      .prepare('SELECT DISTINCT lower(type) AS t FROM repo')
      .pluck()
      .all() as string[];
    return new Set(rows);
  }
}

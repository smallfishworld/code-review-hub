import type Database from 'better-sqlite3';
import type { LogService } from '../logs/logService.js';
import { serializeAuditMeta } from './redact.js';

export type AuditModule =
  | 'auth'
  | 'user'
  | 'repo'
  | 'task'
  | 'verifier'
  | 'feedback'
  | 'share'
  | 'monitor'
  | 'memory'
  | 'provider'
  | 'engine'
  | 'mcp'
  | 'notification'
  | 'settings'
  | 'logs'
  | 'system';

export type AuditStatus = 'success' | 'failure' | 'denied';

export const AUDIT_MODULES: readonly AuditModule[] = [
  'auth',
  'user',
  'repo',
  'task',
  'verifier',
  'feedback',
  'share',
  'monitor',
  'memory',
  'provider',
  'engine',
  'mcp',
  'notification',
  'settings',
  'logs',
  'system',
] as const;

export const AUDIT_STATUSES: readonly AuditStatus[] = ['success', 'failure', 'denied'] as const;

export const AUDIT_RETENTION_SETTING_KEY = 'audit_retention_days';
export const DEFAULT_AUDIT_RETENTION_DAYS = 180;
export const MIN_AUDIT_RETENTION_DAYS = 30;
export const MAX_AUDIT_RETENTION_DAYS = 3650;

const ONE_DAY_MS = 86_400_000;

export class AuditError extends Error {
  constructor(
    message: string,
    public readonly statusCode = 400
  ) {
    super(message);
  }
}

export interface AuditEntryInput {
  userId?: number | null;
  username: string;
  module?: AuditModule;
  action: string;
  target?: string | null;
  targetType?: string | null;
  targetId?: string | null;
  status?: AuditStatus;
  detail?: string | null;
  ip?: string | null;
  userAgent?: string | null;
  httpMethod?: string | null;
  httpPath?: string | null;
  statusCode?: number | null;
  durationMs?: number | null;
  meta?: Record<string, unknown> | null;
}

export interface AuditLogRecord {
  id: number;
  userId: number | null;
  username: string;
  module: AuditModule;
  action: string;
  target: string | null;
  targetType: string | null;
  targetId: string | null;
  status: AuditStatus;
  detail: string | null;
  ip: string | null;
  userAgent: string | null;
  httpMethod: string | null;
  httpPath: string | null;
  statusCode: number | null;
  durationMs: number | null;
  meta: Record<string, unknown> | null;
  createdAt: string;
}

export interface AuditQueryFilters {
  module?: AuditModule;
  action?: string;
  username?: string;
  status?: AuditStatus;
  target?: string;
  q?: string;
  from?: string;
  to?: string;
  page?: number;
  pageSize?: number;
}

export interface AuditQueryResult {
  items: AuditLogRecord[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface AuditStatsDto {
  days: number;
  total: number;
  inRangeTotal: number;
  last24h: number;
  failures: number;
  denied: number;
  activeUsers: number;
  byModule: { module: string; count: number }[];
  topActors: { username: string; count: number }[];
}

export interface AuditRetentionConfig {
  retentionDays: number;
  minDays: number;
  maxDays: number;
}

export interface AuditPruneResult {
  deleted: number;
  retentionDays: number;
  cutoff: string;
}

export function inferAuditModule(action: string): AuditModule {
  const a = action.trim().toLowerCase();
  if (a.startsWith('auth.')) return 'auth';
  if (a.startsWith('user.') || a.startsWith('role.') || a.startsWith('registration.')) return 'user';
  if (a.startsWith('repo.')) return 'repo';
  if (a.startsWith('task.')) return 'task';
  if (a.startsWith('verifier.')) return 'verifier';
  if (a.startsWith('feedback.') || a.startsWith('issue.')) return 'feedback';
  if (a.startsWith('share.')) return 'share';
  if (a.startsWith('monitor.')) return 'monitor';
  if (a.startsWith('memory.')) return 'memory';
  if (a.startsWith('provider.')) return 'provider';
  if (a.startsWith('engine.')) return 'engine';
  if (a.startsWith('mcp.')) return 'mcp';
  if (a.startsWith('notification.')) return 'notification';
  if (a.startsWith('settings.') || a.startsWith('audit.')) return 'settings';
  if (a.startsWith('logs.')) return 'logs';
  return 'system';
}

function normalizeDateBound(raw: string | undefined, endOfDay: boolean): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return `${trimmed}T${endOfDay ? '23:59:59.999Z' : '00:00:00.000Z'}`;
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function parseMetaJson(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function mapRow(r: Record<string, unknown>): AuditLogRecord {
  const statusRaw = String(r.status ?? 'success');
  const status: AuditStatus =
    statusRaw === 'failure' || statusRaw === 'denied' ? statusRaw : 'success';
  const moduleRaw = String(r.module ?? 'system') as AuditModule;
  return {
    id: r.id as number,
    userId: (r.user_id as number | null) ?? null,
    username: r.username as string,
    module: AUDIT_MODULES.includes(moduleRaw) ? moduleRaw : inferAuditModule(String(r.action ?? '')),
    action: r.action as string,
    target: (r.target as string | null) ?? null,
    targetType: (r.target_type as string | null) ?? null,
    targetId: (r.target_id as string | null) ?? null,
    status,
    detail: (r.detail as string | null) ?? null,
    ip: (r.ip as string | null) ?? null,
    userAgent: (r.user_agent as string | null) ?? null,
    httpMethod: (r.http_method as string | null) ?? null,
    httpPath: (r.http_path as string | null) ?? null,
    statusCode: typeof r.status_code === 'number' ? r.status_code : null,
    durationMs: typeof r.duration_ms === 'number' ? r.duration_ms : null,
    meta: parseMetaJson(r.meta_json),
    createdAt: r.created_at as string,
  };
}

function buildWhereClause(filters: AuditQueryFilters): { where: string; params: unknown[] } {
  const clauses: string[] = [];
  const params: unknown[] = [];

  if (filters.module && AUDIT_MODULES.includes(filters.module)) {
    clauses.push('module = ?');
    params.push(filters.module);
  }
  if (filters.action?.trim()) {
    clauses.push("action LIKE ? ESCAPE '\\'");
    params.push(`%${escapeLike(filters.action.trim())}%`);
  }
  if (filters.username?.trim()) {
    clauses.push("username LIKE ? ESCAPE '\\'");
    params.push(`%${escapeLike(filters.username.trim())}%`);
  }
  if (filters.status && AUDIT_STATUSES.includes(filters.status)) {
    clauses.push('status = ?');
    params.push(filters.status);
  }
  if (filters.target?.trim()) {
    clauses.push("target LIKE ? ESCAPE '\\'");
    params.push(`%${escapeLike(filters.target.trim())}%`);
  }
  const fromIso = normalizeDateBound(filters.from, false);
  if (fromIso) {
    clauses.push('created_at >= ?');
    params.push(fromIso);
  }
  const toIso = normalizeDateBound(filters.to, true);
  if (toIso) {
    clauses.push('created_at <= ?');
    params.push(toIso);
  }
  if (filters.q?.trim()) {
    const like = `%${escapeLike(filters.q.trim())}%`;
    clauses.push(
      "(action LIKE ? ESCAPE '\\' OR COALESCE(target,'') LIKE ? ESCAPE '\\' OR COALESCE(detail,'') LIKE ? ESCAPE '\\' OR username LIKE ? ESCAPE '\\' OR COALESCE(http_path,'') LIKE ? ESCAPE '\\' OR COALESCE(meta_json,'') LIKE ? ESCAPE '\\')"
    );
    params.push(like, like, like, like, like, like);
  }

  return {
    where: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
    params,
  };
}

export interface AuditServiceOptions {
  /** Optional Phase 2 hook invoked after each persisted audit record. */
  onEvent?: (record: AuditLogRecord) => void;
}

export class AuditService {
  private pruneTimer: ReturnType<typeof setInterval> | null = null;
  private onEvent?: ((record: AuditLogRecord) => void) | null;

  constructor(
    private readonly db: Database.Database,
    opts: AuditServiceOptions = {}
  ) {
    this.onEvent = opts.onEvent ?? null;
  }

  setEventListener(listener: ((record: AuditLogRecord) => void) | null): void {
    this.onEvent = listener;
  }

  log(entry: AuditEntryInput): void {
    try {
      const mod = entry.module ?? inferAuditModule(entry.action);
      const status: AuditStatus = entry.status ?? 'success';
      const detail = entry.detail ? entry.detail.slice(0, 500) : null;
      const userAgent = entry.userAgent ? entry.userAgent.slice(0, 240) : null;
      const metaJson = serializeAuditMeta(entry.meta);
      const durationMs =
        typeof entry.durationMs === 'number' && Number.isFinite(entry.durationMs)
          ? Math.max(0, Math.round(entry.durationMs))
          : null;
      const statusCode =
        typeof entry.statusCode === 'number' && Number.isFinite(entry.statusCode)
          ? Math.floor(entry.statusCode)
          : null;

      const info = this.db
        .prepare(
          `INSERT INTO audit_log (
            user_id, username, module, action, target, target_type, target_id,
            status, detail, ip, user_agent, http_method, http_path, status_code,
            duration_ms, meta_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          entry.userId ?? null,
          entry.username || 'anonymous',
          mod,
          entry.action,
          entry.target ?? null,
          entry.targetType ?? null,
          entry.targetId ?? null,
          status,
          detail,
          entry.ip ?? null,
          userAgent,
          entry.httpMethod ?? null,
          entry.httpPath ?? null,
          statusCode,
          durationMs,
          metaJson
        );

      if (this.onEvent) {
        try {
          const row = this.db
            .prepare('SELECT * FROM audit_log WHERE id = ?')
            .get(Number(info.lastInsertRowid)) as Record<string, unknown> | undefined;
          if (row) this.onEvent(mapRow(row));
        } catch {
          // Never let alert hooks break audit persistence or business operations.
        }
      }
    } catch {
      // Audit failures must never break business operations.
    }
  }

  /** Backward-compatible list helper used by GET /api/admin/audit-logs. */
  list(limit = 100): AuditLogRecord[] {
    const parsed = Number.isFinite(limit) ? Math.floor(limit) : 100;
    const safeLimit = Math.min(Math.max(parsed, 1), 500);
    const rows = this.db
      .prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?')
      .all(safeLimit) as Record<string, unknown>[];
    return rows.map(mapRow);
  }

  query(filters: AuditQueryFilters = {}): AuditQueryResult {
    const pageRaw = Number.isFinite(filters.page) ? Math.floor(filters.page!) : 1;
    const sizeRaw = Number.isFinite(filters.pageSize) ? Math.floor(filters.pageSize!) : 50;
    const page = Math.max(1, pageRaw);
    const pageSize = Math.min(Math.max(sizeRaw, 1), 200);
    const offset = (page - 1) * pageSize;

    const { where, params } = buildWhereClause(filters);
    const total = Number(
      this.db.prepare(`SELECT COUNT(*) FROM audit_log ${where}`).pluck().get(...params) ?? 0
    );
    const rows = this.db
      .prepare(`SELECT * FROM audit_log ${where} ORDER BY id DESC LIMIT ? OFFSET ?`)
      .all(...params, pageSize, offset) as Record<string, unknown>[];

    return {
      items: rows.map(mapRow),
      total,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    };
  }

  exportRows(filters: AuditQueryFilters = {}, maxRows = 5000): AuditLogRecord[] {
    const safeLimit = Math.min(Math.max(Math.floor(maxRows) || 5000, 1), 10_000);
    const { where, params } = buildWhereClause(filters);
    const rows = this.db
      .prepare(`SELECT * FROM audit_log ${where} ORDER BY id DESC LIMIT ?`)
      .all(...params, safeLimit) as Record<string, unknown>[];
    return rows.map(mapRow);
  }

  stats(days = 7): AuditStatsDto {
    const safeDays = Math.min(Math.max(Number.isFinite(days) ? Math.floor(days) : 7, 1), 365);
    const sinceIso = new Date(Date.now() - safeDays * ONE_DAY_MS).toISOString();
    const last24hIso = new Date(Date.now() - ONE_DAY_MS).toISOString();

    const total = Number(this.db.prepare('SELECT COUNT(*) FROM audit_log').pluck().get() ?? 0);
    const last24h = Number(
      this.db.prepare('SELECT COUNT(*) FROM audit_log WHERE created_at >= ?').pluck().get(last24hIso) ?? 0
    );

    const summary = this.db
      .prepare(
        `SELECT
           COUNT(*) AS in_range_total,
           SUM(CASE WHEN status = 'failure' THEN 1 ELSE 0 END) AS failures,
           SUM(CASE WHEN status = 'denied' THEN 1 ELSE 0 END) AS denied,
           COUNT(DISTINCT username) AS active_users
         FROM audit_log
         WHERE created_at >= ?`
      )
      .get(sinceIso) as {
      in_range_total: number | null;
      failures: number | null;
      denied: number | null;
      active_users: number | null;
    };

    const byModule = this.db
      .prepare(
        `SELECT module, COUNT(*) AS count
         FROM audit_log
         WHERE created_at >= ?
         GROUP BY module
         ORDER BY count DESC`
      )
      .all(sinceIso) as { module: string; count: number }[];

    const topActors = this.db
      .prepare(
        `SELECT username, COUNT(*) AS count
         FROM audit_log
         WHERE created_at >= ?
         GROUP BY username
         ORDER BY count DESC
         LIMIT 5`
      )
      .all(sinceIso) as { username: string; count: number }[];

    return {
      days: safeDays,
      total,
      inRangeTotal: Number(summary?.in_range_total ?? 0),
      last24h,
      failures: Number(summary?.failures ?? 0),
      denied: Number(summary?.denied ?? 0),
      activeUsers: Number(summary?.active_users ?? 0),
      byModule,
      topActors,
    };
  }

  getRetentionConfig(): AuditRetentionConfig {
    const row = this.db
      .prepare('SELECT value FROM setting WHERE key = ?')
      .get(AUDIT_RETENTION_SETTING_KEY) as { value: string } | undefined;
    const parsed = row ? Number(row.value) : NaN;
    const retentionDays =
      Number.isSafeInteger(parsed) &&
      parsed >= MIN_AUDIT_RETENTION_DAYS &&
      parsed <= MAX_AUDIT_RETENTION_DAYS
        ? parsed
        : DEFAULT_AUDIT_RETENTION_DAYS;
    return {
      retentionDays,
      minDays: MIN_AUDIT_RETENTION_DAYS,
      maxDays: MAX_AUDIT_RETENTION_DAYS,
    };
  }

  setRetentionDays(rawDays: unknown): AuditRetentionConfig {
    const days = typeof rawDays === 'number' ? rawDays : Number(rawDays);
    if (
      !Number.isSafeInteger(days) ||
      days < MIN_AUDIT_RETENTION_DAYS ||
      days > MAX_AUDIT_RETENTION_DAYS
    ) {
      throw new AuditError(
        `审计日志保留天数必须是 ${MIN_AUDIT_RETENTION_DAYS} 至 ${MAX_AUDIT_RETENTION_DAYS} 之间的整数`,
        400
      );
    }
    this.db
      .prepare(
        `INSERT INTO setting (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      )
      .run(AUDIT_RETENTION_SETTING_KEY, String(days));
    return this.getRetentionConfig();
  }

  pruneExpired(actor?: { userId?: number | null; username: string; ip?: string | null }): AuditPruneResult {
    const { retentionDays } = this.getRetentionConfig();
    const cutoff = new Date(Date.now() - retentionDays * ONE_DAY_MS).toISOString();
    const info = this.db.prepare('DELETE FROM audit_log WHERE created_at < ?').run(cutoff);
    const deleted = info.changes;
    if (deleted > 0) {
      this.log({
        userId: actor?.userId ?? null,
        username: actor?.username ?? 'system',
        module: 'system',
        action: 'system.audit_prune',
        target: 'audit_log',
        targetType: 'audit_log',
        status: 'success',
        detail: `已清理 ${deleted} 条超过 ${retentionDays} 天的历史审计日志`,
        ip: actor?.ip ?? null,
        meta: { deleted, retentionDays, cutoff },
      });
    }
    return { deleted, retentionDays, cutoff };
  }

  startRetentionTimer(logs?: LogService): void {
    this.stopRetentionTimer();
    const run = () => {
      try {
        const res = this.pruneExpired();
        if (res.deleted > 0) {
          logs?.info('server', `审计日志自动清理完成：删除 ${res.deleted} 条（保留 ${res.retentionDays} 天）`);
        }
      } catch (err) {
        logs?.warn(
          'server',
          `审计日志自动清理失败: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    };
    run();
    this.pruneTimer = setInterval(run, ONE_DAY_MS);
    this.pruneTimer.unref?.();
  }

  stopRetentionTimer(): void {
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
  }
}

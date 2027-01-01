import type { FastifyInstance } from 'fastify';
import {
  DEFAULT_AUDIT_ALERT_CONFIG,
  type AuditAlertConfig,
  type AuditAlertDispatcher,
} from './auditAlerts.js';
import {
  AUDIT_MODULES,
  AUDIT_STATUSES,
  AuditError,
  type AuditLogRecord,
  type AuditModule,
  type AuditQueryFilters,
  type AuditService,
  type AuditStatus,
} from './auditService.js';

const MODULE_SET = new Set<string>(AUDIT_MODULES);
const STATUS_SET = new Set<string>(AUDIT_STATUSES);

function csvCell(value: unknown): string {
  const raw = value === null || value === undefined ? '' : String(value);
  // Neutralize spreadsheet formula injection while keeping normal negative numbers clean.
  const neutralized = /^[=+\-@\t\r]/.test(raw) && !/^-\d+(?:\.\d+)?$/.test(raw) ? `'${raw}` : raw;
  return `"${neutralized.replace(/"/g, '""')}"`;
}

function formatExportTimestamp(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
}

function parseFilters(query: Record<string, unknown>): AuditQueryFilters {
  const mod = typeof query.module === 'string' && MODULE_SET.has(query.module)
    ? (query.module as AuditModule)
    : undefined;
  const status = typeof query.status === 'string' && STATUS_SET.has(query.status)
    ? (query.status as AuditStatus)
    : undefined;
  const pageRaw = typeof query.page === 'string' && /^\d+$/.test(query.page) ? Number(query.page) : undefined;
  const pageSizeRaw =
    typeof query.pageSize === 'string' && /^\d+$/.test(query.pageSize) ? Number(query.pageSize) : undefined;

  return {
    ...(mod ? { module: mod } : {}),
    ...(status ? { status } : {}),
    ...(typeof query.action === 'string' && query.action.trim() ? { action: query.action.trim() } : {}),
    ...(typeof query.username === 'string' && query.username.trim() ? { username: query.username.trim() } : {}),
    ...(typeof query.target === 'string' && query.target.trim() ? { target: query.target.trim() } : {}),
    ...(typeof query.q === 'string' && query.q.trim() ? { q: query.q.trim() } : {}),
    ...(typeof query.from === 'string' && query.from.trim() ? { from: query.from.trim() } : {}),
    ...(typeof query.to === 'string' && query.to.trim() ? { to: query.to.trim() } : {}),
    ...(pageRaw ? { page: pageRaw } : {}),
    ...(pageSizeRaw ? { pageSize: pageSizeRaw } : {}),
  };
}

function toCsv(rows: AuditLogRecord[]): string {
  const header = [
    'ID',
    '时间',
    '操作人',
    '模块',
    '动作',
    '结果',
    '目标',
    '目标类型',
    '目标ID',
    '详情',
    'HTTP方法',
    'HTTP路径',
    '状态码',
    '耗时(ms)',
    'IP',
    'User-Agent',
    '元数据(JSON)',
  ].map(csvCell).join(',');

  const body = rows.map((r) =>
    [
      r.id,
      r.createdAt,
      r.username,
      r.module,
      r.action,
      r.status,
      r.target ?? '',
      r.targetType ?? '',
      r.targetId ?? '',
      r.detail ?? '',
      r.httpMethod ?? '',
      r.httpPath ?? '',
      r.statusCode ?? '',
      r.durationMs ?? '',
      r.ip ?? '',
      r.userAgent ?? '',
      r.meta ? JSON.stringify(r.meta) : '',
    ].map(csvCell).join(',')
  );

  return `\uFEFF${[header, ...body].join('\r\n')}\r\n`;
}

function toJsonl(rows: AuditLogRecord[]): string {
  return rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length > 0 ? '\n' : '');
}

/**
 * Audit log query, stats, export, and retention settings API.
 * All endpoints are gated to `user:manage` in `server/src/auth/permissions.ts`.
 */
export function buildAuditRoutes(
  audit: AuditService,
  opts: { alerts?: AuditAlertDispatcher } = {}
): { register: (app: FastifyInstance) => void } {
  const alertsConfig = () =>
    opts.alerts?.getConfig() ?? {
      ...DEFAULT_AUDIT_ALERT_CONFIG,
      rules: [...DEFAULT_AUDIT_ALERT_CONFIG.rules],
    };

  const register = (app: FastifyInstance) => {
    app.get('/api/audit-logs', async (req) => {
      const filters = parseFilters((req.query ?? {}) as Record<string, unknown>);
      return audit.query(filters);
    });

    app.get('/api/audit-logs/stats', async (req) => {
      const q = (req.query ?? {}) as { days?: string };
      const days = q.days && /^\d+$/.test(q.days) ? Number(q.days) : 7;
      return audit.stats(days);
    });

    app.get('/api/audit-logs/export', async (req, reply) => {
      const query = (req.query ?? {}) as Record<string, unknown>;
      const format = query.format === 'jsonl' ? 'jsonl' : 'csv';
      const filters = parseFilters(query);
      const rows = audit.exportRows(filters, 5000);
      const stamp = formatExportTimestamp();
      const actor = req.authUser;

      req.auditMeta = { skip: true };
      audit.log({
        userId: actor?.id ?? null,
        username: actor?.username ?? 'anonymous',
        module: 'settings',
        action: 'audit.export',
        target: 'audit_log',
        targetType: 'audit_log',
        status: 'success',
        detail: `导出 ${rows.length} 条审计日志（${format.toUpperCase()}）`,
        ip: req.ip || null,
        userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null,
        httpMethod: 'GET',
        httpPath: '/api/audit-logs/export',
        statusCode: 200,
        meta: { format, count: rows.length, filters },
      });

      if (format === 'jsonl') {
        return reply
          .header('Content-Type', 'application/x-ndjson; charset=utf-8')
          .header('Content-Disposition', `attachment; filename="crh-audit-logs-${stamp}.jsonl"`)
          .send(toJsonl(rows));
      }
      return reply
        .header('Content-Type', 'text/csv; charset=utf-8')
        .header('Content-Disposition', `attachment; filename="crh-audit-logs-${stamp}.csv"`)
        .send(toCsv(rows));
    });

    app.get('/api/audit-logs/settings', async () => ({
      ...audit.getRetentionConfig(),
      alerts: alertsConfig(),
    }));

    app.put('/api/audit-logs/settings', async (req, reply) => {
      const body = (req.body ?? {}) as {
        retentionDays?: unknown;
        alerts?: Partial<AuditAlertConfig>;
      };
      try {
        const details: string[] = [];
        const meta: Record<string, unknown> = {};
        if (body.retentionDays !== undefined) {
          const updated = audit.setRetentionDays(body.retentionDays);
          details.push(`保留天数=${updated.retentionDays}天`);
          meta.retentionDays = updated.retentionDays;
        }
        if (body.alerts !== undefined && opts.alerts) {
          const savedAlerts = opts.alerts.saveConfig(body.alerts);
          details.push(
            savedAlerts.enabled
              ? `高危告警已启用（${savedAlerts.rules.length}条规则，阈值${savedAlerts.loginFailThreshold}，冷却${savedAlerts.cooldownSeconds}s）`
              : '高危告警已停用'
          );
          meta.alerts = savedAlerts;
        }
        req.auditMeta = {
          target: 'setting:audit_config',
          targetType: 'setting',
          targetId: 'audit_config',
          detail: details.length > 0 ? details.join('；') : '更新审计设置',
          meta,
        };
        return {
          ...audit.getRetentionConfig(),
          alerts: alertsConfig(),
        };
      } catch (err) {
        if (err instanceof AuditError) {
          return reply.code(err.statusCode).send({ message: err.message });
        }
        throw err;
      }
    });

    app.post('/api/audit-logs/alerts/test', async (req, reply) => {
      if (!opts.alerts) {
        return reply.code(503).send({ message: '审计告警调度器未启用' });
      }
      const actor = req.authUser;
      const result = await opts.alerts.sendTestAlert({
        username: actor?.username ?? 'admin',
        ip: req.ip || null,
      });
      req.auditMeta = {
        module: 'settings',
        action: 'audit.alert_test',
        target: 'audit_alert',
        targetType: 'audit_alert',
        detail:
          result.channelCount === 0
            ? '触发测试告警（当前无已启用的通知渠道）'
            : `触发测试告警：成功 ${result.sent} / 失败 ${result.failed}`,
        meta: { ...result },
      };
      return result;
    });

    app.post('/api/audit-logs/prune', async (req) => {
      const actor = req.authUser;
      const res = audit.pruneExpired({
        userId: actor?.id ?? null,
        username: actor?.username ?? 'system',
        ip: req.ip || null,
      });
      if (res.deleted > 0) {
        // pruneExpired already wrote the structured system.audit_prune entry.
        req.auditMeta = { skip: true };
      } else {
        req.auditMeta = {
          module: 'system',
          action: 'system.audit_prune',
          target: 'audit_log',
          detail: `执行过期清理（保留 ${res.retentionDays} 天），无过期记录`,
          meta: { ...res },
        };
      }
      return res;
    });
  };

  return { register };
}

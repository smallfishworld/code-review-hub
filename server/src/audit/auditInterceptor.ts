import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuditModule, AuditService, AuditStatus } from './auditService.js';
import { redactAuditData } from './redact.js';

export interface RequestAuditMeta {
  module?: AuditModule;
  action?: string;
  target?: string | null;
  targetType?: string | null;
  targetId?: string | null;
  detail?: string | null;
  meta?: Record<string, unknown>;
  skip?: boolean;
}

declare module 'fastify' {
  interface FastifyRequest {
    auditStartMs?: number;
    auditMeta?: RequestAuditMeta;
  }
}

export interface AuditRouteRule {
  method: 'POST' | 'PUT' | 'DELETE' | 'PATCH' | '*';
  pattern: RegExp;
  module: AuditModule;
  action: string;
  targetType?: string;
  /** Route handler already writes a rich audit row on success (skip auto-log when status < 400). */
  explicitOnSuccess?: boolean;
  /** Skip auto-log even when the handler returns 403 (e.g. login already records auth.login_failed). */
  skipOnDenied?: boolean;
  /** Read-only probe or internal endpoint that should never be auto-logged on success. */
  skip?: boolean;
}

/**
 * Complete write-route coverage map kept in sync with `server/src/auth/permissions.ts`.
 * A unit test verifies every non-GET route in ROUTE_RULES matches an entry here.
 */
export const AUDIT_ROUTE_RULES: AuditRouteRule[] = [
  // --- Auth & self account ---
  { method: 'POST', pattern: /^\/api\/auth\/login$/, module: 'auth', action: 'auth.login', skip: true, skipOnDenied: true },
  { method: 'POST', pattern: /^\/api\/auth\/register$/, module: 'auth', action: 'registration.submit', explicitOnSuccess: true },
  { method: 'POST', pattern: /^\/api\/auth\/logout$/, module: 'auth', action: 'auth.logout', targetType: 'session' },
  { method: 'POST', pattern: /^\/api\/auth\/password$/, module: 'auth', action: 'auth.password_change', explicitOnSuccess: true },
  { method: 'PUT', pattern: /^\/api\/me$/, module: 'user', action: 'user.self_update', targetType: 'user' },
  { method: 'POST', pattern: /^\/api\/me\/password$/, module: 'auth', action: 'auth.password_change', explicitOnSuccess: true },

  // --- System dependencies ---
  { method: 'POST', pattern: /^\/api\/deps\/check$/, module: 'settings', action: 'settings.dep_check', skip: true },
  { method: 'POST', pattern: /^\/api\/deps\/[^/]+\/repair$/, module: 'settings', action: 'settings.dep_repair', targetType: 'dependency' },

  // --- Repos ---
  { method: 'POST', pattern: /^\/api\/repos$/, module: 'repo', action: 'repo.create', targetType: 'repo' },
  { method: 'PUT', pattern: /^\/api\/repos\/[^/]+$/, module: 'repo', action: 'repo.update', targetType: 'repo' },
  { method: 'DELETE', pattern: /^\/api\/repos\/[^/]+$/, module: 'repo', action: 'repo.delete', targetType: 'repo' },
  { method: 'POST', pattern: /^\/api\/repos\/[^/]+\/init$/, module: 'repo', action: 'repo.init', targetType: 'repo' },

  // --- Review trigger & tasks ---
  { method: 'POST', pattern: /^\/api\/repos\/[^/]+\/review$/, module: 'task', action: 'task.trigger', targetType: 'repo' },
  { method: 'POST', pattern: /^\/api\/repos\/[^/]+\/review-range$/, module: 'task', action: 'task.trigger_range', targetType: 'repo' },
  { method: 'POST', pattern: /^\/api\/tasks\/[^/]+\/cancel$/, module: 'task', action: 'task.cancel', targetType: 'task' },
  { method: 'POST', pattern: /^\/api\/tasks\/[^/]+\/retry$/, module: 'task', action: 'task.retry', targetType: 'task' },
  { method: 'POST', pattern: /^\/api\/tasks\/[^/]+\/reverify$/, module: 'verifier', action: 'verifier.reverify', targetType: 'task' },

  // --- Feedback & share ---
  { method: 'POST', pattern: /^\/api\/tasks\/[^/]+\/issues\/[^/]+\/restore$/, module: 'feedback', action: 'feedback.issue_restore', targetType: 'issue' },
  { method: 'POST', pattern: /^\/api\/tasks\/[^/]+\/feedback$/, module: 'feedback', action: 'feedback.create', targetType: 'task' },
  { method: 'DELETE', pattern: /^\/api\/tasks\/[^/]+\/feedback\/[^/]+$/, module: 'feedback', action: 'feedback.delete', targetType: 'feedback' },
  { method: 'POST', pattern: /^\/api\/tasks\/[^/]+\/share$/, module: 'share', action: 'share.create', targetType: 'task' },
  { method: 'POST', pattern: /^\/api\/tasks\/[^/]+\/share\/rotate$/, module: 'share', action: 'share.rotate', targetType: 'task' },
  { method: 'DELETE', pattern: /^\/api\/tasks\/[^/]+\/share$/, module: 'share', action: 'share.revoke', targetType: 'task' },
  { method: 'POST', pattern: /^\/api\/share\/[^/]+\/feedback$/, module: 'share', action: 'share.feedback_create', targetType: 'share' },
  { method: 'DELETE', pattern: /^\/api\/share\/[^/]+\/feedback\/[^/]+$/, module: 'share', action: 'share.feedback_delete', targetType: 'share' },

  // --- Monitor ---
  { method: 'PUT', pattern: /^\/api\/monitor\/rules\/[^/]+$/, module: 'monitor', action: 'monitor.rule_update', targetType: 'repo' },
  { method: 'POST', pattern: /^\/api\/monitor\/rules\/[^/]+\/enable$/, module: 'monitor', action: 'monitor.rule_enable', targetType: 'repo' },
  { method: 'POST', pattern: /^\/api\/monitor\/rules\/[^/]+\/disable$/, module: 'monitor', action: 'monitor.rule_disable', targetType: 'repo' },
  { method: 'POST', pattern: /^\/api\/monitor\/rules\/[^/]+\/poll$/, module: 'monitor', action: 'monitor.poll', targetType: 'repo' },

  // --- Project memory ---
  { method: 'POST', pattern: /^\/api\/repos\/[^/]+\/memory\/wiki$/, module: 'memory', action: 'memory.wiki_create', targetType: 'wiki' },
  { method: 'PUT', pattern: /^\/api\/repos\/[^/]+\/memory\/wiki\/[^/]+$/, module: 'memory', action: 'memory.wiki_update', targetType: 'wiki' },
  { method: 'DELETE', pattern: /^\/api\/repos\/[^/]+\/memory\/wiki\/[^/]+$/, module: 'memory', action: 'memory.wiki_delete', targetType: 'wiki' },
  { method: 'POST', pattern: /^\/api\/repos\/[^/]+\/memory\/gc$/, module: 'memory', action: 'memory.gc', targetType: 'repo' },
  { method: 'POST', pattern: /^\/api\/repos\/[^/]+\/memory\/consolidate$/, module: 'memory', action: 'memory.consolidate', targetType: 'repo' },
  { method: 'POST', pattern: /^\/api\/repos\/[^/]+\/memory\/batch$/, module: 'memory', action: 'memory.batch', targetType: 'repo' },
  { method: 'POST', pattern: /^\/api\/repos\/[^/]+\/memory\/reload$/, module: 'memory', action: 'memory.reload', targetType: 'repo' },
  { method: 'POST', pattern: /^\/api\/repos\/[^/]+\/memory\/profile$/, module: 'memory', action: 'memory.profile', targetType: 'repo' },
  { method: 'POST', pattern: /^\/api\/repos\/[^/]+\/memory$/, module: 'memory', action: 'memory.create', targetType: 'memory' },
  { method: 'PUT', pattern: /^\/api\/repos\/[^/]+\/memory\/[^/]+$/, module: 'memory', action: 'memory.update', targetType: 'memory' },
  { method: 'DELETE', pattern: /^\/api\/repos\/[^/]+\/memory\/[^/]+$/, module: 'memory', action: 'memory.delete', targetType: 'memory' },

  // --- Providers ---
  { method: 'POST', pattern: /^\/api\/providers$/, module: 'provider', action: 'provider.create', targetType: 'provider' },
  { method: 'PUT', pattern: /^\/api\/providers\/[^/]+$/, module: 'provider', action: 'provider.update', targetType: 'provider' },
  { method: 'DELETE', pattern: /^\/api\/providers\/[^/]+$/, module: 'provider', action: 'provider.delete', targetType: 'provider' },
  { method: 'POST', pattern: /^\/api\/providers\/[^/]+\/default$/, module: 'provider', action: 'provider.set_default', targetType: 'provider' },
  { method: 'POST', pattern: /^\/api\/providers\/[^/]+\/test$/, module: 'provider', action: 'provider.test', targetType: 'provider' },

  // --- Engines ---
  { method: 'POST', pattern: /^\/api\/engines$/, module: 'engine', action: 'engine.create', targetType: 'engine' },
  { method: 'PUT', pattern: /^\/api\/engines\/[^/]+$/, module: 'engine', action: 'engine.update', targetType: 'engine' },
  { method: 'DELETE', pattern: /^\/api\/engines\/[^/]+$/, module: 'engine', action: 'engine.delete', targetType: 'engine' },
  { method: 'POST', pattern: /^\/api\/engines\/[^/]+\/default$/, module: 'engine', action: 'engine.set_default', targetType: 'engine' },
  { method: 'POST', pattern: /^\/api\/engines\/[^/]+\/test$/, module: 'engine', action: 'engine.test', targetType: 'engine' },

  // --- MCP servers ---
  { method: 'POST', pattern: /^\/api\/mcp-servers$/, module: 'mcp', action: 'mcp.create', targetType: 'mcp' },
  { method: 'PUT', pattern: /^\/api\/mcp-servers\/[^/]+$/, module: 'mcp', action: 'mcp.update', targetType: 'mcp' },
  { method: 'DELETE', pattern: /^\/api\/mcp-servers\/[^/]+$/, module: 'mcp', action: 'mcp.delete', targetType: 'mcp' },
  { method: 'POST', pattern: /^\/api\/mcp-servers\/[^/]+\/test$/, module: 'mcp', action: 'mcp.test', targetType: 'mcp' },

  // --- Notifications ---
  { method: 'POST', pattern: /^\/api\/notifications\/channels$/, module: 'notification', action: 'notification.channel_create', targetType: 'channel' },
  { method: 'PUT', pattern: /^\/api\/notifications\/channels\/[^/]+$/, module: 'notification', action: 'notification.channel_update', targetType: 'channel' },
  { method: 'DELETE', pattern: /^\/api\/notifications\/channels\/[^/]+$/, module: 'notification', action: 'notification.channel_delete', targetType: 'channel' },
  { method: 'POST', pattern: /^\/api\/notifications\/channels\/[^/]+\/enable$/, module: 'notification', action: 'notification.channel_enable', targetType: 'channel' },
  { method: 'POST', pattern: /^\/api\/notifications\/channels\/[^/]+\/disable$/, module: 'notification', action: 'notification.channel_disable', targetType: 'channel' },
  { method: 'POST', pattern: /^\/api\/notifications\/channels\/[^/]+\/test$/, module: 'notification', action: 'notification.channel_test', targetType: 'channel' },
  { method: 'POST', pattern: /^\/api\/notifications\/push$/, module: 'notification', action: 'notification.push', targetType: 'task' },
  { method: 'PUT', pattern: /^\/api\/notifications\/trigger$/, module: 'notification', action: 'notification.trigger_update', targetType: 'setting' },
  { method: 'PUT', pattern: /^\/api\/notifications\/failure-policy$/, module: 'notification', action: 'notification.failure_policy_update', targetType: 'setting' },

  // --- Logs ---
  { method: 'POST', pattern: /^\/api\/logs\/level$/, module: 'logs', action: 'logs.level_update', targetType: 'setting' },

  // --- Verifier & settings ---
  { method: 'PUT', pattern: /^\/api\/settings\/verifier$/, module: 'verifier', action: 'verifier.config_update', targetType: 'setting' },
  { method: 'PUT', pattern: /^\/api\/admin\/settings\/base-url$/, module: 'settings', action: 'settings.base_url_update', targetType: 'setting' },
  { method: 'PUT', pattern: /^\/api\/admin\/settings\/registration$/, module: 'settings', action: 'settings.registration_toggle', explicitOnSuccess: true },

  // --- Audit management ---
  { method: 'PUT', pattern: /^\/api\/audit-logs\/settings$/, module: 'settings', action: 'settings.audit_retention_update', targetType: 'setting' },
  { method: 'POST', pattern: /^\/api\/audit-logs\/prune$/, module: 'system', action: 'system.audit_prune', targetType: 'audit_log' },
  { method: 'POST', pattern: /^\/api\/audit-logs\/alerts\/test$/, module: 'settings', action: 'audit.alert_test', targetType: 'audit_alert' },

  // --- Admin users/roles/registrations wildcard ---
  { method: '*', pattern: /^\/api\/admin(\/|$)/, module: 'user', action: 'user.admin_action', explicitOnSuccess: true },
];

export function matchAuditRoute(method: string, urlPath: string): AuditRouteRule | null {
  const m = method.toUpperCase();
  const path = urlPath.split('?')[0];
  for (const rule of AUDIT_ROUTE_RULES) {
    if ((rule.method === '*' || rule.method === m) && rule.pattern.test(path)) {
      return rule;
    }
  }
  return null;
}

function maskToken(token: string): string {
  return token.length > 8 ? `${token.slice(0, 6)}…` : 'token';
}

function extractTargetId(req: FastifyRequest): string | null {
  const params = (req.params ?? {}) as Record<string, unknown>;
  for (const key of ['issueId', 'entryId', 'wikiId', 'fid', 'id', 'command']) {
    const val = params[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
    if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  }
  if (typeof params.token === 'string' && params.token.trim()) {
    return maskToken(params.token.trim());
  }
  return null;
}

function extractConciseDetail(
  body: unknown,
  statusCode: number
): string | null {
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const rec = body as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of ['name', 'verdict', 'level', 'mode', 'node', 'retentionDays', 'value', 'enabled', 'status']) {
      const val = rec[key];
      if (val === undefined || val === null || val === '') continue;
      if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
        const str = String(val);
        parts.push(`${key}=${str.length > 60 ? `${str.slice(0, 60)}…` : str}`);
      }
      if (parts.length >= 4) break;
    }
    if (parts.length > 0) {
      return statusCode >= 400 ? `失败（HTTP ${statusCode}）· ${parts.join(', ')}` : parts.join(', ');
    }
  }
  return statusCode >= 400 ? `请求失败（HTTP ${statusCode}）` : null;
}

function sanitizeParams(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length === 0) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of entries) {
    out[k] = k === 'token' && typeof v === 'string' ? maskToken(v) : v;
  }
  return out;
}

/**
 * Registers global Fastify hooks that record structured audit trails for
 * write operations and 403 permission denials without modifying route handlers.
 */
export function registerAuditInterceptor(app: FastifyInstance, audit: AuditService): void {
  app.addHook('onRequest', async (req) => {
    req.auditStartMs = Date.now();
  });

  app.addHook('onResponse', async (req, reply) => {
    const path = req.url.split('?')[0];
    if (!path.startsWith('/api/')) return;
    if (req.auditMeta?.skip) return;

    const method = req.method.toUpperCase();
    const statusCode = reply.statusCode;
    const rule = matchAuditRoute(method, path);
    const durationMs = req.auditStartMs ? Math.max(0, Date.now() - req.auditStartMs) : null;
    const ip = req.ip || null;
    const userAgent = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null;
    const actor = req.authUser;
    const username = actor?.username ?? 'anonymous';

    if (statusCode === 403) {
      if (rule?.skipOnDenied) return;
      audit.log({
        userId: actor?.id ?? null,
        username,
        module: req.auditMeta?.module ?? rule?.module ?? 'auth',
        action: req.auditMeta?.action ?? rule?.action ?? 'auth.access_denied',
        target: req.auditMeta?.target ?? `${method} ${path}`,
        targetType: req.auditMeta?.targetType ?? rule?.targetType ?? 'route',
        targetId: req.auditMeta?.targetId ?? extractTargetId(req),
        status: 'denied',
        detail: req.auditMeta?.detail ?? '权限不足或访问被拒绝',
        ip,
        userAgent,
        httpMethod: method,
        httpPath: path,
        statusCode,
        durationMs,
        meta: req.auditMeta?.meta ?? undefined,
      });
      return;
    }

    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return;
    if (!rule || rule.skip) return;
    if (rule.explicitOnSuccess && statusCode < 400) return;

    const status: AuditStatus = statusCode >= 400 ? 'failure' : 'success';
    const targetType = req.auditMeta?.targetType ?? rule.targetType ?? null;
    const targetId = req.auditMeta?.targetId ?? extractTargetId(req);
    const target =
      req.auditMeta?.target ??
      (targetType && targetId ? `${targetType}:${targetId}` : path);

    const safeParams = sanitizeParams(req.params);
    const safeBody =
      req.body && typeof req.body === 'object' ? redactAuditData(req.body) : undefined;
    const metaPayload: Record<string, unknown> = {
      ...(safeParams ? { params: safeParams } : {}),
      ...(safeBody !== undefined ? { body: safeBody } : {}),
      ...(req.auditMeta?.meta ?? {}),
    };

    audit.log({
      userId: actor?.id ?? null,
      username,
      module: req.auditMeta?.module ?? rule.module,
      action: req.auditMeta?.action ?? rule.action,
      target,
      targetType,
      targetId,
      status,
      detail: req.auditMeta?.detail ?? extractConciseDetail(req.body, statusCode),
      ip,
      userAgent,
      httpMethod: method,
      httpPath: path,
      statusCode,
      durationMs,
      meta: Object.keys(metaPayload).length > 0 ? metaPayload : null,
    });
  });
}

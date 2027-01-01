import Fastify from 'fastify';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../db/database.js';
import { buildAuthRoutes } from '../auth/authRoutes.js';
import { listWriteRouteRules } from '../auth/permissions.js';
import { SettingsService } from '../settings/settingsService.js';
import { buildSettingsRoutes } from '../settings/settingsRoutes.js';
import { LogService } from '../logs/logService.js';
import { buildLogRoutes } from '../logs/logRoutes.js';
import { matchAuditRoute, registerAuditInterceptor } from './auditInterceptor.js';
import { buildAuditRoutes } from './auditRoutes.js';
import { AuditAlertDispatcher, type AuditAlertPayload } from './auditAlerts.js';
import { AuditService, type AuditLogRecord } from './auditService.js';
import { MAX_AUDIT_META_BYTES, REDACTED, redactAuditData, serializeAuditMeta } from './redact.js';
import { SecretStore } from '../crypto/secrets.js';
import { CredentialService } from '../crypto/credentialService.js';
import { ChannelService } from '../notifications/channelService.js';
import { NotificationSender } from '../notifications/notificationSender.js';
import { ReportService } from '../tasks/reportService.js';

let dir: string;
let db: Database.Database;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'crh-audit-'));
  db = openDatabase({ dataDir: dir });
});

afterEach(() => {
  db?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('audit redaction', () => {
  it('recursively redacts sensitive keys and caps serialized meta to 4 KB', () => {
    const out = redactAuditData({
      name: 'prod-repo',
      password: 'secret-value',
      emptyToken: '',
      nested: {
        apiKey: 'sk-123456',
        webhookUrl: 'https://hooks.example.com/abc',
        items: [{ authorization: 'Bearer xyz', ok: true }],
      },
    }) as Record<string, unknown>;

    expect(out.name).toBe('prod-repo');
    expect(out.password).toBe(REDACTED);
    expect(out.emptyToken).toBe('');
    const nested = out.nested as Record<string, unknown>;
    expect(nested.apiKey).toBe(REDACTED);
    expect(nested.webhookUrl).toBe(REDACTED);
    const items = nested.items as Record<string, unknown>[];
    expect(items[0]).toEqual({ authorization: REDACTED, ok: true });

    const huge = serializeAuditMeta({ a: 'x'.repeat(250), b: 'y'.repeat(250), list: Array(40).fill('z'.repeat(200)) });
    expect(huge).not.toBeNull();
    expect(Buffer.byteLength(huge!, 'utf8')).toBeLessThanOrEqual(MAX_AUDIT_META_BYTES);
    expect(JSON.parse(huge!)._truncated).toBe(true);
  });
});

describe('AUDIT_ROUTE_RULES coverage', () => {
  it('maps every non-GET route rule defined in permissions.ts', () => {
    const samplePathFor = (pattern: RegExp): string => {
      const src = pattern.source
        .replace(/^\^/, '')
        .replace(/\$$/, '')
        .replace(/\(\\\/\|\$\)$/, '')
        .replace(/\\(.)/g, '$1')
        .replace(/\[\^\/\]\+/g, 'sample123');
      return src;
    };

    const uncovered: string[] = [];
    for (const rule of listWriteRouteRules()) {
      const method = rule.method === '*' ? 'POST' : rule.method;
      const sample = samplePathFor(rule.pattern);
      if (!matchAuditRoute(method, sample)) {
        uncovered.push(`${rule.method} ${rule.pattern.source} (sample: ${sample})`);
      }
    }
    expect(uncovered).toEqual([]);
  });
});

describe('AuditService', () => {
  it('supports filtering, pagination, stats, retention bounds, pruning, and onEvent hook', () => {
    const seen: AuditLogRecord[] = [];
    const svc = new AuditService(db, { onEvent: (rec) => seen.push(rec) });

    svc.log({
      username: 'alice',
      action: 'repo.create',
      target: 'repo:1',
      detail: 'created core repo',
      status: 'success',
      meta: { name: 'core', apiKey: 'should-hide' },
    });
    svc.log({
      username: 'bob',
      action: 'auth.access_denied',
      target: 'POST /api/repos',
      detail: 'denied',
      status: 'denied',
    });
    svc.log({
      username: 'alice',
      action: 'provider.update',
      target: 'provider:2',
      detail: 'failed timeout',
      status: 'failure',
    });

    expect(seen).toHaveLength(3);
    expect(seen[0].meta?.apiKey).toBe(REDACTED);

    const p1 = svc.query({ page: 1, pageSize: 2 });
    expect(p1.total).toBe(3);
    expect(p1.items).toHaveLength(2);
    expect(p1.totalPages).toBe(2);

    const filtered = svc.query({ module: 'repo', username: 'ali', status: 'success', q: 'core' });
    expect(filtered.total).toBe(1);
    expect(filtered.items[0].action).toBe('repo.create');

    const stats = svc.stats(7);
    expect(stats.total).toBe(3);
    expect(stats.failures).toBe(1);
    expect(stats.denied).toBe(1);
    expect(stats.activeUsers).toBe(2);

    expect(svc.getRetentionConfig().retentionDays).toBe(180);
    expect(() => svc.setRetentionDays(10)).toThrow();
    expect(() => svc.setRetentionDays(9999)).toThrow();
    expect(svc.setRetentionDays(90).retentionDays).toBe(90);

    // Insert an old row beyond 90 days and prune
    db.prepare(
      "INSERT INTO audit_log (username, module, action, status, created_at) VALUES ('old', 'auth', 'auth.login', 'success', '2020-01-01T00:00:00.000Z')"
    ).run();
    const prune = svc.pruneExpired({ username: 'admin' });
    expect(prune.deleted).toBe(1);
    expect(svc.query({ action: 'system.audit_prune' }).total).toBe(1);
  });
});

describe('Audit HTTP integration', () => {
  it('records 403 denials, auto-logs write routes with redaction, avoids double-logging login, and exports CSV safely', async () => {
    const app = Fastify();
    const authRoutes = buildAuthRoutes(db, {
      loginRequired: true,
      dataDir: dir,
      initialAdminPassword: 'AdminPassword123!',
    });
    const settings = new SettingsService(db, { fallbackBaseUrl: 'http://127.0.0.1:3000' });
    const logs = new LogService(100, dir);

    authRoutes.register(app);
    registerAuditInterceptor(app, authRoutes.audit);
    buildSettingsRoutes(db, settings).register(app);
    buildLogRoutes(logs).register(app);
    buildAuditRoutes(authRoutes.audit).register(app);
    await app.ready();

    // Admin login -> change password (initial mustChangePassword=true)
    const loginAdmin = async (password: string) => {
      const r = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { username: 'admin', password },
      });
      return r;
    };
    const r1 = await loginAdmin('AdminPassword123!');
    expect(r1.statusCode).toBe(200);
    const adminToken1 = (r1.json() as { token: string }).token;

    // Login should be logged exactly once; failed login logs auth.login_failed (status=failure) once with no duplicate auth.login
    const badLogin = await loginAdmin('WrongPassword!');
    expect(badLogin.statusCode).toBe(401);
    const loginRows = authRoutes.audit.query({ action: 'auth.login' });
    expect(loginRows.items.filter((i) => i.action === 'auth.login')).toHaveLength(1);
    const failedLoginRows = authRoutes.audit.query({ action: 'auth.login_failed' });
    expect(failedLoginRows.total).toBe(1);
    expect(failedLoginRows.items[0].status).toBe('failure');

    const ch = await app.inject({
      method: 'POST',
      url: '/api/auth/password',
      headers: { authorization: `Bearer ${adminToken1}` },
      payload: { currentPassword: 'AdminPassword123!', password: 'NewAdminPassword1!' },
    });
    expect(ch.statusCode).toBe(200);

    const r2 = await loginAdmin('NewAdminPassword1!');
    const adminToken = (r2.json() as { token: string }).token;
    const adminHeaders = { authorization: `Bearer ${adminToken}` };

    // Create a non-admin developer user
    const roles = (await app.inject({ method: 'GET', url: '/api/admin/roles', headers: adminHeaders })).json() as {
      id: number;
      name: string;
    }[];
    const devRole = roles.find((r) => r.name === '开发人员')!;
    const createDev = await app.inject({
      method: 'POST',
      url: '/api/admin/users',
      headers: adminHeaders,
      payload: {
        username: 'dev1',
        displayName: '=CMD|calc',
        password: 'DevPassword123!',
        roleId: devRole.id,
        mustChangePassword: false,
      },
    });
    expect(createDev.statusCode).toBe(201);

    const devLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'dev1', password: 'DevPassword123!' },
    });
    const devToken = (devLogin.json() as { token: string }).token;

    // Non-admin GET /api/audit-logs -> 403 AND logged as denied
    const deniedRes = await app.inject({
      method: 'GET',
      url: '/api/audit-logs',
      headers: { authorization: `Bearer ${devToken}` },
    });
    expect(deniedRes.statusCode).toBe(403);
    const deniedLogs = authRoutes.audit.query({ status: 'denied', username: 'dev1' });
    expect(deniedLogs.total).toBe(1);
    expect(deniedLogs.items[0].httpPath).toBe('/api/audit-logs');

    // Write route auto-logged with structured fields
    const lvlRes = await app.inject({
      method: 'POST',
      url: '/api/logs/level',
      headers: adminHeaders,
      payload: { level: 'warn' },
    });
    expect(lvlRes.statusCode).toBe(200);
    const logChange = authRoutes.audit.query({ action: 'logs.level_update' });
    expect(logChange.total).toBe(1);
    expect(logChange.items[0]).toMatchObject({
      module: 'logs',
      status: 'success',
      username: 'admin',
      httpMethod: 'POST',
      httpPath: '/api/logs/level',
      statusCode: 200,
    });

    // Retention validation
    expect(
      (await app.inject({ method: 'PUT', url: '/api/audit-logs/settings', headers: adminHeaders, payload: { retentionDays: 10 } })).statusCode
    ).toBe(400);
    expect(
      (await app.inject({ method: 'PUT', url: '/api/audit-logs/settings', headers: adminHeaders, payload: { retentionDays: 9999 } })).statusCode
    ).toBe(400);
    expect(
      (await app.inject({ method: 'PUT', url: '/api/audit-logs/settings', headers: adminHeaders, payload: { retentionDays: 120 } })).statusCode
    ).toBe(200);

    // CSV export starts with UTF-8 BOM and logs audit.export
    const csvRes = await app.inject({
      method: 'GET',
      url: '/api/audit-logs/export?format=csv',
      headers: adminHeaders,
    });
    expect(csvRes.statusCode).toBe(200);
    expect(csvRes.headers['content-type']).toContain('text/csv');
    expect(csvRes.body.startsWith('\uFEFF')).toBe(true);
    expect(authRoutes.audit.query({ action: 'audit.export' }).total).toBe(1);

    await app.close();
  });
});

describe('AuditAlertDispatcher & NotificationSender integration', () => {
  it('triggers all 4 high-risk rules, enforces cooldown dedup, validates config, and dispatches alerts', async () => {
    const dispatched: AuditAlertPayload[] = [];
    const dispatcher = new AuditAlertDispatcher(db, async (alert) => {
      dispatched.push(alert);
      return { channelCount: 1, sent: 1, failed: 0 };
    });
    const svc = new AuditService(db, { onEvent: (rec) => dispatcher.handleRecord(rec) });

    // Config validation bounds
    expect(dispatcher.getConfig().enabled).toBe(true);
    expect(() => dispatcher.saveConfig({ loginFailThreshold: 1 })).toThrow();
    expect(() => dispatcher.saveConfig({ cooldownSeconds: 9999 })).toThrow();
    expect(() => dispatcher.saveConfig({ rules: ['bad_rule' as never] })).toThrow();

    dispatcher.saveConfig({ loginFailThreshold: 3, cooldownSeconds: 300 });

    // 1. access_denied + cooldown dedup
    svc.log({ username: 'bob', action: 'auth.access_denied', target: 'GET /api/audit-logs', status: 'denied', ip: '10.0.0.1' });
    svc.log({ username: 'bob', action: 'auth.access_denied', target: 'GET /api/audit-logs', status: 'denied', ip: '10.0.0.1' }); // suppressed
    svc.log({ username: 'carol', action: 'auth.access_denied', target: 'GET /api/audit-logs', status: 'denied', ip: '10.0.0.2' }); // distinct user fires

    // 2. login_brute_force sliding window (threshold=3)
    svc.log({ username: 'victim', action: 'auth.login_failed', status: 'failure', ip: '10.0.0.9' });
    svc.log({ username: 'victim', action: 'auth.login_failed', status: 'failure', ip: '10.0.0.9' });
    expect(dispatched.filter((a) => a.rule === 'login_brute_force')).toHaveLength(0);
    svc.log({ username: 'victim', action: 'auth.login_failed', status: 'failure', ip: '10.0.0.9' });
    expect(dispatched.filter((a) => a.rule === 'login_brute_force')).toHaveLength(1);

    // 3. destructive_change & 4. privilege_change
    svc.log({ username: 'admin', action: 'repo.delete', target: 'repo:5', status: 'success' });
    svc.log({ username: 'admin', action: 'role.update', target: 'role:2', status: 'success' });

    // Ignored self-referential actions never trigger alerts
    svc.log({ username: 'admin', action: 'audit.export', status: 'success' });
    svc.log({ username: 'admin', action: 'system.audit_prune', status: 'success' });
    svc.log({ username: 'admin', action: 'audit.alert_test', status: 'success' });

    await new Promise((r) => setTimeout(r, 10));
    expect(dispatched.map((a) => a.rule)).toEqual([
      'access_denied',
      'access_denied',
      'login_brute_force',
      'destructive_change',
      'privilege_change',
    ]);

    // Disabled config & rule subset filtering
    dispatcher.saveConfig({ enabled: false });
    svc.log({ username: 'admin', action: 'repo.delete', target: 'repo:6', status: 'success' });
    expect(dispatched).toHaveLength(5);

    dispatcher.saveConfig({ enabled: true, rules: ['destructive_change'], cooldownSeconds: 0 });
    svc.log({ username: 'admin', action: 'role.update', target: 'role:3', status: 'success' });
    svc.log({ username: 'admin', action: 'repo.delete', target: 'repo:6', status: 'success' });
    await new Promise((r) => setTimeout(r, 10));
    expect(dispatched).toHaveLength(6);
    expect(dispatched[5].rule).toBe('destructive_change');

    // NotificationSender.notifyAuditAlert logs to notification_log across chat/gateway/email
    const creds = new CredentialService(db, new SecretStore(join(dir, 'keys')));
    const channels = new ChannelService(db, creds);
    channels.create({ type: 'chat', name: 'sec-chat', enabled: true, webhookUrl: 'https://chat.example.com/hook' });
    channels.create({ type: 'gateway', name: 'sec-gw', enabled: true, apiUrl: 'https://gw.example.com/push' });
    channels.create({
      type: 'email',
      name: 'sec-mail',
      enabled: true,
      host: 'smtp.example.com',
      port: 25,
      from: 'a@example.com',
      to: ['ops@example.com'],
    });

    const sentVia: string[] = [];
    const sender = new NotificationSender(
      db,
      channels,
      { sendRaw: async () => { sentVia.push('email'); } } as never,
      { send: async () => { sentVia.push('chat'); } } as never,
      { send: async () => { sentVia.push('gateway'); } } as never,
      new ReportService(db),
      { baseUrl: 'http://hub.local' }
    );

    const testRes = await sender.notifyAuditAlert({
      rule: 'test',
      severity: 'warning',
      title: '审计告警通道测试',
      summary: 'test alert',
      username: 'admin',
      action: 'audit.alert_test',
      target: 'audit_alert',
      ip: '127.0.0.1',
      occurredAt: new Date().toISOString(),
    });
    expect(testRes).toEqual({ channelCount: 3, sent: 3, failed: 0 });
    expect(sentVia.sort()).toEqual(['chat', 'email', 'gateway']);
    expect(sender.logs().filter((l) => (l.detail ?? '').includes('高危审计告警'))).toHaveLength(3);

    // HTTP endpoint POST /api/audit-logs/alerts/test
    const app = Fastify();
    const authRoutes = buildAuthRoutes(db, {
      loginRequired: false,
      dataDir: dir,
    });
    authRoutes.register(app);
    const httpDispatcher = new AuditAlertDispatcher(db, (a) => sender.notifyAuditAlert(a));
    buildAuditRoutes(authRoutes.audit, { alerts: httpDispatcher }).register(app);
    await app.ready();

    const r = await app.inject({ method: 'POST', url: '/api/audit-logs/alerts/test' });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ channelCount: 3, sent: 3, failed: 0 });
    await app.close();
  });
});

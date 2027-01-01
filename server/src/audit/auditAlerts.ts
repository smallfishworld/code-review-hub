import type Database from 'better-sqlite3';
import type { LogService } from '../logs/logService.js';
import { AuditError, type AuditLogRecord } from './auditService.js';

export type AuditAlertRuleKey =
  | 'access_denied'
  | 'login_brute_force'
  | 'destructive_change'
  | 'privilege_change';

export const AUDIT_ALERT_SETTING_KEY = 'audit_alert_config';

export const ALL_AUDIT_ALERT_RULES: readonly AuditAlertRuleKey[] = [
  'access_denied',
  'login_brute_force',
  'destructive_change',
  'privilege_change',
] as const;

const RULE_SET = new Set<string>(ALL_AUDIT_ALERT_RULES);

export const DEFAULT_AUDIT_ALERT_CONFIG: AuditAlertConfig = {
  enabled: true,
  rules: [...ALL_AUDIT_ALERT_RULES],
  loginFailThreshold: 5,
  cooldownSeconds: 300,
};

export interface AuditAlertConfig {
  enabled: boolean;
  rules: AuditAlertRuleKey[];
  loginFailThreshold: number;
  cooldownSeconds: number;
}

export interface AuditAlertPayload {
  rule: AuditAlertRuleKey | 'test';
  severity: 'warning' | 'critical';
  title: string;
  summary: string;
  username: string;
  action: string;
  target: string | null;
  ip: string | null;
  occurredAt: string;
}

export interface AuditAlertDispatchResult {
  channelCount: number;
  sent: number;
  failed: number;
}

const IGNORED_ALERT_ACTIONS = new Set([
  'audit.alert_test',
  'system.audit_prune',
  'audit.export',
]);

const DESTRUCTIVE_ACTIONS = new Set([
  'repo.delete',
  'provider.delete',
  'engine.delete',
  'mcp.delete',
  'notification.channel_delete',
  'role.delete',
]);

const PRIVILEGE_ACTIONS = new Set([
  'user.reset_password',
  'user.update',
  'role.create',
  'role.update',
  'settings.registration_toggle',
  'verifier.config_update',
]);

const LOGIN_FAIL_WINDOW_MS = 10 * 60_000;
const MIN_LOGIN_FAIL_THRESHOLD = 2;
const MAX_LOGIN_FAIL_THRESHOLD = 20;
const MIN_COOLDOWN_SECONDS = 0;
const MAX_COOLDOWN_SECONDS = 3600;
const MAX_COOLDOWN_KEYS = 500;

export class AuditAlertDispatcher {
  private readonly cooldowns = new Map<string, number>();

  constructor(
    private readonly db: Database.Database,
    private readonly dispatch: (alert: AuditAlertPayload) => Promise<AuditAlertDispatchResult>,
    private readonly logs?: LogService
  ) {}

  getConfig(): AuditAlertConfig {
    const row = this.db
      .prepare('SELECT value FROM setting WHERE key = ?')
      .get(AUDIT_ALERT_SETTING_KEY) as { value: string } | undefined;
    if (!row?.value) {
      return { ...DEFAULT_AUDIT_ALERT_CONFIG, rules: [...ALL_AUDIT_ALERT_RULES] };
    }
    try {
      const parsed = JSON.parse(row.value) as Partial<AuditAlertConfig>;
      const rules = Array.isArray(parsed.rules)
        ? parsed.rules.filter((r): r is AuditAlertRuleKey => typeof r === 'string' && RULE_SET.has(r))
        : [...ALL_AUDIT_ALERT_RULES];
      const loginFailThreshold =
        typeof parsed.loginFailThreshold === 'number' &&
        Number.isSafeInteger(parsed.loginFailThreshold) &&
        parsed.loginFailThreshold >= MIN_LOGIN_FAIL_THRESHOLD &&
        parsed.loginFailThreshold <= MAX_LOGIN_FAIL_THRESHOLD
          ? parsed.loginFailThreshold
          : DEFAULT_AUDIT_ALERT_CONFIG.loginFailThreshold;
      const cooldownSeconds =
        typeof parsed.cooldownSeconds === 'number' &&
        Number.isSafeInteger(parsed.cooldownSeconds) &&
        parsed.cooldownSeconds >= MIN_COOLDOWN_SECONDS &&
        parsed.cooldownSeconds <= MAX_COOLDOWN_SECONDS
          ? parsed.cooldownSeconds
          : DEFAULT_AUDIT_ALERT_CONFIG.cooldownSeconds;
      return {
        enabled: parsed.enabled !== false,
        rules: Array.from(new Set(rules)),
        loginFailThreshold,
        cooldownSeconds,
      };
    } catch {
      return { ...DEFAULT_AUDIT_ALERT_CONFIG, rules: [...ALL_AUDIT_ALERT_RULES] };
    }
  }

  saveConfig(patch: Partial<AuditAlertConfig>): AuditAlertConfig {
    const current = this.getConfig();
    const enabled = patch.enabled !== undefined ? Boolean(patch.enabled) : current.enabled;

    let rules = current.rules;
    if (patch.rules !== undefined) {
      if (!Array.isArray(patch.rules)) {
        throw new AuditError('告警规则列表必须是数组', 400);
      }
      const next: AuditAlertRuleKey[] = [];
      for (const item of patch.rules) {
        if (typeof item !== 'string' || !RULE_SET.has(item)) {
          throw new AuditError(`无效的审计告警规则: ${String(item)}`, 400);
        }
        next.push(item as AuditAlertRuleKey);
      }
      rules = Array.from(new Set(next));
    }

    let loginFailThreshold = current.loginFailThreshold;
    if (patch.loginFailThreshold !== undefined) {
      const n = Number(patch.loginFailThreshold);
      if (
        !Number.isSafeInteger(n) ||
        n < MIN_LOGIN_FAIL_THRESHOLD ||
        n > MAX_LOGIN_FAIL_THRESHOLD
      ) {
        throw new AuditError(
          `登录失败阈值必须是 ${MIN_LOGIN_FAIL_THRESHOLD} 至 ${MAX_LOGIN_FAIL_THRESHOLD} 之间的整数`,
          400
        );
      }
      loginFailThreshold = n;
    }

    let cooldownSeconds = current.cooldownSeconds;
    if (patch.cooldownSeconds !== undefined) {
      const n = Number(patch.cooldownSeconds);
      if (
        !Number.isSafeInteger(n) ||
        n < MIN_COOLDOWN_SECONDS ||
        n > MAX_COOLDOWN_SECONDS
      ) {
        throw new AuditError(
          `告警冷却时间必须是 ${MIN_COOLDOWN_SECONDS} 至 ${MAX_COOLDOWN_SECONDS} 秒之间的整数`,
          400
        );
      }
      cooldownSeconds = n;
    }

    const nextConfig: AuditAlertConfig = {
      enabled,
      rules,
      loginFailThreshold,
      cooldownSeconds,
    };
    this.db
      .prepare(
        `INSERT INTO setting (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      )
      .run(AUDIT_ALERT_SETTING_KEY, JSON.stringify(nextConfig));
    return nextConfig;
  }

  private countRecentLoginFailures(record: AuditLogRecord): number {
    const sinceIso = new Date(Date.now() - LOGIN_FAIL_WINDOW_MS).toISOString();
    const ip = record.ip?.trim();
    if (ip) {
      return Number(
        this.db
          .prepare(
            "SELECT COUNT(*) FROM audit_log WHERE action = 'auth.login_failed' AND ip = ? AND created_at >= ?"
          )
          .pluck()
          .get(ip, sinceIso) ?? 0
      );
    }
    return Number(
      this.db
        .prepare(
          "SELECT COUNT(*) FROM audit_log WHERE action = 'auth.login_failed' AND username = ? AND created_at >= ?"
        )
        .pluck()
        .get(record.username, sinceIso) ?? 0
    );
  }

  private allowByCooldown(key: string, cooldownSeconds: number): boolean {
    if (cooldownSeconds <= 0) return true;
    const now = Date.now();
    const expiresAt = this.cooldowns.get(key) ?? 0;
    if (now < expiresAt) return false;
    this.cooldowns.set(key, now + cooldownSeconds * 1000);
    if (this.cooldowns.size > MAX_COOLDOWN_KEYS) {
      for (const [k, exp] of this.cooldowns) {
        if (now >= exp) this.cooldowns.delete(k);
      }
    }
    return true;
  }

  evaluate(record: AuditLogRecord): AuditAlertPayload | null {
    if (IGNORED_ALERT_ACTIONS.has(record.action)) return null;
    const config = this.getConfig();
    if (!config.enabled || config.rules.length === 0) return null;

    const enabledRules = new Set(config.rules);
    let alert: AuditAlertPayload | null = null;
    let cooldownKey = '';

    if (enabledRules.has('access_denied') && record.status === 'denied') {
      cooldownKey = `denied:${record.username}:${record.target ?? record.httpPath ?? record.action}`;
      alert = {
        rule: 'access_denied',
        severity: 'warning',
        title: `越权访问被拒绝：${record.username}`,
        summary: `用户 ${record.username} 尝试访问 ${record.target ?? record.httpPath ?? record.action} 被拒绝（403）${record.ip ? `，IP：${record.ip}` : ''}`,
        username: record.username,
        action: record.action,
        target: record.target ?? record.httpPath ?? null,
        ip: record.ip,
        occurredAt: record.createdAt,
      };
    } else if (enabledRules.has('login_brute_force') && record.action === 'auth.login_failed') {
      const count = this.countRecentLoginFailures(record);
      if (count >= config.loginFailThreshold) {
        const subjectKey = record.ip?.trim() || record.username;
        cooldownKey = `brute:${subjectKey}`;
        alert = {
          rule: 'login_brute_force',
          severity: 'critical',
          title: `疑似连续登录爆破：${subjectKey}`,
          summary: `10 分钟内检测到 ${count} 次登录失败（阈值 ${config.loginFailThreshold}），最近账号：${record.username}${record.ip ? `，IP：${record.ip}` : ''}`,
          username: record.username,
          action: record.action,
          target: record.target ?? record.username,
          ip: record.ip,
          occurredAt: record.createdAt,
        };
      }
    } else if (
      enabledRules.has('destructive_change') &&
      record.status === 'success' &&
      DESTRUCTIVE_ACTIONS.has(record.action)
    ) {
      cooldownKey = `destructive:${record.username}:${record.action}:${record.target ?? ''}`;
      alert = {
        rule: 'destructive_change',
        severity: 'critical',
        title: `高危资源删除：${record.action}`,
        summary: `用户 ${record.username} 执行了高危删除操作 ${record.action}（目标：${record.target ?? '—'}）${record.detail ? `，${record.detail}` : ''}`,
        username: record.username,
        action: record.action,
        target: record.target,
        ip: record.ip,
        occurredAt: record.createdAt,
      };
    } else if (
      enabledRules.has('privilege_change') &&
      record.status === 'success' &&
      PRIVILEGE_ACTIONS.has(record.action)
    ) {
      cooldownKey = `privilege:${record.username}:${record.action}:${record.target ?? ''}`;
      alert = {
        rule: 'privilege_change',
        severity: 'warning',
        title: `权限或安全配置变更：${record.action}`,
        summary: `用户 ${record.username} 执行了权限/安全变更 ${record.action}（目标：${record.target ?? '—'}）${record.detail ? `，${record.detail}` : ''}`,
        username: record.username,
        action: record.action,
        target: record.target,
        ip: record.ip,
        occurredAt: record.createdAt,
      };
    }

    if (!alert) return null;
    if (!this.allowByCooldown(cooldownKey, config.cooldownSeconds)) return null;
    return alert;
  }

  handleRecord(record: AuditLogRecord): void {
    try {
      const alert = this.evaluate(record);
      if (!alert) return;
      void this.dispatch(alert).catch((err) => {
        this.logs?.warn(
          'server',
          `高危审计告警推送失败: ${err instanceof Error ? err.message : String(err)}`
        );
      });
    } catch (err) {
      this.logs?.warn(
        'server',
        `高危审计告警评估异常: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  async sendTestAlert(actor: {
    username: string;
    ip?: string | null;
  }): Promise<AuditAlertDispatchResult> {
    const alert: AuditAlertPayload = {
      rule: 'test',
      severity: 'warning',
      title: '审计告警通道测试',
      summary: `管理员 ${actor.username} 触发了高危审计告警测试消息，用于验证通知渠道连通性`,
      username: actor.username,
      action: 'audit.alert_test',
      target: 'audit_alert',
      ip: actor.ip ?? null,
      occurredAt: new Date().toISOString(),
    };
    return this.dispatch(alert);
  }
}

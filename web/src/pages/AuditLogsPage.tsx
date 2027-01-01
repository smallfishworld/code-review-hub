import { Fragment, useCallback, useEffect, useState } from 'react';
import {
  api,
  type AuditAlertConfigDto,
  type AuditAlertRuleKey,
  type AuditAlertTestResultDto,
  type AuditLogDto,
  type AuditLogPageDto,
  type AuditModule,
  type AuditPruneResultDto,
  type AuditRetentionConfigDto,
  type AuditStatsDto,
  type AuditStatus,
} from '../api/client';
import { usePageTitle } from '../api/hooks';
import { useFlash } from '../components/Toast';
import { TableWindow } from '../components/TableWindow';

const MODULE_LABELS: Record<AuditModule, string> = {
  auth: '身份安全',
  user: '用户与权限',
  repo: '代码仓库',
  task: '评审任务',
  verifier: '二次核对',
  feedback: '缺陷反馈',
  share: '报告分享',
  monitor: '监控规则',
  memory: '项目记忆',
  provider: 'LLM Provider',
  engine: '评审引擎',
  mcp: 'MCP 服务',
  notification: '通知渠道',
  settings: '系统设置',
  logs: '运行日志',
  system: '系统任务',
};

const STATUS_LABELS: Record<AuditStatus, string> = {
  success: '成功',
  failure: '失败',
  denied: '越权拒绝',
};

const MODULE_OPTIONS = Object.entries(MODULE_LABELS) as [AuditModule, string][];

const ALERT_RULE_OPTIONS: { key: AuditAlertRuleKey; label: string }[] = [
  { key: 'access_denied', label: '越权访问拒绝 (403)' },
  { key: 'login_brute_force', label: '连续登录失败爆破' },
  { key: 'destructive_change', label: '高危资源删除' },
  { key: 'privilege_change', label: '权限与核心安全配置变更' },
];

const DEFAULT_ALERT_CONFIG: AuditAlertConfigDto = {
  enabled: true,
  rules: ALERT_RULE_OPTIONS.map((r) => r.key),
  loginFailThreshold: 5,
  cooldownSeconds: 300,
};

type QuickRange = 'all' | '24h' | '7d' | '30d' | 'custom';

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('zh-CN', { hour12: false });
}

function dateOffsetYmd(daysAgo: number): string {
  const d = new Date(Date.now() - daysAgo * 86_400_000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function buildQueryParams(filters: {
  module: string;
  status: string;
  username: string;
  q: string;
  from: string;
  to: string;
  page?: number;
  pageSize?: number;
  format?: 'csv' | 'jsonl';
}): URLSearchParams {
  const params = new URLSearchParams();
  if (filters.module) params.set('module', filters.module);
  if (filters.status) params.set('status', filters.status);
  if (filters.username.trim()) params.set('username', filters.username.trim());
  if (filters.q.trim()) params.set('q', filters.q.trim());
  if (filters.from) params.set('from', filters.from);
  if (filters.to) params.set('to', filters.to);
  if (filters.page) params.set('page', String(filters.page));
  if (filters.pageSize) params.set('pageSize', String(filters.pageSize));
  if (filters.format) params.set('format', filters.format);
  return params;
}

export function AuditLogsPage() {
  usePageTitle('审计日志');
  const flash = useFlash();

  const [quickRange, setQuickRange] = useState<QuickRange>('7d');
  const [from, setFrom] = useState(() => dateOffsetYmd(7));
  const [to, setTo] = useState(() => dateOffsetYmd(0));
  const [moduleFilter, setModuleFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [usernameFilter, setUsernameFilter] = useState('');
  const [keyword, setKeyword] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);

  const [data, setData] = useState<AuditLogPageDto | null>(null);
  const [stats, setStats] = useState<AuditStatsDto | null>(null);
  const [retention, setRetention] = useState<AuditRetentionConfigDto | null>(null);
  const [retentionInput, setRetentionInput] = useState('180');
  const [savingRetention, setSavingRetention] = useState(false);
  const [pruning, setPruning] = useState(false);
  const [alertDraft, setAlertDraft] = useState<AuditAlertConfigDto>(DEFAULT_ALERT_CONFIG);
  const [savingAlerts, setSavingAlerts] = useState(false);
  const [testingAlerts, setTestingAlerts] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<number | null>(null);

  const loadList = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const qs = buildQueryParams({
        module: moduleFilter,
        status: statusFilter,
        username: usernameFilter,
        q: keyword,
        from,
        to,
        page,
        pageSize,
      });
      const res = await api.get<AuditLogPageDto>(`/api/audit-logs?${qs.toString()}`);
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载审计日志失败');
    } finally {
      setLoading(false);
    }
  }, [moduleFilter, statusFilter, usernameFilter, keyword, from, to, page, pageSize]);

  const loadStatsAndSettings = useCallback(async () => {
    try {
      const [s, cfg] = await Promise.all([
        api.get<AuditStatsDto>('/api/audit-logs/stats?days=7'),
        api.get<AuditRetentionConfigDto>('/api/audit-logs/settings'),
      ]);
      setStats(s);
      setRetention(cfg);
      setRetentionInput(String(cfg.retentionDays));
      if (cfg.alerts) setAlertDraft(cfg.alerts);
    } catch {
      // Keep UI usable even if stats call fails transiently.
    }
  }, []);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useEffect(() => {
    void loadStatsAndSettings();
  }, [loadStatsAndSettings]);

  const applyQuickRange = (range: QuickRange) => {
    setQuickRange(range);
    setPage(1);
    if (range === 'all') {
      setFrom('');
      setTo('');
    } else if (range === '24h') {
      setFrom(new Date(Date.now() - 86_400_000).toISOString());
      setTo('');
    } else if (range === '7d') {
      setFrom(dateOffsetYmd(7));
      setTo(dateOffsetYmd(0));
    } else if (range === '30d') {
      setFrom(dateOffsetYmd(30));
      setTo(dateOffsetYmd(0));
    }
  };

  const resetFilters = () => {
    setModuleFilter('');
    setStatusFilter('');
    setUsernameFilter('');
    setKeyword('');
    setQuickRange('7d');
    setFrom(dateOffsetYmd(7));
    setTo(dateOffsetYmd(0));
    setPage(1);
  };

  const saveRetention = async () => {
    const days = Number(retentionInput);
    if (!Number.isSafeInteger(days)) {
      flash.fail('保留天数必须是整数');
      return;
    }
    setSavingRetention(true);
    try {
      const updated = await api.put<AuditRetentionConfigDto>('/api/audit-logs/settings', {
        retentionDays: days,
      });
      setRetention(updated);
      setRetentionInput(String(updated.retentionDays));
      flash.ok(`已保存审计保留策略：${updated.retentionDays} 天`);
      await Promise.all([loadList(), loadStatsAndSettings()]);
    } catch (err) {
      flash.fail(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSavingRetention(false);
    }
  };

  const runPrune = async () => {
    setPruning(true);
    try {
      const res = await api.post<AuditPruneResultDto>('/api/audit-logs/prune');
      flash.ok(
        res.deleted > 0
          ? `已清理 ${res.deleted} 条超过 ${res.retentionDays} 天的记录`
          : `当前无超过 ${res.retentionDays} 天的过期记录`
      );
      await Promise.all([loadList(), loadStatsAndSettings()]);
    } catch (err) {
      flash.fail(err instanceof Error ? err.message : '清理失败');
    } finally {
      setPruning(false);
    }
  };

  const toggleAlertRule = (rule: AuditAlertRuleKey) => {
    setAlertDraft((prev) => ({
      ...prev,
      rules: prev.rules.includes(rule)
        ? prev.rules.filter((r) => r !== rule)
        : [...prev.rules, rule],
    }));
  };

  const saveAlertConfig = async () => {
    setSavingAlerts(true);
    try {
      const updated = await api.put<AuditRetentionConfigDto>('/api/audit-logs/settings', {
        alerts: alertDraft,
      });
      setRetention(updated);
      if (updated.alerts) setAlertDraft(updated.alerts);
      flash.ok('已保存高危审计告警策略');
      await Promise.all([loadList(), loadStatsAndSettings()]);
    } catch (err) {
      flash.fail(err instanceof Error ? err.message : '保存告警策略失败');
    } finally {
      setSavingAlerts(false);
    }
  };

  const sendTestAlert = async () => {
    setTestingAlerts(true);
    try {
      const res = await api.post<AuditAlertTestResultDto>('/api/audit-logs/alerts/test');
      if (res.channelCount === 0) {
        flash.fail('当前无已启用的通知渠道，请先在「通知配置」中启用渠道');
      } else if (res.failed > 0) {
        flash.fail(`测试告警已发送：成功 ${res.sent}，失败 ${res.failed}`);
      } else {
        flash.ok(`测试告警已成功推送至 ${res.sent} 个渠道`);
      }
      await Promise.all([loadList(), loadStatsAndSettings()]);
    } catch (err) {
      flash.fail(err instanceof Error ? err.message : '发送测试告警失败');
    } finally {
      setTestingAlerts(false);
    }
  };

  const downloadExport = async (format: 'csv' | 'jsonl') => {
    try {
      const qs = buildQueryParams({
        module: moduleFilter,
        status: statusFilter,
        username: usernameFilter,
        q: keyword,
        from,
        to,
        format,
      });
      const res = await fetch(`/api/audit-logs/export?${qs.toString()}`, {
        credentials: 'same-origin',
      });
      if (!res.ok) throw new Error(`导出失败（HTTP ${res.status}）`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `crh-audit-logs.${format}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      flash.ok(`已导出 ${format.toUpperCase()}`);
      await Promise.all([loadList(), loadStatsAndSettings()]);
    } catch (err) {
      flash.fail(err instanceof Error ? err.message : '导出失败');
    }
  };

  const topModule = stats?.byModule?.[0];
  const topModuleText = topModule
    ? `${MODULE_LABELS[topModule.module as AuditModule] ?? topModule.module} (${topModule.count})`
    : '暂无';

  const items: AuditLogDto[] = data?.items ?? [];

  return (
    <div className="page audit-page">
      <div className="page-head">
        <div>
          <h1>审计日志</h1>
          <p className="muted">追踪平台全部关键写操作、安全登录与越权拦截记录</p>
        </div>
        <div className="audit-header-actions">
          <div className="audit-retention-bar">
            <label htmlFor="audit-retention-days" className="small muted">
              保留天数
            </label>
            <input
              id="audit-retention-days"
              type="number"
              className="audit-retention-input"
              min={retention?.minDays ?? 30}
              max={retention?.maxDays ?? 3650}
              value={retentionInput}
              onChange={(e) => setRetentionInput(e.target.value)}
            />
            <button
              type="button"
              className="secondary small"
              disabled={savingRetention}
              onClick={() => void saveRetention()}
            >
              {savingRetention ? '保存中…' : '保存'}
            </button>
            <button
              type="button"
              className="secondary small"
              disabled={pruning}
              onClick={() => void runPrune()}
            >
              {pruning ? '清理中…' : '清理过期'}
            </button>
          </div>
          <button type="button" className="secondary small" onClick={() => void downloadExport('csv')}>
            导出 CSV
          </button>
          <button type="button" className="secondary small" onClick={() => void downloadExport('jsonl')}>
            导出 JSONL
          </button>
          <button
            type="button"
            className="secondary small"
            onClick={() => {
              void loadList();
              void loadStatsAndSettings();
            }}
          >
            刷新
          </button>
        </div>
      </div>

      <section className="audit-kpi-grid" aria-label="审计概览">
        <div className="card audit-kpi-card">
          <span className="audit-kpi-label">近 7 天操作</span>
          <strong className="audit-kpi-value">{stats?.inRangeTotal ?? '—'}</strong>
          <span className="small muted">高频模块：{topModuleText}</span>
        </div>
        <div className="card audit-kpi-card">
          <span className="audit-kpi-label">近 24 小时</span>
          <strong className="audit-kpi-value">{stats?.last24h ?? '—'}</strong>
          <span className="small muted">累计总量：{stats?.total ?? '—'} 条</span>
        </div>
        <div className="card audit-kpi-card">
          <span className="audit-kpi-label">失败 / 越权拒绝</span>
          <strong className="audit-kpi-value">
            {stats ? `${stats.failures} / ${stats.denied}` : '—'}
          </strong>
          <span className="small muted">近 7 天异常操作统计</span>
        </div>
        <div className="card audit-kpi-card">
          <span className="audit-kpi-label">活跃操作人</span>
          <strong className="audit-kpi-value">{stats?.activeUsers ?? '—'}</strong>
          <span className="small muted">
            保留策略：{retention?.retentionDays ?? 180} 天
          </span>
        </div>
      </section>

      <details className="card audit-alert-card">
        <summary className="audit-alert-summary">
          <span className="audit-alert-title">高危事件通知告警</span>
          <span className={`audit-status-badge ${alertDraft.enabled ? 'status-success' : 'status-failure'}`}>
            {alertDraft.enabled ? `已启用 · ${alertDraft.rules.length} 条规则` : '已停用'}
          </span>
          <span className="small muted">命中规则时自动推送至所有已启用的通知渠道</span>
        </summary>
        <div className="audit-alert-body">
          <label className="audit-alert-toggle">
            <input
              type="checkbox"
              checked={alertDraft.enabled}
              onChange={(e) => setAlertDraft((prev) => ({ ...prev, enabled: e.target.checked }))}
            />
            <span>启用高危告警推送</span>
          </label>
          <div className="audit-alert-rules">
            {ALERT_RULE_OPTIONS.map((opt) => (
              <label key={opt.key} className="audit-alert-rule-item">
                <input
                  type="checkbox"
                  checked={alertDraft.rules.includes(opt.key)}
                  onChange={() => toggleAlertRule(opt.key)}
                />
                <span>{opt.label}</span>
              </label>
            ))}
          </div>
          <div className="audit-alert-controls">
            <label className="audit-alert-field">
              <span className="small muted">登录失败阈值（次/10分钟，2–20）</span>
              <input
                type="number"
                min={2}
                max={20}
                value={alertDraft.loginFailThreshold}
                onChange={(e) =>
                  setAlertDraft((prev) => ({
                    ...prev,
                    loginFailThreshold: Number(e.target.value),
                  }))
                }
              />
            </label>
            <label className="audit-alert-field">
              <span className="small muted">同类告警冷却（秒，0–3600）</span>
              <input
                type="number"
                min={0}
                max={3600}
                value={alertDraft.cooldownSeconds}
                onChange={(e) =>
                  setAlertDraft((prev) => ({
                    ...prev,
                    cooldownSeconds: Number(e.target.value),
                  }))
                }
              />
            </label>
            <div className="audit-alert-actions">
              <button
                type="button"
                className="primary small"
                disabled={savingAlerts}
                onClick={() => void saveAlertConfig()}
              >
                {savingAlerts ? '保存中…' : '保存告警策略'}
              </button>
              <button
                type="button"
                className="secondary small"
                disabled={testingAlerts}
                onClick={() => void sendTestAlert()}
              >
                {testingAlerts ? '发送中…' : '发送测试告警'}
              </button>
            </div>
          </div>
        </div>
      </details>

      <section className="card">
        <div className="audit-filter-bar">
          <div className="audit-range-pills" role="group" aria-label="时间范围">
            {([
              ['all', '全部'],
              ['24h', '近 24h'],
              ['7d', '近 7 天'],
              ['30d', '近 30 天'],
            ] as [QuickRange, string][]).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={`share-filter-pill ${quickRange === key ? 'active' : ''}`}
                onClick={() => applyQuickRange(key)}
              >
                {label}
              </button>
            ))}
          </div>

          <input
            type="date"
            aria-label="起始日期"
            value={from.length === 10 ? from : ''}
            onChange={(e) => {
              setQuickRange('custom');
              setFrom(e.target.value);
              setPage(1);
            }}
          />
          <input
            type="date"
            aria-label="结束日期"
            value={to.length === 10 ? to : ''}
            onChange={(e) => {
              setQuickRange('custom');
              setTo(e.target.value);
              setPage(1);
            }}
          />
          <select
            aria-label="模块筛选"
            value={moduleFilter}
            onChange={(e) => {
              setModuleFilter(e.target.value);
              setPage(1);
            }}
          >
            <option value="">全部模块</option>
            {MODULE_OPTIONS.map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
          <select
            aria-label="状态筛选"
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value);
              setPage(1);
            }}
          >
            <option value="">全部结果</option>
            <option value="success">成功</option>
            <option value="failure">失败</option>
            <option value="denied">越权拒绝</option>
          </select>
          <input
            type="text"
            placeholder="操作人"
            aria-label="操作人"
            value={usernameFilter}
            onChange={(e) => {
              setUsernameFilter(e.target.value);
              setPage(1);
            }}
          />
          <input
            type="text"
            placeholder="关键词（动作 / 目标 / 路径 / 详情）"
            aria-label="关键词"
            className="audit-filter-search"
            value={keyword}
            onChange={(e) => {
              setKeyword(e.target.value);
              setPage(1);
            }}
          />
          <button type="button" className="secondary small" onClick={resetFilters}>
            重置
          </button>
        </div>

        {error && <p className="err">{error}</p>}

        <TableWindow label="审计日志明细">
          <table className="table compact audit-table">
            <thead>
              <tr>
                <th>时间</th>
                <th>操作人</th>
                <th>模块</th>
                <th>动作</th>
                <th>目标</th>
                <th>结果</th>
                <th>详情</th>
                <th>IP</th>
              </tr>
            </thead>
            <tbody>
              {loading && items.length === 0 && (
                <tr>
                  <td colSpan={8} className="muted">
                    加载中…
                  </td>
                </tr>
              )}
              {!loading && items.length === 0 && (
                <tr>
                  <td colSpan={8} className="muted">
                    当前筛选条件下暂无审计记录
                  </td>
                </tr>
              )}
              {items.map((log) => {
                const isOpen = expandedId === log.id;
                const rowClass =
                  log.status === 'denied'
                    ? 'audit-row audit-row-denied'
                    : log.status === 'failure'
                      ? 'audit-row audit-row-failure'
                      : 'audit-row';
                return (
                  <Fragment key={log.id}>
                    <tr
                      className={rowClass}
                      onClick={() => setExpandedId(isOpen ? null : log.id)}
                      aria-expanded={isOpen}
                      title="点击展开或收起请求详情"
                    >
                      <td className="small nowrap">{formatTime(log.createdAt)}</td>
                      <td className="mono">{log.username}</td>
                      <td>
                        <span className="tag category">
                          {MODULE_LABELS[log.module] ?? log.module}
                        </span>
                      </td>
                      <td className="mono small">{log.action}</td>
                      <td className="mono small">{log.target ?? '—'}</td>
                      <td>
                        <span className={`audit-status-badge status-${log.status}`}>
                          {STATUS_LABELS[log.status] ?? log.status}
                        </span>
                      </td>
                      <td className="small audit-detail-cell">{log.detail ?? '—'}</td>
                      <td className="mono small nowrap">{log.ip ?? '—'}</td>
                    </tr>
                    {isOpen && (
                      <tr className="audit-detail-row">
                        <td colSpan={8}>
                          <div className="audit-detail-panel">
                            <div className="audit-detail-grid">
                              <div>
                                <span className="muted small">HTTP 请求：</span>
                                <span className="mono small">
                                  {log.httpMethod && log.httpPath
                                    ? `${log.httpMethod} ${log.httpPath}`
                                    : '—'}
                                </span>
                              </div>
                              <div>
                                <span className="muted small">状态码 / 耗时：</span>
                                <span className="mono small">
                                  {log.statusCode ?? '—'}
                                  {log.durationMs !== null ? ` · ${log.durationMs} ms` : ''}
                                </span>
                              </div>
                              <div>
                                <span className="muted small">目标类型 / ID：</span>
                                <span className="mono small">
                                  {log.targetType ?? '—'} / {log.targetId ?? '—'}
                                </span>
                              </div>
                              <div>
                                <span className="muted small">User-Agent：</span>
                                <span className="mono small">{log.userAgent ?? '—'}</span>
                              </div>
                            </div>
                            {log.meta && (
                              <pre className="audit-meta-pre">
                                {JSON.stringify(log.meta, null, 2)}
                              </pre>
                            )}
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </TableWindow>

        <div className="audit-pagination">
          <span className="small muted">
            共 {data?.total ?? 0} 条 · 第 {data?.page ?? page} / {data?.totalPages ?? 1} 页
          </span>
          <div className="audit-pagination-actions">
            <select
              aria-label="每页条数"
              value={pageSize}
              onChange={(e) => {
                setPageSize(Number(e.target.value));
                setPage(1);
              }}
            >
              <option value={20}>20 条/页</option>
              <option value={50}>50 条/页</option>
              <option value={100}>100 条/页</option>
            </select>
            <button
              type="button"
              className="secondary small"
              disabled={(data?.page ?? 1) <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
            >
              上一页
            </button>
            <button
              type="button"
              className="secondary small"
              disabled={(data?.page ?? 1) >= (data?.totalPages ?? 1)}
              onClick={() => setPage((p) => p + 1)}
            >
              下一页
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}

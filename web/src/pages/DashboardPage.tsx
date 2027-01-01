import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  api,
  downloadAuthorizedCsv,
  type ApiError,
  type DashboardAuthorRow,
  type DashboardEngineRow,
  type DashboardIssueItem,
  type DashboardIssueList,
  type DashboardLiveStatus,
  type DashboardOverview,
  type DashboardRepoRow,
  type DefectVerdict,
  type FeedbackOutcome,
} from '../api/client';
import { errorText, usePageTitle } from '../api/hooks';
import { useAuth, usePermission } from '../auth/AuthContext';
import { IssueDescription } from '../components/IssueDescription';
import { TableWindow } from '../components/TableWindow';
import { useFlash } from '../components/Toast';
import { AuthorStackedBarChart, DonutChart, TrendChart, exportAuthorChartPng } from '../components/dashboard/Charts';
import { MultiSelect } from '../components/dashboard/MultiSelect';
import { VerdictMenu } from '../components/dashboard/VerdictMenu';
import { NodeSelect } from '../components/dashboard/NodeSelect';
import { useI18n } from '../i18n';
import { useTheme } from '../theme';
import { copyText } from '../utils/clipboard';

type DashboardView = 'overview' | 'repo' | 'mine';
type TimePreset = '7' | '30' | '90' | 'all' | 'custom';
type RankTab = 'repo' | 'author' | 'engine';
type RefreshInterval = '15' | '30' | '60' | '0';

const SEVERITY_OPTIONS = [
  { value: 'critical', label: '严重', color: '#fb7185' },
  { value: 'high', label: '高危', color: '#f87171' },
  { value: 'medium', label: '中危', color: '#fbbf24' },
  { value: 'low', label: '低危', color: '#38bdf8' },
];

const VERDICT_OPTIONS: { value: DefectVerdict; label: string; color: string }[] = [
  { value: 'pending', label: '待处理', color: '#f87171' },
  { value: 'fixed', label: '已修复', color: '#34d399' },
  { value: 'false_positive', label: '误报', color: '#fbbf24' },
  { value: 'wont_fix', label: '不修复', color: '#94a3b8' },
];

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

const CATEGORY_COLORS = [
  '#38bdf8',
  '#818cf8',
  '#fb7185',
  '#fbbf24',
  '#34d399',
  '#2dd4bf',
  '#c084fc',
  '#94a3b8',
];

const SEVERITY_LABELS: Record<string, string> = {
  critical: '严重',
  high: '高危',
  medium: '中危',
  low: '低危',
  unknown: '未分级',
};

const VERDICT_LABELS: Record<DefectVerdict, string> = {
  pending: '待处理',
  fixed: '已修复',
  false_positive: '误报',
  wont_fix: '不修复',
};

const VIEW_TABS: { id: DashboardView; label: string; subtitle: string }[] = [
  { id: 'overview', label: '总览大屏', subtitle: '全局代码评审态势与实时任务监控' },
  { id: 'repo', label: '仓库分析', subtitle: '聚焦仓库缺陷检出、人员分布与报表导出' },
  { id: 'mine', label: '我的缺陷', subtitle: '查看个人提交相关的评审问题并快速标记处理状态' },
];

function formatLineRange(line: number | null, endLine: number | null): string {
  if (line === null) return '—';
  if (endLine !== null && endLine !== line) return `${line}-${endLine}`;
  return String(line);
}

function splitFilePath(raw: string | null): { dir: string; base: string } {
  if (!raw) return { dir: '', base: '—' };
  const normalized = raw.replace(/\\/g, '/');
  const idx = normalized.lastIndexOf('/');
  if (idx === -1) return { dir: '', base: normalized };
  return { dir: normalized.slice(0, idx + 1), base: normalized.slice(idx + 1) };
}

function toggleInList<T extends string>(list: T[], value: T): T[] {
  return list.includes(value) ? list.filter((x) => x !== value) : [...list, value];
}

function resolveDefaultView(
  user: { isSuperAdmin?: boolean; roleName?: string | null; permissions?: string[] } | null | undefined
): DashboardView {
  if (!user) return 'overview';
  if (user.isSuperAdmin || user.roleName === '超级管理员' || user.roleName === '服务管理员') {
    return 'overview';
  }
  const perms = user.permissions ?? [];
  if (user.roleName === '软件项目负责人' || perms.includes('repo:edit') || perms.includes('monitor:edit')) {
    return 'repo';
  }
  return 'mine';
}

function isValidView(v: string | null): v is DashboardView {
  return v === 'overview' || v === 'repo' || v === 'mine';
}

export function DashboardPage() {
  const { t, formatTime } = useI18n();
  const { theme } = useTheme();
  const { status, refresh: refreshAuth } = useAuth();
  const canFeedback = usePermission('feedback:write');
  const flash = useFlash();
  const [searchParams, setSearchParams] = useSearchParams();
  const pageRootRef = useRef<HTMLDivElement>(null);

  usePageTitle(t('dashboard.pageTitle'));

  const userDefaultView = resolveDefaultView(status?.user);
  const urlView = searchParams.get('view');
  const [view, setView] = useState<DashboardView>(() => (isValidView(urlView) ? urlView : userDefaultView));
  const initializedForUserRef = useRef<number | null>(null);

  useEffect(() => {
    const uid = status?.user?.id ?? null;
    if (uid !== null && initializedForUserRef.current !== uid) {
      initializedForUserRef.current = uid;
      if (!isValidView(searchParams.get('view'))) {
        setView(resolveDefaultView(status?.user));
      }
    }
  }, [status?.user, searchParams]);

  const switchView = (next: DashboardView) => {
    setView(next);
    setPage(0);
    setSearchParams((prev) => {
      const p = new URLSearchParams(prev);
      p.set('view', next);
      return p;
    }, { replace: true });
    if (next === 'mine') {
      setMineVerdictTab('pending');
      setVerdicts(['pending']);
    } else if (view === 'mine' && verdicts.length === 1 && verdicts[0] === 'pending') {
      setVerdicts([]);
    }
  };

  // Filters
  const [timePreset, setTimePreset] = useState<TimePreset>('30');
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const [repoIds, setRepoIds] = useState<string[]>([]);
  const [authors, setAuthors] = useState<string[]>([]);
  const [engines, setEngines] = useState<string[]>([]);
  const [severities, setSeverities] = useState<string[]>([]);
  const [categories, setCategories] = useState<string[]>([]);
  const [verdicts, setVerdicts] = useState<DefectVerdict[]>(() =>
    (isValidView(urlView) ? urlView : userDefaultView) === 'mine' ? ['pending'] : []
  );
  const [mineVerdictTab, setMineVerdictTab] = useState<'pending' | 'all' | 'fixed' | 'false_positive' | 'wont_fix'>('pending');
  const [fromNode, setFromNode] = useState('');
  const [toNode, setToNode] = useState('');
  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [sortBy, setSortBy] = useState<'recent' | 'severity' | 'id'>('recent');
  const [page, setPage] = useState(0);
  const pageSize = 20;

  // Overview-specific state
  const [refreshInterval, setRefreshInterval] = useState<RefreshInterval>('30');
  const [showRanking, setShowRanking] = useState(false);
  const [moreFilters, setMoreFilters] = useState(false);
  const [rankTab, setRankTab] = useState<RankTab>('repo');
  const [isFullscreen, setIsFullscreen] = useState(false);

  // Data state
  const [live, setLive] = useState<DashboardLiveStatus | null>(null);
  const [overview, setOverview] = useState<DashboardOverview | null>(null);
  const [issueList, setIssueList] = useState<DashboardIssueList | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [exportingCsv, setExportingCsv] = useState(false);

  // Modals
  const wideDialogRef = useRef<HTMLDialogElement>(null);
  const [wideOpen, setWideOpen] = useState(false);
  const reasonDialogRef = useRef<HTMLDialogElement>(null);
  const reasonTitleId = useId();
  const [reasonTarget, setReasonTarget] = useState<{
    item: DashboardIssueItem;
    verdict: 'false_positive' | 'wont_fix';
  } | null>(null);
  const [reasonNote, setReasonNote] = useState('');
  const [saveAsPitfall, setSaveAsPitfall] = useState(false);
  const [busyIssueId, setBusyIssueId] = useState<number | null>(null);
  const [feedbackErr, setFeedbackErr] = useState('');

  const aliasDialogRef = useRef<HTMLDialogElement>(null);
  const aliasTitleId = useId();
  const [aliasOpen, setAliasOpen] = useState(false);
  const [aliasText, setAliasText] = useState('');
  const [aliasBusy, setAliasBusy] = useState(false);

  // Debounce search text
  useEffect(() => {
    const timer = setTimeout(() => {
      setAppliedSearch(searchInput.trim());
      setPage(0);
    }, 280);
    return () => clearTimeout(timer);
  }, [searchInput]);

  const buildFilterQuery = useCallback(
    (includeVerdicts = true) => {
      const p = new URLSearchParams();
      if (timePreset === 'custom') {
        if (customFrom) p.set('from', customFrom);
        if (customTo) p.set('to', customTo);
      } else if (timePreset !== 'all') {
        p.set('days', timePreset);
      }
      if (repoIds.length > 0) p.set('repoIds', repoIds.join(','));
      if (view === 'mine') {
        p.set('mine', '1');
      } else if (authors.length > 0) {
        p.set('authors', authors.join(','));
      }
      if (engines.length > 0) p.set('engines', engines.join(','));
      if (severities.length > 0) p.set('severities', severities.join(','));
      if (categories.length > 0) p.set('categories', categories.join(','));
      if (includeVerdicts && verdicts.length > 0) p.set('verdicts', verdicts.join(','));
      if (view === 'repo' && fromNode) p.set('fromNode', fromNode);
      if (view === 'repo' && toNode) p.set('toNode', toNode);
      if (appliedSearch) p.set('q', appliedSearch);
      return p;
    },
    [
      timePreset,
      customFrom,
      customTo,
      repoIds,
      view,
      authors,
      engines,
      severities,
      categories,
      verdicts,
      fromNode,
      toNode,
      appliedSearch,
    ]
  );

  const loadData = useCallback(
    async (quiet = false) => {
      if (!quiet) setLoading(true);
      setError(null);
      try {
        // Overview ignores verdict quick-tab in 'mine' view so personal KPI counters stay accurate.
        const ovQuery = buildFilterQuery(view !== 'mine').toString();
        const listQueryParams = buildFilterQuery(true);
        listQueryParams.set('limit', String(pageSize));
        listQueryParams.set('offset', String(page * pageSize));
        listQueryParams.set('sortBy', sortBy);
        const listQuery = listQueryParams.toString();

        const requests: Promise<unknown>[] = [
          api.get<DashboardOverview>(`/api/dashboard/overview${ovQuery ? `?${ovQuery}` : ''}`),
          api.get<DashboardIssueList>(`/api/dashboard/issues?${listQuery}`),
        ];
        if (view === 'overview') {
          requests.push(api.get<DashboardLiveStatus>('/api/dashboard/live-status'));
        }
        const results = await Promise.all(requests);
        setOverview(results[0] as DashboardOverview);
        setIssueList(results[1] as DashboardIssueList);
        if (view === 'overview') {
          setLive(results[2] as DashboardLiveStatus);
        }
        setLastUpdated(new Date());
      } catch (err) {
        setError(errorText(err));
      } finally {
        if (!quiet) setLoading(false);
      }
    },
    [buildFilterQuery, page, sortBy, view]
  );

  useEffect(() => {
    void loadData(false);
  }, [loadData]);

  // Live auto-refresh in overview view
  useEffect(() => {
    if (view !== 'overview' || refreshInterval === '0') return;
    const ms = Number(refreshInterval) * 1000;
    const timer = setInterval(() => {
      void loadData(true);
    }, ms);
    return () => clearInterval(timer);
  }, [view, refreshInterval, loadData]);

  // Fullscreen listener
  useEffect(() => {
    const onChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);

  const toggleFullscreen = async () => {
    try {
      if (!document.fullscreenElement) {
        await pageRootRef.current?.requestFullscreen();
      } else {
        await document.exitFullscreen();
      }
    } catch {
      flash.fail('当前浏览器不支持全屏切换');
    }
  };

  // Dialog syncing
  useEffect(() => {
    const dialog = wideDialogRef.current;
    if (wideOpen && dialog && !dialog.open) dialog.showModal();
    if (!wideOpen && dialog?.open) dialog.close();
  }, [wideOpen]);

  useEffect(() => {
    const dialog = reasonDialogRef.current;
    if (reasonTarget && dialog && !dialog.open) dialog.showModal();
    if (!reasonTarget && dialog?.open) dialog.close();
  }, [reasonTarget]);

  useEffect(() => {
    const dialog = aliasDialogRef.current;
    if (aliasOpen && dialog && !dialog.open) dialog.showModal();
    if (!aliasOpen && dialog?.open) dialog.close();
  }, [aliasOpen]);

  const resetFilters = () => {
    setTimePreset('30');
    setCustomFrom('');
    setCustomTo('');
    setRepoIds([]);
    setAuthors([]);
    setEngines([]);
    setSeverities([]);
    setCategories([]);
    setVerdicts(view === 'mine' ? ['pending'] : []);
    setMineVerdictTab('pending');
    setFromNode('');
    setToNode('');
    setSearchInput('');
    setAppliedSearch('');
    setPage(0);
  };

  const extraCount = [engines, severities, categories, verdicts].filter(values => values.length).length;
  const activeFilterCount =
    (timePreset !== '30' ? 1 : 0) +
    (repoIds.length > 0 ? 1 : 0) +
    (view !== 'mine' && authors.length > 0 ? 1 : 0) +
    (engines.length > 0 ? 1 : 0) +
    (severities.length > 0 ? 1 : 0) +
    (categories.length > 0 ? 1 : 0) +
    (view !== 'mine' && verdicts.length > 0 ? 1 : 0) +
    (view === 'repo' && (fromNode || toNode) ? 1 : 0) +
    (appliedSearch ? 1 : 0);

  const scopeSummaryText = useMemo(() => {
    const parts: string[] = [];
    if (timePreset === 'custom') {
      parts.push(`提交时间：${customFrom || '不限'} ~ ${customTo || '不限'}`);
    } else if (timePreset === 'all') {
      parts.push('提交时间：全部');
    } else {
      parts.push(`提交时间：近 ${timePreset} 天`);
    }
    if (repoIds.length > 0 && overview) {
      const names = repoIds.map(
        (id) => overview.filterOptions.repos.find((r) => String(r.id) === id)?.name ?? `#${id}`
      );
      parts.push(`仓库：${names.join('、')}`);
    } else {
      parts.push('仓库：全部');
    }
    if (view === 'repo' && (fromNode || toNode)) {
      parts.push(`节点：${fromNode || '*'} ~ ${toNode || '*'}`);
    }
    return parts.join(' ｜ ');
  }, [timePreset, customFrom, customTo, repoIds, overview, view, fromNode, toNode]);

  const handleExportCsv = async () => {
    setExportingCsv(true);
    try {
      const q = buildFilterQuery(true).toString();
      const filename = await downloadAuthorizedCsv(
        `/api/dashboard/export.csv${q ? `?${q}` : ''}`,
        'crh-defects.csv'
      );
      flash.ok(`已导出报表：${filename}`);
    } catch (err) {
      flash.fail(errorText(err));
    } finally {
      setExportingCsv(false);
    }
  };

  const handleExportPng = () => {
    if (!overview || overview.byAuthor.length === 0) return;
    exportAuthorChartPng(overview.byAuthor, {
      title: '人员缺陷统计分布',
      scopeText: scopeSummaryText,
      isLight: theme === 'light',
    });
    flash.ok('已保存人员缺陷柱状图 PNG');
  };

  const handleCopyReminder = async () => {
    if (!overview) return;
    const pendingAuthors = overview.byAuthor.filter((a) => a.pending > 0);
    const lines = [
      `【代码评审缺陷提醒】`,
      `统计范围：${scopeSummaryText}`,
      `缺陷汇总：共 ${overview.kpi.totalIssues} 条（待处理 ${overview.kpi.pendingCount}、已修复 ${overview.kpi.fixedCount}、误报 ${overview.kpi.falsePositiveCount}）`,
    ];
    if (pendingAuthors.length > 0) {
      lines.push('', '待处理人员清单：');
      for (const a of pendingAuthors.slice(0, 12)) {
        const hi = a.critical + a.high > 0 ? `（含严重/高危 ${a.critical + a.high}）` : '';
        lines.push(`- ${a.author}：待处理 ${a.pending} 条${hi}`);
      }
    }
    const pendingItems = (issueList?.items ?? []).filter((i) => i.verdict === 'pending').slice(0, 5);
    if (pendingItems.length > 0) {
      lines.push('', '示例待办编号：');
      for (const item of pendingItems) {
        lines.push(`- ${item.defectId} [${item.repoName}@${item.node}] ${item.file ?? '—'}`);
      }
    }
    lines.push('', '请在 Code Review Hub「我的缺陷」中查看并标记处理结果。');
    const ok = await copyText(lines.join('\n'));
    if (ok) flash.ok('已复制群提醒文案');
    else flash.fail('复制失败，请手动复制');
  };

  const submitFeedback = async (
    item: DashboardIssueItem,
    verdict: 'fixed' | 'false_positive' | 'wont_fix',
    note?: string,
    pitfall?: boolean
  ) => {
    const trimmed = note?.trim();
    if (verdict === 'wont_fix' && (!trimmed || trimmed.length > 500)) {
      setFeedbackErr('请填写不修复原因（1–500 字符）');
      return;
    }
    setBusyIssueId(item.id);
    setFeedbackErr('');
    try {
      const outcome = await api.post<FeedbackOutcome>(`/api/tasks/${item.taskId}/feedback`, {
        issueId: item.id,
        verdict,
        ...(trimmed ? { note: trimmed } : {}),
        ...(verdict === 'false_positive' && pitfall ? { saveAsPitfall: true } : {}),
        overwrite: true,
      });
      setReasonTarget(null);
      setReasonNote('');
      setSaveAsPitfall(false);
      flash.ok(
        outcome.memoryAction === 'created'
          ? `已标记 ${item.defectId} 为${VERDICT_LABELS[verdict]}，已写入项目记忆`
          : `已标记 ${item.defectId} 为${VERDICT_LABELS[verdict]}`
      );
      await loadData(true);
    } catch (err) {
      const apiErr = err as ApiError;
      const msg = errorText(err);
      if (apiErr.status === 409) {
        setReasonTarget(null);
        flash.fail(msg);
        await loadData(true);
      } else if (reasonTarget) {
        setFeedbackErr(msg);
      } else {
        flash.fail(msg);
      }
    } finally {
      setBusyIssueId(null);
    }
  };

  const revokeFeedback = async (item: DashboardIssueItem) => {
    setBusyIssueId(item.id);
    try {
      await api.del(`/api/tasks/${item.taskId}/feedback/${item.id}`);
      flash.ok(`已撤销 ${item.defectId} 的处理标记`);
      await loadData(true);
    } catch (err) {
      flash.fail(errorText(err));
    } finally {
      setBusyIssueId(null);
    }
  };

  const openAliasModal = () => {
    setAliasText((status?.user?.vcsAuthors ?? []).join(', '));
    setAliasOpen(true);
  };

  const saveAliases = async (e: React.FormEvent) => {
    e.preventDefault();
    setAliasBusy(true);
    try {
      const vcsAuthors = aliasText
        .split(/[,，\n]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      await api.put('/api/me', { vcsAuthors });
      await refreshAuth();
      setAliasOpen(false);
      flash.ok('已更新代码提交人别名');
      await loadData(false);
    } catch (err) {
      flash.fail(errorText(err));
    } finally {
      setAliasBusy(false);
    }
  };

  const copyDefectId = async (defectId: string) => {
    const ok = await copyText(defectId);
    if (ok) flash.ok(`已复制 ${defectId}`);
    else flash.fail('复制失败，请手动复制');
  };

  const currentTabMeta = VIEW_TABS.find((tab) => tab.id === view)!;
  const kpi = overview?.kpi;
  const options = overview?.filterOptions;
  const totalIssuesCount = issueList?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(totalIssuesCount / pageSize));

  const severitySlices = SEVERITY_OPTIONS.map((opt) => ({
    key: opt.value,
    label: opt.label,
    value: overview?.bySeverity.find((r) => r.key === opt.value)?.count ?? 0,
    color: opt.color,
  }));

  const verdictSlices = VERDICT_OPTIONS.map((opt) => ({
    key: opt.value,
    label: opt.label,
    value: overview?.byVerdict.find((r) => r.key === opt.value)?.count ?? 0,
    color: opt.color,
  }));

  const categorySlices = (overview?.byCategory ?? []).map((row, idx) => ({
    key: row.key,
    label: CATEGORY_LABELS[row.key] ?? row.key,
    value: row.count,
    color: CATEGORY_COLORS[idx % CATEGORY_COLORS.length],
  }));

  const resultTabs = (
    <div className="dash-view-tabs" role="group" aria-label="查看结果">
      {([['缺陷列表', false], ['风险排行', true]] as const).map(([label, ranking]) => (
        <button key={label} type="button" aria-pressed={showRanking === ranking}
          className={`dash-view-tab ${showRanking === ranking ? 'active' : ''}`}
          onClick={() => setShowRanking(ranking)}>{label}</button>
      ))}
    </div>
  );

  const renderIssueTable = (inModal = false) => {
    const items = issueList?.items ?? [];
    return (
      <>
        <div className="dash-table-toolbar">
          {!inModal && view === 'overview' && resultTabs}
          <input
            type="search"
            className="dash-search-input"
            placeholder="搜索缺陷 ID（如 CRH-12）、文件、描述、节点或指纹…"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            aria-label="搜索缺陷"
          />
          <div className="dash-table-tools">
            <select
              aria-label="排序方式"
              value={sortBy}
              onChange={(e) => {
                setSortBy(e.target.value as 'recent' | 'severity' | 'id');
                setPage(0);
              }}
            >
              <option value="recent">按提交时间</option>
              <option value="severity">按严重等级</option>
              <option value="id">按缺陷编号</option>
            </select>
            {!inModal && (
              <button type="button" className="secondary small" onClick={() => setWideOpen(true)}>
                宽屏查看
              </button>
            )}
            <button
              type="button"
              className="secondary small"
              disabled={exportingCsv}
              onClick={() => void handleExportCsv()}
            >
              {exportingCsv ? '导出中…' : '导出 CSV'}
            </button>
          </div>
        </div>
        {items.length === 0 ? (
          <div className="dash-chart-empty">
            {loading ? '正在加载缺陷列表…' : '当前筛选条件下没有匹配的缺陷记录'}
          </div>
        ) : (
          <TableWindow label="评审缺陷明细">
            <table className="table dash-issue-table">
              <thead>
                <tr>
                  <th className="col-id">缺陷 ID</th>
                  <th className="col-source">来源 / 提交</th>
                  <th className="col-file">文件 / 行号</th>
                  <th className="col-sev">等级 / 类型</th>
                  <th className="col-desc">问题描述</th>
                  <th className="col-status">状态</th>
                  <th className="col-ops">操作</th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => {
                  const { dir, base } = splitFilePath(item.file);
                  const shortNode = item.node.length > 10 ? item.node.slice(0, 8) : item.node;
                  return (
                    <tr key={item.id} className={item.verdict !== 'pending' ? 'issue-handled' : undefined}>
                      <td className="col-id">
                        <button
                          type="button"
                          className="defect-id-chip"
                          title="点击复制缺陷编号"
                          onClick={() => void copyDefectId(item.defectId)}
                        >
                          {item.defectId}
                        </button>
                      </td>
                      <td className="col-source">
                        <div className="dash-cell-stack">
                          <div className="dash-source-top">
                            <span className="dash-repo-name" title={item.repoName}>{item.repoName}</span>
                            <span className="mono dash-node-badge" title={item.node}>{shortNode}</span>
                          </div>
                          <span className="small muted dash-source-sub">
                            {item.author ?? '未知'} · {formatTime(item.commitDate)}
                          </span>
                        </div>
                      </td>
                      <td className="col-file mono small">
                        <div className="dash-cell-stack" title={item.file ?? undefined}>
                          {dir && <span className="dash-file-dir muted">{dir}</span>}
                          <span className="dash-file-base">{base}</span>
                          <span className="dash-file-meta muted">
                            L{formatLineRange(item.line, item.endLine)} · {item.engineName}
                          </span>
                        </div>
                      </td>
                      <td className="col-sev">
                        <div className="dash-tag-stack">
                          {item.severity ? (
                            <span className={`tag severity-${item.severity.toLowerCase()}`}>
                              {SEVERITY_LABELS[item.severity.toLowerCase()] ?? item.severity}
                            </span>
                          ) : (
                            <span className="tag">—</span>
                          )}
                          {item.category && (
                            <span className="tag category">
                              {CATEGORY_LABELS[item.category.toLowerCase()] ?? item.category}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="col-desc">
                        <IssueDescription text={item.description} />
                        {item.suggestion && (
                          <details>
                            <summary>查看修改建议</summary>
                            <pre className="raw">{item.suggestion}</pre>
                          </details>
                        )}
                        {item.feedbackNote && (
                          <div className="small muted dash-feedback-note">
                            备注：{item.feedbackNote}
                          </div>
                        )}
                      </td>
                      <td className="col-status">
                        <span className={`tag dash-verdict-${item.verdict}`}>{VERDICT_LABELS[item.verdict]}</span>
                      </td>
                      <td className="col-ops">
                        <div className="dash-ops-links">
                          <Link to={`/tasks/${item.taskId}`} className="link-inline small">查看报告</Link>
                          {canFeedback && (item.verdict === 'pending' ? (
                            <VerdictMenu disabled={busyIssueId === item.id} onSelect={verdict => {
                              if (verdict === 'fixed') {
                                void submitFeedback(item, verdict);
                                return;
                              }
                              setReasonNote('');
                              setSaveAsPitfall(false);
                              setFeedbackErr('');
                              setReasonTarget({ item, verdict });
                            }} />
                          ) : (
                            <button type="button" className="secondary small" disabled={busyIssueId === item.id}
                              onClick={() => void revokeFeedback(item)}>撤销标记</button>
                          ))}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </TableWindow>
        )}
        <div className="dash-pager">
          <span className="small muted">
            共 {totalIssuesCount} 条 · 第 {page + 1} / {totalPages} 页
          </span>
          <div className="actions">
            <button
              type="button"
              className="secondary small"
              disabled={page <= 0}
              onClick={() => setPage((p) => Math.max(0, p - 1))}
            >
              上一页
            </button>
            <button
              type="button"
              className="secondary small"
              disabled={page + 1 >= totalPages}
              onClick={() => setPage((p) => p + 1)}
            >
              下一页
            </button>
          </div>
        </div>
      </>
    );
  };

  return (
    <div ref={pageRootRef} className={`dash-page ${isFullscreen ? 'dash-fullscreen' : ''}`}>
      <div className="page-head dash-head">
        <div className="page-title-group">
          <h1>质量看板</h1>
          <p className="page-subtitle">{currentTabMeta.subtitle}</p>
        </div>
        <div className="dash-head-actions">
          <div className="dash-view-tabs" role="tablist" aria-label="看板视角">
            {VIEW_TABS.map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={view === tab.id}
                className={`dash-view-tab ${view === tab.id ? 'active' : ''}`}
                onClick={() => switchView(tab.id)}
              >
                {tab.label}
              </button>
            ))}
          </div>
          {view === 'overview' && (
            <div className="dash-live-controls">
              <select
                aria-label="自动刷新间隔"
                value={refreshInterval}
                onChange={(e) => setRefreshInterval(e.target.value as RefreshInterval)}
              >
                <option value="15">15秒刷新</option>
                <option value="30">30秒刷新</option>
                <option value="60">60秒刷新</option>
                <option value="0">暂停刷新</option>
              </select>
              <button type="button" className="secondary small" onClick={() => void toggleFullscreen()}>
                {isFullscreen ? '退出全屏' : '大屏全屏'}
              </button>
            </div>
          )}
          <button type="button" className="secondary small" onClick={() => void loadData(false)}>
            刷新
          </button>
        </div>
      </div>

      {/* Live status strip for overview */}
      {view === 'overview' && live && (
        <section className="card dash-live-strip" aria-label="实时运行状态">
          <h3>评审动态</h3>
          <div className="dash-live-badge small">
            <span className={`dash-pulse ${refreshInterval === '0' ? 'paused' : ''}`} />
            <strong>{refreshInterval === '0' ? '已暂停' : '实时监测中'}</strong>
            <span className="small muted">
              更新于 {lastUpdated ? lastUpdated.toLocaleTimeString() : '—'}
            </span>
          </div>
          <div className="dash-live-metrics">
            <span>今日评审完成 <strong>{live.todayCompleted}</strong></span>
            <span>运行中 <strong>{live.runningTasks}</strong></span>
            <span>排队中 <strong>{live.queuedTasks}</strong></span>
            <span className={live.recentFailures24h > 0 ? 'dash-text-danger' : ''}>
              近 24 小时失败 <strong>{live.recentFailures24h}</strong>
            </span>
            <span>启用仓库 <strong>{live.activeRepos}<small> / {live.totalRepos}</small></strong></span>
            <span>监控规则 <strong>{live.activeMonitors}</strong></span>
          </div>
          {live.runningItems.length > 0 && (
            <div className="dash-running-ticker small">
              正在评审：
              {live.runningItems.map((r) => (
                <Link key={r.id} to={`/tasks/${r.id}`} className="tag category">
                  {r.repoName}@{r.node.slice(0, 8)}
                </Link>
              ))}
            </div>
          )}
        </section>
      )}

      {/* Personal author bar for mine view */}
      {view === 'mine' && (
        <section className="card dash-mine-bar">
          <div className="dash-mine-info">
            <span className="small muted">当前匹配提交人：</span>
            <div className="dash-alias-list">
              {(issueList?.myMatchInfo?.aliases ?? overview?.myMatchInfo?.aliases ?? []).length > 0 ? (
                (issueList?.myMatchInfo?.aliases ?? overview?.myMatchInfo?.aliases ?? []).map((alias) => (
                  <span key={alias} className="tag category mono">{alias}</span>
                ))
              ) : (
                <span className="small muted">暂无匹配标识</span>
              )}
              {!(issueList?.myMatchInfo?.configured ?? overview?.myMatchInfo?.configured) && (
                <span className="small muted">（默认按账号名匹配，建议绑定实际 SVN/Git 作者名）</span>
              )}
            </div>
          </div>
          {status?.user && status.user.id > 0 && (
            <button type="button" className="secondary small" onClick={openAliasModal}>
              配置提交人别名
            </button>
          )}
        </section>
      )}

      {/* Multi-dimensional filter bar */}
      <section className={view === 'overview' ? 'dash-filter-card dash-overview-filter' : 'card dash-filter-card'} aria-label="多维筛选">
        <div className="dash-filter-row">
          <div className="dash-time-group">
            {view === 'overview' ? <h3>缺陷概览</h3> : <span className="dash-ms-label">提交时间</span>}
            <div className="dash-time-pills">
              {([
                ['7', '近7天'],
                ['30', '近30天'],
                ['90', '近90天'],
                ['all', '全部'],
                ['custom', '自定义'],
              ] as [TimePreset, string][]).map(([preset, label]) => (
                <button
                  key={preset}
                  type="button"
                  className={`dash-pill ${timePreset === preset ? 'active' : ''}`}
                  onClick={() => {
                    setTimePreset(preset);
                    setPage(0);
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
            {timePreset === 'custom' && (
              <div className="dash-date-range">
                <input
                  type="date"
                  aria-label="起始提交日期"
                  value={customFrom}
                  onChange={(e) => {
                    setCustomFrom(e.target.value);
                    setPage(0);
                  }}
                />
                <span className="muted">~</span>
                <input
                  type="date"
                  aria-label="结束提交日期"
                  value={customTo}
                  onChange={(e) => {
                    setCustomTo(e.target.value);
                    setPage(0);
                  }}
                />
              </div>
            )}
          </div>

          {view === 'repo' && (
            <div className="dash-node-group">
              <span className="dash-ms-label">上库节点范围</span>
              <div className="dash-node-inputs">
                <NodeSelect
                  repoIds={repoIds}
                  value={fromNode}
                  onChange={(v) => {
                    setFromNode(v);
                    setPage(0);
                  }}
                  placeholder="起始节点（搜索或输入）"
                  ariaLabel="起始上库节点"
                />
                <span className="muted">~</span>
                <NodeSelect
                  repoIds={repoIds}
                  value={toNode}
                  onChange={(v) => {
                    setToNode(v);
                    setPage(0);
                  }}
                  placeholder="结束节点（搜索或输入）"
                  ariaLabel="结束上库节点"
                />
              </div>
            </div>
          )}
        </div>

        <div className="dash-filter-row">
          <MultiSelect
            label="代码仓库"
            placeholder={view === 'overview' ? '代码仓库' : undefined}
            searchable
            options={(options?.repos ?? []).map((r) => ({
              value: String(r.id),
              label: r.name,
              sublabel: r.type.toUpperCase(),
            }))}
            selected={repoIds}
            onChange={(next) => {
              setRepoIds(next);
              setPage(0);
            }}
          />
          {view !== 'mine' && (
            <MultiSelect
              label="提交人员"
              placeholder={view === 'overview' ? '提交人员' : undefined}
              searchable
              options={(options?.authors ?? []).map((a) => ({ value: a, label: a }))}
              selected={authors}
              onChange={(next) => {
                setAuthors(next);
                setPage(0);
              }}
            />
          )}
          {view === 'overview' && (
            <button type="button" className="secondary small" aria-expanded={moreFilters}
              onClick={() => setMoreFilters(!moreFilters)}>
              更多筛选{extraCount > 0 && ` (${extraCount})`} {moreFilters ? '▴' : '▾'}
            </button>
          )}
          {view === 'overview' && activeFilterCount > 0 && (
            <button type="button" className="link small" onClick={resetFilters}>重置筛选</button>
          )}
        </div>
        {(view !== 'overview' || moreFilters) && (
          <div className="dash-filter-row dash-extra-filters">
            <MultiSelect
              label="评审引擎"
              placeholder={view === 'overview' ? '评审引擎' : undefined}
              options={(options?.engines ?? []).map((e) => ({ value: e, label: e }))}
              selected={engines}
              onChange={(next) => {
                setEngines(next);
                setPage(0);
              }}
            />
            <MultiSelect
              label="缺陷等级"
              placeholder={view === 'overview' ? '缺陷等级' : undefined}
              options={SEVERITY_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
              selected={severities}
              onChange={(next) => {
                setSeverities(next);
                setPage(0);
              }}
            />
            <MultiSelect
              label="缺陷类型"
              placeholder={view === 'overview' ? '缺陷类型' : undefined}
              options={(options?.categories ?? []).map((c) => ({
                value: c,
                label: CATEGORY_LABELS[c] ?? c,
              }))}
              selected={categories}
              onChange={(next) => {
                setCategories(next);
                setPage(0);
              }}
            />
            {view !== 'mine' && (
              <MultiSelect
                label="处理状态"
                placeholder={view === 'overview' ? '处理状态' : undefined}
                options={VERDICT_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
                selected={verdicts}
                onChange={(next) => {
                  setVerdicts(next as DefectVerdict[]);
                  setPage(0);
                }}
              />
            )}
            {view !== 'overview' && activeFilterCount > 0 && (
              <button type="button" className="link small dash-reset-btn" onClick={resetFilters}>
                重置筛选 ({activeFilterCount})
              </button>
            )}
          </div>
        )}

        {view === 'repo' && (overview?.nodeFilterInfo?.warning || issueList?.nodeFilterInfo?.warning) && (
          <div className="alert warn dash-node-warn" role="status">
            {overview?.nodeFilterInfo?.warning ?? issueList?.nodeFilterInfo?.warning}
          </div>
        )}
        {(view !== 'overview' || moreFilters) && <div className="small muted">
          {view === 'repo'
            ? '时间口径：按代码提交时间统计（无提交时间的历史任务回退至任务创建时间）。上库节点支持关键字搜索已评审节点（SVN 版本号 / Git SHA / 提交人 / 日志），建议先选单仓。'
            : '时间口径：按代码提交时间统计（无提交时间的历史任务回退至任务创建时间）。'}
        </div>}
      </section>

      {error && (
        <div className="alert error" role="alert">
          {error}
        </div>
      )}

      {/* KPI Strip */}
      <section className="dash-kpi-grid" aria-label="关键指标">
        <div className="card dash-kpi">
          <span className="dash-kpi-label">缺陷总数</span>
          <strong className="dash-kpi-value">{kpi?.totalIssues ?? 0}</strong>
          <div className="small muted dash-kpi-meta">
            <span>去重指纹 {kpi?.uniqueFingerprints ?? 0}</span>
            <span>任务 {kpi?.totalTasks ?? 0}</span>
            {(kpi?.verifyRejectedCount ?? 0) > 0 && (
              <span>二次核对拦截 {kpi?.verifyRejectedCount}（{kpi?.verifyInterceptRate}%）</span>
            )}
          </div>
        </div>
        <div className="card dash-kpi">
          <span className="dash-kpi-label">待处理</span>
          <strong className="dash-kpi-value dash-text-danger">{kpi?.pendingCount ?? 0}</strong>
          <span className="small muted">
            全部 · 严重 {kpi?.criticalCount ?? 0} / 高危 {kpi?.highCount ?? 0}
          </span>
        </div>
        <div className="card dash-kpi">
          <span className="dash-kpi-label">已修复</span>
          <strong className="dash-kpi-value dash-text-ok">{kpi?.fixedCount ?? 0}</strong>
          <span className="small muted">修复率 {kpi?.fixRate ?? 0}%</span>
        </div>
        <div className="card dash-kpi">
          <span className="dash-kpi-label">误报</span>
          <strong className="dash-kpi-value dash-text-warn">{kpi?.falsePositiveCount ?? 0}</strong>
          <span className="small muted">误报率 {kpi?.falsePositiveRate ?? 0}%</span>
        </div>
        <div className="card dash-kpi">
          <span className="dash-kpi-label">不修复</span>
          <strong className="dash-kpi-value">{kpi?.wontFixCount ?? 0}</strong>
          <span className="small muted">已闭环 {kpi?.resolutionRate ?? 0}%</span>
        </div>
        <div className="card dash-kpi">
          <span className="dash-kpi-label">评审完成 / 失败</span>
          <strong className="dash-kpi-value">
            {kpi?.succeededTasks ?? 0} / <span className={(kpi?.failedTasks ?? 0) > 0 ? 'dash-text-danger' : 'muted'}>{kpi?.failedTasks ?? 0}</span>
          </strong>
          <span className="small muted">按代码提交时间统计</span>
        </div>
      </section>

      {/* OVERVIEW VIEW */}
      {view === 'overview' && (
        <>
          <div className="dash-plots">
            <TrendChart title="缺陷检出与处理趋势" rows={overview?.trend ?? []} />
            <DonutChart
              title="严重等级分布"
              size="var(--ring-size)"
              slices={severitySlices}
              activeKeys={severities}
              onSliceClick={(key) => {
                setSeverities((prev) => toggleInList(prev, key));
                setPage(0);
              }}
            />
            <DonutChart
              title="处理状态分布"
              size="var(--ring-size)"
              slices={verdictSlices}
              activeKeys={verdicts}
              onSliceClick={(key) => {
                setVerdicts((prev) => toggleInList(prev, key as DefectVerdict));
                setPage(0);
              }}
            />
            <DonutChart
              title="缺陷类型分布"
              size="var(--ring-size)"
              slices={categorySlices}
              activeKeys={categories}
              onSliceClick={(key) => {
                setCategories((prev) => toggleInList(prev, key));
                setPage(0);
              }}
            />
          </div>

          {showRanking && (
            <section className="card dash-results">
              <div className="dash-card-head">
                <div>
                  {resultTabs}
                  <p className="small muted">按待处理与缺陷总数排序，快速识别风险焦点</p>
                </div>
                <div className="dash-time-pills">
                  <button
                    type="button"
                    className={`dash-pill ${rankTab === 'repo' ? 'active' : ''}`}
                    onClick={() => setRankTab('repo')}
                  >
                    按仓库 ({overview?.byRepo.length ?? 0})
                  </button>
                  <button
                    type="button"
                    className={`dash-pill ${rankTab === 'author' ? 'active' : ''}`}
                    onClick={() => setRankTab('author')}
                  >
                    按人员 ({overview?.byAuthor.length ?? 0})
                  </button>
                  <button
                    type="button"
                    className={`dash-pill ${rankTab === 'engine' ? 'active' : ''}`}
                    onClick={() => setRankTab('engine')}
                  >
                    按引擎 ({overview?.byEngine.length ?? 0})
                  </button>
                </div>
              </div>
              <TableWindow label="汇总排行">
                {rankTab === 'repo' && (
                  <table className="table">
                    <thead>
                      <tr>
                        <th>仓库</th>
                        <th>类型</th>
                        <th>任务数</th>
                        <th>缺陷总数</th>
                        <th>待处理</th>
                        <th>已修复</th>
                        <th>误报</th>
                        <th>不修复</th>
                        <th>修复率</th>
                        <th>误报率</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(overview?.byRepo ?? []).map((row: DashboardRepoRow) => (
                        <tr key={row.repoId}>
                          <td>
                            <button
                              type="button"
                              className="link"
                              onClick={() => {
                                setRepoIds([String(row.repoId)]);
                                switchView('repo');
                              }}
                            >
                              {row.repoName}
                            </button>
                          </td>
                          <td><span className="tag">{row.repoType.toUpperCase()}</span></td>
                          <td>{row.tasks}</td>
                          <td><strong>{row.issues}</strong></td>
                          <td className={row.pending > 0 ? 'dash-text-danger' : ''}>{row.pending}</td>
                          <td className="dash-text-ok">{row.fixed}</td>
                          <td className="dash-text-warn">{row.falsePositive}</td>
                          <td>{row.wontFix}</td>
                          <td>{row.fixRate}%</td>
                          <td>{row.falsePositiveRate}%</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
                {rankTab === 'author' && (
                  <table className="table">
                    <thead>
                      <tr>
                        <th>提交人</th>
                        <th>任务数</th>
                        <th>缺陷总数</th>
                        <th>待处理</th>
                        <th>已修复</th>
                        <th>误报</th>
                        <th>不修复</th>
                        <th>严重/高危</th>
                        <th>修复率</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(overview?.byAuthor ?? []).map((row: DashboardAuthorRow) => (
                        <tr key={row.author}>
                          <td>
                            <button
                              type="button"
                              className="link"
                              onClick={() => {
                                setAuthors([row.author]);
                                setPage(0);
                              }}
                            >
                              {row.author}
                            </button>
                          </td>
                          <td>{row.tasks}</td>
                          <td><strong>{row.issues}</strong></td>
                          <td className={row.pending > 0 ? 'dash-text-danger' : ''}>{row.pending}</td>
                          <td className="dash-text-ok">{row.fixed}</td>
                          <td className="dash-text-warn">{row.falsePositive}</td>
                          <td>{row.wontFix}</td>
                          <td>{row.critical + row.high}</td>
                          <td>{row.fixRate}%</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
                {rankTab === 'engine' && (
                  <table className="table">
                    <thead>
                      <tr>
                        <th>评审引擎</th>
                        <th>任务数</th>
                        <th>缺陷总数</th>
                        <th>待处理</th>
                        <th>已修复</th>
                        <th>误报</th>
                        <th>不修复</th>
                        <th>修复率</th>
                        <th>误报率</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(overview?.byEngine ?? []).map((row: DashboardEngineRow) => (
                        <tr key={row.engine}>
                          <td><strong>{row.engine}</strong></td>
                          <td>{row.tasks}</td>
                          <td><strong>{row.issues}</strong></td>
                          <td className={row.pending > 0 ? 'dash-text-danger' : ''}>{row.pending}</td>
                          <td className="dash-text-ok">{row.fixed}</td>
                          <td className="dash-text-warn">{row.falsePositive}</td>
                          <td>{row.wontFix}</td>
                          <td>{row.fixRate}%</td>
                          <td>{row.falsePositiveRate}%</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </TableWindow>
            </section>
          )}
        </>
      )}

      {/* REPO ANALYSIS VIEW */}
      {view === 'repo' && (
        <>
          <section className="card dash-action-bar">
            <div className="small muted">{scopeSummaryText}</div>
            <div className="actions">
              <button
                type="button"
                className="secondary small"
                disabled={!overview?.byAuthor.length}
                onClick={handleExportPng}
              >
                保存人员柱状图 PNG
              </button>
              <button
                type="button"
                className="secondary small"
                disabled={!overview}
                onClick={() => void handleCopyReminder()}
              >
                复制群提醒文案
              </button>
              <button
                type="button"
                className="primary small"
                disabled={exportingCsv}
                onClick={() => void handleExportCsv()}
              >
                {exportingCsv ? '导出中…' : '导出 CSV 报表'}
              </button>
            </div>
          </section>

          <AuthorStackedBarChart
            title="人员缺陷分布（按处理状态堆叠）"
            subtitle="点击任一人员柱条即可快速筛选其缺陷；可一键导出高清 PNG 截图发送群提醒"
            rows={overview?.byAuthor ?? []}
            selectedAuthors={authors}
            onAuthorClick={(author) => {
              setAuthors((prev) => toggleInList(prev, author));
              setPage(0);
            }}
            onExportPng={handleExportPng}
          />

          <div className="dash-donut-grid cols-2">
            <DonutChart
              title="严重等级占比"
              subtitle="点击扇区联动筛选"
              slices={severitySlices}
              activeKeys={severities}
              onSliceClick={(key) => {
                setSeverities((prev) => toggleInList(prev, key));
                setPage(0);
              }}
            />
            <DonutChart
              title="处理状态占比"
              subtitle="点击扇区联动筛选"
              slices={verdictSlices}
              activeKeys={verdicts}
              onSliceClick={(key) => {
                setVerdicts((prev) => toggleInList(prev, key as DefectVerdict));
                setPage(0);
              }}
            />
          </div>
        </>
      )}

      {view === 'overview' ? (
        !showRanking && <section className="card dash-results">{renderIssueTable(false)}</section>
      ) : (
        <section className="card">
          <div className="dash-card-head">
            <div>
              <h3>{view === 'mine' ? '个人缺陷工作台' : '缺陷明细列表'}</h3>
              <p className="small muted">
                支持按缺陷编号（如 CRH-12）、文件路径、描述或逻辑指纹检索；点击编号可快速复制
              </p>
            </div>
            {view === 'mine' && (
              <div className="dash-time-pills">
                {([
                  ['pending', `待处理 (${kpi?.pendingCount ?? 0})`],
                  ['all', `全部 (${kpi?.totalIssues ?? 0})`],
                  ['fixed', `已修复 (${kpi?.fixedCount ?? 0})`],
                  ['false_positive', `误报 (${kpi?.falsePositiveCount ?? 0})`],
                  ['wont_fix', `不修复 (${kpi?.wontFixCount ?? 0})`],
                ] as const).map(([tab, label]) => (
                  <button
                    key={tab}
                    type="button"
                    className={`dash-pill ${mineVerdictTab === tab ? 'active' : ''}`}
                    onClick={() => {
                      setMineVerdictTab(tab);
                      setVerdicts(tab === 'all' ? [] : [tab]);
                      setPage(0);
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}
          </div>
          {renderIssueTable(false)}
        </section>
      )}

      {/* Wide table modal */}
      <dialog
        ref={wideDialogRef}
        className="dash-wide-dialog"
        aria-label="缺陷明细宽屏视图"
        onCancel={(e) => {
          e.preventDefault();
          setWideOpen(false);
        }}
      >
        <div className="dash-wide-head">
          <div>
            <h2>缺陷明细宽屏视图</h2>
            <p className="small muted">{scopeSummaryText}</p>
          </div>
          <button type="button" className="secondary small" onClick={() => setWideOpen(false)}>
            关闭
          </button>
        </div>
        <div className="dash-wide-body">{renderIssueTable(true)}</div>
      </dialog>

      {/* Feedback reason modal */}
      <dialog
        ref={reasonDialogRef}
        className="confirm"
        aria-labelledby={reasonTitleId}
        onCancel={(e) => {
          e.preventDefault();
          if (busyIssueId === null) setReasonTarget(null);
        }}
      >
        {reasonTarget && (
          <form
            className="form"
            onSubmit={(e) => {
              e.preventDefault();
              void submitFeedback(reasonTarget.item, reasonTarget.verdict, reasonNote, saveAsPitfall);
            }}
          >
            <h2 id={reasonTitleId}>
              {reasonTarget.verdict === 'wont_fix'
                ? `标记不修复 · ${reasonTarget.item.defectId}`
                : `标记误报 · ${reasonTarget.item.defectId}`}
            </h2>
            <label>
              {reasonTarget.verdict === 'wont_fix' ? '不修复原因（必填，1–500 字符）' : '误报说明（可选，有助于沉淀项目记忆）'}
              <textarea
                rows={3}
                value={reasonNote}
                maxLength={500}
                onChange={(e) => setReasonNote(e.target.value)}
                required={reasonTarget.verdict === 'wont_fix'}
                autoFocus
              />
            </label>
            {reasonTarget.verdict === 'false_positive' && (
              <label className="memory-checkbox-label small">
                <input
                  type="checkbox"
                  checked={saveAsPitfall}
                  onChange={(e) => setSaveAsPitfall(e.target.checked)}
                />
                同时沉淀为仓库避坑规则（后续评审减少同类误报）
              </label>
            )}
            {feedbackErr && (
              <div className="alert error" role="alert">
                {feedbackErr}
              </div>
            )}
            <div className="actions">
              <button
                type="button"
                className="secondary"
                disabled={busyIssueId !== null}
                onClick={() => setReasonTarget(null)}
              >
                取消
              </button>
              <button type="submit" className="primary" disabled={busyIssueId !== null}>
                {busyIssueId !== null ? '提交中…' : '确认提交'}
              </button>
            </div>
          </form>
        )}
      </dialog>

      {/* VCS author alias modal */}
      <dialog
        ref={aliasDialogRef}
        className="confirm"
        aria-labelledby={aliasTitleId}
        onCancel={(e) => {
          e.preventDefault();
          if (!aliasBusy) setAliasOpen(false);
        }}
      >
        <form className="form" onSubmit={saveAliases}>
          <h2 id={aliasTitleId}>配置代码提交人别名</h2>
          <p className="small muted">
            输入你在 SVN / Git 中的提交作者名（支持多个，用逗号分隔）。保存后「我的缺陷」将自动按这些作者名归集缺陷。
          </p>
          <label>
            提交人别名
            <input
              value={aliasText}
              onChange={(e) => setAliasText(e.target.value)}
              placeholder="例如：zhangsan, Zhang San, zs"
              autoFocus
            />
          </label>
          <div className="actions">
            <button
              type="button"
              className="secondary"
              disabled={aliasBusy}
              onClick={() => setAliasOpen(false)}
            >
              取消
            </button>
            <button type="submit" className="primary" disabled={aliasBusy}>
              {aliasBusy ? '保存中…' : '保存'}
            </button>
          </div>
        </form>
      </dialog>
    </div>
  );
}

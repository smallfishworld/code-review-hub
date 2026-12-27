import { TableWindow } from '../components/TableWindow';
import { useId, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  api,
  type MemoryEntry,
  type MemoryHealth,
  type MemoryList,
  type MemoryPreview,
  type WikiPage,
} from '../api/client';
import { errorText, useApi, usePageTitle } from '../api/hooks';
import { usePermission } from '../auth/AuthContext';
import { useConfirm } from '../components/ConfirmDialog';
import { useFlash } from '../components/Toast';
import { useI18n, type MessageKey } from '../i18n';

const KIND_KEYS: Record<MemoryEntry['kind'], MessageKey> = {
  architecture: 'memory.kind.architecture',
  convention: 'memory.kind.convention',
  pitfall: 'memory.kind.pitfall',
  suppression: 'memory.kind.suppression',
  history: 'memory.kind.history',
  glossary: 'memory.kind.glossary',
};

const CREATE_KINDS: MemoryEntry['kind'][] = ['convention', 'pitfall', 'glossary'];
const PAGE_SIZE = 25;

interface EntryFormState {
  kind: MemoryEntry['kind'];
  scope: string;
  title: string;
  body: string;
  pinned: boolean;
}

const emptyEntry: EntryFormState = {
  kind: 'convention',
  scope: '',
  title: '',
  body: '',
  pinned: false,
};

interface WikiFormState {
  slug: string;
  pageKind: WikiPage['pageKind'];
  scope: string;
  title: string;
  body: string;
  pinned: boolean;
}

const newModuleForm: WikiFormState = {
  slug: 'modules/',
  pageKind: 'module',
  scope: '',
  title: '',
  body: '### 职责边界\n\n### 核心状态与不变量\n\n### 变更联动点 (Change Coupling)\n\n### 模块专属 Checklist\n',
  pinned: false,
};

export function RepoMemoryPage() {
  const { t } = useI18n();
  const { id } = useParams<{ id: string }>();
  const repoId = Number(id);
  const canEdit = usePermission('memory:edit');
  usePageTitle(t('memory.pageTitle'));

  const memory = useApi(() => api.get<MemoryList>(`/api/repos/${repoId}/memory?status=all`));
  const wiki = useApi(() => api.get<{ items: WikiPage[] }>(`/api/repos/${repoId}/memory/wiki`));
  const health = useApi(() => api.get<MemoryHealth>(`/api/repos/${repoId}/memory/health`));
  const preview = useApi(() => api.get<MemoryPreview>(`/api/repos/${repoId}/memory/preview`));

  const flash = useFlash();
  const confirm = useConfirm();

  const [tab, setTab] = useState<'wiki' | 'entries'>('wiki');
  const [profileBusy, setProfileBusy] = useState(false);
  const [govBusy, setGovBusy] = useState(false);

  // Wiki tab state
  const [selectedWikiId, setSelectedWikiId] = useState<number | 'new' | null>(null);
  const [wikiForm, setWikiForm] = useState<WikiFormState>(newModuleForm);
  const [wikiBusy, setWikiBusy] = useState(false);

  // Entries tab state
  const [form, setForm] = useState<EntryFormState>(emptyEntry);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [search, setSearch] = useState('');
  const [kindFilter, setKindFilter] = useState<string>('all');
  const [tierFilter, setTierFilter] = useState<'all' | 'verified' | 'candidate' | 'pinned'>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'archived' | 'stale'>('active');
  const [page, setPage] = useState(1);
  const [selectedIds, setSelectedIds] = useState<number[]>([]);

  const ids = {
    kind: useId(),
    scope: useId(),
    title: useId(),
    body: useId(),
    pinned: useId(),
    wikiSlug: useId(),
    wikiKind: useId(),
    wikiScope: useId(),
    wikiTitle: useId(),
    wikiBody: useId(),
    wikiPinned: useId(),
  };

  const refreshAll = async () => {
    await Promise.all([memory.reload(), wiki.reload(), health.reload(), preview.reload()]);
  };

  // --- Wiki handlers ---
  const wikiItems = wiki.data?.items ?? [];
  const activeWikiPage =
    typeof selectedWikiId === 'number'
      ? wikiItems.find((p) => p.id === selectedWikiId) ?? null
      : null;

  const selectWikiPage = (p: WikiPage) => {
    setSelectedWikiId(p.id);
    setWikiForm({
      slug: p.slug,
      pageKind: p.pageKind,
      scope: p.scope ?? '',
      title: p.title,
      body: p.body,
      pinned: p.pinned,
    });
  };

  const startNewWiki = () => {
    setSelectedWikiId('new');
    setWikiForm(newModuleForm);
  };

  const saveWiki = async (e: React.FormEvent) => {
    e.preventDefault();
    setWikiBusy(true);
    try {
      if (typeof selectedWikiId === 'number') {
        await api.put(`/api/repos/${repoId}/memory/wiki/${selectedWikiId}`, {
          pageKind: wikiForm.pageKind,
          scope: wikiForm.scope.trim() || null,
          title: wikiForm.title.trim(),
          body: wikiForm.body.trim(),
          pinned: wikiForm.pinned,
        });
      } else {
        const res = await api.post<{ page: WikiPage }>(`/api/repos/${repoId}/memory/wiki`, {
          slug: wikiForm.slug.trim(),
          pageKind: wikiForm.pageKind,
          scope: wikiForm.scope.trim() || null,
          title: wikiForm.title.trim(),
          body: wikiForm.body.trim(),
          pinned: wikiForm.pinned,
        });
        setSelectedWikiId(res.page.id);
      }
      flash.ok(t('memory.wiki.saved'));
      await refreshAll();
    } catch (err) {
      flash.fail(errorText(err));
    } finally {
      setWikiBusy(false);
    }
  };

  const deleteWiki = async (p: WikiPage) => {
    const ok = await confirm({
      title: t('memory.wiki.confirmDeleteTitle', { title: p.title }),
      body: t('memory.wiki.confirmDeleteBody'),
      confirmLabel: t('common.delete'),
      danger: true,
    });
    if (!ok) return;
    try {
      await api.del(`/api/repos/${repoId}/memory/wiki/${p.id}`);
      flash.ok(t('memory.wiki.deleted'));
      setSelectedWikiId(null);
      await refreshAll();
    } catch (err) {
      flash.fail(errorText(err));
    }
  };

  // --- Entry handlers ---
  const editEntry = (m: MemoryEntry) => {
    setTab('entries');
    setEditingId(m.id);
    setForm({
      kind: m.kind,
      scope: m.scope ?? '',
      title: m.title,
      body: m.body,
      pinned: Boolean(m.pinned),
    });
  };

  const saveEntry = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    const payload = {
      kind: form.kind,
      scope: form.scope.trim() || null,
      title: form.title.trim(),
      body: form.body.trim(),
      pinned: form.pinned,
      ...(editingId === null ? { confidence: form.pinned ? 0.95 : 0.85, tier: 'verified' as const } : {}),
    };
    try {
      if (editingId === null) {
        await api.post(`/api/repos/${repoId}/memory`, payload);
        flash.ok(t('memory.toast.created'));
      } else {
        await api.put(`/api/repos/${repoId}/memory/${editingId}`, payload);
        flash.ok(t('memory.toast.updated'));
      }
      setForm(emptyEntry);
      setEditingId(null);
      await refreshAll();
    } catch (err) {
      flash.fail(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const promoteEntry = async (m: MemoryEntry) => {
    try {
      await api.put(`/api/repos/${repoId}/memory/${m.id}`, {
        tier: 'verified',
        confidence: Math.max(m.confidence, 0.65),
        status: 'active',
      });
      flash.ok(t('memory.list.promoted'));
      await refreshAll();
    } catch (err) {
      flash.fail(errorText(err));
    }
  };

  const toggleStatus = async (m: MemoryEntry) => {
    try {
      await api.put(`/api/repos/${repoId}/memory/${m.id}`, {
        status: m.status === 'active' ? 'archived' : 'active',
      });
      await refreshAll();
    } catch (err) {
      flash.fail(errorText(err));
    }
  };

  const removeEntry = async (m: MemoryEntry) => {
    const ok = await confirm({
      title: t('memory.confirm.deleteTitle', { title: m.title }),
      body: t('memory.confirm.deleteBody'),
      confirmLabel: t('common.delete'),
      danger: true,
    });
    if (!ok) return;
    try {
      await api.del(`/api/repos/${repoId}/memory/${m.id}`);
      flash.ok(t('common.deleted'));
      setSelectedIds((prev) => prev.filter((x) => x !== m.id));
      await refreshAll();
    } catch (err) {
      flash.fail(errorText(err));
    }
  };

  const runBatch = async (action: 'archive' | 'promote' | 'delete') => {
    if (selectedIds.length === 0) return;
    if (action === 'delete') {
      const ok = await confirm({
        title: t('memory.batch.delete'),
        body: t('memory.confirm.deleteBody'),
        confirmLabel: t('common.delete'),
        danger: true,
      });
      if (!ok) return;
    }
    try {
      const res = await api.post<{ affected: number }>(`/api/repos/${repoId}/memory/batch`, {
        action,
        ids: selectedIds,
      });
      flash.ok(t('memory.batch.done', { affected: res.affected }));
      setSelectedIds([]);
      await refreshAll();
    } catch (err) {
      flash.fail(errorText(err));
    }
  };

  const reloadMarkdown = async () => {
    try {
      const res = await api.post<{
        updated: number;
        created: number;
        wikiUpdated?: number;
        wikiCreated?: number;
      }>(`/api/repos/${repoId}/memory/reload`);
      flash.ok(
        t('memory.toast.reloaded', {
          updated: res.updated,
          created: res.created,
          wikiUpdated: res.wikiUpdated ?? 0,
          wikiCreated: res.wikiCreated ?? 0,
        })
      );
      await refreshAll();
    } catch (err) {
      flash.fail(errorText(err));
    }
  };

  const generateProfile = async () => {
    setProfileBusy(true);
    try {
      const res = await api.post<{
        updated: number;
        created: number;
        skippedPinned?: number;
      }>(`/api/repos/${repoId}/memory/profile`);
      flash.ok(
        t('memory.toast.profileGenerated', {
          created: res.created,
          updated: res.updated,
          skipped: res.skippedPinned ?? 0,
        })
      );
      await refreshAll();
    } catch (err) {
      flash.fail(errorText(err));
    } finally {
      setProfileBusy(false);
    }
  };

  const runGc = async () => {
    setGovBusy(true);
    try {
      const res = await api.post<{ archived: number }>(`/api/repos/${repoId}/memory/gc`);
      flash.ok(t('memory.health.gcDone', { archived: res.archived }));
      await refreshAll();
    } catch (err) {
      flash.fail(errorText(err));
    } finally {
      setGovBusy(false);
    }
  };

  const runConsolidate = async () => {
    setGovBusy(true);
    try {
      const res = await api.post<{ merged: number; consolidatedModules: number }>(
        `/api/repos/${repoId}/memory/consolidate`
      );
      flash.ok(
        t('memory.health.consolidateDone', {
          merged: res.merged,
          modules: res.consolidatedModules,
        })
      );
      await refreshAll();
    } catch (err) {
      flash.fail(errorText(err));
    } finally {
      setGovBusy(false);
    }
  };

  // --- Filtered + paginated entries ---
  const filteredItems = useMemo(() => {
    const items = memory.data?.items ?? [];
    const q = search.trim().toLowerCase();
    return items.filter((m) => {
      if (kindFilter !== 'all' && m.kind !== kindFilter) return false;
      if (tierFilter === 'pinned' && !m.pinned) return false;
      if (tierFilter === 'candidate' && m.tier !== 'candidate') return false;
      if (tierFilter === 'verified' && m.tier === 'candidate') return false;
      if (statusFilter === 'stale' && !m.stale) return false;
      if (statusFilter === 'active' && m.status !== 'active') return false;
      if (statusFilter === 'archived' && m.status !== 'archived') return false;
      if (q) {
        const hay = `${m.title} ${m.body} ${m.scope ?? ''} ${m.symbol ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [memory.data, search, kindFilter, tierFilter, statusFilter]);

  const totalPages = Math.max(1, Math.ceil(filteredItems.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pagedItems = filteredItems.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  const toggleSelected = (entryId: number) => {
    setSelectedIds((prev) =>
      prev.includes(entryId) ? prev.filter((x) => x !== entryId) : [...prev, entryId]
    );
  };

  const healthData = health.data;
  const showHealthBanner =
    healthData &&
    (healthData.staleEntries > 0 ||
      healthData.candidateEntries > 0 ||
      healthData.highExposureZeroHit > 0);

  return (
    <div className="stack">
      <div className="page-head">
        <div className="page-title-group">
          <Link to="/repos" className="back-link">
            {t('memory.back')}
          </Link>
          <h1>{t('memory.heading', { id: repoId })}</h1>
          <p className="page-subtitle">{t('memory.subtitle', { id: repoId })}</p>
        </div>
        {canEdit && (
          <div className="row-actions">
            <button type="button" className="secondary" onClick={() => void reloadMarkdown()}>
              {t('memory.reloadMarkdown')}
            </button>
            <button
              type="button"
              className="primary"
              onClick={() => void generateProfile()}
              disabled={profileBusy}
            >
              {profileBusy ? t('memory.generatingProfile') : t('memory.generateProfile')}
            </button>
          </div>
        )}
      </div>

      {memory.data && !memory.data.ftsAvailable && (
        <div className="alert info">{t('memory.ftsFallback')}</div>
      )}

      <div className="memory-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'wiki'}
          className={`memory-tab ${tab === 'wiki' ? 'active' : ''}`}
          onClick={() => setTab('wiki')}
        >
          {t('memory.tab.wiki')} ({wikiItems.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'entries'}
          className={`memory-tab ${tab === 'entries' ? 'active' : ''}`}
          onClick={() => setTab('entries')}
        >
          {t('memory.tab.entries')} ({memory.data?.items.length ?? 0})
        </button>
      </div>

      {tab === 'wiki' && (
        <div className="memory-wiki-layout">
          <aside className="card stack">
            {canEdit && (
              <button type="button" className="secondary" onClick={startNewWiki}>
                + {t('memory.wiki.newModule')}
              </button>
            )}
            {wikiItems.length === 0 ? (
              <p className="muted small">{t('memory.wiki.empty')}</p>
            ) : (
              <div className="memory-wiki-list">
                {wikiItems.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    className={`memory-wiki-item ${selectedWikiId === p.id ? 'active' : ''}`}
                    onClick={() => selectWikiPage(p)}
                  >
                    <span className="memory-title-cell">
                      {p.pinned && <span title={t('memory.wiki.pin')}>📌</span>}
                      {p.stale && <span title={t('memory.list.badgeStale')}>⚠️</span>}
                      <strong>{p.title}</strong>
                    </span>
                    <span className="mono small muted">{p.slug}</span>
                  </button>
                ))}
              </div>
            )}
          </aside>

          <section className="card">
            {selectedWikiId === null ? (
              <p className="muted">{t('memory.wiki.empty')}</p>
            ) : (
              <form className="form" onSubmit={saveWiki}>
                <div className="two-col">
                  <label htmlFor={ids.wikiSlug}>
                    {t('memory.wiki.slug')}
                    <input
                      id={ids.wikiSlug}
                      value={wikiForm.slug}
                      disabled={selectedWikiId !== 'new' || !canEdit}
                      onChange={(e) => setWikiForm({ ...wikiForm, slug: e.target.value })}
                      placeholder={t('memory.wiki.slugPlaceholder')}
                      required
                    />
                  </label>
                  <label htmlFor={ids.wikiKind}>
                    {t('memory.wiki.kind')}
                    <select
                      id={ids.wikiKind}
                      value={wikiForm.pageKind}
                      disabled={!canEdit}
                      onChange={(e) =>
                        setWikiForm({ ...wikiForm, pageKind: e.target.value as WikiPage['pageKind'] })
                      }
                    >
                      <option value="invariants">{t('memory.wiki.kindInvariants')}</option>
                      <option value="module">{t('memory.wiki.kindModule')}</option>
                      <option value="index">{t('memory.wiki.kindIndex')}</option>
                    </select>
                  </label>
                </div>
                <div className="two-col">
                  <label htmlFor={ids.wikiTitle}>
                    {t('memory.form.title')}
                    <input
                      id={ids.wikiTitle}
                      value={wikiForm.title}
                      disabled={!canEdit}
                      onChange={(e) => setWikiForm({ ...wikiForm, title: e.target.value })}
                      required
                    />
                  </label>
                  <label htmlFor={ids.wikiScope}>
                    {t('memory.form.scope')}
                    <input
                      id={ids.wikiScope}
                      value={wikiForm.scope}
                      disabled={!canEdit}
                      onChange={(e) => setWikiForm({ ...wikiForm, scope: e.target.value })}
                      placeholder={t('memory.form.scopePlaceholder')}
                    />
                  </label>
                </div>
                {activeWikiPage && (
                  <p className="muted small">
                    {t('memory.wiki.meta', {
                      version: activeWikiPage.version,
                      tokens: activeWikiPage.tokenCost,
                      exposures: activeWikiPage.exposures,
                      hits: activeWikiPage.usefulHits,
                    })}
                  </p>
                )}
                <label htmlFor={ids.wikiBody}>
                  {t('memory.form.body')}
                  <textarea
                    id={ids.wikiBody}
                    value={wikiForm.body}
                    disabled={!canEdit}
                    onChange={(e) => setWikiForm({ ...wikiForm, body: e.target.value })}
                    rows={14}
                    required
                  />
                </label>
                {canEdit && (
                  <>
                    <label htmlFor={ids.wikiPinned} className="memory-checkbox-label">
                      <input
                        id={ids.wikiPinned}
                        type="checkbox"
                        checked={wikiForm.pinned}
                        onChange={(e) => setWikiForm({ ...wikiForm, pinned: e.target.checked })}
                      />
                      <span>📌 {t('memory.wiki.pin')}</span>
                    </label>
                    <div className="actions">
                      <button type="submit" className="primary" disabled={wikiBusy}>
                        {t('common.save')}
                      </button>
                      {activeWikiPage && (
                        <button
                          type="button"
                          className="secondary danger"
                          onClick={() => void deleteWiki(activeWikiPage)}
                        >
                          {t('common.delete')}
                        </button>
                      )}
                    </div>
                  </>
                )}
              </form>
            )}
          </section>
        </div>
      )}

      {tab === 'entries' && (
        <div className="stack">
          {showHealthBanner && (
            <div className="alert info memory-health-bar">
              <span>
                {t('memory.health.summary', {
                  stale: healthData.staleEntries,
                  candidates: healthData.candidateEntries,
                  zeroHit: healthData.highExposureZeroHit,
                })}
              </span>
              {canEdit && (
                <div className="row-actions">
                  <button
                    type="button"
                    className="secondary"
                    disabled={govBusy}
                    onClick={() => void runGc()}
                  >
                    {t('memory.health.gc')}
                  </button>
                  <button
                    type="button"
                    className="secondary"
                    disabled={govBusy}
                    onClick={() => void runConsolidate()}
                  >
                    {t('memory.health.consolidate')}
                  </button>
                </div>
              )}
            </div>
          )}

          <div className={canEdit ? 'split providers-split' : 'stack'}>
            {canEdit && (
              <section className="card" aria-labelledby="memory-form-title">
                <h2 id="memory-form-title">
                  {editingId === null ? t('memory.form.createTitle') : t('memory.form.editTitle')}
                </h2>
                <form className="form" onSubmit={saveEntry}>
                  <label htmlFor={ids.kind}>
                    {t('common.type')}
                    <select
                      id={ids.kind}
                      value={form.kind}
                      onChange={(e) =>
                        setForm({ ...form, kind: e.target.value as MemoryEntry['kind'] })
                      }
                    >
                      {(editingId === null
                        ? CREATE_KINDS
                        : (Object.keys(KIND_KEYS) as MemoryEntry['kind'][])
                      ).map((value) => (
                        <option key={value} value={value}>
                          {t(KIND_KEYS[value])}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label htmlFor={ids.scope}>
                    {t('memory.form.scope')}
                    <input
                      id={ids.scope}
                      value={form.scope}
                      onChange={(e) => setForm({ ...form, scope: e.target.value })}
                      placeholder={t('memory.form.scopePlaceholder')}
                    />
                  </label>
                  <label htmlFor={ids.title}>
                    {t('memory.form.title')}
                    <input
                      id={ids.title}
                      value={form.title}
                      onChange={(e) => setForm({ ...form, title: e.target.value })}
                      required
                    />
                  </label>
                  <label htmlFor={ids.body}>
                    {t('memory.form.body')}
                    <textarea
                      id={ids.body}
                      value={form.body}
                      onChange={(e) => setForm({ ...form, body: e.target.value })}
                      rows={6}
                      required
                    />
                  </label>
                  <label htmlFor={ids.pinned} className="memory-checkbox-label">
                    <input
                      id={ids.pinned}
                      type="checkbox"
                      checked={form.pinned}
                      onChange={(e) => setForm({ ...form, pinned: e.target.checked })}
                    />
                    <span>📌 {t('memory.form.pin')}</span>
                  </label>
                  <div className="actions">
                    <button className="primary" type="submit" disabled={busy}>
                      {t('common.save')}
                    </button>
                    {editingId !== null && (
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => {
                          setEditingId(null);
                          setForm(emptyEntry);
                        }}
                      >
                        {t('common.cancelEdit')}
                      </button>
                    )}
                  </div>
                </form>
              </section>
            )}

            <section className="card grow stack" aria-labelledby="memory-list-title">
              <h2 id="memory-list-title">{t('memory.list.title')}</h2>

              <div className="memory-filter-bar">
                <input
                  type="search"
                  value={search}
                  onChange={(e) => {
                    setSearch(e.target.value);
                    setPage(1);
                  }}
                  placeholder={t('memory.filter.search')}
                />
                <select
                  value={kindFilter}
                  onChange={(e) => {
                    setKindFilter(e.target.value);
                    setPage(1);
                  }}
                >
                  <option value="all">{t('memory.filter.allKinds')}</option>
                  {(Object.entries(KIND_KEYS) as [MemoryEntry['kind'], MessageKey][]).map(
                    ([value, key]) => (
                      <option key={value} value={value}>
                        {t(key)}
                      </option>
                    )
                  )}
                </select>
                <select
                  value={tierFilter}
                  onChange={(e) => {
                    setTierFilter(e.target.value as typeof tierFilter);
                    setPage(1);
                  }}
                >
                  <option value="all">{t('memory.filter.allTiers')}</option>
                  <option value="verified">{t('memory.filter.tierVerified')}</option>
                  <option value="candidate">{t('memory.filter.tierCandidate')}</option>
                  <option value="pinned">{t('memory.filter.tierPinned')}</option>
                </select>
                <select
                  value={statusFilter}
                  onChange={(e) => {
                    setStatusFilter(e.target.value as typeof statusFilter);
                    setPage(1);
                  }}
                >
                  <option value="active">{t('memory.list.statusActive')}</option>
                  <option value="archived">{t('memory.list.statusArchived')}</option>
                  <option value="stale">{t('memory.filter.statusStale')}</option>
                  <option value="all">{t('memory.filter.statusAll')}</option>
                </select>
              </div>

              {canEdit && selectedIds.length > 0 && (
                <div className="memory-batch-bar">
                  <span className="small">
                    {t('memory.batch.selected', { count: selectedIds.length })}
                  </span>
                  <button
                    type="button"
                    className="secondary"
                    onClick={() => void runBatch('promote')}
                  >
                    {t('memory.batch.promote')}
                  </button>
                  <button
                    type="button"
                    className="secondary"
                    onClick={() => void runBatch('archive')}
                  >
                    {t('memory.batch.archive')}
                  </button>
                  <button
                    type="button"
                    className="secondary danger"
                    onClick={() => void runBatch('delete')}
                  >
                    {t('memory.batch.delete')}
                  </button>
                </div>
              )}

              {pagedItems.length === 0 ? (
                <p className="muted">{t('memory.list.empty')}</p>
              ) : (
                <TableWindow label={t('memory.list.caption')}>
                  <table className="table">
                    <caption className="visually-hidden">{t('memory.list.caption')}</caption>
                    <thead>
                      <tr>
                        {canEdit && <th scope="col" />}
                        <th scope="col">{t('common.type')}</th>
                        <th scope="col">{t('memory.list.colTitle')}</th>
                        <th scope="col">{t('memory.list.colScope')}</th>
                        <th scope="col">{t('memory.list.colMetrics')}</th>
                        <th scope="col">{t('memory.list.colSource')}</th>
                        <th scope="col">{t('common.status')}</th>
                        <th scope="col" className="actions-cell">
                          {t('common.actions')}
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {pagedItems.map((m) => (
                        <tr key={m.id}>
                          {canEdit && (
                            <td>
                              <input
                                type="checkbox"
                                checked={selectedIds.includes(m.id)}
                                onChange={() => toggleSelected(m.id)}
                                aria-label={t('memory.list.srMemory', { title: m.title })}
                              />
                            </td>
                          )}
                          <td>
                            <span className="tag">
                              {KIND_KEYS[m.kind] ? t(KIND_KEYS[m.kind]) : m.kind}
                            </span>
                          </td>
                          <td className="ellipsis" title={m.title}>
                            <div className="memory-title-cell">
                              {m.pinned && <span title={t('memory.list.badgePinned')}>📌</span>}
                              {m.stale && <span title={t('memory.list.badgeStale')}>⚠️</span>}
                              <span>{m.title}</span>
                              {m.tier === 'candidate' && (
                                <span className="tag">{t('memory.list.badgeCandidate')}</span>
                              )}
                            </div>
                          </td>
                          <td className="mono small">{m.scope ?? t('memory.list.allRepo')}</td>
                          <td className="small">
                            {m.hits} / {m.exposures ?? 0} / {m.feedbackCount}
                          </td>
                          <td className="small mono">
                            {m.sourceTaskId ? (
                              <Link to={`/tasks/${m.sourceTaskId}`}>#{m.sourceTaskId}</Link>
                            ) : (
                              '—'
                            )}
                          </td>
                          <td>
                            <span className={`tag ${m.status === 'active' ? 'ok' : 'muted'}`}>
                              {m.status === 'active'
                                ? t('memory.list.statusActive')
                                : m.status === 'archived'
                                  ? t('memory.list.statusArchived')
                                  : m.status}
                            </span>
                          </td>
                          <td className="actions-cell">
                            {canEdit ? (
                              <div className="row-actions">
                                {m.tier === 'candidate' && (
                                  <button
                                    type="button"
                                    className="link"
                                    onClick={() => void promoteEntry(m)}
                                  >
                                    {t('memory.list.promote')}
                                  </button>
                                )}
                                <button type="button" className="link" onClick={() => editEntry(m)}>
                                  {t('common.edit')}
                                </button>
                                <button
                                  type="button"
                                  className="link"
                                  onClick={() => void toggleStatus(m)}
                                >
                                  {m.status === 'active'
                                    ? t('common.disable')
                                    : t('memory.list.restore')}
                                </button>
                                <button
                                  type="button"
                                  className="link danger"
                                  onClick={() => void removeEntry(m)}
                                >
                                  {t('common.delete')}
                                </button>
                              </div>
                            ) : (
                              <span className="small muted">—</span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </TableWindow>
              )}

              {totalPages > 1 && (
                <div className="memory-pager">
                  <span className="muted small">
                    {t('memory.pager.info', {
                      page: safePage,
                      pages: totalPages,
                      total: filteredItems.length,
                    })}
                  </span>
                  <button
                    type="button"
                    className="secondary"
                    disabled={safePage <= 1}
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                  >
                    {t('memory.pager.prev')}
                  </button>
                  <button
                    type="button"
                    className="secondary"
                    disabled={safePage >= totalPages}
                    onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  >
                    {t('memory.pager.next')}
                  </button>
                </div>
              )}
            </section>
          </div>
        </div>
      )}

      <section className="card" aria-labelledby="memory-preview-title">
        <h2 id="memory-preview-title">{t('memory.preview.title')}</h2>
        <p className="muted small">
          {preview.data
            ? t('memory.preview.budget', {
                tokens: preview.data.tokens,
                budget: preview.data.budget,
                wikiCount: preview.data.wikiCount ?? 0,
                count: preview.data.count,
              })
            : t('memory.preview.subtitle')}
        </p>
        <pre className="raw">{preview.data?.text || t('memory.preview.empty')}</pre>
      </section>
    </div>
  );
}

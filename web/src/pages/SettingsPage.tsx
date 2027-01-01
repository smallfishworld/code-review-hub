import { TableWindow } from '../components/TableWindow';
import { useEffect, useId, useState } from 'react';
import {
  api,
  type BaseUrlSetting,
  type DepInfo,
  type DepRepairResult,
  type NetworkInfo,
  type Provider,
  type VerifierConfig,
} from '../api/client';
import { errorText, useApi, usePageTitle } from '../api/hooks';
import { usePermission } from '../auth/AuthContext';
import { InstallApp } from '../components/InstallApp';
import { useFlash } from '../components/Toast';
import { LanguageSwitcher, useI18n } from '../i18n';

/** Settings: interface language + runtime dependency inspection and official-channel repair. */
export function SettingsPage() {
  const { t } = useI18n();
  usePageTitle(t('settings.pageTitle'));
  const deps = useApi(() => api.get<{ results: DepInfo[]; ok: boolean }>('/api/deps'));
  const canRepair = usePermission('engine:edit');
  const canManageUsers = usePermission('user:manage');
  const flash = useFlash();
  const [checking, setChecking] = useState(false);
  const [repairingCmd, setRepairingCmd] = useState<string | null>(null);
  const [lastRepair, setLastRepair] = useState<DepRepairResult | null>(null);

  const recheckDeps = async () => {
    setChecking(true);
    try {
      const res = await api.post<{ results: DepInfo[]; ok: boolean }>('/api/deps/check');
      deps.setData(res);
      flash.ok(res.ok ? t('settings.deps.toastOk') : t('settings.deps.toastFail'));
    } catch (err) {
      flash.fail(errorText(err));
    } finally {
      setChecking(false);
    }
  };

  const repairDep = async (command: string) => {
    setRepairingCmd(command);
    setLastRepair(null);
    try {
      const res = await api.post<DepRepairResult>(`/api/deps/${encodeURIComponent(command)}/repair`);
      setLastRepair(res);
      deps.setData(res.report);
      if (res.ok) {
        flash.ok(t('settings.deps.repairOkToast', { command }));
      } else {
        flash.fail(res.error ?? t('settings.deps.repairFailToast', { command }));
      }
    } catch (err) {
      flash.fail(errorText(err));
    } finally {
      setRepairingCmd(null);
    }
  };

  const localizedDepNote = (dep: DepInfo): string | null => {
    if (dep.command === 'ocr') return t('settings.deps.note.ocr');
    if (dep.command === 'svn') return t('settings.deps.note.svn');
    return dep.note ?? null;
  };

  const localizedDepError = (dep: DepInfo): string | null => {
    if (!dep.error) return null;
    const m = /版本过低：需要\s*>=\s*([^\s，,]+)[，,]\s*当前\s*(.+)/.exec(dep.error);
    if (m) {
      return t('settings.deps.versionTooLow', { minVersion: m[1], actual: m[2] });
    }
    return dep.error;
  };

  return (
    <div>
      <div className="page-head">
        <div className="page-title-group">
          <h1>{t('settings.pageTitle')}</h1>
          <p className="page-subtitle">{t('settings.subtitle')}</p>
        </div>
      </div>

      <section className="card trigger-rule-card" aria-labelledby="lang-setting-title">
        <div className="trigger-rule-head">
          <h2 id="lang-setting-title">{t('settings.lang.title')}</h2>
          <span className="muted small">{t('settings.lang.subtitle')}</span>
        </div>
        <LanguageSwitcher />
      </section>

      <InstallApp settings />

      {canManageUsers && <BaseUrlCard />}

      <VerifierSettingsCard canEdit={canRepair} />

      <section className="card" aria-labelledby="deps-title">
        <div className="card-head">
          <h2 id="deps-title">{t('settings.deps.title')}</h2>
          <button
            type="button"
            className="secondary small"
            onClick={() => void recheckDeps()}
            disabled={checking || repairingCmd !== null}
          >
            {checking ? t('settings.deps.checking') : t('settings.deps.recheck')}
          </button>
        </div>
        {deps.loading && <p className="muted">{t('settings.deps.checking')}</p>}
        {repairingCmd && (
          <div className="alert info" role="status">
            {t('settings.deps.repairingBanner', { command: repairingCmd })}
          </div>
        )}
        {deps.error && (
          <div className="alert error" role="alert">
            {deps.error}
          </div>
        )}
        {deps.data && (
          <TableWindow label={t('settings.deps.caption')}>
            <table className="table">
              <caption className="visually-hidden">{t('settings.deps.caption')}</caption>
              <thead>
                <tr>
                  <th scope="col">{t('settings.deps.colCommand')}</th>
                  <th scope="col">{t('common.status')}</th>
                  <th scope="col">{t('settings.deps.colVersion')}</th>
                  <th scope="col">{t('settings.deps.colNote')}</th>
                  <th scope="col" className="actions-cell">
                    {t('common.actions')}
                  </th>
                </tr>
              </thead>
              <tbody>
                {deps.data.results.map((dep) => {
                  const healthy = dep.found && dep.executable;
                  const isRepairing = repairingCmd === dep.command;
                  const noteText = localizedDepNote(dep);
                  const errText = localizedDepError(dep);
                  return (
                    <tr key={dep.command}>
                      <td className="mono">{dep.command}</td>
                      <td>
                        <span className={healthy ? 'tag ok' : 'tag failed'}>
                          {healthy ? t('settings.deps.available') : t('settings.deps.unavailable')}
                        </span>
                      </td>
                      <td className="small">{dep.version ?? '—'}</td>
                      <td className="small dep-note-cell">
                        <div>
                          {dep.conditional ? t('settings.deps.conditional') : t('settings.deps.required')}
                          {dep.minVersion ? t('settings.deps.minVersion', { version: dep.minVersion }) : ''}
                        </div>
                        {noteText && <div className="muted">{noteText}</div>}
                        {errText && <div className="dep-note-error">{errText}</div>}
                      </td>
                      <td className="actions-cell">
                        {!healthy ? (
                          <div className="row-actions">
                            {canRepair && (
                              <button
                                type="button"
                                className="primary small"
                                disabled={repairingCmd !== null || checking}
                                onClick={() => void repairDep(dep.command)}
                              >
                                {isRepairing ? t('settings.deps.repairing') : t('settings.deps.repair')}
                              </button>
                            )}
                            {dep.officialUrl && (
                              <a
                                href={dep.officialUrl}
                                target="_blank"
                                rel="noreferrer"
                                className="small"
                              >
                                {t('settings.deps.officialDownload')}
                              </a>
                            )}
                          </div>
                        ) : (
                          <span className="small muted">{t('settings.deps.healthy')}</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </TableWindow>
        )}

        {lastRepair && (
          <div style={{ marginTop: 16 }}>
            <div className={`alert ${lastRepair.ok ? 'ok' : 'warn'}`} role="status">
              <div>
                <strong>
                  {lastRepair.ok
                    ? t('settings.deps.repairOkTitle', { command: lastRepair.command })
                    : t('settings.deps.repairFailTitle', { command: lastRepair.command })}
                </strong>
                {lastRepair.method && (
                  <div className="small">
                    {t('settings.deps.execCmd')}
                    <code>{lastRepair.method}</code>
                  </div>
                )}
                {lastRepair.error && <div className="small">{lastRepair.error}</div>}
                {!lastRepair.ok && lastRepair.manualCommand && (
                  <div className="small" style={{ marginTop: 6 }}>
                    {t('settings.deps.manualCmd')}
                    <code>{lastRepair.manualCommand}</code>
                    {lastRepair.officialUrl && (
                      <>
                        {' · '}
                        <a href={lastRepair.officialUrl} target="_blank" rel="noreferrer">
                          {t('settings.deps.goOfficial')}
                        </a>
                      </>
                    )}
                  </div>
                )}
              </div>
            </div>
            {lastRepair.output && (
              <details open={!lastRepair.ok}>
                <summary className="small">{t('settings.deps.viewOutput')}</summary>
                <pre className="raw">{lastRepair.output}</pre>
              </details>
            )}
          </div>
        )}
      </section>
    </div>
  );
}

/**
 * Public base URL for report / share links inside notifications. Admin-only
 * (user:manage, enforced server-side by the /api/admin route rule); takes
 * effect on the next link build — no restart needed.
 */
function BaseUrlCard() {
  const { t } = useI18n();
  const flash = useFlash();
  const info = useApi(() => api.get<BaseUrlSetting>('/api/admin/settings/base-url'));
  const [value, setValue] = useState('');
  const [saving, setSaving] = useState(false);
  const [detecting, setDetecting] = useState(false);
  const [detected, setDetected] = useState<NetworkInfo | null>(null);
  const ids = { url: useId() };

  // Seed the input once data arrives (and after save/clear).
  useEffect(() => {
    if (info.data) setValue(info.data.value ?? '');
  }, [info.data]);

  const persist = async (next: string) => {
    setSaving(true);
    try {
      const res = await api.put<BaseUrlSetting>('/api/admin/settings/base-url', { value: next.trim() });
      info.setData(res);
      flash.ok(
        res.value ? t('settings.baseUrl.toastSaved', { url: res.effective }) : t('settings.baseUrl.toastCleared')
      );
    } catch (err) {
      flash.fail(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const detectNetwork = async () => {
    setDetecting(true);
    try {
      setDetected(await api.get<NetworkInfo>('/api/admin/settings/network'));
    } catch (err) {
      flash.fail(errorText(err));
    } finally {
      setDetecting(false);
    }
  };

  /** Fill the input with a detected LAN address; reuse the console's own port. */
  const applyAddress = (address: string) => {
    const port = window.location.port;
    setValue(`${window.location.protocol}//${address}${port ? `:${port}` : ''}`);
  };

  const sourceLabel = info.data
    ? info.data.source === 'setting'
      ? t('settings.baseUrl.sourceSetting')
      : info.data.source === 'env'
        ? t('settings.baseUrl.sourceEnv')
        : t('settings.baseUrl.sourceDefault')
    : null;

  return (
    <section className="card" aria-labelledby="baseurl-title">
      <div className="card-head">
        <div>
          <h2 id="baseurl-title">{t('settings.baseUrl.title')}</h2>
          <p className="muted small" style={{ margin: '2px 0 0' }}>
            {t('settings.baseUrl.subtitle')}
          </p>
        </div>
        <button
          type="button"
          className="secondary small"
          onClick={() => void detectNetwork()}
          disabled={detecting || saving}
        >
          {detecting ? t('settings.baseUrl.detecting') : t('settings.baseUrl.detect')}
        </button>
      </div>

      {info.loading && <p className="muted">{t('settings.baseUrl.loading')}</p>}
      {info.error && (
        <div className="alert error" role="alert">
          {info.error}
        </div>
      )}

      {info.data && (
        <p className="small" style={{ margin: '12px 0 4px' }}>
          {t('settings.baseUrl.effectiveLabel')} <code>{info.data.effective}</code>{' '}
          {sourceLabel && <span className="muted">（{sourceLabel}）</span>}
        </p>
      )}
      {info.data && info.data.source !== 'setting' && (
        <p className="muted small form-hint">{t('settings.baseUrl.envHint')}</p>
      )}

      <form
        className="form"
        onSubmit={(e) => {
          e.preventDefault();
          void persist(value);
        }}
      >
        <label htmlFor={ids.url}>
          {t('settings.baseUrl.inputLabel')}
          <input
            id={ids.url}
            name="baseUrl"
            type="text"
            inputMode="url"
            spellCheck={false}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder="http://192.168.1.10:3000"
          />
        </label>
        <p className="muted small form-hint">{t('settings.baseUrl.inputHint')}</p>
        <div className="row-actions">
          <button type="submit" className="primary small" disabled={saving}>
            {saving ? t('settings.baseUrl.saving') : t('settings.baseUrl.save')}
          </button>
          <button
            type="button"
            className="secondary small"
            disabled={saving || !value}
            onClick={() => void persist('')}
          >
            {t('settings.baseUrl.clear')}
          </button>
        </div>
      </form>

      {detected && (
        <div style={{ marginTop: 16 }}>
          <p className="small" style={{ margin: '0 0 8px' }}>
            {t('settings.baseUrl.detectResultTitle', { name: detected.hostname })}
          </p>
          {detected.addresses.length === 0 ? (
            <p className="muted small">{t('settings.baseUrl.noAddresses')}</p>
          ) : (
            <div className="address-list">
              {detected.addresses.map((a) => (
                <div key={`${a.name}-${a.address}`} className="row-actions" style={{ marginBottom: 6 }}>
                  <code>{a.address}</code>
                  <span className="muted small">{a.name}</span>
                  <button type="button" className="secondary small" onClick={() => applyAddress(a.address)}>
                    {t('settings.baseUrl.useAddress')}
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function VerifierSettingsCard({ canEdit }: { canEdit: boolean }) {
  const flash = useFlash();
  const cfg = useApi(() => api.get<VerifierConfig>('/api/settings/verifier'));
  const providers = useApi(() => api.get<Provider[]>('/api/providers'));
  const [form, setForm] = useState<VerifierConfig | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (cfg.data && !form) setForm(cfg.data);
  }, [cfg.data, form]);

  const ids = {
    enabled: useId(),
    mode: useId(),
    provider: useId(),
    downgrade: useId(),
    rewrite: useId(),
    minConf: useId(),
    highConf: useId(),
    turns: useId(),
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form) return;
    setSaving(true);
    try {
      const saved = await api.put<VerifierConfig>('/api/settings/verifier', form);
      cfg.setData(saved);
      setForm(saved);
      flash.ok('二次核对配置已保存');
    } catch (err) {
      flash.fail(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="card" aria-labelledby="verifier-settings-title">
      <div className="card-head">
        <div>
          <h2 id="verifier-settings-title">评审后 LLM 二次核对</h2>
          <p className="muted small" style={{ margin: '4px 0 0' }}>
            在全部评审引擎产出报告后自动执行二次证伪核对，过滤误报并支持一键恢复审计。
          </p>
        </div>
        {cfg.data && (
          <span className={`tag ${cfg.data.enabled ? 'ok' : ''}`}>
            {cfg.data.enabled ? '默认已开启' : '已关闭'}
          </span>
        )}
      </div>

      {cfg.error && <div className="alert error" role="alert">{cfg.error}</div>}
      {!form ? (
        <p className="muted small">加载中…</p>
      ) : (
        <form className="form" onSubmit={save}>
          <label className="checkbox" htmlFor={ids.enabled}>
            <input
              id={ids.enabled}
              type="checkbox"
              disabled={!canEdit}
              checked={form.enabled}
              onChange={(e) => setForm({ ...form, enabled: e.target.checked })}
            />
            启用评审后二次核对（默认对全部引擎生效，可在仓库管理中按仓库覆盖）
          </label>
          <div className="two-col">
            <label htmlFor={ids.mode}>
              核对模式
              <select
                id={ids.mode}
                disabled={!canEdit}
                value={form.mode}
                onChange={(e) => setForm({ ...form, mode: e.target.value as VerifierConfig['mode'] })}
              >
                <option value="auto">智能分级（推荐：先快速筛选，高危/存疑升级深度查证）</option>
                <option value="context">快速上下文（Diff + 前后源码窗口 + 记忆）</option>
                <option value="agent">全量深度查证（只读工具跨文件追踪调用方）</option>
              </select>
            </label>
            <label htmlFor={ids.provider}>
              核对模型（Provider）
              <select
                id={ids.provider}
                disabled={!canEdit}
                value={form.providerId ?? ''}
                onChange={(e) =>
                  setForm({ ...form, providerId: e.target.value ? Number(e.target.value) : null })
                }
              >
                <option value="">跟随当前任务模型</option>
                {(providers.data ?? []).map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} · {p.model}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="two-col">
            <label htmlFor={ids.minConf}>
              普通缺陷驳回置信度阈值（0.50–0.99）
              <input
                id={ids.minConf}
                type="number"
                step="0.01"
                min={0.5}
                max={0.99}
                disabled={!canEdit}
                value={form.minRejectConfidence}
                onChange={(e) => setForm({ ...form, minRejectConfidence: Number(e.target.value) })}
              />
            </label>
            <label htmlFor={ids.highConf}>
              严重/安全缺陷驳回阈值（0.50–0.99）
              <input
                id={ids.highConf}
                type="number"
                step="0.01"
                min={0.5}
                max={0.99}
                disabled={!canEdit}
                value={form.highRiskRejectConfidence}
                onChange={(e) => setForm({ ...form, highRiskRejectConfidence: Number(e.target.value) })}
              />
            </label>
          </div>
          <div className="two-col">
            <label htmlFor={ids.turns}>
              深度查证最大轮数（3–24）
              <input
                id={ids.turns}
                type="number"
                step="1"
                min={3}
                max={24}
                disabled={!canEdit}
                value={form.maxAgentTurns}
                onChange={(e) => setForm({ ...form, maxAgentTurns: Number(e.target.value) })}
              />
            </label>
            <div className="verifier-checkbox-col">
              <label className="checkbox" htmlFor={ids.downgrade}>
                <input
                  id={ids.downgrade}
                  type="checkbox"
                  disabled={!canEdit}
                  checked={form.allowDowngrade}
                  onChange={(e) => setForm({ ...form, allowDowngrade: e.target.checked })}
                />
                允许自动下调虚高的严重等级（保留原等级）
              </label>
              <label className="checkbox" htmlFor={ids.rewrite}>
                <input
                  id={ids.rewrite}
                  type="checkbox"
                  disabled={!canEdit}
                  checked={form.allowRewrite}
                  onChange={(e) => setForm({ ...form, allowRewrite: e.target.checked })}
                />
                按需将啰嗦描述精简为三段式
              </label>
            </div>
          </div>
          {canEdit && (
            <div className="actions">
              <button type="submit" className="primary small" disabled={saving}>
                {saving ? '保存中…' : '保存核对配置'}
              </button>
            </div>
          )}
        </form>
      )}
    </section>
  );
}

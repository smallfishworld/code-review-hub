import { PiUsagePanel } from './PiUsagePanel';
import { TableWindow } from '../components/TableWindow';
import { Fragment, useState } from 'react';
import { api, type Engine, type OcrConfig, type PiCliConfig, type PiConfig, type Provider } from '../api/client';
import { errorText, useApi, usePageTitle } from '../api/hooks';
import { useConfirm } from '../components/ConfirmDialog';
import { useFlash } from '../components/Toast';
import { useI18n } from '../i18n';

const KIND_VALUES = ['ocr', 'pi', 'pi-cli', 'claude-code', 'codex', 'custom-http', 'custom-script'] as const;
const DEFAULT_PI: PiConfig = {
  mode: 'autonomous',
  language: '简体中文',
  thinkingLevel: 'medium',
  maxTurns: 200,
  tokenBudget: 0,
  timeoutSec: 3600,
  useMemory: true,
  instructions: '',
  reasoning: 'auto',
  contextWindow: 128000,
  maxOutputTokens: 0,
  unreviewable: 'skip',
  largeHunks: 'split',
  maxChunks: 100,
  maxPatchKiB: 3200,
  chunkKiB: 0,
  maxTokensField: 'default',
  ignorePatterns: [],
};
const DEFAULT_PI_CLI: PiCliConfig = {
  language: '简体中文',
  thinkingLevel: 'medium',
  timeoutSec: 3600,
  useMemory: true,
  instructions: '',
  unreviewable: 'skip',
  maxPatchKiB: 3200,
  credentialMode: 'hub-provider',
  piBin: '',
  ignorePatterns: [],
};
const DEFAULT_OCR: OcrConfig = {
  concurrency: 8,
  llmMaxConcurrency: 4,
  ruleMode: 'focused',
  effort: '',
  instructions: '',
};

export function EnginesPage() {
  const { t } = useI18n();
  usePageTitle(t('engines.pageTitle'));
  const engines = useApi(() => api.get<Engine[]>('/api/engines'));
  const providers = useApi(() => api.get<Provider[]>('/api/providers'));
  const flash = useFlash();
  const confirm = useConfirm();
  const [name, setName] = useState('');
  const [kind, setKind] = useState('ocr');
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<number | null>(null);
  const [config, setConfig] = useState<PiConfig>(DEFAULT_PI);
  const [piCliConfig, setPiCliConfig] = useState<PiCliConfig>(DEFAULT_PI_CLI);
  const [ocrConfig, setOcrConfig] = useState<OcrConfig>(DEFAULT_OCR);
  const [testState, setTestState] = useState<Record<number, string>>({});
  const [testProviderId, setTestProviderId] = useState('');
  const [testingId, setTestingId] = useState<number | null>(null);
  const hasPiEngine = Boolean(engines.data?.some((engine) => engine.kind === 'pi' || engine.kind === 'pi-cli'));
  const resetForm = () => {
    setEditing(null);
    setName('');
    setKind('ocr');
    setConfig(DEFAULT_PI);
    setPiCliConfig(DEFAULT_PI_CLI);
    setOcrConfig(DEFAULT_OCR);
  };

  const kindLabel = (value: string) =>
    value === 'ocr'
      ? t('engines.kind.ocr')
      : value === 'pi'
        ? t('engines.kind.pi')
        : value === 'pi-cli'
          ? t('engines.kind.piCli')
          : t('engines.kind.unimplemented', { kind: value });

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      // Each kind carries only its own settings shape.
      const settings = kind === 'pi' ? config : kind === 'pi-cli' ? piCliConfig : kind === 'ocr' ? ocrConfig : undefined;
      const payload = { name: name.trim(), kind, ...(settings ? { config: settings } : {}) };
      if (editing === null) await api.post('/api/engines', payload);
      else await api.put(`/api/engines/${editing}`, payload);
      flash.ok(t(editing === null ? 'engines.toast.created' : 'engines.toast.updated'));
      resetForm();
      await engines.reload();
    } catch (err) {
      flash.fail(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const edit = (eng: Engine) => {
    setEditing(eng.id);
    setName(eng.name);
    setKind(eng.kind);
    setConfig({ ...DEFAULT_PI, mode: 'legacy-chunk', ...(eng.kind === 'pi' ? (eng.config as Partial<PiConfig>) : {}) });
    setPiCliConfig({ ...DEFAULT_PI_CLI, ...(eng.kind === 'pi-cli' ? (eng.config as Partial<PiCliConfig>) : {}) });
    setOcrConfig({ ...DEFAULT_OCR, ...(eng.kind === 'ocr' ? (eng.config as Partial<OcrConfig>) : {}) });
  };

  const test = async (eng: Engine) => {
    if (testingId !== null) return;
    setTestingId(eng.id);
    setTestState((s) => ({ ...s, [eng.id]: t('engines.test.pending') }));
    try {
      const providerId = testProviderId
        ? Number(testProviderId)
        : providers.data?.find((provider) => provider.isDefault)?.id ?? providers.data?.[0]?.id;
      const result = await api.post<{ ok: boolean; error?: string; version?: string }>(
        `/api/engines/${eng.id}/test`,
        providerId ? { providerId } : {}
      );
      setTestState((s) => ({
        ...s,
        [eng.id]: result.ok
          ? t('engines.test.ok', { version: result.version ?? '' })
          : t('engines.test.fail', { error: result.error ?? '' }),
      }));
    } catch (err) {
      setTestState((s) => ({ ...s, [eng.id]: errorText(err) }));
    } finally {
      setTestingId(null);
    }
  };

  const toggle = async (eng: Engine) => {
    try {
      await api.put(`/api/engines/${eng.id}`, { enabled: !eng.enabled });
      await engines.reload();
    } catch (err) {
      flash.fail(errorText(err));
    }
  };

  const makeDefault = async (eng: Engine) => {
    try {
      await api.post(`/api/engines/${eng.id}/default`);
      flash.ok(t('engines.toast.setDefault', { name: eng.name }));
      await engines.reload();
    } catch (err) {
      flash.fail(errorText(err));
    }
  };

  const remove = async (eng: Engine) => {
    const ok = await confirm({
      title: t('engines.confirm.deleteTitle', { name: eng.name }),
      body: t('engines.confirm.deleteBody'),
      confirmLabel: t('common.delete'),
      danger: true,
    });
    if (!ok) return;
    try {
      await api.del(`/api/engines/${eng.id}`);
      if (editing === eng.id) resetForm();
      flash.ok(t('engines.toast.deleted'));
      await engines.reload();
    } catch (err) {
      flash.fail(errorText(err));
    }
  };

  return (
    <div>
      <div className="page-head">
        <div className="page-title-group">
          <h1>{t('engines.pageTitle')}</h1>
          <p className="page-subtitle">{t('engines.subtitle')}</p>
        </div>
      </div>

      <div className="split providers-split">
        <section className="card" aria-labelledby="engine-form-title">
          <h2 id="engine-form-title">
            {t(editing === null ? 'engines.form.title' : 'engines.form.editTitle')}
          </h2>
          <form className="form" onSubmit={create}>
            <div className="two-col">
              <label>
                {t('common.name')}
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={t('engines.form.namePlaceholder')}
                  required
                />
              </label>
              <label>
                {t('common.type')}
                <select
                  value={kind}
                  disabled={editing !== null}
                  onChange={(e) => setKind(e.target.value)}
                >
                  {KIND_VALUES.map((value) => (
                    <option key={value} value={value}>
                      {kindLabel(value)}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            {kind === 'pi' && (
              <>
                <label>
                  {t('engines.pi.mode')}
                  <select
                    value={config.mode}
                    onChange={(e) => {
                      const nextMode = e.target.value as PiConfig['mode'];
                      setConfig({
                        ...config,
                        mode: nextMode,
                        maxTurns: nextMode === 'legacy-chunk' && config.maxTurns < 1 ? 500 : config.maxTurns,
                      });
                    }}
                  >
                    <option value="autonomous">{t('engines.pi.modeAutonomous')}</option>
                    <option value="legacy-chunk">{t('engines.pi.modeLegacy')}</option>
                  </select>
                </label>
                {config.mode === 'autonomous' && (
                  <p className="muted small">{t('engines.pi.autonomousHint')}</p>
                )}
                <div className="two-col">
                  <label>
                    {t('engines.pi.language')}
                    <input
                      value={config.language}
                      onChange={(e) => setConfig({ ...config, language: e.target.value })}
                      required
                    />
                  </label>
                  <label>
                    {t('engines.pi.thinking')}
                    <select
                      value={config.thinkingLevel}
                      onChange={(e) =>
                        setConfig({ ...config, thinkingLevel: e.target.value as PiConfig['thinkingLevel'] })
                      }
                    >
                      <option value="off">off</option>
                      <option value="low">low</option>
                      <option value="medium">medium</option>
                      <option value="high">high</option>
                    </select>
                  </label>
                  <label>
                    {t(config.mode === 'autonomous' ? 'engines.pi.maxTurnsAutonomous' : 'engines.pi.maxTurns')}
                    <input
                      type="number"
                      min={config.mode === 'autonomous' ? 0 : 1}
                      value={config.maxTurns}
                      onChange={(e) => setConfig({ ...config, maxTurns: Number(e.target.value) })}
                    />
                  </label>
                  <label>
                    {t('engines.pi.timeout')}
                    <input
                      type="number"
                      min={30}
                      value={config.timeoutSec}
                      onChange={(e) => setConfig({ ...config, timeoutSec: Number(e.target.value) })}
                    />
                  </label>
                </div>
                <div className="two-col">
                  <label>
                    {t('engines.pi.reasoning')}
                    <select
                      value={config.reasoning}
                      onChange={(e) =>
                        setConfig({ ...config, reasoning: e.target.value as PiConfig['reasoning'] })
                      }
                    >
                      <option value="auto">{t('engines.pi.reasoningAuto')}</option>
                      <option value="supported">{t('engines.pi.reasoningSupported')}</option>
                      <option value="none">{t('engines.pi.reasoningNone')}</option>
                    </select>
                  </label>
                  <label>
                    {t('engines.pi.contextWindow')}
                    <input
                      type="number"
                      min={2048}
                      value={config.contextWindow}
                      onChange={(e) => setConfig({ ...config, contextWindow: Number(e.target.value) })}
                    />
                  </label>
                  <label>
                    {t('engines.pi.maxOutputTokens')}
                    <input
                      type="number"
                      min={0}
                      value={config.maxOutputTokens}
                      onChange={(e) => setConfig({ ...config, maxOutputTokens: Number(e.target.value) })}
                    />
                  </label>
                  <label>
                    {t('engines.pi.unreviewable')}
                    <select
                      value={config.unreviewable}
                      onChange={(e) =>
                        setConfig({ ...config, unreviewable: e.target.value as PiConfig['unreviewable'] })
                      }
                    >
                      <option value="skip">{t('engines.pi.unreviewableSkip')}</option>
                      <option value="fail">{t('engines.pi.unreviewableFail')}</option>
                    </select>
                  </label>
                  <label>
                    {t('engines.pi.maxPatchKiB')}
                    <input type="number" min={1} required value={config.maxPatchKiB}
                      onChange={(e) => setConfig({ ...config, maxPatchKiB: Number(e.target.value) })} />
                  </label>
                  <label>
                    {t('engines.pi.maxTokensField')}
                    <select
                      value={config.maxTokensField}
                      onChange={(e) =>
                        setConfig({ ...config, maxTokensField: e.target.value as PiConfig['maxTokensField'] })
                      }
                    >
                      <option value="default">{t('engines.pi.maxTokensDefault')}</option>
                      <option value="max_tokens">{t('engines.pi.maxTokensLegacy')}</option>
                    </select>
                  </label>
                  <label>
                    {t('engines.pi.tokenBudget')}
                    <input type="number" min={0} value={config.tokenBudget}
                      onChange={(e) => setConfig({ ...config, tokenBudget: Number(e.target.value) })} />
                  </label>
                  {config.mode === 'legacy-chunk' && (
                    <>
                      <label>
                        {t('engines.pi.largeHunks')}
                        <select
                          value={config.largeHunks}
                          onChange={(e) =>
                            setConfig({ ...config, largeHunks: e.target.value as PiConfig['largeHunks'] })
                          }
                        >
                          <option value="fail">{t('engines.pi.largeHunksFail')}</option>
                          <option value="split">{t('engines.pi.largeHunksSplit')}</option>
                        </select>
                      </label>
                      <label>
                        {t('engines.pi.maxChunks')}
                        <input type="number" min={1} required value={config.maxChunks}
                          onChange={(e) => setConfig({ ...config, maxChunks: Number(e.target.value) })} />
                      </label>
                      <label>
                        {t('engines.pi.chunkKiB')}
                        <input type="number" min={0} required value={config.chunkKiB}
                          onChange={(e) => setConfig({ ...config, chunkKiB: Number(e.target.value) })} />
                      </label>
                    </>
                  )}
                </div>
                {config.mode === 'autonomous' && (
                  <label>
                    {t('engines.pi.ignorePatterns')}
                    <input
                      value={config.ignorePatterns.join(', ')}
                      placeholder="*.pb.go, dist/**"
                      onChange={(e) =>
                        setConfig({
                          ...config,
                          ignorePatterns: e.target.value.split(',').map((s) => s.trim()).filter(Boolean),
                        })
                      }
                    />
                  </label>
                )}
                {config.mode === 'legacy-chunk' && (
                  <p className="muted small">{t('engines.pi.chunkHint', {
                    size: config.chunkKiB || Number((Math.max(2048, Math.floor(config.contextWindow / 2)) / 1024).toFixed(2)),
                    count: Math.min(config.maxTurns, config.maxChunks),
                  })}</p>
                )}
                <p className="muted small">{t('engines.pi.budgetHint')}</p>
                <p className="muted small">{t('engines.pi.localHint')}</p>
                <label className="checkbox">
                  <input
                    type="checkbox"
                    checked={config.useMemory}
                    onChange={(e) => setConfig({ ...config, useMemory: e.target.checked })}
                  />
                  {t('engines.pi.useMemory')}
                </label>
                <label>
                  {t('engines.pi.instructions')}
                  <textarea
                    rows={5}
                    value={config.instructions}
                    onChange={(e) => setConfig({ ...config, instructions: e.target.value })}
                  />
                </label>
              </>
            )}
            {kind === 'pi-cli' && (
              <>
                <p className="muted small">{t('engines.piCli.hint')}</p>
                <div className="two-col">
                  <label>
                    {t('engines.pi.language')}
                    <input
                      value={piCliConfig.language}
                      onChange={(e) => setPiCliConfig({ ...piCliConfig, language: e.target.value })}
                      required
                    />
                  </label>
                  <label>
                    {t('engines.pi.thinking')}
                    <select
                      value={piCliConfig.thinkingLevel}
                      onChange={(e) =>
                        setPiCliConfig({ ...piCliConfig, thinkingLevel: e.target.value as PiCliConfig['thinkingLevel'] })
                      }
                    >
                      <option value="off">off</option>
                      <option value="low">low</option>
                      <option value="medium">medium</option>
                      <option value="high">high</option>
                    </select>
                  </label>
                  <label>
                    {t('engines.piCli.credentialMode')}
                    <select
                      value={piCliConfig.credentialMode}
                      onChange={(e) =>
                        setPiCliConfig({ ...piCliConfig, credentialMode: e.target.value as PiCliConfig['credentialMode'] })
                      }
                    >
                      <option value="hub-provider">{t('engines.piCli.credHub')}</option>
                      <option value="local-pi">{t('engines.piCli.credLocal')}</option>
                    </select>
                  </label>
                  <label>
                    {t('engines.pi.timeout')}
                    <input
                      type="number"
                      min={30}
                      value={piCliConfig.timeoutSec}
                      onChange={(e) => setPiCliConfig({ ...piCliConfig, timeoutSec: Number(e.target.value) })}
                    />
                  </label>
                  <label>
                    {t('engines.pi.unreviewable')}
                    <select
                      value={piCliConfig.unreviewable}
                      onChange={(e) =>
                        setPiCliConfig({ ...piCliConfig, unreviewable: e.target.value as PiCliConfig['unreviewable'] })
                      }
                    >
                      <option value="skip">{t('engines.pi.unreviewableSkip')}</option>
                      <option value="fail">{t('engines.pi.unreviewableFail')}</option>
                    </select>
                  </label>
                  <label>
                    {t('engines.pi.maxPatchKiB')}
                    <input
                      type="number"
                      min={1}
                      required
                      value={piCliConfig.maxPatchKiB}
                      onChange={(e) => setPiCliConfig({ ...piCliConfig, maxPatchKiB: Number(e.target.value) })}
                    />
                  </label>
                </div>
                <label>
                  {t('engines.piCli.piBin')}
                  <input
                    value={piCliConfig.piBin}
                    placeholder="pi"
                    onChange={(e) => setPiCliConfig({ ...piCliConfig, piBin: e.target.value })}
                  />
                </label>
                <label>
                  {t('engines.pi.ignorePatterns')}
                  <input
                    value={piCliConfig.ignorePatterns.join(', ')}
                    placeholder="*.pb.go, dist/**"
                    onChange={(e) =>
                      setPiCliConfig({
                        ...piCliConfig,
                        ignorePatterns: e.target.value.split(',').map((s) => s.trim()).filter(Boolean),
                      })
                    }
                  />
                </label>
                <label className="checkbox">
                  <input
                    type="checkbox"
                    checked={piCliConfig.useMemory}
                    onChange={(e) => setPiCliConfig({ ...piCliConfig, useMemory: e.target.checked })}
                  />
                  {t('engines.pi.useMemory')}
                </label>
                <label>
                  {t('engines.pi.instructions')}
                  <textarea
                    rows={5}
                    value={piCliConfig.instructions}
                    onChange={(e) => setPiCliConfig({ ...piCliConfig, instructions: e.target.value })}
                  />
                </label>
              </>
            )}
            {kind === 'ocr' && (
              <>
                <div className="two-col">
                  <label>
                    {t('engines.ocr.concurrency')}
                    <input
                      type="number"
                      min={1}
                      max={64}
                      value={ocrConfig.concurrency}
                      onChange={(e) => setOcrConfig({ ...ocrConfig, concurrency: Number(e.target.value) })}
                    />
                  </label>
                  <label>
                    {t('engines.ocr.llmMaxConcurrency')}
                    <input
                      type="number"
                      min={0}
                      max={64}
                      value={ocrConfig.llmMaxConcurrency}
                      onChange={(e) => setOcrConfig({ ...ocrConfig, llmMaxConcurrency: Number(e.target.value) })}
                    />
                  </label>
                  <label>
                    {t('engines.ocr.ruleMode')}
                    <select
                      value={ocrConfig.ruleMode}
                      onChange={(e) =>
                        setOcrConfig({ ...ocrConfig, ruleMode: e.target.value as OcrConfig['ruleMode'] })
                      }
                    >
                      <option value="focused">{t('engines.ocr.ruleModeFocused')}</option>
                      <option value="builtin">{t('engines.ocr.ruleModeBuiltin')}</option>
                    </select>
                  </label>
                  <label>
                    {t('engines.ocr.effort')}
                    <select
                      value={ocrConfig.effort}
                      onChange={(e) =>
                        setOcrConfig({ ...ocrConfig, effort: e.target.value as OcrConfig['effort'] })
                      }
                    >
                      <option value="">{t('engines.ocr.effortDefault')}</option>
                      <option value="low">low</option>
                      <option value="medium">medium</option>
                      <option value="high">high</option>
                    </select>
                  </label>
                </div>
                <label>
                  {t('engines.ocr.instructions')}
                  <textarea
                    rows={4}
                    maxLength={8000}
                    value={ocrConfig.instructions}
                    placeholder={t('engines.ocr.instructionsPlaceholder')}
                    onChange={(e) => setOcrConfig({ ...ocrConfig, instructions: e.target.value })}
                  />
                </label>
                <p className="muted small">{t('engines.ocr.hint')}</p>
              </>
            )}
            <div className="actions">
              <button className="primary" type="submit" disabled={busy}>
                {busy
                  ? t('common.saving')
                  : t(editing === null ? 'common.save' : 'engines.form.update')}
              </button>
              {editing !== null && (
                <button type="button" className="secondary" onClick={resetForm}>
                  {t('common.cancelEdit')}
                </button>
              )}
            </div>
          </form>
        </section>

        <section className="card grow engine-list" aria-labelledby="engine-list-title">
          <h2 id="engine-list-title">{t('engines.list.title')}</h2>
          {hasPiEngine && (
            <>
              <label>
                {t('engines.test.provider')}
                <select
                  value={testProviderId}
                  disabled={testingId !== null}
                  onChange={(e) => {
                    setTestProviderId(e.target.value);
                    setTestState({});
                  }}
                >
                  <option value="">{t('engines.test.defaultProvider')}</option>
                  {providers.data?.map((provider) => (
                    <option key={provider.id} value={provider.id}>
                      {provider.name} · {provider.model}
                    </option>
                  ))}
                </select>
              </label>
              <p className="muted small">{t('engines.test.notice')}</p>
            </>
          )}
          {engines.data && engines.data.length === 0 && (
            <p className="muted">{t('engines.list.empty')}</p>
          )}
          {engines.data && engines.data.length > 0 && (
            <TableWindow label={t('engines.list.caption')}>
              <table className="table engine-table">
                <caption className="visually-hidden">{t('engines.list.caption')}</caption>
                <thead>
                  <tr>
                    <th scope="col">{t('common.name')}</th>
                    <th scope="col">{t('common.type')}</th>
                    <th scope="col">{t('engines.list.colCapabilities')}</th>
                    <th scope="col">{t('common.status')}</th>
                    <th scope="col" className="actions-cell">
                      {t('common.actions')}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {engines.data.map((eng) => (
                    <Fragment key={eng.id}>
                      <tr>
                        <td>
                          {eng.name}
                          {eng.isDefault && (
                            <span className="tag ok" style={{ marginLeft: 6 }}>
                              {t('common.default')}
                            </span>
                          )}
                        </td>
                        <td className="small">
                          {eng.kind === 'pi'
                            ? t('engines.kind.pi')
                            : eng.kind === 'pi-cli'
                              ? t('engines.kind.piCli')
                              : eng.kind}
                        </td>
                        <td className="small">
                          {eng.capabilities ? (
                            <>
                              {eng.capabilities.vcs.join('/')} · MCP&nbsp;{eng.capabilities.mcp === 'none' ? '✗' : '✓'}
                              {' · '}{t('engines.list.memoryCap')}&nbsp;{eng.capabilities.memoryInjection === 'none' ? '✗' : '✓'}
                            </>
                          ) : (
                            t('engines.list.adapterMissing')
                          )}
                        </td>
                        <td>
                          <span className={`tag ${eng.enabled ? 'ok' : 'muted'}`}>
                            {eng.enabled ? t('common.enabled') : t('common.disabled')}
                          </span>
                        </td>
                        <td className="actions-cell">
                          <div className="row-actions">
                            <button type="button" className="link" onClick={() => void toggle(eng)}>
                              {eng.enabled ? t('common.disable') : t('common.enable')}
                              <span className="visually-hidden">
                                {t('engines.list.srEngine', { name: eng.name })}
                              </span>
                            </button>
                            {!eng.isDefault && eng.enabled && (
                              <button
                                type="button"
                                className="link"
                                onClick={() => void makeDefault(eng)}
                              >
                                {t('common.setDefault')}
                                <span className="visually-hidden">
                                  {t('engines.list.srEngine', { name: eng.name })}
                                </span>
                              </button>
                            )}
                            {(eng.kind === 'ocr' || eng.kind === 'pi' || eng.kind === 'pi-cli') && (
                              <button type="button" className="link" onClick={() => edit(eng)}>
                                {t('common.edit')}
                              </button>
                            )}
                            {(eng.kind === 'pi' || eng.kind === 'pi-cli') && (
                              <button
                                type="button"
                                className="link"
                                onClick={() => void test(eng)}
                                disabled={!eng.enabled || testingId !== null}
                              >
                                {testingId === eng.id
                                  ? t('engines.test.pending')
                                  : t(eng.kind === 'pi-cli' ? 'engines.piCli.testButton' : 'engines.test.button')}
                              </button>
                            )}
                            <button
                              type="button"
                              className="link danger"
                              onClick={() => void remove(eng)}
                            >
                              {t('common.delete')}
                              <span className="visually-hidden">
                                {t('engines.list.srEngine', { name: eng.name })}
                              </span>
                            </button>
                          </div>
                        </td>
                      </tr>
                      {testState[eng.id] && (
                        <tr className="test-row">
                          <td colSpan={5}>
                            <div className="test-result small" role="status">{testState[eng.id]}</div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  ))}
                </tbody>
              </table>
            </TableWindow>
          )}
          {hasPiEngine && (
            <PiUsagePanel engines={engines.data!.filter((eng) => eng.kind === 'pi' || eng.kind === 'pi-cli')} />
          )}
        </section>
      </div>
    </div>
  );
}

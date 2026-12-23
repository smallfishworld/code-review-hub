import { useState } from 'react';
import { api, type Engine } from '../api/client';
import { useApi } from '../api/hooks';
import { useI18n } from '../i18n';

const metrics = [
  'succeeded', 'failed', 'rate', 'exhausted',
  'min', 'avg', 'p95', 'max',
  'turns', 'toolCalls', 'rejected', 'repeated',
  'truncated', 'compactions', 'inSessionRetries',
  'inputTokens', 'outputTokens', 'totalTokens', 'avgTokens',
] as const;
type Metric = typeof metrics[number];
type Usage = Record<Exclude<Metric, 'rate' | 'totalTokens' | 'avgTokens' | 'min' | 'avg' | 'p95' | 'max'>, number>
  & Record<'min' | 'avg' | 'p95' | 'max', number | null>;

function metricLabelKey(key: Metric): string {
  return key === 'truncated' ? 'piUsage.truncatedOutputs' : `piUsage.${key}`;
}

function metricText(stats: Usage, key: Metric) {
  const tasks = stats.succeeded + stats.failed;
  const tokens = stats.inputTokens + stats.outputTokens;
  if (key === 'rate') return (stats.succeeded / tasks).toLocaleString(undefined, { style: 'percent', maximumFractionDigits: 1 });
  if (key === 'totalTokens') return tokens.toLocaleString();
  if (key === 'avgTokens') return Math.round(tokens / tasks).toLocaleString();
  return stats[key]?.toLocaleString() ?? '—';
}
interface Summary {
  total: Usage;
  models: (Usage & { label: string })[];
  truncated: boolean;
}

export function PiUsagePanel({ engines }: { engines: Engine[] }) {
  const { t } = useI18n();
  const [selected, setSelected] = useState(engines[0].id);
  const [days, setDays] = useState(30);
  const engine = engines.find((item) => item.id === selected) ?? engines[0];
  const limit = engine.config && 'maxTurns' in engine.config ? engine.config.maxTurns : null;
  return (
    <section className="pi-usage" aria-labelledby="pi-usage-title">
      <div className="card-head">
        <h2 id="pi-usage-title">{t('piUsage.title')}</h2>
        <span className="tag">
          {limit === 0 || limit === null ? t('piUsage.unlimited') : t('piUsage.current', { n: limit })}
        </span>
      </div>
      <UsageResults key={`${engine.id}-${days}`} engineId={engine.id} days={days}
        controls={
          <>
            <select value={engine.id} aria-label={t('piUsage.engine')} onChange={(e) => setSelected(Number(e.target.value))}>
              {engines.map((eng) => <option key={eng.id} value={eng.id}>{eng.name}</option>)}
            </select>
            <select value={days} aria-label={t('piUsage.window')} onChange={(e) => setDays(Number(e.target.value))}>
              {[7, 30, 90].map((n) => <option key={n} value={n}>{t('piUsage.days', { days: n })}</option>)}
            </select>
          </>
        }
      />
    </section>
  );
}

function UsageResults({ engineId, days, controls }: { engineId: number; days: number; controls: React.ReactNode }) {
  const { t } = useI18n();
  const [model, setModel] = useState('');
  const { data, error, loading, reload } = useApi(
    () => api.get<Summary>(`/api/engines/${engineId}/pi-usage?days=${days}`), [engineId, days]
  );
  const selected = data?.models.find((entry) => entry.label === model);
  const stats = selected ?? data?.total;
  return (
    <>
      <div className="actions">
        {controls}
        <select aria-label={t('piUsage.model')} value={selected?.label ?? ''} onChange={(e) => setModel(e.target.value)}>
          <option value="">{t('piUsage.all')}</option>
          {data?.models.map(({ label }) => <option key={label} value={label}>{label}</option>)}
        </select>
        <button type="button" className="secondary" disabled={loading} onClick={() => void reload()}>
          {t(loading ? 'common.loading' : 'common.refresh')}
        </button>
      </div>
      {error ? <p className="alert error" role="alert">{error}</p> : data && stats && (
        data.models.length === 0 ? <p className="muted small">{t('piUsage.none')}</p> : (
          <>
            <div className="stat-grid">
              {metrics.map((key) => (
                <div className="stat" key={key}>
                  <span className="stat-label">{t(metricLabelKey(key) as Parameters<typeof t>[0])}</span>
                  <span className="stat-value">{metricText(stats, key)}</span>
                </div>
              ))}
            </div>
            <p className="small">
              {stats.exhausted ? t('piUsage.check')
                : stats.succeeded >= 20 && stats.p95 !== null
                  ? t('piUsage.suggest', { p95: stats.p95, n: Math.ceil(stats.p95 * 1.25) })
                  : t('piUsage.few')}
            </p>
            <p className="muted small">{t('piUsage.note')} {data.truncated && t('piUsage.truncated')}</p>
          </>
        )
      )}
    </>
  );
}

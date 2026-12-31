import { TableWindow } from '../components/TableWindow';
import { Fragment, useId, useMemo, useRef, useState } from 'react';
import {
  api,
  type Channel,
  type ManualPushResult,
  type NotificationLog,
  type Repo,
  type TaskList,
} from '../api/client';
import { errorText, useApi, usePageTitle } from '../api/hooks';
import { useConfirm } from '../components/ConfirmDialog';
import { useFlash } from '../components/Toast';
import { useI18n, type MessageKey } from '../i18n';

const PLACEHOLDERS = ['{{repo}}', '{{node}}', '{{author}}', '{{status}}', '{{level}}', '{{summary}}', '{{issue_count}}', '{{report_url}}'];

type Trigger = 'all' | 'failed_only' | 'success_only';

interface FailurePolicy {
  autoRetries: number;
  notifyAdminsOnFailure: boolean;
  adminRecipients: string[];
}

interface EmailForm {
  name: string;
  host: string;
  port: number;
  secure: boolean;
  from: string;
  to: string;
  username: string;
  password: string;
}

interface ChatForm {
  name: string;
  webhookUrl: string;
  headers: string;
  template: string;
}

interface GatewayForm {
  name: string;
  apiUrl: string;
  headers: string;
  titleLimit: string;
  bodyLimit: string;
  template: string;
}

const emptyEmail: EmailForm = {
  name: '',
  host: '',
  port: 587,
  secure: false,
  from: '',
  to: '',
  username: '',
  password: '',
};

const makeEmptyGateway = (): GatewayForm => ({
  name: '',
  apiUrl: '',
  headers: '',
  titleLimit: '',
  bodyLimit: '',
  template: '',
});

type ChannelKind = 'email' | 'chat' | 'gateway';

const TRIGGER_KEYS: [Trigger, MessageKey][] = [
  ['all', 'notifications.trigger.all'],
  ['failed_only', 'notifications.trigger.failed_only'],
  ['success_only', 'notifications.trigger.success_only'],
];

export function NotificationsPage() {
  const { t, formatTime } = useI18n();
  usePageTitle(t('notifications.pageTitle'));
  const channels = useApi(() => api.get<Channel[]>('/api/notifications/channels'));
  const trigger = useApi(() => api.get<{ trigger: Trigger }>('/api/notifications/trigger'));
  const failurePolicy = useApi(() => api.get<FailurePolicy>('/api/notifications/failure-policy'));
  const logs = useApi(() => api.get<NotificationLog[]>('/api/notifications/logs?limit=50'));
  const completedTasks = useApi(() => api.get<TaskList>('/api/tasks?status=succeeded&limit=50'));
  const repos = useApi(() => api.get<Repo[]>('/api/repos'));
  const flash = useFlash();
  const confirm = useConfirm();
  const [policyDraft, setPolicyDraft] = useState<{
    autoRetries: number;
    notifyAdminsOnFailure: boolean;
    adminRecipientsText: string;
  } | null>(null);
  const [policyBusy, setPolicyBusy] = useState(false);

  const effectivePolicy = policyDraft ?? {
    autoRetries: failurePolicy.data?.autoRetries ?? 0,
    notifyAdminsOnFailure: failurePolicy.data?.notifyAdminsOnFailure ?? true,
    adminRecipientsText: (failurePolicy.data?.adminRecipients ?? []).join(', '),
  };

  const saveFailurePolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    setPolicyBusy(true);
    try {
      const adminRecipients = effectivePolicy.adminRecipientsText
        .split(/[\n,;]/)
        .map((s) => s.trim())
        .filter(Boolean);
      const saved = await api.put<FailurePolicy>('/api/notifications/failure-policy', {
        autoRetries: effectivePolicy.autoRetries,
        notifyAdminsOnFailure: effectivePolicy.notifyAdminsOnFailure,
        adminRecipients,
      });
      failurePolicy.setData(saved);
      setPolicyDraft(null);
      flash.ok(t('notifications.failurePolicy.toastSaved'));
    } catch (err) {
      flash.fail(errorText(err));
    } finally {
      setPolicyBusy(false);
    }
  };

  const makeEmptyChat = (): ChatForm => ({
    name: '',
    webhookUrl: '',
    headers: '',
    template: t('notifications.defaultTemplate'),
  });

  const [kind, setKind] = useState<ChannelKind>('email');
  const [email, setEmail] = useState<EmailForm>(emptyEmail);
  const [chat, setChat] = useState<ChatForm>(makeEmptyChat);
  const [gateway, setGateway] = useState<GatewayForm>(makeEmptyGateway);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editingWebhookHint, setEditingWebhookHint] = useState<string>('');
  const [busy, setBusy] = useState(false);
  const [testResult, setTestResult] = useState<Record<number, string>>({});
  const [pushTaskId, setPushTaskId] = useState<string>('');
  const [pushChannelId, setPushChannelId] = useState<string>('');
  const [pushBusy, setPushBusy] = useState(false);
  const [pushResult, setPushResult] = useState<ManualPushResult | null>(null);
  const channelFormRef = useRef<HTMLElement>(null);

  const repoNameById = useMemo(() => {
    const map = new Map<number, string>();
    for (const r of repos.data ?? []) map.set(r.id, r.name);
    return map;
  }, [repos.data]);

  const enabledChannelCount = useMemo(
    () => (channels.data ?? []).filter((c) => c.enabled).length,
    [channels.data]
  );

  const completedTaskItems = completedTasks.data?.items ?? [];

  const scrollToChannelForm = () => {
    requestAnimationFrame(() => {
      channelFormRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
  };
  const ids = {
    retries: useId(),
    recipients: useId(),
    notifyAdmins: useId(),
    name: useId(),
    host: useId(),
    port: useId(),
    secure: useId(),
    from: useId(),
    to: useId(),
    username: useId(),
    password: useId(),
    webhook: useId(),
    headers: useId(),
    template: useId(),
    templateHint: useId(),
    apiUrl: useId(),
    pushHeaders: useId(),
    titleLimit: useId(),
    bodyLimit: useId(),
    gwTemplate: useId(),
    pushTask: useId(),
    pushChannel: useId(),
  };

  const startCreate = (type: ChannelKind, scroll = false) => {
    setKind(type);
    setEditingId(null);
    setEditingWebhookHint('');
    setEmail(emptyEmail);
    setChat(makeEmptyChat());
    setGateway(makeEmptyGateway());
    if (scroll) scrollToChannelForm();
  };

  const edit = (c: Channel) => {
    setKind(c.type);
    setEditingId(c.id);
    if (c.type === 'email') {
      setEditingWebhookHint('');
      const cfg = c.config as {
        host?: string;
        port?: number;
        secure?: boolean;
        from?: string;
        to?: string[];
        username?: string;
      };
      setEmail({
        name: c.name,
        host: cfg.host ?? '',
        port: cfg.port ?? 587,
        secure: cfg.secure === true,
        from: cfg.from ?? '',
        to: (cfg.to ?? []).join('\n'),
        username: cfg.username ?? '',
        password: '',
      });
    } else if (c.type === 'gateway') {
      setEditingWebhookHint('');
      const cfg = c.config as {
        apiUrl?: string;
        titleLimit?: number;
        bodyLimit?: number;
        headers?: Record<string, string>;
      };
      setGateway({
        name: c.name,
        apiUrl: cfg.apiUrl ?? '',
        headers: Object.entries(cfg.headers ?? {})
          .map(([k, v]) => `${k}: ${v}`)
          .join('\n'),
        titleLimit: cfg.titleLimit ? String(cfg.titleLimit) : '',
        bodyLimit: cfg.bodyLimit ? String(cfg.bodyLimit) : '',
        template: c.template ?? '',
      });
    } else {
      const cfg = c.config as { webhookUrl?: string; headers?: Record<string, string> };
      setEditingWebhookHint(cfg.webhookUrl ?? '');
      setChat({
        name: c.name,
        webhookUrl: '',
        headers: Object.entries(cfg.headers ?? {})
          .map(([k, v]) => `${k}: ${v}`)
          .join('\n'),
        template: c.template ?? t('notifications.defaultTemplate'),
      });
    }
    scrollToChannelForm();
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      if (kind === 'email') {
        const payload = {
          type: 'email',
          name: email.name.trim(),
          host: email.host.trim(),
          port: Number(email.port),
          secure: email.secure,
          from: email.from.trim(),
          to: email.to
            .split(/[\n,;]/)
            .map((s) => s.trim())
            .filter(Boolean),
          username: email.username.trim() || undefined,
          password: email.password || undefined,
        };
        if (editingId === null) await api.post('/api/notifications/channels', payload);
        else await api.put(`/api/notifications/channels/${editingId}`, payload);
      } else if (kind === 'gateway') {
        const headers: Record<string, string> = {};
        for (const line of gateway.headers.split('\n')) {
          const idx = line.indexOf(':');
          if (idx === -1) continue;
          const key = line.slice(0, idx).trim();
          const value = line.slice(idx + 1).trim();
          if (key && value) headers[key] = value;
        }
        const payload = {
          type: 'gateway',
          name: gateway.name.trim(),
          apiUrl: gateway.apiUrl.trim(),
          headers,
          titleLimit: gateway.titleLimit.trim() === '' ? undefined : Number(gateway.titleLimit),
          bodyLimit: gateway.bodyLimit.trim() === '' ? undefined : Number(gateway.bodyLimit),
          template: gateway.template.trim() === '' ? undefined : gateway.template,
        };
        if (editingId === null) await api.post('/api/notifications/channels', payload);
        else await api.put(`/api/notifications/channels/${editingId}`, payload);
      } else {
        const headers: Record<string, string> = {};
        for (const line of chat.headers.split('\n')) {
          const idx = line.indexOf(':');
          if (idx === -1) continue;
          const key = line.slice(0, idx).trim();
          const value = line.slice(idx + 1).trim();
          if (key && value) headers[key] = value;
        }
        const payload = {
          type: 'chat',
          name: chat.name.trim(),
          webhookUrl: chat.webhookUrl.trim() || undefined,
          headers,
          template: chat.template,
        };
        if (editingId === null) await api.post('/api/notifications/channels', payload);
        else await api.put(`/api/notifications/channels/${editingId}`, payload);
      }
      flash.ok(t('notifications.toast.saved'));
      setEditingId(null);
      setEditingWebhookHint('');
      setEmail(emptyEmail);
      setChat(makeEmptyChat());
      setGateway(makeEmptyGateway());
      await channels.reload();
    } catch (err) {
      flash.fail(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const toggle = async (c: Channel) => {
    try {
      await api.post(
        `/api/notifications/channels/${c.id}/${c.enabled ? 'disable' : 'enable'}`
      );
      flash.ok(c.enabled ? t('notifications.toast.disabled') : t('notifications.toast.enabled'));
      await channels.reload();
    } catch (err) {
      flash.fail(errorText(err));
    }
  };

  const remove = async (c: Channel) => {
    const ok = await confirm({
      title: t('notifications.confirm.deleteTitle', { name: c.name }),
      body: t('notifications.confirm.deleteBody'),
      confirmLabel: t('notifications.confirm.deleteButton'),
      danger: true,
    });
    if (!ok) return;
    try {
      await api.del(`/api/notifications/channels/${c.id}`);
      flash.ok(t('notifications.toast.deleted'));
      await channels.reload();
    } catch (err) {
      flash.fail(errorText(err));
    }
  };

  const test = async (c: Channel) => {
    setTestResult((prev) => ({ ...prev, [c.id]: t('notifications.list.sending') }));
    try {
      const res = await api.post<{ ok: boolean; message: string }>(
        `/api/notifications/channels/${c.id}/test`
      );
      setTestResult((prev) => ({ ...prev, [c.id]: res.message }));
    } catch (err) {
      setTestResult((prev) => ({ ...prev, [c.id]: errorText(err) }));
    } finally {
      void logs.reload();
    }
  };

  const setTrigger = async (value: Trigger) => {
    try {
      await api.put('/api/notifications/trigger', { trigger: value });
      flash.ok(t('notifications.toast.triggerUpdated'));
      await trigger.reload();
    } catch (err) {
      flash.fail(errorText(err));
    }
  };

  const manualPush = async (e: React.FormEvent) => {
    e.preventDefault();
    const selectedTaskId = Number(pushTaskId || completedTaskItems[0]?.id);
    if (!Number.isSafeInteger(selectedTaskId) || selectedTaskId < 1) return;
    setPushBusy(true);
    setPushResult(null);
    try {
      const payload: { taskId: number; channelId?: number } = { taskId: selectedTaskId };
      if (pushChannelId) payload.channelId = Number(pushChannelId);
      const res = await api.post<ManualPushResult>('/api/notifications/push', payload);
      setPushResult(res);
      if (res.ok) {
        flash.ok(
          t('notifications.manualPush.resultAllOk', {
            taskId: res.taskId,
            sent: res.sent,
          })
        );
      } else {
        flash.fail(
          t('notifications.manualPush.resultPartial', {
            taskId: res.taskId,
            sent: res.sent,
            failed: res.failed,
          })
        );
      }
      await logs.reload();
    } catch (err) {
      flash.fail(errorText(err));
    } finally {
      setPushBusy(false);
    }
  };

  return (
    <div>
      <div className="page-head">
        <div className="page-title-group">
          <h1>{t('notifications.pageTitle')}</h1>
          <p className="page-subtitle">{t('notifications.subtitle')}</p>
        </div>
      </div>

      <section className="card trigger-rule-card" aria-labelledby="trigger-rule-title">
        <div className="trigger-rule-head">
          <h2 id="trigger-rule-title">{t('notifications.trigger.title')}</h2>
          <span className="muted small">{t('notifications.trigger.subtitle')}</span>
        </div>
        <fieldset className="radio-row">
          <legend className="visually-hidden">{t('notifications.trigger.legend')}</legend>
          {TRIGGER_KEYS.map(([value, key]) => (
            <label className="radio" key={value}>
              <input
                type="radio"
                name="trigger"
                checked={trigger.data?.trigger === value}
                onChange={() => void setTrigger(value)}
              />
              {t(key)}
            </label>
          ))}
        </fieldset>
      </section>

      <section className="card" aria-labelledby="manual-push-title">
        <div className="card-head">
          <div>
            <h2 id="manual-push-title">{t('notifications.manualPush.title')}</h2>
            <p className="muted small" style={{ margin: '2px 0 0' }}>
              {t('notifications.manualPush.subtitle')}
            </p>
          </div>
          <button
            type="button"
            className="secondary small"
            onClick={() => void completedTasks.reload()}
          >
            {t('notifications.manualPush.refreshTasks')}
          </button>
        </div>
        <form className="form" onSubmit={manualPush}>
          <div className="two-col">
            <label htmlFor={ids.pushTask}>
              {t('notifications.manualPush.taskLabel')}
              <select
                id={ids.pushTask}
                name="manualPushTaskId"
                value={pushTaskId || String(completedTaskItems[0]?.id ?? '')}
                onChange={(e) => setPushTaskId(e.target.value)}
                disabled={completedTaskItems.length === 0}
              >
                {completedTaskItems.length === 0 ? (
                  <option value="">{t('notifications.manualPush.noTasks')}</option>
                ) : (
                  completedTaskItems.map((task) => {
                    const repoName = repoNameById.get(task.repoId) ?? `repo#${task.repoId}`;
                    const shortNode = task.node.length > 12 ? task.node.slice(0, 12) : task.node;
                    const authorPart = task.author ? ` · ${task.author}` : '';
                    return (
                      <option key={task.id} value={String(task.id)}>
                        #{task.id} · {repoName} · {shortNode}
                        {authorPart} · {formatTime(task.finishedAt ?? task.createdAt)}
                      </option>
                    );
                  })
                )}
              </select>
            </label>
            <label htmlFor={ids.pushChannel}>
              {t('notifications.manualPush.channelLabel')}
              <select
                id={ids.pushChannel}
                name="manualPushChannelId"
                value={pushChannelId}
                onChange={(e) => setPushChannelId(e.target.value)}
              >
                <option value="">
                  {t('notifications.manualPush.allEnabledChannels', { count: enabledChannelCount })}
                </option>
                {(channels.data ?? []).map((c) => (
                  <option key={c.id} value={String(c.id)}>
                    {c.name} ({c.type === 'email' ? t('notifications.type.email') : c.type === 'gateway' ? t('notifications.type.gatewayShort') : t('notifications.type.chatShort')}){c.enabled ? '' : ` · ${t('common.disabled')}`}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="actions">
            <button
              type="submit"
              className="primary small"
              disabled={pushBusy || completedTaskItems.length === 0}
            >
              {pushBusy
                ? t('notifications.manualPush.pushing')
                : t('notifications.manualPush.pushButton')}
            </button>
          </div>
          {pushResult && (
            <p className="test-result" role="status">
              {pushResult.results
                .map((r) =>
                  r.ok
                    ? `${r.channelName}: ${t('notifications.logs.sent')}`
                    : `${r.channelName}: ${t('notifications.logs.failed')}${r.error ? ` (${r.error})` : ''}`
                )
                .join(' · ')}
            </p>
          )}
        </form>
      </section>

      <section className="card" aria-labelledby="failure-policy-title">
        <div className="card-head">
          <div>
            <h2 id="failure-policy-title">{t('notifications.failurePolicy.title')}</h2>
            <p className="muted small" style={{ margin: '2px 0 0' }}>
              {t('notifications.failurePolicy.subtitle')}
            </p>
          </div>
        </div>
        <form className="form" onSubmit={saveFailurePolicy}>
          <div className="two-col">
            <label htmlFor={ids.retries}>
              {t('notifications.failurePolicy.retries')}
              <select
                id={ids.retries}
                name="autoRetries"
                value={effectivePolicy.autoRetries}
                onChange={(e) =>
                  setPolicyDraft({
                    ...effectivePolicy,
                    autoRetries: Number(e.target.value),
                  })
                }
              >
                {[0, 1, 2, 3, 4, 5].map((n) => (
                  <option key={n} value={n}>
                    {n === 0
                      ? t('notifications.failurePolicy.retriesZero')
                      : t('notifications.failurePolicy.retriesN', { n, total: n + 1 })}
                  </option>
                ))}
              </select>
            </label>
            <label htmlFor={ids.recipients}>
              {t('notifications.failurePolicy.recipients')}
              <input
                id={ids.recipients}
                name="adminRecipients"
                value={effectivePolicy.adminRecipientsText}
                onChange={(e) =>
                  setPolicyDraft({
                    ...effectivePolicy,
                    adminRecipientsText: e.target.value,
                  })
                }
                placeholder={t('notifications.failurePolicy.recipientsPlaceholder')}
              />
            </label>
          </div>
          <label className="checkbox" htmlFor={ids.notifyAdmins}>
            <input
              id={ids.notifyAdmins}
              name="notifyAdminsOnFailure"
              type="checkbox"
              disabled={trigger.data?.trigger === 'success_only'}
              checked={
                trigger.data?.trigger === 'success_only'
                  ? false
                  : effectivePolicy.notifyAdminsOnFailure
              }
              onChange={(e) =>
                setPolicyDraft({
                  ...effectivePolicy,
                  notifyAdminsOnFailure: e.target.checked,
                })
              }
            />
            <span>
              {t('notifications.failurePolicy.notifyAdmins')}
              {trigger.data?.trigger === 'success_only' && (
                <span className="small muted">{t('notifications.failurePolicy.successOnlyNote')}</span>
              )}
            </span>
          </label>
          <div className="actions">
            <button type="submit" className="primary small" disabled={policyBusy}>
              {t('notifications.failurePolicy.save')}
            </button>
          </div>
        </form>
      </section>

      <div className="split">
        <section className="card" ref={channelFormRef} aria-labelledby="channel-form-title">
          <div className="card-head">
            <h2 id="channel-form-title">
              {editingId === null
                ? t('notifications.form.createTitle')
                : `${t('notifications.form.editTitle')} (${kind === 'email' ? t('notifications.type.email') : kind === 'gateway' ? t('notifications.type.gateway') : t('notifications.type.chat')})`}
            </h2>
            {editingId === null ? (
              <div className="share-filter-group" role="tablist" aria-label={t('notifications.form.channelTypeAria')}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={kind === 'email'}
                  className={`share-filter-pill ${kind === 'email' ? 'active' : ''}`}
                  onClick={() => setKind('email')}
                >
                  {t('notifications.type.email')}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={kind === 'chat'}
                  className={`share-filter-pill ${kind === 'chat' ? 'active' : ''}`}
                  onClick={() => setKind('chat')}
                >
                  {t('notifications.type.chat')}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={kind === 'gateway'}
                  className={`share-filter-pill ${kind === 'gateway' ? 'active' : ''}`}
                  onClick={() => setKind('gateway')}
                >
                  {t('notifications.type.gateway')}
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="link small"
                onClick={() => startCreate(kind)}
              >
                {t('notifications.form.switchCreate')}
              </button>
            )}
          </div>
          <form className="form" onSubmit={save}>
            <label htmlFor={ids.name}>
              {t('notifications.form.name')}
              <input
                id={ids.name}
                name="channelName"
                value={kind === 'email' ? email.name : kind === 'gateway' ? gateway.name : chat.name}
                onChange={(e) => {
                  if (kind === 'email') setEmail({ ...email, name: e.target.value });
                  else if (kind === 'gateway') setGateway({ ...gateway, name: e.target.value });
                  else setChat({ ...chat, name: e.target.value });
                }}
                required
              />
            </label>

            {kind === 'email' ? (
              <>
                <div className="two-col">
                  <label htmlFor={ids.host}>
                    {t('notifications.form.smtpHost')}
                    <input
                      id={ids.host}
                      value={email.host}
                      onChange={(e) => setEmail({ ...email, host: e.target.value })}
                      required
                    />
                  </label>
                  <label htmlFor={ids.port}>
                    {t('notifications.form.smtpPort')}
                    <input
                      id={ids.port}
                      type="number"
                      value={email.port}
                      onChange={(e) => setEmail({ ...email, port: Number(e.target.value) })}
                      required
                    />
                  </label>
                </div>
                <label className="checkbox" htmlFor={ids.secure}>
                  <input
                    id={ids.secure}
                    type="checkbox"
                    checked={email.secure}
                    onChange={(e) => setEmail({ ...email, secure: e.target.checked })}
                  />
                  {t('notifications.form.smtpSecure')}
                </label>
                <label htmlFor={ids.from}>
                  {t('notifications.form.from')}
                  <input
                    id={ids.from}
                    value={email.from}
                    onChange={(e) => setEmail({ ...email, from: e.target.value })}
                    placeholder="review@example.com"
                    required
                  />
                </label>
                <label htmlFor={ids.to}>
                  {t('notifications.form.to')}
                  <textarea
                    id={ids.to}
                    rows={3}
                    value={email.to}
                    onChange={(e) => setEmail({ ...email, to: e.target.value })}
                    required
                  />
                </label>
                <div className="two-col">
                  <label htmlFor={ids.username}>
                    {t('notifications.form.smtpUser')}
                    <input
                      id={ids.username}
                      value={email.username}
                      onChange={(e) => setEmail({ ...email, username: e.target.value })}
                      autoComplete="off"
                    />
                  </label>
                  <label htmlFor={ids.password}>
                    {t('notifications.form.smtpPass')}
                    <input
                      id={ids.password}
                      type="password"
                      value={email.password}
                      onChange={(e) => setEmail({ ...email, password: e.target.value })}
                      placeholder={editingId === null ? '' : t('common.leaveBlankUnchanged')}
                      autoComplete="new-password"
                    />
                  </label>
                </div>
              </>
            ) : kind === 'gateway' ? (
              <>
                <label htmlFor={ids.apiUrl}>
                  {t('notifications.form.apiUrl')}
                  <input
                    id={ids.apiUrl}
                    name="apiUrl"
                    value={gateway.apiUrl}
                    onChange={(e) => setGateway({ ...gateway, apiUrl: e.target.value })}
                    placeholder="http://localhost:3100/api/send-batch"
                    required
                  />
                </label>
                <label htmlFor={ids.pushHeaders}>
                  {t('notifications.form.headers')}
                  <textarea
                    id={ids.pushHeaders}
                    rows={2}
                    value={gateway.headers}
                    onChange={(e) => setGateway({ ...gateway, headers: e.target.value })}
                    placeholder="X-Gateway-Key: xxx"
                  />
                </label>
                <div className="two-col">
                  <label htmlFor={ids.titleLimit}>
                    {t('notifications.form.titleLimit')}
                    <input
                      id={ids.titleLimit}
                      type="number"
                      min={1}
                      max={10000}
                      value={gateway.titleLimit}
                      onChange={(e) => setGateway({ ...gateway, titleLimit: e.target.value })}
                    />
                  </label>
                  <label htmlFor={ids.bodyLimit}>
                    {t('notifications.form.bodyLimit')}
                    <input
                      id={ids.bodyLimit}
                      type="number"
                      min={1}
                      max={10000}
                      value={gateway.bodyLimit}
                      onChange={(e) => setGateway({ ...gateway, bodyLimit: e.target.value })}
                    />
                  </label>
                </div>
                <label htmlFor={ids.gwTemplate}>
                  {t('notifications.form.template')}
                  <textarea
                    id={ids.gwTemplate}
                    rows={4}
                    value={gateway.template}
                    onChange={(e) => setGateway({ ...gateway, template: e.target.value })}
                    aria-describedby={ids.templateHint}
                  />
                </label>
                <p className="muted small" id={ids.templateHint}>
                  {t('notifications.form.templateHintPrefix', {
                    placeholders: PLACEHOLDERS.join(' '),
                  })}
                  {t('notifications.form.gatewayTemplateHint')}
                </p>
                <p className="muted small form-hint">{t('notifications.form.pushHint')}</p>
              </>
            ) : (
              <>
                <label htmlFor={ids.webhook}>
                  {t('notifications.form.webhook')}
                  <input
                    id={ids.webhook}
                    name="webhookUrl"
                    value={chat.webhookUrl}
                    onChange={(e) => setChat({ ...chat, webhookUrl: e.target.value })}
                    placeholder={
                      editingId === null
                        ? 'https://chat.example.com/robot/send?access_token=...'
                        : t('common.leaveBlankUnchanged')
                    }
                    required={editingId === null}
                  />
                </label>
                {editingId !== null && editingWebhookHint && (
                  <p className="muted small form-hint mono">
                    {t('notifications.form.webhookCurrent', { url: editingWebhookHint })}
                  </p>
                )}
                <label htmlFor={ids.headers}>
                  {t('notifications.form.headers')}
                  <textarea
                    id={ids.headers}
                    rows={2}
                    value={chat.headers}
                    onChange={(e) => setChat({ ...chat, headers: e.target.value })}
                    placeholder="Authorization: Bearer xxx"
                  />
                </label>
                <label htmlFor={ids.template}>
                  {t('notifications.form.template')}
                  <textarea
                    id={ids.template}
                    rows={6}
                    value={chat.template}
                    onChange={(e) => setChat({ ...chat, template: e.target.value })}
                    aria-describedby={ids.templateHint}
                  />
                </label>
                <p className="muted small" id={ids.templateHint}>
                  {t('notifications.form.templateHintPrefix', {
                    placeholders: PLACEHOLDERS.join(' '),
                  })}
                  <code>{'{"text": "..."}'}</code>
                  {t('notifications.form.templateHintMid')}
                  <code>{'{'}</code>
                  {t('notifications.form.templateHintSuffix')}
                </p>
              </>
            )}

            <div className="actions">
              <button className="primary" type="submit" disabled={busy}>
                {t('common.save')}
              </button>
              {editingId !== null && (
                <button type="button" className="secondary" onClick={() => startCreate(kind)}>
                  {t('common.cancelEdit')}
                </button>
              )}
            </div>
          </form>
        </section>

        <div className="grow stack">
          <section className="card" aria-labelledby="channel-list-title">
            <div className="card-head">
              <h2 id="channel-list-title">{t('notifications.list.title')}</h2>
              <div className="actions">
                <button
                  type="button"
                  className="secondary small"
                  onClick={() => startCreate('email', true)}
                >
                  + {t('notifications.addEmail')}
                </button>
                <button
                  type="button"
                  className="secondary small"
                  onClick={() => startCreate('chat', true)}
                >
                  + {t('notifications.addChat')}
                </button>
                <button
                  type="button"
                  className="secondary small"
                  onClick={() => startCreate('gateway', true)}
                >
                  + {t('notifications.addGateway')}
                </button>
              </div>
            </div>
            {channels.data && channels.data.length === 0 && (
              <p className="muted">{t('notifications.list.empty')}</p>
            )}
            {channels.data && channels.data.length > 0 && (
              <TableWindow label={t('notifications.list.caption')}>
                <table className="table">
                  <caption className="visually-hidden">{t('notifications.list.caption')}</caption>
                  <thead>
                    <tr>
                      <th scope="col">{t('common.name')}</th>
                      <th scope="col">{t('common.type')}</th>
                      <th scope="col">{t('notifications.list.colConfig')}</th>
                      <th scope="col">{t('common.status')}</th>
                      <th scope="col" className="actions-cell">
                        {t('common.actions')}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {channels.data.map((c) => (
                      <Fragment key={c.id}>
                        <tr className={editingId === c.id ? 'row-editing' : undefined}>
                          <td>{c.name}</td>
                          <td>
                            <span className={`tag ${c.type}`}>
                              {c.type === 'email'
                                ? t('notifications.type.email')
                                : c.type === 'gateway'
                                  ? t('notifications.type.gatewayShort')
                                  : t('notifications.type.chatShort')}
                            </span>
                          </td>
                          <td className="mono small ellipsis">
                            {c.type === 'email'
                              ? `${String(c.config.host ?? '')}:${String(c.config.port ?? '')}`
                              : c.type === 'gateway'
                                ? String(c.config.apiUrl ?? '')
                                : String(c.config.webhookUrl ?? '')}
                          </td>
                          <td className="nowrap">
                            <span className={c.enabled ? 'dot ok' : 'dot off'} />
                            {c.enabled ? t('common.enabled') : t('common.disabled')}
                          </td>
                          <td className="actions-cell">
                            <div className="row-actions">
                              <button type="button" className="link" onClick={() => edit(c)}>
                                {t('common.edit')}
                                <span className="visually-hidden">
                                  {t('notifications.list.srChannel', { name: c.name })}
                                </span>
                              </button>
                              <button type="button" className="link" onClick={() => void test(c)}>
                                {t('notifications.list.sendTest')}
                                <span className="visually-hidden">
                                  {t('notifications.list.srSendTo', { name: c.name })}
                                </span>
                              </button>
                              <button type="button" className="link" onClick={() => void toggle(c)}>
                                {c.enabled ? t('common.disable') : t('common.enable')}
                                <span className="visually-hidden">
                                  {t('notifications.list.srChannel', { name: c.name })}
                                </span>
                              </button>
                              <button
                                type="button"
                                className="link danger"
                                onClick={() => void remove(c)}
                              >
                                {t('common.delete')}
                                <span className="visually-hidden">
                                  {t('notifications.list.srChannel', { name: c.name })}
                                </span>
                              </button>
                            </div>
                          </td>
                        </tr>
                        {testResult[c.id] && (
                          <tr className="test-row">
                            <td colSpan={5}>
                              <p className="test-result" role="status">
                                {testResult[c.id]}
                              </p>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    ))}
                  </tbody>
                </table>
              </TableWindow>
            )}
          </section>

          <section className="card" aria-labelledby="notify-logs-title">
            <div className="card-head">
              <h2 id="notify-logs-title">{t('notifications.logs.title')}</h2>
              <button type="button" className="secondary small" onClick={() => void logs.reload()}>
                {t('notifications.logs.refresh')}
              </button>
            </div>
            {logs.data && logs.data.length === 0 && (
              <p className="muted">{t('notifications.logs.empty')}</p>
            )}
            {logs.data && logs.data.length > 0 && (
              <TableWindow label={t('notifications.logs.caption')}>
                <table className="table compact">
                  <caption className="visually-hidden">{t('notifications.logs.caption')}</caption>
                  <thead>
                    <tr>
                      <th scope="col">{t('notifications.logs.colTask')}</th>
                      <th scope="col">{t('notifications.logs.colChannel')}</th>
                      <th scope="col">{t('notifications.logs.colResult')}</th>
                      <th scope="col">{t('notifications.logs.colReason')}</th>
                      <th scope="col">{t('notifications.logs.colTime')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {logs.data.map((log) => (
                      <tr key={log.id}>
                        <td>
                          {log.taskId === null ? (
                            <span className="tag">{t('notifications.logs.testSend')}</span>
                          ) : (
                            `#${log.taskId}`
                          )}
                        </td>
                        <td>
                          {log.channelName ?? log.channelId} ({log.channelType ?? '—'})
                        </td>
                        <td>
                          <span className={log.status === 'sent' ? 'tag ok' : 'tag failed'}>
                            {log.status === 'sent'
                              ? t('notifications.logs.sent')
                              : t('notifications.logs.failed')}
                          </span>
                        </td>
                        <td className="small muted">{log.detail ?? '—'}</td>
                        <td className="small">{formatTime(log.createdAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </TableWindow>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}

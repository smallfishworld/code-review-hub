import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { openDatabase } from '../db/database.js';
import { SecretStore } from '../crypto/secrets.js';
import { CredentialService } from '../crypto/credentialService.js';
import { buildNotificationRoutes } from './notificationRoutes.js';
import { ChannelService } from './channelService.js';
import { EmailChannel, type SmtpSettings, type MailTransport } from './emailChannel.js';
import { ChatChannel } from './chatChannel.js';
import { GatewayChannel } from './gatewayChannel.js';
import { NotificationSender, deriveNotificationLevel, formatNotificationSummary } from './notificationSender.js';
import { ReportService } from '../tasks/reportService.js';
import { TaskEventHub } from '../tasks/taskEvents.js';
import { TaskQueue, type TaskRecord } from '../tasks/taskQueue.js';
import type Database from 'better-sqlite3';

let dir: string;
let db: Database.Database;
let credentials: CredentialService;
let channels: ChannelService;
let reports: ReportService;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'crp-send-'));
  db = openDatabase({ dataDir: join(dir, 'db') });
  credentials = new CredentialService(db, new SecretStore(join(dir, 'keys')));
  channels = new ChannelService(db, credentials);
  reports = new ReportService(db);
});

afterEach(() => {
  db?.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Email channel whose transport records messages and can fail N times. */
function fakeEmail(failures = 0): {
  email: EmailChannel;
  sent: SmtpSettings[];
  attempts: () => number;
} {
  const sent: SmtpSettings[] = [];
  let count = 0;
  const email = new EmailChannel(channels, (settings) => {
    const transport: MailTransport = {
      async sendMail() {
        count++;
        if (count <= failures) throw new Error('SMTP 连接被拒绝');
        sent.push(settings);
      },
    };
    return transport;
  });
  return { email, sent, attempts: () => count };
}

/** Chat channel whose fetch records payloads and can fail N times. */
function fakeChat(failures = 0): {
  chat: ChatChannel;
  payloads: unknown[];
  attempts: () => number;
} {
  const payloads: unknown[] = [];
  let count = 0;
  const fetchImpl = (async (_url: string, init?: { body?: unknown }) => {
    count++;
    if (count <= failures) throw new Error('webhook 不可达');
    payloads.push(JSON.parse(String(init?.body)));
    return { ok: true, status: 200, text: async () => '' } as unknown as Response;
  }) as unknown as typeof fetch;
  return { chat: new ChatChannel(channels, fetchImpl), payloads, attempts: () => count };
}

/** Gateway channel whose fetch records batch requests and can fail N times. */
function fakeGateway(failures = 0): {
  gateway: GatewayChannel;
  requests: { url: string; headers: Record<string, unknown>; items: unknown[] }[];
  attempts: () => number;
} {
  const requests: { url: string; headers: Record<string, unknown>; items: unknown[] }[] = [];
  let count = 0;
  const fetchImpl = (async (url: string | URL, init?: { headers?: unknown; body?: unknown }) => {
    count++;
    if (count <= failures) throw new Error('推送接口不可达');
    const body = JSON.parse(String(init?.body)) as { items: unknown[] };
    requests.push({ url: String(url), headers: init?.headers as Record<string, unknown>, items: body.items });
    return {
      ok: true,
      status: 202,
      text: async () => JSON.stringify({ ok: true, queued: body.items.length, rejected: [] }),
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return { gateway: new GatewayChannel(channels, fetchImpl), requests, attempts: () => count };
}

function addRepo(name = 'demo-repo'): number {
  const info = db.prepare("INSERT INTO repo (type, name, url) VALUES ('svn', ?, 'file:///x')").run(name);
  return Number(info.lastInsertRowid);
}

let nodeSeq = 0;

function addTask(repoId: number, status: 'succeeded' | 'failed', error?: string): TaskRecord {
  const node = String(++nodeSeq);
  const info = db
    .prepare(
      `INSERT INTO task (repo_id, node, trigger, status, author, error)
       VALUES (?, ?, 'manual', ?, 'zhangsan', ?)`
    )
    .run(repoId, node, status, error ?? null);
  return {
    id: Number(info.lastInsertRowid),
    repoId,
    node,
    trigger: 'manual',
    status,
    author: 'zhangsan',
    error,
    createdAt: new Date().toISOString(),
  };
}

function addChatChannel(name: string, enabled = true): number {
  const dto = channels.create({
    type: 'chat',
    name,
    webhookUrl: `https://chat.example.com/${name}`,
    enabled,
  });
  return dto.id;
}

function addEmailChannel(name: string, enabled = true): number {
  const dto = channels.create({
    type: 'email',
    name,
    host: 'smtp.example.com',
    port: 25,
    from: 'review@example.com',
    to: ['dev@example.com'],
    enabled,
  });
  return dto.id;
}

function addGatewayChannel(name: string, enabled = true): number {
  const dto = channels.create({
    type: 'gateway',
    name,
    apiUrl: 'http://gw.example.com/api/send-batch',
    headers: { 'X-Gateway-Key': `key-${name}` },
    enabled,
  });
  return dto.id;
}

function sender(
  email: EmailChannel,
  chat: ChatChannel,
  options: { attempts?: number; sleep?: (ms: number) => Promise<void>; baseUrl?: string | (() => string) } = {},
  gateway: GatewayChannel = fakeGateway().gateway
): NotificationSender {
  return new NotificationSender(db, channels, email, chat, gateway, reports, {
    baseUrl: options.baseUrl ?? 'http://crp.local',
    attempts: options.attempts,
    retryDelaysMs: [1, 1],
    sleep: options.sleep ?? (async () => {}),
  });
}

describe('notification sender', () => {
  it('sends to every enabled channel with a complete context', async () => {
    const repoId = addRepo();
    const task = addTask(repoId, 'succeeded');
    db.prepare(
      `INSERT INTO report (task_id, summary, issue_count, raw_path, parsed_ok)
       VALUES (?, '发现 2 条评审意见', 2, '/tmp/x.json', 1)`
    ).run(task.id);
    addChatChannel('bot');
    addEmailChannel('mail');
    addChatChannel('disabled-bot', false);

    const { email, sent } = fakeEmail();
    const { chat, payloads } = fakeChat();
    await sender(email, chat).notify(task);

    expect(sent).toHaveLength(1);
    expect(payloads).toHaveLength(1);
    const payload = payloads[0] as { text: string };
    expect(payload.text).toContain('demo-repo');
    expect(payload.text).toContain(task.node);
    expect(payload.text).toContain('zhangsan');
    expect(payload.text).toContain('发现 2 条评审意见');
    expect(payload.text).toContain('http://crp.local/tasks/' + task.id);

    const logs = sender(email, chat).logs({ taskId: task.id });
    expect(logs.map((l) => l.status)).toEqual(['sent', 'sent']);
  });

  it('pushes only the final repository name, never a path or URL', async () => {
    const info = db
      .prepare(
        "INSERT INTO repo (type, name, url) VALUES ('svn', 'team/firmware-repo.git', 'svn://srv/team/firmware-repo')"
      )
      .run();
    const repoId = Number(info.lastInsertRowid);
    const task = addTask(repoId, 'succeeded');
    db.prepare(
      `INSERT INTO report (task_id, summary, issue_count, raw_path, parsed_ok)
       VALUES (?, 'ok', 0, '/tmp/c.json', 1)`
    ).run(task.id);
    addChatChannel('bot');
    const { email } = fakeEmail();
    const { chat, payloads } = fakeChat();
    await sender(email, chat).notify(task);
    const text = (payloads[0] as { text: string }).text;
    expect(text).toContain('【代码评审】firmware-repo');
    expect(text).not.toContain('team/');
    expect(text).not.toContain('svn://');
  });

  it('reads a getter baseUrl at send time so console saves apply without a restart', async () => {
    const repoId = addRepo();
    addChatChannel('bot');
    let base = 'http://first.local';
    const { email } = fakeEmail();
    const { chat, payloads } = fakeChat();
    const s = sender(email, chat, { baseUrl: () => base });

    const first = addTask(repoId, 'succeeded');
    db.prepare(
      `INSERT INTO report (task_id, summary, issue_count, raw_path, parsed_ok)
       VALUES (?, 'ok', 0, '/tmp/a.json', 1)`
    ).run(first.id);
    await s.notify(first);
    expect((payloads[0] as { text: string }).text).toContain('http://first.local/tasks/');

    base = 'http://second.local:8080';
    const second = addTask(repoId, 'succeeded');
    db.prepare(
      `INSERT INTO report (task_id, summary, issue_count, raw_path, parsed_ok)
       VALUES (?, 'ok', 0, '/tmp/b.json', 1)`
    ).run(second.id);
    await s.notify(second);
    const text = (payloads[1] as { text: string }).text;
    expect(text).toContain('http://second.local:8080/tasks/');
    expect(text).not.toContain('first.local');
  });

  it('honours the failed_only trigger rule', async () => {
    const repoId = addRepo();
    channels.setTrigger('failed_only');
    const ok = addTask(repoId, 'succeeded');
    const bad = addTask(repoId, 'failed', 'ocr exited with 1');
    addChatChannel('bot');

    const { email } = fakeEmail();
    const { chat, payloads } = fakeChat();
    const s = sender(email, chat);
    await s.notify(ok);
    expect(payloads).toHaveLength(0);
    await s.notify(bad);
    expect(payloads).toHaveLength(1);
    expect((payloads[0] as { text: string }).text).toContain('ocr exited with 1');
  });

  it('honours the success_only trigger rule', async () => {
    const repoId = addRepo();
    channels.setTrigger('success_only');
    addChatChannel('bot');
    const { email } = fakeEmail();
    const { chat, payloads } = fakeChat();
    const s = sender(email, chat);
    await s.notify(addTask(repoId, 'failed', 'boom'));
    expect(payloads).toHaveLength(0);
    await s.notify(addTask(repoId, 'succeeded'));
    expect(payloads).toHaveLength(1);
  });

  it('retries a bounded number of times, then logs the failure', async () => {
    const repoId = addRepo();
    const task = addTask(repoId, 'succeeded');
    addChatChannel('bot');
    const { email } = fakeEmail();
    const { chat, attempts } = fakeChat(99); // always fails
    const s = sender(email, chat, { attempts: 3 });
    await s.notify(task);

    expect(attempts()).toBe(3); // 3 attempts total, no more
    const logs = s.logs({ taskId: task.id });
    expect(logs).toHaveLength(1);
    expect(logs[0].status).toBe('failed');
    expect(logs[0].detail).toContain('3 次');
    expect(logs[0].detail).toContain('webhook 不可达');
  });

  it('recovers when a retry succeeds', async () => {
    const repoId = addRepo();
    const task = addTask(repoId, 'succeeded');
    addChatChannel('bot');
    const { email } = fakeEmail();
    const { chat, attempts, payloads } = fakeChat(2); // fails twice, then ok
    const s = sender(email, chat, { attempts: 3 });
    await s.notify(task);

    expect(attempts()).toBe(3);
    expect(payloads).toHaveLength(1);
    expect(s.logs({ taskId: task.id })[0].status).toBe('sent');
  });

  it('isolates failures: a throwing channel does not stop the others or the task', async () => {
    const repoId = addRepo();
    const task = addTask(repoId, 'succeeded');
    addChatChannel('broken');
    addEmailChannel('mail');

    const { email, sent } = fakeEmail();
    const brokenChat = new ChatChannel(channels, (async () => {
      throw new Error('network down');
    }) as unknown as typeof fetch);
    const s = sender(email, brokenChat, { attempts: 1 });
    await expect(s.notify(task)).resolves.toBeUndefined();

    expect(sent).toHaveLength(1); // email still delivered
    const logs = s.logs({ taskId: task.id });
    expect(logs.map((l) => l.status).sort()).toEqual(['failed', 'sent']);

    // task row untouched
    const row = db.prepare('SELECT status FROM task WHERE id = ?').get(task.id) as { status: string };
    expect(row.status).toBe('succeeded');
  });

  it('does nothing for non-terminal statuses or when no channel is enabled', async () => {
    const repoId = addRepo();
    const task = addTask(repoId, 'succeeded');
    const { email } = fakeEmail();
    const { chat, attempts } = fakeChat();
    const s = sender(email, chat);
    await s.notify(task); // no channels
    expect(attempts()).toBe(0);
    await s.notify({ ...task, status: 'running' });
    expect(attempts()).toBe(0);
  });

  it('is wired to terminal events and never blocks the event hub', async () => {
    const repoId = addRepo();
    const task = addTask(repoId, 'succeeded');
    addChatChannel('bot');
    const { email } = fakeEmail();
    const { chat, payloads } = fakeChat(99);
    const s = sender(email, chat, { attempts: 1 });

    const queue = new TaskQueue(db, async () => ({ exitCode: 0 }), 1);
    const hub = new TaskEventHub(db, queue, reports, join(dir, 'data'));
    hub.start();
    const stop = s.start(hub);

    // emit a terminal event through the queue
    queue.emit('completed', { task });
    await vi.waitFor(() => expect(s.logs({ taskId: task.id })).toHaveLength(1));
    expect(payloads).toHaveLength(0); // failed delivery
    stop();
    queue.stop();
  });

  it('exposes the notification log through the API', async () => {
    const repoId = addRepo();
    const task = addTask(repoId, 'succeeded');
    addChatChannel('bot');
    const { email } = fakeEmail();
    const { chat } = fakeChat(99);
    const s = sender(email, chat, { attempts: 1 });
    await s.notify(task);

    const app = Fastify();
    buildNotificationRoutes(db, credentials, {
      reports,
      senderOptions: { attempts: 1, retryDelaysMs: [1] },
    }).register(app);
    await app.ready();
    const res = await app.inject({
      method: 'GET',
      url: `/api/notifications/logs?taskId=${task.id}`,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { status: string; channelName: string; channelType: string }[];
    expect(body).toHaveLength(1);
    expect(body[0].status).toBe('failed');
    expect(body[0].channelName).toBe('bot');
    expect(body[0].channelType).toBe('chat');
    await app.close();
  });

  it('routes failed review alerts to admins instead of the commit developer', async () => {
    const repoId = addRepo();
    const failedTask = addTask(repoId, 'failed', '模型超时');
    channels.setFailurePolicy({
      autoRetries: 2,
      notifyAdminsOnFailure: true,
      adminRecipients: ['ops-admin', 'ops@example.com'],
    });
    addChatChannel('bot');
    addEmailChannel('mail');

    const { email, sent } = fakeEmail();
    const { chat, payloads } = fakeChat();
    const s = sender(email, chat, { attempts: 1 });
    await s.notify(failedTask);

    expect(payloads).toHaveLength(1);
    const chatText = (payloads[0] as { text: string }).text;
    expect(chatText).toContain('ops-admin');
    expect(chatText).not.toContain('ops@example.com'); // chat author excludes email when non-email IDs exist
    expect(chatText).toContain('管理员排查');
    expect(chatText).toContain('已自动重试 2 次仍失败');
    expect(chatText).toContain(`/tasks/${failedTask.id}`);

    expect(sent).toHaveLength(1);
    expect(sent[0].to).toEqual(['ops@example.com']);
  });

  it('delivers gateway notifications with the commit author as recipient', async () => {
    const repoId = addRepo();
    const task = addTask(repoId, 'succeeded');
    addGatewayChannel('gw');

    const { email } = fakeEmail();
    const { chat } = fakeChat();
    const { gateway, requests } = fakeGateway();
    const s = sender(email, chat, { attempts: 1 }, gateway);
    await s.notify(task);

    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe('http://gw.example.com/api/send-batch');
    expect(requests[0].headers['X-Gateway-Key']).toBe('key-gw');
    expect(requests[0].items).toHaveLength(1);
    const item = requests[0].items[0] as { receiverUid: string; title: string; body: string; url: string };
    expect(item.receiverUid).toBe('zhangsan');
    expect(item.title).toContain('demo-repo');
    expect(item.title).toContain(task.node);
    expect(item.body).toContain('上库人员：zhangsan');
    expect(item.url).toBe(`http://crp.local/tasks/${task.id}`);

    const logs = s.logs({ taskId: task.id });
    expect(logs).toHaveLength(1);
    expect(logs[0].status).toBe('sent');
    expect(logs[0].channelType).toBe('gateway');
  });

  it('renders the stored template for gateway notifications', async () => {
    const repoId = addRepo();
    const task = addTask(repoId, 'succeeded');
    channels.create({
      type: 'gateway',
      name: 'gw-custom',
      apiUrl: 'http://gw.example.com/api/send-batch',
      template: 'Review {{repo}} {{node}}\n{{summary}}\n{{report_url}}',
      enabled: true,
    });

    const { email } = fakeEmail();
    const { chat } = fakeChat();
    const { gateway, requests } = fakeGateway();
    const s = sender(email, chat, { attempts: 1 }, gateway);
    await s.notify(task);

    const item = requests[0].items[0] as { title: string; body: string };
    expect(item.title).toBe(`Review demo-repo ${task.node}`);
    expect(item.body).toContain('http://crp.local/tasks/');
  });

  it('routes failure alerts to the admin list through the gateway batch', async () => {
    const repoId = addRepo();
    const failedTask = addTask(repoId, 'failed', '模型超时');
    channels.setFailurePolicy({
      adminRecipients: ['ops-admin', 'sec-admin'],
    });
    addGatewayChannel('gw');

    const { email } = fakeEmail();
    const { chat } = fakeChat();
    const { gateway, requests } = fakeGateway();
    const s = sender(email, chat, { attempts: 1 }, gateway);
    await s.notify(failedTask);

    expect(requests).toHaveLength(1);
    expect(requests[0].items.map((i) => (i as { receiverUid: string }).receiverUid)).toEqual([
      'ops-admin',
      'sec-admin',
    ]);
    const item = requests[0].items[0] as { body: string };
    expect(item.body).toContain('zhangsan'); // the commit author is named for admins to inspect
    expect(item.body).toContain('模型超时');
  });

  it('logs a gateway channel as failed when the endpoint keeps failing', async () => {
    const repoId = addRepo();
    const task = addTask(repoId, 'succeeded');
    addGatewayChannel('gw');

    const { email } = fakeEmail();
    const { chat } = fakeChat();
    const { gateway } = fakeGateway(3);
    const s = sender(email, chat, { attempts: 2 }, gateway);
    await s.notify(task);

    const logs = s.logs({ taskId: task.id });
    expect(logs).toHaveLength(1);
    expect(logs[0].status).toBe('failed');
    expect(logs[0].detail).toContain('推送接口不可达');
  });

  it('routes registration alerts to admins and escapes HTML in sendRaw email body', async () => {
    channels.setFailurePolicy({
      adminRecipients: ['superadmin', 'admin@example.com'],
    });
    addChatChannel('bot');
    addEmailChannel('mail');

    const sentMessages: { to: string; html: string; subject: string }[] = [];
    const capturingEmail = new EmailChannel(channels, () => ({
      sendMail: async (msg) => {
        sentMessages.push({ to: msg.to, html: msg.html, subject: msg.subject });
      },
    }));
    const { chat, payloads } = fakeChat();
    const s = sender(capturingEmail, chat, { attempts: 1 });

    await s.notifyRegistration({
      username: 'alice',
      displayName: '<b>Alice</b>',
      email: 'alice@example.com',
      reason: '<script>alert(1)</script>',
    });

    expect(payloads).toHaveLength(1);
    const chatText = (payloads[0] as { text: string }).text;
    // Chat recipient routes to admin, not the applicant
    expect(chatText).toContain('上库人员：superadmin');
    expect(chatText).toContain('/admin/users?tab=registrations');

    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0].to).toBe('admin@example.com');
    expect(sentMessages[0].html).not.toContain('<script>');
    expect(sentMessages[0].html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('manually pushes a completed task report bypassing trigger rules and logs the result', async () => {
    const repoId = addRepo();
    channels.setTrigger('failed_only'); // manual push must bypass this
    const task = addTask(repoId, 'succeeded');
    db.prepare(
      `INSERT INTO report (task_id, summary, issue_count, raw_path, parsed_ok)
       VALUES (?, '手动推送测试摘要', 1, '/tmp/manual.json', 1)`
    ).run(task.id);
    const botId = addChatChannel('bot', true);
    const disabledId = addChatChannel('disabled-bot', false);

    const { email } = fakeEmail();
    const { chat, payloads } = fakeChat();
    const s = sender(email, chat, { attempts: 1 });

    // Default: push to all enabled channels
    const resAll = await s.pushTask(task.id);
    expect(resAll.ok).toBe(true);
    expect(resAll.sent).toBe(1);
    expect(resAll.failed).toBe(0);
    expect(resAll.results).toHaveLength(1);
    expect(resAll.results[0].channelId).toBe(botId);
    expect(payloads).toHaveLength(1);
    expect((payloads[0] as { text: string }).text).toContain('手动推送测试摘要');

    // Explicit channelId: can target even a disabled channel
    const resOne = await s.pushTask(task.id, { channelId: disabledId });
    expect(resOne.ok).toBe(true);
    expect(resOne.sent).toBe(1);
    expect(resOne.results[0].channelId).toBe(disabledId);

    const logs = s.logs({ taskId: task.id });
    expect(logs).toHaveLength(2);
    expect(logs.every((l) => l.status === 'sent' && l.detail === '手动推送')).toBe(true);

    // Rejects non-succeeded tasks
    const failedTask = addTask(repoId, 'failed', 'err');
    await expect(s.pushTask(failedTask.id)).rejects.toThrow('仅支持推送已完成的评审任务报告');
  });

  it('formats concise Chinese notification summaries with defect counts and supports {{issue_count}}', async () => {
    const longZh = '本次提交主要调整了缓存淘汰策略并重构了多个核心模块中的锁粒度控制逻辑，整体结构清晰但在异常回滚与并发释放路径上仍存在几处值得关注的风险点，建议优先修复后再合入主干分支。'.repeat(2);
    const shortLong = formatNotificationSummary(
      { summary: longZh, issueCount: 3 },
      [
        { file: 'src/cache.ts', description: '空指针解引用', severity: 'critical' },
        { file: 'src/lock.ts', description: '锁未释放', severity: 'high' },
        { file: 'src/pool.ts', description: '边界检查缺失', severity: 'medium' },
      ]
    );
    expect(shortLong.length).toBeLessThanOrEqual(80);
    expect(shortLong.startsWith('发现 3 个缺陷（严重 1、高危 1、中危 1）：')).toBe(true);
    expect(shortLong.endsWith('…')).toBe(true);

    const englishWithIssues = formatNotificationSummary(
      { summary: 'Found potential null pointer dereference and missing bounds check across two modules.', issueCount: 2 },
      [
        { file: 'src/main.cpp', description: 'Buffer overflow in parser', severity: 'high' },
        { file: 'include/util.h', description: 'Null deref', severity: 'medium' },
      ]
    );
    expect(englishWithIssues).toBe('发现 2 个缺陷（高危 1、中危 1），涉及 main.cpp 等 2 个文件');

    const englishZero = formatNotificationSummary(
      { summary: '[success] 评审 1 个文件，No comments generated. Looks good to me.', issueCount: 0 },
      []
    );
    expect(englishZero).toBe('评审 1 个文件，未发现缺陷');

    // End-to-end context & {{issue_count}} placeholder in gateway channel
    const repoId = addRepo();
    const task = addTask(repoId, 'succeeded');
    const reportRes = db.prepare(
      `INSERT INTO report (task_id, summary, issue_count, raw_path, parsed_ok)
       VALUES (?, 'Modified auth middleware without token expiry check.', 2, '/tmp/pi.json', 1)`
    ).run(task.id);
    const reportId = Number(reportRes.lastInsertRowid);
    db.prepare(
      `INSERT INTO report_issue (report_id, file, severity, description) VALUES (?, 'src/auth.ts', 'high', '未校验令牌过期时间')`
    ).run(reportId);
    db.prepare(
      `INSERT INTO report_issue (report_id, file, severity, description) VALUES (?, 'src/session.ts', 'low', '缺少日志脱敏')`
    ).run(reportId);

    channels.create({
      type: 'gateway',
      name: 'gw-count',
      apiUrl: 'http://gw.example.com/api/send-batch',
      template: '【评审】{{repo}} {{node}}（{{issue_count}} 缺陷）\n{{summary}}',
      enabled: true,
    });

    const { email } = fakeEmail();
    const { chat } = fakeChat();
    const { gateway, requests } = fakeGateway();
    await sender(email, chat, { attempts: 1 }, gateway).notify(task);

    const item = requests[0].items[0] as { title: string; body: string; level?: string };
    expect(item.title).toBe(`【评审】demo-repo ${task.node}（2 缺陷）`);
    expect(item.body).toBe('发现 2 个缺陷（高危 1、低危 1）：未校验令牌过期时间');
    expect(item.level).toBe('error');
  });

  it('derives structured notification level and renders {{level}} placeholder', async () => {
    expect(deriveNotificationLevel('failed', [], 0)).toBe('error');
    expect(deriveNotificationLevel('succeeded', [], 0)).toBe('success');
    expect(deriveNotificationLevel('succeeded', [{ severity: 'medium' }, { severity: 'low' }], 2)).toBe('warning');
    expect(deriveNotificationLevel('succeeded', [{ severity: 'high' }], 1)).toBe('error');
    expect(deriveNotificationLevel('succeeded', [{ severity: 'critical' }], 1)).toBe('error');
    expect(deriveNotificationLevel('succeeded', [], 2)).toBe('warning');
    expect(deriveNotificationLevel('queued', [], 0)).toBe('info');

    const repoId = addRepo();
    const okTask = addTask(repoId, 'succeeded');
    const warnTask = addTask(repoId, 'succeeded');
    const failTask = addTask(repoId, 'failed', '模型超时');

    const warnReport = db.prepare(
      `INSERT INTO report (task_id, summary, issue_count, raw_path, parsed_ok)
       VALUES (?, '轻微风格问题', 1, '/tmp/warn.json', 1)`
    ).run(warnTask.id);
    db.prepare(
      `INSERT INTO report_issue (report_id, file, severity, description) VALUES (?, 'src/a.ts', 'medium', '建议提取常量')`
    ).run(Number(warnReport.lastInsertRowid));

    channels.create({
      type: 'gateway',
      name: 'gw-level',
      apiUrl: 'http://gw.example.com/api/send-batch',
      template: '[{{level}}] {{repo}} {{node}}\n{{summary}}',
      enabled: true,
    });

    const { email } = fakeEmail();
    const { chat } = fakeChat();
    const { gateway, requests } = fakeGateway();
    const s = sender(email, chat, { attempts: 1 }, gateway);

    await s.notify(okTask);
    await s.notify(warnTask);
    await s.notify(failTask);

    const emitted = requests.map((r) => r.items[0] as { title: string; level?: string });
    expect(emitted[0].level).toBe('success');
    expect(emitted[0].title).toBe(`[success] demo-repo ${okTask.node}`);
    expect(emitted[1].level).toBe('warning');
    expect(emitted[1].title).toBe(`[warning] demo-repo ${warnTask.node}`);
    expect(emitted[2].level).toBe('error');
    expect(emitted[2].title).toBe(`[error] demo-repo ${failTask.node}`);
  });
});

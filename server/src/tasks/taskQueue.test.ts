import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../db/database.js';
import { TaskQueue, isRateLimitedFailure, isRetryableFailure, type TaskRecord, type TaskSpawnHandler } from './taskQueue.js';
import { setRepoProviderPool } from '../providers/pool.js';
import { parseRetryAfter, retryDelay } from './rateLimit.js';
import { LogService } from '../logs/logService.js';
import type Database from 'better-sqlite3';

let dir: string;
let db: Database.Database;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'crp-queue-'));
  db = openDatabase({ dataDir: join(dir, 'data') });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  q?.stop();
  db?.close();
  rmSync(dir, { recursive: true, force: true });
});

let q: TaskQueue | undefined;

/** Fake executor: configurable delay, optional crash simulation. */
function fakeExecutor(
  delayMs = 30,
  opts: { failNode?: string; onSpawnSeen?: (t: TaskRecord) => void } = {}
) {
  return async (task: TaskRecord, onSpawn: (c: { kill: (s?: string) => void }) => void) => {
    opts.onSpawnSeen?.(task);
    // simulate a spawned child so cancellation can kill it
    const child = {
      killed: false,
      kill: () => {
        child.killed = true;
      },
    };
    onSpawn(child);
    const start = Date.now();
    while (Date.now() - start < delayMs) {
      if (child.killed) return { exitCode: -1, error: 'killed' };
      await new Promise((r) => setTimeout(r, 5));
    }
    if (task.node === opts.failNode) return { exitCode: 1, error: 'ocr failed: boom' };
    return { exitCode: 0 };
  };
}

function seedRepo(db: Database.Database, name = 'r1'): number {
  const info = db
    .prepare("INSERT INTO repo (type, name, url) VALUES ('svn', ?, 'http://x/y')")
    .run(name);
  return Number(info.lastInsertRowid);
}

function gatedExecutor() {
  const started: TaskRecord[] = [];
  const active = new Map<number, { release: () => void; signal: AbortSignal }>();
  const executor = async (task: TaskRecord, _onSpawn: TaskSpawnHandler, signal: AbortSignal) => {
    started.push(task);
    await new Promise<void>((release) => active.set(task.id, { release, signal }));
    active.delete(task.id);
    return { exitCode: 0 };
  };
  return {
    started,
    active,
    executor,
    release(task: TaskRecord) {
      active.get(task.id)!.release();
    },
  };
}

describe('TaskQueue lifecycle', () => {
  it('drains active work but leaves queued reviews for the next service start', async () => {
    const gate = gatedExecutor();
    q = new TaskQueue(db, gate.executor, 1);
    const repo = seedRepo(db);
    const active = q.enqueue(repo, 'r1', 'manual');
    const waiting = q.enqueue(repo, 'r2', 'manual');
    const done = vi.fn();
    const stopping = q.drainForShutdown().then(done);
    await Promise.resolve();
    expect(done).not.toHaveBeenCalled();
    gate.release(active);
    await stopping;
    expect(q.get(active.id).status).toBe('succeeded');
    expect(q.get(waiting.id).status).toBe('queued');
    expect(gate.started.map(t => t.node)).toEqual(['r1']);
    q = new TaskQueue(db, fakeExecutor(0));
    q.recoverFromRestart();
    await q.idle();
    expect(q.get(waiting.id).status).toBe('succeeded');
  });

  it('queues -> runs -> succeeds and emits completion events', async () => {
    q = new TaskQueue(db, fakeExecutor());
    const events: string[] = [];
    q.on('completed', (e) => events.push(`${e.task.status}:${e.task.node}`));
    const repoId = seedRepo(db);
    const t = q.enqueue(repoId, 'r100', 'manual', 'zhangsan');
    expect(t.status).toBe('queued');
    await q.idle();
    const after = q.get(t.id);
    expect(after.status).toBe('succeeded');
    expect(events).toEqual(['succeeded:r100']);
  });

  it('marks failed tasks with ocr error output', async () => {
    q = new TaskQueue(db, fakeExecutor(10, { failNode: 'r500' }));
    const repoId = seedRepo(db);
    const t = q.enqueue(repoId, 'r500', 'manual');
    await q.idle();
    const after = q.get(t.id);
    expect(after.status).toBe('failed');
    expect(after.error).toContain('ocr failed: boom');
    expect(after.ocrExitCode).toBe(1);
  });

  it('runs tasks of the same repo serially and different repos in parallel', async () => {
    const active = { r1: 0, r2: 0, maxR1: 0, maxR2: 0 };
    const executor = async (task: TaskRecord) => {
      const key = task.repoId === 1 ? 'r1' : 'r2';
      active[key]++;
      active[`max${key === 'r1' ? 'R1' : 'R2'}`] = Math.max(active[`max${key === 'r1' ? 'R1' : 'R2'}`], active[key]);
      await new Promise((r) => setTimeout(r, 60));
      active[key]--;
      return { exitCode: 0 };
    };
    q = new TaskQueue(db, executor, 2);
    seedRepo(db, 'r1'); // id 1
    seedRepo(db, 'r2'); // id 2
    db.prepare('UPDATE repo SET review_concurrency = 1').run();
    q.enqueue(1, 'a1', 'manual');
    q.enqueue(1, 'a2', 'manual');
    q.enqueue(2, 'b1', 'manual');
    q.enqueue(2, 'b2', 'manual');
    await q.idle();
    expect(active.maxR1).toBe(1); // serial per repo
    expect(active.maxR2).toBe(1);
    // all four finished
    const { total } = q.list({});
    expect(total).toBe(4);
    const succeeded = q.list({ status: 'succeeded' });
    expect(succeeded.total).toBe(4);
  });

  it('leases two slots by default, skips saturated repositories, and honors the global limit', async () => {
    const gate = gatedExecutor();
    const queue = q = new TaskQueue(db, gate.executor, 3);
    const a = seedRepo(db, 'a');
    const b = seedRepo(db, 'b');
    const a1 = queue.enqueue(a, 'a1', 'manual');
    const a2 = queue.enqueue(a, 'a2', 'manual');
    const a3 = queue.enqueue(a, 'a3', 'manual');
    const b1 = queue.enqueue(b, 'b1', 'manual');
    const b2 = queue.enqueue(b, 'b2', 'manual');

    await vi.waitFor(() => expect(gate.started.map(({ id }) => id)).toEqual([a1.id, a2.id, b1.id]));
    expect(gate.started.map(({ workspaceSlot }) => workspaceSlot)).toEqual([0, 1, 0]);
    expect(queue.get(a1.id).workspaceSlot).toBeUndefined();
    expect(queue.get(a3.id).status).toBe('queued');
    expect(queue.get(b2.id).status).toBe('queued');

    gate.release(a2);
    await vi.waitFor(() => expect(gate.started.at(-1)).toMatchObject({ id: a3.id, workspaceSlot: 1 }));
    expect(queue.get(b2.id).status).toBe('queued');

    gate.release(b1);
    await vi.waitFor(() => expect(gate.started.at(-1)).toMatchObject({ id: b2.id, workspaceSlot: 0 }));
    for (const task of [a1, a3, b2]) gate.release(task);
    await queue.idle();
  });

  it('keeps a cancelled slot leased until its executor exits and honors live repository limits', async () => {
    const gate = gatedExecutor();
    const queue = q = new TaskQueue(db, gate.executor, 4);
    const repoId = seedRepo(db);
    const first = queue.enqueue(repoId, 'r1', 'manual');
    const second = queue.enqueue(repoId, 'r2', 'manual');
    const third = queue.enqueue(repoId, 'r3', 'manual');
    await vi.waitFor(() => expect(gate.started).toHaveLength(2));

    expect(queue.cancel(first.id)).toBe(true);
    expect(gate.active.get(first.id)?.signal.aborted).toBe(true);
    expect(gate.active.get(second.id)?.signal.aborted).toBe(false);
    db.prepare('UPDATE repo SET review_concurrency = 1 WHERE id = ?').run(repoId);
    const other = queue.enqueue(seedRepo(db, 'other'), 'r4', 'manual');
    await vi.waitFor(() => expect(gate.started.at(-1)?.id).toBe(other.id));
    expect(queue.get(third.id).status).toBe('queued');
    expect(queue.get(first.id).status).toBe('running');

    gate.release(first);
    await vi.waitFor(() => expect(queue.get(first.id).status).toBe('cancelled'));
    expect(queue.get(third.id).status).toBe('queued');
    db.prepare('UPDATE repo SET review_concurrency = 2 WHERE id = ?').run(repoId);
    queue.kick();
    await vi.waitFor(() => expect(gate.started.at(-1)).toMatchObject({ id: third.id, workspaceSlot: 0 }));
    for (const task of [second, third, other]) gate.release(task);
    await queue.idle();
  });

  it('runs a queued task for a deleted repository so it can fail explicitly', async () => {
    const repoId = seedRepo(db);
    const taskId = Number(db.prepare(
      "INSERT INTO task (repo_id, node, trigger, status) VALUES (?, 'r1', 'auto', 'queued')"
    ).run(repoId).lastInsertRowid);
    db.prepare('DELETE FROM repo WHERE id = ?').run(repoId);
    const execute = vi.fn(async () => { throw new Error('repo not found'); });
    const queue = q = new TaskQueue(db, execute);
    queue.kick();
    await queue.idle();
    expect(execute).toHaveBeenCalledOnce();
    expect(queue.get(taskId)).toMatchObject({ status: 'failed', error: 'repo not found' });
  });

  it('cancelByRepo cancels queued and running tasks of that repo only', async () => {
    const gate = gatedExecutor();
    const queue = q = new TaskQueue(db, gate.executor, 4);
    const repoA = seedRepo(db, 'a');
    const repoB = seedRepo(db, 'b');
    const a1 = queue.enqueue(repoA, 'r1', 'manual');
    const a2 = queue.enqueue(repoA, 'r2', 'auto');
    const b1 = queue.enqueue(repoB, 'r3', 'manual');
    // repo A allows 2 concurrent reviews, so a1+a2 run; b1 runs too.
    await vi.waitFor(() => expect(gate.started).toHaveLength(3));

    const n = queue.cancelByRepo(repoA);
    expect(n).toBe(2);
    // both were running: they stay "running" until their executors exit
    expect(gate.active.get(a1.id)?.signal.aborted).toBe(true);
    expect(gate.active.get(a2.id)?.signal.aborted).toBe(true);
    expect(gate.active.get(b1.id)?.signal.aborted).toBe(false);

    gate.release(a1);
    gate.release(a2);
    await vi.waitFor(() => expect(queue.get(a1.id).status).toBe('cancelled'));
    expect(queue.get(a2.id).status).toBe('cancelled');
    gate.release(b1);
    await queue.idle();
    expect(queue.get(b1.id).status).toBe('succeeded');
  });

  it('binds a model from the repo pool at enqueue and spreads concurrent tasks', () => {
    const repoId = seedRepo(db);
    const a = Number(db.prepare(
      "INSERT INTO provider (name, api_base, model) VALUES ('a', 'http://x/v1', 'm-a')"
    ).run().lastInsertRowid);
    const b = Number(db.prepare(
      "INSERT INTO provider (name, api_base, model) VALUES ('b', 'http://x/v1', 'm-b')"
    ).run().lastInsertRowid);
    setRepoProviderPool(db, repoId, [a, b]);
    q = new TaskQueue(db, gatedExecutor().executor, 4);
    const t1 = q.enqueue(repoId, 'r1', 'manual');
    const t2 = q.enqueue(repoId, 'r2', 'manual');
    const t3 = q.enqueue(repoId, 'r3', 'manual');
    // 3 tasks, 2 models: a gets 2, b gets 1 — and each binding is persisted.
    expect([t1.providerId, t2.providerId, t3.providerId]).toEqual([a, b, a]);
    expect(t1.providerLabel).toBe('a · m-a');
    const rows = db.prepare('SELECT provider_id, provider_label FROM task ORDER BY id').all() as {
      provider_id: number; provider_label: string;
    }[];
    expect(rows).toEqual([
      { provider_id: a, provider_label: 'a · m-a' },
      { provider_id: b, provider_label: 'b · m-b' },
      { provider_id: a, provider_label: 'a · m-a' },
    ]);
  });

  it('leaves provider unbound when the repo has no pool (inherit global default)', () => {
    const repoId = seedRepo(db);
    q = new TaskQueue(db, gatedExecutor().executor, 4);
    const t = q.enqueue(repoId, 'r1', 'manual');
    expect(t.providerId).toBeUndefined();
    expect(t.providerLabel).toBeUndefined();
  });

  it('cancel kills a running task and marks it cancelled', async () => {
    q = new TaskQueue(db, fakeExecutor(2000)); // long-running
    const repoId = seedRepo(db);
    const t = q.enqueue(repoId, 'r700', 'manual');
    await new Promise((r) => setTimeout(r, 40)); // let it start
    expect(q.get(t.id).status).toBe('running');
    expect(q.cancel(t.id)).toBe(true);
    await q.idle();
    const after = q.get(t.id);
    expect(after.status).toBe('cancelled');
    expect(after.error).toContain('cancelled by user');
  });

  it('cancel a queued task without running it', async () => {
    q = new TaskQueue(db, fakeExecutor(50), 1);
    const repoId = seedRepo(db);
    const t1 = q.enqueue(repoId, 'r1', 'manual');
    const t2 = q.enqueue(repoId, 'r2', 'manual');
    // t1 occupies the only slot; t2 still queued
    q.cancel(t2.id);
    await q.idle();
    expect(q.get(t2.id).status).toBe('cancelled');
    expect(q.get(t1.id).status).toBe('succeeded');
  });

  it('recoverFromRestart marks stale running as failed and requeues queued', async () => {
    // create tasks directly in db as if a previous process left them
    const repoId = seedRepo(db);
    db.prepare(
      "INSERT INTO task (repo_id, node, trigger, status) VALUES (?, 'r900', 'auto', 'running')"
    ).run(repoId);
    db.prepare(
      "INSERT INTO task (repo_id, node, trigger, status) VALUES (?, 'r901', 'auto', 'queued')"
    ).run(repoId);
    q = new TaskQueue(db, fakeExecutor(10));
    q.recoverFromRestart();
    await q.idle();
    const stale = db
      .prepare("SELECT * FROM task WHERE node = 'r900'")
      .get() as TaskRecord;
    expect(stale.status).toBe('failed');
    expect(stale.error).toBe('service restarted');
    const requeued = db
      .prepare("SELECT * FROM task WHERE node = 'r901'")
      .get() as TaskRecord;
    expect(requeued.status).toBe('succeeded'); // requeued then executed
  });

  it('enqueueIfNew skips nodes already reviewed (any trigger, not cancelled)', async () => {
    q = new TaskQueue(db, fakeExecutor(5));
    const repoId = seedRepo(db);
    const t1 = q.enqueueIfNew(repoId, 'r1000', 'auto', 'zhangsan');
    expect(t1).not.toBeNull();
    await q.idle();
    const dup = q.enqueueIfNew(repoId, 'r1000', 'manual');
    expect(dup).toBeNull();
    // a cancelled task doesn't block a new one
    const t2 = q.enqueueIfNew(repoId, 'r1001', 'manual');
    q.cancel(t2!.id);
    await q.idle();
    const t3 = q.enqueueIfNew(repoId, 'r1001', 'auto');
    expect(t3).not.toBeNull();
  });

  it('list filters by author/status/trigger/repo and paginates', async () => {
    q = new TaskQueue(db, fakeExecutor(5), 1);
    const a = seedRepo(db, 'a');
    const b = seedRepo(db, 'b');
    q.enqueue(a, 'r1', 'auto', 'zhangsan');
    q.enqueue(a, 'r2', 'manual', 'lisi');
    q.enqueue(b, 'r3', 'auto', 'zhangsan');
    await q.idle();
    expect(q.list({ author: 'zhangsan' }).total).toBe(2);
    expect(q.list({ trigger: 'manual' }).total).toBe(1);
    expect(q.list({ repoId: b }).total).toBe(1);
    expect(q.list({ status: 'succeeded' }).total).toBe(3);
    const page = q.list({ limit: 2, offset: 0 });
    expect(page.items).toHaveLength(2);
    expect(page.total).toBe(3);
  });

  it('list filters by repo type (svn/git)', async () => {
    q = new TaskQueue(db, fakeExecutor(5), 1);
    const svnRepo = seedRepo(db, 'svn-a');
    const gitRepo = Number(
      db
        .prepare("INSERT INTO repo (type, name, url, branch) VALUES ('git', 'git-a', 'http://x/g', 'main')")
        .run().lastInsertRowid
    );
    q.enqueue(svnRepo, 'r1', 'manual');
    q.enqueue(gitRepo, 'abc123', 'manual');
    await q.idle();
    expect(q.list({ repoType: 'svn' }).total).toBe(1);
    expect(q.list({ repoType: 'git' }).total).toBe(1);
    expect(q.list({ repoType: 'git' }).items[0].node).toBe('abc123');
    // deleting the repo keeps history but the soft reference no longer matches
    db.prepare('DELETE FROM repo WHERE id = ?').run(gitRepo);
    expect(q.list({ repoType: 'git' }).total).toBe(0);
    expect(q.list({}).total).toBe(2);
  });

  it('does not auto-retry environmental failures that a rerun cannot fix', async () => {
    db.prepare(
      "INSERT INTO setting (key, value) VALUES ('review_auto_retries', '2') ON CONFLICT(key) DO UPDATE SET value = '2'"
    ).run();
    const repoId = seedRepo(db);
    let attempts = 0;
    q = new TaskQueue(db, async () => {
      attempts++;
      // The #18 failure shape: one unreadable file aborts the whole search.
      return { exitCode: 1, error: 'Error: review incomplete: 14 of 22 selected item(s) failed' };
    }, 1);

    const t = q.enqueue(repoId, 'r-incomplete', 'manual', 'dev-a');
    await q.idle();
    expect(attempts).toBe(1); // no pointless rerun
    expect(q.get(t.id).status).toBe('failed');
    expect(q.get(t.id).error).toContain('review incomplete');
  });

  it('classifies retryable vs environmental failures', () => {
    expect(isRetryableFailure('Error: review incomplete: 3 of 9 failed', 1)).toBe(false);
    expect(isRetryableFailure('read SVN revision file "a.h": svn cat -r 1: exit status 1', 1)).toBe(false);
    expect(isRetryableFailure('SVN 服务器访问超时（网络问题，非凭据问题）', 1)).toBe(false);
    expect(isRetryableFailure('工作副本准备失败: svn update timed out', -1)).toBe(false);
    // ocr reports a rate-limited review as "review incomplete" as well; the 429 wins.
    expect(isRetryableFailure('Error: review incomplete: 8 of 10 selected item(s) failed', 1)).toBe(false);
    expect(isRetryableFailure(
      'LLM completion error: POST "https://gw/v1/chat/completions": 429 Too Many Requests {"code":"rate_limit_exceeded"}\n' +
      'Error: review incomplete: 8 of 10 selected item(s) failed', 1
    )).toBe(true);
    // Transient LLM / network failures still get a retry.
    expect(isRetryableFailure('LLM call failed: rate limited', 1)).toBe(true);
    expect(isRetryableFailure('ocr 执行超时被终止（已运行超过 30 分钟）', -1)).toBe(true);
    expect(isRetryableFailure(null, 1)).toBe(true);
  });

  it('auto-retries failed review up to configured count and only emits completed once exhausted', async () => {
    db.prepare(
      "INSERT INTO setting (key, value) VALUES ('review_auto_retries', '2') ON CONFLICT(key) DO UPDATE SET value = '2'"
    ).run();
    const repoId = seedRepo(db);
    let attempts = 0;
    const completedEvents: string[] = [];
    q = new TaskQueue(db, async () => {
      attempts++;
      return { exitCode: 1, error: `attempt ${attempts} failed` };
    }, 1);
    q.on('completed', (e) => completedEvents.push(e.task.status));

    const t = q.enqueue(repoId, 'r-fail', 'manual', 'dev-a');
    await q.idle();
    expect(attempts).toBe(3); // 1 initial + 2 retries
    expect(completedEvents).toEqual(['failed']); // emitted only once at the end
    expect(q.get(t.id).error).toBe('attempt 3 failed');

    // Also succeeds on retry if a later attempt passes
    let attempts2 = 0;
    const q2 = new TaskQueue(db, async () => {
      attempts2++;
      return attempts2 < 2 ? { exitCode: 1, error: 'transient' } : { exitCode: 0 };
    }, 1);
    const t2 = q2.enqueue(repoId, 'r-flaky', 'manual', 'dev-a');
    await q2.idle();
    expect(attempts2).toBe(2);
    expect(q2.get(t2.id).status).toBe('succeeded');
    q2.stop();
  });

  it('recognises rate limiting in a failure reason', () => {
    // The shapes seen on 2026-12-16: the SDK status line and the gateway's own wording.
    expect(isRateLimitedFailure(
      'LLM completion error: POST "https://gw/v1/chat/completions": 429 Too Many Requests {"type":"rate_limit_error"}'
    )).toBe(true);
    expect(isRateLimitedFailure('{"message":"【DeepSeek-V4.1-flash-1017】调用频率（qpm）超限","code":"rate_limit_exceeded"}')).toBe(true);
    expect(isRateLimitedFailure('Error: review incomplete: 8 of 10 selected item(s) failed')).toBe(false);
    expect(isRateLimitedFailure('read SVN revision file "a.h": svn cat -r 1: exit status 1')).toBe(false);
    expect(isRateLimitedFailure(null)).toBe(false);
  });

  it.each([
    ['engine flag', { rateLimited: true }, 'Error: review incomplete', [40, 80]],
    ['text only', {}, 'POST "https://gw/v1/chat/completions": 429 Too Many Requests\nError: review incomplete', [40, 80]],
    ['normalized', { failure: { kind: 'rate-limit' } }, 'Error: review incomplete', [40, 80]],
    ['Retry-After', { failure: { kind: 'rate-limit', retryAfterMs: 7000 } }, 'try later', [7000, 7000]],
    ['transient', { failure: { kind: 'transient' } }, 'connection reset', [3000, 3000]],
  ] as const)('schedules %s retries exactly at each deadline', async (name, hints, error, waits) => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    db.prepare("INSERT OR REPLACE INTO setting (key, value) VALUES ('review_auto_retries','2')").run();
    const logs = new LogService(100);
    let attempts = 0;
    q = new TaskQueue(db, async () => ++attempts < 3
      ? { exitCode: 1, error, ...hints }
      : { exitCode: 0 }, 1, logs, undefined, 3000, 40);
    const task = q.enqueue(seedRepo(db), 'r-limited', 'manual');
    await vi.advanceTimersByTimeAsync(0);
    for (const [index, ms] of waits.entries()) {
      await vi.advanceTimersByTimeAsync(ms - 1);
      expect(attempts).toBe(index + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(attempts).toBe(index + 2);
    }
    await q.idle();
    expect(q.get(task.id).status).toBe('succeeded');
    const lines = logs.recent({ src: 'task' }).items.filter((line) => line.msg.includes('检测到模型限流（HTTP 429）'));
    expect(lines).toHaveLength(name === 'transient' ? 0 : 2);
  });

  it.each([
    ['negative engine flag', { rateLimited: false }],
    ['permanent', { failure: { kind: 'permanent' } }],
    ['exhausted quota', { failure: { kind: 'quota-exhausted' } }],
    ['retry veto', { retryable: false, rateLimited: true }],
  ] as const)('does not override %s by scanning a misleading error tail', async (_, hints) => {
    db.prepare("INSERT OR REPLACE INTO setting (key, value) VALUES ('review_auto_retries','1')").run();
    const executor = vi.fn(async () => ({
      exitCode: 1, error: 'LLM completion error: 429 Too Many Requests\nError: review incomplete', ...hints,
    }));
    q = new TaskQueue(db, executor, 1, undefined, undefined, 1, 1);
    const task = q.enqueue(seedRepo(db), 'r-incomplete', 'manual');
    await q.idle();
    expect(executor).toHaveBeenCalledTimes(1);
    expect(q.get(task.id).status).toBe('failed');
  });

  it('parses Retry-After, bounds automatic waits and caps positive jitter', () => {
    const now = Date.parse('2026-12-16T00:00:00Z');
    expect(parseRetryAfter('7')).toBe(7000);
    expect(parseRetryAfter('Wed, 16 Dec 2026 00:01:00 GMT', now)).toBe(60_000);
    expect(parseRetryAfter('-3')).toBeUndefined();
    expect(parseRetryAfter('wait 7 seconds')).toBeUndefined();
    expect(retryDelay({ kind: 'rate-limit', retryAfterMs: 3_600_000 }, 0, 3000, 60_000)).toBeNull();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    expect(retryDelay({ kind: 'rate-limit' }, 2, 3000, 60_000)).toBe(252_000);
    expect(retryDelay({ kind: 'rate-limit' }, 3, 3000, 60_000)).toBe(300_000);
  });

  it('can be cancelled while waiting out a rate limit', async () => {
    db.prepare(
      "INSERT INTO setting (key, value) VALUES ('review_auto_retries', '1') ON CONFLICT(key) DO UPDATE SET value = '1'"
    ).run();
    const repoId = seedRepo(db);
    let attempts = 0;
    q = new TaskQueue(db, async () => {
      attempts++;
      return attempts === 1
        ? { exitCode: 1, error: 'Error: review incomplete: 8 of 10 selected item(s) failed', rateLimited: true }
        : { exitCode: 0 };
    }, 1, undefined, undefined, 3000, 60_000);
    const t = q.enqueue(repoId, 'r-limited-cancel', 'manual', 'dev-a');
    await vi.waitFor(() => expect(attempts).toBe(1));
    expect(q.cancel(t.id)).toBe(true);
    await q.idle();
    expect(attempts).toBe(1);
    expect(q.get(t.id)).toMatchObject({ status: 'cancelled', error: 'cancelled by user' });
  });

  it('names the rate limit when a rate-limited review fails for good', async () => {
    const repoId = seedRepo(db);
    const logs = new LogService(100);
    q = new TaskQueue(db, async () => ({
      exitCode: 1, error: 'Error: review incomplete: 8 of 10 selected item(s) failed', rateLimited: true,
    }), 1, logs);
    const t = q.enqueue(repoId, 'r-limited-final', 'manual', 'dev-a');
    await q.idle();
    expect(q.get(t.id).status).toBe('failed');
    const errors = logs.recent({ level: 'error', src: 'task' }).items.map((line) => line.msg);
    expect(errors.at(-1)).toContain('模型限流（HTTP 429）');
  });

  it('dedupes identical (repo, node, trigger) enqueue', async () => {    q = new TaskQueue(db, fakeExecutor(5));
    const repoId = seedRepo(db);
    const t1 = q.enqueue(repoId, 'r42', 'auto');
    const t2 = q.enqueue(repoId, 'r42', 'auto');
    expect(t1.id).toBe(t2.id);
  });
});

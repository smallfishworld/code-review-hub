import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { openDatabase } from '../db/database.js';
import { SecretStore } from '../crypto/secrets.js';
import { CredentialService } from '../crypto/credentialService.js';
import { requiredAccessFor } from '../auth/permissions.js';
import { ReportService } from '../tasks/reportService.js';
import { buildShareRoutes } from '../share/shareRoutes.js';
import { MemoryStore } from './store.js';
import { WikiStore } from './wikiStore.js';
import {
  extractIssueFeatures,
  findMatchingSuppression,
  issueFingerprint,
  keywordJaccard,
} from './suppressFilter.js';
import { processFeedback, revokeFeedback } from './feedback.js';
import { isBugfixCommit, runImplicitFixVerification } from './evolutionLearner.js';
import { parseDistillOps, runDistillation } from './distill.js';
import { getMemoryHealth, runArchivalScan, runCompaction } from './evolve.js';
import { buildMemoryRoutes } from './routes.js';

let dir: string;
let db: Database.Database;
let store: MemoryStore;
let wikiStore: WikiStore;
let server: Server | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'crp-flywheel-'));
  db = openDatabase({ dataDir: dir });
  db.prepare("INSERT INTO repo (id, type, name, url) VALUES (1, 'git', 'r1', 'http://example/r1')").run();
  store = new MemoryStore(db, dir);
  wikiStore = new WikiStore(db, dir);
});

afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve) => {
      server!.closeAllConnections();
      server!.close(() => resolve());
    });
    server = undefined;
  }
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function seedTaskIssue(opts?: {
  taskId?: number;
  file?: string;
  line?: number;
  severity?: string;
  category?: string;
  description?: string;
}): { taskId: number; issueId: number } {
  const taskId =
    opts?.taskId ??
    (db.prepare('SELECT COALESCE(MAX(id), 0) + 1 AS n FROM task').get() as { n: number }).n;
  db.prepare(
    "INSERT OR IGNORE INTO task (id, repo_id, node, trigger, status) VALUES (?, 1, ?, 'manual', 'succeeded')"
  ).run(taskId, `node-${taskId}`);
  db.prepare(
    "INSERT OR IGNORE INTO report (id, task_id, summary, issue_count, raw_path, parsed_ok) VALUES (?, ?, 's', 1, ?, 1)"
  ).run(taskId, taskId, join(dir, `${taskId}.json`));
  const info = db
    .prepare(
      `INSERT INTO report_issue (report_id, file, line, severity, category, description)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(
      taskId,
      opts?.file ?? 'src/auth/login.ts',
      opts?.line ?? 42,
      opts?.severity ?? 'high',
      opts?.category ?? 'security',
      opts?.description ?? '调用 `parseToken()` 时未校验空指针'
    );
  return { taskId, issueId: Number(info.lastInsertRowid) };
}

describe('multi-dimensional suppression matcher V2', () => {
  it('extracts symbols and normalized English/CJK keywords, computes Jaccard similarity', () => {
    const feat = extractIssueFeatures({
      description: '调用 `parseToken` 处理 session timeout 令牌校验失败 line 12',
    });
    expect(feat.symbol).toBe('parseToken');
    expect(feat.keywords).toContain('parsetoken');
    expect(feat.keywords).toContain('session');
    expect(feat.keywords).toContain('令牌');
    expect(feat.keywords.length).toBeLessThanOrEqual(24);
    expect(keywordJaccard(['a', 'b', 'c'], ['b', 'c', 'd'])).toBeCloseTo(0.5, 5);
  });

  it('matches reworded suppressions by symbol/line + keywords and increments hits on report indexing', () => {
    const first = seedTaskIssue({
      file: 'src/auth/login.ts',
      line: 40,
      category: 'security',
      description: '调用 `parseToken` 时缺少 session 空指针校验',
    });
    processFeedback(db, store, first.taskId, {
      issueId: first.issueId,
      verdict: 'false_positive',
      note: '上层中间件已校验',
    });

    // Reworded description with same symbol and nearby line -> matches via Pass 2
    const reworded = '确认 `parseToken` 缺少 session 空指针校验';
    const hitId = findMatchingSuppression(db, 1, {
      file: 'src/auth/login.ts',
      line: 52,
      category: 'security',
      description: reworded,
    });
    expect(hitId).not.toBeNull();

    // Different category -> rejected
    const missCat = findMatchingSuppression(db, 1, {
      file: 'src/auth/login.ts',
      line: 52,
      category: 'style',
      description: reworded,
    });
    expect(missCat).toBeNull();

    // ReportService records effective hit when suppression fires
    const rawPath = join(dir, 'raw-report.json');
    writeFileSync(rawPath, JSON.stringify({ status: 'success', comments: [] }));
    const nextTaskId = 99;
    db.prepare(
      "INSERT INTO task (id, repo_id, node, trigger, status) VALUES (?, 1, 'n99', 'manual', 'succeeded')"
    ).run(nextTaskId);
    const reports = new ReportService(db);
    reports.indexNormalizedReport(nextTaskId, {
      rawPath,
      engineName: 'ocr',
      summary: 's',
      issues: [
        {
          file: 'src/auth/login.ts',
          startLine: 45,
          category: 'security',
          description: reworded,
        },
      ],
    });
    expect(reports.detail(nextTaskId)!.suppressedIssues).toHaveLength(1);
    const sup = store.get(hitId!)!;
    expect(sup.hits).toBe(1);
    expect(sup.lastUsedAt).not.toBeNull();
  });
});

describe('feedback 2.0: promote, crystallize, revoke, overwrite', () => {
  it('promotes injected candidate on fixed without creating history spam, and crystallizes pitfall on 2nd same-module fix', () => {
    const cand = store.create({
      repoId: 1,
      kind: 'pitfall',
      scope: 'src/auth',
      title: '令牌空指针',
      body: '解析前判空',
      tier: 'candidate',
      confidence: 0.28,
    });
    const first = seedTaskIssue({ file: 'src/auth/a.ts', category: 'bug', description: '空指针异常' });
    db.prepare('INSERT INTO memory_injection (task_id, memory_id) VALUES (?, ?)').run(first.taskId, cand.id);

    const out1 = processFeedback(db, store, first.taskId, { issueId: first.issueId, verdict: 'fixed' });
    expect(out1.memoryId).toBeNull();
    expect(store.list(1, { kind: 'history' })).toHaveLength(0);
    expect(store.get(cand.id)!.tier).toBe('verified');
    expect(store.get(cand.id)!.confidence).toBeGreaterThanOrEqual(0.65);

    const second = seedTaskIssue({ file: 'src/auth/b.ts', category: 'bug', description: '数据库事务未回滚' });
    const out2 = processFeedback(db, store, second.taskId, { issueId: second.issueId, verdict: 'fixed' });
    expect(out2.memoryAction).toBe('created');
    expect(store.get(out2.memoryId!)!.kind).toBe('pitfall');
    expect(store.get(out2.memoryId!)!.tier).toBe('verified');
  });

  it('revokeFeedback rolls back false_positive count and archives orphaned suppression; overwrite atomically swaps verdict', () => {
    const first = seedTaskIssue({ file: 'src/x.ts', category: 'bug', description: '误报样本' });
    const fpOut = processFeedback(db, store, first.taskId, {
      issueId: first.issueId,
      verdict: 'false_positive',
      note: '误报',
    });
    const supId = fpOut.memoryId!;
    expect(store.get(supId)!.feedbackCount).toBe(1);

    // Revoking rolls back count and archives orphaned suppression
    const revoked = revokeFeedback(db, store, first.taskId, first.issueId);
    expect(revoked).toEqual({ revoked: true, rolledBackMemoryId: supId });
    expect(store.get(supId)!.feedbackCount).toBe(0);
    expect(store.get(supId)!.status).toBe('archived');

    // Re-mark false_positive, then overwrite with wont_fix atomically
    const fpOut2 = processFeedback(db, store, first.taskId, {
      issueId: first.issueId,
      verdict: 'false_positive',
      note: '再次误报',
    });
    expect(store.get(fpOut2.memoryId!)!.status).toBe('active');
    const swapped = processFeedback(db, store, first.taskId, {
      issueId: first.issueId,
      verdict: 'wont_fix',
      note: '改为保留风险',
      overwrite: true,
    });
    expect(swapped.memory!.kind).toBe('pitfall');
    expect(store.get(fpOut2.memoryId!)!.status).toBe('archived');
  });
});

describe('implicit commit verification + bugfix detection', () => {
  it('detects bugfix commits and promotes candidate injected into prior task when issue disappears', () => {
    expect(isBugfixCommit('fix(auth): handle null token', ['src/auth/login.ts'])).toBe(true);
    expect(isBugfixCommit('修复登录空指针', ['src/auth/login.ts'])).toBe(true);
    expect(isBugfixCommit('feat: add dashboard', ['src/a.ts'])).toBe(false);
    expect(isBugfixCommit('fix: huge refactor', ['1', '2', '3', '4', '5', '6', '7', '8', '9'])).toBe(false);

    const cand = store.create({
      repoId: 1,
      kind: 'pitfall',
      scope: 'src/auth',
      title: '空指针候选',
      body: '注意判空',
      tier: 'candidate',
      confidence: 0.28,
    });
    const prior = seedTaskIssue({
      taskId: 1,
      file: 'src/auth/login.ts',
      line: 20,
      severity: 'high',
      category: 'bug',
      description: '未判空',
    });
    db.prepare('INSERT INTO memory_injection (task_id, memory_id) VALUES (?, ?)').run(prior.taskId, cand.id);

    // Current task (id=2) touches src/auth/login.ts and does NOT re-report the bug
    db.prepare(
      "INSERT INTO task (id, repo_id, node, trigger, status) VALUES (2, 1, 'node-2', 'manual', 'succeeded')"
    ).run();
    db.prepare(
      "INSERT INTO report (id, task_id, summary, issue_count, raw_path, parsed_ok) VALUES (2, 2, 'clean', 0, ?, 1)"
    ).run(join(dir, '2.json'));

    const res = runImplicitFixVerification(db, store, 1, 2, ['src/auth/login.ts']);
    expect(res).toEqual({ verifiedIssues: 1, promotedEntries: 1 });
    expect(store.get(cand.id)!.tier).toBe('verified');
    expect(store.get(cand.id)!.confidence).toBeGreaterThanOrEqual(0.65);

    const actions = (
      db.prepare('SELECT action FROM memory_evolution_log WHERE repo_id = 1').all() as { action: string }[]
    ).map((r) => r.action);
    expect(actions).toContain('implicit_fix_verified');
    expect(actions).toContain('candidate_promoted');
  });
});

describe('RAG-before-Write distillation', () => {
  it('parses structured ops and executes skip/candidate/promote/patch_wiki/supersede_entry', async () => {
    const ops = parseDistillOps(
      JSON.stringify([
        { op: 'noop' },
        { op: 'patch_wiki', slug: 'modules/auth', bullet: '- 变更令牌格式须同步更新验签逻辑' },
        { op: 'upsert_entry', kind: 'pitfall', scope: 'src/auth', title: '新坑点', body: '内容', confidence: 0.28 },
      ])
    );
    expect(ops.map((o) => o.op)).toEqual(['noop', 'patch_wiki', 'upsert_entry']);

    const creds = new CredentialService(db, new SecretStore(join(dir, 'keys')));
    // Clean 0-issue non-bugfix review skips LLM call even with no provider configured!
    const skipped = await runDistillation(
      db,
      creds,
      store,
      { repoId: 1, taskId: 1, changedFiles: ['src/auth/a.ts'], commitMessage: 'chore: docs', issueSummaries: [] },
      wikiStore
    );
    expect(skipped).toEqual({ created: 0, merged: 0 });

    // Seed task #1 (FK for source_task_id), wiki, old entry, and existing candidate
    db.prepare(
      "INSERT INTO task (id, repo_id, node, trigger, status) VALUES (1, 1, 'n1', 'manual', 'succeeded')"
    ).run();
    const modWiki = wikiStore.upsert({
      repoId: 1,
      slug: 'modules/auth',
      pageKind: 'module',
      scope: 'src/auth',
      title: '认证模块',
      body: '### 职责边界\n认证与鉴权',
    }).page;
    const oldEntry = store.create({
      repoId: 1,
      kind: 'convention',
      scope: 'src/auth',
      title: '旧规范',
      body: '已废弃',
    });
    const cand = store.create({
      repoId: 1,
      kind: 'pitfall',
      scope: 'src/auth',
      title: '既有候选',
      body: '需要佐证',
      tier: 'candidate',
      confidence: 0.28,
    });

    server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      const responseOps = [
        { op: 'patch_wiki', slug: 'modules/auth', bullet: '- 修改 token 时同步刷新过期时间' },
        { op: 'upsert_entry', targetId: cand.id, kind: 'pitfall', scope: 'src/auth', title: '既有候选', body: '已二次佐证' },
        { op: 'upsert_entry', kind: 'pitfall', scope: 'src/auth', title: '全新候选', body: '首次观察' },
        { op: 'supersede_entry', oldId: oldEntry.id, kind: 'convention', scope: 'src/auth', title: '新规范', body: '替代旧规范' },
      ];
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(responseOps) } }] }));
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    db.prepare(
      "INSERT INTO provider (name, api_base, model, protocol) VALUES ('local', ?, 'qwen3:4b', 'openai')"
    ).run(`http://127.0.0.1:${port}`);

    const res = await runDistillation(
      db,
      creds,
      store,
      {
        repoId: 1,
        taskId: 1,
        changedFiles: ['src/auth/login.ts'],
        commitMessage: 'refactor: auth',
        issueSummaries: ['- [high] src/auth/login.ts:10 issue'],
      },
      wikiStore
    );
    expect(res).toEqual({ created: 2, merged: 2 });
    expect(wikiStore.get(modWiki.id)!.body).toContain('同步刷新过期时间');
    expect(store.get(cand.id)!.tier).toBe('verified');
    expect(store.get(cand.id)!.confidence).toBeGreaterThanOrEqual(0.6);
    expect(store.findByTitle(1, 'pitfall', '全新候选')!.tier).toBe('candidate');
    expect(store.get(oldEntry.id)!.status).toBe('archived');
    expect(store.get(oldEntry.id)!.supersededByEntryId).not.toBeNull();
  });
});

describe('sleep consolidation, governance APIs, and share revoke', () => {
  it('runs dead-scope GC, exposure demotion, 30d decay, and scope-safe compaction', () => {
    const wc = join(dir, 'workcopies', '1');
    mkdirSync(join(wc, 'src', 'live'), { recursive: true });
    mkdirSync(join(wc, 'src', 'other'), { recursive: true });

    const deadWiki = wikiStore.upsert({
      repoId: 1,
      slug: 'modules/dead',
      pageKind: 'module',
      scope: 'src/deleted',
      title: '已删除模块',
      body: '旧说明',
    }).page;
    const deadEntry = store.create({
      repoId: 1,
      kind: 'pitfall',
      scope: 'src/deleted',
      title: '失效路径坑点',
      body: 'body',
    });
    const exposedCand = store.create({
      repoId: 1,
      kind: 'pitfall',
      scope: 'src/live',
      title: '零命中候选',
      body: 'body',
      tier: 'candidate',
      confidence: 0.35,
    });
    db.prepare('UPDATE memory_entry SET exposures = 16 WHERE id = ?').run(exposedCand.id);

    const decayEntry = store.create({
      repoId: 1,
      kind: 'convention',
      scope: 'src/live',
      title: '久未使用',
      body: 'body',
      confidence: 0.5,
    });
    db.prepare('UPDATE memory_entry SET updated_at = ? WHERE id = ?').run(
      new Date(Date.now() - 40 * 86_400_000).toISOString(),
      decayEntry.id
    );

    // Same title in different scopes must NOT be merged by compaction
    store.create({ repoId: 1, kind: 'convention', scope: 'src/live', title: '同名', body: 'a' });
    store.create({ repoId: 1, kind: 'convention', scope: 'src/other', title: '同名', body: 'b' });

    const health = getMemoryHealth(db, store, wikiStore, 1, dir);
    expect(health.staleEntries).toBe(1);
    expect(health.staleWikiPages).toBe(1);
    expect(health.candidateEntries).toBe(1);
    expect(health.highExposureZeroHit).toBe(1);

    const archivedCount = runArchivalScan(store, 1, { wikiStore, workspacePath: wc });
    expect(archivedCount).toBe(2);
    expect(wikiStore.get(deadWiki.id)!.stale).toBe(true);
    expect(store.get(deadEntry.id)!.status).toBe('archived');
    expect(store.get(deadEntry.id)!.stale).toBe(true);
    expect(store.get(exposedCand.id)!.status).toBe('archived');
    expect(store.get(decayEntry.id)!.confidence).toBeCloseTo(0.41, 2);

    const compact = runCompaction(db, store, 1, { force: true });
    expect(compact).toEqual({ triggered: true, merged: 0 });
    expect(store.list(1, { kind: 'convention', status: 'active' }).filter((e) => e.title === '同名')).toHaveLength(2);
  });

  it('guards dead-scope GC against path traversal, resets 30d decay cooldown, and buckets verified exposure penalties', () => {
    const wc = join(dir, 'workcopies', '1');
    mkdirSync(join(wc, 'src', 'live'), { recursive: true });
    // Even if ../../ exists outside wcDir, dead-scope GC must treat traversal scope as stale/non-existent.
    const traversalEntry = store.create({
      repoId: 1,
      kind: 'pitfall',
      scope: '../..',
      title: '路径越界作用域',
      body: 'body',
    });

    // Entry with lastUsedAt 40d ago: decays once, then immediate re-scan must NOT decay again.
    const oldTs = new Date(Date.now() - 40 * 86_400_000).toISOString();
    const decayWithLastUsed = store.create({
      repoId: 1,
      kind: 'convention',
      scope: 'src/live',
      title: '冷却期测试',
      body: 'body',
      confidence: 0.7,
    });
    db.prepare('UPDATE memory_entry SET last_used_at = ?, updated_at = ? WHERE id = ?').run(
      oldTs,
      oldTs,
      decayWithLastUsed.id
    );

    // Verified entry exposed 20 times with 0 hits: penalized once, NOT again at 21, then again at 30.
    const verifiedExposed = store.create({
      repoId: 1,
      kind: 'convention',
      scope: 'src/live',
      title: '曝光分桶测试',
      body: 'body',
      tier: 'verified',
      confidence: 0.8,
    });
    db.prepare('UPDATE memory_entry SET exposures = 20 WHERE id = ?').run(verifiedExposed.id);

    // First scan
    runArchivalScan(store, 1, { wikiStore, workspacePath: wc });
    expect(store.get(traversalEntry.id)!.status).toBe('archived');
    expect(store.get(traversalEntry.id)!.stale).toBe(true);

    const confAfterFirstDecay = store.get(decayWithLastUsed.id)!.confidence;
    expect(confAfterFirstDecay).toBeCloseTo(0.7 * 0.82, 4);

    const confAfterFirstPenalty = store.get(verifiedExposed.id)!.confidence;
    expect(confAfterFirstPenalty).toBeCloseTo(0.65, 4);

    // Second scan immediately after (bump exposures to 21 — still same 15-bucket)
    db.prepare('UPDATE memory_entry SET exposures = 21 WHERE id = ?').run(verifiedExposed.id);
    runArchivalScan(store, 1, { wikiStore, workspacePath: wc });
    expect(store.get(decayWithLastUsed.id)!.confidence).toBeCloseTo(confAfterFirstDecay, 4);
    expect(store.get(verifiedExposed.id)!.confidence).toBeCloseTo(confAfterFirstPenalty, 4);

    // Third scan at exposures = 30 (enters 2nd 15-bucket -> 2nd penalty applies)
    db.prepare('UPDATE memory_entry SET exposures = 30 WHERE id = ?').run(verifiedExposed.id);
    runArchivalScan(store, 1, { wikiStore, workspacePath: wc });
    expect(store.get(verifiedExposed.id)!.confidence).toBeCloseTo(0.5, 4);
  });

  it('serves governance APIs, combined reload, feedback DELETE, and share feedback DELETE with RBAC', async () => {
    expect(requiredAccessFor('GET', '/api/repos/1/memory/health')).toBe('authenticated');
    expect(requiredAccessFor('GET', '/api/repos/1/memory/evolution')).toBe('authenticated');
    expect(requiredAccessFor('POST', '/api/repos/1/memory/gc')).toBe('memory:edit');
    expect(requiredAccessFor('POST', '/api/repos/1/memory/consolidate')).toBe('memory:edit');
    expect(requiredAccessFor('POST', '/api/repos/1/memory/batch')).toBe('memory:edit');
    expect(requiredAccessFor('DELETE', '/api/tasks/1/feedback/2')).toBe('feedback:write');
    expect(requiredAccessFor('DELETE', '/api/share/tok/feedback/2')).toBe('public');

    const app = Fastify();
    const creds = new CredentialService(db, new SecretStore(join(dir, 'keys')));
    const reports = new ReportService(db);
    buildMemoryRoutes(db, creds, dir).register(app);
    const share = buildShareRoutes(db, reports, { dataDir: dir });
    share.register(app);
    await app.ready();
    try {
      const e = store.create({
        repoId: 1,
        kind: 'pitfall',
        title: '批量测试',
        body: 'body',
        tier: 'candidate',
        confidence: 0.3,
      });
      const batch = await app.inject({
        method: 'POST',
        url: '/api/repos/1/memory/batch',
        payload: { action: 'promote', ids: [e.id] },
      });
      expect(batch.statusCode).toBe(200);
      expect(batch.json()).toEqual({ action: 'promote', affected: 1 });
      expect(store.get(e.id)!.tier).toBe('verified');

      const evo = await app.inject({ method: 'GET', url: '/api/repos/1/memory/evolution' });
      expect(evo.statusCode).toBe(200);
      expect((evo.json() as { items: unknown[] }).items.length).toBeGreaterThan(0);

      const reload = await app.inject({ method: 'POST', url: '/api/repos/1/memory/reload' });
      expect(reload.statusCode).toBe(200);
      expect(reload.json()).toMatchObject({ wikiUpdated: 0, wikiCreated: 0 });

      const seeded = seedTaskIssue({ file: 'src/share.ts', description: '分享撤销测试' });
      const { token } = share.service.ensure(seeded.taskId);
      const fp = await app.inject({
        method: 'POST',
        url: `/api/share/${token}/feedback`,
        payload: { issueId: seeded.issueId, verdict: 'false_positive', note: '误报原因足够长测试' },
      });
      expect(fp.statusCode).toBe(200);
      const del = await app.inject({
        method: 'DELETE',
        url: `/api/share/${token}/feedback/${seeded.issueId}`,
      });
      expect(del.statusCode).toBe(200);
      expect((del.json() as { revoked: boolean }).revoked).toBe(true);

      // Direct suppression check
      expect(issueFingerprint({ file: 'src/share.ts', description: 'x' })).toMatch(/^[0-9a-f]{8}$/);
    } finally {
      await app.close();
    }
  });

  it('skips dead-scope stale detection when workspace only contains .git (no-checkout)', () => {
    const bareWc = join(dir, 'workcopies', '1');
    mkdirSync(join(bareWc, '.git'), { recursive: true });

    const wiki = wikiStore.upsert({
      repoId: 1,
      slug: 'modules/auth',
      pageKind: 'module',
      scope: 'src/auth',
      title: '认证模块',
      body: '说明',
    }).page;
    const entry = store.create({
      repoId: 1,
      kind: 'pitfall',
      scope: 'src/auth',
      title: '鉴权坑点',
      body: 'body',
    });

    const health = getMemoryHealth(db, store, wikiStore, 1, dir);
    expect(health.staleEntries).toBe(0);
    expect(health.staleWikiPages).toBe(0);

    const archivedCount = runArchivalScan(store, 1, { wikiStore, workspacePath: bareWc });
    expect(archivedCount).toBe(0);
    expect(store.get(entry.id)!.status).toBe('active');
    expect(wikiStore.get(wiki.id)!.stale).toBe(false);
  });
});

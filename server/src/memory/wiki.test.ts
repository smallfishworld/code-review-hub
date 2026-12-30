import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import Database from 'better-sqlite3';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, SCHEMA_VERSION } from '../db/database.js';
import { SecretStore } from '../crypto/secrets.js';
import { CredentialService } from '../crypto/credentialService.js';
import { requiredAccessFor } from '../auth/permissions.js';
import { MemoryStore, MemoryError, memoryDir } from './store.js';
import { WikiStore, validateWikiSlug, wikiDir } from './wikiStore.js';
import {
  bootstrapRepoWiki,
  findRepoWorkspace,
  scanWorkspaceModules,
} from './wikiBootstrap.js';
import { assembleReviewContext, resolveContextBudget } from './assembler.js';
import { buildMemoryRoutes } from './routes.js';

let dir: string;
let db: Database.Database;
let store: MemoryStore;
let wikiStore: WikiStore;
let server: Server | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'crp-wiki-'));
  db = openDatabase({ dataDir: dir });
  db.prepare("INSERT INTO repo (id, type, name, url) VALUES (1, 'git', 'r1', 'http://example/r1')").run();
  db.prepare("INSERT INTO repo (id, type, name, url) VALUES (2, 'git', 'r2', 'http://example/r2')").run();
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

describe('migration v24 + lifecycle columns', () => {
  it('reaches schema v24 with wiki tables, FTS triggers, changed_files, evolution log, and backfill', () => {
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(24);
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);

    // Confirm candidate backfill logic on simulated pre-v24 entries
    const eLow = store.create({
      repoId: 1,
      kind: 'pitfall',
      title: 'low',
      body: 'body',
      confidence: 0.4,
    });
    const eSup = store.create({
      repoId: 1,
      kind: 'suppression',
      title: 'sup',
      body: 'body',
      fingerprint: 'aabbccdd',
      confidence: 0.4,
    });
    const eHigh = store.create({
      repoId: 1,
      kind: 'convention',
      title: 'high',
      body: 'body',
      confidence: 0.7,
    });

    // Apply the exact backfill SQL from v24 migration
    db.exec(
      "UPDATE memory_entry SET tier = 'verified'; UPDATE memory_entry SET tier = 'candidate' WHERE kind != 'suppression' AND feedback_count = 0 AND confidence < 0.5;"
    );
    expect(store.get(eLow.id)!.tier).toBe('candidate');
    expect(store.get(eSup.id)!.tier).toBe('verified');
    expect(store.get(eHigh.id)!.tier).toBe('verified');

    // task.changed_files exists
    db.prepare(
      "INSERT INTO task (id, repo_id, node, trigger, status, changed_files) VALUES (1, 1, 'n1', 'manual', 'succeeded', '[\"src/a.ts\"]')"
    ).run();
    const row = db.prepare('SELECT changed_files FROM task WHERE id = 1').get() as { changed_files: string };
    expect(JSON.parse(row.changed_files)).toEqual(['src/a.ts']);

    // recordExposures does not bump hits or lastUsedAt
    store.recordExposures([eHigh.id, eHigh.id]);
    const afterExp = store.get(eHigh.id)!;
    expect(afterExp.exposures).toBe(1);
    expect(afterExp.hits).toBe(0);
    expect(afterExp.lastUsedAt).toBeNull();

    store.markUsed([eHigh.id]);
    const afterHit = store.get(eHigh.id)!;
    expect(afterHit.hits).toBe(1);
    expect(afterHit.lastUsedAt).not.toBeNull();

    // Evolution log writes cleanly
    store.logEvolution({
      repoId: 1,
      action: 'candidate_created',
      targetType: 'entry',
      targetId: eLow.id,
      taskId: 1,
      detail: 'created from review',
    });
    const logs = db.prepare('SELECT action, target_type, target_id FROM memory_evolution_log WHERE repo_id = 1').all();
    expect(logs).toEqual([{ action: 'candidate_created', target_type: 'entry', target_id: eLow.id }]);

    // Wiki FTS5 table stays in sync
    if (wikiStore.ftsAvailable()) {
      wikiStore.upsert({
        repoId: 1,
        slug: 'modules/auth',
        pageKind: 'module',
        scope: 'src/auth',
        title: '鉴权模块',
        body: '处理令牌签发与验证流程',
      });
      const hit = db
        .prepare("SELECT rowid FROM memory_wiki_fts WHERE memory_wiki_fts MATCH '\"令牌签发\"'")
        .all();
      expect(hit).toHaveLength(1);
    }
  });

  it('reactivates an archived entry when restored via reloadFromMarkdown (Stage 1 review fix)', () => {
    const entry = store.create({
      repoId: 1,
      kind: 'pitfall',
      title: '可恢复坑点',
      body: '原始内容',
    });
    store.update(entry.id, { status: 'archived' });
    expect(store.get(entry.id)!.status).toBe('archived');

    mkdirSync(memoryDir(dir, 1), { recursive: true });
    const file = join(memoryDir(dir, 1), 'pitfalls.md');
    writeFileSync(
      file,
      `# pitfall — repo 1\n\n<!-- crh-entry: {"id":${entry.id},"scope":null,"fingerprint":null} -->\n## 可恢复坑点\n\n恢复后的内容\n`,
      'utf8'
    );
    const res = store.reloadFromMarkdown(1);
    expect(res).toEqual({ updated: 1, created: 0 });
    expect(store.get(entry.id)!.status).toBe('active');
    expect(store.get(entry.id)!.body).toBe('恢复后的内容');
    expect(readFileSync(file, 'utf8')).toContain('恢复后的内容');
  });
});

describe('WikiStore', () => {
  it('validates slugs strictly and rejects path traversal', () => {
    expect(() => validateWikiSlug('_index')).not.toThrow();
    expect(() => validateWikiSlug('_invariants')).not.toThrow();
    expect(() => validateWikiSlug('modules/auth-v2.core')).not.toThrow();
    expect(() => validateWikiSlug('../secret')).toThrow(MemoryError);
    expect(() => validateWikiSlug('modules/../etc/passwd')).toThrow(MemoryError);
    expect(() => validateWikiSlug('modules/UPPER')).toThrow(MemoryError);
    expect(() => validateWikiSlug('other/page')).toThrow(MemoryError);
  });

  it('supports CRUD, IDOR protection, pinned protection, markdown projection, reload, and index rebuild', () => {
    const inv = wikiStore.upsert({
      repoId: 1,
      slug: '_invariants',
      pageKind: 'invariants',
      title: '全局红线',
      body: '禁止硬编码密钥。',
      pinned: true,
    });
    expect(inv.action).toBe('created');
    expect(existsSync(join(wikiDir(dir, 1), '_invariants.md'))).toBe(true);
    const rawInv = readFileSync(join(wikiDir(dir, 1), '_invariants.md'), 'utf8');
    expect(rawInv).toContain('<!-- crh-wiki:');

    // respectPinned prevents overwriting pinned pages
    const skipped = wikiStore.upsert(
      {
        repoId: 1,
        slug: '_invariants',
        pageKind: 'invariants',
        title: '覆盖尝试',
        body: '新内容',
      },
      { respectPinned: true }
    );
    expect(skipped.action).toBe('skipped_pinned');
    expect(wikiStore.get(inv.page.id)!.body).toBe('禁止硬编码密钥。');

    const mod = wikiStore.upsert({
      repoId: 1,
      slug: 'modules/auth',
      pageKind: 'module',
      scope: 'server/src/auth',
      title: '认证模块',
      body: '### 职责边界\n处理登录与会话',
    });
    expect(existsSync(join(wikiDir(dir, 1), 'modules', 'auth.md'))).toBe(true);

    // Cross-repo IDOR returns 404
    expect(() => wikiStore.update(mod.page.id, { body: 'hack' }, 2)).toThrow(
      expect.objectContaining({ statusCode: 404 })
    );
    expect(() => wikiStore.delete(mod.page.id, 2)).toThrow(
      expect.objectContaining({ statusCode: 404 })
    );

    // Rebuild index
    const idx = wikiStore.rebuildIndex(1);
    expect(idx?.body).toContain('modules/auth');
    expect(idx?.body).toContain('server/src/auth');

    // Manual markdown edit reloads cleanly
    const modFile = join(wikiDir(dir, 1), 'modules', 'auth.md');
    writeFileSync(
      modFile,
      readFileSync(modFile, 'utf8').replace('处理登录与会话', '处理登录、RBAC 与会话'),
      'utf8'
    );
    expect(wikiStore.reloadFromMarkdown(1)).toEqual({ updated: 3, created: 0 });
    expect(wikiStore.get(mod.page.id)!.body).toContain('RBAC');

    // Telemetry counters are independent
    wikiStore.recordExposures([mod.page.id, mod.page.id]);
    wikiStore.recordUsefulHits([mod.page.id]);
    const refreshed = wikiStore.get(mod.page.id)!;
    expect(refreshed.exposures).toBe(1);
    expect(refreshed.usefulHits).toBe(1);

    // Deleting the last module deletes unpinned _index on rebuild
    wikiStore.delete(mod.page.id, 1);
    expect(wikiStore.rebuildIndex(1)).toBeNull();
    expect(wikiStore.getBySlug(1, '_index')).toBeNull();
  });
});

describe('wikiBootstrap', () => {
  it('discovers the most recently modified versioned/slotted workspace across workcopies and repos', () => {
    const oldWc = join(dir, 'workcopies', '1');
    const newWc = join(dir, 'workcopies', '1-v2-slot-1');
    const repoFallback = join(dir, 'repos', '1-s0');
    mkdirSync(oldWc, { recursive: true });
    mkdirSync(newWc, { recursive: true });
    mkdirSync(repoFallback, { recursive: true });
    writeFileSync(join(oldWc, 'a.ts'), '');
    writeFileSync(join(newWc, 'a.ts'), '');
    writeFileSync(join(repoFallback, 'a.ts'), '');

    const t1 = new Date('2026-01-01T00:00:00Z');
    const t2 = new Date('2026-02-01T00:00:00Z');
    const t3 = new Date('2026-03-01T00:00:00Z');
    utimesSync(oldWc, t1, t1);
    utimesSync(repoFallback, t2, t2);
    utimesSync(newWc, t3, t3);

    expect(findRepoWorkspace(dir, 1)).toBe(newWc);
  });

  it('ignores bare --no-checkout directories containing only .git/.svn', () => {
    const bareWc = join(dir, 'workcopies', '1');
    const slotWc = join(dir, 'workcopies', '1-slot-0');
    mkdirSync(join(bareWc, '.git'), { recursive: true });
    mkdirSync(join(slotWc, 'src'), { recursive: true });

    const older = new Date('2026-01-01T00:00:00Z');
    const newer = new Date('2026-03-01T00:00:00Z');
    utimesSync(slotWc, older, older);
    utimesSync(bareWc, newer, newer);

    expect(findRepoWorkspace(dir, 1)).toBe(slotWc);

    // When only a bare --no-checkout directory exists, returns null
    rmSync(slotWc, { recursive: true, force: true });
    expect(findRepoWorkspace(dir, 1)).toBeNull();
  });

  it('scans module clusters, skips vendor/dot dirs, reads CodeGraph hints read-only, and bootstraps Wiki while skipping pinned pages', async () => {
    const wc = join(dir, 'repos', '1-v1-s0');
    mkdirSync(join(wc, 'server', 'src', 'auth'), { recursive: true });
    mkdirSync(join(wc, 'server', 'src', 'memory'), { recursive: true });
    mkdirSync(join(wc, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(wc, 'package.json'), '{"name":"demo"}');
    writeFileSync(join(wc, 'server', 'src', 'auth', 'login.ts'), 'export function login() {}');
    writeFileSync(join(wc, 'server', 'src', 'memory', 'store.ts'), 'export class Store {}');
    writeFileSync(join(wc, 'node_modules', 'pkg', 'ignored.js'), 'module.exports = {}');

    // Create a minimal mock CodeGraph sqlite DB inside wc
    const cgDir = join(wc, '.codegraph-crh-1234');
    mkdirSync(cgDir, { recursive: true });
    const cgDb = new Database(join(cgDir, 'codegraph.db'));
    cgDb.exec('CREATE TABLE nodes (name TEXT, file_path TEXT); INSERT INTO nodes VALUES (\'login\', \'server/src/auth/login.ts\');');
    cgDb.close();

    const scan = scanWorkspaceModules(wc);
    expect(scan.modules.map((m) => m.scope)).toContain('server/src/auth');
    expect(scan.modules.some((m) => m.scope.includes('node_modules'))).toBe(false);
    expect(scan.codeGraphHints).toContain('symbol: login @ server/src/auth/login.ts');

    // Seed a pinned invariants page that must not be overwritten
    wikiStore.upsert({
      repoId: 1,
      slug: '_invariants',
      pageKind: 'invariants',
      title: '人工置顶红线',
      body: '绝不可覆盖',
      pinned: true,
    });

    // Mock local no-API-key LLM endpoint returning <think> + Wiki JSON
    server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      const payload = {
        invariants: { title: 'LLM 红线', body: '应被跳过' },
        modules: [
          {
            slug: 'modules/auth',
            scope: 'server/src/auth',
            title: '认证模块',
            body: '### 职责边界\n登录鉴权\n### 核心状态与不变量\n会话过期\n### 变更联动点 (Change Coupling)\npermissions.ts\n### 模块专属 Checklist\n校验 IDOR',
          },
        ],
      };
      res.end(JSON.stringify({ choices: [{ message: { content: `<think>analysis</think>\n${JSON.stringify(payload)}` } }] }));
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    db.prepare(
      "INSERT INTO provider (name, api_base, model, protocol) VALUES ('local', ?, 'qwen3:4b', 'openai')"
    ).run(`http://127.0.0.1:${port}`);

    const creds = new CredentialService(db, new SecretStore(join(dir, 'keys')));
    const res = await bootstrapRepoWiki(db, creds, store, wikiStore, dir, 1);
    expect(res.created).toBe(1);
    expect(res.skippedPinned).toBe(1);
    expect(wikiStore.getBySlug(1, '_invariants')!.body).toBe('绝不可覆盖');
    expect(wikiStore.getBySlug(1, 'modules/auth')!.body).toContain('Change Coupling');
    expect(wikiStore.getBySlug(1, '_index')!.body).toContain('modules/auth');

    const evo = db.prepare("SELECT action FROM memory_evolution_log WHERE repo_id = 1").all() as { action: string }[];
    expect(evo.map((e) => e.action)).toContain('wiki_bootstrap');
  });
});

describe('assembleReviewContext (5-bucket assembler)', () => {
  it('returns empty text when repo has no wiki pages and no entries', () => {
    const res = assembleReviewContext(db, store, wikiStore, 1, {
      changedFiles: ['src/app.ts'],
      identifiers: [],
    });
    expect(res.text).toBe('');
    expect(res.tokens).toBe(0);
    expect(res.wikiPages).toEqual([]);
    expect(res.entries).toEqual([]);
  });

  it('scales budget by model contextWindow', () => {
    expect(resolveContextBudget()).toBe(1600);
    expect(resolveContextBudget({ contextWindow: 128_000 })).toBe(2200);
    expect(resolveContextBudget({ contextWindow: 200_000 })).toBe(3200);
    expect(resolveContextBudget({ contextWindow: 200_000, budgetTokens: 900 })).toBe(900);
  });

  it('orders all 5 buckets, prioritizes specific deeper module scopes, caps candidates at 2, and obeys budget', () => {
    wikiStore.upsert({
      repoId: 1,
      slug: '_invariants',
      pageKind: 'invariants',
      title: '全局红线',
      body: '所有写入操作必须校验 repo_id。',
    });
    wikiStore.upsert({
      repoId: 1,
      slug: 'modules/server',
      pageKind: 'module',
      scope: 'server',
      title: '后端总模块',
      body: '后端通用说明',
    });
    wikiStore.upsert({
      repoId: 1,
      slug: 'modules/server-auth',
      pageKind: 'module',
      scope: 'server/auth',
      title: '认证子模块',
      body: '认证子模块专属 Checklist',
    });
    wikiStore.upsert({
      repoId: 1,
      slug: 'modules/web',
      pageKind: 'module',
      scope: 'web',
      title: '前端模块',
      body: '前端 React 组件说明',
    });

    store.create({
      repoId: 1,
      kind: 'convention',
      title: '置顶规范',
      body: '所有错误使用中文提示',
      pinned: true,
    });
    store.create({
      repoId: 1,
      kind: 'suppression',
      scope: 'server/auth',
      title: '已知误报',
      body: '忽略该告警',
      fingerprint: '11223344',
    });
    for (let i = 1; i <= 3; i++) {
      store.create({
        repoId: 1,
        kind: 'pitfall',
        scope: 'server/auth',
        title: `观察坑点${i}`,
        body: `候选内容${i}`,
        tier: 'candidate',
        confidence: 0.45,
      });
    }

    const res = assembleReviewContext(
      db,
      store,
      wikiStore,
      1,
      { changedFiles: ['server/auth/login.ts'], identifiers: [] },
      { contextWindow: 200_000 }
    );
    expect(res.budget).toBe(3200);
    expect(res.tokens).toBeLessThanOrEqual(res.budget);

    // Deeper matching module appears before shallower parent module
    const authIdx = res.text.indexOf('[Wiki:modules/server-auth]');
    const serverIdx = res.text.indexOf('[Wiki:modules/server]');
    expect(authIdx).toBeGreaterThan(-1);
    expect(serverIdx).toBeGreaterThan(authIdx);

    // Un-inlined module appears in Bucket 4 index
    expect(res.text).toContain('其他模块索引');
    expect(res.text).toContain('modules/web');

    // At most 2 candidate entries labeled [观察期参考]
    const candMatches = res.text.match(/\[观察期参考\]/g) ?? [];
    expect(candMatches.length).toBeLessThanOrEqual(2);
    expect(candMatches.length).toBe(2);

    // Bucket ordering: Bucket 1 < Bucket 2 < Bucket 3 < Bucket 4
    expect(res.text.indexOf('## 全局不变量与置顶规范')).toBeLessThan(res.text.indexOf('## 命中模块 Wiki'));
    expect(res.text.indexOf('## 命中模块 Wiki')).toBeLessThan(res.text.indexOf('## 校准账本与历史经验'));
    expect(res.text.indexOf('## 校准账本与历史经验')).toBeLessThan(res.text.indexOf('## 其他模块索引'));
  });
});

describe('Wiki REST APIs + RBAC', () => {
  it('enforces RBAC policies and serves CRUD + IDOR + preview wikiCount', async () => {
    expect(requiredAccessFor('GET', '/api/repos/1/memory/wiki')).toBe('authenticated');
    expect(requiredAccessFor('POST', '/api/repos/1/memory/wiki')).toBe('memory:edit');
    expect(requiredAccessFor('PUT', '/api/repos/1/memory/wiki/5')).toBe('memory:edit');
    expect(requiredAccessFor('DELETE', '/api/repos/1/memory/wiki/5')).toBe('memory:edit');

    const app = Fastify();
    const creds = new CredentialService(db, new SecretStore(join(dir, 'keys')));
    buildMemoryRoutes(db, creds, dir).register(app);
    await app.ready();
    try {
      const created = await app.inject({
        method: 'POST',
        url: '/api/repos/1/memory/wiki',
        payload: {
          slug: 'modules/billing',
          pageKind: 'module',
          scope: 'src/billing',
          title: '计费模块',
          body: '处理订单与扣款',
        },
      });
      expect(created.statusCode).toBe(201);
      const { page } = created.json() as { page: { id: number } };

      const list = await app.inject({ method: 'GET', url: '/api/repos/1/memory/wiki' });
      expect(list.statusCode).toBe(200);
      const items = (list.json() as { items: { slug: string }[] }).items;
      expect(items.map((i) => i.slug)).toEqual(['_index', 'modules/billing']);

      // Cross-repo IDOR blocked
      expect(
        (await app.inject({ method: 'PUT', url: `/api/repos/2/memory/wiki/${page.id}`, payload: { body: 'x' } })).statusCode
      ).toBe(404);
      expect((await app.inject({ method: 'DELETE', url: `/api/repos/2/memory/wiki/${page.id}` })).statusCode).toBe(404);

      const preview = await app.inject({ method: 'GET', url: '/api/repos/1/memory/preview' });
      expect(preview.statusCode).toBe(200);
      const pBody = preview.json() as { text: string; tokens: number; budget: number; count: number; wikiCount: number };
      expect(pBody.tokens).toBeLessThanOrEqual(pBody.budget);
      expect(typeof pBody.wikiCount).toBe('number');
      expect(pBody.text).toContain('modules/billing');

      const del = await app.inject({ method: 'DELETE', url: `/api/repos/1/memory/wiki/${page.id}` });
      expect(del.statusCode).toBe(204);
      const afterDel = (
        (await app.inject({ method: 'GET', url: '/api/repos/1/memory/wiki' })).json() as { items: unknown[] }
      ).items;
      expect(afterDel).toEqual([]);
    } finally {
      await app.close();
    }
  });
});

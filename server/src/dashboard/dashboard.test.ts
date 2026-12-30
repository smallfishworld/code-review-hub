import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { openDatabase } from '../db/database.js';
import { buildAuthRoutes } from '../auth/authRoutes.js';
import { requiredAccessFor } from '../auth/permissions.js';
import { buildDashboardRoutes } from './dashboardRoutes.js';
import { DashboardService } from './dashboardService.js';
import { formatDefectId, parseDefectIdQuery } from '../tasks/defectId.js';
import { issueFingerprint } from '../memory/suppressFilter.js';

let dir: string;
let db: Database.Database;
let service: DashboardService;
let svnRepoId: number;
let gitRepoId: number;
let issueIds: number[];

function seedData(database: Database.Database) {
  svnRepoId = Number(
    database
      .prepare("INSERT INTO repo (type, name, url, enabled) VALUES ('svn', 'core-svn', 'svn://host/core', 1)")
      .run().lastInsertRowid
  );
  gitRepoId = Number(
    database
      .prepare(
        "INSERT INTO repo (type, name, url, branch, enabled) VALUES ('git', 'web-git', 'https://host/web.git', 'main', 1)"
      )
      .run().lastInsertRowid
  );
  const ocrEngineId = Number(
    database.prepare("INSERT INTO engine (name, kind, enabled) VALUES ('ocr-main', 'ocr', 1)").run().lastInsertRowid
  );
  const piEngineId = Number(
    database.prepare("INSERT INTO engine (name, kind, enabled) VALUES ('pi-auto', 'pi', 1)").run().lastInsertRowid
  );

  database
    .prepare('INSERT INTO monitor_rule (repo_id, interval_seconds, enabled) VALUES (?, 60, 1)')
    .run(svnRepoId);

  const insertTask = database.prepare(
    `INSERT INTO task (repo_id, node, trigger, status, author, engine_id, commit_date, commit_message, started_at, finished_at, created_at)
     VALUES (?, ?, 'auto', ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const insertReport = database.prepare(
    `INSERT INTO report (task_id, summary, issue_count, raw_path, parsed_ok, engine)
     VALUES (?, 'summary', ?, '/tmp/raw.json', 1, ?)`
  );
  const insertIssue = database.prepare(
    `INSERT INTO report_issue (report_id, file, line, end_line, severity, category, description, suggestion, suppressed, fingerprint)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );

  const nowIso = new Date().toISOString();
  const t1 = Number(
    insertTask.run(
      svnRepoId,
      '100',
      'succeeded',
      'zhangsan',
      ocrEngineId,
      '2026-12-01T09:00:00.000Z',
      'init order',
      nowIso,
      nowIso,
      '2026-12-10 10:00:00'
    ).lastInsertRowid
  );
  const t2 = Number(
    insertTask.run(
      svnRepoId,
      'r105',
      'succeeded',
      'lisi',
      piEngineId,
      '2026-12-10T10:00:00.000Z',
      'fix refund',
      nowIso,
      nowIso,
      '2026-12-10 10:05:00'
    ).lastInsertRowid
  );
  const t3 = Number(
    insertTask.run(
      gitRepoId,
      'aaa1111bbbb2222',
      'succeeded',
      'Zhang San',
      piEngineId,
      '2026-12-15T18:00:00+08:00',
      'add checkout',
      nowIso,
      nowIso,
      '2026-12-15 10:00:00'
    ).lastInsertRowid
  );
  const t4 = Number(
    insertTask.run(
      gitRepoId,
      'ccc3333dddd4444',
      'succeeded',
      'wangwu',
      ocrEngineId,
      null,
      'fallback created_at',
      nowIso,
      nowIso,
      '2026-12-20 08:00:00'
    ).lastInsertRowid
  );
  // Running + queued + failed tasks for live status
  insertTask.run(svnRepoId, '110', 'running', 'zhangsan', ocrEngineId, nowIso, 'wip', nowIso, null, nowIso);
  insertTask.run(gitRepoId, 'eee5555ffff6666', 'queued', 'lisi', piEngineId, nowIso, 'queued', null, null, nowIso);
  insertTask.run(gitRepoId, 'fff7777aaaa8888', 'failed', 'wangwu', ocrEngineId, nowIso, 'boom', nowIso, nowIso, nowIso);

  const r1 = Number(insertReport.run(t1, 2, 'ocr-main').lastInsertRowid);
  const r2 = Number(insertReport.run(t2, 1, 'pi-auto').lastInsertRowid);
  const r3 = Number(insertReport.run(t3, 2, 'pi-auto').lastInsertRowid);
  const r4 = Number(insertReport.run(t4, 1, 'ocr-main').lastInsertRowid);

  const fpDup = issueFingerprint({
    file: 'src/order.ts',
    line: 12,
    category: 'bug',
    description: '【问题】空指针风险',
  });
  const i1 = Number(
    insertIssue.run(
      r1,
      'src/order.ts',
      12,
      14,
      'high',
      'bug',
      '【问题】空指针风险',
      'if (!x) return;',
      0,
      fpDup
    ).lastInsertRowid
  );
  const i2 = Number(
    insertIssue.run(
      r1,
      'src/order.ts',
      45,
      45,
      'low',
      'documentation',
      '【问题】注释与返回值不符',
      null,
      0,
      issueFingerprint({ file: 'src/order.ts', line: 45, category: 'documentation', description: '【问题】注释与返回值不符' })
    ).lastInsertRowid
  );
  // Suppressed issue must be excluded by default.
  insertIssue.run(r1, 'src/legacy.ts', 1, 1, 'medium', 'style', 'suppressed noise', null, 1, 'deadbeef');

  const i3 = Number(
    insertIssue.run(
      r2,
      'src/refund.ts',
      88,
      90,
      'critical',
      'security',
      '=SUM(A1:A2) SQL 注入风险',
      'use prepared stmt',
      0,
      issueFingerprint({ file: 'src/refund.ts', line: 88, category: 'security', description: '=SUM(A1:A2) SQL 注入风险' })
    ).lastInsertRowid
  );
  // Duplicate fingerprint across commits for uniqueFingerprints check.
  const i4 = Number(
    insertIssue.run(r3, 'src/order.ts', 12, 14, 'high', 'bug', '【问题】空指针风险', null, 0, fpDup).lastInsertRowid
  );
  const i5 = Number(
    insertIssue.run(
      r3,
      'src/pay.ts',
      20,
      22,
      'medium',
      'performance',
      '【问题】循环内重复查询',
      null,
      0,
      issueFingerprint({ file: 'src/pay.ts', line: 20, category: 'performance', description: '【问题】循环内重复查询' })
    ).lastInsertRowid
  );
  const i6 = Number(
    insertIssue.run(
      r4,
      'src/ui.tsx',
      5,
      5,
      'low',
      'maintainability',
      '【问题】缺少错误处理',
      null,
      0,
      issueFingerprint({ file: 'src/ui.tsx', line: 5, category: 'maintainability', description: '【问题】缺少错误处理' })
    ).lastInsertRowid
  );

  // Feedbacks: i1 has false_positive then valid (valid must be ignored!)
  database
    .prepare(
      `INSERT INTO review_feedback (task_id, issue_id, verdict, note, operator_name)
       VALUES (?, ?, 'false_positive', '误报测试', '张三')`
    )
    .run(t1, i1);
  database
    .prepare(
      `INSERT INTO review_feedback (task_id, issue_id, verdict, note, operator_name)
       VALUES (?, ?, 'valid', '忽略', '李四')`
    )
    .run(t1, i1);
  // i2 has fixed then wont_fix (latest non-valid wins -> wont_fix)
  database
    .prepare(
      `INSERT INTO review_feedback (task_id, issue_id, verdict, note, operator_name)
       VALUES (?, ?, 'fixed', '先修', '张三')`
    )
    .run(t1, i2);
  database
    .prepare(
      `INSERT INTO review_feedback (task_id, issue_id, verdict, note, operator_name)
       VALUES (?, ?, 'wont_fix', '暂缓处理', '张三')`
    )
    .run(t1, i2);
  // i3 fixed
  database
    .prepare(
      `INSERT INTO review_feedback (task_id, issue_id, verdict, note, operator_name)
       VALUES (?, ?, 'fixed', '已加参数化', '李四')`
    )
    .run(t2, i3);

  issueIds = [i1, i2, i3, i4, i5, i6];
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'crp-dash-'));
  db = openDatabase({ dataDir: dir });
  seedData(db);
  service = new DashboardService(db);
});

afterEach(() => {
  db?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('defectId helpers', () => {
  it('formats and parses CRH defect IDs', () => {
    expect(formatDefectId(42)).toBe('CRH-42');
    expect(parseDefectIdQuery('CRH-42')).toBe(42);
    expect(parseDefectIdQuery('crh 108')).toBe(108);
    expect(parseDefectIdQuery('#7')).toBe(7);
    expect(parseDefectIdQuery('99')).toBe(99);
    expect(parseDefectIdQuery('src/foo.ts')).toBeNull();
    expect(parseDefectIdQuery('CRH-0')).toBeNull();
  });
});

describe('DashboardService', () => {
  it('computes overview KPIs, excludes suppressed, dedups fingerprints, and resolves latest non-valid verdict', () => {
    const ov = service.getOverview({});
    expect(ov.kpi.totalTasks).toBe(7);
    expect(ov.kpi.totalIssues).toBe(6);
    expect(ov.kpi.uniqueFingerprints).toBe(5); // i1 and i4 share fpDup
    expect(ov.kpi.falsePositiveCount).toBe(1); // i1 (valid ignored)
    expect(ov.kpi.wontFixCount).toBe(1); // i2 (latest non-valid)
    expect(ov.kpi.fixedCount).toBe(1); // i3
    expect(ov.kpi.pendingCount).toBe(3); // i4, i5, i6
    expect(ov.kpi.criticalCount).toBe(1);
    expect(ov.kpi.highCount).toBe(2);
    expect(ov.kpi.mediumCount).toBe(1);
    expect(ov.kpi.lowCount).toBe(2);
    expect(ov.filterOptions.repos).toHaveLength(2);
    expect(ov.byAuthor[0]?.author).toBe('Zhang San'); // 2 pending
  });

  it('filters by effective commit_date across UTC, +08:00, and NULL fallback', () => {
    // t1 commit_date is 2026-12-01 (even though created_at is 2026-12-10!)
    const dec1to5 = service.listIssues({ from: '2026-12-01', to: '2026-12-05' });
    expect(dec1to5.total).toBe(2);
    expect(dec1to5.items.every((i) => i.node === '100')).toBe(true);

    // t4 has NULL commit_date, falls back to created_at 2026-12-20
    const dec19to21 = service.listIssues({ from: '2026-12-19', to: '2026-12-21' });
    expect(dec19to21.total).toBe(1);
    expect(dec19to21.items[0].node).toBe('ccc3333dddd4444');
  });

  it('supports SVN numeric revision ranges (including r-prefix, reversed, and single-sided)', () => {
    const both = service.listIssues({ repoIds: [svnRepoId], fromNode: 'r105', toNode: '100' });
    expect(both.total).toBe(3);
    expect(both.nodeFilterInfo?.mode).toBe('svn');

    const onlyFrom = service.listIssues({ repoIds: [svnRepoId], fromNode: 'r102' });
    expect(onlyFrom.total).toBe(1);
    expect(onlyFrom.items[0].node).toBe('r105');

    const onlyTo = service.listIssues({ repoIds: [svnRepoId], toNode: '100' });
    expect(onlyTo.total).toBe(2);
  });

  it('supports Git SHA prefix ranges, exact single SHA, and missing SHA warning', () => {
    const exact = service.listIssues({ repoIds: [gitRepoId], fromNode: 'aaa1111', toNode: 'aaa1111' });
    expect(exact.total).toBe(2);
    expect(exact.nodeFilterInfo?.mode).toBe('git');
    expect(exact.nodeFilterInfo?.resolved).toBe(true);

    const range = service.listIssues({ repoIds: [gitRepoId], fromNode: 'aaa1111', toNode: 'ccc3333' });
    expect(range.total).toBe(3);
    expect(range.nodeFilterInfo?.resolved).toBe(true);

    const missing = service.listIssues({ repoIds: [gitRepoId], fromNode: 'dead9999' });
    expect(missing.total).toBe(0);
    expect(missing.nodeFilterInfo?.resolved).toBe(false);
    expect(missing.nodeFilterInfo?.warning).toBeTruthy();
  });

  it('supports multi-select intersections, CRH ID search, fingerprint search, and mine matching', () => {
    const multi = service.listIssues({
      engines: ['pi-auto'],
      severities: ['critical', 'high'],
      verdicts: ['pending', 'fixed'],
    });
    expect(multi.total).toBe(2);

    const byId = service.listIssues({ q: `CRH-${issueIds[2]}` });
    expect(byId.total).toBe(1);
    expect(byId.items[0].defectId).toBe(`CRH-${issueIds[2]}`);

    const fp = issueFingerprint({
      file: 'src/order.ts',
      line: 12,
      category: 'bug',
      description: '【问题】空指针风险',
    })!;
    const byFp = service.listIssues({ q: fp });
    expect(byFp.total).toBe(2);

    const configuredMine = service.listIssues({
      mine: true,
      user: {
        id: 10,
        username: 'zs',
        displayName: '开发张三',
        email: 'zs@example.com',
        vcsAuthors: ['zhangsan', 'Zhang San'],
        roleId: 4,
        roleName: '开发人员',
        isSuperAdmin: false,
        permissions: ['feedback:write'],
        mustChangePassword: false,
        status: 'active',
      },
    });
    expect(configuredMine.myMatchInfo).toEqual({
      aliases: ['zhangsan', 'Zhang San'],
      configured: true,
    });
    expect(configuredMine.total).toBe(4);

    const fallbackMine = service.listIssues({
      mine: true,
      user: {
        id: 11,
        username: 'lisi',
        displayName: '李四',
        email: null,
        vcsAuthors: [],
        roleId: 4,
        roleName: '开发人员',
        isSuperAdmin: false,
        permissions: ['feedback:write'],
        mustChangePassword: false,
        status: 'active',
      },
    });
    expect(fallbackMine.myMatchInfo?.configured).toBe(false);
    expect(fallbackMine.total).toBe(1);
  });

  it('reports live status and exports safe UTF-8 BOM CSV with formula neutralization', () => {
    const live = service.getLiveStatus();
    expect(live.runningTasks).toBe(1);
    expect(live.runningItems[0].repoName).toBe('core-svn');
    expect(live.queuedTasks).toBe(1);
    expect(live.todayCompleted).toBe(4);
    expect(live.recentFailures24h).toBe(1);
    expect(live.activeRepos).toBe(2);
    expect(live.activeMonitors).toBe(1);

    const csv = service.exportIssuesCsv({});
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain('"缺陷ID","仓库"');
    expect(csv).toContain(`"CRH-${issueIds[2]}"`);
    // Formula starting with '=' must be prefixed with a single quote.
    expect(csv).toContain(`"'=SUM(A1:A2) SQL 注入风险"`);
  });

  it('lists reviewed nodes with repo and keyword filtering', () => {
    const all = service.listNodes();
    expect(all.items.length).toBe(4);
    expect(all.items[0].node).toBe('ccc3333dddd4444'); // newest effective commit_date

    const svnOnly = service.listNodes({ repoIds: [svnRepoId] });
    expect(svnOnly.items.length).toBe(2);
    expect(svnOnly.items.every((n) => n.repoType === 'svn')).toBe(true);

    const byMsg = service.listNodes({ q: 'refund' });
    expect(byMsg.items).toHaveLength(1);
    expect(byMsg.items[0].node).toBe('r105');

    const byAuthor = service.listNodes({ q: 'wangwu' });
    expect(byAuthor.items).toHaveLength(1);
    expect(byAuthor.items[0].node).toBe('ccc3333dddd4444');

    const byPrefix = service.listNodes({ q: 'aaa1111' });
    expect(byPrefix.items).toHaveLength(1);
    expect(byPrefix.items[0].issueCount).toBe(2);
  });
});

describe('Dashboard HTTP routes & RBAC', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = Fastify();
    const authRoutes = buildAuthRoutes(db, {
      loginRequired: true,
      dataDir: dir,
      initialAdminPassword: 'AdminPassword123',
    });
    authRoutes.register(app);
    buildDashboardRoutes(db).register(app);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('requires authentication on all dashboard endpoints', async () => {
    for (const url of [
      '/api/dashboard/live-status',
      '/api/dashboard/nodes',
      '/api/dashboard/overview',
      '/api/dashboard/issues',
      '/api/dashboard/export.csv',
    ]) {
      expect(requiredAccessFor('GET', url)).toBe('authenticated');
      expect((await app.inject({ method: 'GET', url })).statusCode).toBe(401);
    }

    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'admin', password: 'AdminPassword123' },
    });
    const { token } = loginRes.json() as { token: string };
    // Clear forced password change for test call.
    db.prepare('UPDATE user SET must_change_password = 0 WHERE username = ?').run('admin');

    const headers = { authorization: `Bearer ${token}` };
    const nodesRes = await app.inject({ method: 'GET', url: '/api/dashboard/nodes?repoIds=' + svnRepoId, headers });
    expect(nodesRes.statusCode).toBe(200);
    expect((nodesRes.json() as { items: unknown[] }).items).toHaveLength(2);

    const ovRes = await app.inject({ method: 'GET', url: '/api/dashboard/overview?repoIds=' + svnRepoId, headers });
    expect(ovRes.statusCode).toBe(200);
    expect((ovRes.json() as { kpi: { totalIssues: number } }).kpi.totalIssues).toBe(3);

    const csvRes = await app.inject({
      method: 'GET',
      url: `/api/dashboard/export.csv?repoIds=${svnRepoId}&severities=critical,high`,
      headers,
    });
    expect(csvRes.statusCode).toBe(200);
    expect(csvRes.headers['content-type']).toContain('text/csv');
    expect(csvRes.headers['content-disposition']).toContain('crh-defects-');
    expect(csvRes.body.startsWith('\uFEFF')).toBe(true);
  });
});

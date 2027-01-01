import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, listTables, SCHEMA_VERSION } from './database.js';
import { issueFingerprint } from '../memory/suppressFilter.js';
import type Database from 'better-sqlite3';

let dir: string;
let db: Database.Database;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'crp-db-'));
});

afterEach(() => {
  db?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('openDatabase', () => {
  it('creates all expected tables', () => {
    db = openDatabase({ dataDir: dir });
    const tables = listTables(db);
    for (const expected of [
      'repo',
      'credential',
      'provider',
      'monitor_rule',
      'monitor_state',
      'task',
      'report',
      'report_issue',
      'notification_channel',
      'notification_log',
      'setting',
      'schema_migrations',
    ]) {
      expect(tables).toContain(expected);
    }
  });

  it('is idempotent across restarts (same data preserved)', () => {
    db = openDatabase({ dataDir: dir });
    db.prepare(
      "INSERT INTO repo (type, name, url) VALUES ('svn', 'repo-a', 'http://svn.example/repo-a')"
    ).run();
    const id = (
      db.prepare('SELECT id FROM repo WHERE name = ?').get('repo-a') as { id: number }
    ).id;
    db.prepare(
      "INSERT INTO task (repo_id, node, trigger, status) VALUES (?, 'r1234', 'manual', 'queued')"
    ).run(id);
    db.close();

    // Simulate service restart: reopen the same file.
    db = openDatabase({ dataDir: dir });
    const repo = db.prepare('SELECT * FROM repo WHERE name = ?').get('repo-a') as {
      type: string;
    };
    expect(repo.type).toBe('svn');
    const task = db.prepare('SELECT * FROM task WHERE repo_id = ?').get(id) as {
      node: string;
      status: string;
    };
    expect(task.node).toBe('r1234');
    expect(task.status).toBe('queued');
  });

  it('runs each migration only once', () => {
    db = openDatabase({ dataDir: dir });
    const rows = db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get() as { n: number };
    expect(rows.n).toBe(SCHEMA_VERSION); // all migrations applied
    db.close();
    db = openDatabase({ dataDir: dir });
    const rows2 = db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get() as { n: number };
    expect(rows2.n).toBe(SCHEMA_VERSION); // not re-applied
  });

  it('enforces repo type check constraint', () => {
    db = openDatabase({ dataDir: dir });
    expect(() =>
      db.prepare("INSERT INTO repo (type, name, url) VALUES ('hg', 'x', 'u')").run()
    ).toThrow();
  });

  it('enforces task unique (repo, node, trigger)', () => {
    db = openDatabase({ dataDir: dir });
    const info = db
      .prepare("INSERT INTO repo (type, name, url) VALUES ('svn', 'r1', 'u')")
      .run();
    const repoId = Number(info.lastInsertRowid);
    db.prepare(
      "INSERT INTO task (repo_id, node, trigger) VALUES (?, 'r1', 'auto')"
    ).run(repoId);
    expect(() =>
      db.prepare("INSERT INTO task (repo_id, node, trigger) VALUES (?, 'r1', 'auto')").run(repoId)
    ).toThrow();
  });

  it('seeds notification trigger setting and records schema version', () => {
    db = openDatabase({ dataDir: dir });
    const setting = db
      .prepare("SELECT value FROM setting WHERE key = 'notification_trigger'")
      .get() as { value: string };
    expect(setting.value).toBe('all');
    const version = db.pragma('user_version', { simple: true });
    expect(version).toBe(SCHEMA_VERSION);
  });

  it('creates the db file in the data dir', () => {
    db = openDatabase({ dataDir: dir });
    expect(existsSync(join(dir, 'platform.db'))).toBe(true);
  });
});

describe('v21 engine migration', () => {
  it('keeps engine references, default and sequence on upgrade, then accepts pi', () => {
    db = openDatabase({ dataDir: dir });
    // Recreate the v20 engine table and fill every inbound reference.
    db.exec(`
      DELETE FROM schema_migrations WHERE version = 21;
      ALTER TABLE task DROP COLUMN pi_stats;
      DROP TABLE engine;
      CREATE TABLE engine (
        id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL CHECK (kind IN ('ocr','claude-code','codex','custom-http','custom-script')),
        config TEXT NOT NULL DEFAULT '{}', credential_id INTEGER REFERENCES credential(id),
        enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      INSERT INTO engine VALUES (5,'Legacy','ocr','{}',NULL,1,'created','updated');
      INSERT INTO engine VALUES (9,'Gone','ocr','{}',NULL,1,'created','updated');
      DELETE FROM engine WHERE id = 9;
      INSERT INTO setting (key, value) VALUES ('default_engine_id','5');
      INSERT INTO repo (id,type,name,url,engine_id) VALUES (1,'git','old','u',5);
      INSERT INTO monitor_rule (repo_id,interval_seconds,engine_id) VALUES (1,60,5);
      INSERT INTO task (repo_id,node,trigger,engine_id) VALUES (1,'abcd','manual',5);
      PRAGMA user_version = 20;
    `);
    db.close();
    db = openDatabase({ dataDir: dir });
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    for (const table of ['repo', 'task', 'monitor_rule']) {
      expect(db.prepare(`SELECT engine_id FROM ${table}`).pluck().get()).toBe(5);
    }
    expect(db.prepare("SELECT value FROM setting WHERE key='default_engine_id'").pluck().get()).toBe('5');
    expect(db.prepare('SELECT * FROM engine WHERE id=5').get()).toMatchObject({
      name: 'Legacy', kind: 'ocr', created_at: 'created', updated_at: 'updated',
    });
    expect(db.prepare("INSERT INTO engine(name,kind) VALUES ('Pi','pi')").run().lastInsertRowid).toBe(10);
    expect(() => db.prepare("DELETE FROM engine WHERE id=5").run()).toThrow();
  });
});

describe('v25 dashboard migration compatibility', () => {
  it('upgrades a populated v24 database cleanly, backfills fingerprints, preserves rows, and stays idempotent', () => {
    db = openDatabase({ dataDir: dir });
    // Roll back v25 and v26 to simulate an existing v24 production database.
    db.exec(`
      DELETE FROM schema_migrations WHERE version >= 25;
      DELETE FROM setting WHERE key = 'audit_retention_days';
      DROP INDEX IF EXISTS idx_audit_log_created_at;
      DROP INDEX IF EXISTS idx_audit_log_module_id;
      DROP INDEX IF EXISTS idx_audit_log_user_id;
      DROP INDEX IF EXISTS idx_audit_log_status_id;
      DROP INDEX IF EXISTS idx_audit_log_action_id;
      ALTER TABLE audit_log DROP COLUMN module;
      ALTER TABLE audit_log DROP COLUMN target_type;
      ALTER TABLE audit_log DROP COLUMN target_id;
      ALTER TABLE audit_log DROP COLUMN status;
      ALTER TABLE audit_log DROP COLUMN http_method;
      ALTER TABLE audit_log DROP COLUMN http_path;
      ALTER TABLE audit_log DROP COLUMN status_code;
      ALTER TABLE audit_log DROP COLUMN duration_ms;
      ALTER TABLE audit_log DROP COLUMN meta_json;
      ALTER TABLE audit_log DROP COLUMN user_agent;
      DROP INDEX IF EXISTS idx_issue_verify_status;
      ALTER TABLE report_issue DROP COLUMN verify_status;
      ALTER TABLE report_issue DROP COLUMN verify_reason;
      ALTER TABLE report_issue DROP COLUMN verify_confidence;
      ALTER TABLE report_issue DROP COLUMN original_severity;
      ALTER TABLE report DROP COLUMN verify_stats;
      ALTER TABLE repo DROP COLUMN verify_override;
      DROP INDEX IF EXISTS idx_issue_fingerprint;
      DROP INDEX IF EXISTS idx_task_author;
      DROP INDEX IF EXISTS idx_task_commit_date;
      DROP INDEX IF EXISTS idx_task_created_at;
      DROP INDEX IF EXISTS idx_feedback_issue_verdict;
      ALTER TABLE report_issue DROP COLUMN fingerprint;
      ALTER TABLE user DROP COLUMN vcs_authors;
      PRAGMA user_version = 24;
    `);

    const svnRepoId = Number(
      db.prepare("INSERT INTO repo (type, name, url) VALUES ('svn', 'legacy-svn', 'svn://host/svn')").run()
        .lastInsertRowid
    );
    const gitRepoId = Number(
      db.prepare("INSERT INTO repo (type, name, url, branch) VALUES ('git', 'legacy-git', 'https://host/git.git', 'main')").run()
        .lastInsertRowid
    );
    const devRoleId = (
      db.prepare("SELECT id FROM role WHERE name = '开发人员' LIMIT 1").get() as { id: number }
    ).id;
    const adminId = Number(
      db.prepare(
        `INSERT INTO user (username, display_name, password_hash, is_super_admin, status)
         VALUES ('admin', '超级管理员', 'scrypt$00$00', 1, 'active')`
      ).run().lastInsertRowid
    );
    const devId = Number(
      db.prepare(
        `INSERT INTO user (username, display_name, email, password_hash, role_id, is_super_admin, status)
         VALUES ('zhangsan', '张三', 'zhangsan@example.com', 'scrypt$00$00', ?, 0, 'active')`
      ).run(devRoleId).lastInsertRowid
    );

    const tSvn = Number(
      db.prepare(
        `INSERT INTO task (repo_id, node, trigger, status, author, commit_date)
         VALUES (?, '101', 'auto', 'succeeded', 'zhangsan', '2026-12-20T08:00:00.000Z')`
      ).run(svnRepoId).lastInsertRowid
    );
    const tGit = Number(
      db.prepare(
        `INSERT INTO task (repo_id, node, trigger, status, author, commit_date)
         VALUES (?, 'abc1234def5678', 'auto', 'succeeded', 'lisi', '2026-12-21T16:30:00+08:00')`
      ).run(gitRepoId).lastInsertRowid
    );
    const tNullDate = Number(
      db.prepare(
        `INSERT INTO task (repo_id, node, trigger, status, author, commit_date)
         VALUES (?, '102', 'manual', 'succeeded', 'zhangsan', NULL)`
      ).run(svnRepoId).lastInsertRowid
    );

    const rep1 = Number(
      db.prepare(
        `INSERT INTO report (task_id, summary, issue_count, raw_path, parsed_ok, engine)
         VALUES (?, '发现 2 个缺陷', 2, '/tmp/r1.json', 1, 'ocr')`
      ).run(tSvn).lastInsertRowid
    );
    const rep2 = Number(
      db.prepare(
        `INSERT INTO report (task_id, summary, issue_count, raw_path, parsed_ok, engine)
         VALUES (?, '发现 1 个缺陷', 1, '/tmp/r2.json', 1, 'pi')`
      ).run(tGit).lastInsertRowid
    );
    db.prepare(
      `INSERT INTO report (task_id, summary, issue_count, raw_path, parsed_ok, engine)
       VALUES (?, '未发现缺陷', 0, '/tmp/r3.json', 1, 'ocr')`
    ).run(tNullDate);

    const issueNormal = Number(
      db.prepare(
        `INSERT INTO report_issue (report_id, file, line, severity, category, description)
         VALUES (?, 'src/order.ts', 42, 'high', 'bug', '【问题】空指针解引用')`
      ).run(rep1).lastInsertRowid
    );
    const issueNoFile = Number(
      db.prepare(
        `INSERT INTO report_issue (report_id, file, line, severity, category, description)
         VALUES (?, NULL, NULL, 'low', NULL, '通用说明问题')`
      ).run(rep1).lastInsertRowid
    );
    const issueGit = Number(
      db.prepare(
        `INSERT INTO report_issue (report_id, file, line, severity, category, description)
         VALUES (?, 'src/auth.ts', 15, 'critical', 'security', '【问题】SQL 拼接注入')`
      ).run(rep2).lastInsertRowid
    );

    db.prepare(
      `INSERT INTO review_feedback (task_id, issue_id, verdict, note, user_id, operator_name)
       VALUES (?, ?, 'fixed', '已修复', ?, '张三 (zhangsan)')`
    ).run(tSvn, issueNormal, devId);
    db.close();

    // Reopen and run migrations through latest schema version.
    db = openDatabase({ dataDir: dir });
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(db.pragma('foreign_key_check')).toEqual([]);

    const expectedFp1 = issueFingerprint({
      file: 'src/order.ts',
      line: 42,
      category: 'bug',
      description: '【问题】空指针解引用',
    });
    const expectedFp2 = issueFingerprint({
      file: 'src/auth.ts',
      line: 15,
      category: 'security',
      description: '【问题】SQL 拼接注入',
    });

    expect(db.prepare('SELECT fingerprint FROM report_issue WHERE id = ?').pluck().get(issueNormal)).toBe(expectedFp1);
    expect(db.prepare('SELECT fingerprint FROM report_issue WHERE id = ?').pluck().get(issueNoFile)).toBeNull();
    expect(db.prepare('SELECT fingerprint FROM report_issue WHERE id = ?').pluck().get(issueGit)).toBe(expectedFp2);

    expect(db.prepare('SELECT vcs_authors FROM user WHERE id = ?').pluck().get(adminId)).toBe('[]');
    expect(db.prepare('SELECT vcs_authors FROM user WHERE id = ?').pluck().get(devId)).toBe('[]');
    expect(
      db.prepare('SELECT verdict, note FROM review_feedback WHERE issue_id = ?').get(issueNormal)
    ).toEqual({ verdict: 'fixed', note: '已修复' });

    const indexes = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as { name: string }[]
    ).map((r) => r.name);
    for (const idx of [
      'idx_issue_fingerprint',
      'idx_task_author',
      'idx_task_commit_date',
      'idx_task_created_at',
      'idx_feedback_issue_verdict',
    ]) {
      expect(indexes).toContain(idx);
    }

    // Reopen again to confirm idempotency.
    db.close();
    db = openDatabase({ dataDir: dir });
    expect(db.prepare('SELECT COUNT(*) FROM schema_migrations').pluck().get()).toBe(SCHEMA_VERSION);
    expect(db.prepare('SELECT COUNT(*) FROM report_issue').pluck().get()).toBe(3);
  });

  it('supports multi-version jump from v20 through v25 with foreign keys intact', () => {
    db = openDatabase({ dataDir: dir });
    db.exec(`
      DELETE FROM schema_migrations WHERE version >= 21;
      DELETE FROM setting WHERE key = 'audit_retention_days';
      DROP INDEX IF EXISTS idx_audit_log_created_at;
      DROP INDEX IF EXISTS idx_audit_log_module_id;
      DROP INDEX IF EXISTS idx_audit_log_user_id;
      DROP INDEX IF EXISTS idx_audit_log_status_id;
      DROP INDEX IF EXISTS idx_audit_log_action_id;
      ALTER TABLE audit_log DROP COLUMN module;
      ALTER TABLE audit_log DROP COLUMN target_type;
      ALTER TABLE audit_log DROP COLUMN target_id;
      ALTER TABLE audit_log DROP COLUMN status;
      ALTER TABLE audit_log DROP COLUMN http_method;
      ALTER TABLE audit_log DROP COLUMN http_path;
      ALTER TABLE audit_log DROP COLUMN status_code;
      ALTER TABLE audit_log DROP COLUMN duration_ms;
      ALTER TABLE audit_log DROP COLUMN meta_json;
      ALTER TABLE audit_log DROP COLUMN user_agent;
      DROP TABLE IF EXISTS memory_evolution_log;
      DROP TABLE IF EXISTS memory_wiki_fts;
      DROP TABLE IF EXISTS memory_wiki_page;
      DROP INDEX IF EXISTS idx_issue_verify_status;
      ALTER TABLE report_issue DROP COLUMN verify_status;
      ALTER TABLE report_issue DROP COLUMN verify_reason;
      ALTER TABLE report_issue DROP COLUMN verify_confidence;
      ALTER TABLE report_issue DROP COLUMN original_severity;
      ALTER TABLE report DROP COLUMN verify_stats;
      ALTER TABLE repo DROP COLUMN verify_override;
      DROP INDEX IF EXISTS idx_issue_fingerprint;
      DROP INDEX IF EXISTS idx_task_author;
      DROP INDEX IF EXISTS idx_task_commit_date;
      DROP INDEX IF EXISTS idx_task_created_at;
      DROP INDEX IF EXISTS idx_feedback_issue_verdict;
      ALTER TABLE report_issue DROP COLUMN fingerprint;
      ALTER TABLE user DROP COLUMN vcs_authors;
      ALTER TABLE task DROP COLUMN changed_files;
      ALTER TABLE task DROP COLUMN pi_stats;
      ALTER TABLE repo DROP COLUMN pre_review_command;
      ALTER TABLE repo DROP COLUMN post_review_command;
      ALTER TABLE provider DROP COLUMN context_window;
      ALTER TABLE provider DROP COLUMN max_output_tokens;
      ALTER TABLE provider DROP COLUMN reasoning;
      ALTER TABLE provider DROP COLUMN max_tokens_field;
      ALTER TABLE memory_entry DROP COLUMN superseded_by_wiki_id;
      ALTER TABLE memory_entry DROP COLUMN superseded_by_entry_id;
      ALTER TABLE memory_entry DROP COLUMN stale;
      ALTER TABLE memory_entry DROP COLUMN anchor_line;
      ALTER TABLE memory_entry DROP COLUMN keywords;
      ALTER TABLE memory_entry DROP COLUMN symbol;
      ALTER TABLE memory_entry DROP COLUMN exposures;
      ALTER TABLE memory_entry DROP COLUMN pinned;
      ALTER TABLE memory_entry DROP COLUMN tier;
      DROP TABLE engine;
      CREATE TABLE engine (
        id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL CHECK (kind IN ('ocr','claude-code','codex','custom-http','custom-script')),
        config TEXT NOT NULL DEFAULT '{}', credential_id INTEGER REFERENCES credential(id),
        enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      INSERT INTO engine VALUES (3,'OCR','ocr','{}',NULL,1,'c','u');
      INSERT INTO repo (id,type,name,url,engine_id) VALUES (1,'svn','jump-svn','svn://host/r',3);
      INSERT INTO task (repo_id,node,trigger,status,author,engine_id) VALUES (1,'10','auto','succeeded','alice',3);
      INSERT INTO report (task_id,summary,issue_count,raw_path,parsed_ok,engine) VALUES (1,'s',1,'/tmp/j.json',1,'OCR');
      INSERT INTO report_issue (report_id,file,line,severity,category,description) VALUES (1,'a.ts',1,'medium','bug','desc');
      PRAGMA user_version = 20;
    `);
    db.close();

    db = openDatabase({ dataDir: dir });
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect(db.prepare('SELECT fingerprint FROM report_issue WHERE id = 1').pluck().get()).toBe(
      issueFingerprint({ file: 'a.ts', line: 1, category: 'bug', description: 'desc' })
    );
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='memory_wiki_page'").pluck().get()).toBe(
      'memory_wiki_page'
    );
  });
});

describe('v26 post-review verifier migration compatibility', () => {
  it('upgrades a populated v25 database cleanly, preserves rows, enforces verify_override CHECK, and stays idempotent', () => {
    db = openDatabase({ dataDir: dir });
    db.exec(`
      DELETE FROM schema_migrations WHERE version = 26;
      DROP INDEX IF EXISTS idx_issue_verify_status;
      ALTER TABLE report_issue DROP COLUMN verify_status;
      ALTER TABLE report_issue DROP COLUMN verify_reason;
      ALTER TABLE report_issue DROP COLUMN verify_confidence;
      ALTER TABLE report_issue DROP COLUMN original_severity;
      ALTER TABLE report DROP COLUMN verify_stats;
      ALTER TABLE repo DROP COLUMN verify_override;
      PRAGMA user_version = 25;
    `);

    const repoId = Number(
      db.prepare("INSERT INTO repo (type, name, url) VALUES ('git', 'v25-repo', 'https://host/v25.git')").run()
        .lastInsertRowid
    );
    const taskId = Number(
      db.prepare("INSERT INTO task (repo_id, node, trigger, status, author) VALUES (?, 'abc1234', 'auto', 'succeeded', 'dev')").run(repoId)
        .lastInsertRowid
    );
    const reportId = Number(
      db.prepare("INSERT INTO report (task_id, summary, issue_count, raw_path, parsed_ok, engine) VALUES (?, 's', 1, '/tmp/v25.json', 1, 'ocr')").run(taskId)
        .lastInsertRowid
    );
    const issueId = Number(
      db.prepare(
        "INSERT INTO report_issue (report_id, file, line, severity, category, description, fingerprint) VALUES (?, 'a.ts', 10, 'high', 'bug', 'desc', '11223344')"
      ).run(reportId).lastInsertRowid
    );
    db.close();

    db = openDatabase({ dataDir: dir });
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(db.pragma('foreign_key_check')).toEqual([]);

    const issue = db.prepare(
      'SELECT fingerprint, verify_status, verify_reason, verify_confidence, original_severity FROM report_issue WHERE id = ?'
    ).get(issueId);
    expect(issue).toEqual({
      fingerprint: '11223344',
      verify_status: null,
      verify_reason: null,
      verify_confidence: null,
      original_severity: null,
    });
    expect(db.prepare('SELECT verify_stats FROM report WHERE id = ?').pluck().get(reportId)).toBeNull();
    expect(db.prepare('SELECT verify_override FROM repo WHERE id = ?').pluck().get(repoId)).toBeNull();

    for (const v of [null, 'off', 'auto', 'context', 'agent']) {
      db.prepare('UPDATE repo SET verify_override = ? WHERE id = ?').run(v, repoId);
    }
    expect(() => db.prepare("UPDATE repo SET verify_override = 'invalid' WHERE id = ?").run(repoId)).toThrow();

    const indexes = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as { name: string }[]
    ).map((r) => r.name);
    expect(indexes).toContain('idx_issue_verify_status');

    db.close();
    db = openDatabase({ dataDir: dir });
    expect(db.prepare('SELECT COUNT(*) FROM schema_migrations').pluck().get()).toBe(SCHEMA_VERSION);
    expect(db.prepare('SELECT COUNT(*) FROM report_issue').pluck().get()).toBe(1);
  });
});

describe('v27 audit_log v2 migration compatibility', () => {
  it('upgrades a populated v26 database, backfills historical modules, seeds 180-day retention, and stays idempotent', () => {
    db = openDatabase({ dataDir: dir });
    db.exec(`
      DELETE FROM schema_migrations WHERE version = 27;
      DELETE FROM setting WHERE key = 'audit_retention_days';
      DROP INDEX IF EXISTS idx_audit_log_created_at;
      DROP INDEX IF EXISTS idx_audit_log_module_id;
      DROP INDEX IF EXISTS idx_audit_log_user_id;
      DROP INDEX IF EXISTS idx_audit_log_status_id;
      DROP INDEX IF EXISTS idx_audit_log_action_id;
      ALTER TABLE audit_log DROP COLUMN module;
      ALTER TABLE audit_log DROP COLUMN target_type;
      ALTER TABLE audit_log DROP COLUMN target_id;
      ALTER TABLE audit_log DROP COLUMN status;
      ALTER TABLE audit_log DROP COLUMN http_method;
      ALTER TABLE audit_log DROP COLUMN http_path;
      ALTER TABLE audit_log DROP COLUMN status_code;
      ALTER TABLE audit_log DROP COLUMN duration_ms;
      ALTER TABLE audit_log DROP COLUMN meta_json;
      ALTER TABLE audit_log DROP COLUMN user_agent;
      PRAGMA user_version = 26;
    `);

    db.prepare("INSERT INTO audit_log (username, action, target, detail) VALUES ('alice', 'auth.login', 'alice', 'ok')").run();
    db.prepare("INSERT INTO audit_log (username, action, target, detail) VALUES ('admin', 'user.create', 'bob', 'ok')").run();
    db.prepare("INSERT INTO audit_log (username, action, target, detail) VALUES ('admin', 'role.update', 'dev', 'ok')").run();
    db.prepare("INSERT INTO audit_log (username, action, target, detail) VALUES ('admin', 'custom.op', 'x', 'ok')").run();
    db.close();

    db = openDatabase({ dataDir: dir });
    expect(db.pragma('user_version', { simple: true })).toBe(27);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(db.pragma('foreign_key_check')).toEqual([]);

    const rows = db.prepare('SELECT action, module, status FROM audit_log ORDER BY id ASC').all() as {
      action: string;
      module: string;
      status: string;
    }[];
    expect(rows).toEqual([
      { action: 'auth.login', module: 'auth', status: 'success' },
      { action: 'user.create', module: 'user', status: 'success' },
      { action: 'role.update', module: 'user', status: 'success' },
      { action: 'custom.op', module: 'system', status: 'success' },
    ]);

    expect(
      db.prepare("SELECT value FROM setting WHERE key = 'audit_retention_days'").pluck().get()
    ).toBe('180');

    const indexes = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as { name: string }[]
    ).map((r) => r.name);
    expect(indexes).toContain('idx_audit_log_created_at');
    expect(indexes).toContain('idx_audit_log_module_id');
    expect(indexes).toContain('idx_audit_log_user_id');
    expect(indexes).toContain('idx_audit_log_status_id');
    expect(indexes).toContain('idx_audit_log_action_id');

    db.close();
    db = openDatabase({ dataDir: dir });
    expect(db.prepare('SELECT COUNT(*) FROM schema_migrations').pluck().get()).toBe(SCHEMA_VERSION);
    expect(db.prepare('SELECT COUNT(*) FROM audit_log').pluck().get()).toBe(4);
  });
});

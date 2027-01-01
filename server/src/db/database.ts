import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { issueFingerprint } from '../memory/suppressFilter.js';

export type RepoType = 'svn' | 'git';

export const SCHEMA_VERSION = 27;

/**
 * Ordered, append-only list of migrations. Each entry runs once, tracked in
 * the `schema_migrations` table. Never edit an already-shipped migration.
 */
const MIGRATIONS: {
  version: number;
  name: string;
  rebuildReferencedTable?: boolean;
  up: (db: Database.Database) => void;
}[] = [
  {
    version: 1,
    name: 'initial-schema',
    up: (db) => {
      // Repos: SVN or Git remotes known to the platform.
      db.exec(`
        CREATE TABLE repo (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          type TEXT NOT NULL CHECK (type IN ('svn','git')),
          name TEXT NOT NULL UNIQUE,
          url TEXT NOT NULL,
          username TEXT,
          credential_id INTEGER REFERENCES credential(id),
          branch TEXT,               -- git only: monitored branch, e.g. main
          enabled INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
      `);

      // Encrypted credentials (blob = AES-256-GCM payload, see crypto/secrets).
      db.exec(`
        CREATE TABLE credential (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          label TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('svn','git','llm','smtp','chat','admin')),
          ciphertext BLOB NOT NULL,
          iv BLOB NOT NULL,
          auth_tag BLOB NOT NULL,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
      `);

      // LLM provider config forwarded to the ocr CLI.
      db.exec(`
        CREATE TABLE provider (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL UNIQUE,
          api_base TEXT NOT NULL,
          model TEXT NOT NULL,
          credential_id INTEGER REFERENCES credential(id),
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
      `);

      // Monitoring rules: one per repo (poll interval, author/path filters).
      db.exec(`
        CREATE TABLE monitor_rule (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          repo_id INTEGER NOT NULL UNIQUE REFERENCES repo(id) ON DELETE CASCADE,
          interval_seconds INTEGER NOT NULL CHECK (interval_seconds >= 30),
          author_whitelist TEXT NOT NULL DEFAULT '[]',  -- JSON array of names; empty = all
          path_prefixes TEXT NOT NULL DEFAULT '[]',     -- JSON array of path prefixes; empty = all
          backtrack_nodes INTEGER NOT NULL DEFAULT 0,   -- on first enable, review last N nodes
          enabled INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
      `);

      // Per-rule polling state: last processed node (SVN revision number or
      // git commit sha) plus bookkeeping. Survives restarts.
      db.exec(`
        CREATE TABLE monitor_state (
          rule_id INTEGER PRIMARY KEY REFERENCES monitor_rule(id) ON DELETE CASCADE,
          last_node TEXT,             -- last processed revision/sha; NULL = not started
          last_poll_at TEXT,
          last_poll_error TEXT,
          init_status TEXT NOT NULL DEFAULT 'ready'
            CHECK (init_status IN ('ready','cloning','failed')),
          updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
      `);

      // Review tasks. node = svn revision number or git commit sha.
      // repo_id is a soft reference: repos can be deleted while task
      // history is preserved (spec: deleting a repo keeps its reports).
      db.exec(`
        CREATE TABLE task (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          repo_id INTEGER NOT NULL,
          node TEXT NOT NULL,
          trigger TEXT NOT NULL CHECK (trigger IN ('manual','auto')),
          status TEXT NOT NULL DEFAULT 'queued'
            CHECK (status IN ('queued','running','succeeded','failed','cancelled')),
          author TEXT,
          error TEXT,
          ocr_exit_code INTEGER,
          started_at TEXT,
          finished_at TEXT,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          UNIQUE (repo_id, node, trigger)
        );
        CREATE INDEX idx_task_status ON task(status);
        CREATE INDEX idx_task_repo_node ON task(repo_id, node);
      `);

      // Parsed report index; raw ocr JSON lives in data/reports/<task-id>.json.
      db.exec(`
        CREATE TABLE report (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          task_id INTEGER NOT NULL UNIQUE REFERENCES task(id),
          summary TEXT,
          issue_count INTEGER NOT NULL DEFAULT 0,
          raw_path TEXT NOT NULL,           -- path to the raw ocr JSON file
          parsed_ok INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
      `);

      // Per-issue index extracted from reports for filtering/display.
      db.exec(`
        CREATE TABLE report_issue (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          report_id INTEGER NOT NULL REFERENCES report(id) ON DELETE CASCADE,
          file TEXT,
          line INTEGER,
          severity TEXT,
          description TEXT NOT NULL
        );
        CREATE INDEX idx_issue_report ON report_issue(report_id);
      `);

      // Notification channels: email (SMTP) or chat webhook.
      db.exec(`
        CREATE TABLE notification_channel (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          type TEXT NOT NULL CHECK (type IN ('email','chat','gateway')),
          name TEXT NOT NULL UNIQUE,
          enabled INTEGER NOT NULL DEFAULT 0,
          config TEXT NOT NULL DEFAULT '{}',  -- JSON, non-secret parts
          credential_id INTEGER REFERENCES credential(id),
          template TEXT,                      -- chat: message template
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
      `);

      // Notification send log: success or final-failure per (task, channel).
      db.exec(`
        CREATE TABLE notification_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          task_id INTEGER NOT NULL REFERENCES task(id),
          channel_id INTEGER NOT NULL REFERENCES notification_channel(id),
          status TEXT NOT NULL CHECK (status IN ('sent','failed')),
          detail TEXT,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
        CREATE INDEX idx_notif_log_task ON notification_log(task_id);
      `);

      // Global notification trigger rule: all | failed_only | success_only.
      db.exec(`
        CREATE TABLE setting (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        INSERT INTO setting (key, value) VALUES ('notification_trigger', 'all');
      `);

      // Admin password (bcrypt hash).
      db.exec(`
        INSERT INTO setting (key, value) VALUES ('admin_password', '');
      `);
    },
  },
  {
    version: 2,
    name: 'monitor-log',
    up: (db) => {
      // Per-node monitoring decisions: triggered or skipped (with reason).
      // Powers the monitor status panel ("最近触发/跳过记录").
      db.exec(`
        CREATE TABLE monitor_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          rule_id INTEGER NOT NULL REFERENCES monitor_rule(id) ON DELETE CASCADE,
          node TEXT NOT NULL,
          action TEXT NOT NULL CHECK (action IN ('triggered','skipped')),
          reason TEXT,
          author TEXT,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
        CREATE INDEX idx_monitor_log_rule ON monitor_log(rule_id, id DESC);
      `);
    },
  },
  {
    version: 3,
    name: 'provider-protocol',
    up: (db) => {
      // LLM wire protocol used when forwarding this provider to ocr
      // (anthropic | anthropic-bedrock | openai | openai-responses).
      db.exec(`
        ALTER TABLE provider ADD COLUMN protocol TEXT NOT NULL DEFAULT 'anthropic';
      `);
    },
  },
  {
    version: 4,
    name: 'report-issue-suggestion',
    up: (db) => {
      // ocr comments carry an optional `suggestion_code`; the console's report
      // detail shows it next to the problem description.
      db.exec(`
        ALTER TABLE report_issue ADD COLUMN suggestion TEXT;
      `);
    },
  },
  {
    version: 5,
    name: 'monitor-head-node',
    up: (db) => {
      // Latest node seen on the remote at the last poll (SVN HEAD revision or
      // git branch head sha). The console's monitor panel shows it as
      // "最新节点" next to the processed position.
      db.exec(`
        ALTER TABLE monitor_state ADD COLUMN head_node TEXT;
      `);
    },
  },
  {
    version: 6,
    name: 'task-retrigger-after-cancel',
    up: (db) => {
      // The old UNIQUE (repo_id, node, trigger) made a cancelled task
      // permanently block re-triggering the same node: the INSERT hit the
      // constraint and the queue returned the stale cancelled row instead.
      // Terminal states (succeeded/failed/cancelled) must be history, not
      // locks. Rebuild the table without the hard UNIQUE and enforce "at most
      // one active task per (repo,node,trigger)" with a partial unique index
      // over queued/running rows only. SQLite cannot drop a table constraint,
      // so this is the canonical create-copy-drop-rename rebuild.
      db.exec(`
        CREATE TABLE task_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          repo_id INTEGER NOT NULL,
          node TEXT NOT NULL,
          trigger TEXT NOT NULL CHECK (trigger IN ('manual','auto')),
          status TEXT NOT NULL DEFAULT 'queued'
            CHECK (status IN ('queued','running','succeeded','failed','cancelled')),
          author TEXT,
          error TEXT,
          ocr_exit_code INTEGER,
          started_at TEXT,
          finished_at TEXT,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
        INSERT INTO task_new (id, repo_id, node, trigger, status, author, error,
                              ocr_exit_code, started_at, finished_at, created_at)
          SELECT id, repo_id, node, trigger, status, author, error,
                 ocr_exit_code, started_at, finished_at, created_at FROM task;
        DROP TABLE task;
        ALTER TABLE task_new RENAME TO task;
        CREATE INDEX idx_task_status ON task(status);
        CREATE INDEX idx_task_repo_node ON task(repo_id, node);
        CREATE UNIQUE INDEX idx_task_active ON task(repo_id, node, trigger)
          WHERE status IN ('queued','running');
      `);
    },
  },
  {
    version: 7,
    name: 'repo-init-status',
    up: (db) => {
      // Workspace prewarm bookkeeping: the platform downloads the repo (SVN
      // checkout / git clone) right after the repo is saved instead of
      // lazily on the first review, so the console can show an
      // "initializing" state and the first review does not absorb the whole
      // download. Existing repos default to 'ready' (they may already have
      // a workspace; the prewarm pass treats 'ready' with no workspace as
      // needing init anyway).
      db.exec(`
        ALTER TABLE repo ADD COLUMN init_status TEXT NOT NULL DEFAULT 'ready'
          CHECK (init_status IN ('pending','preparing','ready','failed'));
        ALTER TABLE repo ADD COLUMN init_error TEXT;
        ALTER TABLE repo ADD COLUMN init_updated_at TEXT;
      `);
    },
  },
  {
    version: 8,
    name: 'report-issue-category',
    up: (db) => {
      db.exec(`
        ALTER TABLE report_issue ADD COLUMN category TEXT;
      `);
    },
  },
  {
    version: 9,
    name: 'engines-mcp-memory',
    up: (db) => {
      addEngineTables(db);
      addMcpTables(db);
      addMemoryTables(db);
      addIssueColumns(db);
    },
  },
  {
    version: 10,
    name: 'review-task-provenance',
    up: (db) => {
      db.exec(`
        ALTER TABLE repo ADD COLUMN source_version INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE task ADD COLUMN source_version INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE task ADD COLUMN monitor_rule_id INTEGER;
        ALTER TABLE task ADD COLUMN engine_selection_error TEXT;
        ALTER TABLE task ADD COLUMN pending_report TEXT;
        DROP INDEX idx_task_active;
        DROP INDEX idx_task_repo_node;
        CREATE INDEX idx_task_repo_node ON task(repo_id, source_version, node);
        CREATE UNIQUE INDEX idx_task_active ON task(repo_id, source_version, node, trigger)
          WHERE status IN ('queued','running');
      `);
    },
  },
  {
    version: 11,
    name: 'repository-review-settings',
    up: (db) => {
      db.exec(`
        ALTER TABLE repo ADD COLUMN review_concurrency INTEGER NOT NULL DEFAULT 2
          CHECK (review_concurrency >= 1 AND typeof(review_concurrency) = 'integer');
      `);
    },
  },
  {
    version: 12,
    name: 'repo-provider-pool',
    up: (db) => {
      // A repo binds a POOL of LLM providers (concurrent reviews spread
      // across models). Position preserves the operator's ordering; the first
      // member is the primary/preferred model.
      db.exec(`
        CREATE TABLE repo_provider (
          repo_id INTEGER NOT NULL REFERENCES repo(id) ON DELETE CASCADE,
          provider_id INTEGER NOT NULL REFERENCES provider(id) ON DELETE CASCADE,
          position INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (repo_id, provider_id)
        );
        CREATE INDEX idx_repo_provider_repo ON repo_provider(repo_id, position);
      `);
      // (No legacy single-provider column exists: pre-release, the pool in
      // repo_provider is the only repo-level model binding.)
      // Each task records the model it actually ran with, so the assignment
      // survives restarts/retries and reports show which model produced them.
      // provider_label snapshots "name · model" at enqueue time: providers can
      // be renamed or deleted afterwards, and history must stay readable.
      db.exec(`
        ALTER TABLE task ADD COLUMN provider_id INTEGER REFERENCES provider(id) ON DELETE SET NULL;
        ALTER TABLE task ADD COLUMN provider_label TEXT;
      `);
    },
  },
  {
    version: 13,
    name: 'review-feedback-wont-fix',
    up: (db) => {
      db.exec(`
        ALTER TABLE review_feedback RENAME TO review_feedback_old;
        CREATE TABLE review_feedback (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          task_id INTEGER NOT NULL REFERENCES task(id) ON DELETE CASCADE,
          issue_id INTEGER NOT NULL REFERENCES report_issue(id) ON DELETE CASCADE,
          verdict TEXT NOT NULL CHECK (verdict IN ('false_positive','fixed','valid','wont_fix')),
          memory_id INTEGER REFERENCES memory_entry(id) ON DELETE SET NULL,
          note TEXT,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          UNIQUE (issue_id, verdict)
        );
        INSERT INTO review_feedback (id, task_id, issue_id, verdict, memory_id, note, created_at)
          SELECT id, task_id, issue_id, verdict, memory_id, note, created_at FROM review_feedback_old;
        DROP TABLE review_feedback_old;
        CREATE INDEX idx_review_feedback_task ON review_feedback(task_id);
      `);
    },
  },
  {
    version: 14,
    name: 'task-commit-metadata',
    up: (db) => {
      // Snapshot of the reviewed commit's log message and date, taken at
      // enqueue time (same pattern as author). Powers notification
      // placeholders {{commit_message}} / {{commit_date}} and richer history.
      db.exec(`
        ALTER TABLE task ADD COLUMN commit_message TEXT;
        ALTER TABLE task ADD COLUMN commit_date TEXT;
      `);
    },
  },
  {
    version: 15,
    name: 'report-share-tokens',
    up: (db) => {
      // Per-task share tokens: a token in a pushed report link grants
      // read-only access to that one report, nothing else. No expiry by
      // design — pushed messages are archival; leaks are handled by
      // rotating (regenerating) the token.
      db.exec(`
        CREATE TABLE report_share (
          task_id INTEGER PRIMARY KEY REFERENCES task(id) ON DELETE CASCADE,
          token TEXT NOT NULL UNIQUE,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          rotated_at TEXT
        );
      `);
    },
  },
  {
    version: 16,
    name: 'rbac-users-and-feedback-audit',
    up: (db) => {
      db.exec(`
        CREATE TABLE role (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL UNIQUE,
          description TEXT NOT NULL DEFAULT '',
          permissions TEXT NOT NULL DEFAULT '[]',
          builtin INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );

        CREATE TABLE user (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          username TEXT NOT NULL UNIQUE COLLATE NOCASE,
          display_name TEXT NOT NULL,
          email TEXT,
          password_hash TEXT NOT NULL,
          role_id INTEGER REFERENCES role(id) ON DELETE RESTRICT,
          is_super_admin INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
          must_change_password INTEGER NOT NULL DEFAULT 0,
          failed_logins INTEGER NOT NULL DEFAULT 0,
          locked_until TEXT,
          last_login_at TEXT,
          created_by INTEGER REFERENCES user(id) ON DELETE SET NULL,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );

        CREATE TABLE auth_session (
          token_hash TEXT PRIMARY KEY,
          user_id INTEGER NOT NULL REFERENCES user(id) ON DELETE CASCADE,
          expires_at TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          last_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          ip TEXT,
          user_agent TEXT
        );
        CREATE INDEX idx_auth_session_user ON auth_session(user_id);

        CREATE TABLE registration_request (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          username TEXT NOT NULL COLLATE NOCASE,
          display_name TEXT NOT NULL,
          email TEXT,
          reason TEXT NOT NULL DEFAULT '',
          password_hash TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
          role_id INTEGER REFERENCES role(id) ON DELETE SET NULL,
          reviewed_by INTEGER REFERENCES user(id) ON DELETE SET NULL,
          reviewed_at TEXT,
          reject_reason TEXT,
          ip TEXT,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
        CREATE INDEX idx_reg_req_status ON registration_request(status, id DESC);
        CREATE INDEX idx_reg_req_username ON registration_request(username);

        CREATE TABLE audit_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER REFERENCES user(id) ON DELETE SET NULL,
          username TEXT NOT NULL,
          action TEXT NOT NULL,
          target TEXT,
          detail TEXT,
          ip TEXT,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
        CREATE INDEX idx_audit_log_created ON audit_log(id DESC);

        INSERT OR IGNORE INTO setting (key, value) VALUES ('registration_enabled', '1');

        ALTER TABLE review_feedback ADD COLUMN user_id INTEGER REFERENCES user(id) ON DELETE SET NULL;
        ALTER TABLE review_feedback ADD COLUMN operator_name TEXT;
        ALTER TABLE review_feedback ADD COLUMN client_ip TEXT;
        ALTER TABLE review_feedback ADD COLUMN client_info TEXT;
      `);

      const allPerms = [
        'repo:edit',
        'monitor:edit',
        'review:trigger',
        'feedback:write',
        'memory:edit',
        'provider:edit',
        'engine:edit',
        'mcp:edit',
        'notification:edit',
        'log:manage',
        'user:manage',
      ];
      const insertRole = db.prepare(
        `INSERT INTO role (name, description, permissions, builtin) VALUES (?, ?, ?, 1)`
      );
      insertRole.run(
        '超级管理员',
        '拥有系统全部权限，可管理账号、角色与系统配置',
        JSON.stringify(allPerms)
      );
      insertRole.run(
        '服务管理员',
        '负责 AI 模型、评审引擎、MCP 服务、通知渠道与运行日志管理',
        JSON.stringify(['provider:edit', 'engine:edit', 'mcp:edit', 'notification:edit', 'log:manage'])
      );
      insertRole.run(
        '软件项目负责人',
        '负责代码库配置、监控规则、手动触发评审、项目记忆与缺陷反馈管理',
        JSON.stringify(['repo:edit', 'monitor:edit', 'review:trigger', 'feedback:write', 'memory:edit'])
      );
      insertRole.run(
        '开发人员',
        '查看代码库与评审报告，支持手动触发评审与提交缺陷反馈',
        JSON.stringify(['review:trigger', 'feedback:write'])
      );
    },
  },
  {
    version: 17,
    name: 'nullable-notification-log-task',
    up: (db) => {
      // Allow test-send records (task_id IS NULL) in notification_log so admins
      // can inspect test delivery history alongside task notifications.
      db.exec(`
        CREATE TABLE notification_log_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          task_id INTEGER REFERENCES task(id),
          channel_id INTEGER NOT NULL REFERENCES notification_channel(id),
          status TEXT NOT NULL CHECK (status IN ('sent','failed')),
          detail TEXT,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
        INSERT INTO notification_log_new (id, task_id, channel_id, status, detail, created_at)
        SELECT id, task_id, channel_id, status, detail, created_at FROM notification_log;
        DROP TABLE notification_log;
        ALTER TABLE notification_log_new RENAME TO notification_log;
        CREATE INDEX idx_notif_log_task ON notification_log(task_id);
      `);
    },
  },
  {
    version: 18,
    name: 'hiklink-channel-type',
    up: (db) => {
      // Allow the 'hiklink' channel type (HikLink 服务号推送网关). SQLite can
      // only change a CHECK constraint by rebuilding the table.
      //
      // foreign_keys is ON (and cannot be toggled inside this transaction),
      // so the rebuild must not drop a parent table while child rows still
      // reference it: notification_log is parked WITHOUT its channel FK
      // first, then restored pointing at the rebuilt table.
      db.exec(`
        CREATE TABLE notification_log_park (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          task_id INTEGER REFERENCES task(id),
          channel_id INTEGER NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('sent','failed')),
          detail TEXT,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
        INSERT INTO notification_log_park (id, task_id, channel_id, status, detail, created_at)
          SELECT id, task_id, channel_id, status, detail, created_at FROM notification_log;
        DROP TABLE notification_log;

        CREATE TABLE notification_channel_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          type TEXT NOT NULL CHECK (type IN ('email','chat','hiklink')),
          name TEXT NOT NULL UNIQUE,
          enabled INTEGER NOT NULL DEFAULT 0,
          config TEXT NOT NULL DEFAULT '{}',
          credential_id INTEGER REFERENCES credential(id),
          template TEXT,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
        INSERT INTO notification_channel_new
          (id, type, name, enabled, config, credential_id, template, created_at, updated_at)
          SELECT id, type, name, enabled, config, credential_id, template, created_at, updated_at
          FROM notification_channel;
        DROP TABLE notification_channel;
        ALTER TABLE notification_channel_new RENAME TO notification_channel;

        CREATE TABLE notification_log_restored (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          task_id INTEGER REFERENCES task(id),
          channel_id INTEGER NOT NULL REFERENCES notification_channel(id),
          status TEXT NOT NULL CHECK (status IN ('sent','failed')),
          detail TEXT,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
        INSERT INTO notification_log_restored (id, task_id, channel_id, status, detail, created_at)
          SELECT id, task_id, channel_id, status, detail, created_at FROM notification_log_park;
        DROP TABLE notification_log_park;
        ALTER TABLE notification_log_restored RENAME TO notification_log;
        CREATE INDEX idx_notif_log_task ON notification_log(task_id);
      `);
    },
  },
  {
    version: 19,
    name: 'push-channel-type',
    up: (db) => {
      // Generic per-recipient push channel ('push'). Replaces the never
      // shipped 'hiklink' type — rows created while it existed are renamed
      // in the copy. Same FK-safe rebuild as v18 (park the log table first:
      // foreign_keys is ON and cannot be toggled inside this transaction).
      db.exec(`
        CREATE TABLE notification_log_park (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          task_id INTEGER REFERENCES task(id),
          channel_id INTEGER NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('sent','failed')),
          detail TEXT,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
        INSERT INTO notification_log_park (id, task_id, channel_id, status, detail, created_at)
          SELECT id, task_id, channel_id, status, detail, created_at FROM notification_log;
        DROP TABLE notification_log;

        CREATE TABLE notification_channel_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          type TEXT NOT NULL CHECK (type IN ('email','chat','gateway')),
          name TEXT NOT NULL UNIQUE,
          enabled INTEGER NOT NULL DEFAULT 0,
          config TEXT NOT NULL DEFAULT '{}',
          credential_id INTEGER REFERENCES credential(id),
          template TEXT,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
        INSERT INTO notification_channel_new
          (id, type, name, enabled, config, credential_id, template, created_at, updated_at)
          SELECT id,
            CASE
              WHEN type = 'hiklink' OR type = 'push' THEN 'gateway'
              ELSE type
            END,
            name, enabled, config, credential_id, template, created_at, updated_at
          FROM notification_channel;
        DROP TABLE notification_channel;
        ALTER TABLE notification_channel_new RENAME TO notification_channel;

        CREATE TABLE notification_log_restored (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          task_id INTEGER REFERENCES task(id),
          channel_id INTEGER NOT NULL REFERENCES notification_channel(id),
          status TEXT NOT NULL CHECK (status IN ('sent','failed')),
          detail TEXT,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
        INSERT INTO notification_log_restored (id, task_id, channel_id, status, detail, created_at)
          SELECT id, task_id, channel_id, status, detail, created_at FROM notification_log_park;
        DROP TABLE notification_log_park;
        ALTER TABLE notification_log_restored RENAME TO notification_log;
        CREATE INDEX idx_notif_log_task ON notification_log(task_id);
      `);
    },
  },
  {
    version: 20,
    name: 'gateway-channel-type',
    up: (db) => {
      // Rename the 'push' channel type to 'gateway' (the channel adapts to
      // arbitrary push gateway services, so the type is named after the
      // integration style, not the delivery action). Same FK-safe rebuild
      // as v18/v19: park the log table first (foreign_keys is ON and
      // cannot be toggled inside this transaction).
      db.exec(`
        CREATE TABLE notification_log_park (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          task_id INTEGER REFERENCES task(id),
          channel_id INTEGER NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('sent','failed')),
          detail TEXT,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
        INSERT INTO notification_log_park (id, task_id, channel_id, status, detail, created_at)
          SELECT id, task_id, channel_id, status, detail, created_at FROM notification_log;
        DROP TABLE notification_log;

        CREATE TABLE notification_channel_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          type TEXT NOT NULL CHECK (type IN ('email','chat','gateway')),
          name TEXT NOT NULL UNIQUE,
          enabled INTEGER NOT NULL DEFAULT 0,
          config TEXT NOT NULL DEFAULT '{}',
          credential_id INTEGER REFERENCES credential(id),
          template TEXT,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
        INSERT INTO notification_channel_new
          (id, type, name, enabled, config, credential_id, template, created_at, updated_at)
          SELECT id,
            CASE WHEN type = 'push' THEN 'gateway' ELSE type END,
            name, enabled, config, credential_id, template, created_at, updated_at
          FROM notification_channel;
        DROP TABLE notification_channel;
        ALTER TABLE notification_channel_new RENAME TO notification_channel;

        CREATE TABLE notification_log_restored (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          task_id INTEGER REFERENCES task(id),
          channel_id INTEGER NOT NULL REFERENCES notification_channel(id),
          status TEXT NOT NULL CHECK (status IN ('sent','failed')),
          detail TEXT,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
        INSERT INTO notification_log_restored (id, task_id, channel_id, status, detail, created_at)
          SELECT id, task_id, channel_id, status, detail, created_at FROM notification_log_park;
        DROP TABLE notification_log_park;
        ALTER TABLE notification_log_restored RENAME TO notification_log;
        CREATE INDEX idx_notif_log_task ON notification_log(task_id);
      `);
    },
  },
  {
    version: 21,
    name: 'pi-review-engine',
    rebuildReferencedTable: true,
    up: (db) => {
      // SQLite cannot extend the kind CHECK in place. Keep ids and the
      // AUTOINCREMENT high-water mark, including previously deleted engines.
      db.exec(`
        CREATE TABLE engine_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL UNIQUE,
          kind TEXT NOT NULL CHECK (kind IN ('ocr','pi','claude-code','codex','custom-http','custom-script')),
          config TEXT NOT NULL DEFAULT '{}',
          credential_id INTEGER REFERENCES credential(id),
          enabled INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
        INSERT INTO engine_new SELECT * FROM engine;
        UPDATE sqlite_sequence SET seq = MAX(seq, COALESCE(
          (SELECT seq FROM sqlite_sequence WHERE name = 'engine'), 0))
          WHERE name = 'engine_new';
        DROP TABLE engine;
        ALTER TABLE engine_new RENAME TO engine;
        ALTER TABLE task ADD COLUMN pi_stats TEXT;
      `);
    },
  },
  {
    version: 22,
    name: 'repo-review-hook-commands',
    up: (db) => {
      db.exec(`
        ALTER TABLE repo ADD COLUMN pre_review_command TEXT;
        ALTER TABLE repo ADD COLUMN post_review_command TEXT;
      `);
    },
  },
  {
    version: 23,
    name: 'pi-dual-track-and-provider-caps',
    rebuildReferencedTable: true,
    up: (db) => {
      db.exec(`
        CREATE TABLE engine_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL UNIQUE,
          kind TEXT NOT NULL CHECK (kind IN ('ocr','pi','pi-cli','claude-code','codex','custom-http','custom-script')),
          config TEXT NOT NULL DEFAULT '{}',
          credential_id INTEGER REFERENCES credential(id),
          enabled INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
        INSERT INTO engine_new SELECT * FROM engine;
        UPDATE sqlite_sequence SET seq = MAX(seq, COALESCE(
          (SELECT seq FROM sqlite_sequence WHERE name = 'engine'), 0))
          WHERE name = 'engine_new';
        DROP TABLE engine;
        ALTER TABLE engine_new RENAME TO engine;
        ALTER TABLE provider ADD COLUMN context_window INTEGER;
        ALTER TABLE provider ADD COLUMN max_output_tokens INTEGER;
        ALTER TABLE provider ADD COLUMN reasoning TEXT;
        ALTER TABLE provider ADD COLUMN max_tokens_field TEXT;
      `);
    },
  },
  {
    version: 24,
    name: 'project-memory-v2-wiki-and-lifecycle',
    up: (db) => {
      addMemoryV2Tables(db);
    },
  },
  {
    version: 25,
    name: 'dashboard-defect-fingerprint-and-vcs-authors',
    up: (db) => {
      db.exec(`
        ALTER TABLE report_issue ADD COLUMN fingerprint TEXT;
        ALTER TABLE user ADD COLUMN vcs_authors TEXT NOT NULL DEFAULT '[]';
        CREATE INDEX IF NOT EXISTS idx_issue_fingerprint ON report_issue(fingerprint);
        CREATE INDEX IF NOT EXISTS idx_task_author ON task(author);
        CREATE INDEX IF NOT EXISTS idx_task_commit_date ON task(commit_date);
        CREATE INDEX IF NOT EXISTS idx_task_created_at ON task(created_at);
        CREATE INDEX IF NOT EXISTS idx_feedback_issue_verdict ON review_feedback(issue_id, verdict);
      `);

      const rows = db
        .prepare(
          `SELECT id, file, line, category, description
           FROM report_issue
           WHERE fingerprint IS NULL`
        )
        .all() as {
        id: number;
        file: string | null;
        line: number | null;
        category: string | null;
        description: string;
      }[];
      const updateFp = db.prepare('UPDATE report_issue SET fingerprint = ? WHERE id = ?');
      for (const row of rows) {
        const fp = issueFingerprint({
          file: row.file,
          line: row.line,
          category: row.category,
          description: row.description,
        });
        if (fp) updateFp.run(fp, row.id);
      }
    },
  },
  {
    version: 26,
    name: 'post-review-llm-verifier',
    up: (db) => {
      db.exec(`
        ALTER TABLE report_issue ADD COLUMN verify_status TEXT;
        ALTER TABLE report_issue ADD COLUMN verify_reason TEXT;
        ALTER TABLE report_issue ADD COLUMN verify_confidence REAL;
        ALTER TABLE report_issue ADD COLUMN original_severity TEXT;
        ALTER TABLE report ADD COLUMN verify_stats TEXT;
        ALTER TABLE repo ADD COLUMN verify_override TEXT
          CHECK (verify_override IS NULL OR verify_override IN ('off','auto','context','agent'));
        CREATE INDEX IF NOT EXISTS idx_issue_verify_status ON report_issue(verify_status);
      `);
    },
  },
  {
    version: 27,
    name: 'audit-log-v2-structured-and-retention',
    up: (db) => {
      db.exec(`
        ALTER TABLE audit_log ADD COLUMN module TEXT NOT NULL DEFAULT 'auth';
        ALTER TABLE audit_log ADD COLUMN target_type TEXT;
        ALTER TABLE audit_log ADD COLUMN target_id TEXT;
        ALTER TABLE audit_log ADD COLUMN status TEXT NOT NULL DEFAULT 'success'
          CHECK (status IN ('success','failure','denied'));
        ALTER TABLE audit_log ADD COLUMN http_method TEXT;
        ALTER TABLE audit_log ADD COLUMN http_path TEXT;
        ALTER TABLE audit_log ADD COLUMN status_code INTEGER;
        ALTER TABLE audit_log ADD COLUMN duration_ms INTEGER;
        ALTER TABLE audit_log ADD COLUMN meta_json TEXT;
        ALTER TABLE audit_log ADD COLUMN user_agent TEXT;

        UPDATE audit_log SET module = CASE
          WHEN action LIKE 'auth.%' THEN 'auth'
          WHEN action LIKE 'user.%' OR action LIKE 'role.%' OR action LIKE 'registration.%' THEN 'user'
          ELSE 'system'
        END;

        CREATE INDEX IF NOT EXISTS idx_audit_log_created_at ON audit_log(created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_audit_log_module_id ON audit_log(module, id DESC);
        CREATE INDEX IF NOT EXISTS idx_audit_log_user_id ON audit_log(username, id DESC);
        CREATE INDEX IF NOT EXISTS idx_audit_log_status_id ON audit_log(status, id DESC);
        CREATE INDEX IF NOT EXISTS idx_audit_log_action_id ON audit_log(action, id DESC);

        INSERT OR IGNORE INTO setting (key, value) VALUES ('audit_retention_days', '180');
      `);
    },
  },
];

export class DatabaseError extends Error {}

export interface DbOptions {
  /** Directory that will contain the SQLite file. Created if missing. */
  dataDir: string;
  /** File name inside dataDir. */
  fileName?: string;
  /** Skip the built-in migration runner (tests only). */
  skipMigrations?: boolean;
}

/**
 * Open (and migrate) the platform database.
 *
 * Migrations run inside a transaction; applied versions are recorded in
 * schema_migrations so restarts are idempotent and data persists.
 */
export function openDatabase(opts: DbOptions): Database.Database {
  mkdirSync(opts.dataDir, { recursive: true });
  const db = new Database(join(opts.dataDir, opts.fileName ?? 'platform.db'));

  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  if (opts.skipMigrations) return db;

  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
  `);

  const applied = new Set(
    (db.prepare('SELECT version FROM schema_migrations').all() as { version: number }[]).map(
      (r) => r.version
    )
  );

  for (const m of MIGRATIONS) {
    if (applied.has(m.version)) continue;
    const tx = db.transaction(() => {
      m.up(db);
      if (m.rebuildReferencedTable && db.prepare('PRAGMA foreign_key_check').get()) {
        throw new DatabaseError(`迁移 ${m.version} 外键校验失败`);
      }
      db.prepare('INSERT INTO schema_migrations (version, name) VALUES (?, ?)').run(
        m.version,
        m.name
      );
    });
    // foreign_keys can only be changed outside a transaction. Always restore
    // enforcement even if the replacement or integrity check rolls back.
    if (m.rebuildReferencedTable) db.pragma('foreign_keys = OFF');
    try {
      tx();
    } finally {
      if (m.rebuildReferencedTable) db.pragma('foreign_keys = ON');
    }
  }

  const current = db.pragma('user_version', { simple: true }) as number;
  if (current !== SCHEMA_VERSION) {
    db.pragma(`user_version = ${SCHEMA_VERSION}`);
  }

  return db;
}

/** Names of all tables created by migrations (for tests). */
export function listTables(db: Database.Database): string[] {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
    .all() as { name: string }[];
  return rows.map((r) => r.name).sort();
}

/** Run one static DDL statement (single-statement, no interpolation). */
function runDdl(db: Database.Database, sql: string): void {
  db.prepare(sql).run();
}

/** v9: pluggable engine registry + engine selection columns. */
function addEngineTables(db: Database.Database): void {
  const createEngine = `
    CREATE TABLE engine (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL CHECK (kind IN ('ocr','claude-code','codex','custom-http','custom-script')),
      config TEXT NOT NULL DEFAULT '{}',
      credential_id INTEGER REFERENCES credential(id),
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    )`;
  runDdl(db, createEngine);
  runDdl(db, 'ALTER TABLE task ADD COLUMN engine_id INTEGER REFERENCES engine(id)');
  runDdl(db, 'ALTER TABLE report ADD COLUMN engine TEXT');
  runDdl(db, 'ALTER TABLE repo ADD COLUMN engine_id INTEGER REFERENCES engine(id)');
  runDdl(db, 'ALTER TABLE monitor_rule ADD COLUMN engine_id INTEGER REFERENCES engine(id)');
}

/** v9: MCP server registry + per-task injection audit. */
function addMcpTables(db: Database.Database): void {
  const createMcpServer = `
    CREATE TABLE mcp_server (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      transport TEXT NOT NULL CHECK (transport IN ('stdio','http')),
      config TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      scope TEXT NOT NULL DEFAULT 'global' CHECK (scope IN ('global','repo')),
      repo_id INTEGER REFERENCES repo(id) ON DELETE CASCADE,
      tool_allowlist TEXT,
      timeout_sec INTEGER NOT NULL DEFAULT 10,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      CHECK ((scope = 'global' AND repo_id IS NULL) OR (scope = 'repo' AND repo_id IS NOT NULL))
    )`;
  runDdl(db, createMcpServer);
  const createInjectionAudit = `
    CREATE TABLE task_mcp_injection (
      task_id INTEGER NOT NULL REFERENCES task(id) ON DELETE CASCADE,
      server_id INTEGER NOT NULL REFERENCES mcp_server(id) ON DELETE CASCADE,
      server_name TEXT NOT NULL,
      allowlist_enforced INTEGER NOT NULL DEFAULT 0,
      tool_stats TEXT,
      PRIMARY KEY (task_id, server_id)
    )`;
  runDdl(db, createInjectionAudit);
}

/** v9: project memory tables (entry + FTS + injection audit + feedback). */
function addMemoryTables(db: Database.Database): void {
  const createMemoryEntry = `
    CREATE TABLE memory_entry (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repo_id INTEGER NOT NULL REFERENCES repo(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('architecture','convention','pitfall','suppression','history','glossary')),
      scope TEXT,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      fingerprint TEXT,
      confidence REAL NOT NULL DEFAULT 0.5,
      hits INTEGER NOT NULL DEFAULT 0,
      feedback_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived','rejected')),
      source_task_id INTEGER REFERENCES task(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      last_used_at TEXT
    )`;
  runDdl(db, createMemoryEntry);
  runDdl(db, 'CREATE INDEX idx_memory_repo_kind ON memory_entry(repo_id, kind, status)');
  runDdl(db, 'CREATE INDEX idx_memory_fingerprint ON memory_entry(repo_id, fingerprint)');

  // FTS5 + trigram: the default unicode61 tokenizer makes Chinese body text
  // (reports are forced Chinese) unsearchable. Probe module + tokenizer and
  // record availability in `setting`; LIKE fallback when unavailable.
  let ftsOk = false;
  try {
    runDdl(db, 'CREATE VIRTUAL TABLE temp.fts_probe USING fts5(x)');
    runDdl(db, 'DROP TABLE temp.fts_probe');
    runDdl(db, "CREATE VIRTUAL TABLE temp.fts_probe_tri USING fts5(x, tokenize='trigram')");
    runDdl(db, 'DROP TABLE temp.fts_probe_tri');
    ftsOk = true;
  } catch {
    // FTS5 or trigram unavailable: LIKE fallback (recorded below)
  }
  db.prepare(
    'INSERT INTO setting (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run('memory_fts_available', ftsOk ? '1' : '0');
  if (ftsOk) {
    runDdl(
      db,
      `CREATE VIRTUAL TABLE memory_fts USING fts5(
        title, body, content='memory_entry', content_rowid='id', tokenize='trigram'
      )`
    );
    runDdl(
      db,
      `CREATE TRIGGER memory_fts_ai AFTER INSERT ON memory_entry BEGIN
        INSERT INTO memory_fts(rowid, title, body) VALUES (new.id, new.title, new.body);
      END`
    );
    runDdl(
      db,
      `CREATE TRIGGER memory_fts_ad AFTER DELETE ON memory_entry BEGIN
        INSERT INTO memory_fts(memory_fts, rowid, title, body)
          VALUES ('delete', old.id, old.title, old.body);
      END`
    );
    runDdl(
      db,
      `CREATE TRIGGER memory_fts_au AFTER UPDATE ON memory_entry BEGIN
        INSERT INTO memory_fts(memory_fts, rowid, title, body)
          VALUES ('delete', old.id, old.title, old.body);
        INSERT INTO memory_fts(rowid, title, body) VALUES (new.id, new.title, new.body);
      END`
    );
  }

  const createInjection = `
    CREATE TABLE memory_injection (
      task_id INTEGER NOT NULL REFERENCES task(id) ON DELETE CASCADE,
      memory_id INTEGER NOT NULL REFERENCES memory_entry(id) ON DELETE CASCADE,
      PRIMARY KEY (task_id, memory_id)
    )`;
  runDdl(db, createInjection);
  const createFeedback = `
    CREATE TABLE review_feedback (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER NOT NULL REFERENCES task(id) ON DELETE CASCADE,
      issue_id INTEGER NOT NULL REFERENCES report_issue(id) ON DELETE CASCADE,
      verdict TEXT NOT NULL CHECK (verdict IN ('false_positive','fixed','valid')),
      memory_id INTEGER REFERENCES memory_entry(id) ON DELETE SET NULL,
      note TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      UNIQUE (issue_id, verdict)
    )`;
  runDdl(db, createFeedback);
}

/** v9: issue range lines + deterministic suppression markers. */
function addIssueColumns(db: Database.Database): void {
  runDdl(db, 'ALTER TABLE report_issue ADD COLUMN end_line INTEGER');
  runDdl(db, 'ALTER TABLE report_issue ADD COLUMN suppressed INTEGER NOT NULL DEFAULT 0');
  runDdl(
    db,
    'ALTER TABLE report_issue ADD COLUMN suppressed_by INTEGER REFERENCES memory_entry(id) ON DELETE SET NULL'
  );
}

/** v24: Memory 2.0 tiered wiki pages, entry lifecycle columns, task changed_files, evolution log. */
function addMemoryV2Tables(db: Database.Database): void {
  db.exec(`
    CREATE TABLE memory_wiki_page (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repo_id INTEGER NOT NULL REFERENCES repo(id) ON DELETE CASCADE,
      slug TEXT NOT NULL,
      page_kind TEXT NOT NULL CHECK (page_kind IN ('index','invariants','module')),
      scope TEXT,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      pinned INTEGER NOT NULL DEFAULT 0,
      stale INTEGER NOT NULL DEFAULT 0,
      token_cost INTEGER NOT NULL DEFAULT 0,
      version INTEGER NOT NULL DEFAULT 1,
      exposures INTEGER NOT NULL DEFAULT 0,
      useful_hits INTEGER NOT NULL DEFAULT 0,
      source_commit TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      UNIQUE (repo_id, slug)
    );
    CREATE INDEX idx_wiki_repo_kind ON memory_wiki_page(repo_id, page_kind, stale);
    CREATE INDEX idx_wiki_repo_scope ON memory_wiki_page(repo_id, scope);
  `);

  const ftsRow = db
    .prepare("SELECT value FROM setting WHERE key = 'memory_fts_available'")
    .get() as { value: string } | undefined;
  if (ftsRow?.value === '1') {
    db.exec(`
      CREATE VIRTUAL TABLE memory_wiki_fts USING fts5(
        title, body, content='memory_wiki_page', content_rowid='id', tokenize='trigram'
      );
      CREATE TRIGGER memory_wiki_fts_ai AFTER INSERT ON memory_wiki_page BEGIN
        INSERT INTO memory_wiki_fts(rowid, title, body) VALUES (new.id, new.title, new.body);
      END;
      CREATE TRIGGER memory_wiki_fts_ad AFTER DELETE ON memory_wiki_page BEGIN
        INSERT INTO memory_wiki_fts(memory_wiki_fts, rowid, title, body)
          VALUES ('delete', old.id, old.title, old.body);
      END;
      CREATE TRIGGER memory_wiki_fts_au AFTER UPDATE ON memory_wiki_page BEGIN
        INSERT INTO memory_wiki_fts(memory_wiki_fts, rowid, title, body)
          VALUES ('delete', old.id, old.title, old.body);
        INSERT INTO memory_wiki_fts(rowid, title, body) VALUES (new.id, new.title, new.body);
      END;
    `);
  }

  db.exec(`
    ALTER TABLE memory_entry ADD COLUMN tier TEXT NOT NULL DEFAULT 'verified' CHECK (tier IN ('candidate','verified'));
    ALTER TABLE memory_entry ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE memory_entry ADD COLUMN exposures INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE memory_entry ADD COLUMN symbol TEXT;
    ALTER TABLE memory_entry ADD COLUMN keywords TEXT;
    ALTER TABLE memory_entry ADD COLUMN anchor_line INTEGER;
    ALTER TABLE memory_entry ADD COLUMN stale INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE memory_entry ADD COLUMN superseded_by_entry_id INTEGER REFERENCES memory_entry(id) ON DELETE SET NULL;
    ALTER TABLE memory_entry ADD COLUMN superseded_by_wiki_id INTEGER REFERENCES memory_wiki_page(id) ON DELETE SET NULL;
    UPDATE memory_entry SET tier = 'candidate' WHERE kind != 'suppression' AND feedback_count = 0 AND confidence < 0.5;

    ALTER TABLE task ADD COLUMN changed_files TEXT;

    CREATE TABLE memory_evolution_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repo_id INTEGER NOT NULL REFERENCES repo(id) ON DELETE CASCADE,
      action TEXT NOT NULL CHECK (action IN (
        'wiki_bootstrap','wiki_revise','candidate_created','candidate_promoted',
        'implicit_fix_verified','bugfix_commit_learned','compaction_merged',
        'confidence_decayed','dead_scope_archived','exposure_demoted'
      )),
      target_type TEXT NOT NULL CHECK (target_type IN ('wiki','entry')),
      target_id INTEGER NOT NULL,
      task_id INTEGER REFERENCES task(id) ON DELETE SET NULL,
      detail TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE INDEX idx_mem_evo_repo_time ON memory_evolution_log(repo_id, created_at DESC);
  `);
}

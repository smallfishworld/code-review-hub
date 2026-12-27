import type Database from 'better-sqlite3';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BUILTIN_MEMORY_QUERY } from '../memory/mcpBridge.js';
import { BUILTIN_CODEGRAPH, codeGraphBridgeArgs } from './codeGraph.js';

const require = createRequire(import.meta.url);
const sourceRun = import.meta.url.endsWith('.ts');

/**
 * MCP injection for a review task (openspec mcp-integration spec).
 *
 * Effective servers = enabled global scope + enabled servers bound to the
 * task's repo. ocr consumes them via its config.json `mcp_servers` section
 * (config-inject capability). ocr cannot filter tools server-side, so a
 * non-empty allowlist is recorded as NOT enforced (`allowlist_enforced = 0`)
 * — the platform does not invent a private filtering protocol (design D5).
 *
 * Every injection is persisted to task_mcp_injection (server_name snapshot
 * survives registry deletion) — the auditable record for the task detail.
 */

export interface EffectiveMcpServer {
  id: number;
  name: string;
  transport: 'stdio' | 'http';
  config: Record<string, unknown>;
  toolAllowlist: string[] | null;
  timeoutSec: number;
}

/** Collect the servers that apply to a repo (enabled only). */
export function collectEffectiveServers(
  db: Database.Database,
  repoId: number
): EffectiveMcpServer[] {
  const rows = db
    .prepare(
      `SELECT * FROM mcp_server
       WHERE enabled = 1 AND (scope = 'global' OR (scope = 'repo' AND repo_id = ?))
       ORDER BY id`
    )
    .all(repoId) as Record<string, unknown>[];
  return rows.map((r) => {
    const row = r as {
      id: number;
      name: string;
      transport: 'stdio' | 'http';
      config: string;
      tool_allowlist: string | null;
      timeout_sec: number;
    };
    let config: Record<string, unknown>;
    try {
      config = JSON.parse(row.config) as Record<string, unknown>;
    } catch {
      config = {};
    }
    let allowlist: string[] | null = null;
    if (row.tool_allowlist) {
      try {
        allowlist = JSON.parse(row.tool_allowlist) as string[];
      } catch {
        allowlist = null;
      }
    }
    return {
      id: row.id,
      name: row.name,
      transport: row.transport,
      config,
      toolAllowlist: allowlist,
      timeoutSec: typeof row.timeout_sec === 'number' && row.timeout_sec > 0 ? row.timeout_sec : 15,
    };
  });
}

/**
 * Build the ocr config.json `mcp_servers` section. Verified against the real
 * ocr 1.14.5-svn.2 Go struct: `mcp_servers.<name>.env` is []string (each entry
 * "KEY=VALUE") — NOT an object; args is a plain string array.
 * Empty map when there is nothing to inject — the caller then writes the
 * provider-only config.
 *
 * `ctx` (dataDir + repoId) is required so the builtin memory.query server can
 * be handed its per-task scope via env — the tool parameters never carry a
 * repo identifier (project-memory spec: 记忆查询 MCP 桥).
 */
export function buildOcrMcpServers(
  servers: EffectiveMcpServer[],
  ctx?: {
    dataDir: string;
    repoId: number;
    codeGraphArgs?: [string, string];
    memoryHitLogPath?: string;
  }
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const s of servers) {
    if (s.transport === 'stdio') {
      const builtinCodeGraph = isBuiltinCodeGraph(s);
      const graphArgs = builtinCodeGraph ? ctx?.codeGraphArgs : undefined;
      if (builtinCodeGraph && !graphArgs) continue;
      const env = (s.config.env ?? {}) as Record<string, unknown>;
      const envEntries = Object.entries(env).map(([k, v]) => `${k}=${String(v)}`);
      if (ctx && s.name === BUILTIN_MEMORY_QUERY) {
        envEntries.push(`CRP_DATA_DIR=${ctx.dataDir}`, `CRP_REPO_ID=${String(ctx.repoId)}`);
        if (ctx.memoryHitLogPath) {
          envEntries.push(`CRP_MEMORY_HIT_LOG=${ctx.memoryHitLogPath}`);
        }
      }
      out[s.name] = {
        command: s.config.command,
        args: graphArgs ? [...codeGraphBridgeArgs(), ...graphArgs] : s.config.args ?? [],
        env: envEntries,
        enabled: true,
      };
    } else {
      out[s.name] = {
        url: s.config.url,
        headers: s.config.headers ?? {},
        enabled: true,
        type: 'http',
      };
    }
  }
  return out;
}

export function isBuiltinCodeGraph(server: Pick<EffectiveMcpServer, 'name' | 'config'>): boolean {
  const args = server.config.args;
  return server.name === BUILTIN_CODEGRAPH && Array.isArray(args) &&
    args.some((arg) => typeof arg === 'string' && /[/\\]codegraph-mcp-bridge\.[jt]s$/.test(arg));
}

/** Register the default global MCP without replacing an administrator's existing configuration. */
export function ensureBuiltinCodeGraph(db: Database.Database): void {
  const config = JSON.stringify({ command: process.execPath, args: codeGraphBridgeArgs(), env: {} });
  db.prepare(
    `INSERT OR IGNORE INTO mcp_server (name, transport, config, enabled, scope, timeout_sec)
     VALUES (?, 'stdio', ?, 1, 'global', 15)`
  ).run(BUILTIN_CODEGRAPH, config);
  const existing = db.prepare('SELECT config FROM mcp_server WHERE name = ? AND json_valid(config)')
    .get(BUILTIN_CODEGRAPH) as { config: string } | undefined;
  if (existing && isBuiltinCodeGraph({ name: BUILTIN_CODEGRAPH, config: JSON.parse(existing.config) })) {
    db.prepare('UPDATE mcp_server SET config = ? WHERE name = ?').run(config, BUILTIN_CODEGRAPH);
  }
}

/** Absolute path of the compiled bridge script (sibling of this module). */
export function bridgeScriptPath(importerUrl = import.meta.url): string {
  const here = dirname(fileURLToPath(importerUrl));
  return resolve(here, '../memory-mcp-bridge.js');
}

/** Dual-mode spawn args for the memory MCP bridge (mirrors codeGraphBridgeArgs). */
export function memoryBridgeArgs(): string[] {
  const extension = sourceRun ? 'ts' : 'js';
  const entry = fileURLToPath(new URL(`../memory-mcp-bridge.${extension}`, import.meta.url));
  // Node's ESM --import requires a file URL for Windows drive-letter paths.
  return sourceRun ? ['--import', pathToFileURL(require.resolve('tsx')).href, entry] : [entry];
}

/**
 * Ensure the builtin memory.query MCP server row exists (project-memory spec:
 * 记忆查询 MCP 桥 / mcp-integration spec: 内置记忆查询桥的自动附加). The row is
 * system-owned: config (command/args) is refreshed to the current build on
 * every platform start; the only user-controllable field is `enabled`
 * (flipping it off disables auto-attach). Called once at platform startup.
 */
export function ensureBuiltinMemoryQuery(db: Database.Database): void {
  // Use the running runtime's absolute path, not bare `node`: the packaged
  // app ships a private node.exe that is not on PATH, and Go 1.19+ os/exec
  // refuses to resolve a relative executable found in the cwd — ocr's MCP
  // client then fails every task with `exec: "node": cannot run executable
  // found relative to current directory`. Same rationale as
  // ensureBuiltinCodeGraph above.
  const config = JSON.stringify({
    command: process.execPath,
    args: memoryBridgeArgs(),
    env: {},
  });
  const existing = db
    .prepare('SELECT id, config FROM mcp_server WHERE name = ?')
    .get(BUILTIN_MEMORY_QUERY) as { id: number; config: string } | undefined;
  if (!existing) {
    db.prepare(
      `INSERT INTO mcp_server (name, transport, config, enabled, scope, timeout_sec)
       VALUES (?, 'stdio', ?, 1, 'global', 15)`
    ).run(BUILTIN_MEMORY_QUERY, config);
    return;
  }
  // Track dist moves / version bumps: keep the system row's command current.
  db.prepare('UPDATE mcp_server SET config = ? WHERE id = ?').run(config, existing.id);
}

/** Persist the injection record for a task (call after task row exists). */
export function recordMcpInjection(
  db: Database.Database,
  taskId: number,
  servers: EffectiveMcpServer[],
  allowlistEnforcedByEngine = false
): void {
  if (servers.length === 0) return;
  const insert = db.prepare(
    `INSERT OR REPLACE INTO task_mcp_injection
       (task_id, server_id, server_name, allowlist_enforced, tool_stats)
     VALUES (?, ?, ?, ?, NULL)`
  );
  const tx = db.transaction(() => {
    for (const s of servers) {
      // ocr's config-inject cannot filter tools per-call: a non-empty
      // allowlist stays visible in the audit as NOT enforced. Engines that
      // bridge MCP natively (pi / pi-cli) enforce the allowlist per tool call.
      const enforced = allowlistEnforcedByEngine || !(s.toolAllowlist && s.toolAllowlist.length > 0);
      insert.run(taskId, s.id, s.name, enforced ? 1 : 0);
    }
  });
  tx();
}

/** Store engine-reported tool stats on the injection rows (JSON). */
export function recordMcpToolStats(
  db: Database.Database,
  taskId: number,
  stats: Record<string, { calls: number; failures: number }>
): void {
  if (!stats || Object.keys(stats).length === 0) return;
  db.prepare(
    `UPDATE task_mcp_injection SET tool_stats = ? WHERE task_id = ?`
  ).run(JSON.stringify(stats), taskId);
}

/** Injection audit rows for the task detail API. */
export function injectionAuditForTask(
  db: Database.Database,
  taskId: number
): {
  servers: { serverId: number; serverName: string; allowlistEnforced: boolean; toolStats: unknown }[];
  statsReported: boolean;
} {
  const rows = db
    .prepare('SELECT * FROM task_mcp_injection WHERE task_id = ? ORDER BY server_id')
    .all(taskId) as Record<string, unknown>[];
  const servers = rows.map((r) => ({
    serverId: r.server_id as number,
    serverName: r.server_name as string,
    allowlistEnforced: r.allowlist_enforced === 1,
    toolStats: r.tool_stats ? JSON.parse(r.tool_stats as string) : null,
  }));
  return {
    servers,
    statsReported: servers.some((s) => s.toolStats !== null),
  };
}

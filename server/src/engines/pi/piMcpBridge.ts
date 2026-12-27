import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { EffectiveMcpServer } from '../../mcp/injector.js';
import type { PiMcpServerSpec, PiMcpToolStats } from './contracts.js';
import { appendPiTrace } from './piTrace.js';

const MCP_PROTOCOL_VERSION = '2024-11-05';
const WINDOWS = process.platform === 'win32';
const MAX_TOOL_NAME_LEN = 64;
const SAFE_ENV_KEYS = ['PATH', 'PATHEXT', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'NODE_EXTRA_CA_CERTS'];

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string | null;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
}

interface McpToolDef {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

interface McpClient {
  listTools: () => Promise<McpToolDef[]>;
  callTool: (name: string, args: unknown, signal?: AbortSignal) => Promise<{ text: string; isError: boolean }>;
  close: () => void;
}

export interface PiMcpSession {
  tools: AgentTool[];
  toolNames: string[];
  getStats: () => PiMcpToolStats;
  dispose: () => void;
}

/**
 * Convert Hub's `buildOcrMcpServers` map + `EffectiveMcpServer[]` metadata into
 * typed, IPC-safe `PiMcpServerSpec[]` entries carrying allowlist and timeoutSec.
 */
export function buildPiMcpServerSpecs(
  reqMcpServers: Record<string, unknown> | undefined,
  effectiveServers: EffectiveMcpServer[]
): PiMcpServerSpec[] {
  if (!reqMcpServers) return [];
  const metaByName = new Map(effectiveServers.map((s) => [s.name, s]));
  const specs: PiMcpServerSpec[] = [];

  for (const [name, raw] of Object.entries(reqMcpServers)) {
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as Record<string, unknown>;
    const meta = metaByName.get(name);
    const toolAllowlist = meta?.toolAllowlist && meta.toolAllowlist.length > 0
      ? meta.toolAllowlist
      : null;
    const timeoutSec = meta?.timeoutSec && meta.timeoutSec > 0 ? meta.timeoutSec : 15;

    if (entry.type === 'http' && typeof entry.url === 'string' && entry.url.trim()) {
      const headers: Record<string, string> = {};
      if (entry.headers && typeof entry.headers === 'object' && !Array.isArray(entry.headers)) {
        for (const [k, v] of Object.entries(entry.headers as Record<string, unknown>)) {
          if (typeof v === 'string') headers[k] = v;
        }
      }
      specs.push({ name, transport: 'http', url: entry.url.trim(), headers, toolAllowlist, timeoutSec });
    } else if (typeof entry.command === 'string' && entry.command.trim()) {
      const args = Array.isArray(entry.args) ? entry.args.filter((a): a is string => typeof a === 'string') : [];
      const env: Record<string, string> = {};
      if (Array.isArray(entry.env)) {
        for (const item of entry.env) {
          if (typeof item !== 'string') continue;
          const eq = item.indexOf('=');
          if (eq > 0) env[item.slice(0, eq)] = item.slice(eq + 1);
        }
      } else if (entry.env && typeof entry.env === 'object') {
        for (const [k, v] of Object.entries(entry.env as Record<string, unknown>)) {
          if (typeof v === 'string') env[k] = v;
        }
      }
      specs.push({ name, transport: 'stdio', command: entry.command.trim(), args, env, toolAllowlist, timeoutSec });
    }
  }
  return specs;
}

function sanitizeSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '') || 'tool';
}

function formatToolName(serverName: string, toolName: string, usedNames: Set<string>): string {
  const base = `mcp__${sanitizeSegment(serverName)}__${sanitizeSegment(toolName)}`;
  let candidate = base.slice(0, MAX_TOOL_NAME_LEN);
  let suffix = 2;
  while (usedNames.has(candidate)) {
    const tag = `_${suffix}`;
    candidate = base.slice(0, MAX_TOOL_NAME_LEN - tag.length) + tag;
    suffix += 1;
  }
  usedNames.add(candidate);
  return candidate;
}

function extractContentText(result: Record<string, unknown> | undefined): string {
  if (!result) return '';
  const content = result.content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      const b = block as Record<string, unknown>;
      if (typeof b.text === 'string') parts.push(b.text);
      else if (b.type === 'resource' && b.resource && typeof b.resource === 'object') {
        const res = b.resource as Record<string, unknown>;
        if (typeof res.text === 'string') parts.push(res.text);
      } else {
        parts.push(JSON.stringify(b));
      }
    }
    return parts.join('\n');
  }
  if (typeof result.structuredContent === 'object' && result.structuredContent !== null) {
    return JSON.stringify(result.structuredContent);
  }
  return JSON.stringify(result);
}

function normalizeToolDef(raw: unknown): McpToolDef | null {
  if (!raw || typeof raw !== 'object') return null;
  const t = raw as Record<string, unknown>;
  if (typeof t.name !== 'string') return null;
  const schema = (t.inputSchema ?? t.input_schema) as Record<string, unknown> | undefined;
  return {
    name: t.name,
    description: typeof t.description === 'string' ? t.description : undefined,
    inputSchema: schema,
  };
}

function normalizeSchema(schema: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!schema || typeof schema !== 'object' || schema.type !== 'object') {
    return { type: 'object', properties: {} };
  }
  return {
    ...schema,
    properties: schema.properties && typeof schema.properties === 'object' ? schema.properties : {},
  };
}

function killChildTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  if (WINDOWS) {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 3_000,
      });
    } catch {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
  }
}

function parseHttpRpc(text: string): JsonRpcMessage {
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) return JSON.parse(trimmed) as JsonRpcMessage;
  const dataLines = trimmed
    .split(/\r?\n/)
    .filter((l) => l.startsWith('data:'))
    .map((l) => l.slice(5).trim());
  for (let i = dataLines.length - 1; i >= 0; i -= 1) {
    try {
      return JSON.parse(dataLines[i]) as JsonRpcMessage;
    } catch {
      continue;
    }
  }
  throw new Error('MCP HTTP response is neither JSON nor SSE');
}

async function createStdioClient(
  spec: Extract<PiMcpServerSpec, { transport: 'stdio' }>,
  cwd: string,
  signal?: AbortSignal
): Promise<McpClient> {
  const timeoutMs = (spec.timeoutSec && spec.timeoutSec > 0 ? spec.timeoutSec : 15) * 1_000;
  const childEnv: NodeJS.ProcessEnv = {};
  for (const key of SAFE_ENV_KEYS) {
    if (process.env[key]) childEnv[key] = process.env[key];
  }
  if (spec.env) Object.assign(childEnv, spec.env);

  const needsShell = WINDOWS && /\.(cmd|bat)$/i.test(spec.command);
  const child = spawn(spec.command, spec.args ?? [], {
    cwd,
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: needsShell,
    detached: !WINDOWS,
    windowsHide: true,
  });

  let nextId = 1;
  let closed = false;
  let stdoutBuf = '';
  const pending = new Map<
    number,
    { resolve: (msg: JsonRpcMessage) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();

  const failAll = (err: Error) => {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
      pending.delete(id);
    }
  };

  child.stderr?.resume();
  child.once('error', (err) => failAll(new Error(`MCP stdio spawn failed: ${err.message}`, { cause: err })));
  child.once('exit', (code, sig) => {
    closed = true;
    failAll(new Error(`MCP server exited (${sig ?? code})`));
  });

  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    stdoutBuf += chunk;
    let nl = stdoutBuf.indexOf('\n');
    while (nl >= 0) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (line.startsWith('{')) {
        try {
          const msg = JSON.parse(line) as JsonRpcMessage;
          if (typeof msg.id === 'number') {
            const waiter = pending.get(msg.id);
            if (waiter) {
              clearTimeout(waiter.timer);
              pending.delete(msg.id);
              waiter.resolve(msg);
            }
          }
        } catch {
          // Ignore non-JSON log lines printed by the MCP server.
        }
      }
      nl = stdoutBuf.indexOf('\n');
    }
  });

  const send = (payload: Record<string, unknown>) => {
    if (closed || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
      throw new Error('MCP stdio channel closed');
    }
    child.stdin.write(JSON.stringify(payload) + '\n');
  };

  const request = (method: string, params: Record<string, unknown>, callSignal?: AbortSignal): Promise<JsonRpcMessage> => {
    callSignal?.throwIfAborted();
    const id = nextId++;
    return new Promise<JsonRpcMessage>((resolve, reject) => {
      const onAbort = () => {
        const w = pending.get(id);
        if (!w) return;
        clearTimeout(w.timer);
        pending.delete(id);
        reject(new Error('MCP call aborted'));
      };
      const timer = setTimeout(() => {
        callSignal?.removeEventListener('abort', onAbort);
        pending.delete(id);
        reject(new Error(`MCP request "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      callSignal?.addEventListener('abort', onAbort, { once: true });
      pending.set(id, {
        resolve: (msg) => {
          callSignal?.removeEventListener('abort', onAbort);
          resolve(msg);
        },
        reject: (err) => {
          callSignal?.removeEventListener('abort', onAbort);
          reject(err);
        },
        timer,
      });
      try {
        send({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        callSignal?.removeEventListener('abort', onAbort);
        pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  };

  const close = () => {
    if (closed) return;
    closed = true;
    failAll(new Error('MCP client closed'));
    try { child.stdin?.end(); } catch { /* ignore */ }
    killChildTree(child);
  };

  try {
    const init = await request('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'code-review-hub', version: '1.0' },
    }, signal);
    if (init.error) throw new Error(init.error.message ?? 'MCP initialize error');
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  } catch (err) {
    close();
    throw err;
  }

  return {
    listTools: async () => {
      const res = await request('tools/list', {}, signal);
      if (res.error) throw new Error(res.error.message ?? 'MCP tools/list error');
      const rawTools = res.result?.tools;
      if (!Array.isArray(rawTools)) return [];
      return rawTools.map(normalizeToolDef).filter((t): t is McpToolDef => t !== null);
    },
    callTool: async (name, args, callSignal) => {
      const res = await request('tools/call', { name, arguments: args ?? {} }, callSignal);
      if (res.error) return { text: res.error.message ?? 'MCP tool error', isError: true };
      const isError = res.result?.isError === true;
      return { text: extractContentText(res.result) || '(empty MCP result)', isError };
    },
    close,
  };
}

async function createHttpClient(
  spec: Extract<PiMcpServerSpec, { transport: 'http' }>,
  signal?: AbortSignal
): Promise<McpClient> {
  const timeoutMs = (spec.timeoutSec && spec.timeoutSec > 0 ? spec.timeoutSec : 15) * 1_000;
  let sessionId: string | undefined;
  let nextId = 1;

  const post = async (body: Record<string, unknown>, callSignal?: AbortSignal): Promise<JsonRpcMessage | undefined> => {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...spec.headers,
      ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
    };
    const timeoutSig = AbortSignal.timeout(timeoutMs);
    const mergedSig = callSignal ? AbortSignal.any([callSignal, timeoutSig]) : timeoutSig;
    const res = await fetch(spec.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: mergedSig,
    });
    const newSid = res.headers.get('mcp-session-id');
    if (newSid) sessionId = newSid;
    if (!res.ok) throw new Error(`MCP HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`);
    if (res.status === 202 || res.status === 204) return undefined;
    const text = await res.text();
    if (!text.trim()) return undefined;
    return parseHttpRpc(text);
  };

  const init = await post({
    jsonrpc: '2.0',
    id: nextId++,
    method: 'initialize',
    params: {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'code-review-hub', version: '1.0' },
    },
  }, signal);
  if (init?.error) throw new Error(init.error.message ?? 'MCP HTTP initialize error');
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, signal).catch(() => {});

  return {
    listTools: async () => {
      const res = await post({ jsonrpc: '2.0', id: nextId++, method: 'tools/list', params: {} }, signal);
      if (res?.error) throw new Error(res.error.message ?? 'MCP HTTP tools/list error');
      const rawTools = res?.result?.tools;
      if (!Array.isArray(rawTools)) return [];
      return rawTools.map(normalizeToolDef).filter((t): t is McpToolDef => t !== null);
    },
    callTool: async (name, args, callSignal) => {
      const res = await post({
        jsonrpc: '2.0',
        id: nextId++,
        method: 'tools/call',
        params: { name, arguments: args ?? {} },
      }, callSignal);
      if (res?.error) return { text: res.error.message ?? 'MCP tool error', isError: true };
      const isError = res?.result?.isError === true;
      return { text: extractContentText(res?.result) || '(empty MCP result)', isError };
    },
    close: () => {
      // Stateless/Streamable HTTP requires no lingering subprocess cleanup.
    },
  };
}

/**
 * Connect all configured MCP servers (best-effort per server) and expose their
 * allowlisted tools as standard `AgentTool` instances usable by both built-in
 * `PiEngine` and the local `pi-cli` extension.
 */
export async function connectPiMcpTools(
  specs: PiMcpServerSpec[] | undefined,
  options: { cwd: string; maxChars: number; signal?: AbortSignal; tracePath?: string }
): Promise<PiMcpSession> {
  const clients: McpClient[] = [];
  const tools: AgentTool[] = [];
  const toolNames: string[] = [];
  const usedNames = new Set<string>();
  const stats: PiMcpToolStats = {};

  if (!specs || specs.length === 0) {
    return { tools, toolNames, getStats: () => ({ ...stats }), dispose: () => {} };
  }

  for (const spec of specs) {
    if (options.signal?.aborted) break;
    try {
      const client = spec.transport === 'stdio'
        ? await createStdioClient(spec, options.cwd, options.signal)
        : await createHttpClient(spec, options.signal);
      clients.push(client);

      const remoteTools = await client.listTools();
      const allowSet = spec.toolAllowlist && spec.toolAllowlist.length > 0
        ? new Set(spec.toolAllowlist)
        : null;
      const filtered = allowSet ? remoteTools.filter((t) => allowSet.has(t.name)) : remoteTools;

      for (const remote of filtered) {
        const exposedName = formatToolName(spec.name, remote.name, usedNames);
        toolNames.push(exposedName);
        const description = `[MCP:${spec.name}] ${remote.description ?? remote.name}`.slice(0, 1_000);
        tools.push({
          name: exposedName,
          label: `${spec.name}: ${remote.name}`,
          description,
          parameters: normalizeSchema(remote.inputSchema) as unknown as AgentTool['parameters'],
          executionMode: 'sequential',
          execute: async (_id, args, callSignal) => {
            if (allowSet && !allowSet.has(remote.name)) {
              throw new Error(`MCP tool "${remote.name}" is not in server "${spec.name}" allowlist`);
            }
            const bucket = stats[spec.name] ??= { calls: 0, failures: 0 };
            bucket.calls += 1;
            try {
              const res = await client.callTool(remote.name, args, callSignal);
              if (res.isError) {
                throw new Error(res.text.slice(0, options.maxChars));
              }
              const text = res.text.length > options.maxChars
                ? res.text.slice(0, options.maxChars - 14) + '\n[truncated]'
                : res.text;
              return { content: [{ type: 'text', text }], details: { mcpServer: spec.name, mcpTool: remote.name } };
            } catch (err) {
              bucket.failures += 1;
              throw err;
            }
          },
        });
      }

      appendPiTrace(options.tracePath, {
        kind: 'phase',
        message: `Connected MCP "${spec.name}" (${filtered.length} tools)`,
      });
    } catch (err) {
      appendPiTrace(options.tracePath, {
        kind: 'phase',
        ok: false,
        message: `MCP "${spec.name}" skipped: ${err instanceof Error ? err.message.slice(0, 160) : String(err)}`,
      });
    }
  }

  return {
    tools,
    toolNames,
    getStats: () => ({ ...stats }),
    dispose: () => {
      for (const client of clients) {
        try { client.close(); } catch { /* ignore */ }
      }
    },
  };
}

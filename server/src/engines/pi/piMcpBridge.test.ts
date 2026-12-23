import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../../db/database.js';
import { injectionAuditForTask, recordMcpInjection } from '../../mcp/injector.js';
import { PI_DEFAULTS } from './piConfig.js';
import { buildPiMcpServerSpecs, connectPiMcpTools } from './piMcpBridge.js';
import { runPiReview } from './piRuntime.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function rmDirSafe(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

function createStdioMcpScript(): string {
  const dir = mkdtempSync(join(tmpdir(), 'crh-mcp-stdio-'));
  cleanups.push(() => rmDirSafe(dir));
  const scriptPath = join(dir, 'server.mjs');
  writeFileSync(
    scriptPath,
    `import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'demo', version: '1.0' } } }));
  } else if (msg.method === 'tools/list') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [
      { name: 'lookup_rule', description: 'Lookup coding rule', inputSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] } },
      { name: 'secret_admin', description: 'Should be filtered by allowlist', inputSchema: { type: 'object', properties: {} } },
    ] } }));
  } else if (msg.method === 'tools/call') {
    const key = msg.params?.arguments?.key ?? '';
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'RULE:' + key + ':' + (process.env.DEMO_ENV ?? '') }] } }));
  }
});
`,
    'utf8'
  );
  return scriptPath;
}

describe('Pi MCP bridge (stdio + http + allowlist + stats)', () => {
  it('connects a real stdio MCP server, enforces allowlist, passes env, and tracks stats', async () => {
    const script = createStdioMcpScript();
    const session = await connectPiMcpTools(
      [{
        name: 'demo-rules',
        transport: 'stdio',
        command: process.execPath,
        args: [script],
        env: { DEMO_ENV: 'ok-val' },
        toolAllowlist: ['lookup_rule'],
        timeoutSec: 10,
      }],
      { cwd: tmpdir(), maxChars: 4000 }
    );
    cleanups.push(() => session.dispose());

    expect(session.toolNames).toEqual(['mcp__demo-rules__lookup_rule']);
    const tool = session.tools[0];
    const res = await tool.execute('call-1', { key: 'fd-close' }) as { content: [{ text: string }] };
    expect(res.content[0].text).toBe('RULE:fd-close:ok-val');
    expect(session.getStats()).toEqual({ 'demo-rules': { calls: 1, failures: 0 } });
  });

  it('connects a Streamable HTTP MCP server returning SSE frames and forwards Mcp-Session-Id', async () => {
    let seenSession: string | undefined;
    const server: Server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id?: number; method: string };
      if (body.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'sid-42' });
        res.end(`data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } } })}\n\n`);
        return;
      }
      if (body.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      seenSession = req.headers['mcp-session-id'] as string | undefined;
      if (body.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'ping', inputSchema: { type: 'object', properties: {} } }] } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'pong' }] } }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    const specs = buildPiMcpServerSpecs(
      { httpSrv: { type: 'http', url, headers: { Authorization: 'Bearer abc' }, enabled: true } },
      [{ id: 1, name: 'httpSrv', transport: 'http', config: { url }, toolAllowlist: null, timeoutSec: 10 }]
    );
    const session = await connectPiMcpTools(specs, { cwd: tmpdir(), maxChars: 4000 });
    cleanups.push(() => session.dispose());

    expect(session.toolNames).toEqual(['mcp__httpSrv__ping']);
    const out = await session.tools[0].execute('1', {}) as { content: [{ text: string }] };
    expect(out.content[0].text).toBe('pong');
    expect(seenSession).toBe('sid-42');
    expect(session.getStats()).toEqual({ httpSrv: { calls: 1, failures: 0 } });
  });

  it('exposes MCP tools inside runPiReview, skips broken servers gracefully, and returns mcpToolStats', async () => {
    const script = createStdioMcpScript();
    const bodies: Record<string, unknown>[] = [];
    const llmServer: Server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c);
      bodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const idx = bodies.length;
      const send = (delta: object, finish: string | null) =>
        res.write(`data: ${JSON.stringify({
          id: `c-${idx}`, object: 'chat.completion.chunk', model: 'm', created: 1,
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`);
      if (idx === 1) {
        send({
          role: 'assistant',
          tool_calls: [{ index: 0, id: 'tc1', type: 'function', function: { name: 'mcp__rules__lookup_rule', arguments: JSON.stringify({ key: 'check-null' }) } }],
        }, null);
        send({}, 'tool_calls');
      } else {
        send({
          role: 'assistant',
          tool_calls: [{ index: 0, id: 'tc2', type: 'function', function: { name: 'submit_review', arguments: JSON.stringify({ summary: 'done', issues: [] }) } }],
        }, null);
        send({}, 'tool_calls');
      }
      res.end('data: [DONE]\n\n');
    });
    await new Promise<void>((resolve) => llmServer.listen(0, '127.0.0.1', resolve));
    const ws = mkdtempSync(join(tmpdir(), 'crh-pi-mcp-ws-'));
    cleanups.push(async () => {
      llmServer.closeAllConnections();
      await new Promise<void>((resolve) => llmServer.close(() => resolve()));
      rmDirSafe(ws);
    });

    const res = await runPiReview({
      workspacePath: ws,
      diff: '--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-x\n+y\n',
      changedFiles: ['a.ts'],
      node: 'r1',
      mcpServers: [
        { name: 'broken', transport: 'stdio', command: '/no/such/mcp-bin', args: [], env: {}, toolAllowlist: null, timeoutSec: 5 },
        { name: 'rules', transport: 'stdio', command: process.execPath, args: [script], env: { DEMO_ENV: 'live' }, toolAllowlist: ['lookup_rule'], timeoutSec: 10 },
      ],
      provider: { name: 'p', apiBase: `http://127.0.0.1:${(llmServer.address() as AddressInfo).port}/v1`, apiKey: 'k', protocol: 'openai', model: 'm' },
      config: { ...PI_DEFAULTS, thinkingLevel: 'off', maxTurns: 5, timeoutSec: 30, useMemory: false },
    }, new AbortController().signal);

    expect(res.report.summary).toBe('done');
    expect(JSON.stringify(bodies[1])).toContain('RULE:check-null:live');
    expect(res.mcpToolStats).toEqual({ rules: { calls: 1, failures: 0 } });
  });

  it('records allowlist_enforced=1 when engine enforces allowlist natively', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'crh-mcp-audit-'));
    cleanups.push(() => rmDirSafe(dataDir));
    const db = openDatabase({ dataDir });
    cleanups.push(() => db.close());

    const repoId = Number(db.prepare("INSERT INTO repo (name, type, url) VALUES ('r', 'git', 'https://x/r.git')").run().lastInsertRowid);
    const taskId = Number(db.prepare("INSERT INTO task (repo_id, node, trigger, status) VALUES (?, 'abc', 'manual', 'running')").run(repoId).lastInsertRowid);
    const srvId = Number(db.prepare("INSERT INTO mcp_server (name, transport, config, tool_allowlist) VALUES ('s', 'stdio', '{}', '[\"a\"]')").run().lastInsertRowid);

    recordMcpInjection(db, taskId, [{ id: srvId, name: 's', transport: 'stdio', config: {}, toolAllowlist: ['a'], timeoutSec: 10 }], true);
    const audit = injectionAuditForTask(db, taskId);
    expect(audit.servers[0]).toMatchObject({ serverName: 's', allowlistEnforced: true });
  });
});

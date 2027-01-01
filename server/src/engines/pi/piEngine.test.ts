import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { once } from 'node:events';
import type Database from 'better-sqlite3';
import { requiredAccessFor } from '../../auth/permissions.js';
import { openDatabase } from '../../db/database.js';
import { SecretStore } from '../../crypto/secrets.js';
import { CredentialService } from '../../crypto/credentialService.js';
import { setRepoProviderPool } from '../../providers/pool.js';
import { ReportService } from '../../tasks/reportService.js';
import { TaskQueue } from '../../tasks/taskQueue.js';
import { MemoryStore } from '../../memory/store.js';
import { EngineExecutor } from '../executor.js';
import { bootstrapEngines, defaultEngineId } from '../registry.js';
import { buildEngineRoutes } from '../routes.js';
import { PI_DEFAULTS } from './piConfig.js';
import { runPiJob } from './piRunner.js';

let dir: string;
let db: Database.Database;
let app: FastifyInstance;
let server: Server;
let reports: ReportService;
let queue: TaskQueue;
let engine: number;
let provider: number;
let apiBase: string;
let requests: string[];
let mode: 'submit' | 'hang' | 'text' | '401' | 'recover' | '429' | 'quota' | 'no-key';
let authHeaders: Array<string | undefined>;
let started: Promise<void>;
/** Review returned for the n-th model request; falls back to the default review. */
let reviews: Record<number, object>;
let toolSteps: Array<{ name: string; args: object }>;
const DEFAULT_REVIEW = {
  summary: 'Reviewed',
  issues: [{ file: 'example.txt', startLine: 1, severity: 'high', category: 'bug', description: 'finding' }],
};
const key = 'pi-local-test-secret';

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'crh-pi-engine-'));
  db = openDatabase({ dataDir: dir });
  // Disable post-review secondary verifier in engine-level tests asserting exact Pi HTTP request counts.
  db.prepare(
    "INSERT INTO setting (key, value) VALUES ('review_verifier_config', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).run(JSON.stringify({ enabled: false }));
  const credentials = new CredentialService(db, new SecretStore(join(dir, 'keys')));
  bootstrapEngines(db);
  app = Fastify();
  buildEngineRoutes(db, credentials, { dataDir: dir }).register(app);
  reports = new ReportService(db);
  const executor = new EngineExecutor(db, credentials, { dataDir: dir });
  queue = new TaskQueue(db, executor.execute, 2, undefined, reports);
  const res = await app.inject({
    method: 'POST', url: '/api/engines', payload: { name: 'Pi test', kind: 'pi', config: { thinkingLevel: 'off' } },
  });
  engine = res.json().id;
  requests = [];
  authHeaders = [];
  mode = 'submit';
  reviews = {};
  toolSteps = [];
  let markStarted!: () => void;
  started = new Promise<void>((resolve) => { markStarted = resolve; });
  // A loopback OpenAI-compatible SSE endpoint. Use the real SDK and forked worker.
  server = createServer(async (req, res) => {
    let body = '';
    for await (const part of req) body += part.toString();
    requests.push(body);
    authHeaders.push(req.headers.authorization);
    markStarted();
    if (mode === 'hang') return;
    if (mode === 'recover' && requests.length === 1) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'overloaded' } }));
      return;
    }
    if (mode === '429' || mode === 'quota') {
      res.writeHead(429, { 'content-type': 'application/json', 'Retry-After': '7' });
      res.end(JSON.stringify({ error: { code: mode === 'quota' ? 'insufficient_quota' : 'rate_limit_exceeded', message: 'busy' } }));
      return;
    }
    if (mode === '401' || (mode !== 'no-key' && req.headers.authorization !== 'Bearer ' + key)) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'invalid api key ' + key } }));
      return;
    }
    const review = reviews[requests.length] ?? DEFAULT_REVIEW;
    const step = toolSteps[requests.length - 1] ?? { name: 'submit_review', args: review };
    const tool = { name: step.name, arguments: JSON.stringify(step.args) };
    const delta = mode === 'text' ? { role: 'assistant', content: 'No issues.' } : {
      role: 'assistant', tool_calls: [{ index: 0, id: 'call_' + requests.length, type: 'function', function: tool }],
    };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const choice of [{ delta, finish_reason: null },
      { delta: {}, finish_reason: mode === 'text' ? 'stop' : 'tool_calls' }]) {
      res.write('data: ' + JSON.stringify({
        id: 'chatcmpl-local', object: 'chat.completion.chunk', model: 'fixture', created: 1,
        choices: [{ index: 0, ...choice }], usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
      }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no local listener');
  apiBase = 'http://127.0.0.1:' + address.port + '/v1';
  const credential = credentials.store('local', 'llm', key);
  provider = Number(db.prepare(
    "INSERT INTO provider(name, model, protocol, api_base, credential_id) VALUES ('local','fixture','openai',?,?)"
  ).run(apiBase, credential).lastInsertRowid);
});

afterEach(async () => {
  server.closeAllConnections();
  server.close();
  await queue.idle();
  queue.stop();
  await app.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function repo(type: 'svn' | 'git', extraFiles: Record<string, string> = {}) {
  const source = join(dir, 'source');
  mkdirSync(source);
  writeFileSync(join(source, 'example.txt'), 'hello\n');
  for (const [name, content] of Object.entries(extraFiles)) {
    mkdirSync(dirname(join(source, name)), { recursive: true });
    writeFileSync(join(source, name), content);
  }
  let node: string;
  let url = pathToFileURL(source).href;
  if (type === 'git') {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: source, encoding: 'utf8' }).trim();
    git('init', '-b', 'main');
    git('add', '.');
    git('-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '-m', 'first');
    node = git('rev-parse', 'HEAD');
  } else {
    execFileSync('svnadmin', ['create', join(dir, 'svn')]);
    url = pathToFileURL(join(dir, 'svn')).href;
    execFileSync('svn', ['import', source, url, '-m', 'first', '--non-interactive']);
    node = '1';
  }
  const id = Number(db.prepare(
    "INSERT INTO repo (type,name,url,branch,engine_id) VALUES (?,'fixture',?,'main',?)"
  ).run(type, url, engine).lastInsertRowid);
  return { id, node };
}

describe('Pi engine through the hub', () => {
  it('validates config, preserves OCR default and probes a real tool call on synthetic data', async () => {
    const url = '/api/engines/' + engine;
    expect(requiredAccessFor('POST', url + '/test')).toBe('engine:edit');
    expect(defaultEngineId(db)).not.toBe(engine);
    expect((await app.inject(url + '/capabilities')).json()).toMatchObject({ ok: true, version: expect.any(String) });
    for (const config of [{ maxTurns: 0 }, { apiKey: key }, { useMemory: '1' }, { timeoutSec: 20 }, null]) {
      expect((await app.inject({ method: 'PUT', url, payload: { config } })).statusCode).toBe(400);
    }
    const custom = { maxTurns: 2500, maxChunks: 1200, maxPatchKiB: 65536, timeoutSec: 86400,
      contextWindow: 3000000, chunkKiB: 256 };
    expect((await app.inject({ method: 'PUT', url, payload: { config: custom } })).json().config).toMatchObject(custom);
    const updated = await app.inject({ method: 'PUT', url, payload: { config: { useMemory: false, instructions: 'private rules' } } });
    expect(updated.json()).toMatchObject({ config: { ...PI_DEFAULTS, useMemory: false, instructions: 'private rules' },
      capabilities: { mcp: 'config-inject', memoryInjection: 'none' } });
    const result = await app.inject({ method: 'POST', url: url + '/test', payload: { providerId: provider } });
    expect(result.json(), result.body).toMatchObject({ ok: true });
    expect(requests).toHaveLength(1);
    expect(requests[0]).not.toContain('private rules');
  });

  it.each(['git', 'svn'] as const)('publishes and rebuilds a %s report with memory, stats and a mixed model pool', async (type) => {
    const { id, node } = repo(type);
    const bedrock = Number(db.prepare(
      "INSERT INTO provider(name, model, protocol, api_base) VALUES ('bedrock','a','anthropic-bedrock','unused')"
    ).run().lastInsertRowid);
    const missingKey = Number(db.prepare(
      "INSERT INTO provider(name, model, protocol, api_base) VALUES ('missing-key','b','openai','unused')"
    ).run().lastInsertRowid);
    setRepoProviderPool(db, id, [bedrock, missingKey, provider]);
    new MemoryStore(db, dir).create({ repoId: id, kind: 'convention', title: 'example', body: 'memory-fixture-123' });
    const task = queue.enqueue(id, node, 'manual');
    await queue.idle();
    expect(queue.get(task.id), queue.get(task.id).error).toMatchObject({
      status: 'succeeded', engineId: engine, engineName: 'Pi test', providerId: provider,
      piStats: { turns: 1, toolCalls: 1, files: 1, inputTokens: 40, outputTokens: 10 },
    });
    expect(requests[0]).toContain('memory-fixture-123');
    expect(requests[0]).not.toContain(dir);
    expect(requests[0]).not.toContain(key);
    const report = reports.get(task.id)!;
    expect(report).toMatchObject({ issueCount: 1, engine: 'Pi test', summary: 'Reviewed' });
    const raw = readFileSync(report.rawPath, 'utf8');
    expect(raw).not.toContain(key);
    expect(raw).not.toContain('memory-fixture-123');
    expect(JSON.parse(raw)).toEqual({ summary: 'Reviewed', issues: [expect.objectContaining({ file: 'example.txt' })] });
    expect(reports.indexTaskReport(task.id, report.rawPath)?.issueCount).toBe(1);
    expect(reports.issues(task.id)[0].description).toBe('finding');
  });

  it('keeps custom rules while memory is disabled and does not read an ambient key', async () => {
    const { id, node } = repo('git');
    new MemoryStore(db, dir).create({ repoId: id, kind: 'convention', title: 'private', body: 'excluded-project-memory' });
    const config = { ...PI_DEFAULTS, useMemory: false, instructions: 'custom-rule-123' };
    db.prepare('UPDATE engine SET config = ? WHERE id = ?').run(JSON.stringify(config), engine);
    const task = queue.enqueue(id, node, 'manual');
    await queue.idle();
    expect(queue.get(task.id).status).toBe('succeeded');
    expect(requests[0]).not.toContain('excluded-project-memory');
    expect(requests[0]).toContain('custom-rule-123');
    db.prepare("UPDATE provider SET api_base = 'https://api.openai.com/v1', credential_id = NULL WHERE id = ?").run(provider);
    const next = queue.enqueue(id, node, 'manual');
    await queue.idle();
    expect(queue.get(next.id)).toMatchObject({ status: 'failed', error: expect.stringContaining('密钥') });
    expect(requests).toHaveLength(1);
  });

  it('allows a keyless local provider for Pi review and engine test without using ambient env keys', async () => {
    mode = 'no-key';
    const prevKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = 'ambient-must-not-be-used';
    try {
      db.prepare('UPDATE provider SET credential_id = NULL WHERE id = ?').run(provider);
      const testRes = await app.inject({
        method: 'POST',
        url: '/api/engines/' + engine + '/test',
        payload: { providerId: provider },
      });
      expect(testRes.json(), testRes.body).toMatchObject({ ok: true });

      const { id, node } = repo('git');
      const task = queue.enqueue(id, node, 'manual');
      await queue.idle();
      expect(queue.get(task.id), queue.get(task.id).error).toMatchObject({ status: 'succeeded' });
      expect(authHeaders.length).toBeGreaterThanOrEqual(2);
      for (const header of authHeaders) {
        expect(header).not.toBe('Bearer ambient-must-not-be-used');
      }
    } finally {
      if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevKey;
    }
  });

  it('respects an incompatible rule-specific pool and does not substitute the global provider or OCR', async () => {
    const { id, node } = repo('git');
    db.prepare('UPDATE repo SET engine_id = NULL WHERE id = ?').run(id);
    const rule = Number(db.prepare(
      'INSERT INTO monitor_rule (repo_id, engine_id, interval_seconds) VALUES (?, ?, 60)'
    ).run(id, engine).lastInsertRowid);
    const bedrock = Number(db.prepare(
      "INSERT INTO provider(name, model, protocol, api_base) VALUES ('bedrock','a','anthropic-bedrock','unused')"
    ).run().lastInsertRowid);
    setRepoProviderPool(db, id, [bedrock]);
    const task = queue.enqueue(id, node, 'auto', undefined, { monitorRuleId: rule });
    await queue.idle();
    expect(queue.get(task.id)).toMatchObject({
      status: 'failed', engineId: engine, error: expect.stringContaining('Pi 不支持'),
    });
    expect(requests).toHaveLength(0);
  });

  it('lets the hub retry a temporary service outage and publishes only the successful result', async () => {
    mode = 'recover';
    db.prepare("INSERT OR REPLACE INTO setting (key,value) VALUES ('review_auto_retries','1')").run();
    const { id, node } = repo('git');
    const task = queue.enqueue(id, node, 'manual');
    await queue.idle();
    expect(queue.get(task.id), queue.get(task.id).error).toMatchObject({ status: 'succeeded', providerId: provider });
    expect(requests).toHaveLength(2);
    expect(reports.get(task.id)?.issueCount).toBe(1);
  });

  it('returns file contents in the second Chat Completions request before accepting submission', async () => {
    toolSteps = [{ name: 'read_file', args: { path: 'example.txt' } }];
    writeFileSync(join(dir, 'example.txt'), 'unique-only-in-file\n');
    const reply = await runPiJob({
      workspacePath: dir, node: 'test',
      chunks: [{ diff: '--- a/example.txt\n+++ b/example.txt\n@@ -0,0 +1 @@\n+hello\n', changedFiles: ['example.txt'] }],
      provider: { name: 'local', apiBase, apiKey: key, protocol: 'openai', model: 'fixture' },
      config: { ...PI_DEFAULTS, maxTurns: 2 },
    }, undefined, () => {});
    expect(reply, reply.ok ? '' : reply.error).toMatchObject({ ok: true, result: { stats: { turns: 2, toolCalls: 2 } } });
    expect(requests).toHaveLength(2);
    expect(requests[0]).toContain('+1:hello');
    expect(requests[0]).not.toContain('unique-only-in-file');
    expect(requests[1]).toContain('1: unique-only-in-file');
    expect(JSON.parse(requests[1]).tools).toHaveLength(1);
  });

  it.each(['429', 'quota'] as const)('carries %s metadata through the real Pi worker', async (failure) => {
    mode = failure;
    const reply = await runPiJob({
      workspacePath: dir, node: 'test', chunks: [{ diff: '+first', changedFiles: ['example.txt'] }],
      provider: { name: 'local', apiBase, apiKey: key, protocol: 'openai', model: 'fixture' },
      config: { ...PI_DEFAULTS },
    }, undefined, () => {});
    expect(requests).toHaveLength(1);
    expect(reply).toMatchObject({
      ok: false,
      retryable: failure === '429',
      failure: failure === '429' ? { kind: 'rate-limit', retryAfterMs: 7000 } : { kind: 'quota-exhausted' },
    });
  });

  it('redacts the transmitted key when stored credentials have whitespace', async () => {
    mode = '401';
    const reply = await runPiJob({
      workspacePath: dir, node: 'test', chunks: [{ diff: '+first', changedFiles: ['example.txt'] }],
      provider: { name: 'local', apiBase, apiKey: '  ' + key + '  ', protocol: 'openai', model: 'fixture' },
      config: { ...PI_DEFAULTS },
    }, undefined, () => {});
    expect(requests).toHaveLength(1);
    expect(reply).toMatchObject({ ok: false, retryable: false, error: expect.stringContaining('[REDACTED]') });
    expect(JSON.stringify(reply)).not.toContain(key);
  });

  it('enforces timeout even if a worker never replies', async () => {
    mode = 'hang';
    const reply = await runPiJob({
      workspacePath: dir, node: 'test', chunks: [{ diff: '+first', changedFiles: ['example.txt'] }],
      provider: { name: 'local', apiBase, apiKey: key, protocol: 'openai', model: 'fixture' },
      config: { ...PI_DEFAULTS, timeoutSec: 0.1 },
    }, undefined, () => {});
    expect(reply).toMatchObject({ ok: false, error: 'Pi 评审超时', retryable: false });
  });

  it('cancels a running worker without publishing a report', async () => {
    mode = 'hang';
    const { id, node } = repo('git');
    const task = queue.enqueue(id, node, 'manual');
    await Promise.race([started, queue.idle().then(() => { throw new Error(queue.get(task.id).error); })]);
    expect(queue.cancel(task.id)).toBe(true);
    await queue.idle();
    expect(queue.get(task.id).status).toBe('cancelled');
    expect(existsSync(join(dir, 'reports', task.id + '.json'))).toBe(false);
  });

  it.each(['401', 'text'] as const)('rejects %s without publishing a false clean report or retrying', async (failure) => {
    mode = failure;
    db.prepare("INSERT OR REPLACE INTO setting (key,value) VALUES ('review_auto_retries','2')").run();
    const { id, node } = repo('git');
    const task = queue.enqueue(id, node, 'manual');
    await queue.idle();
    expect(queue.get(task.id).status).toBe('failed');
    expect(queue.get(task.id).error).not.toContain(key);
    expect(reports.get(task.id)).toBeNull();
    expect(requests.length).toBeGreaterThan(0);
    if (failure === '401') expect(requests).toHaveLength(1);
  });

  it('does not publish the first result when a later patch cannot submit a valid report', async () => {
    const result = await runPiJob({
      workspacePath: dir, node: 'test',
      chunks: [
        { diff: '+first', changedFiles: ['example.txt'] },
        { diff: '+second', changedFiles: ['different.txt'] },
      ],
      provider: { name: 'local', apiBase, apiKey: key, protocol: 'openai', model: 'fixture' },
      config: { ...PI_DEFAULTS, thinkingLevel: 'off', maxTurns: 2 },
    }, undefined, () => {});
    expect(result).toMatchObject({ ok: false, retryable: false });
    expect(requests).toHaveLength(2);
    expect(requests[1]).not.toContain('example.txt');
  });

  it('reviews every chunk under one turn budget and deduplicates findings', async () => {
    const job = {
      workspacePath: dir, node: 'test',
      chunks: [
        { diff: '--- a/example.txt\n+++ b/example.txt\n@@ -0,0 +1 @@\n+first\n', changedFiles: ['example.txt'] },
        { diff: '--- a/example.txt\n+++ b/example.txt\n@@ -1 +1 @@\n-hello\n+second\n', changedFiles: ['example.txt'] },
      ],
      provider: { name: 'local', apiBase, apiKey: key, protocol: 'openai' as const, model: 'fixture' },
      config: { ...PI_DEFAULTS, thinkingLevel: 'off' as const, maxTurns: 2 },
    };
    const result = await runPiJob(job, undefined, () => {});
    expect(result, result.ok ? '' : result.error).toMatchObject({ ok: true, result: {
      report: { issues: [expect.objectContaining({ file: 'example.txt', startLine: 1, description: 'finding' })] },
      stats: { turns: 2, files: 1, toolCalls: 2 },
    } });
    expect(requests).toHaveLength(2);
    job.config.tokenBudget = 50;
    const stopped = await runPiJob(job, undefined, () => {});
    expect(stopped).toMatchObject({ ok: false, error: expect.stringContaining('Token 预算'), stats: { turns: 1 } });
    expect(requests).toHaveLength(3);
    requests = [];
    job.config.maxTurns = 1;
    expect(await runPiJob(job, undefined, () => {})).toMatchObject({ ok: false, retryable: false });
    expect(requests).toHaveLength(0);
  });

  it('retains failed turn statistics and aggregates by model without exposing arguments', async () => {
    const { id, node } = repo('git');
    setConfig({ maxTurns: 2 });
    toolSteps = [
      { name: 'get_diff', args: {} },
      { name: 'submit_review', args: { summary: 'private evidence', issues: [{ file: 'wrong', description: 'bad' }] } },
    ];
    const task = queue.enqueue(id, node, 'manual');
    await queue.idle();
    const failed = queue.get(task.id);
    expect(failed).toMatchObject({ status: 'failed', piStats: {
      exhausted: true, turns: 2, maxTurns: 2, rejected: 1, toolCounts: { get_diff: 1, submit_review: 1 },
    } });
    expect(JSON.stringify(failed.piStats)).not.toContain('private evidence');
    expect(reports.get(task.id)).toBeNull();
    const url = '/api/engines/' + engine + '/pi-usage';
    expect(requiredAccessFor('GET', url)).toBe('engine:edit');
    expect((await app.inject(url + '?days=1')).statusCode).toBe(400);
    const result = await app.inject(url);
    expect(result.json()).toMatchObject({
      total: { succeeded: 0, failed: 1, min: null, max: null, exhausted: 1, rejected: 1, turns: 2 },
      models: [{ label: 'local · fixture', inputTokens: 80, outputTokens: 20 }],
    });
    expect(result.body).not.toContain(key);
    expect(result.body).not.toContain('private evidence');

    const add = db.prepare(`INSERT INTO task(repo_id, node, engine_id, provider_label, status, trigger, pi_stats, finished_at)
      VALUES (?, ?, ?, ?, 'succeeded', 'manual', ?, strftime('%Y-%m-%dT%H:%M:%fZ','now',?))`);
    for (let n = 1; n <= 21; n++) {
      add.run(id, String(n), engine, 'old model', JSON.stringify({ turns: n }), n === 21 ? '-9 days' : '-1 day');
    }
    expect((await app.inject(url + '?days=7')).json()).toMatchObject({
      total: { succeeded: 20, failed: 1, min: 1, max: 20, avg: 10.5, p95: 19, turns: 212 },
      models: [expect.objectContaining({ failed: 1 }), expect.objectContaining({ label: 'old model', succeeded: 20 })],
    });
    expect((await app.inject(url)).json().total.succeeded).toBe(21);
  });

  const setConfig = (config: object) =>
    db.prepare('UPDATE engine SET config = ? WHERE id = ?').run(JSON.stringify(config), engine);

  it('merges the same finding reported by two chunks with different severities', async () => {
    reviews = {
      1: { summary: 'first', issues: [{ file: 'example.txt', startLine: 1, severity: 'low', category: 'bug', description: 'finding' }] },
      2: { summary: 'second', issues: [{ file: 'example.txt', startLine: 1, severity: 'critical', description: 'FINDING', suggestion: 'fix it' }] },
    };
    const piece = (line: number, text: string) => ({
      diff: `--- a/example.txt\n+++ b/example.txt\n@@ -${line} +${line} @@\n-old\n+${text}\n`, changedFiles: ['example.txt'],
    });
    // Two chunks that both touch line 1, as happens when a file is split across chunks.
    const result = await runPiJob({
      workspacePath: dir, node: 'test', chunks: [piece(1, 'one'), piece(1, 'two')],
      provider: { name: 'local', apiBase, apiKey: key, protocol: 'openai', model: 'fixture' },
      config: { ...PI_DEFAULTS, thinkingLevel: 'off', maxTurns: 2 },
    }, undefined, () => {});
    expect(result, result.ok ? '' : result.error).toMatchObject({ ok: true, result: { report: { issues: [
      { file: 'example.txt', startLine: 1, severity: 'critical', category: 'bug', description: 'finding', suggestion: 'fix it' },
    ] } } });
  });

  it('keeps a skipped Git binary out of every tool reply even if it is readable text', async () => {
    setConfig({ ...PI_DEFAULTS, unreviewable: 'skip' });
    const { id, node } = repo('git', {
      '.gitattributes': '*.blob -diff\n',
      'asset.blob': 'fixture-marker ONLY_IN_SKIPPED_FILE\n',
      'visible.txt': 'fixture-marker public content\n',
    });
    toolSteps = [
      { name: 'read_file', args: { path: 'asset.blob' } },
      { name: 'search_code', args: { query: 'fixture-marker' } },
      { name: 'list_files', args: {} },
    ];
    const task = queue.enqueue(id, node, 'manual');
    await queue.idle();
    expect(queue.get(task.id), queue.get(task.id).error).toMatchObject({ status: 'succeeded', piStats: { files: 3 } });
    expect(reports.get(task.id)?.summary).toContain('asset.blob');
    expect(requests).toHaveLength(4);
    expect(requests.join('')).not.toContain('ONLY_IN_SKIPPED_FILE');
    const lastToolReply = (i: number) => JSON.parse(requests[i]).messages.at(-1).content;
    for (const turn of [2, 3]) {
      expect(lastToolReply(turn)).toContain('visible.txt');
      expect(lastToolReply(turn)).not.toContain('asset.blob');
    }
  });

  it('rejects a mixed report through the SDK and indexes only the corrected submission', async () => {
    const { id, node } = repo('git', { 'changed.txt': 'first\nsecond\n' });
    const valid = { file: 'changed.txt', startLine: 1, description: 'first issue' };
    const second = { file: 'changed.txt', startLine: 2, description: 'second issue' };
    reviews = {
      1: { summary: 'invalid', issues: [valid, { ...second, endLine: 1 }] },
      2: { summary: 'corrected', issues: [valid, second] },
    };
    const task = queue.enqueue(id, node, 'manual');
    await queue.idle();
    expect(queue.get(task.id), queue.get(task.id).error).toMatchObject({ status: 'succeeded', piStats: { turns: 2 } });
    expect(requests).toHaveLength(2);
    expect(JSON.parse(requests[1]).messages.at(-1).content).toContain('issues[1]');
    expect(reports.get(task.id)).toMatchObject({ summary: 'corrected', issueCount: 2 });
  });

  it('accepts a line-less issue for a deleted Git file through the SDK and re-indexes it', async () => {
    const { id } = repo('git');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: join(dir, 'source'), encoding: 'utf8' }).trim();
    git('rm', '-q', 'example.txt');
    git('-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '-m', 'remove file');
    const issue = { file: 'example.txt', description: 'This file was required' };
    reviews[1] = { summary: 'deleted', issues: [issue] };
    const task = queue.enqueue(id, git('rev-parse', 'HEAD'), 'manual');
    await queue.idle();
    expect(queue.get(task.id), queue.get(task.id).error).toMatchObject({ status: 'succeeded', piStats: { turns: 1 } });
    const report = reports.get(task.id)!;
    expect(JSON.parse(readFileSync(report.rawPath, 'utf8')).issues).toEqual([issue]);
    expect(reports.indexTaskReport(task.id, report.rawPath)?.issueCount).toBe(1);
    expect(reports.issues(task.id)[0].description).toBe(issue.description);
  });

  it('leaves a protected file out when the engine says so and names it in the summary', async () => {
    setConfig({ ...PI_DEFAULTS, unreviewable: 'skip' });
    const { id, node } = repo('git', { '.env': 'TOKEN=secret-value\n' });
    const task = queue.enqueue(id, node, 'manual');
    await queue.idle();
    expect(queue.get(task.id), queue.get(task.id).error).toMatchObject({ status: 'succeeded', piStats: { files: 1 } });
    const report = reports.get(task.id)!;
    expect(report).toMatchObject({ issueCount: 1 });
    expect(report.summary).toContain('.env');
    expect(requests[0]).not.toContain('TOKEN=secret-value');
    expect(readFileSync(report.rawPath, 'utf8')).not.toContain('TOKEN=secret-value');
  });

  it('fails the review when a protected file is committed and the engine keeps the default', async () => {
    const { id, node } = repo('git', { '.env': 'TOKEN=secret-value\n' });
    const task = queue.enqueue(id, node, 'manual');
    await queue.idle();
    expect(queue.get(task.id)).toMatchObject({ status: 'failed', error: expect.stringContaining('敏感文件') });
    expect(requests).toHaveLength(0);
  });

  it.each(['git', 'svn'] as const)('splits an oversized %s hunk by default and respects strict mode', async (type) => {
    setConfig({ ...PI_DEFAULTS, maxPatchKiB: 32 });
    const { id, node } = repo(type, { 'big.txt': Array.from({ length: 1600 }, (_, i) => `line ${i} ${'v'.repeat(40)}\n`).join('') });
    const limited = queue.enqueue(id, node, 'manual');
    await queue.idle();
    expect(queue.get(limited.id)).toMatchObject({ status: 'failed', error: expect.stringMatching(/32768|32 KiB/) });
    setConfig({ ...PI_DEFAULTS, chunkKiB: 32, maxChunks: 2 });
    const capped = queue.enqueue(id, node, 'manual');
    await queue.idle();
    expect(queue.get(capped.id)).toMatchObject({ status: 'failed', error: expect.stringContaining('超过 2 块') });
    setConfig({ ...PI_DEFAULTS, largeHunks: 'fail' });
    const plain = queue.enqueue(id, node, 'manual');
    await queue.idle();
    expect(queue.get(plain.id)).toMatchObject({ status: 'failed', error: expect.stringMatching(/单个补丁段超过/) });
    expect(requests).toHaveLength(0);

    setConfig({ ...PI_DEFAULTS });
    reviews = { 1: { summary: 'first piece', issues: [] }, 2: { summary: 'second piece', issues: [] } };
    const split = queue.enqueue(id, node, 'manual');
    await queue.idle();
    expect(queue.get(split.id), queue.get(split.id).error).toMatchObject({ status: 'succeeded', piStats: { files: 2, turns: 2 } });
    expect(requests).toHaveLength(2);
    expect(requests[0]).toContain('后一块开头');
    expect(requests[1]).toContain('前一块末尾');
    expect(reports.get(split.id)!.summary).toContain('second piece');
  });

  it('sends the declared reasoning settings in the tool test', async () => {
    setConfig({ ...PI_DEFAULTS, reasoning: 'supported', thinkingLevel: 'low' });
    const result = await app.inject({ method: 'POST', url: `/api/engines/${engine}/test`, payload: { providerId: provider } });
    expect(result.json(), result.body).toMatchObject({ ok: true });
    expect(requests.at(-1)).toContain('"reasoning_effort":"low"');
  });
});

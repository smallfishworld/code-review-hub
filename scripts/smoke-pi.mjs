#!/usr/bin/env node
/**
 * Pi engine smoke test.
 *
 * Drives a platform instance through everything that surrounds a Pi review,
 * against a scripted OpenAI-compatible model server on loopback, so it needs
 * no real model, API key or network access:
 *
 *   Pi 引擎配置与实测 → Git 与 SVN 手动评审及问题定位 → 通知 → 监控规则选引擎与自动命中
 *   → 切回 OCR → 超时与失败通知 → 服务重启恢复
 *
 *   node scripts/smoke-pi.mjs
 *
 * Needs git. The SVN review is skipped where svnadmin is not installed.
 *
 * Environment (same names as scripts/smoke.mjs):
 *   BASE_URL          platform base URL (default http://127.0.0.1:3000)
 *   SMOKE_DIR         parent for a unique scratch directory (default: system temp)
 *   ADMIN_PASSWORD    admin password to set/use (default: smoke-admin-123)
 *   SMOKE_TIMEOUT_MS  per-task wait (default 3 min)
 *   SMOKE_KEEP=1      keep the scratch dir
 *   SMOKE_SERVER_CMD / SMOKE_SERVER_CWD / SMOKE_DATA_DIR
 *                     own the server process to cover restart recovery;
 *                     without SMOKE_SERVER_CMD that phase is reported as skipped
 *
 * The "back to OCR" phase only checks which engine takes the new commit. OCR
 * is pointed at an unreachable provider, so the run never calls a real model.
 */

import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createWriteStream, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createSmokeScratch } from './smoke-scratch.mjs';

const BASE = (process.env.BASE_URL ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? 'smoke-admin-123';
const TIMEOUT_MS = Number(process.env.SMOKE_TIMEOUT_MS ?? 3 * 60_000);
const SCRATCH_RUN = createSmokeScratch(process.env.SMOKE_DIR, 'crp-smoke-pi-');
const SCRATCH = SCRATCH_RUN.path;
const KEEP = process.env.SMOKE_KEEP === '1';

const SERVER_CMD = process.env.SMOKE_SERVER_CMD ?? '';
const SERVER_CWD = process.env.SMOKE_SERVER_CWD ?? process.cwd();
const SERVER_DATA_DIR = process.env.SMOKE_DATA_DIR ?? '';
const SERVER_LOG = join(SCRATCH, 'server.log');

const ENGINE_NAME = 'pi-smoke';
const REPO_NAME = 'pi-smoke-git';
const PI_CONFIG = {
  language: '简体中文',
  thinkingLevel: 'off',
  maxTurns: 8,
  timeoutSec: 60,
  useMemory: false,
  instructions: '',
  reasoning: 'supported',
  contextWindow: 8192,
  unreviewable: 'skip',
  largeHunks: 'split',
  maxTokensField: 'max_tokens',
};
const sameConfig = (saved) => Object.entries(PI_CONFIG).every(([key, value]) => saved?.[key] === value);

let password = ADMIN_PASSWORD;
let token = null;
const results = [];

function log(step, detail = '') {
  console.log(`\n=== ${step}${detail ? ` — ${detail}` : ''}`);
}
function ok(name, detail = '') {
  results.push({ name, ok: true, detail });
  console.log(`  ✓ ${name}${detail ? ` — ${detail}` : ''}`);
}
function fail(name, detail = '') {
  results.push({ name, ok: false, detail });
  console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
}
/** Record a check and return whether it held, so a phase can stop early. */
function check(name, held, detail = '') {
  if (held) ok(name, detail);
  else fail(name, detail);
  return held;
}

async function api(method, path, body) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  if (!res.ok) {
    const message =
      parsed && typeof parsed === 'object' && parsed.message
        ? parsed.message
        : `HTTP ${res.status} ${text.slice(0, 200)}`;
    const err = new Error(message);
    err.status = res.status;
    err.body = parsed;
    throw err;
  }
  return parsed;
}

/** Create or update a named provider, engine or channel. */
async function upsert(collection, payload) {
  const existing = (await api('GET', `/api/${collection}`)).find((item) => item.name === payload.name);
  return existing
    ? api('PUT', `/api/${collection}/${existing.id}`, payload)
    : api('POST', `/api/${collection}`, payload);
}

function sh(cmd, args, cwd) {
  return execFileSync(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
}

function makeGitRepo() {
  const dir = join(SCRATCH, 'git-origin');
  mkdirSync(dir, { recursive: true });
  sh('git', ['init', '-b', 'main', dir]);
  sh('git', ['config', 'user.email', 'smoke@example.com'], dir);
  sh('git', ['config', 'user.name', 'smoke'], dir);
  const repo = { dir, lines: ['export const add = (a, b) => a + b;', 'export const sub = (a, b) => a - b;'] };
  commit(repo, 'init');
  return repo;
}

/** Append one line to the only file: the new line is the last line of the file. */
function commit(repo, message) {
  if (message !== 'init') repo.lines.push(`export const line${repo.lines.length + 1} = ${repo.lines.length + 1};`);
  writeFileSync(join(repo.dir, 'app.js'), `${repo.lines.join('\n')}\n`);
  sh('git', ['add', '.'], repo.dir);
  sh('git', ['commit', '-q', '-m', message], repo.dir);
  return { sha: sh('git', ['rev-parse', 'HEAD'], repo.dir).trim(), line: repo.lines.length };
}

const SVN = ['--non-interactive', '--no-auth-cache'];

/** A two-revision SVN repository, or null where svnadmin is not installed. */
function makeSvnRepo() {
  const repoDir = join(SCRATCH, 'svn-repo');
  const wcDir = join(SCRATCH, 'svn-wc');
  try {
    sh('svnadmin', ['create', repoDir]);
  } catch {
    return null;
  }
  const url = 'file:///' + repoDir.replaceAll('\\', '/');
  sh('svn', ['checkout', ...SVN, url, wcDir]);
  writeFileSync(join(wcDir, 'app.js'), 'export const add = (a, b) => a + b;\nexport const sub = (a, b) => a - b;\n');
  sh('svn', ['add', 'app.js'], wcDir);
  sh('svn', ['commit', ...SVN, '-m', 'init', '--username', 'smoke'], wcDir);
  writeFileSync(join(wcDir, 'app.js'), 'export const add = (a, b) => a + b;\nexport const sub = (a, b) => a - b;\nexport const mul = (a, b) => a * b;\n');
  sh('svn', ['commit', ...SVN, '-m', 'feat: multiply', '--username', 'smoke'], wcDir);
  return { url };
}

// --- scripted model server ---------------------------------------------------

const USAGE = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 };

const textOf = (content) =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((part) => part.text ?? '').join('\n')
      : '';

/** One Chat Completions answer: a tool call, or plain text. */
function writeCompletion(res, body, answer) {
  const toolCall = answer.name
    ? { id: answer.id, type: 'function', function: { name: answer.name, arguments: JSON.stringify(answer.args) } }
    : undefined;
  const message = toolCall ? { role: 'assistant', content: null, tool_calls: [toolCall] } : { role: 'assistant', content: answer.text };
  if (!body.stream) {
    const completion = { id: 'chatcmpl-smoke', object: 'chat.completion', created: 1, model: body.model, choices: [{ index: 0, message, finish_reason: toolCall ? 'tool_calls' : 'stop' }], usage: USAGE };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(completion));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const send = (delta, finishReason, usage) =>
    res.write(`data: ${JSON.stringify({
      id: 'chatcmpl-smoke', object: 'chat.completion.chunk', created: 1, model: body.model,
      choices: [{ index: 0, delta, finish_reason: finishReason }], ...(usage ? { usage } : {}),
    })}\n\n`);
  if (toolCall) {
    send({ role: 'assistant', tool_calls: [{ index: 0, ...toolCall }] }, null);
    send({}, 'tool_calls', USAGE);
  } else {
    send({ role: 'assistant', content: '' }, null);
    send({ content: answer.text }, null);
    send({}, 'stop', USAGE);
  }
  res.end('data: [DONE]\n\n');
}

/**
 * Plays a review by the number of assistant turns so far: get_diff, then a
 * plain-text answer (the platform asks again for the submission), then a
 * finding on the first added line of the numbered diff. A prompt that mentions
 * "anchor-check" gets a finding outside the patch first, which the platform
 * rejects. Model "smoke-stubborn" only ever answers in plain text, and a
 * prompt that mentions "smoke-hold" is left unanswered until release().
 */
function startModelServer() {
  const requests = [];
  const held = new Set();
  const server = createServer(async (req, res) => {
    if (!req.url.endsWith('/chat/completions')) {
      res.writeHead(404).end('not found');
      return;
    }
    const chunks = [];
    for await (const part of req) chunks.push(part);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const messages = body.messages ?? [];
    const toolResults = messages.filter((item) => item.role === 'tool').map((item) => textOf(item.content));
    requests.push({
      model: body.model,
      authorization: req.headers.authorization,
      maxTokens: body.max_tokens ?? body.max_completion_tokens,
      reasoningEffort: body.reasoning_effort,
      toolResults,
    });
    const prompt = textOf(messages.find((item) => item.role === 'user')?.content);
    if (prompt.includes('smoke-hold')) {
      held.add(res);
      res.on('close', () => held.delete(res));
      return;
    }
    const step = messages.filter((item) => item.role === 'assistant').length;
    if (body.model === 'smoke-stubborn' || step === 1) return writeCompletion(res, body, { text: '看起来没有问题。' });
    if (step === 0) return writeCompletion(res, body, { name: 'get_diff', args: {}, id: `call_${step}` });
    // The finding points at the first added line get_diff returned, in the
    // first changed file the prompt names.
    let line = 1;
    for (const text of toolResults) {
      const found = text.match(/^\+(\d+):/m);
      if (found) line = Number(found[1]);
    }
    const file = prompt.match(/变更文件：\n([^\n]+)/)?.[1] ?? 'app.js';
    if (step === 2 && prompt.includes('anchor-check')) line = 999_999;
    return writeCompletion(res, body, {
      name: 'submit_review',
      id: `call_${step}`,
      args: {
        summary: `smoke review of ${file} line ${line}`,
        issues: [{ file, startLine: line, severity: 'medium', category: 'bug', description: `Finding on line ${line}` }],
      },
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        requests,
        url: `http://127.0.0.1:${server.address().port}`,
        heldCount: () => held.size,
        release: () => {
          for (const res of held) res.destroy();
          held.clear();
        },
        close: () =>
          new Promise((done) => {
            server.closeAllConnections();
            server.close(() => done());
          }),
      });
    });
  });
}

function startWebhook() {
  const received = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      received.push({ path: req.url, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        received,
        url: `http://127.0.0.1:${server.address().port}/hook`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

// --- server process management (restart recovery) ---------------------------

let serverProc = null;
let serverExit = null;

function startServerProcess() {
  const port = String(new URL(BASE).port || 80);
  const out = createWriteStream(SERVER_LOG, { flags: 'a' });
  const child = spawn(SERVER_CMD, {
    shell: true,
    cwd: SERVER_CWD,
    detached: process.platform !== 'win32',
    env: { ...process.env, PORT: port, HOST: '127.0.0.1', DATA_DIR: SERVER_DATA_DIR, INIT_ADMIN_PASSWORD: ADMIN_PASSWORD },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.pipe(out);
  child.stderr.pipe(out);
  child.on('exit', (code, signal) => {
    serverExit = { code, signal };
  });
  return child;
}

async function waitForHealth(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (serverExit) {
      let tail = '';
      try {
        tail = readFileSync(SERVER_LOG, 'utf8').slice(-1500);
      } catch {
        /* no log yet */
      }
      throw new Error(`server exited (code=${serverExit.code}) before becoming healthy:\n${tail}`);
    }
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`server did not become healthy within ${timeoutMs}ms`);
}

async function startServer() {
  serverExit = null;
  serverProc = startServerProcess();
  await waitForHealth(90_000);
}

async function stopServer() {
  const child = serverProc;
  if (!child) return;
  serverProc = null;
  await new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (!done) {
        done = true;
        resolve();
      }
    };
    child.once('exit', finish);
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    } else {
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        child.kill();
      }
    }
    setTimeout(finish, 15_000);
  });
}

/**
 * A server started with INIT_ADMIN_PASSWORD admits that password once and
 * then requires a change, so a reused data dir may hold either value.
 */
async function login() {
  let res;
  try {
    res = await api('POST', '/api/auth/login', { username: 'admin', password });
  } catch {
    password = `${ADMIN_PASSWORD}-smoke`;
    res = await api('POST', '/api/auth/login', { username: 'admin', password });
  }
  token = res.token;
  if (res.user.mustChangePassword) {
    password = `${ADMIN_PASSWORD}-smoke`;
    await api('POST', '/api/auth/password', { currentPassword: ADMIN_PASSWORD, password });
  }
}

// --- waits -------------------------------------------------------------------

const finished = (task) => ['succeeded', 'failed', 'cancelled'].includes(task.status);

async function waitForTask(taskId, limitMs = TIMEOUT_MS) {
  const deadline = Date.now() + limitMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await api('GET', `/api/tasks/${taskId}`);
    if (finished(last)) return last;
    await new Promise((r) => setTimeout(r, 500));
  }
  return last;
}

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function main() {
  console.log(`platform: ${BASE}`);
  console.log(`scratch:  ${SCRATCH}`);

  if (SERVER_CMD) {
    if (!SERVER_DATA_DIR) throw new Error('SMOKE_SERVER_CMD requires SMOKE_DATA_DIR');
    await startServer();
    console.log(`server:   started by smoke (${SERVER_CMD}), log ${SERVER_LOG}`);
  }

  // 1. health + auth --------------------------------------------------------
  log('1/9 启动检查');
  const health = await api('GET', '/api/health');
  ok('服务健康', health.status);
  if (!(await api('GET', '/api/auth/status')).loginRequired) {
    // Auth disabled: setting a password is what turns it on.
    await api('POST', '/api/auth/password', { password: ADMIN_PASSWORD });
    ok('首次设置管理员口令');
  }
  await login();
  ok('管理员登录');

  // 2. model, provider and engine -------------------------------------------
  log('2/9 模拟模型、Provider 与 Pi 引擎');
  const model = await startModelServer();
  const provider = await upsert('providers', {
    name: 'pi-smoke-model',
    apiBase: `${model.url}/v1`,
    model: 'smoke-model',
    protocol: 'openai',
    apiKey: 'smoke-key',
  });
  const stubborn = await upsert('providers', {
    name: 'pi-smoke-stubborn',
    apiBase: `${model.url}/v1`,
    model: 'smoke-stubborn',
    protocol: 'openai',
    apiKey: 'smoke-key',
  });
  const engine = await upsert('engines', { name: ENGINE_NAME, kind: 'pi', config: PI_CONFIG });
  const saved = (await api('GET', '/api/engines')).find((item) => item.id === engine.id)?.config;
  check('引擎配置连同上下文窗口等新字段保存', sameConfig(saved), JSON.stringify(saved));

  const test = await api('POST', `/api/engines/${engine.id}/test`, { providerId: provider.id });
  check('实测工具调用通过', test.ok, test.ok ? `SDK ${test.version}` : test.error);
  const wire = model.requests[0] ?? {};
  check(
    '实测请求携带密钥、输出上限与思考声明',
    wire.authorization === 'Bearer smoke-key' && Number.isInteger(wire.maxTokens) && wire.reasoningEffort === 'none',
    `authorization=${wire.authorization} max_tokens=${wire.maxTokens} reasoning_effort=${wire.reasoningEffort}`
  );

  // 3. manual review and report location ------------------------------------
  log('3/9 Git 手动评审与报告');
  const git = makeGitRepo();
  const repo = await upsert('repos', {
    type: 'git',
    name: REPO_NAME,
    url: git.dir,
    branch: 'main',
    engineId: engine.id,
    providerIds: [provider.id],
    reviewConcurrency: 1,
  });
  ok('Git 仓库已保存并选择 Pi 引擎', `#${repo.id}`);

  /** The repository update replaces the whole record, so send every field. */
  const setRepo = (changes) =>
    api('PUT', `/api/repos/${repo.id}`, { type: 'git', name: REPO_NAME, url: git.dir, branch: 'main', reviewConcurrency: 1, ...changes });
  /** Queue a review of one commit; it is returned settled unless `wait` is false. */
  const review = async (node, wait = true) => {
    const { task } = await api('POST', `/api/repos/${repo.id}/review`, { node: node.sha });
    return wait ? waitForTask(task.id) : task;
  };
  const issueLine = async (task) => (await api('GET', `/api/tasks/${task.id}/report`)).issues[0]?.line;
  /** Review a commit with Pi and check that its finding lands on the added line. */
  const piReview = async (node, label) => {
    const task = await review(node);
    if (!check(label, task.status === 'succeeded', task.status === 'succeeded' ? `#${task.id}` : `${task.status}: ${task.error ?? task.engineSelectionError ?? ''}`)) {
      return null;
    }
    const line = await issueLine(task);
    check(`${label}：问题落在补丁行号`, line === node.line, `报告第 ${line} 行，补丁新增第 ${node.line} 行`);
    return task;
  };

  const first = commit(git, 'feat: multiply');
  const manual = await piReview(first, '手动评审完成');
  if (manual) {
    const stats = manual.piStats ?? {};
    check('执行统计记录轮数与工具调用', stats.turns === 3 && stats.toolCalls === 2, JSON.stringify(stats));
  }

  await piReview(commit(git, 'fix: anchor-check'), '先指向补丁外、再重新提交的评审完成');
  check('指向补丁外的提交被退回', model.requests.some((request) => request.toolResults.some((text) => text.includes('Review rejected'))));

  // A task queued before the repository changes engine keeps the engine it was queued with.
  const held = await review(commit(git, 'feat: smoke-hold'), false);
  await waitFor(() => model.heldCount() > 0, 30_000, 'the held review to reach the model');
  const queued = commit(git, 'feat: queued before the switch');
  const queuedTask = await review(queued, false);
  await setRepo({ engineId: null });
  await api('POST', `/api/tasks/${held.id}/cancel`);
  const kept = await waitForTask(queuedTask.id);
  check(
    '切换前入队的任务保留 Pi 引擎',
    queuedTask.status === 'queued' && kept.status === 'succeeded' && kept.engineId === engine.id && (await issueLine(kept)) === queued.line,
    `${queuedTask.status} → ${kept.status} / ${kept.engineName}`
  );
  await setRepo({ engineId: engine.id });

  // 4. SVN review ------------------------------------------------------------
  log('4/9 SVN 评审');
  const svn = makeSvnRepo();
  if (!svn) {
    ok('跳过 SVN 评审', '未安装 svnadmin');
  } else {
    const svnRepo = await upsert('repos', { type: 'svn', name: 'pi-smoke-svn', url: svn.url, engineId: engine.id, providerIds: [provider.id] });
    const { task } = await api('POST', `/api/repos/${svnRepo.id}/review`, { node: '2' });
    const svnTask = await waitForTask(task.id);
    if (check('SVN 评审完成', svnTask.status === 'succeeded', svnTask.status === 'succeeded' ? `#${svnTask.id} r2` : `${svnTask.status}: ${svnTask.error ?? ''}`)) {
      const line = (await api('GET', `/api/tasks/${svnTask.id}/report`)).issues[0]?.line;
      check('SVN 评审：问题落在补丁行号', line === 3, `报告第 ${line} 行，补丁新增第 3 行`);
    }
  }

  // 5. notification ----------------------------------------------------------
  log('5/9 通知');
  const webhook = await startWebhook();
  const channel = await upsert('notifications/channels', {
    type: 'chat',
    name: 'pi-smoke-bot',
    webhookUrl: webhook.url,
    template: '【代码评审】{{repo}} {{node}} {{status}}\n摘要：{{summary}}',
    enabled: true,
  });
  await api('POST', `/api/notifications/channels/${channel.id}/enable`);
  await api('PUT', '/api/notifications/trigger', { trigger: 'all' });
  webhook.received.length = 0;
  await piReview(commit(git, 'feat: modulo'), '再次手动评审完成');
  try {
    await waitFor(() => webhook.received.some((item) => item.body.includes(REPO_NAME)), 30_000, 'the review notification');
    ok('评审完成后通知送达', `${webhook.received.length} 条`);
  } catch (err) {
    fail('评审完成后通知送达', err.message);
  }

  // 6. monitor rule and automatic hits ---------------------------------------
  log('6/9 监控规则与自动命中');
  const setRule = (engineId) =>
    api('PUT', `/api/monitor/rules/${repo.id}`, { intervalSeconds: 60, authorWhitelist: ['smoke'], pathPrefixes: [], backtrackNodes: 0, engineId });
  /** Poll once and return the task the monitor created for the node, settled. */
  const polled = async (node, limitMs = TIMEOUT_MS) => {
    await api('POST', `/api/monitor/rules/${repo.id}/poll`);
    const found = (await api('GET', `/api/tasks?repoId=${repo.id}&node=${encodeURIComponent(node.sha)}`)).items[0];
    return found ? waitForTask(found.id, limitMs) : null;
  };
  const usedPi = (task) => task?.status === 'succeeded' && task.trigger === 'auto' && task.engineId === engine.id;

  await setRule(engine.id);
  await api('POST', `/api/monitor/rules/${repo.id}/enable`);
  ok('监控规则已启用并选择 Pi 引擎');

  const ruleHit = commit(git, 'feat: square');
  const byRule = await polled(ruleHit);
  check('规则选 Pi：新提交自动命中并由 Pi 评审', usedPi(byRule) && (await issueLine(byRule)) === ruleHit.line, `${byRule?.status} / ${byRule?.engineName}`);

  await setRule(null);
  const repoHit = commit(git, 'feat: cube');
  const byRepo = await polled(repoHit);
  check('规则改为继承后沿用仓库的 Pi 引擎', usedPi(byRepo) && (await issueLine(byRepo)) === repoHit.line, `${byRepo?.status} / ${byRepo?.engineName}`);

  // 7. back to OCR -----------------------------------------------------------
  log('7/9 切回 OCR');
  const engines = await api('GET', '/api/engines');
  const ocrEngine = engines.find((item) => item.kind === 'ocr');
  const previousDefault = (await api('GET', '/api/providers')).find((item) => item.isDefault)?.id ?? null;
  // Without a provider OCR falls back to the account's own model config. An
  // unreachable one keeps this run off any real endpoint.
  const sink = await upsert('providers', {
    name: 'pi-smoke-ocr-sink',
    apiBase: 'http://127.0.0.1:9',
    model: 'smoke-model',
    protocol: 'openai',
    apiKey: 'dummy',
  });
  await api('POST', `/api/providers/${sink.id}/default`);
  await setRepo({ engineId: null, providerIds: null });

  const ocrHit = commit(git, 'feat: negate');
  const before = model.requests.length;
  const ocrTask = await polled(ocrHit, 60_000);
  // OCR is not what this phase measures: stop it if it is still running.
  if (!finished(ocrTask)) await api('POST', `/api/tasks/${ocrTask.id}/cancel`);
  check('切回 OCR：新提交由全局默认引擎接手', ocrTask.engineId === ocrEngine?.id && ocrTask.engineId !== engine.id, `${ocrTask.engineName}，任务状态 ${ocrTask.status}：${ocrTask.error ?? ''}`);
  check('切回后不再调用 Pi 的模型', model.requests.length === before, `${before} → ${model.requests.length} 次请求`);

  await api('DELETE', `/api/providers/${sink.id}`);
  if (previousDefault) await api('POST', `/api/providers/${previousDefault}/default`);
  await setRepo({ engineId: engine.id, providerIds: [provider.id] });

  // 8. timeout and failure notification --------------------------------------
  log('8/9 超时与失败通知');
  const slow = await upsert('engines', { name: 'pi-smoke-slow', kind: 'pi', config: { ...PI_CONFIG, timeoutSec: 30 } });
  await setRepo({ engineId: slow.id });
  const slowTask = await review(commit(git, 'feat: smoke-hold'), false);
  const timedOut = await waitForTask(slowTask.id);
  check('超过引擎时限的评审明确失败', timedOut.status === 'failed' && /超时|timed out/i.test(timedOut.error ?? ''), `${timedOut.status}: ${timedOut.error ?? ''}`);
  await waitFor(() => model.heldCount() === 0, 30_000, 'the timed-out worker to close its connection');
  await setRepo({ engineId: engine.id });

  await api('PUT', '/api/notifications/trigger', { trigger: 'failed_only' });
  await setRepo({ providerIds: [stubborn.id] });
  webhook.received.length = 0;
  const stuck = await review(commit(git, 'chore: stubborn'));
  check('模型一直不提交时任务明确失败', stuck.status === 'failed' && /did not submit a valid review/.test(stuck.error ?? ''), `${stuck.status}: ${stuck.error ?? ''}`);
  try {
    await waitFor(() => webhook.received.length > 0, 30_000, 'the failure notification');
    ok('失败通知已投递', `${webhook.received.length} 条`);
  } catch (err) {
    fail('失败通知已投递', err.message);
  }
  await setRepo({ providerIds: [provider.id] });
  await api('PUT', '/api/notifications/trigger', { trigger: 'all' });

  // 9. service restart recovery ----------------------------------------------
  log('9/9 服务重启恢复');
  if (!SERVER_CMD) {
    ok('跳过服务重启恢复', '未设置 SMOKE_SERVER_CMD');
  } else {
    // One review is in progress and one waits in the queue when the service stops.
    const inFlight = await review(commit(git, 'feat: smoke-hold'), false);
    await waitFor(() => model.heldCount() > 0, 30_000, 'the held review to reach the model');
    const waitingNode = commit(git, 'feat: after restart');
    const waiting = await review(waitingNode, false);
    check('并发为 1 时后提交的任务先排队', waiting.status === 'queued', waiting.status);

    await stopServer();
    model.release();
    await startServer();
    ok('服务已重启', SERVER_CMD);
    // Sessions are in-memory: the old token is gone, log in again.
    await login();
    ok('重启后重新登录');

    const interrupted = await api('GET', `/api/tasks/${inFlight.id}`);
    check('重启时运行中的任务标记失败', interrupted.status === 'failed' && /service restarted/.test(interrupted.error ?? ''), `${interrupted.status}: ${interrupted.error ?? ''}`);
    const resumed = await waitForTask(waiting.id);
    check('排队任务在重启后继续评审', resumed.status === 'succeeded' && resumed.engineId === engine.id && (await issueLine(resumed)) === waitingNode.line, `${resumed.status}: ${resumed.error ?? ''}`);
    check('重启后 Pi 引擎的模型请求恢复正常', model.heldCount() === 0);

    const persisted = (await api('GET', '/api/engines')).find((item) => item.id === engine.id)?.config;
    check('引擎配置持久化', sameConfig(persisted), `contextWindow=${persisted?.contextWindow}`);
    if (manual) {
      const report = await api('GET', `/api/tasks/${manual.id}/report`);
      ok('历史报告仍可读取', `${report.report.issueCount} 条问题`);
    }

    const afterRestart = commit(git, 'feat: after restart poll');
    const polledAgain = await polled(afterRestart);
    check('重启后监控继续用 Pi 评审新提交', usedPi(polledAgain) && (await issueLine(polledAgain)) === afterRestart.line, `${polledAgain?.status} / ${polledAgain?.engineName}`);
  }

  await webhook.close();
  await model.close();
  await stopServer();
}

main()
  .catch(async (err) => {
    console.error('\nSMOKE FAILED:', err.message);
    results.push({ name: 'smoke run', ok: false, detail: err.message });
    try {
      await stopServer();
    } catch {
      /* best effort */
    }
  })
  .finally(() => {
    const failed = results.filter((r) => !r.ok);
    console.log('\n================ SUMMARY ================');
    console.log(`passed: ${results.filter((r) => r.ok).length}  failed: ${failed.length}`);
    for (const f of failed) console.log(`  FAILED: ${f.name} — ${f.detail}`);
    try {
      SCRATCH_RUN.cleanup(KEEP);
    } catch {
      // Windows may hold handles briefly; leaving this run's dir is harmless.
    }
    process.exit(failed.length === 0 ? 0 : 1);
  });

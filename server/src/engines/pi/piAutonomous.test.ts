import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PI_DEFAULTS, parsePiConfig } from './piConfig.js';
import { foldOldToolResults } from './piCompaction.js';
import { indexPiDiff, splitPiDiff } from './piDiff.js';
import { resolveModelCapabilities } from './piModelCatalog.js';
import { runPiReview } from './piRuntime.js';
import { createPiToolSession, extractFallbackReport } from './piTools.js';
import { readPiTrace } from './piTrace.js';

interface ScriptStep {
  status?: number;
  headers?: Record<string, string>;
  tool?: { name: string; args: object };
  text?: string;
  finishReason?: 'stop' | 'length' | 'tool_calls';
  usage?: { prompt: number; completion: number };
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
});

async function startScriptedServer(steps: ScriptStep[]) {
  const bodies: Record<string, unknown>[] = [];
  let index = 0;
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const part of req) chunks.push(part);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
    bodies.push(body);
    const step = steps[Math.min(index, steps.length - 1)];
    index += 1;
    if (step.status && step.status >= 400) {
      res.writeHead(step.status, { 'content-type': 'application/json', ...(step.headers ?? {}) });
      res.end(JSON.stringify({ error: { message: `HTTP ${step.status} simulated failure` } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta: object, finish: string | null, usage?: object) =>
      res.write(`data: ${JSON.stringify({
        id: `chatcmpl-${index}`,
        object: 'chat.completion.chunk',
        model: 'fixture',
        created: 1,
        choices: [{ index: 0, delta, finish_reason: finish }],
        ...(usage ? { usage } : {}),
      })}\n\n`);
    const usage = {
      prompt_tokens: step.usage?.prompt ?? 200,
      completion_tokens: step.usage?.completion ?? 50,
      total_tokens: (step.usage?.prompt ?? 200) + (step.usage?.completion ?? 50),
    };
    if (step.tool) {
      const args = JSON.stringify(step.tool.args);
      send({
        role: 'assistant',
        tool_calls: [{ index: 0, id: `call_${index}`, type: 'function', function: { name: step.tool.name, arguments: args } }],
      }, null);
      send({}, step.finishReason ?? 'tool_calls', usage);
    } else {
      send({ role: 'assistant', content: step.text ?? '' }, null);
      send({}, step.finishReason ?? 'stop', usage);
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const workspace = mkdtempSync(join(tmpdir(), 'crh-pi-auto-'));
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(workspace, { recursive: true, force: true });
  });
  return { bodies, workspace, apiBase: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` };
}

describe('Pi V2 model capabilities & config', () => {
  it('resolves model capabilities with Provider > Engine > Catalog > Default precedence', () => {
    const providerWins = resolveModelCapabilities(
      { model: 'custom-local', protocol: 'openai', contextWindow: 65536, maxOutputTokens: 24576, reasoning: 'supported', maxTokensField: 'max_tokens' },
      { contextWindow: 32768, maxOutputTokens: 4096, reasoning: 'none', maxTokensField: 'default' }
    );
    expect(providerWins).toMatchObject({
      contextWindow: 65536,
      maxOutputTokens: 24576,
      reasoning: true,
      maxTokensField: 'max_tokens',
      source: 'provider',
    });

    const reasoningDefault = resolveModelCapabilities({ model: 'deepseek-r1-distill', protocol: 'openai' });
    expect(reasoningDefault.reasoning).toBe(true);
    expect(reasoningDefault.maxOutputTokens).toBeGreaterThanOrEqual(32_768);
  });

  it('allows maxTurns = 0 in autonomous mode but rejects it in legacy-chunk mode', () => {
    expect(parsePiConfig({ mode: 'autonomous', maxTurns: 0 }).maxTurns).toBe(0);
    expect(() => parsePiConfig({ mode: 'legacy-chunk', maxTurns: 0 })).toThrow();
    expect(parsePiConfig({ maxOutputTokens: 32768 }).maxOutputTokens).toBe(32768);
    expect(() => parsePiConfig({ maxOutputTokens: 100 })).toThrow();
  });
});

describe('Pi V2 Stage A stability fixes', () => {
  it('recovers after two stopReason=length responses without tool calls (#138 scenario)', async () => {
    const mock = await startScriptedServer([
      { text: '正在分析连接超时逻辑…', finishReason: 'length' },
      { text: '继续分析异常路径…', finishReason: 'length' },
      { tool: { name: 'submit_review', args: { summary: '检查完成，无严重缺陷', issues: [] } } },
    ]);
    writeFileSync(join(mock.workspace, 'a.ts'), 'export const x = 1;\n');
    const diff = '--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-export const x = 0;\n+export const x = 1;\n';
    const tracePath = join(mock.workspace, 'trace.jsonl');
    const result = await runPiReview({
      workspacePath: mock.workspace,
      diff,
      changedFiles: ['a.ts'],
      tracePath,
      node: 'r100',
      provider: { name: 'p', apiBase: mock.apiBase, apiKey: 'secret-api-key-123', protocol: 'openai', model: 'reasoning-x' },
      config: { ...PI_DEFAULTS, thinkingLevel: 'off', maxTurns: 10, timeoutSec: 30, useMemory: false },
    }, new AbortController().signal);

    expect(result.report.summary).toBe('检查完成，无严重缺陷');
    expect(result.stats.truncated).toBe(2);
    expect(result.stats.finalStopReason).toBe('submitted');
    expect(mock.bodies).toHaveLength(3);
    const trace = readPiTrace(tracePath);
    expect(trace.some((e) => e.kind === 'truncation')).toBe(true);
    expect(JSON.stringify(trace)).not.toContain('secret-api-key-123');
  });

  it('accepts a valid fenced JSON report in plain text as fallback', async () => {
    expect(extractFallbackReport('```json\n{"summary":"ok","issues":[]}\n```')).toEqual({ summary: 'ok', issues: [] });
    expect(extractFallbackReport('```json\n{"summary":"a","issues":[]}\n```\n```json\n{"summary":"b","issues":[]}\n```')).toBeUndefined();

    const mock = await startScriptedServer([
      { text: '```json\n{"summary":"发现一处空指针风险","issues":[{"file":"a.ts","startLine":1,"severity":"high","category":"bug","description":"x 可能为空"}]}\n```' },
    ]);
    writeFileSync(join(mock.workspace, 'a.ts'), 'export const x = 1;\n');
    const diff = '--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-export const x = 0;\n+export const x = 1;\n';
    const result = await runPiReview({
      workspacePath: mock.workspace,
      diff,
      changedFiles: ['a.ts'],
      node: 'r101',
      provider: { name: 'p', apiBase: mock.apiBase, apiKey: 'k', protocol: 'openai', model: 'm' },
      config: { ...PI_DEFAULTS, thinkingLevel: 'off', maxTurns: 5, timeoutSec: 30, useMemory: false },
    }, new AbortController().signal);

    expect(result.report.issues).toHaveLength(1);
    expect(result.stats.turns).toBe(1);
  });

  it('retries a mid-session transient 503 without losing earlier turns', async () => {
    const mock = await startScriptedServer([
      { tool: { name: 'read_file', args: { path: 'a.ts' } } },
      { status: 503 },
      { tool: { name: 'submit_review', args: { summary: 'ok', issues: [] } } },
    ]);
    writeFileSync(join(mock.workspace, 'a.ts'), 'export const x = 1;\n');
    const diff = '--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-export const x = 0;\n+export const x = 1;\n';
    const result = await runPiReview({
      workspacePath: mock.workspace,
      diff,
      changedFiles: ['a.ts'],
      node: 'r102',
      provider: { name: 'p', apiBase: mock.apiBase, apiKey: 'k', protocol: 'openai', model: 'm' },
      config: { ...PI_DEFAULTS, thinkingLevel: 'off', maxTurns: 10, timeoutSec: 30, useMemory: false },
    }, new AbortController().signal);

    expect(result.report.summary).toBe('ok');
    expect(result.stats.inSessionRetries).toBe(1);
    expect(mock.bodies).toHaveLength(3);
  });

  it('skips lockfiles and single undecodable sections cleanly when unreviewable=skip', () => {
    const mixedDiff = [
      'diff --git a/package-lock.json b/package-lock.json',
      '--- a/package-lock.json',
      '+++ b/package-lock.json',
      '@@ -1 +1 @@',
      '-{}',
      '+{"lockfileVersion":3}',
      'diff --git a/legacy-gbk.c b/legacy-gbk.c',
      '--- a/legacy-gbk.c',
      '+++ b/legacy-gbk.c',
      '@@ -1 +1 @@',
      '-// old',
      '+// broken \uFFFD comment',
      'diff --git a/src/app.c b/src/app.c',
      '--- a/src/app.c',
      '+++ b/src/app.c',
      '@@ -1 +1 @@',
      '-int a = 0;',
      '+int a = 1;',
    ].join('\n');

    const indexed = indexPiDiff(mixedDiff, { unreviewable: 'skip' });
    expect(indexed.files).toEqual(['src/app.c']);
    expect(indexed.diffIndex.skipped).toEqual([
      { file: 'package-lock.json', reason: 'ignored' },
      { file: 'legacy-gbk.c', reason: 'encoding' },
    ]);

    const legacySkipped = splitPiDiff(mixedDiff, { unreviewable: 'skip' });
    expect(legacySkipped.files).toContain('src/app.c');
    expect(legacySkipped.skipped).toContain('legacy-gbk.c');
  });
});

describe('Pi V2 Stage B autonomous single-session review', () => {
  it('supports record_issue incremental drafts, relaxed same-file lines, and merged submit_review', async () => {
    const mock = await startScriptedServer([
      {
        tool: {
          name: 'record_issue',
          args: {
            file: 'src/connect.c',
            startLine: 2, // outside hunk lines (10-12), valid in changed file!
            severity: 'high',
            category: 'bug',
            description: 'socket 未在异常路径关闭',
          },
        },
      },
      {
        tool: {
          name: 'submit_review',
          args: { summary: '发现 1 处资源泄漏', issues: [] },
        },
      },
    ]);
    const fileLines = Array.from({ length: 20 }, (_, i) => `int line_${i + 1} = ${i + 1};`).join('\n') + '\n';
    const srcDir = join(mock.workspace, 'src');
    mkdtempSync(join(tmpdir(), 'crh-noop-'));
    const { mkdirSync } = await import('node:fs');
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(join(srcDir, 'connect.c'), fileLines);

    const diff = [
      'diff --git a/src/connect.c b/src/connect.c',
      '--- a/src/connect.c',
      '+++ b/src/connect.c',
      '@@ -10,3 +10,3 @@',
      ' int line_10 = 10;',
      '-int line_11 = 11;',
      '+int line_11 = 110;',
      ' int line_12 = 12;',
    ].join('\n');
    const { diffIndex, files } = indexPiDiff(diff, { unreviewable: 'skip' });
    expect(diffIndex.inlined).toBe(true);

    const result = await runPiReview({
      workspacePath: mock.workspace,
      diff,
      changedFiles: files,
      diffIndex,
      node: 'r200',
      provider: { name: 'p', apiBase: mock.apiBase, apiKey: 'k', protocol: 'openai', model: 'm' },
      config: { ...PI_DEFAULTS, mode: 'autonomous', thinkingLevel: 'off', maxTurns: 0, timeoutSec: 30, useMemory: false },
    }, new AbortController().signal);

    expect(result.report.issues).toHaveLength(1);
    expect(result.report.issues[0]).toMatchObject({ file: 'src/connect.c', startLine: 2, severity: 'high' });
    expect(result.stats.draftIssues).toBe(1);
    expect(result.stats.mode).toBe('autonomous');
  });

  it('allows autonomous session to retract a disproved draft and submit zero issues', async () => {
    const mock = await startScriptedServer([
      {
        tool: {
          name: 'record_issue',
          args: {
            file: 'src/app.ts',
            startLine: 2,
            severity: 'medium',
            category: 'bug',
            description: '疑似缺少空值检查',
          },
        },
      },
      {
        tool: {
          name: 'retract_issue',
          args: {
            issueId: 'D1',
            reason: '调用方已校验非空',
          },
        },
      },
      {
        tool: {
          name: 'submit_review',
          args: { summary: '复核后无实际缺陷', issues: [] },
        },
      },
    ]);
    const srcDir = join(mock.workspace, 'src');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(join(srcDir, 'app.ts'), 'export function f(x: string) {\n  return x.trim();\n}\n');

    const diff = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1,3 +1,3 @@',
      ' export function f(x: string) {',
      '-  return x;',
      '+  return x.trim();',
      ' }',
    ].join('\n');
    const { diffIndex, files } = indexPiDiff(diff, { unreviewable: 'skip' });

    const result = await runPiReview({
      workspacePath: mock.workspace,
      diff,
      changedFiles: files,
      diffIndex,
      node: 'r201',
      provider: { name: 'p', apiBase: mock.apiBase, apiKey: 'k', protocol: 'openai', model: 'm' },
      config: { ...PI_DEFAULTS, mode: 'autonomous', thinkingLevel: 'off', maxTurns: 0, timeoutSec: 30, useMemory: false },
    }, new AbortController().signal);

    expect(result.report.issues).toEqual([]);
    expect(result.stats.draftIssues).toBe(0);
    expect(result.stats.toolCounts?.retract_issue).toBe(1);
    const systemPrompt = JSON.stringify(mock.bodies[0]);
    expect(systemPrompt).toContain('retract_issue');
    expect(systemPrompt).toContain('【问题】');
  });

  it('enforces unread-hunk coverage gate on non-inlined diffs before accepting submit_review', async () => {
    const bigLine = '+' + 'x'.repeat(13_000);
    const diff = [
      'diff --git a/a.ts b/a.ts',
      '--- a/a.ts',
      '+++ b/a.ts',
      '@@ -1,1 +1,2 @@',
      ' const a = 1;',
      bigLine,
      'diff --git a/b.ts b/b.ts',
      '--- a/b.ts',
      '+++ b/b.ts',
      '@@ -1,1 +1,2 @@',
      ' const b = 1;',
      bigLine,
    ].join('\n');
    const { diffIndex, files } = indexPiDiff(diff, { unreviewable: 'skip' });
    expect(diffIndex.inlined).toBe(false);

    const mock = await startScriptedServer([
      // Try submitting before reading diffs -> rejected by coverage gate
      { tool: { name: 'submit_review', args: { summary: 'too early', issues: [] } } },
      // Read both files (a.ts requires 2 charOffset pages because > toolChars)
      { tool: { name: 'get_diff', args: { file: 'a.ts', hunkIndex: 0 } } },
      { tool: { name: 'get_diff', args: { file: 'b.ts', hunkIndex: 0 } } },
      { tool: { name: 'submit_review', args: { summary: 'all read', issues: [] } } },
    ]);
    writeFileSync(join(mock.workspace, 'a.ts'), 'const a = 1;\n');
    writeFileSync(join(mock.workspace, 'b.ts'), 'const b = 1;\n');

    const result = await runPiReview({
      workspacePath: mock.workspace,
      diff,
      changedFiles: files,
      diffIndex,
      node: 'r201',
      provider: { name: 'p', apiBase: mock.apiBase, apiKey: 'k', protocol: 'openai', model: 'm' },
      config: { ...PI_DEFAULTS, mode: 'autonomous', thinkingLevel: 'off', maxTurns: 10, timeoutSec: 30, useMemory: false },
    }, new AbortController().signal);

    expect(result.report.summary).toBe('all read');
    expect(result.stats.rejected).toBe(1);
    expect(result.stats.coverage).toEqual({ readHunks: 2, totalHunks: 2 });
  });

  it('triggers stall circuit breaker under maxTurns=0 on repeated no-progress loops', async () => {
    const mock = await startScriptedServer([
      { tool: { name: 'read_file', args: { path: 'missing.ts' } } },
    ]);
    writeFileSync(join(mock.workspace, 'a.ts'), 'export const a = 1;\n');
    const diff = 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-0\n+1\n';
    const { diffIndex, files } = indexPiDiff(diff, { unreviewable: 'skip' });

    await expect(runPiReview({
      workspacePath: mock.workspace,
      diff,
      changedFiles: files,
      diffIndex,
      node: 'r202',
      provider: { name: 'p', apiBase: mock.apiBase, apiKey: 'k', protocol: 'openai', model: 'm' },
      config: { ...PI_DEFAULTS, mode: 'autonomous', thinkingLevel: 'off', maxTurns: 0, timeoutSec: 30, useMemory: false },
    }, new AbortController().signal)).rejects.toThrow(/自动熔断/);
    expect(mock.bodies.length).toBeLessThanOrEqual(8);
  });

  it('supports regex and include glob in search_code and folds older tool results', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'crh-pi-search-'));
    cleanups.push(() => rmSync(workspace, { recursive: true, force: true }));
    writeFileSync(join(workspace, 'a.ts'), 'function connectSocket() { return 1; }\n');
    writeFileSync(join(workspace, 'b.txt'), 'connectSocket in text file\n');

    const session = await createPiToolSession(
      { workspacePath: workspace, diff: '--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-x\n+y\n', changedFiles: ['a.ts'] },
      () => {}
    );
    const search = session.tools.find((t) => t.name === 'search_code')!;
    const res = await search.execute('1', { query: 'connect\\w+', isRegex: true, include: '*.ts' }) as {
      content: [{ text: string }];
    };
    expect(res.content[0].text).toContain('a.ts:1:');
    expect(res.content[0].text).not.toContain('b.txt');

    // Level-1 compaction folds old read_file output while keeping recent ones intact.
    const msgs = Array.from({ length: 16 }, (_, i) => ({
      role: 'toolResult',
      toolName: 'read_file',
      toolCallId: `id-${i}`,
      isError: false,
      details: { path: `f${i}.ts` },
      content: [{ type: 'text', text: 'x'.repeat(1200) }],
      timestamp: i,
    })) as unknown as Parameters<typeof foldOldToolResults>[0];
    const { messages: folded, foldedCount } = foldOldToolResults(msgs, 6, 800);
    expect(foldedCount).toBe(10);
    expect(JSON.stringify(folded[0])).toContain('已折叠历史工具输出');
    expect(JSON.stringify(folded[15])).not.toContain('已折叠历史工具输出');
  });
});

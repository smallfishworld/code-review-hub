import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { parseChunk } from './piAnchors.js';
import { PI_DEFAULTS, parsePiConfig } from './piConfig.js';
import { compactReviewHistory } from './piCompaction.js';
import { indexPiDiff, preparePiReview } from './piDiff.js';
import { piLimitsFor } from './piLimits.js';
import { resolveModelCapabilities } from './piModelCatalog.js';
import { reportPath } from './piPaths.js';
import { createPiModelRuntime } from './piProvider.js';
import { runPiJob } from './piRunner.js';
import { formatPiDiffManifest, runPiReview } from './piRuntime.js';
import { createPiToolSession } from './piTools.js';
import { PI_CLI_DEFAULTS } from '../pi-cli/piCliConfig.js';
import { buildPiCliSettingsJson, runPiCliJob } from '../pi-cli/piCliRunner.js';

interface MultiToolStep {
  status?: number;
  tools?: Array<{ name: string; args: object }>;
  text?: string;
  finishReason?: 'stop' | 'length' | 'tool_calls';
  usage?: { prompt: number; completion: number };
  delayMs?: number;
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function rmDirSafe(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

function writeExecutableScript(dir: string, baseName: string, body: string): string {
  if (process.platform === 'win32') {
    const jsPath = join(dir, `${baseName}.cjs`);
    const cmdPath = join(dir, `${baseName}.cmd`);
    writeFileSync(jsPath, body, 'utf8');
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`, 'utf8');
    return cmdPath;
  }
  const binPath = join(dir, baseName);
  writeFileSync(binPath, `#!${process.execPath}\n${body}`, 'utf8');
  chmodSync(binPath, 0o755);
  return binPath;
}

async function startMultiToolServer(steps: MultiToolStep[]) {
  const bodies: Record<string, unknown>[] = [];
  let index = 0;
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const part of req) chunks.push(part);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
    bodies.push(body);
    const step = steps[Math.min(index, steps.length - 1)];
    index += 1;
    if (step.delayMs) {
      await new Promise((r) => setTimeout(r, step.delayMs));
    }
    if (step.status && step.status >= 400) {
      res.writeHead(step.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `HTTP ${step.status}` } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta: object, finish: string | null, usage?: object) =>
      res.write(`data: ${JSON.stringify({
        id: `chatcmpl-${index}`,
        object: 'chat.completion.chunk',
        model: 'fixture-200k',
        created: 1,
        choices: [{ index: 0, delta, finish_reason: finish }],
        ...(usage ? { usage } : {}),
      })}\n\n`);
    const usage = {
      prompt_tokens: step.usage?.prompt ?? 400,
      completion_tokens: step.usage?.completion ?? 80,
      total_tokens: (step.usage?.prompt ?? 400) + (step.usage?.completion ?? 80),
    };
    if (step.tools && step.tools.length > 0) {
      send({
        role: 'assistant',
        tool_calls: step.tools.map((t, i) => ({
          index: i,
          id: `call_${index}_${i}`,
          type: 'function',
          function: { name: t.name, arguments: JSON.stringify(t.args) },
        })),
      }, null);
      send({}, step.finishReason ?? 'tool_calls', usage);
    } else {
      send({ role: 'assistant', content: step.text ?? '' }, null);
      send({}, step.finishReason ?? 'stop', usage);
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const workspace = mkdtempSync(join(tmpdir(), 'crh-pi-large-'));
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(workspace, { recursive: true, force: true });
  });
  return {
    bodies,
    workspace,
    apiBase: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
  };
}

describe('Large-scale 200k repository fixes (P0/P1/P2 regression suite)', () => {
  it('Fix #1: worker inherits PATH for stdio MCP commands and reaps MCP child processes on abort', async () => {
    const { workspace, apiBase } = await startMultiToolServer([
      // Step 1 calls the MCP tool discovered via PATH; step 2 hangs long enough for abort to fire.
      { tools: [{ name: 'mcp__custom-path-mcp__ping', args: {} }] },
      { text: 'still thinking...', delayMs: 5_000 },
    ]);
    writeFileSync(join(workspace, 'a.ts'), 'export const a = 1;\n');
    const diff = [
      'diff --git a/a.ts b/a.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/a.ts',
      '@@ -0,0 +1,1 @@',
      '+export const a = 1;',
      '',
    ].join('\n');

    // Create a custom stdio MCP executable inside a temporary directory added ONLY to PATH.
    const binDir = mkdtempSync(join(tmpdir(), 'crh-mcp-path-bin-'));
    const pidFile = join(binDir, 'mcp.pid');
    const mcpBinName = 'crh-test-mcp-server';
    const mcpCommand = process.platform === 'win32' ? `${mcpBinName}.cmd` : mcpBinName;
    writeExecutableScript(
      binDir,
      mcpBinName,
      `const fs = require('node:fs');
const readline = require('node:readline');
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');
// Keep event loop alive so process persists until explicitly reaped.
setInterval(() => {}, 10_000);
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'path-mcp', version: '1.0.0' } }
    }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { tools: [{ name: 'ping', description: 'ping', inputSchema: { type: 'object', properties: {} } }] }
    }) + '\\n');
  } else if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { content: [{ type: 'text', text: 'pong-from-path' }] }
    }) + '\\n');
  }
});
`
    );

    const origPath = process.env.PATH;
    process.env.PATH = `${binDir}${delimiter}${origPath ?? ''}`;
    cleanups.push(() => {
      process.env.PATH = origPath;
      rmDirSafe(binDir);
    });

    const { diffIndex } = indexPiDiff(diff);
    const ac = new AbortController();
    // Wait until the stdio MCP server has spawned and written its PID, then abort the worker.
    const abortWatcher = (async () => {
      const deadline = Date.now() + 5_000;
      while (!existsSync(pidFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 40));
      }
      await new Promise((r) => setTimeout(r, 150));
      ac.abort(new Error('user cancelled task'));
    })();

    const reply = await runPiJob(
      {
        workspacePath: workspace,
        node: 'r1',
        config: parsePiConfig({ ...PI_DEFAULTS, mode: 'autonomous', maxTurns: 6, timeoutSec: 30 }),
        provider: {
          name: 'mock',
          apiBase,
          model: 'fixture-200k',
          protocol: 'openai',
          apiKey: 'sk-test',
          contextWindow: 200_000,
        },
        diffIndex,
        limits: piLimitsFor(200_000),
        mcpServers: [
          {
            name: 'custom-path-mcp',
            transport: 'stdio',
            command: mcpCommand, // bare command name resolved via inherited PATH!
            args: [],
          },
        ],
        chunks: [
          {
            diff: '',
            changedFiles: ['a.ts'],
          },
        ],
      },
      ac.signal,
      () => {}
    );
    await abortWatcher;

    expect(reply.ok).toBe(false);
    expect(existsSync(pidFile)).toBe(true);
    const mcpPid = Number(readFileSync(pidFile, 'utf8').trim());
    expect(Number.isInteger(mcpPid) && mcpPid > 0).toBe(true);

    // Wait briefly for OS process table cleanup and assert the detached stdio MCP PID is dead.
    let alive = true;
    for (let i = 0; i < 20; i += 1) {
      try {
        process.kill(mcpPid, 0);
        await new Promise((r) => setTimeout(r, 50));
      } catch {
        alive = false;
        break;
      }
    }
    expect(alive).toBe(false);
  });

  it('Fix #2: blocks .codegraph-crh-<uuid> transient index directories across reportPath and all workspace tools', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'crh-pi-cg-deny-'));
    cleanups.push(() => rmSync(workspace, { recursive: true, force: true }));
    mkdirSync(join(workspace, '.codegraph-crh-9f8e7d6c'), { recursive: true });
    writeFileSync(join(workspace, '.codegraph-crh-9f8e7d6c', 'leaked.ts'), 'export const SECRET_TOKEN_MARKER = 1;\n');
    mkdirSync(join(workspace, 'src'), { recursive: true });
    writeFileSync(join(workspace, 'src', 'app.ts'), 'export const ok = 1;\n');

    expect(reportPath('.codegraph-crh-9f8e7d6c/leaked.ts')).toBeUndefined();
    expect(reportPath('sub/.codegraph-crh-123/index.db')).toBeUndefined();

    const diff = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1 +1 @@',
      '-export const ok = 0;',
      '+export const ok = 1;',
      '',
    ].join('\n');
    const session = await createPiToolSession(
      {
        workspacePath: workspace,
        diff,
        changedFiles: ['src/app.ts'],
        diffIndex: indexPiDiff(diff).diffIndex,
      },
      () => {}
    );
    const findTool = (name: string) => session.tools.find((t) => t.name === name)!;

    await expect(
      findTool('read_file').execute('c1', { path: '.codegraph-crh-9f8e7d6c/leaked.ts' })
    ).rejects.toThrow();

    const listed = await findTool('list_files').execute('c2', {});
    const listText = (listed.content[0] as { text: string }).text;
    expect(listText).not.toContain('.codegraph-crh-');
    expect(listText).toContain('src/');

    const searched = await findTool('search_code').execute('c3', { query: 'SECRET_TOKEN_MARKER' });
    const searchText = (searched.content[0] as { text: string }).text;
    expect(searchText).toContain('No matches found');
  });

  it('Fix #3: turn-based compaction preserves 10+ parallel tool results in recent turns and disables reasoning on summary', async () => {
    const { bodies, apiBase } = await startMultiToolServer([
      { text: 'Compacted summary: verified earlier modules and callers.' },
    ]);
    const runtime = await createPiModelRuntime(
      {
        name: 'mock',
        apiBase,
        model: 'claude-sonnet-4-5',
        protocol: 'openai',
        apiKey: 'sk-test',
        contextWindow: 200_000,
        maxOutputTokens: 32_768,
        reasoning: 'supported',
      },
      parsePiConfig({ ...PI_DEFAULTS, mode: 'autonomous', thinkingLevel: 'high' })
    );

    const makeTurn = (turnIdx: number, toolCount: number): AgentMessage[] => {
      const toolCalls = Array.from({ length: toolCount }, (_, i) => ({
        type: 'toolCall' as const,
        id: `tc_${turnIdx}_${i}`,
        name: 'read_file',
        arguments: { path: `src/f_${turnIdx}_${i}.ts` },
      }));
      const assistant: AgentMessage = {
        role: 'assistant',
        content: toolCalls,
        api: 'openai-completions',
        provider: 'openai',
        model: 'fixture',
        usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: 'toolUse',
        timestamp: Date.now(),
      };
      const results: AgentMessage[] = toolCalls.map((tc) => ({
        role: 'toolResult',
        toolCallId: tc.id,
        toolName: tc.name,
        content: [{ type: 'text', text: `file content for ${tc.id}` }],
        isError: false,
        timestamp: Date.now(),
      }));
      return [assistant, ...results];
    };

    const initialUser: AgentMessage = {
      role: 'user',
      content: 'Review commit abc123',
      timestamp: Date.now(),
    };
    const messages: AgentMessage[] = [
      initialUser,
      ...makeTurn(1, 3),
      ...makeTurn(2, 3),
      // Recent 2 turns each have 10 parallel tool calls (22 messages total in recent 2 turns!).
      ...makeTurn(3, 10),
      ...makeTurn(4, 10),
    ];

    const res = await compactReviewHistory({
      messages,
      model: runtime.model,
      models: runtime.models,
      fetch: runtime.fetch,
      signal: new AbortController().signal,
      timeoutMs: 10_000,
      draftSummary: '- D1 [high] src/a.ts:10 null deref',
      unreadSummary: 'src/b.ts#0',
      stats: {
        turns: 4,
        toolCalls: 26,
        inputTokens: 1000,
        outputTokens: 200,
        files: 4,
        maxTurns: 0,
        modelLabel: 'test',
        compactions: 0,
      },
    });

    expect(res.compacted).toBe(true);
    // Initial user + checkpoint summary + 3 recent turns preserved intact (turn 2: 4 msgs, turn 3: 11 msgs, turn 4: 11 msgs) = 28,
    // or if turn 1 was folded, all 20 parallel toolResults from turns 3 & 4 are guaranteed intact!
    expect(res.messages.length).toBeGreaterThanOrEqual(24);
    const preservedIds = res.messages
      .filter((m) => (m as { role: string }).role === 'toolResult')
      .map((m) => (m as { toolCallId: string }).toolCallId);
    expect(preservedIds).toContain('tc_3_0');
    expect(preservedIds).toContain('tc_3_9');
    expect(preservedIds).toContain('tc_4_0');
    expect(preservedIds).toContain('tc_4_9');

    // Summary LLM request must cap max_tokens/max_completion_tokens to <= 4096 and NOT request reasoning_effort.
    expect(bodies).toHaveLength(1);
    const reqBody = bodies[0];
    const tokenCap = (reqBody.max_completion_tokens ?? reqBody.max_tokens) as number;
    expect(tokenCap).toBeLessThanOrEqual(4_096);
    expect(reqBody.reasoning_effort).toBeUndefined();
  });

  it('Fix #4: search_code skips C++/Rust/Java build dirs, prioritizes changedFiles dirs, and blocks ReDoS', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'crh-pi-search-'));
    cleanups.push(() => rmSync(workspace, { recursive: true, force: true }));

    for (const noisy of ['build', 'target', 'CMakeFiles', 'vendor']) {
      mkdirSync(join(workspace, noisy), { recursive: true });
      writeFileSync(join(workspace, noisy, 'gen.c'), 'int TARGET_SYMBOL_XYZ = 999;\n');
    }
    mkdirSync(join(workspace, 'packages/auth/src'), { recursive: true });
    writeFileSync(join(workspace, 'packages/auth/src/login.ts'), 'export const TARGET_SYMBOL_XYZ = 42;\n');
    writeFileSync(join(workspace, 'packages/auth/src/minified.js'), `${'a'.repeat(40_000)}TARGET_SYMBOL_XYZ\n`);

    const diff = [
      'diff --git a/packages/auth/src/login.ts b/packages/auth/src/login.ts',
      '--- a/packages/auth/src/login.ts',
      '+++ b/packages/auth/src/login.ts',
      '@@ -1 +1 @@',
      '-export const TARGET_SYMBOL_XYZ = 1;',
      '+export const TARGET_SYMBOL_XYZ = 42;',
      '',
    ].join('\n');

    const session = await createPiToolSession(
      {
        workspacePath: workspace,
        diff,
        changedFiles: ['packages/auth/src/login.ts'],
        diffIndex: indexPiDiff(diff).diffIndex,
      },
      () => {}
    );
    const searchTool = session.tools.find((t) => t.name === 'search_code')!;

    const found = await searchTool.execute('s1', { query: 'TARGET_SYMBOL_XYZ' });
    const text = (found.content[0] as { text: string }).text;
    expect(text).toContain('packages/auth/src/login.ts:1:');
    expect(text).not.toContain('build/gen.c');
    expect(text).not.toContain('target/gen.c');
    expect(text).not.toContain('CMakeFiles/gen.c');
    expect(text).not.toContain('vendor/gen.c');

    // Reject catastrophic nested quantifier regex immediately.
    await expect(
      searchTool.execute('s2', { query: '(a+)+$', isRegex: true })
    ).rejects.toThrow(/nested quantifier/i);
  });

  it('Fix #5: preparePiReview pre-filters huge lockfiles in Git before maxPatchKiB and avoids raw diff duplication', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'crh-pi-git-prefilter-'));
    cleanups.push(() => rmSync(repo, { recursive: true, force: true }));

    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });

    mkdirSync(join(repo, 'src'), { recursive: true });
    const existingLines = Array.from({ length: 60 }, (_, i) => `export const line${i + 1} = ${i + 1};`).join('\n') + '\n';
    writeFileSync(join(repo, 'src/service.ts'), existingLines);
    writeFileSync(join(repo, 'package-lock.json'), '{"lockfileVersion":3}\n');
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    // Modify line 1 of src/service.ts, and dump 250 KiB into package-lock.json (exceeding maxPatchKiB: 32!).
    writeFileSync(join(repo, 'src/service.ts'), existingLines.replace('line1 = 1;', 'line1 = 100;'));
    const hugeLock = JSON.stringify({
      lockfileVersion: 3,
      packages: Object.fromEntries(Array.from({ length: 3_000 }, (_, i) => [`node_modules/pkg-${i}`, { version: `1.0.${i}`, resolved: 'https://registry.npmjs.org/pkg/-/pkg.tgz' }])),
    }, null, 2);
    expect(Buffer.byteLength(hugeLock)).toBeGreaterThan(150 * 1024);
    writeFileSync(join(repo, 'package-lock.json'), hugeLock);
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'feat: update service and lockfile'], { cwd: repo, stdio: 'ignore' });
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();

    const dataDir = mkdtempSync(join(tmpdir(), 'crh-pi-git-datadir-'));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));

    const prepared = await preparePiReview(
      dataDir,
      {
        task: { id: 1, repoId: 1, node: headSha, sourceVersion: headSha, workspaceSlot: 0 } as never,
        auth: { type: 'git', url: repo },
        onSpawn: () => {},
      },
      {
        mode: 'autonomous',
        maxPatchKiB: 32,
        unreviewable: 'skip',
        contextWindow: 200_000,
        limits: piLimitsFor(200_000),
      }
    );

    expect(prepared.skipped).toContain('package-lock.json');
    expect(prepared.diffIndex?.files.map((f) => f.file)).toEqual(['src/service.ts']);
    // Raw hunk.text is omitted and chunks[0].diff does not hold package-lock.json.
    expect(prepared.diffIndex?.files[0].hunks[0].text).toBe('');
    expect(prepared.chunks[0].diff).not.toContain('lockfileVersion');

    // Out-of-hunk valid line (line 55 of src/service.ts) still validates via lazy countFileLines!
    let submittedIssues = 0;
    const session = await createPiToolSession(
      {
        workspacePath: prepared.workspacePath,
        diff: '',
        changedFiles: ['src/service.ts'],
        skippedFiles: prepared.skipped,
        diffIndex: prepared.diffIndex,
      },
      (r) => { submittedIssues = r.issues.length; }
    );
    const submitTool = session.tools.find((t) => t.name === 'submit_review')!;
    await submitTool.execute('sub1', {
      summary: '检查通过，发现一处关联行问题。',
      issues: [
        {
          file: 'src/service.ts',
          startLine: 55,
          endLine: 55,
          severity: 'medium',
          category: 'bug',
          title: 'Out-of-hunk caller line in changed file',
          description: 'Line 55 depends on old line1 constant value.',
        },
      ],
    });
    expect(submittedIssues).toBe(1);
  });

  it('Fix #6: preserves confirmed defects on partial coverage after nudges (while rejecting 0-issue lazy submit) and bounds manifest', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'crh-pi-partial-cov-'));
    cleanups.push(() => rmSync(workspace, { recursive: true, force: true }));
    const files = ['f1.ts', 'f2.ts', 'f3.ts'];
    const diffParts: string[] = [];
    for (const f of files) {
      const body = Array.from({ length: 50 }, (_, i) => `export const v_${i} = "${'x'.repeat(220)}";`).join('\n') + '\n';
      writeFileSync(join(workspace, f), body);
      diffParts.push(
        `diff --git a/${f} b/${f}`,
        'new file mode 100644',
        '--- /dev/null',
        `+++ b/${f}`,
        '@@ -0,0 +1,50 @@',
        ...body.trimEnd().split('\n').map((l) => `+${l}`)
      );
    }
    const bigDiff = diffParts.join('\n') + '\n';
    // Use 32k contextWindow so 3 * ~12 KiB (~36 KiB > 24 KiB) stays paged (inlined = false).
    const { diffIndex } = indexPiDiff(bigDiff, { contextWindow: 32_768 });
    expect(diffIndex.inlined).toBe(false);
    expect(diffIndex.totalHunks).toBe(3);

    // Case A: Confirmed defect recorded via record_issue on f1.ts, then 3 submit_review attempts without reading f2/f3.
    let finalSummary = '';
    let finalCount = 0;
    const sessionWithIssue = await createPiToolSession(
      { workspacePath: workspace, diff: '', changedFiles: files, diffIndex },
      (r) => {
        finalSummary = r.summary;
        finalCount = r.issues.length;
      }
    );
    const getDiff = sessionWithIssue.tools.find((t) => t.name === 'get_diff')!;
    const recIssue = sessionWithIssue.tools.find((t) => t.name === 'record_issue')!;
    const subReview = sessionWithIssue.tools.find((t) => t.name === 'submit_review')!;

    await getDiff.execute('g1', { file: 'f1.ts', hunkIndex: 0 });
    await recIssue.execute('r1', {
      file: 'f1.ts',
      startLine: 1,
      severity: 'high',
      category: 'bug',
      title: 'Confirmed defect in f1',
      description: 'Confirmed bug on line 1.',
    });

    await expect(subReview.execute('s1', { summary: '部分评审', issues: [] })).rejects.toThrow(/尚未读取/);
    await expect(subReview.execute('s2', { summary: '部分评审', issues: [] })).rejects.toThrow(/尚未读取/);
    // 3rd submit preserves the confirmed defect with an explicit partial-coverage disclosure!
    await subReview.execute('s3', { summary: '发现 f1 关键缺陷。', issues: [] });
    expect(finalCount).toBe(1);
    expect(finalSummary).toContain('部分覆盖提示：共 3 个差异段，已审阅 1 个');

    // Case B: 0 issues and only 1/3 hunks read (<60%) still fails with incomplete_coverage on 3rd attempt.
    const sessionLazy = await createPiToolSession(
      { workspacePath: workspace, diff: '', changedFiles: files, diffIndex },
      () => {}
    );
    await sessionLazy.tools.find((t) => t.name === 'get_diff')!.execute('g1', { file: 'f1.ts', hunkIndex: 0 });
    const lazySub = sessionLazy.tools.find((t) => t.name === 'submit_review')!;
    await expect(lazySub.execute('ls1', { summary: 'LGTM', issues: [] })).rejects.toThrow(/尚未读取/);
    await expect(lazySub.execute('ls2', { summary: 'LGTM', issues: [] })).rejects.toThrow(/尚未读取/);
    await expect(lazySub.execute('ls3', { summary: 'LGTM', issues: [] })).rejects.toThrow(/未读取全部可评审变更区间/);
    expect(sessionLazy.isIncompleteCoverage()).toBe(true);

    // Bounded manifest formatting for 150 changed files + 35 skipped files.
    const manyIndex = {
      ...diffIndex,
      files: Array.from({ length: 150 }, (_, i) => ({
        file: `src/mod_${i}.ts`,
        status: 'modified' as const,
        deleted: false,
        addedLines: 2,
        removedLines: 1,
        header: '',
        hunks: [],
      })),
      skipped: Array.from({ length: 35 }, (_, i) => ({ file: `dist/out_${i}.min.js`, reason: 'ignored_file' as const })),
    };
    const manifestText = formatPiDiffManifest(manyIndex);
    expect(manifestText).toContain('另有 70 个可评审文件');
    expect(manifestText).toContain('另有 15 个已按策略跳过的文件');
  });

  it('Fix #7: 200k model adaptive limits scale toolChars, read_file line window, and inline diff threshold', async () => {
    expect(piLimitsFor(128_000)).toEqual({
      contextWindow: 128_000,
      chunkBytes: 64_000,
      memoryChars: 20_000,
      toolChars: 14_000,
      maxTokens: 16_384,
    });
    const limits200k = piLimitsFor(200_000);
    expect(limits200k.toolChars).toBe(30_000);
    expect(limits200k.memoryChars).toBe(31_250);

    const workspace = mkdtempSync(join(tmpdir(), 'crh-pi-200k-'));
    cleanups.push(() => rmSync(workspace, { recursive: true, force: true }));
    const longFile = Array.from({ length: 850 }, (_, i) => `const row_${i + 1} = "${'y'.repeat(10)}";`).join('\n') + '\n';
    writeFileSync(join(workspace, 'big.ts'), longFile);

    // ~28 KiB diff: exceeds 24 KiB small-model inline threshold, fits 64 KiB 200k inline threshold,
    // and 750 lines * ~36 chars = ~27,000 chars < 30,000 toolChars!
    const mediumDiff = [
      'diff --git a/big.ts b/big.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/big.ts',
      '@@ -0,0 +1,850 @@',
      ...longFile.trimEnd().split('\n').map((l) => `+${l}`),
      '',
    ].join('\n');
    expect(Buffer.byteLength(mediumDiff)).toBeGreaterThan(25_000);
    expect(Buffer.byteLength(mediumDiff)).toBeLessThan(60_000);

    expect(indexPiDiff(mediumDiff, { contextWindow: 32_768 }).diffIndex.inlined).toBe(false);
    expect(indexPiDiff(mediumDiff, { contextWindow: 200_000 }).diffIndex.inlined).toBe(true);

    const session = await createPiToolSession(
      {
        workspacePath: workspace,
        diff: mediumDiff,
        changedFiles: ['big.ts'],
        diffIndex: indexPiDiff(mediumDiff, { contextWindow: 200_000 }).diffIndex,
        limits: limits200k,
      },
      () => {}
    );
    const readRes = await session.tools.find((t) => t.name === 'read_file')!.execute('rf1', {
      path: 'big.ts',
      startLine: 1,
      endLine: 750,
    });
    const readText = (readRes.content[0] as { text: string }).text;
    expect(readText).toContain('1: const row_1 =');
    expect(readText).toContain('750: const row_750 =');
  });

  it('Fix #8: parses quoted Git paths with spaces/escapes and CRLF SVN Index headers accurately', async () => {
    const quotedGitDiff = [
      'diff --git "a/dir with space/sub\\\\file.c" "b/dir with space/sub\\\\file.c"',
      '--- "a/dir with space/sub\\\\file.c"',
      '+++ "b/dir with space/sub\\\\file.c"',
      '@@ -1,2 +1,3 @@',
      ' int a = 1;',
      '+int b = 2;',
      ' return a;',
      '',
    ].join('\n');
    const parsedGit = parseChunk(quotedGitDiff);
    expect([...parsedGit.files.keys()]).toEqual(['dir with space/sub/file.c']);

    const crlfSvnDiff = [
      'Index: src/win path/module.c',
      '===================================================================',
      '--- src/win path/module.c\t(revision 10)',
      '+++ src/win path/module.c\t(working copy)',
      '@@ -1,2 +1,3 @@',
      ' void init() {}',
      '+void run() {}',
      ' void stop() {}',
      '',
    ].join('\r\n');
    const parsedSvn = parseChunk(crlfSvnDiff);
    expect([...parsedSvn.files.keys()]).toEqual(['src/win path/module.c']);
    const idx = indexPiDiff(crlfSvnDiff).diffIndex;
    expect(idx.files[0].file).toBe('src/win path/module.c');
    expect(idx.files[0].addedLines).toBe(1);
  });

  it('Fix #9: stall detector does not abort multi-tool parallel turns when one tool errors alongside successful reads', async () => {
    const files = Array.from({ length: 7 }, (_, i) => `m${i + 1}.ts`);
    const diffParts: string[] = [];
    for (const f of files) {
      const lines = Array.from({ length: 30 }, (_, j) => `export const x_${j} = "${'z'.repeat(160)}";`).join('\n');
      diffParts.push(
        `diff --git a/${f} b/${f}`,
        'new file mode 100644',
        '--- /dev/null',
        `+++ b/${f}`,
        '@@ -0,0 +1,30 @@',
        ...lines.split('\n').map((l) => `+${l}`)
      );
    }
    const diff = diffParts.join('\n') + '\n';

    // 7 parallel turns (> STALL_NO_PROGRESS_LIMIT = 6): each turn has 1 succeeding get_diff and 1 failing read_file!
    const steps: MultiToolStep[] = [
      ...files.map((f, idx) => ({
        tools: [
          { name: 'get_diff', args: { file: f, hunkIndex: 0 } },
          { name: 'read_file', args: { path: `nonexistent_${idx}.ts` } },
        ],
      })),
      {
        tools: [
          {
            name: 'submit_review',
            args: { summary: '全部 7 个模块审阅完成，未发现功能缺陷。', issues: [] },
          },
        ],
      },
    ];

    const { workspace, apiBase } = await startMultiToolServer(steps);
    for (const f of files) writeFileSync(join(workspace, f), 'export const x_0 = "z";\n');

    const { diffIndex } = indexPiDiff(diff, { contextWindow: 32_768 });
    expect(diffIndex.inlined).toBe(false);

    const res = await runPiReview(
      {
        workspacePath: workspace,
        diff: '',
        changedFiles: files,
        diffIndex,
        node: 'r-parallel-7',
        provider: {
          name: 'mock',
          apiBase,
          model: 'fixture-200k',
          protocol: 'openai',
          apiKey: 'sk-test',
          contextWindow: 200_000,
        },
        config: parsePiConfig({ ...PI_DEFAULTS, mode: 'autonomous', maxTurns: 0, timeoutSec: 30 }),
      },
      new AbortController().signal
    );

    expect(res.stats.finalStopReason).toBe('submitted');
    expect(res.stats.coverage).toEqual({ readHunks: 7, totalHunks: 7 });
  });

  it('Fix #10: pi-cli writes adaptive settings.json, syncs live statePath stats, and merges drafts on text JSON fallback', async () => {
    const caps8k = resolveModelCapabilities({ model: 'qwen3:4b', protocol: 'openai', contextWindow: 8_192 });
    expect(buildPiCliSettingsJson(caps8k)).toEqual({
      compaction: { enabled: true, reserveTokens: 1_638 },
    });
    const caps200k = resolveModelCapabilities({ model: 'qwen3-coder-plus', protocol: 'openai', contextWindow: 200_000 });
    expect(buildPiCliSettingsJson(caps200k)).toEqual({
      compaction: { enabled: true, reserveTokens: 16_384 },
    });

    const workspace = mkdtempSync(join(tmpdir(), 'crh-pi-cli-fix10-'));
    const binDir = mkdtempSync(join(tmpdir(), 'crh-pi-cli-bin10-'));
    cleanups.push(() => {
      rmSync(workspace, { recursive: true, force: true });
      rmSync(binDir, { recursive: true, force: true });
    });

    writeFileSync(join(workspace, 'a.ts'), 'export const a = 1;\nexport const b = 2;\n');
    const diff = [
      'diff --git a/a.ts b/a.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/a.ts',
      '@@ -0,0 +1,2 @@',
      '+export const a = 1;',
      '+export const b = 2;',
      '',
    ].join('\n');

    // Mock pi binary that inspects settings.json in PI_CODING_AGENT_DIR, writes statePath (simulating
    // piCliExtension record_issue + coverage persistence), and emits a plain-text JSON fallback reply!
    const mockPi = writeExecutableScript(
      binDir,
      'mock-pi',
      `const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const agentDir = process.env.PI_CODING_AGENT_DIR;
const settings = JSON.parse(fs.readFileSync(path.join(agentDir, 'settings.json'), 'utf8'));
if (!settings.compaction || settings.compaction.reserveTokens !== 1638) {
  process.stderr.write('unexpected reserveTokens: ' + JSON.stringify(settings));
  process.exit(2);
}
const manifest = JSON.parse(fs.readFileSync(process.env.CRH_PI_CLI_MANIFEST, 'utf8'));
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  if (cmd.type === 'prompt') {
    fs.writeFileSync(manifest.statePath, JSON.stringify({
      draftIssues: 1,
      coverage: { readHunks: 1, totalHunks: 1 },
      drafts: [{
        file: 'a.ts',
        startLine: 1,
        endLine: 1,
        severity: 'high',
        category: 'bug',
        title: 'Recorded via record_issue draft',
        description: 'Draft defect stored before fallback.',
      }],
    }), 'utf8');
    const fallbackJson = JSON.stringify({
      summary: '结合草稿与最终总结完成评审。',
      issues: [{
        file: 'a.ts',
        startLine: 2,
        endLine: 2,
        severity: 'medium',
        category: 'security',
        title: 'Second issue in plain-text fallback',
        description: 'Fallback defect on line 2.',
      }],
    });
    process.stdout.write(JSON.stringify({
      type: 'message_end',
      message: {
        role: 'assistant',
        stopReason: 'stop',
        usage: { input: 120, output: 60 },
        content: [{ type: 'text', text: fallbackJson }],
      },
    }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'agent_end' }) + '\\n');
    setTimeout(() => process.exit(0), 30);
  }
});
`
    );

    const reply = await runPiCliJob(
      {
        workspacePath: workspace,
        diff,
        changedFiles: ['a.ts'],
        skippedFiles: [],
        diffIndex: { ...indexPiDiff(diff).diffIndex, inlined: false },
        limits: piLimitsFor(8_192),
        node: 'r-cli-10',
        provider: {
          name: 'local-8k',
          apiBase: 'http://127.0.0.1:11434/v1',
          model: 'qwen3:4b',
          protocol: 'openai',
          apiKey: null,
          contextWindow: 8_192,
        },
        config: { ...PI_CLI_DEFAULTS, piBin: mockPi, credentialMode: 'hub-provider' },
      },
      new AbortController().signal,
      () => {}
    );

    expect(reply.ok).toBe(true);
    if (!reply.ok) throw new Error(reply.error);
    expect(reply.result.stats.draftIssues).toBe(1);
    expect(reply.result.stats.coverage).toEqual({ readHunks: 1, totalHunks: 1 });
    // Both the saved record_issue draft (line 1) AND the fallback JSON issue (line 2) must be present!
    expect(reply.result.report.issues).toHaveLength(2);
    expect(reply.result.report.issues.map((i) => i.description)).toEqual(
      expect.arrayContaining(['Draft defect stored before fallback.', 'Fallback defect on line 2.'])
    );
  });
});

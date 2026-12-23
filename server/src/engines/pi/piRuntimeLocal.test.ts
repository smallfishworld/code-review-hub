import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PiInput } from './contracts.js';
import { PI_DEFAULTS } from './piConfig.js';
import { piLimitsFor } from './piLimits.js';
import { runPiReview } from './piRuntime.js';

// A scripted Chat Completions endpoint: each request is answered by the next
// step, so multi-turn conversations can be exercised with the real SDK.
interface Step {
  tool?: { name: string; args: object };
  /** The server ends the tool call at the output limit, with unfinished arguments. */
  cutOff?: boolean;
  text?: string;
  thinking?: string;
  /** Characters per streamed text chunk; long texts are split. */
  textLength?: number;
  usage?: { prompt: number; completion: number; cached?: number };
}

const resources: Array<{ server: Server; workspace: string }> = [];
afterEach(async () => {
  for (const { server, workspace } of resources.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(workspace, { recursive: true, force: true });
  }
});

async function startMock(steps: Step[]) {
  const bodies: Record<string, unknown>[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const part of req) chunks.push(part);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
    const step = steps[bodies.length] ?? steps.at(-1)!;
    bodies.push(body);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta: object, finish: string | null, usage?: object) => res.write(`data: ${JSON.stringify({
      id: 'chatcmpl-local', object: 'chat.completion.chunk', model: 'fixture', created: 1,
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...(usage ? { usage } : {}),
    })}\n\n`);
    const usage = {
      prompt_tokens: step.usage?.prompt ?? 40, completion_tokens: step.usage?.completion ?? 10,
      total_tokens: (step.usage?.prompt ?? 40) + (step.usage?.completion ?? 10),
      ...(step.usage?.cached ? { prompt_tokens_details: { cached_tokens: step.usage.cached } } : {}),
    };
    if (step.tool) {
      const args = JSON.stringify(step.tool.args);
      send({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: step.tool.name, arguments: step.cutOff ? args.slice(0, -4) : args } }] }, null);
      send({}, step.cutOff ? 'length' : 'tool_calls', usage);
    } else {
      const text = step.text ?? 'No issues.';
      const size = step.textLength ?? text.length;
      send({ role: 'assistant', content: '' }, null);
      if (step.thinking) {
        for (let at = 0; at < step.thinking.length; at += size) {
          send({ reasoning_content: step.thinking.slice(at, at + size) }, null);
        }
      }
      for (let at = 0; at < text.length; at += size) send({ content: text.slice(at, at + size) }, null);
      send({}, 'stop', usage);
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const workspace = mkdtempSync(join(tmpdir(), 'pi-runtime-local-'));
  resources.push({ server, workspace });
  return { bodies, apiBase: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` };
}

const diff = '--- a/example.ts\n+++ b/example.ts\n@@ -1 +1 @@\n-old\n+new\n';
const submit = { summary: 'ok', issues: [] };

function input(apiBase: string, config: Partial<typeof PI_DEFAULTS> = {}, extra: Partial<PiInput> = {}): PiInput {
  return {
    workspacePath: resources.at(-1)!.workspace,
    diff,
    changedFiles: ['example.ts'],
    node: '0123456789abcdef0123456789abcdef01234567',
    provider: { name: 'fixture', apiBase, apiKey: 'fixture-key', protocol: 'openai', model: 'my-alias' },
    config: { ...PI_DEFAULTS, thinkingLevel: 'off', maxTurns: 3, timeoutSec: 20, useMemory: false, instructions: '', ...config },
    ...extra,
  };
}

describe('Pi runtime conversation handling', () => {
  it('nudges before the deadline and removes query tools on the final request', async () => {
    const mock = await startMock([
      ...Array.from({ length: 10 }, (_, i) => ({ tool: { name: 'search_code', args: { query: 'q' + i } } })),
      { tool: { name: 'submit_review', args: submit } },
    ]);
    const result = await runPiReview(input(mock.apiBase, { maxTurns: 11 }), new AbortController().signal);
    expect(result.stats.turns).toBe(11);
    expect(JSON.stringify(mock.bodies[1])).toContain('还剩 10 轮');
    expect(JSON.stringify(mock.bodies[6])).toContain('还剩 5 轮');
    expect(mock.bodies[9].tools).toHaveLength(5);
    expect(mock.bodies[10].tools).toEqual([expect.objectContaining({ function: expect.objectContaining({ name: 'submit_review' }) })]);
  });

  it('cuts off repeated lookups but allows the model to submit', async () => {
    const mock = await startMock([
      ...Array(3).fill({ tool: { name: 'get_diff', args: {} } }),
      { tool: { name: 'submit_review', args: submit } },
    ]);
    const result = await runPiReview(input(mock.apiBase, { maxTurns: 200 }), new AbortController().signal);
    expect(result.stats).toMatchObject({ turns: 4, repeated: 1 });
    expect(mock.bodies[3].tools).toHaveLength(1);
  });

  it('does not spend the entire budget resubmitting invalid reports', async () => {
    const mock = await startMock([{ tool: { name: 'submit_review', args: {
      summary: 'bad', issues: [{ file: 'example.ts', startLine: 999, description: 'bad' }],
    } } }]);
    await expect(runPiReview(input(mock.apiBase, { maxTurns: 200 }), new AbortController().signal))
      .rejects.toThrow(/连续 5 轮提交失败/);
    expect(mock.bodies).toHaveLength(5);
  });

  it('checks reported token usage before another request', async () => {
    const mock = await startMock([{ tool: { name: 'get_diff', args: {} }, usage: { prompt: 90, completion: 10 } }]);
    await expect(runPiReview(input(mock.apiBase, { tokenBudget: 100 }), new AbortController().signal))
      .rejects.toThrow(/Token 预算/);
    expect(mock.bodies).toHaveLength(1);
  });

  it('asks again when the model answers in plain text and accepts the later submission', async () => {
    const mock = await startMock([{ text: '看起来没有问题。' }, { tool: { name: 'submit_review', args: submit } }]);
    const result = await runPiReview(input(mock.apiBase), new AbortController().signal);
    expect(result.report).toEqual(submit);
    expect(result.stats.turns).toBe(1 + 1);
    expect(mock.bodies).toHaveLength(2);
    expect(JSON.stringify(mock.bodies[1])).toContain('请立即调用 submit_review');
  });

  it('still fails, after asking once, when the model never calls the tool', async () => {
    const mock = await startMock([{ text: 'No issues.' }]);
    await expect(runPiReview(input(mock.apiBase, { maxTurns: 5 }), new AbortController().signal))
      .rejects.toThrow(/did not submit a valid review \(turns used: 2\/5\)/);
    // The remaining turns are not spent on a model that keeps answering in text.
    expect(mock.bodies).toHaveLength(2);
  });

  it('counts cached input tokens as input and shows the numbered patch', async () => {
    const mock = await startMock([{ tool: { name: 'submit_review', args: submit }, usage: { prompt: 1243, completion: 10, cached: 807 } }]);
    const result = await runPiReview(input(mock.apiBase), new AbortController().signal);
    expect(result.stats).toMatchObject({ inputTokens: 1243, outputTokens: 10 });
    expect(JSON.stringify(mock.bodies[0])).toContain('+1:new');
  });

  it('stops a response that keeps generating far past its completion ceiling', async () => {
    // The request budget is prompt-sensitive even for a declared 2048-token window.
    const mock = await startMock([{ text: '中'.repeat(1600), textLength: 100 }]);
    const small = { ...input(mock.apiBase), limits: piLimitsFor(2048) };
    const review = runPiReview(small, new AbortController().signal);
    await expect(review).rejects.toThrow(/produced more than/);
    expect(mock.bodies).toHaveLength(1);
    const requested = mock.bodies[0].max_completion_tokens as number;
    expect(requested).toBeGreaterThan(0);
    await expect(review).rejects.toThrow(`produced more than ${requested * 2} tokens in one response`);
  });

  it('uses the second request completion budget to stop runaway thinking before accepting later output', async () => {
    const mock = await startMock([
      { text: '先检查变更。' },
      { text: 'x', thinking: '推理'.repeat(5_000), textLength: 64 },
    ]);
    const errorText = await runPiReview({ ...input(mock.apiBase), limits: piLimitsFor(4096) }, new AbortController().signal)
      .then(() => '', (error: unknown) => String(error));
    expect(mock.bodies).toHaveLength(2);
    const firstLimit = mock.bodies[0].max_completion_tokens as number;
    const secondLimit = mock.bodies[1].max_completion_tokens as number;
    expect(secondLimit).toBeLessThan(firstLimit);
    expect(errorText).toContain(`produced more than ${secondLimit * 2} tokens in one response`);
  });

  it('does not accept an oversized streamed tool report', async () => {
    const args = { summary: 'ok', issues: [{ file: 'example.ts', startLine: 1, severity: 'low', category: 'other', description: '缺陷'.repeat(5_000) }] };
    const mock = await startMock([{ tool: { name: 'submit_review', args } }]);
    await expect(runPiReview({ ...input(mock.apiBase), limits: piLimitsFor(2048) }, new AbortController().signal))
      .rejects.toThrow(/produced more than \d+ tokens in one response/);
    expect(mock.bodies).toHaveLength(1);
  });

  it('does not mistake a long English report for a runaway response', async () => {
    const description = 'No defect was found in this change. '.repeat(200).trim();
    const args = { summary: 'ok', issues: [{ file: 'example.ts', startLine: 1, severity: 'low', category: 'other', description }] };
    const mock = await startMock([{ tool: { name: 'submit_review', args } }]);
    const narrow = { ...input(mock.apiBase), limits: piLimitsFor(4096) };
    const result = await runPiReview(narrow, new AbortController().signal);
    expect(result.report.issues[0]?.description).toBe(description);
  });

  it('names a model that spends its whole output before it submits', async () => {
    const mock = await startMock([{ tool: { name: 'submit_review', args: submit }, cutOff: true }]);
    await expect(runPiReview(input(mock.apiBase, { maxTurns: 2 }), new AbortController().signal))
      .rejects.toThrow(/turns used: 2\/2; the model used up its output limit in 2 responses/);
  });

  it('accepts a report submitted after an earlier cut-off response', async () => {
    const mock = await startMock([
      { tool: { name: 'submit_review', args: submit }, cutOff: true },
      { tool: { name: 'submit_review', args: submit } },
    ]);
    const result = await runPiReview(input(mock.apiBase), new AbortController().signal);
    expect(result.report).toEqual(submit);
  });
});

describe('Pi runtime model declarations', () => {
  it.each([
    ['auto', 'low', undefined],
    ['none', 'high', undefined],
    ['supported', 'low', 'low'],
    ['supported', 'off', 'none'],
  ] as const)('declaration %s with level %s sends reasoning_effort %j', async (reasoning, thinkingLevel, expected) => {
    const mock = await startMock([{ tool: { name: 'submit_review', args: submit } }]);
    await runPiReview(input(mock.apiBase, { reasoning, thinkingLevel }), new AbortController().signal);
    expect(mock.bodies[0].reasoning_effort).toBe(expected);
  });

  it('switches to max_tokens for servers that ignore max_completion_tokens', async () => {
    const mock = await startMock([{ tool: { name: 'submit_review', args: submit } }]);
    await runPiReview(input(mock.apiBase, { maxTokensField: 'max_tokens' }), new AbortController().signal);
    expect(mock.bodies[0]).toMatchObject({ max_tokens: 16_384 });
    expect(mock.bodies[0]).not.toHaveProperty('max_completion_tokens');
  });

  it('leaves completion room inside a small window, and less for a longer prompt', async () => {
    const narrow = piLimitsFor(4096);
    const mock = await startMock([{ tool: { name: 'submit_review', args: submit } }]);
    await runPiReview({ ...input(mock.apiBase), limits: narrow }, new AbortController().signal);
    const requested = mock.bodies[0].max_completion_tokens as number;
    // The system prompt and tool definitions alone take a few hundred tokens.
    expect(requested).toBeGreaterThan(64);
    expect(requested).toBeLessThan(4096);

    const larger = await startMock([{ tool: { name: 'submit_review', args: submit } }]);
    await runPiReview({ ...input(larger.apiBase), diff: `${diff}${'+pad\n'.repeat(400)}`, limits: narrow }, new AbortController().signal);
    expect(larger.bodies[0].max_completion_tokens as number).toBeLessThan(requested);
  });

  it('rechecks the window after a large tool result and skips the next request', async () => {
    const mock = await startMock([
      { tool: { name: 'read_file', args: { path: 'example.ts' } } },
      { tool: { name: 'submit_review', args: submit } },
    ]);
    const review = input(mock.apiBase, {}, { limits: piLimitsFor(4096) });
    writeFileSync(join(review.workspacePath, 'example.ts'), '文'.repeat(4000));
    await expect(runPiReview(review, new AbortController().signal)).rejects.toThrow(/prompt leaves no room/);
    expect(mock.bodies).toHaveLength(1);
  });

  it('stops before requesting a completion when custom rules exhaust a small context window', async () => {
    const mock = await startMock([{ tool: { name: 'submit_review', args: submit } }]);
    await expect(runPiReview(input(mock.apiBase, { instructions: '评审规则'.repeat(875) }, { limits: piLimitsFor(2048) }), new AbortController().signal))
      .rejects.toThrow(/prompt leaves no room for a completion/);
    expect(mock.bodies).toHaveLength(0);
  });
});

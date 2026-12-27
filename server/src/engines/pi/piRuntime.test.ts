import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import type { PiInput } from './contracts.js';
import { runPiReview } from './piRuntime.js';

let server: Server | undefined;
let workspace = '';
let requestCount = 0;
let requests: Array<{ path: string; authorization?: string; body: Record<string, unknown> }> = [];
const originalOpenAiKey = process.env.OPENAI_API_KEY;

afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = undefined;
  if (workspace) rmSync(workspace, { recursive: true, force: true });
  workspace = '';
  requestCount = 0;
  requests = [];
  if (originalOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = originalOpenAiKey;
});

function input(apiBase: string, overrides: Partial<PiInput> = {}): PiInput {
  return {
    workspacePath: workspace,
    diff: 'diff --git a/sample.ts b/sample.ts\n+changed',
    changedFiles: ['sample.ts'],
    node: 'fixture-node',
    provider: {
      name: 'Loopback fixture',
      apiBase,
      model: 'gpt-4o',
      protocol: 'openai',
      apiKey: 'fixture-api-key',
    },
    config: {
      language: '中文',
      thinkingLevel: 'medium',
      maxTurns: 1,
      timeoutSec: 5,
      useMemory: false,
      instructions: 'Prefer concrete issues.',
    },
    ...overrides,
  };
}

async function startServer(response: (requestBody: Record<string, unknown>, response: import('node:http').ServerResponse) => void): Promise<string> {
  server = createServer((req, res) => {
    requestCount += 1;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      } catch {
        // Keep the captured request empty; assertions below will flag it.
      }
      requests.push({
        path: req.url ?? '',
        authorization: req.headers.authorization,
        body,
      });
      response(body, res);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server!.once('error', reject);
    server!.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}/v1`;
}

function toolCallSse(response: import('node:http').ServerResponse): void {
  response.writeHead(200, {
    'content-type': 'text/event-stream',
    connection: 'keep-alive',
    'cache-control': 'no-cache',
  });
  const base = { id: 'chatcmpl-pi-fixture', object: 'chat.completion.chunk', created: 1, model: 'gpt-4o' };
  response.write(`data: ${JSON.stringify({
    ...base,
    choices: [{
      index: 0,
      delta: {
        role: 'assistant',
        tool_calls: [{
          index: 0,
          id: 'call-diff',
          type: 'function',
          function: { name: 'get_diff', arguments: '{}' },
        }],
      },
      finish_reason: null,
    }],
  })}\n\n`);
  response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
  response.end('data: [DONE]\n\n');
}

describe('Pi runtime guardrails', () => {
  it('stops at maxTurns after a tool turn and sends only the configured non-reasoning model request', async () => {
    workspace = mkdtempSync(join(tmpdir(), 'pi-runtime-'));
    const apiBase = await startServer((_body, response) => toolCallSse(response));

    await expect(runPiReview(input(apiBase), new AbortController().signal))
      .rejects.toThrow(/did not submit a valid review \(turns used: 1\/1\)/i);

    expect(requestCount).toBe(1);
    expect(requests[0].path).toBe('/v1/chat/completions');
    expect(requests[0].authorization).toBe('Bearer fixture-api-key');
    expect(requests[0].body).not.toHaveProperty('reasoning_effort');
    const toolNames = (requests[0].body.tools as Array<{ function: { name: string } }>).map((tool) => tool.function.name).sort();
    expect(toolNames).toEqual(['submit_review']);
  });

  it('does not resolve an ambient environment API key for remote providers', async () => {
    workspace = mkdtempSync(join(tmpdir(), 'pi-runtime-'));
    process.env.OPENAI_API_KEY = 'ambient-must-not-be-used';
    const task = input('https://api.openai.com/v1', {
      provider: { ...input('https://api.openai.com/v1').provider, apiKey: null },
    });

    await expect(runPiReview(task, new AbortController().signal)).rejects.toThrow(/API key is missing/i);
    expect(requestCount).toBe(0);
  });

  it('allows empty API key for local endpoints without using ambient env key', async () => {
    workspace = mkdtempSync(join(tmpdir(), 'pi-runtime-'));
    process.env.OPENAI_API_KEY = 'ambient-must-not-be-used';
    const apiBase = await startServer((_body, response) => {
      response.writeHead(200, {
        'content-type': 'text/event-stream',
        connection: 'keep-alive',
        'cache-control': 'no-cache',
      });
      const base = { id: 'chatcmpl-pi-local', object: 'chat.completion.chunk', created: 1, model: 'gpt-4o' };
      response.write(`data: ${JSON.stringify({
        ...base,
        choices: [{
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: [{
              index: 0,
              id: 'call-submit',
              type: 'function',
              function: {
                name: 'submit_review',
                arguments: JSON.stringify({ summary: 'Fixture review complete.', issues: [] }),
              },
            }],
          },
          finish_reason: null,
        }],
      })}\n\n`);
      response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
      response.end('data: [DONE]\n\n');
    });
    const task = input(apiBase, {
      provider: { ...input(apiBase).provider, apiKey: null },
    });

    const report = await runPiReview(task, new AbortController().signal);
    expect(report.report.summary).toBe('Fixture review complete.');
    expect(requestCount).toBe(1);
    expect(requests[0].authorization).not.toBe('Bearer ambient-must-not-be-used');
  });

  it('keeps provider transport retries disabled', async () => {
    workspace = mkdtempSync(join(tmpdir(), 'pi-runtime-'));
    const apiBase = await startServer((_body, response) => {
      response.writeHead(503, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'fixture unavailable' } }));
    });

    await expect(runPiReview(input(apiBase), new AbortController().signal)).rejects.toThrow(/fixture unavailable/i);
    expect(requestCount).toBe(1);
  });
});

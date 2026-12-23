import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PiInput } from './contracts.js';
import { PI_DEFAULTS } from './piConfig.js';
import { piLimitsFor } from './piLimits.js';
import { runPiReview } from './piRuntime.js';

const resources: Array<{ server: Server; workspace: string }> = [];
afterEach(async () => {
  await Promise.all(resources.splice(0).map(async ({ server, workspace }) => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(workspace, { recursive: true, force: true });
  }));
});

interface RecordedRequest { url?: string; headers: IncomingMessage['headers']; body: Record<string, unknown> }

async function startProvider(
  protocol: 'anthropic' | 'openai-responses',
  // Gateways often sit in front of the protocol route under their own prefix.
  prefix = '/v1',
) {
  const requests: RecordedRequest[] = [];
  const server = createServer(async (req, res) => {
    const body = await readJson(req);
    requests.push({ url: req.url, headers: req.headers, body });
    const turn = requests.length - 1;
    if (turn > 1) {
      res.writeHead(500).end('unexpected extra model request');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    const name = turn === 0 ? 'get_diff' : 'submit_review';
    const args = turn === 0 ? {} : { summary: 'ok', issues: [] };
    if (protocol === 'anthropic') writeAnthropicToolCall(res, turn + 1, name, args);
    else writeResponsesToolCall(res, turn + 1, name, args);
    res.end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Could not bind loopback provider');
  const workspace = mkdtempSync(join(tmpdir(), 'pi-protocol-test-'));
  resources.push({ server, workspace });
  return { requests, workspace, apiBase: `http://127.0.0.1:${address.port}${prefix}` };
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const parts: Buffer[] = [];
  for await (const part of req) parts.push(Buffer.isBuffer(part) ? part : Buffer.from(part));
  return JSON.parse(Buffer.concat(parts).toString('utf8')) as Record<string, unknown>;
}

function sendEvent(res: ServerResponse, event: string, data: unknown): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function writeAnthropicToolCall(res: ServerResponse, turn: number, name: string, args: object): void {
  sendEvent(res, 'message_start', {
    type: 'message_start', message: { id: `msg_${turn}`, type: 'message', role: 'assistant', model: 'test-model', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } },
  });
  sendEvent(res, 'content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `tool_${turn}`, name, input: {} } });
  sendEvent(res, 'content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(args) } });
  sendEvent(res, 'content_block_stop', { type: 'content_block_stop', index: 0 });
  sendEvent(res, 'message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 1 } });
  sendEvent(res, 'message_stop', { type: 'message_stop' });
}

function writeResponsesToolCall(res: ServerResponse, turn: number, name: string, args: object): void {
  const item = { id: `fc_${turn}`, type: 'function_call', status: 'completed', call_id: `call_${turn}`, name, arguments: JSON.stringify(args) };
  sendEvent(res, 'response.created', { type: 'response.created', response: { id: `resp_${turn}`, object: 'response', created_at: 1, model: 'test-model', status: 'in_progress', output: [] } });
  sendEvent(res, 'response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', arguments: '' } });
  sendEvent(res, 'response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', item_id: item.id, output_index: 0, delta: item.arguments });
  sendEvent(res, 'response.function_call_arguments.done', { type: 'response.function_call_arguments.done', item_id: item.id, output_index: 0, arguments: item.arguments });
  sendEvent(res, 'response.output_item.done', { type: 'response.output_item.done', output_index: 0, item });
  sendEvent(res, 'response.completed', { type: 'response.completed', response: { id: `resp_${turn}`, object: 'response', created_at: 1, model: 'test-model', status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
}

function makeInput(protocol: 'anthropic' | 'openai-responses', workspacePath: string, apiBase: string): PiInput {
  return {
    workspacePath,
    diff: 'diff --git a/example.ts b/example.ts\n--- a/example.ts\n+++ b/example.ts\n@@ -1 +1 @@\n-old\n+new\n',
    changedFiles: ['example.ts'],
    node: '0123456789abcdef0123456789abcdef01234567',
    provider: { name: `test-${protocol}`, apiBase, model: 'test-model', protocol, apiKey: 'local-test-key' },
    config: { ...PI_DEFAULTS, language: 'English', thinkingLevel: 'off', maxTurns: 4, timeoutSec: 20, useMemory: false, instructions: 'Review the provided test patch.' },
  };
}

async function assertProtocol(protocol: 'anthropic' | 'openai-responses'): Promise<void> {
  const { apiBase, requests, workspace } = await startProvider(protocol);
  const input = makeInput(protocol, workspace, apiBase);
  input.config.maxTurns = 2;
  const result = await runPiReview(input, new AbortController().signal);
  expect(requests[1].body.tools).toEqual([expect.objectContaining({ name: 'submit_review' })]);
  expect(result.report).toEqual({ summary: 'ok', issues: [] });
  expect(requests).toHaveLength(2);
  expect(requests.map(({ url }) => url)).toEqual(protocol === 'anthropic'
    ? ['/v1/messages?beta=true', '/v1/messages?beta=true']
    : ['/v1/responses', '/v1/responses']);
  for (const { headers, body } of requests) {
    if (protocol === 'anthropic') {
      expect(headers['x-api-key']).toBe('local-test-key');
      expect(headers.authorization).toBeUndefined();
      expect(body.model).toBe('test-model');
      expect(body.tools).toEqual(expect.arrayContaining([expect.objectContaining({ name: expect.any(String) })]));
    } else {
      expect(headers.authorization).toBe('Bearer local-test-key');
      expect(headers['x-api-key']).toBeUndefined();
      expect(body.model).toBe('test-model');
      expect(body.tools).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'function' })]));
    }
  }
  expect(JSON.stringify(requests[0]?.body)).toContain('get_diff');
  const second = JSON.stringify(requests[1]?.body);
  expect(second).toContain('submit_review');
  expect(second.match(/diff --git a\/example.ts/g)).toHaveLength(2);
  expect(second).not.toContain(workspace);
}

describe('Pi provider protocol interoperability', () => {
  it('uses the real Anthropic SDK stream, URL, auth header, and tool-call mapping against loopback SSE', async () => {
    await assertProtocol('anthropic');
  }, 30_000);

  it('uses the real OpenAI Responses SDK stream, URL, auth header, and tool-call mapping against loopback SSE', async () => {
    await assertProtocol('openai-responses');
  }, 30_000);

  it('counts Anthropic thinking inside the same per-turn output ceiling as the answer', async () => {
    const window = 6144;
    const { apiBase, requests, workspace } = await startProvider('anthropic');
    const input = makeInput('anthropic', workspace, apiBase);
    input.config = { ...input.config, contextWindow: window, reasoning: 'supported', thinkingLevel: 'high' };
    input.limits = piLimitsFor(window);
    await runPiReview(input, new AbortController().signal);

    expect(requests).toHaveLength(2);
    for (const { body } of requests) {
      expect(body.max_tokens).toBeLessThan(window - 256);
      expect(body.thinking).toMatchObject({ type: 'enabled' });
      const thinking = body.thinking as { budget_tokens: number };
      expect(thinking.budget_tokens).toBeGreaterThanOrEqual(1024);
      expect(thinking.budget_tokens).toBeLessThan(body.max_tokens as number);
    }
    expect(requests[1].body.max_tokens).toBeLessThan(requests[0].body.max_tokens as number);
  });

  it('does not send an Anthropic request with insufficient room for enabled thinking', async () => {
    const { apiBase, requests, workspace } = await startProvider('anthropic');
    const input = makeInput('anthropic', workspace, apiBase);
    input.config = { ...input.config, contextWindow: 2048, reasoning: 'supported', thinkingLevel: 'high' };
    input.limits = piLimitsFor(2048);
    await expect(runPiReview(input, new AbortController().signal)).rejects.toThrow(/minimum reasoning budget/);
    expect(requests).toHaveLength(0);
  });

  it('keeps a custom gateway prefix in front of the Anthropic route', async () => {
    const { apiBase, requests, workspace } = await startProvider('anthropic', '/team-a/api');
    const result = await runPiReview(makeInput('anthropic', workspace, apiBase), new AbortController().signal);
    expect(result.report).toEqual({ summary: 'ok', issues: [] });
    expect(requests.map(({ url }) => url)).toEqual([
      '/team-a/api/v1/messages?beta=true', '/team-a/api/v1/messages?beta=true',
    ]);
    expect(requests[1].headers['x-api-key']).toBe('local-test-key');
  }, 30_000);

  it('rewrites the SDK route for a gateway that serves Anthropic under another version prefix', async () => {
    const { apiBase, requests, workspace } = await startProvider('anthropic', '/v2');
    const result = await runPiReview(makeInput('anthropic', workspace, apiBase), new AbortController().signal);
    expect(result.report).toEqual({ summary: 'ok', issues: [] });
    // The SDK always appends /v1/messages; the gateway only knows /v2/messages.
    expect(requests.map(({ url }) => url)).toEqual(['/v2/messages?beta=true', '/v2/messages?beta=true']);
  }, 30_000);
});

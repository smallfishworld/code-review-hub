import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { callLlm, parseDistillOutput } from './distill.js';

let server: Server | undefined;
afterEach(async () => {
  if (server) await new Promise<void>((resolve) => { server!.closeAllConnections(); server!.close(() => resolve()); });
  server = undefined;
});

interface Seen { url: string; body: Record<string, unknown>; headers: IncomingHttpHeaders }

async function start(respond: (seen: Seen) => unknown): Promise<{ base: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const part of req) chunks.push(part);
    const entry: Seen = {
      url: req.url ?? '', body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>,
      headers: req.headers,
    };
    seen.push(entry);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(respond(entry)));
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

describe('memory distillation provider call', () => {
  it.each(['', '/v1'])('sends a Chat Completions body to the chat endpoint for base %s', async (suffix) => {
    const { base, seen } = await start(() => ({ choices: [{ message: { role: 'assistant', content: '[]' } }] }));
    const text = await callLlm({ apiBase: base + suffix, apiKey: 'k', model: 'm', protocol: 'openai', prompt: 'p', maxTokens: 77 });
    expect(text).toBe('[]');
    expect(seen[0].url).toBe('/v1/chat/completions');
    expect(seen[0].body).toEqual({ model: 'm', max_tokens: 77, messages: [{ role: 'user', content: 'p' }] });
    expect(seen[0].headers.authorization).toBe('Bearer k');
  });

  it('sends a Responses body and reads the raw output items', async () => {
    const { base, seen } = await start(() => ({
      output: [
        { type: 'reasoning', summary: [] },
        { type: 'message', content: [{ type: 'output_text', text: '[{"a":1}' }, { type: 'output_text', text: ']' }] },
      ],
    }));
    const text = await callLlm({ apiBase: base, apiKey: 'k', model: 'm', protocol: 'openai-responses', prompt: 'p', maxTokens: 77 });
    expect(text).toBe('[{"a":1}]');
    expect(seen[0].url).toBe('/v1/responses');
    expect(seen[0].body).toEqual({ model: 'm', max_output_tokens: 77, input: 'p' });
  });

  it('uses the Anthropic endpoint and API key header without doubling the route', async () => {
    const { base, seen } = await start(() => ({ content: [{ type: 'text', text: '[]' }] }));
    const text = await callLlm({ apiBase: `${base}/v1/messages`, apiKey: 'secret', model: 'm', protocol: 'anthropic', prompt: 'p' });
    expect(text).toBe('[]');
    expect(seen[0].url).toBe('/v1/messages');
    expect(seen[0].headers['x-api-key']).toBe('secret');
    expect(seen[0].headers.authorization).toBeUndefined();
    expect(seen[0].body).toMatchObject({ model: 'm', max_tokens: 2000, messages: [{ role: 'user', content: 'p' }] });
  });

  it('rejects an endpoint that is not http(s) before sending anything', async () => {
    const { base, seen } = await start(() => ({}));
    await expect(callLlm({ apiBase: base.replace('http:', 'file:'), apiKey: 'k', model: 'm', protocol: 'openai', prompt: 'p' }))
      .rejects.toThrow(/http\(s\)/);
    expect(seen).toHaveLength(0);
  });
});

describe('memory distillation output parsing', () => {
  const candidate = [{ kind: 'pitfall', scope: null, title: '折扣符号', body: '折扣用减法', confidence: 0.5 }];

  it('ignores inline reasoning blocks from Chat Completions models', () => {
    expect(parseDistillOutput('<think>see [1] above</think>\n' + JSON.stringify(candidate))).toHaveLength(1);
    expect(parseDistillOutput('<think>unfinished [reasoning')).toEqual([]);
    expect(parseDistillOutput('```json\n' + JSON.stringify(candidate) + '\n```')).toHaveLength(1);
  });
});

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

  it('omits auth headers for no-API-key local providers', async () => {
    const { base, seen } = await start(() => ({ choices: [{ message: { content: '[]' } }], content: [{ text: '[]' }] }));
    await callLlm({ apiBase: base, apiKey: null, model: 'qwen3:4b', protocol: 'openai', prompt: 'p' });
    expect(seen[0].headers.authorization).toBeUndefined();
    await callLlm({ apiBase: base, apiKey: '', model: 'local-claude', protocol: 'anthropic', prompt: 'p' });
    expect(seen[1].headers['x-api-key']).toBeUndefined();
  });

  it('uses max_completion_tokens for newer OpenAI reasoning/GPT-5 models unless overridden', async () => {
    const { base, seen } = await start(() => ({ choices: [{ message: { content: '[]' } }] }));
    await callLlm({ apiBase: base, apiKey: 'k', model: 'gpt-5', protocol: 'openai', prompt: 'p', maxTokens: 100 });
    expect(seen[0].body).toMatchObject({ model: 'gpt-5', max_completion_tokens: 100 });
    expect(seen[0].body).not.toHaveProperty('max_tokens');

    await callLlm({ apiBase: base, apiKey: 'k', model: 'gpt-5', protocol: 'openai', prompt: 'p', maxTokens: 100, maxTokensField: 'max_tokens' });
    expect(seen[1].body).toMatchObject({ model: 'gpt-5', max_tokens: 100 });
    expect(seen[1].body).not.toHaveProperty('max_completion_tokens');
  });

  it('throws an explicit truncation error when finish_reason is length and content is empty', async () => {
    const { base } = await start(() => ({
      choices: [{ finish_reason: 'length', message: { content: '', reasoning: 'thinking forever' } }],
    }));
    await expect(
      callLlm({ apiBase: base, apiKey: null, model: 'qwen3:4b', protocol: 'openai', prompt: 'p', maxTokens: 512 })
    ).rejects.toThrow(/max_tokens\(512\)/);
  });

  it('prepends /no_think for qwen3 models when disableThinking is true', async () => {
    const { base, seen } = await start(() => ({ choices: [{ message: { content: '[]' } }] }));
    await callLlm({ apiBase: base, apiKey: null, model: 'qwen3:4b-8k', protocol: 'openai', prompt: 'hello', disableThinking: true });
    expect((seen[0].body.messages as { content: string }[])[0].content).toBe('/no_think\nhello');

    await callLlm({ apiBase: base, apiKey: null, model: 'gpt-4o-mini', protocol: 'openai', prompt: 'hello', disableThinking: true });
    expect((seen[1].body.messages as { content: string }[])[0].content).toBe('hello');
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

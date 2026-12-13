import { describe, expect, it } from 'vitest';
import { normalizePiProviderUrls } from './piProvider.js';

describe('Pi SDK provider URL normalization', () => {
  it.each([
    ['openai', 'https://provider.example', 'https://provider.example/v1/chat/completions', 'https://provider.example/v1', false],
    ['openai', 'https://provider.example/v1', 'https://provider.example/v1/chat/completions', 'https://provider.example/v1', false],
    ['openai', 'https://provider.example/v1/chat/completions', 'https://provider.example/v1/chat/completions', 'https://provider.example/v1', false],
    ['openai-responses', 'https://provider.example', 'https://provider.example/v1/responses', 'https://provider.example/v1', false],
    ['openai-responses', 'https://provider.example/v1', 'https://provider.example/v1/responses', 'https://provider.example/v1', false],
    ['openai-responses', 'https://provider.example/v1/responses', 'https://provider.example/v1/responses', 'https://provider.example/v1', false],
    ['anthropic', 'https://provider.example', 'https://provider.example/v1/messages', 'https://provider.example', false],
    ['anthropic', 'https://provider.example/v1', 'https://provider.example/v1/messages', 'https://provider.example', false],
    ['anthropic', 'https://provider.example/v1/messages', 'https://provider.example/v1/messages', 'https://provider.example', false],
    ['anthropic', 'https://provider.example/messages', 'https://provider.example/messages', 'https://provider.example', true],
  ] as const)('normalizes %s apiBase %s', (protocol, apiBase, endpoint, sdkBaseUrl, rewriteAnthropicPath) => {
    expect(normalizePiProviderUrls(apiBase, protocol)).toEqual({
      endpoint,
      sdkBaseUrl,
      rewriteAnthropicPath,
    });
  });

  it('preserves a custom URL prefix while adding the protocol route', () => {
    expect(normalizePiProviderUrls('https://gateway.example/team-a', 'openai')).toMatchObject({
      endpoint: 'https://gateway.example/team-a/v1/chat/completions',
      sdkBaseUrl: 'https://gateway.example/team-a/v1',
    });
    expect(normalizePiProviderUrls('https://gateway.example/team-a/v2', 'anthropic')).toMatchObject({
      endpoint: 'https://gateway.example/team-a/v2/messages',
      sdkBaseUrl: 'https://gateway.example/team-a/v2',
      rewriteAnthropicPath: true,
    });
  });
});

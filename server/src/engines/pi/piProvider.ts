import { createModels, createProvider } from '@earendil-works/pi-ai';
import type { Api, Model, Models, ProviderStreams } from '@earendil-works/pi-ai';
import type { OcrProviderSettings } from '../../providers/ocrProviderConfig.js';
import type { PiConfig } from './contracts.js';

export interface PiModelRuntime {
  models: Models;
  model: Model<Api>;
  fetch: typeof globalThis.fetch;
  supportsReasoning: boolean;
}

export interface PiProviderUrls {
  /** URL the corresponding ocr provider probe constructs. */
  endpoint: string;
  /** Base URL to pass the SDK, which appends its own protocol route. */
  sdkBaseUrl: string;
  rewriteAnthropicPath: boolean;
}

/** Match providerTester.chatEndpoint while accounting for SDK-specific routes. */
export function normalizePiProviderUrls(apiBase: string, protocol: OcrProviderSettings['protocol']): PiProviderUrls {
  const base = apiBase.trim().replace(/\/+$/, '');
  const route = protocol === 'anthropic'
    ? '/messages'
    : protocol === 'openai'
      ? '/chat/completions'
      : protocol === 'openai-responses'
        ? '/responses'
        : undefined;
  if (!route) throw new Error(`Unsupported Pi provider protocol: ${String(protocol)}`);

  const endpoint = base.endsWith(route)
    ? base
    : /\/v\d+(?:beta\d*)?$/.test(base)
      ? `${base}${route}`
      : `${base}/v1${route}`;

  if (protocol === 'anthropic') {
    const sdkRoute = '/v1/messages';
    if (endpoint.endsWith(sdkRoute)) {
      return { endpoint, sdkBaseUrl: endpoint.slice(0, -sdkRoute.length), rewriteAnthropicPath: false };
    }
    return {
      endpoint,
      sdkBaseUrl: endpoint.slice(0, -route.length),
      rewriteAnthropicPath: true,
    };
  }
  return { endpoint, sdkBaseUrl: endpoint.slice(0, -route.length), rewriteAnthropicPath: false };
}

function supportsReasoning(settings: OcrProviderSettings): boolean {
  const model = settings.model.toLowerCase();
  if (settings.protocol === 'anthropic') return /claude-(?:3-7|4|[5-9]\d?)/.test(model);
  return /(?:^|[^a-z0-9])o(?:1|3|4)(?:[-._]|$)|\bgpt-5(?:[-._]|$)|deepseek.*r1|\bqwq\b|qwen.*thinking/.test(model);
}

/** Engine-level declarations about the selected model; either may be omitted. */
export interface PiModelOptions {
  reasoning: PiConfig['reasoning'];
  maxTokensField: PiConfig['maxTokensField'];
}

function createFetch(endpoint: string, rewriteAnthropicPath: boolean): typeof globalThis.fetch {
  if (!rewriteAnthropicPath) return globalThis.fetch.bind(globalThis);
  const target = new URL(endpoint);
  return async (input, init) => {
    const sourceUrl = input instanceof Request ? input.url : String(input);
    const requestUrl = new URL(sourceUrl);
    if (requestUrl.origin !== target.origin || !requestUrl.pathname.endsWith('/v1/messages')) {
      return globalThis.fetch(input, init);
    }
    requestUrl.pathname = target.pathname;
    requestUrl.search = target.search || requestUrl.search;
    if (input instanceof Request) {
      return globalThis.fetch(new Request(requestUrl, input), init);
    }
    return globalThis.fetch(requestUrl, init);
  };
}

/**
 * Construct a one-provider model catalog for this review. The provider auth
 * resolver only returns the key passed in the task payload; it never consults
 * pi-ai's ambient provider auth helpers.
 */
export async function createPiModelRuntime(
  settings: OcrProviderSettings,
  options: Partial<PiModelOptions> = {}
): Promise<PiModelRuntime> {
  const apiBase = typeof settings.apiBase === 'string' ? settings.apiBase.trim().replace(/\/+$/, '') : '';
  if (!apiBase) throw new Error('Pi provider apiBase is required');
  try {
    const baseUrl = new URL(apiBase);
    if (baseUrl.protocol !== 'http:' && baseUrl.protocol !== 'https:') {
      throw new Error('apiBase must use http or https');
    }
    if (baseUrl.username || baseUrl.password || baseUrl.hash || baseUrl.search) {
      throw new Error('apiBase must not contain credentials, a query or a fragment');
    }
  } catch (error) {
    throw new Error(`Invalid Pi provider apiBase: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }

  const apiKey = typeof settings.apiKey === 'string' ? settings.apiKey.trim() : '';
  if (!apiKey) throw new Error('Pi provider API key is missing');
  if (typeof settings.model !== 'string' || !settings.model.trim()) {
    throw new Error('Pi provider model is missing');
  }
  const urls = normalizePiProviderUrls(apiBase, settings.protocol);

  let providerId: string;
  let apiId: Api;
  let api: ProviderStreams;
  if (settings.protocol === 'anthropic') {
    providerId = 'anthropic';
    apiId = 'anthropic-messages';
    const module = await import('@earendil-works/pi-ai/api/anthropic-messages.lazy');
    api = module.anthropicMessagesApi({ claudeCodeToolNames: false });
  } else if (settings.protocol === 'openai') {
    providerId = 'openai';
    apiId = 'openai-completions';
    const module = await import('@earendil-works/pi-ai/api/openai-completions.lazy');
    api = module.openAICompletionsApi();
  } else if (settings.protocol === 'openai-responses') {
    providerId = 'openai';
    apiId = 'openai-responses';
    const module = await import('@earendil-works/pi-ai/api/openai-responses.lazy');
    api = module.openAIResponsesApi();
  } else {
    throw new Error(`Unsupported Pi provider protocol: ${String(settings.protocol)}`);
  }

  // An explicit declaration wins over the name heuristic.
  const reasoning = options.reasoning === 'none'
    ? false
    : options.reasoning === 'supported' ? true : supportsReasoning(settings);
  const model: Model<Api> = {
    id: settings.model.trim(),
    name: settings.model.trim(),
    api: apiId,
    provider: providerId,
    baseUrl: urls.sdkBaseUrl,
    reasoning,
    // Only a declaration turns "off" into a wire value: some OpenAI reasoning
    // models reject `none`, so name-matched models keep the V1 behaviour.
    ...(options.reasoning === 'supported' ? { thinkingLevelMap: { off: 'none' } } : {}),
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    // Not the declared window: the SDK keeps a fixed 4096-token margin, which
    // would leave a small local model no completion at all. Each request gets
    // its limit from the declared window instead (see completionRoom).
    contextWindow: 128_000,
    maxTokens: 8_192,
  };
  // Ollama-like servers ignore max_completion_tokens and then never stop generating.
  if (settings.protocol === 'openai' && options.maxTokensField === 'max_tokens') {
    Object.assign(model, { compat: { maxTokensField: 'max_tokens' } });
  }

  const provider = createProvider<Api>({
    id: providerId,
    name: settings.name || providerId,
    baseUrl: urls.sdkBaseUrl,
    auth: {
      apiKey: {
        name: `${settings.name || providerId} API key`,
        resolve: async () => ({ auth: { apiKey } }),
      },
    },
    models: [model],
    api,
  });
  // This runtime gets exactly one explicit provider and no process environment
  // or local provider credential discovery.
  const models = createModels({
    authContext: {
      env: async () => undefined,
      fileExists: async () => false,
    },
  });
  models.setProvider(provider);

  return {
    models,
    model,
    fetch: createFetch(urls.endpoint, urls.rewriteAnthropicPath),
    supportsReasoning: model.reasoning,
  };
}

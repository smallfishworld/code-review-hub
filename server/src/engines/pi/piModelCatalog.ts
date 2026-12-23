import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { OcrProviderSettings } from '../../providers/ocrProviderConfig.js';
import type { PiConfig } from './contracts.js';
import { DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_OUTPUT_TOKENS, DEFAULT_REASONING_MAX_OUTPUT_TOKENS } from './piLimits.js';

export interface CatalogModelEntry {
  id: string;
  api?: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
}

export interface ResolvedModelCapabilities {
  contextWindow: number;
  maxOutputTokens: number;
  reasoning: boolean;
  explicitReasoning: boolean;
  maxTokensField: 'default' | 'max_tokens';
  source: 'provider' | 'engine' | 'catalog' | 'default';
}

const require = createRequire(import.meta.url);
let catalogCache: Map<string, CatalogModelEntry[]> | null = null;

function protocolToApi(protocol?: string): string | undefined {
  if (protocol === 'anthropic') return 'anthropic-messages';
  if (protocol === 'openai') return 'openai-completions';
  if (protocol === 'openai-responses') return 'openai-responses';
  return undefined;
}

function loadCatalog(): Map<string, CatalogModelEntry[]> {
  if (catalogCache) return catalogCache;
  const map = new Map<string, CatalogModelEntry[]>();
  try {
    const pkgDir = dirname(require.resolve('@earendil-works/pi-ai/package.json'));
    const dataDir = join(pkgDir, 'dist', 'providers', 'data');
    for (const file of readdirSync(dataDir)) {
      if (!file.endsWith('.json')) continue;
      let parsed: Record<string, Record<string, Record<string, unknown>>>;
      try {
        parsed = JSON.parse(readFileSync(join(dataDir, file), 'utf8'));
      } catch {
        continue;
      }
      for (const [api, entries] of Object.entries(parsed)) {
        if (!entries || typeof entries !== 'object') continue;
        for (const raw of Object.values(entries)) {
          if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string') continue;
          const entry: CatalogModelEntry = {
            id: raw.id,
            api,
            contextWindow: typeof raw.contextWindow === 'number' && Number.isSafeInteger(raw.contextWindow)
              ? raw.contextWindow : undefined,
            maxTokens: typeof raw.maxTokens === 'number' && Number.isSafeInteger(raw.maxTokens)
              ? raw.maxTokens : undefined,
            reasoning: typeof raw.reasoning === 'boolean' ? raw.reasoning : undefined,
          };
          const key = raw.id.toLowerCase();
          const list = map.get(key) ?? [];
          list.push(entry);
          map.set(key, list);
        }
      }
    }
  } catch {
    // Missing or unreadable catalog is non-fatal: fall back to heuristics and defaults.
  }
  catalogCache = map;
  return map;
}

export function lookupModelCatalog(modelId: string, protocol?: string): CatalogModelEntry | undefined {
  const key = modelId.trim().toLowerCase();
  if (!key) return undefined;
  const entries = loadCatalog().get(key);
  if (!entries?.length) return undefined;
  const api = protocolToApi(protocol);
  return (api && entries.find((e) => e.api === api)) || entries[0];
}

export function detectReasoningByName(modelId: string, protocol?: string): boolean {
  const model = modelId.trim().toLowerCase();
  if (!model) return false;
  if (protocol === 'anthropic') return /claude-(?:3-7|4|[5-9]\d?)/.test(model);
  return /(?:^|[^a-z0-9])o(?:1|3|4)(?:[-._]|$)|\bgpt-5(?:[-._]|$)|deepseek.*(?:r1|reasoner)|\bqwq\b|qwen.*thinking|\bqwen3(?:[-._]|$)|\bglm-(?:4\.5|5)|\bkimi-k2|gemini-(?:2\.5|3)/.test(model);
}

/**
 * Resolve effective model capabilities with deterministic precedence:
 *   Provider explicit > Engine explicit (legacy compat) > pi-ai catalog > conservative default.
 */
export function resolveModelCapabilities(
  provider: Pick<OcrProviderSettings, 'model' | 'protocol' | 'contextWindow' | 'maxOutputTokens' | 'reasoning' | 'maxTokensField'>,
  engine?: Partial<Pick<PiConfig, 'contextWindow' | 'maxOutputTokens' | 'reasoning' | 'maxTokensField'>>
): ResolvedModelCapabilities {
  const catalog = lookupModelCatalog(provider.model, provider.protocol);

  // 1. Reasoning support
  let reasoning: boolean;
  let explicitReasoning = false;
  if (provider.reasoning === 'supported' || provider.reasoning === 'none') {
    reasoning = provider.reasoning === 'supported';
    explicitReasoning = provider.reasoning === 'supported';
  } else if (engine?.reasoning === 'supported' || engine?.reasoning === 'none') {
    reasoning = engine.reasoning === 'supported';
    explicitReasoning = engine.reasoning === 'supported';
  } else if (typeof catalog?.reasoning === 'boolean') {
    reasoning = catalog.reasoning;
  } else {
    reasoning = detectReasoningByName(provider.model, provider.protocol);
  }

  // 2. Context window
  let contextWindow: number;
  let source: ResolvedModelCapabilities['source'];
  if (typeof provider.contextWindow === 'number' && provider.contextWindow >= 2048) {
    contextWindow = provider.contextWindow;
    source = 'provider';
  } else if (typeof engine?.contextWindow === 'number' && engine.contextWindow >= 2048 && engine.contextWindow !== DEFAULT_CONTEXT_WINDOW) {
    contextWindow = engine.contextWindow;
    source = 'engine';
  } else if (catalog?.contextWindow && catalog.contextWindow >= 2048) {
    contextWindow = catalog.contextWindow;
    source = 'catalog';
  } else {
    contextWindow = typeof engine?.contextWindow === 'number' && engine.contextWindow >= 2048
      ? engine.contextWindow
      : DEFAULT_CONTEXT_WINDOW;
    source = 'default';
  }

  // 3. Max output tokens (never artificially capped at 8,192)
  let maxOutputTokens: number;
  if (typeof provider.maxOutputTokens === 'number' && provider.maxOutputTokens >= 256) {
    maxOutputTokens = provider.maxOutputTokens;
  } else if (typeof engine?.maxOutputTokens === 'number' && engine.maxOutputTokens >= 256) {
    maxOutputTokens = engine.maxOutputTokens;
  } else if (catalog?.maxTokens && catalog.maxTokens >= 256) {
    maxOutputTokens = catalog.maxTokens;
  } else {
    maxOutputTokens = reasoning ? DEFAULT_REASONING_MAX_OUTPUT_TOKENS : DEFAULT_MAX_OUTPUT_TOKENS;
  }
  maxOutputTokens = Math.min(maxOutputTokens, contextWindow);

  // 4. Output-limit wire parameter
  const maxTokensField: 'default' | 'max_tokens' =
    provider.maxTokensField === 'max_tokens' || provider.maxTokensField === 'default'
      ? provider.maxTokensField
      : engine?.maxTokensField === 'max_tokens'
        ? 'max_tokens'
        : 'default';

  return {
    contextWindow,
    maxOutputTokens,
    reasoning,
    explicitReasoning,
    maxTokensField,
    source,
  };
}

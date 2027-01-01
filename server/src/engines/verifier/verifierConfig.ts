import type Database from 'better-sqlite3';
import type { CredentialService } from '../../crypto/credentialService.js';
import {
  resolveProvider,
  resolveTaskProvider,
  type OcrProviderSettings,
} from '../../providers/ocrProviderConfig.js';

export const VERIFIER_CONFIG_KEY = 'review_verifier_config';

export type VerifierMode = 'auto' | 'context' | 'agent';
export type RepoVerifyOverride = 'off' | VerifierMode | null;

export interface VerifierConfig {
  enabled: boolean;
  mode: VerifierMode;
  providerId: number | null;
  allowDowngrade: boolean;
  allowRewrite: boolean;
  minRejectConfidence: number;
  highRiskRejectConfidence: number;
  contextTimeoutSec: number;
  agentTimeoutSec: number;
  maxAgentTurns: number;
}

export const DEFAULT_VERIFIER_CONFIG: VerifierConfig = {
  enabled: true,
  mode: 'auto',
  providerId: null,
  allowDowngrade: true,
  allowRewrite: true,
  minRejectConfidence: 0.75,
  highRiskRejectConfidence: 0.88,
  contextTimeoutSec: 90,
  agentTimeoutSec: 180,
  maxAgentTurns: 12,
};

export class VerifierConfigError extends Error {
  constructor(
    message: string,
    public readonly statusCode = 400
  ) {
    super(message);
  }
}

const VALID_MODES = new Set<VerifierMode>(['auto', 'context', 'agent']);
const VALID_OVERRIDES = new Set<string>(['off', 'auto', 'context', 'agent']);

function clampNum(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

export function normalizeRepoVerifyOverride(raw: unknown): RepoVerifyOverride {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'string' && VALID_OVERRIDES.has(raw)) {
    return raw as RepoVerifyOverride;
  }
  throw new VerifierConfigError('仓库二次核对策略必须是 inherit/off/auto/context/agent');
}

export function getVerifierConfig(db: Database.Database): VerifierConfig {
  const row = db
    .prepare('SELECT value FROM setting WHERE key = ?')
    .get(VERIFIER_CONFIG_KEY) as { value: string } | undefined;
  if (!row?.value) return { ...DEFAULT_VERIFIER_CONFIG };
  try {
    const parsed = JSON.parse(row.value) as Partial<VerifierConfig>;
    return {
      enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : DEFAULT_VERIFIER_CONFIG.enabled,
      mode: typeof parsed.mode === 'string' && VALID_MODES.has(parsed.mode as VerifierMode)
        ? (parsed.mode as VerifierMode)
        : DEFAULT_VERIFIER_CONFIG.mode,
      providerId:
        typeof parsed.providerId === 'number' && Number.isSafeInteger(parsed.providerId) && parsed.providerId > 0
          ? parsed.providerId
          : null,
      allowDowngrade:
        typeof parsed.allowDowngrade === 'boolean'
          ? parsed.allowDowngrade
          : DEFAULT_VERIFIER_CONFIG.allowDowngrade,
      allowRewrite:
        typeof parsed.allowRewrite === 'boolean'
          ? parsed.allowRewrite
          : DEFAULT_VERIFIER_CONFIG.allowRewrite,
      minRejectConfidence: clampNum(
        parsed.minRejectConfidence,
        DEFAULT_VERIFIER_CONFIG.minRejectConfidence,
        0.5,
        0.99
      ),
      highRiskRejectConfidence: clampNum(
        parsed.highRiskRejectConfidence,
        DEFAULT_VERIFIER_CONFIG.highRiskRejectConfidence,
        0.5,
        0.99
      ),
      contextTimeoutSec: clampInt(
        parsed.contextTimeoutSec,
        DEFAULT_VERIFIER_CONFIG.contextTimeoutSec,
        15,
        600
      ),
      agentTimeoutSec: clampInt(
        parsed.agentTimeoutSec,
        DEFAULT_VERIFIER_CONFIG.agentTimeoutSec,
        30,
        900
      ),
      maxAgentTurns: clampInt(
        parsed.maxAgentTurns,
        DEFAULT_VERIFIER_CONFIG.maxAgentTurns,
        3,
        24
      ),
    };
  } catch {
    return { ...DEFAULT_VERIFIER_CONFIG };
  }
}

export function saveVerifierConfig(
  db: Database.Database,
  input: Partial<VerifierConfig>
): VerifierConfig {
  const current = getVerifierConfig(db);
  const mode = input.mode !== undefined ? input.mode : current.mode;
  if (!VALID_MODES.has(mode)) {
    throw new VerifierConfigError('核对模式必须是 auto / context / agent');
  }
  let providerId = current.providerId;
  if (input.providerId !== undefined) {
    if (input.providerId === null || (input.providerId as unknown) === '') {
      providerId = null;
    } else if (
      typeof input.providerId === 'number' &&
      Number.isSafeInteger(input.providerId) &&
      input.providerId > 0
    ) {
      const exists = db.prepare('SELECT id FROM provider WHERE id = ?').get(input.providerId);
      if (!exists) throw new VerifierConfigError(`指定的核对 Provider #${input.providerId} 不存在`, 404);
      providerId = input.providerId;
    } else {
      throw new VerifierConfigError('providerId 必须是正整数或 null');
    }
  }

  const minRejectConfidence =
    input.minRejectConfidence !== undefined
      ? Number(input.minRejectConfidence)
      : current.minRejectConfidence;
  const highRiskRejectConfidence =
    input.highRiskRejectConfidence !== undefined
      ? Number(input.highRiskRejectConfidence)
      : current.highRiskRejectConfidence;
  if (!Number.isFinite(minRejectConfidence) || minRejectConfidence < 0.5 || minRejectConfidence > 0.99) {
    throw new VerifierConfigError('普通缺陷驳回置信度阈值需在 0.50–0.99 之间');
  }
  if (!Number.isFinite(highRiskRejectConfidence) || highRiskRejectConfidence < 0.5 || highRiskRejectConfidence > 0.99) {
    throw new VerifierConfigError('高危/安全缺陷驳回置信度阈值需在 0.50–0.99 之间');
  }

  const next: VerifierConfig = {
    enabled: input.enabled !== undefined ? Boolean(input.enabled) : current.enabled,
    mode,
    providerId,
    allowDowngrade:
      input.allowDowngrade !== undefined ? Boolean(input.allowDowngrade) : current.allowDowngrade,
    allowRewrite:
      input.allowRewrite !== undefined ? Boolean(input.allowRewrite) : current.allowRewrite,
    minRejectConfidence: Math.round(minRejectConfidence * 100) / 100,
    highRiskRejectConfidence: Math.round(Math.max(highRiskRejectConfidence, minRejectConfidence) * 100) / 100,
    contextTimeoutSec: clampInt(input.contextTimeoutSec, current.contextTimeoutSec, 15, 600),
    agentTimeoutSec: clampInt(input.agentTimeoutSec, current.agentTimeoutSec, 30, 900),
    maxAgentTurns: clampInt(input.maxAgentTurns, current.maxAgentTurns, 3, 24),
  };

  db.prepare(
    `INSERT INTO setting (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(VERIFIER_CONFIG_KEY, JSON.stringify(next));

  return next;
}

export function resolveEffectiveVerifierConfig(
  db: Database.Database,
  repoId: number
): VerifierConfig {
  const base = getVerifierConfig(db);
  const row = db
    .prepare('SELECT verify_override FROM repo WHERE id = ?')
    .get(repoId) as { verify_override: string | null } | undefined;
  const override = row?.verify_override ?? null;
  if (override === 'off') return { ...base, enabled: false };
  if (override === 'auto' || override === 'context' || override === 'agent') {
    return { ...base, enabled: true, mode: override };
  }
  return base;
}

export function resolveVerifierProvider(
  db: Database.Database,
  credentials: CredentialService,
  task: { repoId: number; providerId?: number },
  config: VerifierConfig
): { settings: OcrProviderSettings; label: string } | null {
  if (config.providerId !== null) {
    const chosen = resolveProvider(db, credentials, config.providerId);
    if (chosen) {
      return { settings: chosen, label: `${chosen.name} · ${chosen.model}` };
    }
  }
  const fallback = resolveTaskProvider(db, credentials, task);
  if (!fallback) return null;
  return { settings: fallback, label: `${fallback.name} · ${fallback.model}` };
}

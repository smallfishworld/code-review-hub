import type Database from 'better-sqlite3';
import { allowsEmptyApiKey, defaultProviderId } from '../../providers/ocrProviderConfig.js';
import { pickProviderForTask, type ProviderPoolEntry } from '../../providers/pool.js';

export const PI_PROTOCOLS = new Set(['openai', 'openai-responses', 'anthropic']);

/** Filter before balancing so a mixed OCR/Pi pool never picks a Bedrock entry for Pi. */
export function pickPiProvider(db: Database.Database, repoId: number): ProviderPoolEntry {
  type Candidate = {
    id: number;
    name: string;
    model: string;
    protocol: string;
    api_base: string;
    credential_id: number | null;
  };
  const asEntry = (p: Candidate) => ({ providerId: p.id, label: `${p.name} · ${p.model}` });
  const pool = db.prepare(
    `SELECT p.id, p.name, p.model, p.protocol, p.api_base, p.credential_id
     FROM repo_provider rp JOIN provider p ON p.id = rp.provider_id
     WHERE rp.repo_id = ? ORDER BY rp.position, p.id`
  ).all(repoId) as Candidate[];
  if (pool.length) {
    const supported = pool.filter((p) => PI_PROTOCOLS.has(p.protocol));
    if (!supported.length) throw new Error('Pi 不支持该仓库模型池的协议，请配置 OpenAI、Responses 或 Anthropic');
    const eligible = supported
      .filter((p) => p.credential_id !== null || allowsEmptyApiKey(p.api_base))
      .map(asEntry);
    const selected = pickProviderForTask(db, repoId, eligible);
    if (!selected) throw new Error('仓库模型池中支持 Pi 的模型均缺少 API 密钥');
    return selected;
  }
  const id = defaultProviderId(db);
  const provider = (id === null
    ? db.prepare('SELECT id, name, model, protocol, api_base, credential_id FROM provider ORDER BY id LIMIT 1').get()
    : db.prepare('SELECT id, name, model, protocol, api_base, credential_id FROM provider WHERE id = ?').get(id)
  ) as Candidate | undefined;
  if (!provider) throw new Error('Pi 评审需要在平台配置 LLM Provider');
  if (!PI_PROTOCOLS.has(provider.protocol)) throw new Error('Pi 不支持当前默认模型的协议');
  if (provider.credential_id === null && !allowsEmptyApiKey(provider.api_base)) {
    throw new Error('Pi 默认模型缺少 API 密钥');
  }
  return asEntry(provider);
}

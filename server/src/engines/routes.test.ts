import Fastify from 'fastify';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type Database from 'better-sqlite3';
import { CredentialService } from '../crypto/credentialService.js';
import { SecretStore } from '../crypto/secrets.js';
import { openDatabase } from '../db/database.js';
import { OCR_DEFAULTS } from './ocrConfig.js';
import { bootstrapEngines } from './registry.js';
import { buildEngineRoutes } from './routes.js';

let dir: string;
let db: Database.Database;
let app: ReturnType<typeof Fastify>;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'crp-engine-routes-'));
  db = openDatabase({ dataDir: dir });
  const credentials = new CredentialService(db, new SecretStore(join(dir, 'keys')));
  bootstrapEngines(db);
  app = Fastify();
  buildEngineRoutes(db, credentials, { dataDir: dir }).register(app);
  await app.ready();
});

afterEach(async () => {
  await app.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const listEngines = async () => (await app.inject({ method: 'GET', url: '/api/engines' })).json();

describe('ocr engine settings', () => {
  it('reports the defaults for the engine registered before the settings existed', async () => {
    expect(await listEngines()).toMatchObject([{ kind: 'ocr', config: OCR_DEFAULTS }]);
  });

  it('stores valid settings and keeps them across a rename', async () => {
    const url = '/api/engines/1';
    const capped = await app.inject({ method: 'PUT', url, payload: { config: { llmMaxConcurrency: 3 } } });
    expect(capped.statusCode).toBe(200);
    expect(capped.json().config).toEqual({ ...OCR_DEFAULTS, llmMaxConcurrency: 3 });

    // 0 is the explicit "no cap" value.
    const unlimited = await app.inject({
      method: 'PUT',
      url,
      payload: { config: { concurrency: 4, llmMaxConcurrency: 0, ruleMode: 'builtin', effort: 'low', instructions: 'Focus on memory' } },
    });
    expect(unlimited.json().config).toEqual({
      concurrency: 4,
      llmMaxConcurrency: 0,
      ruleMode: 'builtin',
      effort: 'low',
      instructions: 'Focus on memory',
    });

    const renamed = await app.inject({ method: 'PUT', url, payload: { name: 'ocr-renamed' } });
    expect(renamed.json().config).toEqual({
      concurrency: 4,
      llmMaxConcurrency: 0,
      ruleMode: 'builtin',
      effort: 'low',
      instructions: 'Focus on memory',
    });
    expect((await listEngines())[0]).toMatchObject({
      name: 'ocr-renamed',
      config: {
        concurrency: 4,
        llmMaxConcurrency: 0,
        ruleMode: 'builtin',
        effort: 'low',
        instructions: 'Focus on memory',
      },
    });
  });

  it.each([
    [{ llmMaxConcurrency: 65 }, 'LLM 请求并发上限须为 0 到 64 的整数（0 表示不限制）'],
    [{ llmMaxConcurrency: '3' }, 'LLM 请求并发上限须为 0 到 64 的整数（0 表示不限制）'],
    [{ concurrency: 0 }, '分组并发数须为 1 到 64 的整数'],
    [{ ruleMode: 'nope' }, '规则模式须为 focused 或 builtin'],
    [{ effort: 'max' }, '审查深度须为空或 low / medium / high'],
    [{ instructions: 42 }, '自定义评审规则须为不超过 8000 字符的文本'],
    [{ apiKey: 'secret' }, 'ocr 配置包含未知字段'],
    [null, 'ocr 配置必须是对象'],
  ])('rejects the invalid config %j and keeps the stored one', async (config, message) => {
    const res = await app.inject({ method: 'PUT', url: '/api/engines/1', payload: { config } });
    expect(res.statusCode).toBe(400);
    expect(res.json().message).toBe(message);
    expect((await listEngines())[0].config).toEqual(OCR_DEFAULTS);
  });

  it('validates the settings of a newly created ocr engine the same way', async () => {
    const url = '/api/engines';
    const payload = { name: 'ocr-fast', kind: 'ocr' };
    const invalid = await app.inject({ method: 'POST', url, payload: { ...payload, config: { concurrency: 999 } } });
    expect(invalid.statusCode).toBe(400);
    const created = await app.inject({
      method: 'POST', url, payload: { ...payload, config: { llmMaxConcurrency: 16, effort: 'low' } },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().config).toEqual({ ...OCR_DEFAULTS, llmMaxConcurrency: 16, effort: 'low' });
  });
});

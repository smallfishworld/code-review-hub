import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../db/database.js';
import { SecretStore } from '../crypto/secrets.js';
import { CredentialService } from '../crypto/credentialService.js';
import {
  buildOcrConfig,
  prepareOcrHome,
  prepareOcrHomeSvnConfig,
  writeSvnSimpleCredential,
  readSvnSimpleRealms,
  ocrHomeSvnDir,
  resolveProvider,
  resolveRepositoryProvider,
  resolveTaskProvider,
  defaultProviderId,
  allowsEmptyApiKey,
} from './ocrProviderConfig.js';
import { setRepoProviderPool } from './pool.js';
import type Database from 'better-sqlite3';

let dir: string;
let db: Database.Database;
let credentials: CredentialService;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'crp-ocrprov-'));
  db = openDatabase({ dataDir: join(dir, 'db') });
  credentials = new CredentialService(db, new SecretStore(join(dir, 'keys')));
});

afterEach(() => {
  db?.close();
  rmSync(dir, { recursive: true, force: true });
});

function addProvider(
  name: string,
  opts: { protocol?: string; key?: string; model?: string } = {}
): number {
  const credId = opts.key ? credentials.store(`provider:${name}`, 'llm', opts.key) : null;
  const info = db
    .prepare(
      `INSERT INTO provider (name, api_base, model, protocol, credential_id)
       VALUES (?, 'https://llm.example.com/v1', ?, ?, ?)`
    )
    .run(name, opts.model ?? 'model-a', opts.protocol ?? 'anthropic', credId);
  return Number(info.lastInsertRowid);
}

describe('ocr provider config bridge', () => {
  it('builds a custom_providers entry for a custom provider', () => {
    const cfg = buildOcrConfig({
      name: 'my-gateway',
      apiBase: 'https://gw.example.com/v1',
      model: 'm1',
      protocol: 'openai',
      apiKey: 'sk-1',
    });
    expect(cfg.provider).toBe('my-gateway');
    expect(cfg.custom_providers?.['my-gateway']).toEqual({
      url: 'https://gw.example.com/v1',
      model: 'm1',
      protocol: 'openai',
      api_key: 'sk-1',
    });
    expect(cfg.providers).toBeUndefined();
    // Report output language: ocr interpolates this into its review prompt
    // ("Always respond in <language>") — forces Chinese review comments.
    expect(cfg.language).toBe('中文（简体）');
  });

  it('builds a providers entry for the built-in anthropic provider', () => {
    const cfg = buildOcrConfig({
      name: 'anthropic',
      apiBase: 'https://api.anthropic.com',
      model: 'claude-sonnet',
      protocol: 'anthropic',
      apiKey: null,
    });
    expect(cfg.providers?.anthropic).toEqual({
      url: 'https://api.anthropic.com',
      model: 'claude-sonnet',
      protocol: 'anthropic',
    });
    expect(cfg.custom_providers).toBeUndefined();
  });

  it('resolves the default provider, falling back to the first row', () => {
    expect(resolveProvider(db, credentials)).toBeNull();
    const first = addProvider('first', { key: 'k1' });
    const second = addProvider('second', { key: 'k2' });

    const resolved = resolveProvider(db, credentials)!;
    expect(resolved.name).toBe('first');
    expect(resolved.apiKey).toBe('k1');

    db.prepare("INSERT INTO setting (key, value) VALUES ('default_provider_id', ?)").run(
      String(second)
    );
    expect(defaultProviderId(db)).toBe(second);
    expect(resolveProvider(db, credentials)!.name).toBe('second');
    expect(first).toBeGreaterThan(0);
  });

  it('writes an isolated ocr home with the provider config', () => {
    const prepared = prepareOcrHome(join(dir, 'data'), {
      name: 'gw',
      apiBase: 'https://gw/v1',
      model: 'm',
      protocol: 'anthropic',
      apiKey: 'secret',
    })!;
    expect(prepared.homeDir).toBe(join(dir, 'data', 'ocr-home'));
    expect(prepared.env.HOME).toBe(prepared.homeDir);
    expect(prepared.env.USERPROFILE).toBe(prepared.homeDir);

    const written = JSON.parse(
      readFileSync(join(prepared.homeDir, '.opencodereview', 'config.json'), 'utf8')
    ) as { provider: string; custom_providers: Record<string, { api_key: string }> };
    expect(written.provider).toBe('gw');
    expect(written.custom_providers.gw.api_key).toBe('secret');
  });

  it('uses the repository model pool and inherits the global default when the pool is cleared', () => {
    const global = addProvider('shared', { model: 'general' });
    const specific = addProvider('specific', { model: 'review' });
    db.prepare("INSERT INTO setting (key, value) VALUES ('default_provider_id', ?)").run(String(global));
    const id = Number(db.prepare(
      "INSERT INTO repo (type, url, name) VALUES ('svn', 'file:///repo', 'repo')"
    ).run().lastInsertRowid);
    setRepoProviderPool(db, id, [specific]);
    expect(resolveRepositoryProvider(db, credentials, id)).toMatchObject({ name: 'specific', model: 'review' });
    setRepoProviderPool(db, id, []);
    expect(resolveRepositoryProvider(db, credentials, id)).toMatchObject({ name: 'shared', model: 'general' });
    setRepoProviderPool(db, id, [specific]);
    db.prepare('DELETE FROM provider WHERE id = ?').run(specific);
    expect(resolveRepositoryProvider(db, credentials, id)).toMatchObject({ name: 'shared', model: 'general' });
  });

  it('resolves a task-bound provider from the repo pool, falling back down the chain', () => {
    const global = addProvider('shared', { model: 'general' });
    const primary = addProvider('primary', { model: 'm-primary' });
    const secondary = addProvider('secondary', { model: 'm-secondary' });
    db.prepare("INSERT INTO setting (key, value) VALUES ('default_provider_id', ?)").run(String(global));
    const repoId = Number(
      db.prepare("INSERT INTO repo (type, url, name) VALUES ('svn', 'file:///repo', 'repo')")
        .run().lastInsertRowid
    );
    setRepoProviderPool(db, repoId, [primary, secondary]);

    // Task was bound to the secondary model at enqueue time.
    expect(resolveTaskProvider(db, credentials, { repoId, providerId: secondary }))
      .toMatchObject({ name: 'secondary', model: 'm-secondary' });
    // A legacy task (no binding) inherits the pool's primary, not the global.
    expect(resolveTaskProvider(db, credentials, { repoId }))
      .toMatchObject({ name: 'primary', model: 'm-primary' });
    // Deleting the task's provider degrades to the pool primary.
    db.prepare('DELETE FROM provider WHERE id = ?').run(secondary);
    expect(resolveTaskProvider(db, credentials, { repoId, providerId: secondary }))
      .toMatchObject({ name: 'primary', model: 'm-primary' });
    // Emptying the pool falls back to the global default.
    setRepoProviderPool(db, repoId, []);
    expect(resolveRepositoryProvider(db, credentials, repoId))
      .toMatchObject({ name: 'shared', model: 'general' });
    expect(resolveTaskProvider(db, credentials, { repoId }))
      .toMatchObject({ name: 'shared', model: 'general' });
  });

  it('returns null when no provider is configured', () => {
    expect(prepareOcrHome(join(dir, 'data'), null)).toBeNull();
  });

  it('writes svn config pinning plaintext credential storage', () => {
    const home = join(dir, 'home');
    prepareOcrHomeSvnConfig(home);
    const config = readFileSync(join(ocrHomeSvnDir(home), 'config'), 'utf8');
    expect(config).toContain('store-passwords = yes');
    expect(config).toContain('store-plaintext-passwords = yes');
    // servers (cert trust) must still be written alongside config
    expect(readFileSync(join(ocrHomeSvnDir(home), 'servers'), 'utf8'))
      .toContain('trust-server-cert-failures');
  });

  it('writes and reads back a plain svn.simple credential entry', () => {
    const home = join(dir, 'home');
    prepareOcrHomeSvnConfig(home);
    const realm = '<https://192.0.0.121:443> SVN-Thermography';
    const path = writeSvnSimpleCredential(home, realm, 'yuwenxuan', 'p@ss 密码');
    // File name is md5(realm), svn's convention for svn.simple entries.
    expect(path).toBe(join(ocrHomeSvnDir(home), 'auth', 'svn.simple', 'b533d28b3df3e9374ac47b17bd8c5c92'));
    const content = readFileSync(path, 'utf8');
    // No wincrypt: a plain entry carries a plaintext password, so any svn
    // build (1.14-seeded store read by 1.15 runner, etc.) can use it.
    expect(content).not.toContain('wincrypt');
    expect(content).toContain('svn:realmstring');
    // passtype MUST be "simple": svn's auth provider reads this key to decide
    // whether the entry is usable. An empty value makes svn skip the file and
    // fail with E170001 "Can't get username or password" (verified against
    // svn 1.15); this regression broke every intranet review.
    expect(content).toBe(
      'K 8\npasstype\nV 6\nsimple\n' +
      'K 8\npassword\nV 11\np@ss 密码\n' +
      'K 15\nsvn:realmstring\nV 42\n<https://192.0.0.121:443> SVN-Thermography\n' +
      'K 8\nusername\nV 9\nyuwenxuan\n' +
      'END\n'
    );
    const realms = readSvnSimpleRealms(home);
    expect(realms).toHaveLength(1);
    expect(realms[0].realm).toBe(realm);
    expect(realms[0].username).toBe('yuwenxuan');
    // Rewriting the same realm overwrites (rotated password wins)
    writeSvnSimpleCredential(home, realm, 'yuwenxuan', 'new');
    expect(readSvnSimpleRealms(home)).toHaveLength(1);
  });

  it('round-trips a non-ASCII realm without truncation (byte-length headers)', () => {
    const home = join(dir, 'home');
    prepareOcrHomeSvnConfig(home);
    // Realm with multi-byte chars: svn writes BYTE lengths in the V header;
    // the reader must slice by bytes or the realm is truncated.
    const realm = '<https://svn.内部网.example:443> 代码评审';
    writeSvnSimpleCredential(home, realm, '用户甲', '密码密码');
    const realms = readSvnSimpleRealms(home);
    expect(realms).toHaveLength(1);
    expect(realms[0].realm).toBe(realm);
    expect(realms[0].username).toBe('用户甲');
  });

  it('skips corrupt svn.simple entries when reading realms', () => {
    const home = join(dir, 'home');
    prepareOcrHomeSvnConfig(home);
    writeSvnSimpleCredential(home, '<https://x> R', 'u', 'p');
    // A garbage file without a realm block is skipped, not fatal.
    const bad = join(ocrHomeSvnDir(home), 'auth', 'svn.simple', 'garbage');
    writeFileSync(bad, 'not a credential file', 'utf8');
    const realms = readSvnSimpleRealms(home);
    expect(realms).toHaveLength(1);
    expect(realms[0].realm).toBe('<https://x> R');
  });

  it('allows empty API keys only for loopback, local and RFC1918 endpoints', () => {
    for (const url of [
      'http://localhost:11434/v1',
      'http://127.0.0.1:11434/v1',
      'http://[::1]:11434/v1',
      'http://0.0.0.0:11434/v1',
      'http://host.docker.internal:11434/v1',
      'http://ollama.local:11434/v1',
      'http://dev.localhost:8080/v1',
      'http://192.168.1.10:8000/v1',
      'http://10.0.0.5:8000/v1',
      'http://172.16.0.1:8000/v1',
      'https://172.31.255.254/v1',
    ]) {
      expect(allowsEmptyApiKey(url), url).toBe(true);
    }
    for (const url of [
      'https://api.openai.com/v1',
      'https://172.32.0.1/v1',
      'https://172.15.0.1/v1',
      'https://192.169.1.1/v1',
      'ftp://127.0.0.1/v1',
      'unused',
      '',
    ]) {
      expect(allowsEmptyApiKey(url), url).toBe(false);
    }
  });
});

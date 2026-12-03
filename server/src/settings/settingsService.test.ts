import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import os from 'node:os';
import { openDatabase } from '../db/database.js';
import { SettingsService, SettingsError, PUBLIC_BASE_URL_KEY } from './settingsService.js';
import type Database from 'better-sqlite3';

let dir: string;
let db: Database.Database;
let settings: SettingsService;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'crp-settings-'));
  db = openDatabase({ dataDir: join(dir, 'db') });
  settings = new SettingsService(db, { fallbackBaseUrl: 'http://localhost:3000' });
});

afterEach(() => {
  vi.unstubAllEnvs();
  db?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('normalizeBaseUrl', () => {
  it('accepts IPs, DNS names and single-label computer names', () => {
    expect(settings.normalizeBaseUrl('http://192.168.1.10:3000')).toBe('http://192.168.1.10:3000');
    expect(settings.normalizeBaseUrl('https://review.example.com')).toBe('https://review.example.com');
    expect(settings.normalizeBaseUrl('http://CRP-SRV:3000')).toBe('http://CRP-SRV:3000');
    expect(settings.normalizeBaseUrl(' http://crp.local/ ')).toBe('http://crp.local');
  });

  it('keeps a path prefix and strips trailing slashes', () => {
    expect(settings.normalizeBaseUrl('https://x.com/cr/')).toBe('https://x.com/cr');
    expect(settings.normalizeBaseUrl('http://a:1///')).toBe('http://a:1');
  });

  it('treats empty / missing input as "clear"', () => {
    expect(settings.normalizeBaseUrl('')).toBe('');
    expect(settings.normalizeBaseUrl('   ')).toBe('');
    expect(settings.normalizeBaseUrl(undefined)).toBe('');
    expect(settings.normalizeBaseUrl(null)).toBe('');
  });

  it('rejects non-http schemes, malformed urls and query/hash parts', () => {
    expect(() => settings.normalizeBaseUrl('ftp://x')).toThrow(SettingsError);
    expect(() => settings.normalizeBaseUrl('not a url')).toThrow(SettingsError);
    expect(() => settings.normalizeBaseUrl('http://')).toThrow(SettingsError);
    expect(() => settings.normalizeBaseUrl('http://x.com/?a=1')).toThrow(SettingsError);
    expect(() => settings.normalizeBaseUrl('http://x.com/#frag')).toThrow(SettingsError);
  });
});

describe('setBaseUrl / resolveBaseUrl', () => {
  it('resolves to the fallback when nothing is set', () => {
    expect(settings.resolveBaseUrl()).toEqual({
      value: null,
      effective: 'http://localhost:3000',
      source: 'default',
    });
  });

  it('env var wins over the fallback, DB setting wins over env', () => {
    vi.stubEnv('PUBLIC_BASE_URL', 'http://env.example:8000/');
    expect(settings.resolveBaseUrl()).toEqual({
      value: null,
      effective: 'http://env.example:8000',
      source: 'env',
    });

    settings.setBaseUrl('http://db.example:9000');
    expect(settings.resolveBaseUrl()).toEqual({
      value: 'http://db.example:9000',
      effective: 'http://db.example:9000',
      source: 'setting',
    });
  });

  it('env is read at call time, not construction time', () => {
    expect(settings.resolveBaseUrl().source).toBe('default');
    vi.stubEnv('PUBLIC_BASE_URL', 'http://late.example');
    expect(settings.resolveBaseUrl()).toEqual({
      value: null,
      effective: 'http://late.example',
      source: 'env',
    });
  });

  it('persists normalized values and clears by deleting the row', () => {
    settings.setBaseUrl('http://a:1/');
    expect(
      (db.prepare('SELECT value FROM setting WHERE key = ?').get(PUBLIC_BASE_URL_KEY) as { value: string })
        .value
    ).toBe('http://a:1');

    settings.setBaseUrl('');
    expect(db.prepare('SELECT value FROM setting WHERE key = ?').get(PUBLIC_BASE_URL_KEY)).toBeUndefined();
    expect(settings.resolveBaseUrl().value).toBeNull();
  });

  it('rejects invalid values without touching the stored row', () => {
    settings.setBaseUrl('http://good.example');
    expect(() => settings.setBaseUrl('ftp://bad')).toThrow(SettingsError);
    expect(settings.resolveBaseUrl()).toEqual({
      value: 'http://good.example',
      effective: 'http://good.example',
      source: 'setting',
    });
  });
});

describe('networkInfo', () => {
  it('returns the hostname and deduplicated non-internal IPv4 addresses', () => {
    const info = settings.networkInfo();
    expect(info.hostname).toBe(os.hostname());
    expect(Array.isArray(info.addresses)).toBe(true);
    for (const a of info.addresses) {
      expect(a.address).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
      expect(a.address).not.toBe('127.0.0.1');
      expect(a.name.length).toBeGreaterThan(0);
    }
    const seen = new Set(info.addresses.map((a) => a.address));
    expect(seen.size).toBe(info.addresses.length);
  });
});

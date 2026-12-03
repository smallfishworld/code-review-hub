import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { openDatabase } from '../db/database.js';
import { buildAuthRoutes } from '../auth/authRoutes.js';
import { SettingsService } from './settingsService.js';
import { buildSettingsRoutes } from './settingsRoutes.js';
import type Database from 'better-sqlite3';

let dir: string;
let db: Database.Database;
let settings: SettingsService;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'crp-set-routes-'));
  db = openDatabase({ dataDir: join(dir, 'db') });
  settings = new SettingsService(db, { fallbackBaseUrl: 'http://localhost:3000' });
});

afterEach(() => {
  vi.unstubAllEnvs();
  db?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('settings routes (functional)', () => {
  it('GET returns the default resolution when nothing is configured', async () => {
    const app = Fastify();
    buildSettingsRoutes(db, settings).register(app);
    await app.ready();

    const res = await app.inject({ method: 'GET', url: '/api/admin/settings/base-url' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ value: null, effective: 'http://localhost:3000', source: 'default' });
    await app.close();
  });

  it('PUT persists a normalized value and reports source=setting; empty clears', async () => {
    const app = Fastify();
    buildSettingsRoutes(db, settings).register(app);
    await app.ready();

    const put = await app.inject({
      method: 'PUT',
      url: '/api/admin/settings/base-url',
      payload: { value: 'http://10.0.0.5:8000/' },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toEqual({ value: 'http://10.0.0.5:8000', effective: 'http://10.0.0.5:8000', source: 'setting' });

    const get = await app.inject({ method: 'GET', url: '/api/admin/settings/base-url' });
    expect((get.json() as { source: string }).source).toBe('setting');

    const clear = await app.inject({
      method: 'PUT',
      url: '/api/admin/settings/base-url',
      payload: { value: '' },
    });
    expect(clear.statusCode).toBe(200);
    expect((clear.json() as { source: string }).source).toBe('default');
    await app.close();
  });

  it('PUT rejects invalid urls with a 400 and the validation message', async () => {
    const app = Fastify();
    buildSettingsRoutes(db, settings).register(app);
    await app.ready();

    const res = await app.inject({
      method: 'PUT',
      url: '/api/admin/settings/base-url',
      payload: { value: 'ftp://nope' },
    });
    expect(res.statusCode).toBe(400);
    expect((res.json() as { message: string }).message).toContain('http://');
    await app.close();
  });
});

describe('settings routes (guard)', () => {
  it('requires a session and permits user-managers end-to-end', async () => {
    const app = Fastify();
    const auth = buildAuthRoutes(db, { loginRequired: true });
    auth.register(app);
    auth.auth.bootstrapAdminForTest('admin', 'AdminPass123!');
    buildSettingsRoutes(db, settings).register(app);
    await app.ready();

    // No token → 401 (the guard applies to the new paths).
    expect((await app.inject({ method: 'GET', url: '/api/admin/settings/base-url' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/admin/settings/network' })).statusCode).toBe(401);

    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'admin', password: 'AdminPass123!' },
    });
    expect(login.statusCode).toBe(200);
    const { token } = login.json() as { token: string };
    const headers = { authorization: `Bearer ${token}` };

    // The routes bootstrap created this admin with must_change_password=1;
    // complete the forced change before calling protected APIs.
    const ch = await app.inject({
      method: 'POST',
      url: '/api/me/password',
      headers,
      payload: { currentPassword: 'AdminPass123!', password: 'NewPass123!' },
    });
    expect(ch.statusCode).toBe(200);

    const res = await app.inject({ method: 'GET', url: '/api/admin/settings/base-url', headers });
    expect(res.statusCode).toBe(200);
    const net = await app.inject({ method: 'GET', url: '/api/admin/settings/network', headers });
    expect(net.statusCode).toBe(200);
    expect(typeof (net.json() as { hostname: string }).hostname).toBe('string');
    await app.close();
  });
});

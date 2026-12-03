import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { ADMIN_USERNAME, INITIAL_ADMIN_PASSWORD_FILE } from '../auth/authenticator.js';

it.each(['generated', 'configured'])('keeps the %s bootstrap password out of process output and logs', async (kind) => {
  const dir = mkdtempSync(join(tmpdir(), 'crp-startup-'));
  const configured = kind === 'configured' ? `Bootstrap3${randomBytes(8).toString('hex')}` : '';
  const child = spawn(process.execPath, ['--import', 'tsx', 'server/src/index.ts'], {
    env: {
      ...process.env,
      DATA_DIR: dir,
      HOST: '127.0.0.1',
      PORT: '0',
      AUTH_REQUIRED: 'true',
      INIT_ADMIN_PASSWORD: configured,
      LOG_LEVEL: 'info',
      OPEN_BROWSER: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const closed = once(child, 'close');
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (s: string) => { stdout += s; });
  child.stderr.setEncoding('utf8').on('data', (s: string) => { stderr += s; });
  const runtimeLogs = () => {
    const logDir = join(dir, 'logs');
    return existsSync(logDir)
      ? readdirSync(logDir).filter((name) => name.endsWith('.log'))
          .map((name) => readFileSync(join(logDir, name), 'utf8')).join('\n')
      : '';
  };
  try {
    await expect.poll(() => Number(/Server listening at http:\/\/127\.0\.0\.1:(\d+)/.exec(runtimeLogs())?.[1] ?? 0), {
      timeout: 18_000,
      interval: 50,
    }).toBeGreaterThan(0);
    const url = /Server listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(runtimeLogs())?.[1];
    expect(url).toBeDefined();
    const passwordFile = join(dir, INITIAL_ADMIN_PASSWORD_FILE);
    expect(existsSync(passwordFile)).toBe(kind === 'generated');
    const password = configured || /^初始密码：(.+)$/m.exec(readFileSync(passwordFile, 'utf8'))?.[1] || '';
    expect(password.length).toBeGreaterThanOrEqual(8);

    const post = (path: string, data: object, token?: string) =>
      fetch(`${url}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(data),
        signal: AbortSignal.timeout(3000),
      });
    const login = (password: string) => post('/api/auth/login', { username: ADMIN_USERNAME, password });
    const first = await login(password);
    expect(first.status).toBe(200);
    const session = await first.json() as { token: string; user: { mustChangePassword: boolean } };
    expect(session.user.mustChangePassword).toBe(true);
    const replacement = `Replacement4${randomBytes(8).toString('hex')}`;
    expect((await post('/api/me/password', { currentPassword: password, password: replacement }, session.token)).status).toBe(200);
    expect(existsSync(passwordFile)).toBe(false);
    expect((await login(password)).status).toBe(401);
    expect((await login(replacement)).status).toBe(200);
    expect(stdout.includes(ADMIN_USERNAME)).toBe(true);
    expect(runtimeLogs().includes('首次启动已自动创建')).toBe(true);
    expect(stdout.includes(password), 'stdout must not contain the bootstrap password').toBe(false);
    expect(stderr.includes(password), 'stderr must not contain the bootstrap password').toBe(false);
    expect(runtimeLogs().includes(password), 'runtime logs must not contain the bootstrap password').toBe(false);
  } finally {
    child.kill();
    await closed;
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

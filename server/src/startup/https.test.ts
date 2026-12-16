import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { readHttpsOptions } from './https.js';

it('preserves HTTP by default but never silently skips a partial TLS configuration', () => {
  expect(readHttpsOptions({}, null)).toBeUndefined();
  expect(() => readHttpsOptions({ HTTPS_KEY_FILE: 'key.pem' }, null)).toThrow('HTTPS_CERT_FILE');
  expect(() => readHttpsOptions({ HTTPS_CERT_FILE: 'cert.pem' }, null)).toThrow('HTTPS_KEY_FILE');
});

it('loads TLS files from private storage and refuses keys inside the web root', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-tls-'));
  try {
    const root = join(dir, 'dist');
    mkdirSync(root);
    const env = { HTTPS_CERT_FILE: join(dir, 'cert.pem'), HTTPS_KEY_FILE: join(dir, 'key.pem') };
    writeFileSync(env.HTTPS_CERT_FILE, 'fixture certificate');
    expect(() => readHttpsOptions(env, root)).toThrow();
    writeFileSync(env.HTTPS_KEY_FILE, 'fixture key');
    expect(readHttpsOptions(env, root)).toEqual({ cert: Buffer.from('fixture certificate'), key: Buffer.from('fixture key') });
    env.HTTPS_KEY_FILE = join(root, 'private.pem');
    writeFileSync(env.HTTPS_KEY_FILE, 'not a real key');
    expect(() => readHttpsOptions(env, root)).toThrow('HTTPS_KEY_FILE');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

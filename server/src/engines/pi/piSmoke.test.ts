import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe.each(['smoke.mjs', 'smoke-pi.mjs'])('%s scratch ownership', (script) => {
  it.each(['0', '1'])('preserves existing files after startup fails with SMOKE_KEEP=%s', (keep) => {
    const parent = mkdtempSync(join(tmpdir(), 'smoke-scratch-test-'));
    try {
      const sentinel = join(parent, 'user-data.txt');
      writeFileSync(sentinel, 'keep me');
      const result = spawnSync(process.execPath, [resolve('scripts', script)], {
        env: {
          ...process.env, BASE_URL: 'http://127.0.0.1:9', SMOKE_DIR: parent, SMOKE_KEEP: keep,
          SMOKE_SERVER_CMD: '', SMOKE_DATA_DIR: '', SMOKE_LLM_BASE: '',
        },
        encoding: 'utf8',
        timeout: 10_000,
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('SMOKE FAILED');
      const scratch = result.stdout.match(/^scratch:\s+(.+)$/m)?.[1] ?? '';
      expect(dirname(scratch)).toBe(parent);
      expect(basename(scratch)).toMatch(/^crp-smoke-/);
      expect(readFileSync(sentinel, 'utf8')).toBe('keep me');
      const expected = keep === '1' ? [basename(scratch), 'user-data.txt'] : ['user-data.txt'];
      expect(readdirSync(parent).sort()).toEqual(expected);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  }, 15_000);
});

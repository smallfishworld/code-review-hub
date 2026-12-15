import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runReviewHookCommand } from './reviewHook.js';

describe('runReviewHookCommand', () => {
  const dirs: string[] = [];

  function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'crh-hook-test-'));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('executes command in workspace cwd with injected env vars', async () => {
    const dir = tempDir();
    const outFile = join(dir, 'hook.txt');
    const res = await runReviewHookCommand({
      phase: 'pre',
      command: `node -e "const fs=require('fs'); fs.writeFileSync('hook.txt', process.env.CRH_HOOK_PHASE + ':' + process.env.CRH_REVIEW_NODE)"`,
      cwd: dir,
      env: { CRH_HOOK_PHASE: 'pre', CRH_REVIEW_NODE: 'r42' },
    });

    expect(res.ok).toBe(true);
    expect(res.exitCode).toBe(0);
    expect(readFileSync(outFile, 'utf8')).toBe('pre:r42');
  });

  it('returns failure with exit code and stderr tail on non-zero exit', async () => {
    const dir = tempDir();
    const res = await runReviewHookCommand({
      phase: 'pre',
      command: `node -e "console.error('boom'); process.exit(2)"`,
      cwd: dir,
    });

    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(2);
    expect(res.error).toContain('退出码 2');
    expect(res.error).toContain('boom');
  });

  it('aborts cleanly when timeout is exceeded', async () => {
    const dir = tempDir();
    const res = await runReviewHookCommand({
      phase: 'post',
      command: `node -e "setTimeout(() => {}, 10000)"`,
      cwd: dir,
      timeoutMs: 100,
    });

    expect(res.ok).toBe(false);
    expect(res.timedOut).toBe(true);
    expect(res.error).toContain('超时');
  });
});

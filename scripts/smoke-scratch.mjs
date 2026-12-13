import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Create a run-owned directory beneath SMOKE_DIR (or the system temp dir). */
export function createSmokeScratch(baseDir, prefix = 'crp-smoke-') {
  const parent = baseDir ?? tmpdir();
  mkdirSync(parent, { recursive: true });
  const path = mkdtempSync(join(parent, prefix));
  return {
    path,
    cleanup(keep) {
      if (!keep) rmSync(path, { recursive: true, force: true });
    },
  };
}

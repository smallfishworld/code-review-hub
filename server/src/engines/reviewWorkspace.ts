import { ensureGitClone, gitFetchBranch, gitPrepareCommit, gitResolveSha, type GitRunOptions } from '../vcs/git.js';
import { ensureSvnWorkspace, svnUpdate } from '../vcs/svn.js';
import type { PrepareContext } from './types.js';

export function vcsOptions(ctx: PrepareContext): GitRunOptions {
  return {
    signal: ctx.signal,
    onSpawn: (child) => ctx.onSpawn({ kill: () => { if (!ctx.signal?.aborted) child.kill(); } }),
  };
}

/** Synchronize an exclusively leased slot. Only OCR needs a persistent SVN auth cache. */
export async function prepareReviewWorkspace(
  ctx: PrepareContext, path: string, ocrHome?: Record<string, string>
): Promise<void> {
  const node = validatedNode(ctx.auth.type, ctx.task.node);
  const opts = vcsOptions(ctx);
  if (ctx.auth.type === 'svn') {
    const svnOptions = { ...opts, env: ocrHome, cacheAuth: Boolean(ocrHome) };
    await ensureSvnWorkspace(path, ctx.auth.url, ctx.auth, svnOptions);
    await svnUpdate(path, Number(node), ctx.auth, { ...opts, env: ocrHome });
    return;
  }
  await ensureGitClone(path, ctx.auth.url, ctx.auth, opts);
  await gitFetchBranch(path, ctx.auth.url, ctx.auth.branch ?? 'main', ctx.auth, opts);
  const full = (await gitResolveSha(path, node, opts)) ?? node;
  await gitPrepareCommit(path, ctx.auth.url, full, ctx.auth, opts);
}

/**
 * Validate the revision/commit argument before it reaches a CLI arg vector.
 * SVN nodes are bare revision numbers; git nodes are hex SHAs (4-40 chars).
 * Task nodes are validated upstream too — this is the last line of defense
 * so no value starting with '-' can ever be parsed as an option by a VCS command.
 */
export function validatedNode(vcs: 'svn' | 'git', node: string): string {
  if (vcs === 'svn' && /^\d+$/.test(node)) return node;
  if (vcs === 'git' && /^[0-9a-fA-F]{4,40}$/.test(node)) return node;
  throw new Error(`非法的评审节点: ${node.slice(0, 40)}`);
}

/** Identifier sampling: path segments + names + tokens from added lines. */
export function sampleIdentifiers(files: string[], addedLines: string[]): string[] {
  const out = new Set<string>();
  for (const f of files) {
    const norm = f.replace(/\\/g, '/');
    for (const seg of norm.split('/')) {
      if (seg && seg !== '.' && seg !== '..') out.add(seg);
    }
    const base = norm.split('/').pop() ?? '';
    const stem = base.replace(/\.[^.]+$/, '');
    if (stem.length >= 3) out.add(stem);
  }
  const identRe = /[A-Za-z_][A-Za-z0-9_]{3,}/g;
  for (const line of addedLines.slice(0, 800)) {
    const matches = line.match(identRe);
    if (matches) for (const m of matches.slice(0, 10)) out.add(m);
  }
  return [...out].slice(0, 200);
}

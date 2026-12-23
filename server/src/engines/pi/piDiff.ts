import { resolve } from 'node:path';
import type { PiChunk, PiLimits } from './contracts.js';
import { PI_DEFAULTS } from './piConfig.js';
import { piLimitsFor } from './piLimits.js';
import { reportPath } from './piPaths.js';
import type { PrepareContext, PrepareResult } from '../types.js';
import { workCopyDir } from '../../tasks/ocrRunner.js';
import { gitRemote, runGit } from '../../vcs/git.js';
import { runSvn } from '../../vcs/svn.js';
import { prepareReviewWorkspace, sampleIdentifiers, vcsOptions } from '../reviewWorkspace.js';

const DEFAULT_CHUNK_BYTES = piLimitsFor(PI_DEFAULTS.contextWindow).chunkBytes;
const BINARY = /^(?:Binary files .* differ|GIT binary patch|Cannot display: file marked as a binary type\.)/m;

export interface SplitOptions {
  /** Maximum size of one chunk in bytes. */
  chunkBytes?: number;
  maxChunks?: number;
  maxPatchKiB?: number;
  /** Binary or protected-path files: fail the review, or leave them out and say so. */
  unreviewable?: 'fail' | 'skip';
  /** A single hunk that does not fit one chunk: fail the review, or split it by lines. */
  largeHunks?: 'fail' | 'split';
}

export interface SplitResult {
  chunks: PiChunk[];
  files: string[];
  /** Sampled added lines, the identifier source for project memory. */
  added: string[];
  /** Files left out of the review as unreviewable. */
  skipped: string[];
}

export class PiDiffError extends Error {}

const GIT_FILE = /^diff --git a\/(.+) b\/\1\r?$/m;
const SVN_FILE = /^Index: (.+)$/m;
const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

/** Raw path from the section header; a header we cannot read is always an error. */
function sectionPath(section: string): string {
  const git = section.match(GIT_FILE);
  const raw = git?.[1] ?? section.match(SVN_FILE)?.[1];
  if (!raw) throw new PiDiffError('无法识别补丁中的文件路径');
  return raw;
}

function sectionFile(section: string): string {
  const raw = sectionPath(section);
  const file = reportPath(raw);
  if (!file) throw new PiDiffError('补丁含敏感文件或不安全路径，请单独评审');
  return file;
}

interface HunkPiece {
  text: string;
  before?: string;
  after?: string;
}

// Prefer the end of a top-level definition, then a nested block or blank line.
// This is a boundary hint only. No parser or language-specific syntax is required.
function boundaryRank(line: string): number {
  if (/^[+ -]};?\s*(?:\/\/.*\s*)?$/.test(line)) return 3;
  if (/^[+ -]\s+};?\s*(?:\/\/.*\s*)?$/.test(line)) return 2;
  return /^[+ -]\s*$/.test(line) ? 1 : 0;
}

// Keep only complete lines from this hunk. These excerpts never enter parseChunk.
function adjacent(hunk: string, start: number, end: number, side: 'before' | 'after', budget: number): string {
  if (budget < 64) return '';
  const lines: string[] = [];
  const before = side === 'before';
  while (start < end && lines.length < 6) {
    const newline = before ? hunk.lastIndexOf('\n', end - 2) : hunk.indexOf('\n', start);
    const from = before ? Math.max(start, newline + 1) : start;
    const to = before || newline === -1 ? end : Math.min(end, newline + 1);
    const line = hunk.slice(from, to);
    if (before) end = from;
    else start = to;
    if (line.startsWith('\\')) continue;
    budget -= Buffer.byteLength(line);
    if (budget < 0) break;
    lines.push(line);
  }
  return (before ? lines.reverse() : lines).join('');
}

/** Scan only one piece at a time, recomputing both unified-diff ranges at every cut. */
function* sliceHunk(file: string, hunk: string, budget: number): Generator<HunkPiece> {
  const bodyStart = hunk.indexOf('\n') + 1;
  const first = hunk.slice(0, bodyStart);
  const header = first.replace(/\r?\n$/, '').match(HUNK_HEADER);
  if (!header || bodyStart >= hunk.length) throw new PiDiffError(`无法解析补丁段：${file}`);
  const suffix = (header[5] ?? '') + (first.endsWith('\r\n') ? '\r\n' : '\n');
  const suffixBytes = Buffer.byteLength(suffix);
  const excerptBytes = Math.min(1024, Math.floor(budget / 16));
  let oldLine = Number(header[1]) + (header[2] === '0' ? 1 : 0);
  let newLine = Number(header[3]) + (header[4] === '0' ? 1 : 0);
  const range = (oldCount: number, newCount: number) =>
    `@@ -${oldCount ? oldLine : oldLine - 1},${oldCount} +${newCount ? newLine : newLine - 1},${newCount} @@`;
  const lineEnd = (from: number) => {
    const newline = hunk.indexOf('\n', from);
    return newline === -1 ? hunk.length : newline + 1;
  };

  let start = bodyStart;
  while (start < hunk.length) {
    let end = start;
    let bytes = suffixBytes;
    let oldCount = 0;
    let newCount = 0;
    let best: { end: number; oldCount: number; newCount: number; rank: number } | undefined;
    while (end < hunk.length) {
      let next = lineEnd(end);
      const line = hunk.slice(end, next);
      // Include any "No newline at end of file" marker in the same piece.
      while (hunk[next] === '\\') next = lineEnd(next);
      const context = line[0] === ' ' || line === '\n' || line === '\r\n';
      const oldNext = oldCount + Number(context || line[0] === '-');
      const newNext = newCount + Number(context || line[0] === '+');
      const nextBytes = bytes + Buffer.byteLength(hunk.slice(end, next));
      if (nextBytes + range(oldNext, newNext).length > budget) break;
      end = next;
      bytes = nextBytes;
      oldCount = oldNext;
      newCount = newNext;
      if (bytes >= budget * 0.6) {
        const rank = boundaryRank(line);
        if (rank && rank >= (best?.rank ?? 0)) best = { end, oldCount, newCount, rank };
      }
    }
    if (end === start) throw new PiDiffError(`单个补丁行或头部超过 ${budget} 字节，无法评审：${file}`);
    if (end < hunk.length && best) ({ end, oldCount, newCount } = best);
    yield {
      text: range(oldCount, newCount) + suffix + hunk.slice(start, end),
      before: adjacent(hunk, bodyStart, start, 'before', excerptBytes),
      after: adjacent(hunk, end, hunk.length, 'after', excerptBytes),
    };
    oldLine += oldCount;
    newLine += newCount;
    start = end;
  }
}

/** Pack complete files and hunks first. Split a hunk only if it cannot fit by itself. */
export function splitPiDiff(diff: string, options: SplitOptions = {}): SplitResult {
  const {
    chunkBytes = DEFAULT_CHUNK_BYTES, maxChunks = PI_DEFAULTS.maxChunks,
    maxPatchKiB = PI_DEFAULTS.maxPatchKiB, largeHunks = PI_DEFAULTS.largeHunks,
  } = options;
  const skip = options.unreviewable === 'skip';
  if (Buffer.byteLength(diff) > maxPatchKiB * 1024) throw new PiDiffError(`补丁超过采集上限（${maxPatchKiB} KiB）`);
  if (!diff.trim()) throw new PiDiffError('此节点没有可评审的文本变更');
  const binary = BINARY.test(diff);
  if (binary && !skip) throw new PiDiffError('补丁包含无法评审的二进制变更，请单独评审');
  if (diff.includes('\u0000') || diff.includes('\uFFFD')) throw new PiDiffError('补丁包含二进制或无法解码的内容');
  const chunks: PiChunk[] = [];
  const files = new Set<string>();
  const skipped = new Set<string>();
  const added: string[] = [];
  let chunk = '';
  const chunkFiles = new Set<string>();
  let bytes = 0;
  const excerpts: string[] = [];
  const flush = () => {
    if (!chunk) return;
    if (chunks.length >= maxChunks) throw new PiDiffError(`补丁超过 ${maxChunks} 块，请提高块数上限或拆分提交`);
    chunks.push({
      diff: chunk, changedFiles: [...chunkFiles],
      ...(excerpts.length ? { boundaryContext: excerpts.join('\n') } : {}),
    });
    chunk = '';
    chunkFiles.clear();
    excerpts.length = 0;
    bytes = 0;
  };
  for (const section of diff.split(/(?=^diff --git |^Index: )/m)) {
    let file: string;
    try {
      file = sectionFile(section);
    } catch (err) {
      // Only a recognized-but-unsafe path may be skipped; an unreadable header never is.
      if (!skip || err instanceof PiDiffError && err.message.startsWith('无法识别')) throw err;
      skipped.add(sectionPath(section));
      continue;
    }
    if (skip && BINARY.test(section)) {
      skipped.add(file);
      continue;
    }
    files.add(file);
    const [header, ...hunks] = section.split(/(?=^@@ )/m);
    if (hunks.length === 0) hunks.push(''); // Mode change, pure rename or empty file.
    const room = Math.max(1, chunkBytes - Buffer.byteLength(header));
    let first = true;
    for (const hunk of hunks) {
      const pieces: Iterable<HunkPiece> = Buffer.byteLength(hunk) > room && largeHunks === 'split'
        ? sliceHunk(file, hunk, room)
        : [{ text: hunk }];
      for (const { text: piece, before, after } of pieces) {
        let block = first ? header + piece : piece;
        if (chunk && (before || bytes + Buffer.byteLength(block) > chunkBytes)) {
          flush();
          block = header + piece;
        }
        bytes += Buffer.byteLength(block);
        if (bytes > chunkBytes) throw new PiDiffError(`单个补丁段超过 ${chunkBytes / 1024} KiB，请启用自动拆分或拆分提交：${file}`);
        if (before) excerpts.push(`${file} 前一块末尾\n${before}`);
        if (after) excerpts.push(`${file} 后一块开头\n${after}`);
        chunkFiles.add(file);
        chunk += block;
        first = false;
        if (added.length < 800) {
          for (const line of piece.split(/\r?\n/)) {
            if (line.startsWith('+')) added.push(line);
            if (added.length === 800) break;
          }
        }
      }
    }
  }
  flush();
  if (!chunks.length) throw new PiDiffError('此节点没有可评审的文本变更');
  return { chunks, files: [...files], added, skipped: [...skipped] };
}

async function collectPatch(ctx: PrepareContext, workspacePath: string, maxPatchKiB: number): Promise<string> {
  const opts = {
    ...vcsOptions(ctx), cwd: workspacePath, timeoutMs: 2 * 60_000, maxStdoutBytes: maxPatchKiB * 1024,
  };
  if (ctx.auth.type === 'svn') {
    // Relative target keeps host paths out of the prompt, including property changes.
    return (await runSvn(['diff', '--internal-diff', '--change', ctx.task.node, '.'], ctx.auth, {
      ...opts, env: { LC_MESSAGES: 'C' },
    })).stdout;
  }
  const gitOpts = { ...opts, env: gitRemote(ctx.auth.url, ctx.auth).env };
  // Use the checked-out commit. An error finding its parents must not turn a
  // normal commit into a root diff. Compare merges only to their first parent.
  const { stdout } = await runGit(['rev-list', '--parents', '-n', '1', 'HEAD'], gitOpts);
  const [full, parent] = stdout.trim().split(' ');
  if (!full.startsWith(ctx.task.node.toLowerCase())) throw new PiDiffError('Git 工作副本与任务节点不匹配');
  const flags = ['--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/'];
  const args = parent
    ? ['diff', ...flags, parent, full, '--']
    : ['diff-tree', '--no-commit-id', '--root', '-p', '-r', ...flags, full, '--'];
  return (await runGit(['-c', 'core.quotePath=false', ...args], gitOpts)).stdout;
}

export async function preparePiReview(
  dataDir: string,
  ctx: PrepareContext,
  options: SplitOptions & { limits?: PiLimits } = {}
): Promise<PrepareResult & { workspacePath: string; chunks: PiChunk[]; skipped: string[] }> {
  ctx.signal?.throwIfAborted();
  const { repoId, sourceVersion, workspaceSlot } = ctx.task;
  const workspacePath = resolve(workCopyDir(dataDir, repoId, sourceVersion, workspaceSlot));
  await prepareReviewWorkspace(ctx, workspacePath);
  const { limits, ...split } = options;
  const patch = await collectPatch(ctx, workspacePath, split.maxPatchKiB ?? PI_DEFAULTS.maxPatchKiB);
  const { chunks, files, added, skipped } = splitPiDiff(patch, {
    ...split,
    chunkBytes: split.chunkBytes ?? limits?.chunkBytes,
  });
  return { workspacePath, changedFiles: files, identifiers: sampleIdentifiers(files, added), chunks, skipped };
}

import { resolve } from 'node:path';
import type { PiChunk, PiLimits } from './contracts.js';
import { MAX_CHUNK_BYTES, MAX_CHUNKS } from './piConfig.js';
import { reportPath } from './piPaths.js';
import type { PrepareContext, PrepareResult } from '../types.js';
import { workCopyDir } from '../../tasks/ocrRunner.js';
import { gitRemote, runGit } from '../../vcs/git.js';
import { runSvn } from '../../vcs/svn.js';
import { prepareReviewWorkspace, sampleIdentifiers, vcsOptions } from '../reviewWorkspace.js';

const MAX_DIFF_BYTES = MAX_CHUNK_BYTES * MAX_CHUNKS;
const BINARY = /^(?:Binary files .* differ|GIT binary patch|Cannot display: file marked as a binary type\.)/m;

export interface SplitOptions {
  /** Maximum size of one chunk in bytes. */
  chunkBytes?: number;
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

/**
 * Cut one hunk into consecutive hunks that each fit `budget` bytes. Sub-hunk
 * headers are recomputed, so every line keeps the line number it had and
 * together the pieces cover the original hunk exactly once.
 */
function sliceHunk(file: string, hunk: string, budget: number): string[] {
  // Keep each body line's own terminator. Git can emit LF headers over CRLF content.
  const lines = hunk.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const first = lines[0] ?? '';
  const header = first.replace(/\r?\n$/, '').match(HUNK_HEADER);
  if (!header || lines.length < 2) throw new PiDiffError(`无法解析补丁段：${file}`);
  const suffix = (header[5] ?? '') + (first.endsWith('\r\n') ? '\r\n' : '\n');
  const suffixBytes = Buffer.byteLength(suffix);
  // A zero-length range is anchored just before the next line.
  let startOld = Number(header[1]) + (header[2] === '0' ? 1 : 0);
  let startNew = Number(header[3]) + (header[4] === '0' ? 1 : 0);
  let countOld = 0;
  let countNew = 0;
  const pieces: string[] = [];
  const body: string[] = [];
  let bodyBytes = 0;

  const rangeHeader = (oldCount: number, newCount: number) =>
    `@@ -${oldCount ? startOld : startOld - 1},${oldCount} +${newCount ? startNew : startNew - 1},${newCount} @@`;
  const close = () => {
    pieces.push(rangeHeader(countOld, countNew) + suffix + body.join(''));
    if (pieces.length > MAX_CHUNKS) throw new PiDiffError(`补丁超过 ${MAX_CHUNKS} 块，请拆分提交`);
    startOld += countOld;
    startNew += countNew;
    countOld = 0;
    countNew = 0;
    bodyBytes = 0;
    body.length = 0;
  };

  for (let i = 1; i < lines.length; i++) {
    let group = lines[i]!;
    const oldDelta = group.startsWith('-') || group.startsWith(' ') ? 1 : 0;
    const newDelta = group.startsWith('+') || group.startsWith(' ') ? 1 : 0;
    // A no-newline marker belongs to the preceding line, including at a chunk boundary.
    while (lines[i + 1]?.startsWith('\\')) group += lines[++i];
    const groupBytes = Buffer.byteLength(group);
    const fits = () => bodyBytes + groupBytes + suffixBytes
      + rangeHeader(countOld + oldDelta, countNew + newDelta).length <= budget;
    if (!fits()) {
      if (body.length) close();
      if (!fits()) throw new PiDiffError(`单个补丁行或头部超过 ${budget} 字节，无法评审：${file}`);
    }
    body.push(group);
    bodyBytes += groupBytes;
    countOld += oldDelta;
    countNew += newDelta;
  }
  close();
  return pieces;
}

/** Pack small files together. Split larger ones only at hunk boundaries and repeat the file header. */
export function splitPiDiff(diff: string, options: SplitOptions = {}): SplitResult {
  const chunkBytes = options.chunkBytes ?? MAX_CHUNK_BYTES;
  const skip = options.unreviewable === 'skip';
  if (Buffer.byteLength(diff) > MAX_DIFF_BYTES) throw new PiDiffError('补丁超过采集上限（3200 KiB）');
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
      for (const piece of Buffer.byteLength(hunk) > room && options.largeHunks === 'split'
        ? sliceHunk(file, hunk, room)
        : [hunk]) {
        let block = first ? header + piece : piece;
        if (bytes + Buffer.byteLength(block) > chunkBytes && chunk) {
          chunks.push({ diff: chunk, changedFiles: [...chunkFiles] });
          chunk = '';
          chunkFiles.clear();
          bytes = 0;
          block = header + piece;
        }
        bytes += Buffer.byteLength(block);
        if (bytes > chunkBytes) throw new PiDiffError(`单个补丁段超过 ${Math.round(chunkBytes / 1024)} KiB，请拆分提交：${file}`);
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
  if (chunk) chunks.push({ diff: chunk, changedFiles: [...chunkFiles] });
  if (!chunks.length) throw new PiDiffError('此节点没有可评审的文本变更');
  if (chunks.length > MAX_CHUNKS) throw new PiDiffError(`补丁超过 ${MAX_CHUNKS} 块，请拆分提交`);
  return { chunks, files: [...files], added, skipped: [...skipped] };
}

async function collectPatch(ctx: PrepareContext, workspacePath: string): Promise<string> {
  const opts = {
    ...vcsOptions(ctx), cwd: workspacePath, timeoutMs: 2 * 60_000, maxStdoutBytes: MAX_DIFF_BYTES,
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
  const { chunks, files, added, skipped } = splitPiDiff(await collectPatch(ctx, workspacePath), {
    ...split,
    chunkBytes: split.chunkBytes ?? limits?.chunkBytes,
  });
  return { workspacePath, changedFiles: files, identifiers: sampleIdentifiers(files, added), chunks, skipped };
}

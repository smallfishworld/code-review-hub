import { resolve } from 'node:path';
import type {
  PiChunk,
  PiDiffFileEntry,
  PiDiffHunk,
  PiDiffIndex,
  PiLimits,
  PiReviewMode,
  PiSkippedFile,
} from './contracts.js';
import { parseChunk, parseDiffFileHeader } from './piAnchors.js';
import { PI_DEFAULTS } from './piConfig.js';
import { piLimitsFor } from './piLimits.js';
import { isIgnoredNoiseFile, reportPath } from './piPaths.js';
import type { PrepareContext, PrepareResult } from '../types.js';
import { workCopyDir } from '../../tasks/ocrRunner.js';
import { gitRemote, runGit } from '../../vcs/git.js';
import { runSvn } from '../../vcs/svn.js';
import { prepareReviewWorkspace, sampleIdentifiers, vcsOptions } from '../reviewWorkspace.js';

const DEFAULT_CHUNK_BYTES = piLimitsFor(PI_DEFAULTS.contextWindow).chunkBytes;
const BINARY = /^(?:Binary files .* differ|GIT binary patch|Cannot display: file marked as a binary type\.)/m;
/** Small commits are inlined into the first user prompt to avoid extra tool round-trips. */
export const AUTONOMOUS_INLINE_MAX_BYTES = 24 * 1024;
export const AUTONOMOUS_INLINE_MAX_FILES = 15;
export const LARGE_WINDOW_INLINE_MAX_BYTES = 64 * 1024;
export const LARGE_WINDOW_INLINE_MAX_FILES = 30;

export interface SplitOptions {
  /** Maximum size of one chunk in bytes. */
  chunkBytes?: number;
  maxChunks?: number;
  maxPatchKiB?: number;
  /** Binary or protected-path files: fail the review, or leave them out and say so. */
  unreviewable?: 'fail' | 'skip';
  /** A single hunk that does not fit one chunk: fail the review, or split it by lines. */
  largeHunks?: 'fail' | 'split';
  /** Autonomous mode builds a node-level diff index instead of splitting into chunk sessions. */
  mode?: PiReviewMode;
  /** Extra glob/filename patterns skipped in autonomous mode. */
  ignorePatterns?: string[];
  /** Effective model context window in tokens (scales inline threshold for 200k+ models). */
  contextWindow?: number;
  /** Files already filtered out during VCS collection (e.g. huge lockfiles). */
  preSkipped?: PiSkippedFile[];
}

export interface SplitResult {
  chunks: PiChunk[];
  files: string[];
  /** Sampled added lines, the identifier source for project memory. */
  added: string[];
  /** Files left out of the review as unreviewable. */
  skipped: string[];
}

export interface IndexResult {
  diffIndex: PiDiffIndex;
  files: string[];
  added: string[];
  skipped: string[];
}

export class PiDiffError extends Error {}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

/** Raw path from the section header; supports quoted Git paths with spaces and CRLF SVN headers. */
function sectionPath(section: string): string {
  const nl = section.indexOf('\n');
  const firstLine = nl >= 0 ? section.slice(0, nl) : section;
  const raw = parseDiffFileHeader(firstLine);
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

function boundaryRank(line: string): number {
  if (/^[+ -]};?\s*(?:\/\/.*\s*)?$/.test(line)) return 3;
  if (/^[+ -]\s+};?\s*(?:\/\/.*\s*)?$/.test(line)) return 2;
  return /^[+ -]\s*$/.test(line) ? 1 : 0;
}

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

function detectFileStatus(header: string): { status: PiDiffFileEntry['status']; deleted: boolean } {
  const deleted = /^\+\+\+\s+"?(?:\/dev\/null|.*\(nonexistent\))"?\r?$/m.test(header) || /^deleted file mode /m.test(header);
  if (deleted) return { status: 'deleted', deleted: true };
  if (/^---\s+"?(?:\/dev\/null|.*\(nonexistent\))"?\r?$/m.test(header) || /^new file mode /m.test(header)) {
    return { status: 'added', deleted: false };
  }
  if (/^rename from /m.test(header)) return { status: 'renamed', deleted: false };
  return { status: 'modified', deleted: false };
}

/**
 * Index a unified diff for autonomous single-session review:
 * - Skips protected, binary, undecodable (when unreviewable='skip') and lockfile/noise files per section.
 * - Enforces `maxPatchKiB` on reviewable bytes when noise files are skipped so a huge lockfile does not fail the run.
 * - Pre-computes line anchors and omits duplicate raw hunk text to minimize IPC memory.
 * - Scales inline threshold automatically for 200k+ models.
 */
export function indexPiDiff(diff: string, options: SplitOptions = {}): IndexResult {
  const maxPatchKiB = options.maxPatchKiB ?? PI_DEFAULTS.maxPatchKiB;
  const skip = options.unreviewable === 'skip';
  const ignorePatterns = options.ignorePatterns ?? [];
  if (!skip && Buffer.byteLength(diff) > maxPatchKiB * 1024) {
    throw new PiDiffError(`补丁超过采集上限（${maxPatchKiB} KiB）`);
  }
  if (!diff.trim()) throw new PiDiffError('此节点没有可评审的文本变更');

  const files: PiDiffFileEntry[] = [];
  const skipped: PiSkippedFile[] = [...(options.preSkipped ?? [])];
  const skippedSeen = new Set(skipped.map((s) => s.file));
  const pushSkipped = (entry: PiSkippedFile) => {
    if (!skippedSeen.has(entry.file)) {
      skippedSeen.add(entry.file);
      skipped.push(entry);
    }
  };
  const added: string[] = [];
  let totalHunks = 0;
  let totalBytes = 0;

  for (const section of diff.split(/(?=^diff --git |^Index: )/m)) {
    if (!section.trim()) continue;
    let file: string;
    try {
      file = sectionFile(section);
    } catch (err) {
      if (!skip || (err instanceof PiDiffError && err.message.startsWith('无法识别'))) throw err;
      pushSkipped({ file: sectionPath(section), reason: 'protected' });
      continue;
    }
    if (BINARY.test(section)) {
      if (!skip) throw new PiDiffError('补丁包含无法评审的二进制变更，请单独评审');
      pushSkipped({ file, reason: 'binary' });
      continue;
    }
    if (section.includes('\u0000') || section.includes('\uFFFD')) {
      if (!skip) throw new PiDiffError('补丁包含二进制或无法解码的内容');
      pushSkipped({ file, reason: 'encoding' });
      continue;
    }
    if (isIgnoredNoiseFile(file, ignorePatterns)) {
      pushSkipped({ file, reason: 'ignored' });
      continue;
    }

    const sectionParsed = parseChunk(section);
    const fileAnchors = sectionParsed.files.get(file);
    const [header, ...rawHunks] = section.split(/(?=^@@ )/m);
    const [, ...numberedHunks] = sectionParsed.numbered.split(/(?=^@@ )/m);
    const { status, deleted } = detectFileStatus(header);
    const hunks: PiDiffHunk[] = [];
    let fileBytes = Buffer.byteLength(header);
    let addedLines = 0;
    let removedLines = 0;

    for (const [idx, hunkText] of rawHunks.entries()) {
      const firstNl = hunkText.indexOf('\n');
      const firstLine = (firstNl >= 0 ? hunkText.slice(0, firstNl) : hunkText).replace(/\r$/, '');
      const m = firstLine.match(HUNK_HEADER);
      const oldStart = m ? Number(m[1]) : 1;
      const newStart = m ? Number(m[3]) : 1;
      const newCount = m ? (m[4] === undefined ? 1 : Number(m[4])) : 0;
      const newEnd = newCount > 0 ? newStart + newCount - 1 : newStart;
      const numbered = numberedHunks[idx] ?? parseChunk(`${header}${hunkText}`).numbered;
      const bytes = Buffer.byteLength(hunkText);
      fileBytes += bytes;

      for (const line of hunkText.split(/\r?\n/)) {
        if (line.startsWith('+') && !line.startsWith('+++')) {
          addedLines += 1;
          if (added.length < 800) added.push(line);
        } else if (line.startsWith('-') && !line.startsWith('---')) {
          removedLines += 1;
        }
      }

      hunks.push({
        index: idx,
        header: firstLine,
        // Omit duplicate raw hunk text to cut IPC & memory footprint by ~65%.
        text: '',
        numbered,
        oldStart,
        newStart,
        newEnd,
        bytes,
      });
    }

    totalHunks += hunks.length;
    totalBytes += fileBytes;
    if (totalBytes > maxPatchKiB * 1024) {
      throw new PiDiffError(`补丁超过采集上限（${maxPatchKiB} KiB）`);
    }
    files.push({
      file,
      status,
      header,
      hunks,
      totalBytes: fileBytes,
      addedLines,
      removedLines,
      deleted: deleted || Boolean(fileAnchors?.deleted),
      anchorRanges: fileAnchors?.ranges ?? [],
      anchorRemoved: fileAnchors ? [...fileAnchors.removed.entries()] : [],
    });
  }

  if (files.length === 0) throw new PiDiffError('此节点没有可评审的文本变更');

  const contextWindow = options.contextWindow ?? PI_DEFAULTS.contextWindow;
  const maxInlineBytes = contextWindow >= 180_000 ? LARGE_WINDOW_INLINE_MAX_BYTES : AUTONOMOUS_INLINE_MAX_BYTES;
  const maxInlineFiles = contextWindow >= 180_000 ? LARGE_WINDOW_INLINE_MAX_FILES : AUTONOMOUS_INLINE_MAX_FILES;
  const inlined = totalBytes <= maxInlineBytes && files.length <= maxInlineFiles;
  const inlinedDiff = inlined
    ? files.map((entry) => entry.header + entry.hunks.map((h) => h.numbered).join('')).join('\n')
    : undefined;

  return {
    diffIndex: { files, skipped, totalHunks, totalBytes, inlined, inlinedDiff },
    files: files.map((f) => f.file),
    added,
    skipped: skipped.map((s) => s.file),
  };
}

/** Pack complete files and hunks first. Split a hunk only if it cannot fit by itself. */
export function splitPiDiff(diff: string, options: SplitOptions = {}): SplitResult {
  const {
    chunkBytes = DEFAULT_CHUNK_BYTES, maxChunks = PI_DEFAULTS.maxChunks,
    maxPatchKiB = PI_DEFAULTS.maxPatchKiB, largeHunks = PI_DEFAULTS.largeHunks,
  } = options;
  const skip = options.unreviewable === 'skip';
  if (!skip && Buffer.byteLength(diff) > maxPatchKiB * 1024) throw new PiDiffError(`补丁超过采集上限（${maxPatchKiB} KiB）`);
  if (!diff.trim()) throw new PiDiffError('此节点没有可评审的文本变更');
  const binary = BINARY.test(diff);
  if (binary && !skip) throw new PiDiffError('补丁包含无法评审的二进制变更，请单独评审');
  if (!skip && (diff.includes('\u0000') || diff.includes('\uFFFD'))) {
    throw new PiDiffError('补丁包含二进制或无法解码的内容');
  }
  const chunks: PiChunk[] = [];
  const files = new Set<string>();
  const skipped = new Set<string>((options.preSkipped ?? []).map((s) => s.file));
  const added: string[] = [];
  let chunk = '';
  const chunkFiles = new Set<string>();
  let bytes = 0;
  let totalReviewableBytes = 0;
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
    if (!section.trim()) continue;
    let file: string;
    try {
      file = sectionFile(section);
    } catch (err) {
      if (!skip || (err instanceof PiDiffError && err.message.startsWith('无法识别'))) throw err;
      skipped.add(sectionPath(section));
      continue;
    }
    if (skip && (BINARY.test(section) || section.includes('\u0000') || section.includes('\uFFFD'))) {
      skipped.add(file);
      continue;
    }
    totalReviewableBytes += Buffer.byteLength(section);
    if (totalReviewableBytes > maxPatchKiB * 1024) {
      throw new PiDiffError(`补丁超过采集上限（${maxPatchKiB} KiB）`);
    }
    files.add(file);
    const [header, ...hunks] = section.split(/(?=^@@ )/m);
    if (hunks.length === 0) hunks.push('');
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

export interface CollectedPatch {
  patch: string;
  preSkipped: PiSkippedFile[];
}

export async function collectPatchWithFilter(
  ctx: PrepareContext,
  workspacePath: string,
  maxPatchKiB: number,
  filterOpts: { mode?: PiReviewMode; unreviewable?: 'fail' | 'skip'; ignorePatterns?: string[] } = {}
): Promise<CollectedPatch> {
  const skip = filterOpts.unreviewable === 'skip';
  const autonomous = filterOpts.mode === 'autonomous';
  // Allow larger raw capture when skip/ignore is active so huge skipped lockfiles/binaries
  // don't abort VCS collection before per-file filtering runs; reviewable bytes are still capped at maxPatchKiB.
  const rawMaxBytes = (skip || autonomous)
    ? Math.max(maxPatchKiB * 1024, Math.min(64 * 1024 * 1024, maxPatchKiB * 1024 * 4))
    : maxPatchKiB * 1024;

  const opts = {
    ...vcsOptions(ctx), cwd: workspacePath, timeoutMs: 3 * 60_000, maxStdoutBytes: rawMaxBytes,
  };
  if (ctx.auth.type === 'svn') {
    const stdout = (await runSvn(['diff', '--internal-diff', '--change', ctx.task.node, '.'], ctx.auth, {
      ...opts, env: { LC_MESSAGES: 'C' },
    })).stdout;
    return { patch: stdout, preSkipped: [] };
  }

  const gitOpts = { ...opts, env: gitRemote(ctx.auth.url, ctx.auth).env };
  const { stdout } = await runGit(['rev-list', '--parents', '-n', '1', 'HEAD'], gitOpts);
  const [full, parent] = stdout.trim().split(' ');
  if (!full.startsWith(ctx.task.node.toLowerCase())) throw new PiDiffError('Git 工作副本与任务节点不匹配');

  const preSkipped: PiSkippedFile[] = [];
  let pathSpecs: string[] = [];

  // In autonomous mode (or skip mode), pre-list changed Git paths cheaply and exclude
  // huge lockfiles / ignored patterns / protected paths BEFORE `git diff` serializes multi-MB blobs.
  if (autonomous || skip) {
    try {
      const listArgs = parent
        ? ['-c', 'core.quotePath=false', 'diff', '--name-only', '--no-renames', '-z', parent, full, '--']
        : ['-c', 'core.quotePath=false', 'diff-tree', '--no-commit-id', '--root', '--name-only', '--no-renames', '-r', '-z', full, '--'];
      const namesOut = (await runGit(listArgs, { ...gitOpts, maxStdoutBytes: 8 * 1024 * 1024 })).stdout;
      const rawNames = namesOut.split('\0').filter(Boolean);
      if (rawNames.length > 0) {
        const keep: string[] = [];
        for (const rawName of rawNames) {
          const safe = reportPath(rawName);
          if (!safe) {
            if (!skip) {
              keep.length = 0;
              preSkipped.length = 0;
              break;
            }
            preSkipped.push({ file: rawName, reason: 'protected' });
            continue;
          }
          if (autonomous && isIgnoredNoiseFile(safe, filterOpts.ignorePatterns ?? [])) {
            preSkipped.push({ file: safe, reason: 'ignored' });
            continue;
          }
          keep.push(rawName);
        }
        if (preSkipped.length > 0) {
          if (keep.length === 0) {
            throw new PiDiffError('此节点没有可评审的文本变更');
          }
          if (keep.length <= 200) {
            pathSpecs = keep;
          } else {
            // Too many pathspecs for argv; let indexPiDiff filter sections from the stream.
            preSkipped.length = 0;
          }
        }
      }
    } catch (err) {
      if (err instanceof PiDiffError) throw err;
      // Non-fatal: fall back to full diff collection.
      preSkipped.length = 0;
      pathSpecs = [];
    }
  }

  const flags = ['--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/'];
  const args = parent
    ? ['diff', ...flags, parent, full, '--', ...pathSpecs]
    : ['diff-tree', '--no-commit-id', '--root', '-p', '-r', ...flags, full, '--', ...pathSpecs];
  const patch = (await runGit(['-c', 'core.quotePath=false', ...args], gitOpts)).stdout;
  return { patch, preSkipped };
}

export async function collectPatch(ctx: PrepareContext, workspacePath: string, maxPatchKiB: number): Promise<string> {
  return (await collectPatchWithFilter(ctx, workspacePath, maxPatchKiB)).patch;
}

export async function preparePiReview(
  dataDir: string,
  ctx: PrepareContext,
  options: SplitOptions & { limits?: PiLimits } = {}
): Promise<PrepareResult & { workspacePath: string; chunks: PiChunk[]; skipped: string[]; diffIndex?: PiDiffIndex }> {
  ctx.signal?.throwIfAborted();
  const { repoId, sourceVersion, workspaceSlot } = ctx.task;
  const workspacePath = resolve(workCopyDir(dataDir, repoId, sourceVersion, workspaceSlot));
  await prepareReviewWorkspace(ctx, workspacePath);
  const { limits, ...split } = options;
  const maxPatchKiB = split.maxPatchKiB ?? PI_DEFAULTS.maxPatchKiB;
  const { patch, preSkipped } = await collectPatchWithFilter(ctx, workspacePath, maxPatchKiB, {
    mode: split.mode,
    unreviewable: split.unreviewable,
    ignorePatterns: split.ignorePatterns,
  });

  if (split.mode === 'autonomous') {
    const indexed = indexPiDiff(patch, {
      ...split,
      contextWindow: split.contextWindow ?? limits?.contextWindow,
      preSkipped,
    });
    return {
      workspacePath,
      changedFiles: indexed.files,
      identifiers: sampleIdentifiers(indexed.files, indexed.added),
      // Never duplicate the multi-MB raw patch alongside diffIndex over IPC!
      chunks: [{ diff: indexed.diffIndex.inlinedDiff ?? '', changedFiles: indexed.files }],
      skipped: indexed.skipped,
      diffIndex: indexed.diffIndex,
    };
  }

  const { chunks, files, added, skipped } = splitPiDiff(patch, {
    ...split,
    preSkipped,
    chunkBytes: split.chunkBytes ?? limits?.chunkBytes,
  });
  return { workspacePath, changedFiles: files, identifiers: sampleIdentifiers(files, added), chunks, skipped };
}

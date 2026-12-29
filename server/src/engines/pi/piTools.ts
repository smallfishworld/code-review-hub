import { execFile } from 'node:child_process';
import { lstat, open, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { NormalizedIssue, NormalizedReport } from '../types.js';
import type { PiDiffIndex, PiLimits } from './contracts.js';
import { parseChunk, resolveAnchorLine, type FileAnchors } from './piAnchors.js';
import { DEFAULT_CONTEXT_WINDOW, piLimitsFor } from './piLimits.js';
import { isDeniedDir, NOISE_SCAN_DIRS, reportPath } from './piPaths.js';
import { codeGraphCommand, codeGraphEnv } from '../../mcp/codeGraph.js';

export { reportPath } from './piPaths.js';

const execFileAsync = promisify(execFile);

const MAX_FILE_READ_BYTES = 1024 * 1024;
const MAX_FILE_READ_LINES = 400;
const LARGE_WINDOW_FILE_READ_LINES = 900;
const MAX_SEARCH_MATCHES = 60;
const MAX_SEARCH_FILES = 5_000;
const MAX_SEARCH_FILE_BYTES = 512 * 1024;
const MAX_REGEX_LINE_SLICE = 2_000;
const MAX_LIST_FILES = 300;
const MAX_ISSUES = 200;
const MAX_SUMMARY = 4_000;
const MAX_COVERAGE_NUDGES = 2;
const STANDARD_SEVERITIES = new Set(['critical', 'high', 'medium', 'low']);
const STANDARD_CATEGORIES = new Set([
  'bug', 'security', 'performance', 'maintainability', 'test', 'style', 'documentation', 'other',
]);
const SEVERITY_RANK: Record<string, number> = { critical: 4, high: 3, medium: 2, low: 1 };
/** Reject nested quantifiers such as `(a+)+`, `(\w*)+`, `(x+){2,}` that can trigger catastrophic backtracking. */
const UNSAFE_NESTED_QUANTIFIER = /\([^()\\]*(?:[+*]|\{\d+,?\d*\})[^()\\]*\)\s*(?:[+*?]|\{\d+,?\d*\})/;

const SAFE_OBJECT = { type: 'object', additionalProperties: false } as const;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Where a submitted issue may point: the anchors of one chunk/node and its deleted files. */
export interface SubmitContext {
  anchors: Map<string, FileAnchors>;
  deleted: Set<string>;
  /** Actual line counts of changed files (populated lazily on demand in autonomous mode). */
  fileLineCounts?: Map<string, number>;
}

/**
 * Extract a single unambiguous JSON review object from plain assistant text
 * (raw JSON or one Markdown code fence). Returns undefined when absent,
 * truncated, or ambiguous.
 */
export function extractFallbackReport(text: string): unknown | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;

  const tryParse = (candidate: string): unknown | undefined => {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (record(parsed) && typeof parsed.summary === 'string' && Array.isArray(parsed.issues)) {
        return parsed;
      }
    } catch {
      return undefined;
    }
    return undefined;
  };

  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    return tryParse(trimmed);
  }

  const fencePattern = /```(?:json)?\s*\r?\n([\s\S]*?)```/gi;
  const matches = [...trimmed.matchAll(fencePattern)];
  if (matches.length === 1) {
    const inside = matches[0][1].trim();
    const parsed = tryParse(inside);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

function validateSingleIssue(
  item: unknown,
  label: string,
  allowedFiles: Set<string> | undefined,
  context: SubmitContext | undefined,
  problems: string[]
): NormalizedIssue | undefined {
  if (!record(item)) {
    if (context) problems.push(`${label}: issue must be an object`);
    return undefined;
  }
  const description = typeof item.description === 'string' ? item.description.trim() : '';
  if (!description || description.length > 12_000) {
    if (context) problems.push(`${label}: description must contain 1 to 12000 characters`);
    return undefined;
  }

  let file: string | undefined;
  if (item.file !== undefined) {
    file = reportPath(item.file);
    if (!file || (allowedFiles && !allowedFiles.has(file))) {
      if (context) problems.push(`${label}: file must be one of the changed files`);
      return undefined;
    }
  }
  if (!context && allowedFiles && (file === undefined || item.startLine === undefined)) return undefined;

  const startLine = item.startLine;
  const endLine = item.endLine;
  if (
    (startLine !== undefined && (!Number.isSafeInteger(startLine) || (startLine as number) < 1)) ||
    (endLine !== undefined && (!Number.isSafeInteger(endLine) || (endLine as number) < 1)) ||
    (endLine !== undefined && startLine === undefined) ||
    (startLine !== undefined && endLine !== undefined && (endLine as number) < (startLine as number))
  ) {
    if (context) problems.push(`${label}: line range is invalid`);
    return undefined;
  }
  if (context && typeof item.severity === 'string' && !STANDARD_SEVERITIES.has(item.severity.toLowerCase())) {
    problems.push(`${label}: unknown severity`);
    return undefined;
  }
  if (context && typeof item.category === 'string' && !STANDARD_CATEGORIES.has(item.category.toLowerCase())) {
    problems.push(`${label}: unknown category`);
    return undefined;
  }
  if (item.severity !== undefined && typeof item.severity !== 'string') {
    if (context) problems.push(`${label}: severity must be a string`);
    return undefined;
  }
  if (item.category !== undefined && typeof item.category !== 'string') {
    if (context) problems.push(`${label}: category must be a string`);
    return undefined;
  }
  const suggestion = item.suggestion;
  if (suggestion !== undefined && (typeof suggestion !== 'string' || suggestion.length > 12_000)) {
    if (context) problems.push(`${label}: suggestion must be a string of at most 12000 characters`);
    return undefined;
  }

  const severity = typeof item.severity === 'string' && STANDARD_SEVERITIES.has(item.severity.toLowerCase())
    ? item.severity.toLowerCase()
    : undefined;
  const category = typeof item.category === 'string' && STANDARD_CATEGORIES.has(item.category.toLowerCase())
    ? item.category.toLowerCase()
    : undefined;
  const issue: NormalizedIssue = {
    ...(file === undefined ? {} : { file }),
    ...(startLine === undefined ? {} : { startLine: startLine as number }),
    ...(endLine === undefined ? {} : { endLine: endLine as number }),
    ...(severity === undefined ? {} : { severity }),
    ...(category === undefined ? {} : { category }),
    description,
    ...(suggestion === undefined ? {} : { suggestion: suggestion as string }),
  };
  if (!context) return issue;

  if (file === undefined) {
    problems.push(`${label}: file must be one of the changed files`);
    return undefined;
  }
  const anchors = context.anchors.get(file);
  if (anchors?.deleted || context.deleted.has(file)) {
    const withoutLines: NormalizedIssue = { ...issue };
    delete withoutLines.startLine;
    delete withoutLines.endLine;
    return withoutLines;
  }
  const totalLines = context.fileLineCounts?.get(file);
  if (!anchors && totalLines === undefined) {
    problems.push(`${label}: ${file} has no changed lines in this chunk`);
    return undefined;
  }
  if (startLine === undefined) {
    problems.push(`${label}: ${file} needs a startLine taken from the numbered diff`);
    return undefined;
  }

  const resolveLine = (line: number): { ok: true; line: number } | { ok: false; reason: string } => {
    if (anchors) {
      const anchored = resolveAnchorLine(anchors, line);
      if (anchored.ok) return anchored;
      if (totalLines !== undefined && line >= 1 && line <= totalLines) {
        return { ok: true, line };
      }
      if (totalLines !== undefined) {
        return { ok: false, reason: `valid lines for ${file}: 1-${totalLines} (${anchored.reason})` };
      }
      return anchored;
    }
    if (totalLines !== undefined && line >= 1 && line <= totalLines) {
      return { ok: true, line };
    }
    return { ok: false, reason: `valid lines for ${file}: 1-${totalLines ?? 0}` };
  };

  const start = resolveLine(startLine as number);
  if (!start.ok) {
    problems.push(`${label}: ${file} line ${startLine} is outside the reviewed patch (${start.reason})`);
    return undefined;
  }
  let end = endLine as number | undefined;
  if (end !== undefined) {
    const resolved = resolveLine(end);
    if (!resolved.ok) {
      problems.push(`${label}: ${file} line ${end} is outside the reviewed patch (${resolved.reason})`);
      return undefined;
    }
    end = resolved.line;
  }
  if (end !== undefined && end < start.line) end = start.line;
  return { ...issue, startLine: start.line, ...(end === undefined ? {} : { endLine: end }) };
}

export function validatePiReport(
  value: unknown, changedFiles?: string[], context?: SubmitContext
): NormalizedReport {
  if (!record(value)) throw new Error('submit_review requires a report object');
  const summary = typeof value.summary === 'string' ? value.summary.trim() : '';
  if (!summary || (changedFiles && summary.length > MAX_SUMMARY)) throw new Error('Review summary is missing or too long');
  if (!Array.isArray(value.issues)) throw new Error('Review issues must be an array');
  if (changedFiles && value.issues.length > MAX_ISSUES) {
    throw new Error(`Review issues must be an array with at most ${MAX_ISSUES} entries`);
  }

  let allowedFiles: Set<string> | undefined;
  if (changedFiles !== undefined) {
    allowedFiles = new Set<string>();
    for (const changedFile of changedFiles) {
      const safe = reportPath(changedFile);
      if (!safe) throw new Error('Changed file list contains an unsafe path');
      allowedFiles.add(safe);
    }
  }

  const issues: NormalizedIssue[] = [];
  const problems: string[] = [];
  for (const [index, item] of value.issues.entries()) {
    const valid = validateSingleIssue(item, `issues[${index}]`, allowedFiles, context, problems);
    if (valid) issues.push(valid);
  }

  if (problems.length > 0) {
    throw new Error(
      `Review rejected: ${problems.length} invalid issue(s). ${problems.join('; ')}. `
      + 'Correct the invalid entries, then submit the entire report again.'
    );
  }
  if (value.issues.length > 0 && issues.length === 0) {
    throw new Error('Review issues were all invalid');
  }
  return { summary, issues: mergePiIssues(issues) };
}

function issueKey(issue: NormalizedIssue): string {
  return JSON.stringify([
    issue.file ?? '', issue.startLine ?? null, issue.endLine ?? null,
    issue.description.replace(/\s+/g, ' ').trim().toLowerCase(),
  ]);
}

export function mergePiIssues(issues: NormalizedIssue[]): NormalizedIssue[] {
  const merged = new Map<string, NormalizedIssue>();
  for (const issue of issues) {
    const key = issueKey(issue);
    const prior = merged.get(key);
    if (!prior) {
      merged.set(key, { ...issue });
      continue;
    }
    merged.set(key, {
      ...prior,
      severity: (SEVERITY_RANK[prior.severity ?? ''] ?? 0) < (SEVERITY_RANK[issue.severity ?? ''] ?? 0)
        ? issue.severity
        : prior.severity,
      category: prior.category ?? issue.category,
      suggestion: prior.suggestion ?? issue.suggestion,
    });
  }
  return [...merged.values()];
}

function safeInputPath(value: unknown, allowRoot = false): string {
  if (value === undefined && allowRoot) return '';
  if (typeof value !== 'string' || value.length > 1_000 || value.includes('\0')) {
    throw new Error('A valid workspace relative path is required');
  }
  const portable = value.replace(/\\/g, '/');
  if (portable.startsWith('/') || portable.includes(':')) {
    throw new Error('Absolute paths are not allowed');
  }
  const parts = portable.split('/').filter((part) => part !== '' && part !== '.');
  if (parts.some((part) => part === '..')) throw new Error('Parent path segments are not allowed');
  if (parts.some((part) => isDeniedDir(part))) {
    throw new Error('Access to protected paths is not allowed');
  }
  const normalized = parts.join('/');
  if (!allowRoot && !normalized) throw new Error('A file path is required');
  if (!reportPath(normalized) && normalized) throw new Error('Access to sensitive paths is not allowed');
  return normalized;
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function pathKey(path: string): string {
  const portable = path.replace(/\\/g, '/');
  return process.platform === 'win32' || process.platform === 'darwin'
    ? portable.normalize('NFC').toLowerCase() : portable;
}

async function resolveTarget(
  root: string, path: string, allowDirectory: boolean, excluded: ReadonlySet<string>
): Promise<string> {
  if (excluded.has(pathKey(path))) throw new Error('This path was excluded from review');
  const target = resolve(root, ...path.split('/').filter(Boolean));
  const resolved = await realpath(target);
  if (!isInside(root, resolved)) throw new Error('Path resolves outside the review workspace');
  const realPath = relative(root, resolved).split(sep).join('/');
  if (excluded.has(pathKey(realPath))) throw new Error('This path was excluded from review');
  if (!reportPath(realPath) && resolved !== root) {
    throw new Error('Access to sensitive paths is not allowed');
  }
  const info = await stat(resolved);
  if (allowDirectory ? !info.isDirectory() : !info.isFile()) {
    throw new Error(allowDirectory ? 'Path is not a directory' : 'Path is not a file');
  }
  return resolved;
}

function textResult(text: string, details: unknown = {}, maxChars = Number.MAX_SAFE_INTEGER): {
  content: [{ type: 'text'; text: string }];
  details: unknown;
} {
  const marker = '\n[truncated]';
  const output = text.length > maxChars
    ? text.slice(0, maxChars - marker.length) + marker
    : text;
  return { content: [{ type: 'text', text: output }], details };
}

function globMatches(relativePath: string, include: string): boolean {
  const escaped = include
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '<<<GLOBSTAR>>>')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/<<<GLOBSTAR>>>/g, '.*');
  const pattern = include.includes('/') ? `^${escaped}$` : `(?:^|/)${escaped}$`;
  return new RegExp(pattern, 'i').test(relativePath);
}

/**
 * Collect reviewable files under `startDirectory`.
 * - Always skips `isDeniedDir` (including `.codegraph-crh-*`).
 * - When walking from a parent directory, skips common build/artifact dirs (`NOISE_SCAN_DIRS`)
 *   so large repos (50k+ files) do not exhaust the limit inside `build/` or `target/` before `src/`.
 * - When `priorityDirs` are provided (e.g. directories of changed files), scans them first!
 */
async function collectFiles(
  root: string,
  startDirectory: string,
  limit: number,
  excluded: ReadonlySet<string>,
  signal?: AbortSignal,
  options?: { skipNoiseDirs?: boolean; priorityDirs?: string[] }
): Promise<string[]> {
  const collected: string[] = [];
  const seenFiles = new Set<string>();
  const visitedDirs = new Set<string>();
  let visitedEntries = 0;
  const maxEntries = Math.max(25_000, limit * 8);
  const skipNoise = options?.skipNoiseDirs ?? false;

  const walk = async (directory: string): Promise<void> => {
    if (collected.length >= limit || visitedEntries >= maxEntries) return;
    if (visitedDirs.has(directory)) return;
    visitedDirs.add(directory);
    signal?.throwIfAborted();
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      visitedEntries += 1;
      if (visitedEntries >= maxEntries || collected.length >= limit) break;
      const lower = entry.name.toLowerCase();
      if (entry.name.includes('\0') || isDeniedDir(entry.name)) continue;
      if (skipNoise && entry.isDirectory() && NOISE_SCAN_DIRS.has(lower)) continue;
      const fullPath = join(directory, entry.name);
      const relativePath = relative(root, fullPath).split(sep).join('/');
      if (!reportPath(relativePath)) continue;
      if (excluded.has(pathKey(relativePath))) continue;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile() && !seenFiles.has(relativePath)) {
        seenFiles.add(relativePath);
        collected.push(relativePath);
      }
    }
  };

  if (options?.priorityDirs?.length && startDirectory === root) {
    for (const relDir of options.priorityDirs) {
      if (!relDir || relDir === '.') continue;
      const dirFull = resolve(root, ...relDir.split('/').filter(Boolean));
      if (isInside(root, dirFull) && dirFull !== root) {
        await walk(dirFull);
      }
      if (collected.length >= limit) return collected;
    }
  }
  await walk(startDirectory);
  return collected;
}

async function countFileLines(root: string, relPath: string): Promise<number | undefined> {
  try {
    const full = join(root, ...relPath.split('/'));
    const info = await stat(full);
    if (!info.isFile() || info.size > 4 * 1024 * 1024) return undefined;
    const raw = await readFile(full, 'utf8');
    if (raw.includes('\0')) return undefined;
    if (!raw) return 1;
    let lines = 1;
    for (let i = 0; i < raw.length; i += 1) {
      if (raw.charCodeAt(i) === 10) lines += 1;
    }
    return raw.endsWith('\n') ? Math.max(1, lines - 1) : lines;
  } catch {
    return undefined;
  }
}

async function readFileLines(
  filePath: string,
  startLine: number,
  requestedEndLine: number | undefined,
  maxChars: number,
  signal?: AbortSignal,
): Promise<{ text: string; truncated: boolean }> {
  if (!Number.isSafeInteger(startLine) || startLine < 1) throw new Error('startLine must be a positive integer');
  if (requestedEndLine !== undefined && (!Number.isSafeInteger(requestedEndLine) || requestedEndLine < startLine)) {
    throw new Error('endLine must be an integer at or after startLine');
  }
  const maxLinesPerRead = maxChars >= 24_000 ? LARGE_WINDOW_FILE_READ_LINES : MAX_FILE_READ_LINES;
  const endLine = Math.min(requestedEndLine ?? Infinity, startLine + maxLinesPerRead - 1);
  const lineChars = Math.min(3_000, maxChars);
  const file = await open(filePath, 'r');
  const decoder = new StringDecoder('utf8');
  const selected: string[] = [];
  const buffer = Buffer.alloc(32 * 1024);
  let bytesRead = 0;
  let outputChars = 0;
  let reachedEnd = false;
  let currentLine = 1;
  let carry = '';
  let finished = false;

  const acceptLine = (line: string): void => {
    const normalized = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (currentLine >= startLine && currentLine <= endLine) {
      selected.push(`${currentLine}: ${normalized.length > lineChars ? `${normalized.slice(0, lineChars)}…` : normalized}`);
      outputChars += selected.at(-1)!.length + 1;
    }
    currentLine += 1;
    if (currentLine > endLine || outputChars >= maxChars) finished = true;
  };

  try {
    while (!finished && bytesRead < MAX_FILE_READ_BYTES) {
      signal?.throwIfAborted();
      const length = Math.min(buffer.length, MAX_FILE_READ_BYTES - bytesRead);
      const read = await file.read(buffer, 0, length, bytesRead);
      if (read.bytesRead === 0) {
        reachedEnd = true;
        carry += decoder.end();
        if (carry) acceptLine(carry);
        break;
      }
      bytesRead += read.bytesRead;
      const chunk = decoder.write(buffer.subarray(0, read.bytesRead));
      if (chunk.includes('\0')) throw new Error('Binary files cannot be read');
      carry += chunk;
      let newline = carry.indexOf('\n');
      while (!finished && newline >= 0) {
        acceptLine(carry.slice(0, newline));
        carry = carry.slice(newline + 1);
        newline = carry.indexOf('\n');
      }
    }
  } finally {
    await file.close();
  }

  if (!selected.length && startLine > currentLine) {
    throw new Error('Requested line range is beyond the readable file range');
  }
  return {
    text: selected.join('\n') || '(no lines in requested range)',
    truncated: !reachedEnd && currentLine <= (requestedEndLine ?? Infinity),
  };
}

export interface PiToolContext {
  workspacePath: string;
  diff: string;
  changedFiles: string[];
  skippedFiles?: string[];
  diffIndex?: PiDiffIndex;
  codeGraph?: { workspace: string; indexName: string };
  limits?: PiLimits;
}

export interface PiToolSession {
  tools: AgentTool[];
  getDrafts: () => NormalizedIssue[];
  formatDraftSummary: () => string;
  getUnreadSummary: () => string;
  getCoverage: () => { readHunks: number; totalHunks: number } | undefined;
  isIncompleteCoverage: () => boolean;
  validateAndFinalizeFallback: (raw: unknown) => Promise<NormalizedReport>;
}

async function isWorkspaceFile(root: string, path: string): Promise<boolean> {
  try {
    return (await stat(join(root, ...path.split('/')))).isFile();
  } catch {
    return false;
  }
}

export async function createPiToolSession(
  input: PiToolContext,
  submit: (report: NormalizedReport) => void,
  callbacks?: {
    onDraftRecorded?: (count: number, drafts: NormalizedIssue[]) => void;
    onCoverageChange?: (coverage: { readHunks: number; totalHunks: number }) => void;
  }
): Promise<PiToolSession> {
  const root = await realpath(input.workspacePath);
  const rootInfo = await stat(root);
  if (!rootInfo.isDirectory()) throw new Error('Pi workspacePath must be a directory');
  const changedFiles = input.changedFiles.map((path) => {
    const safe = reportPath(path);
    if (!safe) throw new Error('Changed file list contains an unsafe path');
    return safe;
  });
  const allowedFilesSet = new Set(changedFiles);
  const priorityDirs = [...new Set(changedFiles.map((f) => dirname(f)).filter((d) => d && d !== '.'))];
  const skippedFiles = new Set<string>();
  for (const path of input.skippedFiles ?? []) {
    const safe = reportPath(path);
    if (safe) skippedFiles.add(pathKey(safe));
  }
  const limits = input.limits ?? piLimitsFor(DEFAULT_CONTEXT_WINDOW);
  const autonomous = Boolean(input.diffIndex);

  // Build anchors directly from pre-computed diffIndex entries when present (zero re-parsing!).
  let anchorsMap: Map<string, FileAnchors>;
  let legacyView: ReturnType<typeof parseChunk> | undefined;
  if (input.diffIndex) {
    anchorsMap = new Map<string, FileAnchors>();
    for (const f of input.diffIndex.files) {
      if (f.anchorRanges !== undefined || f.anchorRemoved !== undefined) {
        anchorsMap.set(f.file, {
          ranges: f.anchorRanges ?? [],
          removed: new Map(f.anchorRemoved ?? []),
          deleted: f.deleted,
        });
      } else {
        const parsed = parseChunk(f.header + f.hunks.map((h) => h.text || h.numbered).join(''));
        const fa = parsed.files.get(f.file);
        if (fa) anchorsMap.set(f.file, fa);
      }
    }
  } else {
    legacyView = parseChunk(input.diff);
    anchorsMap = legacyView.files;
  }

  const deleted = new Set<string>();
  for (const name of changedFiles) {
    const anchors = anchorsMap.get(name);
    if (anchors?.deleted) {
      deleted.add(name);
    } else if (!anchors || anchors.ranges.length === 0) {
      if (!(await isWorkspaceFile(root, name))) deleted.add(name);
    }
  }

  // Lazy line-count cache for autonomous mode: only reads a file when an issue actually
  // targets a line outside the diff hunk, saving 100+ upfront file reads on large commits.
  const fileLineCounts = autonomous ? new Map<string, number>() : undefined;
  const lineCountAttempted = new Set<string>();
  const ensureLineCountsForCandidate = async (candidate: unknown): Promise<void> => {
    if (!fileLineCounts || !record(candidate)) return;
    const items = Array.isArray(candidate.issues) ? candidate.issues : [candidate];
    for (const item of items) {
      if (!record(item) || typeof item.file !== 'string') continue;
      const safe = reportPath(item.file);
      if (!safe || !allowedFilesSet.has(safe) || deleted.has(safe) || lineCountAttempted.has(safe)) continue;
      const anchors = anchorsMap.get(safe);
      const sLine = typeof item.startLine === 'number' ? item.startLine : undefined;
      const eLine = typeof item.endLine === 'number' ? item.endLine : undefined;
      const needsCount =
        !anchors ||
        (sLine !== undefined && !resolveAnchorLine(anchors, sLine).ok) ||
        (eLine !== undefined && !resolveAnchorLine(anchors, eLine).ok);
      if (needsCount) {
        lineCountAttempted.add(safe);
        const count = await countFileLines(root, safe);
        if (count !== undefined) fileLineCounts.set(safe, count);
      }
    }
  };

  const submitContext: SubmitContext = {
    anchors: anchorsMap,
    deleted,
    ...(fileLineCounts ? { fileLineCounts } : {}),
  };

  // Coverage tracking for autonomous mode.
  const readHunks = new Set<string>();
  const allHunks: Array<{ key: string; file: string; index: number; header: string }> = [];
  if (input.diffIndex) {
    for (const fileEntry of input.diffIndex.files) {
      for (const hunk of fileEntry.hunks) {
        const key = `${fileEntry.file}#${hunk.index}`;
        allHunks.push({ key, file: fileEntry.file, index: hunk.index, header: hunk.header });
        if (input.diffIndex.inlined) readHunks.add(key);
      }
    }
  }
  let coverageNudges = 0;
  let incompleteCoverage = false;

  const getCoverage = () => input.diffIndex
    ? { readHunks: readHunks.size, totalHunks: allHunks.length }
    : undefined;

  const getUnreadHunks = () => allHunks.filter((h) => !readHunks.has(h.key));

  const getUnreadSummary = (): string => {
    if (!input.diffIndex) return '';
    const unread = getUnreadHunks();
    if (unread.length === 0) return '';
    const byFile = new Map<string, number[]>();
    for (const h of unread) {
      const list = byFile.get(h.file) ?? [];
      list.push(h.index);
      byFile.set(h.file, list);
    }
    const lines = [...byFile.entries()].slice(0, 20).map(([f, idxs]) => `- ${f} (hunks: ${idxs.join(', ')})`);
    if (byFile.size > 20) lines.push(`... 还有 ${byFile.size - 20} 个文件未读`);
    return lines.join('\n');
  };

  const drafts: NormalizedIssue[] = [];
  const draftMap = new Map<string, { id: string; issue: NormalizedIssue }>();
  let nextDraftSeq = 1;
  const getDrafts = () => mergePiIssues(drafts);
  const formatDraftSummary = (): string => {
    if (draftMap.size === 0) return '';
    return [...draftMap.values()].map(({ id, issue: d }) =>
      `${id} [${d.severity ?? 'medium'}] ${d.file ?? ''}${d.startLine ? `:${d.startLine}` : ''} - ${d.description.slice(0, 120)}`
    ).join('\n');
  };

  const diffParameters = autonomous
    ? {
        ...SAFE_OBJECT,
        properties: {
          file: { type: 'string', maxLength: 1_000 },
          hunkIndex: { type: 'integer', minimum: 0 },
          charOffset: { type: 'integer', minimum: 0 },
        },
      }
    : {
        ...SAFE_OBJECT,
        properties: {},
      };
  const pathParameters = {
    ...SAFE_OBJECT,
    properties: {
      path: { type: 'string', maxLength: 1_000 },
      startLine: { type: 'integer', minimum: 1 },
      endLine: { type: 'integer', minimum: 1 },
    },
    required: ['path'],
  };
  const fileListParameters = {
    ...SAFE_OBJECT,
    properties: {
      path: { type: 'string', maxLength: 1_000 },
      limit: { type: 'integer', minimum: 1, maximum: MAX_LIST_FILES },
    },
  };
  const searchParameters = {
    ...SAFE_OBJECT,
    properties: {
      query: { type: 'string', minLength: 1, maxLength: 240 },
      path: { type: 'string', maxLength: 1_000 },
      isRegex: { type: 'boolean' },
      include: { type: 'string', maxLength: 120 },
    },
    required: ['query'],
  };
  const issueSchema = {
    type: 'object',
    additionalProperties: false,
    properties: {
      file: { type: 'string', maxLength: 1_000 },
      startLine: { type: 'integer', minimum: 1 },
      endLine: { type: 'integer', minimum: 1 },
      severity: { type: 'string', enum: [...STANDARD_SEVERITIES] },
      category: { type: 'string', enum: [...STANDARD_CATEGORIES] },
      description: {
        type: 'string',
        minLength: 1,
        maxLength: 12_000,
        description:
          'Concise 3-part defect description (<= 150 Chinese chars, no AI filler, no code blocks): 【问题】one-line defect (<=30 chars); 【原因】concrete trigger/fact/contradiction (1 sentence); 【建议】direct fix (1 sentence). For non-Chinese languages, use Problem/Cause/Fix.',
      },
      suggestion: {
        type: 'string',
        maxLength: 12_000,
        description: 'Optional concise replacement code snippet only (omit if no code edit is needed).',
      },
    },
    required: ['file', 'description'],
  };
  const submitReviewParameters = {
    ...SAFE_OBJECT,
    properties: {
      summary: { type: 'string', minLength: 1, maxLength: MAX_SUMMARY },
      issues: { type: 'array', maxItems: MAX_ISSUES, items: issueSchema },
    },
    required: ['summary', 'issues'],
  };

  let submitted = false;

  const finalizeReport = async (params: unknown, enforceCoverage: boolean): Promise<NormalizedReport> => {
    await ensureLineCountsForCandidate(params);
    const validated = validatePiReport(params, changedFiles, submitContext);
    const mergedIssues = mergePiIssues([...drafts, ...validated.issues]);
    if (mergedIssues.length > MAX_ISSUES) {
      throw new Error(`Total issues (${mergedIssues.length}) exceed maximum ${MAX_ISSUES}`);
    }
    let summary = validated.summary;
    if (enforceCoverage && input.diffIndex) {
      const unread = getUnreadHunks();
      if (unread.length > 0) {
        coverageNudges += 1;
        if (coverageNudges <= MAX_COVERAGE_NUDGES) {
          throw new Error(
            `仍有 ${unread.length} 个可评审差异段尚未读取，请先调用 get_diff 补查后再提交报告：\n${getUnreadSummary()}`
          );
        }
        // On huge commits or when real defects have already been confirmed, preserve the
        // validated findings with an explicit partial-coverage warning instead of throwing
        // away 30+ minutes of confirmed bugs. Still reject 0-issue low-coverage lazy submissions!
        const readRatio = allHunks.length > 0 ? readHunks.size / allHunks.length : 1;
        const canPreservePartial =
          mergedIssues.length > 0 || (allHunks.length >= 4 && readRatio >= 0.6);
        if (!canPreservePartial) {
          incompleteCoverage = true;
          throw new Error(`未读取全部可评审变更区间（剩余 ${unread.length} 个 hunk），已达到补查上限`);
        }
        const unreadFiles = [...new Set(unread.map((u) => u.file))];
        const preview = unreadFiles.slice(0, 6).join('、') + (unreadFiles.length > 6 ? ` 等 ${unreadFiles.length} 个文件` : '');
        summary = `${summary}\n【部分覆盖提示：共 ${allHunks.length} 个差异段，已审阅 ${readHunks.size} 个，剩余 ${unread.length} 个未读（${preview}）】`;
      }
    }
    return { summary, issues: mergedIssues };
  };

  const tools: AgentTool[] = [
    {
      name: 'get_diff',
      label: 'Get review diff',
      description: autonomous
        ? 'Read the numbered diff for this node. Omit file to see the changed-file manifest and unread hunks; pass file (and optional hunkIndex / charOffset) to read numbered hunks on demand.'
        : 'Return the numbered patch for this review. Added and context lines start with their new-file line number, removed lines with the old one.',
      parameters: diffParameters,
      executionMode: 'sequential',
      execute: async (_id, args, signal) => {
        signal?.throwIfAborted();
        if (!input.diffIndex) {
          return textResult(legacyView!.numbered, { totalBytes: Buffer.byteLength(input.diff) });
        }
        const params = (args ?? {}) as { file?: string; hunkIndex?: number; charOffset?: number };
        if (!params.file) {
          if (input.diffIndex.inlined && input.diffIndex.inlinedDiff) {
            for (const h of allHunks) readHunks.add(h.key);
            callbacks?.onCoverageChange?.(getCoverage()!);
            return textResult(input.diffIndex.inlinedDiff, {
              inlined: true,
              readHunks: readHunks.size,
              totalHunks: allHunks.length,
            });
          }
          const lines = input.diffIndex.files.map((f) => {
            const unreadIdx = f.hunks.filter((h) => !readHunks.has(`${f.file}#${h.index}`)).map((h) => h.index);
            const state = f.hunks.length === 0
              ? 'no hunks'
              : unreadIdx.length === 0
                ? 'all read'
                : `unread hunks: [${unreadIdx.join(',')}]`;
            return `- ${f.file} (${f.status}, +${f.addedLines}/-${f.removedLines}, ${f.hunks.length} hunks, ${state})`;
          });
          if (input.diffIndex.skipped.length > 0) {
            lines.push('', `Skipped files (${input.diffIndex.skipped.length}):`);
            for (const s of input.diffIndex.skipped.slice(0, 30)) lines.push(`- ${s.file} (${s.reason})`);
            if (input.diffIndex.skipped.length > 30) {
              lines.push(`... and ${input.diffIndex.skipped.length - 30} more skipped files`);
            }
          }
          return textResult(lines.join('\n'), {
            files: input.diffIndex.files.length,
            readHunks: readHunks.size,
            totalHunks: allHunks.length,
          }, limits.toolChars);
        }

        const safeFile = safeInputPath(params.file);
        const entry = input.diffIndex.files.find((f) => f.file === safeFile);
        if (!entry) throw new Error(`File "${safeFile}" is not in the reviewable changed files`);
        if (entry.hunks.length === 0) {
          return textResult(`${entry.header}\n(no text hunks; status=${entry.status})`, { file: entry.file });
        }
        const startIdx = params.hunkIndex ?? 0;
        if (!Number.isSafeInteger(startIdx) || startIdx < 0 || startIdx >= entry.hunks.length) {
          throw new Error(`hunkIndex must be between 0 and ${entry.hunks.length - 1}`);
        }
        const charOffset = params.charOffset ?? 0;
        if (!Number.isSafeInteger(charOffset) || charOffset < 0) {
          throw new Error('charOffset must be a non-negative integer');
        }

        const budget = limits.toolChars;
        const firstHunk = entry.hunks[startIdx];
        if (charOffset > 0 || firstHunk.numbered.length > budget - entry.header.length - 200) {
          const fullText = firstHunk.numbered;
          if (charOffset >= fullText.length) {
            throw new Error(`charOffset ${charOffset} exceeds hunk length ${fullText.length}`);
          }
          const sliceLen = Math.max(1_000, budget - entry.header.length - 240);
          const slice = fullText.slice(charOffset, charOffset + sliceLen);
          const nextOffset = charOffset + slice.length < fullText.length ? charOffset + slice.length : undefined;
          if (nextOffset === undefined) {
            readHunks.add(`${entry.file}#${firstHunk.index}`);
            callbacks?.onCoverageChange?.(getCoverage()!);
          }
          const footer = nextOffset !== undefined
            ? `\n[继续读取本 hunk：请调用 get_diff({ file: "${entry.file}", hunkIndex: ${firstHunk.index}, charOffset: ${nextOffset} })]`
            : startIdx + 1 < entry.hunks.length
              ? `\n[下一 hunk：hunkIndex=${startIdx + 1}/${entry.hunks.length}]`
              : '\n[已到达该文件最后一个 hunk]';
          return textResult(`${entry.header}${slice}${footer}`, {
            file: entry.file,
            hunkIndex: firstHunk.index,
            nextCharOffset: nextOffset,
            nextHunkIndex: nextOffset === undefined && startIdx + 1 < entry.hunks.length ? startIdx + 1 : undefined,
          });
        }

        const parts: string[] = [entry.header];
        let used = entry.header.length;
        let idx = startIdx;
        while (idx < entry.hunks.length) {
          const h = entry.hunks[idx];
          const block = `[hunk ${h.index}/${entry.hunks.length}]\n${h.numbered}`;
          if (idx > startIdx && used + block.length > budget - 160) break;
          parts.push(block);
          used += block.length;
          readHunks.add(`${entry.file}#${h.index}`);
          idx += 1;
        }
        callbacks?.onCoverageChange?.(getCoverage()!);
        const nextHunkIndex = idx < entry.hunks.length ? idx : undefined;
        if (nextHunkIndex !== undefined) {
          parts.push(`\n[还有剩余 hunk，请继续调用 get_diff({ file: "${entry.file}", hunkIndex: ${nextHunkIndex} })]`);
        }
        return textResult(parts.join('\n'), {
          file: entry.file,
          returnedHunks: idx - startIdx,
          nextHunkIndex,
          readHunks: readHunks.size,
          totalHunks: allHunks.length,
        });
      },
    },
    {
      name: 'read_file',
      label: 'Read workspace file',
      description: 'Read a text file inside the current review workspace. Paths must be workspace-relative.',
      parameters: pathParameters,
      executionMode: 'sequential',
      execute: async (_id, args, signal) => {
        signal?.throwIfAborted();
        const params = args as { path: string; startLine?: number; endLine?: number };
        const safe = safeInputPath(params.path);
        const filePath = await resolveTarget(root, safe, false, skippedFiles);
        const contents = await readFileLines(filePath, params.startLine ?? 1, params.endLine, limits.toolChars, signal);
        return textResult(contents.text, { path: safe, truncated: contents.truncated || contents.text.length > limits.toolChars }, limits.toolChars);
      },
    },
    {
      name: 'search_code',
      label: 'Search workspace code',
      description: 'Search text or regex in workspace files. Supports optional directory `path`, `isRegex` (boolean), and filename/glob `include` filter (e.g. "*.ts").',
      parameters: searchParameters,
      executionMode: 'sequential',
      execute: async (_id, args, signal) => {
        signal?.throwIfAborted();
        const params = args as { query: string; path?: string; isRegex?: boolean; include?: string };
        const rawQuery = params.query.trim();
        if (!rawQuery || rawQuery.length > 240) throw new Error('Search query must be 1 to 240 characters');
        let matcher: (line: string) => boolean;
        if (params.isRegex) {
          if (UNSAFE_NESTED_QUANTIFIER.test(rawQuery)) {
            throw new Error('Regex pattern contains nested quantifiers; simplify the pattern or use literal search');
          }
          let regex: RegExp;
          try {
            regex = new RegExp(rawQuery, 'i');
          } catch (err) {
            throw new Error(`Invalid regex pattern: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
          }
          matcher = (line) => regex.test(line.length > MAX_REGEX_LINE_SLICE ? line.slice(0, MAX_REGEX_LINE_SLICE) : line);
        } else {
          const needle = rawQuery.toLowerCase();
          matcher = (line) => line.toLowerCase().includes(needle);
        }
        const searchRoot = params.path === undefined
          ? root
          : await resolveTarget(root, safeInputPath(params.path, true), true, skippedFiles);
        const files = await collectFiles(root, searchRoot, MAX_SEARCH_FILES, skippedFiles, signal, {
          skipNoiseDirs: true,
          priorityDirs: params.path === undefined ? priorityDirs : undefined,
        });
        const includeFilter = params.include?.trim();
        const matches: string[] = [];
        let scanned = 0;
        for (const path of files) {
          signal?.throwIfAborted();
          if (includeFilter && !globMatches(path, includeFilter)) continue;
          const fullPath = join(root, ...path.split('/'));
          const info = await lstat(fullPath);
          if (!info.isFile() || info.size > MAX_SEARCH_FILE_BYTES) continue;
          scanned += 1;
          const contents = await readFile(fullPath, 'utf8');
          if (contents.includes('\0')) continue;
          const lines = contents.split(/\r?\n/);
          for (let lineIndex = 0; lineIndex < lines.length && matches.length < MAX_SEARCH_MATCHES; lineIndex += 1) {
            const line = lines[lineIndex];
            if (matcher(line)) {
              const display = line.length > 600 ? `${line.slice(0, 600)}…` : line;
              matches.push(`${path}:${lineIndex + 1}: ${display}`);
            }
          }
          if (matches.length >= MAX_SEARCH_MATCHES) break;
        }
        const truncated = files.length >= MAX_SEARCH_FILES || matches.length >= MAX_SEARCH_MATCHES;
        const result = matches.length
          ? matches.join('\n') + (truncated ? `\n[搜索结果已达上限，已扫描 ${scanned} 个文件；可通过 path 或 include 缩小范围]` : '')
          : 'No matches found.';
        return textResult(result, {
          scannedFiles: scanned,
          matches: matches.length,
          truncated: result.length > limits.toolChars || truncated,
        }, limits.toolChars);
      },
    },
    {
      name: 'list_files',
      label: 'List workspace files',
      description: 'List workspace-relative text and source file paths under a directory, with a fixed upper bound.',
      parameters: fileListParameters,
      executionMode: 'sequential',
      execute: async (_id, args, signal) => {
        signal?.throwIfAborted();
        const params = args as { path?: string; limit?: number };
        const directory = params.path === undefined
          ? root
          : await resolveTarget(root, safeInputPath(params.path, true), true, skippedFiles);
        const limit = Math.min(MAX_LIST_FILES, Math.max(1, Math.floor(params.limit ?? MAX_LIST_FILES)));
        const files = await collectFiles(root, directory, limit, skippedFiles, signal, {
          skipNoiseDirs: params.path === undefined,
        });
        const result = files.length ? files.join('\n') : 'No files found.';
        return textResult(result, {
          count: files.length,
          truncated: result.length > limits.toolChars || files.length >= limit,
        }, limits.toolChars);
      },
    },
  ];

  if (autonomous && input.codeGraph) {
    const cg = input.codeGraph;
    tools.push({
      name: 'query_code_graph',
      label: 'Query CodeGraph symbol references',
      description: 'Query the repository CodeGraph index for symbol definitions, callers, or search results (read-only).',
      parameters: {
        ...SAFE_OBJECT,
        properties: {
          query: { type: 'string', minLength: 1, maxLength: 160 },
        },
        required: ['query'],
      },
      executionMode: 'sequential',
      execute: async (_id, args, signal) => {
        signal?.throwIfAborted();
        const { query } = args as { query: string };
        const clean = query.trim();
        if (!clean || clean.length > 160) throw new Error('query must be 1 to 160 characters');
        const cli = codeGraphCommand(['search', clean]);
        const { stdout } = await execFileAsync(cli.command, cli.args, {
          cwd: cg.workspace,
          env: codeGraphEnv(cg.indexName),
          signal,
          timeout: 15_000,
          maxBuffer: 256 * 1024,
          windowsHide: true,
        });
        return textResult(stdout.trim() || 'No CodeGraph matches found.', { query: clean }, limits.toolChars);
      },
    });
  }

  if (autonomous) {
    tools.push({
      name: 'record_issue',
      label: 'Record confirmed review issue draft',
      description: 'Record one confirmed defect incrementally so large reports do not risk output truncation. Validated immediately; duplicates are merged automatically. Still call submit_review at the end with the final summary.',
      parameters: issueSchema,
      executionMode: 'sequential',
      execute: async (_id, params: unknown, signal) => {
        signal?.throwIfAborted();
        if (submitted) throw new Error('A review was already submitted');
        await ensureLineCountsForCandidate(params);
        const problems: string[] = [];
        const valid = validateSingleIssue(params, 'issue', allowedFilesSet, submitContext, problems);
        if (!valid || problems.length > 0) {
          throw new Error(`Issue rejected: ${problems.join('; ')}`);
        }
        const key = issueKey(valid);
        const existing = draftMap.get(key);
        if (existing) {
          const merged = mergePiIssues([existing.issue, valid])[0];
          existing.issue = merged;
          const idx = drafts.findIndex((d) => issueKey(d) === key);
          if (idx >= 0) drafts[idx] = merged;
          callbacks?.onDraftRecorded?.(draftMap.size, getDrafts());
          return textResult(`Duplicate issue merged into ${existing.id}. Total drafts: ${draftMap.size}.`, {
            issueId: existing.id, duplicate: true, totalDrafts: draftMap.size,
          });
        }
        if (draftMap.size >= MAX_ISSUES) {
          throw new Error(`Cannot record more than ${MAX_ISSUES} issues`);
        }
        const issueId = `D${nextDraftSeq++}`;
        draftMap.set(key, { id: issueId, issue: valid });
        drafts.push(valid);
        callbacks?.onDraftRecorded?.(draftMap.size, getDrafts());
        return textResult(`Recorded ${issueId} (${valid.file}${valid.startLine ? `:${valid.startLine}` : ''}). Total drafts: ${draftMap.size}.`, {
          issueId, duplicate: false, totalDrafts: draftMap.size,
        });
      },
    });
    tools.push({
      name: 'retract_issue',
      label: 'Retract a recorded draft issue',
      description: 'Remove a previously recorded draft issue (e.g. "D1") when further investigation shows it is a false positive, already handled by callers/framework, or out of scope.',
      parameters: {
        ...SAFE_OBJECT,
        properties: {
          issueId: { type: 'string', minLength: 1, maxLength: 32 },
          reason: { type: 'string', maxLength: 300 },
        },
        required: ['issueId'],
      },
      executionMode: 'sequential',
      execute: async (_id, args, signal) => {
        signal?.throwIfAborted();
        if (submitted) throw new Error('A review was already submitted');
        const params = (args ?? {}) as { issueId?: unknown; reason?: unknown };
        const rawId = typeof params.issueId === 'string' ? params.issueId.trim() : '';
        const normalizedId = rawId.toUpperCase();
        let matchedKey: string | undefined;
        let matchedEntry: { id: string; issue: NormalizedIssue } | undefined;
        for (const [k, entry] of draftMap.entries()) {
          if (entry.id.toUpperCase() === normalizedId) {
            matchedKey = k;
            matchedEntry = entry;
            break;
          }
        }
        if (!matchedKey || !matchedEntry) {
          const activeIds = [...draftMap.values()].map((e) => e.id).join(', ');
          throw new Error(`Draft issue "${rawId}" not found. Active drafts: ${activeIds || 'none'}`);
        }
        draftMap.delete(matchedKey);
        const idx = drafts.findIndex((d) => issueKey(d) === matchedKey);
        if (idx >= 0) drafts.splice(idx, 1);
        callbacks?.onDraftRecorded?.(draftMap.size, getDrafts());
        const loc = `${matchedEntry.issue.file ?? ''}${matchedEntry.issue.startLine ? `:${matchedEntry.issue.startLine}` : ''}`;
        return textResult(`Retracted ${matchedEntry.id} (${loc}). Remaining drafts: ${draftMap.size}.`, {
          issueId: matchedEntry.id, retracted: true, remainingDrafts: draftMap.size,
        });
      },
    });
  }

  tools.push({
    name: 'submit_review',
    label: 'Submit structured review',
    description: autonomous
      ? 'Submit the final review report. Pass a concise summary and any remaining issues not yet recorded via record_issue (empty array if none or all already recorded). All reviewable hunks must be read first.'
      : 'Submit the one final structured review. Call exactly once after analysis; an empty issues array is valid. Each issue must name a changed file. For an existing file, include a startLine shown in the numbered diff; for a deleted file, omit line numbers.',
    parameters: submitReviewParameters,
    executionMode: 'sequential',
    execute: async (_id, params: unknown, signal) => {
      signal?.throwIfAborted();
      if (submitted) throw new Error('A review was already submitted');
      const report = await finalizeReport(params, true);
      submitted = true;
      submit(report);
      return {
        ...textResult('Review submitted.', { issueCount: report.issues.length }),
        terminate: true,
      };
    },
  });

  for (const tool of tools) {
    const execute = tool.execute;
    tool.execute = async (...args) => {
      try {
        return await execute(...args);
      } catch (err) {
        if (err instanceof Error && 'path' in err) {
          throw new Error('Workspace path is missing or inaccessible', { cause: err });
        }
        throw err;
      }
    };
  }

  return {
    tools,
    getDrafts,
    formatDraftSummary,
    getUnreadSummary,
    getCoverage,
    isIncompleteCoverage: () => incompleteCoverage,
    validateAndFinalizeFallback: async (raw: unknown) => {
      const report = await finalizeReport(raw, true);
      submitted = true;
      submit(report);
      return report;
    },
  };
}

export async function createPiTools(
  input: PiToolContext,
  submit: (report: NormalizedReport) => void,
): Promise<AgentTool[]> {
  return (await createPiToolSession(input, submit)).tools;
}

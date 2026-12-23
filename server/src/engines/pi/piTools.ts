import { lstat, open, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { NormalizedIssue, NormalizedReport } from '../types.js';
import type { PiLimits } from './contracts.js';
import { parseChunk, resolveAnchorLine, type FileAnchors } from './piAnchors.js';
import { DEFAULT_CONTEXT_WINDOW, piLimitsFor } from './piLimits.js';
import { DENIED_DIRS, reportPath } from './piPaths.js';
import { MAX_CHUNKS } from './piConfig.js';

export { reportPath } from './piPaths.js';

const MAX_FILE_READ_BYTES = 512 * 1024;
const MAX_FILE_READ_LINES = 400;
const MAX_SEARCH_MATCHES = 40;
const MAX_SEARCH_FILES = 1_200;
const MAX_LIST_FILES = 300;
const MAX_ISSUES = 200;
const MAX_SUMMARY = 4_000;
const STANDARD_SEVERITIES = new Set(['critical', 'high', 'medium', 'low']);
const STANDARD_CATEGORIES = new Set([
  'bug', 'security', 'performance', 'maintainability', 'test', 'style', 'documentation', 'other',
]);
const SEVERITY_RANK: Record<string, number> = { critical: 4, high: 3, medium: 2, low: 1 };

const SAFE_OBJECT = { type: 'object', additionalProperties: false } as const;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Where a submitted issue may point: the anchors of one chunk and its deleted files. */
export interface SubmitContext {
  anchors: Map<string, FileAnchors>;
  deleted: Set<string>;
}

/**
 * Validate a structured report. Without a submit context only the shape is
 * checked (stored reports). With one, every issue must also point at this
 * chunk's patch; a report with misplaced issues is rejected as a whole so the
 * model can correct it, because a dropped issue may have been a real finding.
 */
export function validatePiReport(
  value: unknown, changedFiles?: string[], context?: SubmitContext
): NormalizedReport {
  if (!record(value)) throw new Error('submit_review requires a report object');
  const summary = typeof value.summary === 'string' ? value.summary.trim() : '';
  // Stored reports can include every validated chunk, regardless of later config changes.
  const parts = changedFiles === undefined ? MAX_CHUNKS : 1;
  if (!summary || summary.length > parts * (MAX_SUMMARY + 1) - 1) throw new Error('Review summary is missing or too long');
  if (!Array.isArray(value.issues) || value.issues.length > parts * MAX_ISSUES) {
    throw new Error(`Review issues must be an array with at most ${parts * MAX_ISSUES} entries`);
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
    if (!record(item)) {
      if (context) problems.push(`issues[${index}]: issue must be an object`);
      continue;
    }
    const description = typeof item.description === 'string' ? item.description.trim() : '';
    if (!description || description.length > 12_000) {
      if (context) problems.push(`issues[${index}]: description must contain 1 to 12000 characters`);
      continue;
    }

    let file: string | undefined;
    if (item.file !== undefined) {
      file = reportPath(item.file);
      // Shape-only mode keeps dropping unknown files. Against a patch the model
      // is told, so it can move the finding to a file this chunk actually changed.
      if (!file || (allowedFiles && !allowedFiles.has(file))) {
        if (context) problems.push(`issues[${index}]: file must be one of the changed files`);
        continue;
      }
    }
    if (!context && allowedFiles && (file === undefined || item.startLine === undefined)) continue;

    const startLine = item.startLine;
    const endLine = item.endLine;
    if (
      (startLine !== undefined && (!Number.isSafeInteger(startLine) || (startLine as number) < 1)) ||
      (endLine !== undefined && (!Number.isSafeInteger(endLine) || (endLine as number) < 1)) ||
      (endLine !== undefined && startLine === undefined) ||
      (startLine !== undefined && endLine !== undefined && (endLine as number) < (startLine as number))
    ) {
      if (context) problems.push(`issues[${index}]: line range is invalid`);
      continue;
    }
    if (context && typeof item.severity === 'string' && !STANDARD_SEVERITIES.has(item.severity.toLowerCase())) {
      problems.push(`issues[${index}]: unknown severity`);
      continue;
    }
    if (context && typeof item.category === 'string' && !STANDARD_CATEGORIES.has(item.category.toLowerCase())) {
      problems.push(`issues[${index}]: unknown category`);
      continue;
    }
    if (item.severity !== undefined && typeof item.severity !== 'string') {
      if (context) problems.push(`issues[${index}]: severity must be a string`);
      continue;
    }
    if (item.category !== undefined && typeof item.category !== 'string') {
      if (context) problems.push(`issues[${index}]: category must be a string`);
      continue;
    }
    const suggestion = item.suggestion;
    if (suggestion !== undefined && (typeof suggestion !== 'string' || suggestion.length > 12_000)) {
      if (context) problems.push(`issues[${index}]: suggestion must be a string of at most 12000 characters`);
      continue;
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
    if (!context) {
      issues.push(issue);
      continue;
    }

    // Location rules for the chunk under review.
    if (file === undefined) {
      problems.push(`issues[${index}]: file must be one of the changed files`);
      continue;
    }
    const anchors = context.anchors.get(file);
    if (anchors?.deleted || context.deleted.has(file)) {
      // The file is gone at this node: keep the finding, it has no line to point at.
      const withoutLines: NormalizedIssue = { ...issue };
      delete withoutLines.startLine;
      delete withoutLines.endLine;
      issues.push(withoutLines);
      continue;
    }
    if (!anchors) {
      problems.push(`issues[${index}]: ${file} has no changed lines in this chunk`);
      continue;
    }
    if (startLine === undefined) {
      problems.push(`issues[${index}]: ${file} needs a startLine taken from the numbered diff`);
      continue;
    }
    const start = resolveAnchorLine(anchors, startLine as number);
    if (!start.ok) {
      problems.push(`issues[${index}]: ${file} line ${startLine} is outside the reviewed patch (${start.reason})`);
      continue;
    }
    let end = endLine as number | undefined;
    if (end !== undefined) {
      const resolved = resolveAnchorLine(anchors, end);
      if (!resolved.ok) {
        problems.push(`issues[${index}]: ${file} line ${end} is outside the reviewed patch (${resolved.reason})`);
        continue;
      }
      end = resolved.line;
    }
    // Mapping removed lines can move the start past the end: the finding is
    // about the deleted line, so it keeps that single line as its anchor.
    if (end !== undefined && end < start.line) end = start.line;
    issues.push({ ...issue, startLine: start.line, ...(end === undefined ? {} : { endLine: end }) });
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

/**
 * Collapse issues that share a file, a line range and a description: keep the
 * highest severity and fill category and suggestion from the other copies.
 * The key matches the report index's own de-duplication.
 */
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
  if (parts.some((part) => DENIED_DIRS.has(part.toLowerCase()))) {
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

// Diff paths use forward slashes. Compare aliases conservatively on hosts that
// commonly use case-insensitive file systems and decomposed Unicode names.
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

async function collectFiles(
  root: string,
  startDirectory: string,
  limit: number,
  excluded: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<string[]> {
  const collected: string[] = [];
  let visitedEntries = 0;
  const walk = async (directory: string): Promise<void> => {
    if (collected.length >= limit || visitedEntries >= 10_000) return;
    signal?.throwIfAborted();
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      visitedEntries += 1;
      if (visitedEntries >= 10_000 || collected.length >= limit) break;
      if (entry.name.includes('\0') || DENIED_DIRS.has(entry.name.toLowerCase())) continue;
      const fullPath = join(directory, entry.name);
      const relativePath = relative(root, fullPath).split(sep).join('/');
      if (!reportPath(relativePath)) continue;
      if (excluded.has(pathKey(relativePath))) continue;
      // Do not follow symlinks. This avoids both workspace escape and confusing
      // duplicate paths through in-tree links.
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) await walk(fullPath);
      else if (entry.isFile()) collected.push(relativePath);
    }
  };
  await walk(startDirectory);
  return collected;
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
  const endLine = Math.min(requestedEndLine ?? Infinity, startLine + MAX_FILE_READ_LINES - 1);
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

interface PiToolContext {
  workspacePath: string;
  diff: string;
  changedFiles: string[];
  skippedFiles?: string[];
  /** Omitted by direct calls from tests; the default reproduces V1. */
  limits?: PiLimits;
}

async function isWorkspaceFile(root: string, path: string): Promise<boolean> {
  try {
    return (await stat(join(root, ...path.split('/')))).isFile();
  } catch {
    return false;
  }
}

/**
 * The tool module intentionally imports the Agent tool contract as a type only;
 * report restoration can import validatePiReport without loading the agent SDK.
 */
export async function createPiTools(
  input: PiToolContext,
  submit: (report: NormalizedReport) => void,
): Promise<AgentTool[]> {
  const root = await realpath(input.workspacePath);
  const rootInfo = await stat(root);
  if (!rootInfo.isDirectory()) throw new Error('Pi workspacePath must be a directory');
  const changedFiles = input.changedFiles.map((path) => {
    const safe = reportPath(path);
    if (!safe) throw new Error('Changed file list contains an unsafe path');
    return safe;
  });
  // A resolved workspace path is checked against the same set as its alias.
  // Directory walks already start from the real path and never follow links.
  const skippedFiles = new Set<string>();
  for (const path of input.skippedFiles ?? []) {
    const safe = reportPath(path);
    if (safe) skippedFiles.add(pathKey(safe)); // protected paths are always denied
  }
  const limits = input.limits ?? piLimitsFor(DEFAULT_CONTEXT_WINDOW);
  const view = parseChunk(input.diff);
  // A changed file that no longer exists was deleted wholesale. It has no line
  // to point at, so findings on it are kept without one.
  const deleted = new Set<string>();
  for (const name of changedFiles) {
    const anchors = view.files.get(name);
    if (anchors?.deleted) {
      deleted.add(name);
    } else if (!anchors || anchors.ranges.length === 0) {
      if (!(await isWorkspaceFile(root, name))) deleted.add(name);
    }
  }

  const diffParameters = {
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
      description: { type: 'string', minLength: 1, maxLength: 12_000 },
      suggestion: { type: 'string', maxLength: 12_000 },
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
  const tools: AgentTool[] = [
    {
      name: 'get_diff',
      label: 'Get review diff',
      description: 'Return the numbered patch for this review. Added and context lines start with their new-file line number, removed lines with the old one.',
      parameters: diffParameters,
      executionMode: 'sequential',
      execute: async (_id, _params, signal) => {
        signal?.throwIfAborted();
        // Never truncated: the chunk was sized to fit before it got here.
        return textResult(view.numbered, { totalBytes: Buffer.byteLength(input.diff) });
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
      description: 'Search literal text in bounded text files under the workspace. Query is a literal substring, not a regular expression.',
      parameters: searchParameters,
      executionMode: 'sequential',
      execute: async (_id, args, signal) => {
        signal?.throwIfAborted();
        const params = args as { query: string; path?: string };
        const query = params.query.trim().toLowerCase();
        if (!query || query.length > 240) throw new Error('Search query must be 1 to 240 characters');
        const searchRoot = params.path === undefined
          ? root
          : await resolveTarget(root, safeInputPath(params.path, true), true, skippedFiles);
        const files = await collectFiles(root, searchRoot, MAX_SEARCH_FILES, skippedFiles, signal);
        const matches: string[] = [];
        let scanned = 0;
        for (const path of files) {
          signal?.throwIfAborted();
          const fullPath = join(root, ...path.split('/'));
          const info = await lstat(fullPath);
          if (!info.isFile() || info.size > 128 * 1024) continue;
          scanned += 1;
          const contents = await readFile(fullPath, 'utf8');
          if (contents.includes('\0')) continue;
          const lines = contents.split(/\r?\n/);
          for (let lineIndex = 0; lineIndex < lines.length && matches.length < MAX_SEARCH_MATCHES; lineIndex += 1) {
            const line = lines[lineIndex];
            if (line.toLowerCase().includes(query)) {
              const display = line.length > 600 ? `${line.slice(0, 600)}…` : line;
              matches.push(`${path}:${lineIndex + 1}: ${display}`);
            }
          }
          if (matches.length >= MAX_SEARCH_MATCHES) break;
        }
        const result = matches.length ? matches.join('\n') : 'No matches found.';
        return textResult(result, {
          scannedFiles: scanned,
          matches: matches.length,
          truncated: result.length > limits.toolChars || files.length >= MAX_SEARCH_FILES || matches.length >= MAX_SEARCH_MATCHES,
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
        const files = await collectFiles(root, directory, limit, skippedFiles, signal);
        const result = files.length ? files.join('\n') : 'No files found.';
        return textResult(result, {
          count: files.length,
          truncated: result.length > limits.toolChars || files.length >= limit,
        }, limits.toolChars);
      },
    },
    {
      name: 'submit_review',
      label: 'Submit structured review',
      description: 'Submit the one final structured review. Call exactly once after analysis; an empty issues array is valid. Each issue must name a changed file. For an existing file, include a startLine shown in the numbered diff; for a deleted file, omit line numbers.',
      parameters: submitReviewParameters,
      executionMode: 'sequential',
      execute: async (_id, params: unknown, signal) => {
        signal?.throwIfAborted();
        if (submitted) throw new Error('A review was already submitted');
        const report = validatePiReport(params, changedFiles, { anchors: view.files, deleted });
        submitted = true;
        submit(report);
        return {
          ...textResult('Review submitted.', { issueCount: report.issues.length }),
          terminate: true,
        };
      },
    },
  ];
  // SDK tool exceptions are sent back to the model. Never expose host paths from fs errors.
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
  return tools;
}

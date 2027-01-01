import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { runGit } from '../../vcs/git.js';
import { runSvn } from '../../vcs/svn.js';

const MAX_DIFF_BYTES = 128 * 1024;
const MAX_WINDOW_CHARS = 12_000;
const DIFF_TIMEOUT_MS = 15_000;

export interface VerifierRepoAuth {
  type: 'svn' | 'git';
  url: string;
  username?: string;
  password?: string;
  branch?: string;
}

/**
 * Resolve a repository-relative path safely inside `workspacePath`, blocking
 * absolute paths, `..` traversal, and symlinks escaping the workspace root.
 */
export function resolveSafeWorkspacePath(workspacePath: string, relFile: string): string | null {
  const cleaned = relFile.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!cleaned || cleaned.includes('\0') || isAbsolute(cleaned)) return null;
  if (cleaned.split('/').some((seg) => seg === '..')) return null;

  let rootReal: string;
  try {
    rootReal = realpathSync(workspacePath);
  } catch {
    return null;
  }
  const candidate = resolve(rootReal, cleaned);
  const rel = relative(rootReal, candidate);
  if (!rel || rel.startsWith('..') || rel.includes(`..${sep}`) || isAbsolute(rel)) return null;
  if (!existsSync(candidate)) return null;

  try {
    const fileReal = realpathSync(candidate);
    const realRel = relative(rootReal, fileReal);
    if (!realRel || realRel.startsWith('..') || realRel.includes(`..${sep}`) || isAbsolute(realRel)) {
      return null;
    }
    return fileReal;
  } catch {
    return null;
  }
}

/** Read a line-numbered code window around `[startLine, endLine]` from the snapshot workspace. */
export function readFileWindow(
  workspacePath: string | undefined,
  relFile: string | undefined,
  startLine?: number,
  endLine?: number,
  radius = 60
): string {
  if (!workspacePath || !relFile) return '';
  const safePath = resolveSafeWorkspacePath(workspacePath, relFile);
  if (!safePath) return '';

  let content: string;
  try {
    content = readFileSync(safePath, 'utf8');
  } catch {
    return '';
  }

  const lines = content.split(/\r?\n/);
  if (lines.length === 0) return '';

  const centerStart = startLine && startLine >= 1 ? startLine : 1;
  const centerEnd = endLine && endLine >= centerStart ? endLine : centerStart;
  const from = Math.max(1, centerStart - radius);
  const to = Math.min(lines.length, centerEnd + radius);

  const numbered: string[] = [];
  let charCount = 0;
  for (let ln = from; ln <= to; ln++) {
    const marker = ln >= centerStart && ln <= centerEnd ? '>' : ' ';
    const line = `${marker}${String(ln).padStart(5, ' ')}| ${lines[ln - 1]}`;
    if (charCount + line.length + 1 > MAX_WINDOW_CHARS) {
      numbered.push('... (源码窗口已按长度上限截断)');
      break;
    }
    numbered.push(line);
    charCount += line.length + 1;
  }
  return numbered.join('\n');
}

/** Extract single-file unified diff for the reviewed commit/revision (best-effort, bounded). */
export async function extractTaskFileDiff(
  auth: VerifierRepoAuth,
  workspacePath: string | undefined,
  node: string,
  relFile: string | undefined,
  signal?: AbortSignal
): Promise<string> {
  if (!workspacePath || !relFile) return '';
  const normalizedFile = relFile.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalizedFile || normalizedFile.includes('\0') || normalizedFile.split('/').includes('..')) {
    return '';
  }

  try {
    if (auth.type === 'git') {
      const { stdout } = await runGit(
        ['show', '--no-color', '--format=', '--unified=5', node, '--', normalizedFile],
        {
          cwd: workspacePath,
          timeoutMs: DIFF_TIMEOUT_MS,
          maxStdoutBytes: MAX_DIFF_BYTES,
          signal,
        }
      );
      return stdout.trim().slice(0, 14_000);
    }

    const rev = node.replace(/^[rR]/, '');
    if (!/^\d+$/.test(rev)) return '';
    const { stdout } = await runSvn(
      ['diff', '-c', rev, normalizedFile],
      { username: auth.username, password: auth.password },
      {
        cwd: workspacePath,
        timeoutMs: DIFF_TIMEOUT_MS,
        maxStdoutBytes: MAX_DIFF_BYTES,
        signal,
      }
    );
    return stdout.trim().slice(0, 14_000);
  } catch (err) {
    if (signal?.aborted) throw err;
    return '';
  }
}

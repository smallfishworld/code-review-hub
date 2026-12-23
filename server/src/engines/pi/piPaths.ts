/**
 * Workspace-relative path rules shared by report validation, diff collection
 * and the read-only tools. Kept free of other engine imports so both the
 * worker and report restoration can load it.
 */

export const DENIED_DIRS = new Set([
  '.git', '.svn', '.codegraph', '.ssh', '.aws', '.gnupg', '.codex', '.claude', '.cursor', '.agents', 'node_modules',
]);

/** Build/cache directories skipped during workspace directory walks & code search in large repos. */
export const NOISE_SCAN_DIRS = new Set([
  'build', 'dist', 'target', 'out', 'bin', 'obj', '.next', '.nuxt', '.turbo',
  'vendor', 'third_party', '3rdparty', 'cmakefiles', '__pycache__', '.venv', 'venv',
  '.gradle', '.idea', '.vs', 'coverage', '.cache', '.pytest_cache', '.mypy_cache',
]);

/** True when a path segment names a protected directory (including managed `.codegraph-crh-*` indices). */
export function isDeniedDir(segment: string): boolean {
  const lower = segment.toLowerCase();
  return DENIED_DIRS.has(lower) || lower.startsWith('.codegraph-crh-');
}

/** Lockfiles and generated noise files skipped automatically in autonomous diff review. */
export const DEFAULT_LOCK_OR_NOISE_BASENAMES = new Set([
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'cargo.lock',
  'poetry.lock',
  'pipfile.lock',
  'composer.lock',
  'gemfile.lock',
  'go.sum',
  'flake.lock',
  'bun.lockb',
  'bun.lock',
]);

function globToRegex(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '<<<GLOBSTAR>>>')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/<<<GLOBSTAR>>>/g, '.*');
  return new RegExp(`^(?:.*/)?${escaped}$`, 'i');
}

/** Whether a workspace-relative path is a lockfile, minified bundle, or matches user ignore patterns. */
export function isIgnoredNoiseFile(relativePath: string, extraPatterns: readonly string[] = []): boolean {
  const portable = relativePath.replace(/\\/g, '/');
  const base = (portable.split('/').at(-1) ?? '').toLowerCase();
  if (DEFAULT_LOCK_OR_NOISE_BASENAMES.has(base)) return true;
  if (/\.(?:min\.js|min\.css|bundle\.js|js\.map|css\.map)$/i.test(base)) return true;
  for (const raw of extraPatterns) {
    const pat = raw.trim();
    if (!pat) continue;
    if (globToRegex(pat).test(portable)) return true;
  }
  return false;
}

/** Appended to the summary when unreviewable or ignored files were left out of the patch. */
export function skippedFilesNote(files: string[], language: string): string {
  if (files.length === 0) return '';
  return /中|zh|chinese/i.test(language)
    ? `未纳入评审的文件（二进制、受保护、编码异常或忽略路径）：${files.join('、')}`
    : `Not reviewed (binary, protected, encoding or ignored paths): ${files.join(', ')}`;
}

/** Normalize a workspace-relative path, or return undefined when it is unsafe. */
export function reportPath(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 1_000 || value.includes('\0')) {
    return undefined;
  }
  const portable = value.replace(/\\/g, '/');
  if (portable.startsWith('/') || portable.includes(':')) return undefined;
  const parts = portable.split('/').filter((part) => part !== '' && part !== '.');
  if (parts.length === 0 || parts.some((part) => part === '..' || isDeniedDir(part))) {
    return undefined;
  }
  const base = parts.at(-1)!.toLowerCase();
  if (
    base === '.env' || base.startsWith('.env.') || base === '.npmrc' || base === '.netrc' ||
    /^(?:credentials|secrets?)(?:\.(?:json|toml|ini|properties|ya?ml|txt|xml))?$/.test(base) ||
    base === 'id_rsa' ||
    base === 'id_ed25519' || base === 'authorized_keys' || base === 'known_hosts' ||
    /\.(?:pem|key|p12|pfx|keystore)$/i.test(base)
  ) return undefined;
  return parts.join('/');
}

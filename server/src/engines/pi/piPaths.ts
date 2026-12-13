/**
 * Workspace-relative path rules shared by report validation, diff collection
 * and the read-only tools. Kept free of other engine imports so both the
 * worker and report restoration can load it.
 */

export const DENIED_DIRS = new Set([
  '.git', '.svn', '.codegraph', '.ssh', '.aws', '.gnupg', '.codex', '.claude', '.cursor', '.agents', 'node_modules',
]);

/** Normalize a workspace-relative path, or return undefined when it is unsafe. */
export function reportPath(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 1_000 || value.includes('\0')) {
    return undefined;
  }
  const portable = value.replace(/\\/g, '/');
  if (portable.startsWith('/') || portable.includes(':')) return undefined;
  const parts = portable.split('/').filter((part) => part !== '' && part !== '.');
  if (parts.length === 0 || parts.some((part) => part === '..' || DENIED_DIRS.has(part.toLowerCase()))) {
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

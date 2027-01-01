export const REDACTED = '[REDACTED]';
export const MAX_AUDIT_META_BYTES = 4096;

const SENSITIVE_KEY_RE =
  /(password|passwd|pwd|secret|token|apikey|api_key|authorization|cookie|webhook|privatekey|private_key|credential|smtp_pass|access_key)/i;

const MAX_DEPTH = 4;
const MAX_KEYS = 40;
const MAX_ARRAY_ITEMS = 20;
const MAX_STRING_LEN = 300;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function truncateString(text: string): string {
  return text.length > MAX_STRING_LEN ? `${text.slice(0, MAX_STRING_LEN)}…` : text;
}

/**
 * Recursively redact sensitive keys and bound nesting/length for audit logs.
 */
export function redactAuditData(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return truncateString(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth >= MAX_DEPTH) return '[MAX_DEPTH]';

  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ARRAY_ITEMS).map((item) => redactAuditData(item, depth + 1));
    if (value.length > MAX_ARRAY_ITEMS) {
      items.push(`[+${value.length - MAX_ARRAY_ITEMS} more]`);
    }
    return items;
  }

  if (isPlainObject(value)) {
    const entries = Object.entries(value);
    const out: Record<string, unknown> = {};
    for (let i = 0; i < Math.min(entries.length, MAX_KEYS); i++) {
      const [key, raw] = entries[i];
      if (SENSITIVE_KEY_RE.test(key)) {
        if (raw === null || raw === undefined || raw === '') {
          out[key] = raw;
        } else {
          out[key] = REDACTED;
        }
      } else {
        out[key] = redactAuditData(raw, depth + 1);
      }
    }
    if (entries.length > MAX_KEYS) {
      out._truncatedKeys = entries.length - MAX_KEYS;
    }
    return out;
  }

  return truncateString(String(value));
}

/**
 * Redact and serialize structured audit metadata with a hard 4 KB byte cap.
 */
export function serializeAuditMeta(meta: Record<string, unknown> | null | undefined): string | null {
  if (!meta || typeof meta !== 'object') return null;
  const keys = Object.keys(meta);
  if (keys.length === 0) return null;

  const redacted = redactAuditData(meta);
  const json = JSON.stringify(redacted);
  if (Buffer.byteLength(json, 'utf8') <= MAX_AUDIT_META_BYTES) {
    return json;
  }

  return JSON.stringify({
    _truncated: true,
    keys: keys.slice(0, MAX_KEYS),
    preview: json.slice(0, 1000),
  });
}

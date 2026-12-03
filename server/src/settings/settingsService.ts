import type Database from 'better-sqlite3';
import os from 'node:os';

/**
 * Runtime-editable platform settings stored in the `setting` key-value table.
 *
 * Today this owns the public base URL — the prefix used to build report and
 * share links inside notification messages. Resolution order:
 *   1. DB setting (`public_base_url`, set from the web console)
 *   2. `PUBLIC_BASE_URL` environment variable (read at call time)
 *   3. fallback `http://localhost:<port>` injected at wiring time
 *
 * The service is queried on every link build (share URL, notification
 * context), so console saves take effect immediately without a restart. The
 * per-call cost is one prepared SQLite point read — the same pattern
 * `ChannelService.getTrigger()` already uses per notification.
 */

export type BaseUrlSource = string | (() => string);

export class SettingsError extends Error {
  constructor(
    message: string,
    public readonly statusCode = 400
  ) {
    super(message);
  }
}

export interface BaseUrlState {
  /** DB setting; null when unset (env var / default applies). */
  value: string | null;
  /** What link building actually uses right now. */
  effective: string;
  source: 'setting' | 'env' | 'default';
}

export interface NetworkInfo {
  hostname: string;
  addresses: { name: string; address: string }[];
}

export interface SettingsOptions {
  /** Used when neither the DB setting nor the env var is present. */
  fallbackBaseUrl?: string;
}

export const PUBLIC_BASE_URL_KEY = 'public_base_url';

const DEFAULT_BASE_URL = 'http://localhost:3000';

export class SettingsService {
  private readonly getStmt: Database.Statement;
  private readonly upsertStmt: Database.Statement;
  private readonly deleteStmt: Database.Statement;

  constructor(
    private readonly db: Database.Database,
    private readonly options: SettingsOptions = {}
  ) {
    this.getStmt = db.prepare('SELECT value FROM setting WHERE key = ?');
    this.upsertStmt = db.prepare(
      'INSERT INTO setting (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    );
    this.deleteStmt = db.prepare('DELETE FROM setting WHERE key = ?');
  }

  /**
   * Validate and normalize a base URL: empty string means "clear" (fall back
   * to env/default). Accepts IPs, DNS names and single-label computer names
   * (`new URL('http://CRP-SRV:3000')` parses fine) — never require dots.
   * Query/hash are rejected because the value is prefix-concatenated with
   * `/share/<token>` and `/tasks/<id>` paths.
   */
  normalizeBaseUrl(raw: unknown): string {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed) return '';
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      throw new SettingsError('公网访问地址必须是合法的 http(s) 地址，例如 http://192.168.1.10:3000');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new SettingsError('公网访问地址必须以 http:// 或 https:// 开头');
    }
    if (!url.hostname) {
      throw new SettingsError('公网访问地址缺少主机名（IP、域名或计算机名）');
    }
    if (url.search || url.hash) {
      throw new SettingsError('公网访问地址不能包含查询参数或锚点');
    }
    return trimmed.replace(/\/+$/, '');
  }

  /** Current resolution across all three sources. */
  resolveBaseUrl(): BaseUrlState {
    const row = this.getStmt.get(PUBLIC_BASE_URL_KEY) as { value: string } | undefined;
    const stored = this.normalizeBaseUrl(row?.value); // defensive: legacy rows may be dirty
    if (stored) return { value: stored, effective: stored, source: 'setting' };
    const env = this.normalizeBaseUrl(process.env.PUBLIC_BASE_URL);
    if (env) return { value: null, effective: env, source: 'env' };
    const fallback = (this.options.fallbackBaseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    return { value: null, effective: fallback, source: 'default' };
  }

  /** The prefix link building should use right now. */
  effectiveBaseUrl(): string {
    return this.resolveBaseUrl().effective;
  }

  /** Persist (or clear) the console setting; returns the new resolution. */
  setBaseUrl(raw: unknown): BaseUrlState {
    const normalized = this.normalizeBaseUrl(raw);
    if (normalized) this.upsertStmt.run(PUBLIC_BASE_URL_KEY, normalized);
    else this.deleteStmt.run(PUBLIC_BASE_URL_KEY);
    return this.resolveBaseUrl();
  }

  /** Hostname + deduplicated non-internal IPv4 addresses, for the console's detect action. */
  networkInfo(): NetworkInfo {
    const addresses: { name: string; address: string }[] = [];
    const seen = new Set<string>();
    for (const [name, infos] of Object.entries(os.networkInterfaces())) {
      for (const info of infos ?? []) {
        // Node 22 reports family as the string 'IPv4'; guard the legacy numeric form.
        if ((info.family !== 'IPv4' && (info.family as unknown) !== 4) || info.internal) continue;
        if (seen.has(info.address)) continue;
        seen.add(info.address);
        addresses.push({ name, address: info.address });
      }
    }
    return { hostname: os.hostname(), addresses };
  }
}

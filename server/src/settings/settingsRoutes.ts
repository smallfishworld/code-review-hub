import type { FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { SettingsError, SettingsService } from './settingsService.js';

/**
 * Admin settings API. All paths live under /api/admin and are therefore
 * gated to `user:manage` by the existing ROUTE_RULES wildcard
 * (auth/permissions.ts) — no permission-table entry needed here.
 */
export function buildSettingsRoutes(db: Database.Database, settings: SettingsService) {
  const handle = (
    err: unknown,
    reply: { code(n: number): { send(b: unknown): unknown } }
  ): unknown => {
    if (err instanceof SettingsError) return reply.code(err.statusCode).send({ message: err.message });
    throw err;
  };

  const register = (app: FastifyInstance) => {
    app.get('/api/admin/settings/base-url', async () => settings.resolveBaseUrl());

    app.put('/api/admin/settings/base-url', async (req, reply) => {
      const body = (req.body ?? {}) as { value?: string | null };
      try {
        // undefined / null / '' all clear the setting (fall back to env/default).
        return settings.setBaseUrl(body.value);
      } catch (err) {
        return handle(err, reply);
      }
    });

    app.get('/api/admin/settings/network', async () => settings.networkInfo());
  };

  return { register };
}

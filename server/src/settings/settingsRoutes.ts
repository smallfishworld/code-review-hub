import type { FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { SettingsError, SettingsService } from './settingsService.js';
import {
  getVerifierConfig,
  saveVerifierConfig,
  VerifierConfigError,
  type VerifierConfig,
} from '../engines/verifier/verifierConfig.js';

/**
 * Admin settings API. Paths under /api/admin are gated to `user:manage` by the
 * ROUTE_RULES wildcard; verifier settings use explicit rules in permissions.ts.
 */
export function buildSettingsRoutes(db: Database.Database, settings: SettingsService) {
  const handle = (
    err: unknown,
    reply: { code(n: number): { send(b: unknown): unknown } }
  ): unknown => {
    if (err instanceof SettingsError || err instanceof VerifierConfigError) {
      return reply.code(err.statusCode).send({ message: err.message });
    }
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

    app.get('/api/settings/verifier', async () => getVerifierConfig(db));

    app.put('/api/settings/verifier', async (req, reply) => {
      try {
        return saveVerifierConfig(db, (req.body ?? {}) as Partial<VerifierConfig>);
      } catch (err) {
        return handle(err, reply);
      }
    });
  };

  return { register };
}

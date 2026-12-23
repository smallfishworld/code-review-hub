import type { FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import type { CredentialService } from '../crypto/credentialService.js';
import { resolveProvider } from '../providers/ocrProviderConfig.js';
import { parseOcrConfig } from './ocrConfig.js';
import { parsePiConfig } from './pi/piConfig.js';
import { parsePiCliConfig } from './pi-cli/piCliConfig.js';
import { probePiCli } from './pi-cli/piCliRunner.js';
import type { PiConfig } from './pi/contracts.js';
import { piUsage } from './pi/piUsage.js';
import { testPiProvider } from './pi/piEngine.js';
import {
  bootstrapEngines,
  createEngine,
  defaultEngineId,
  getEngineRow,
  rowToEngine,
  setDefaultEngine,
  EngineNotSupportedError,
  type EngineRow,
} from './registry.js';

/**
 * Engine registry REST API (admin via the global auth guard):
 *   GET    /api/engines
 *   POST   /api/engines
 *   PUT    /api/engines/:id          (rename / enable / disable / config)
 *   DELETE /api/engines/:id
 *   POST   /api/engines/:id/default
 *   GET    /api/engines/:id/capabilities
 *   POST   /api/engines/:id/test     (Pi tool-calling probe)
 */
export function buildEngineRoutes(
  db: Database.Database,
  credentials: CredentialService,
  opts: { dataDir: string }
): { register: (app: FastifyInstance) => void } {
  const KINDS = ['ocr', 'pi', 'pi-cli', 'claude-code', 'codex', 'custom-http', 'custom-script'];

  /** Type-specific settings kept in engine.config; kinds without an adapter have none. */
  function parseConfig(kind: EngineRow['kind'], input: unknown) {
    if (kind === 'pi') return parsePiConfig(input);
    if (kind === 'pi-cli') return parsePiCliConfig(input);
    if (kind === 'ocr') return parseOcrConfig(input);
    return undefined;
  }

  function storedConfig(row: EngineRow) {
    try {
      return parseConfig(row.kind, JSON.parse(row.config));
    } catch {
      return undefined; // A damaged row must not break the list or bypass validation.
    }
  }

  const dto = (row: EngineRow) => ({
    id: row.id,
    name: row.name,
    kind: row.kind,
    config: storedConfig(row),
    enabled: row.enabled === 1,
    isDefault: defaultEngineId(db) === row.id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    capabilities: capabilitiesOf(row),
  });

  const capabilitiesOf = (row: EngineRow) => {
    try {
      return createEngine(row, db, credentials, opts).capabilities;
    } catch {
      return null; // 适配器未实现：UI 据此禁用相关配置项
    }
  };

  const register = (app: FastifyInstance) => {
    app.get('/api/engines', async () => {
      bootstrapEngines(db); // 幂等：保证至少有默认 ocr 引擎
      const rows = db.prepare('SELECT * FROM engine ORDER BY id').all() as Record<
        string,
        unknown
      >[];
      return rows.map((r) => dto(rowToEngine(r)));
    });

    app.get('/api/engines/:id/pi-usage', async (req, reply) => {
      const { id } = req.params as { id: string };
      const { days = '30' } = req.query as { days?: string };
      if (!['7', '30', '90'].includes(days)) return reply.code(400).send({ message: '统计范围须为 7、30 或 90 天' });
      const row = getEngineRow(db, Number(id));
      if (!row || (row.kind !== 'pi' && row.kind !== 'pi-cli')) return reply.code(404).send({ message: 'Pi 引擎不存在' });
      return piUsage(db, row.id, Number(days));
    });

    app.post('/api/engines', async (req, reply) => {
      const body = (req.body ?? {}) as { name?: string; kind?: string; config?: unknown };
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!name) return reply.code(400).send({ message: '名称不能为空' });
      if (!body.kind || !KINDS.includes(body.kind)) {
        return reply.code(400).send({ message: '引擎类型无效' });
      }
      const dup = db.prepare('SELECT id FROM engine WHERE name = ?').get(name);
      if (dup) return reply.code(409).send({ message: `引擎名称 ${name} 已存在` });
      let config = '{}';
      try {
        const parsed = parseConfig(body.kind as EngineRow['kind'], body.config === undefined ? {} : body.config);
        if (parsed) config = JSON.stringify(parsed);
      } catch (err) {
        return reply.code(400).send({ message: (err as Error).message });
      }
      const info = db
        .prepare(`INSERT INTO engine (name, kind, config, enabled) VALUES (?, ?, ?, 1)`)
        .run(name, body.kind, config);
      const row = getEngineRow(db, Number(info.lastInsertRowid))!;
      return reply.code(201).send(dto(row));
    });

    app.put('/api/engines/:id', async (req, reply) => {
      const { id } = req.params as { id: string };
      const row = getEngineRow(db, Number(id));
      if (!row) return reply.code(404).send({ message: '引擎不存在' });
      const body = (req.body ?? {}) as { kind?: string; name?: string; enabled?: boolean; config?: unknown };
      if (body.kind !== undefined && body.kind !== row.kind) {
        return reply.code(400).send({ message: '不可改变已有引擎的类型' });
      }
      if ((body.name !== undefined && (typeof body.name !== 'string' || !body.name.trim())) ||
          (body.enabled !== undefined && typeof body.enabled !== 'boolean')) {
        return reply.code(400).send({ message: '引擎名称或启用状态无效' });
      }
      const name = body.name?.trim() ?? row.name;
      if (name !== row.name) {
        const dup = db.prepare('SELECT id FROM engine WHERE name = ?').get(name);
        if (dup) return reply.code(409).send({ message: `引擎名称 ${name} 已存在` });
      }
      let config = row.config;
      if (body.config !== undefined) {
        try {
          const parsed = parseConfig(row.kind, body.config);
          if (parsed) config = JSON.stringify(parsed);
        } catch (err) {
          return reply.code(400).send({ message: (err as Error).message });
        }
      }
      db.prepare(
        `UPDATE engine SET name = ?, enabled = ?, config = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
         WHERE id = ?`
      ).run(name, body.enabled === undefined ? row.enabled : body.enabled ? 1 : 0, config, row.id);
      return dto(getEngineRow(db, row.id)!);
    });

    app.delete('/api/engines/:id', async (req, reply) => {
      const { id } = req.params as { id: string };
      const row = getEngineRow(db, Number(id));
      if (!row) return reply.code(404).send({ message: '引擎不存在' });
      const inUse = db
        .prepare(
          'SELECT COUNT(*) AS n FROM task WHERE engine_id = ?'
        )
        .get(row.id) as { n: number };
      if (inUse.n > 0) {
        return reply.code(409).send({
          message: `引擎被 ${inUse.n} 个历史任务引用，请停用而非删除`,
        });
      }
      if (db.prepare('SELECT 1 FROM repo WHERE engine_id = ? UNION ALL SELECT 1 FROM monitor_rule WHERE engine_id = ?')
        .get(row.id, row.id)) {
        return reply.code(409).send({ message: '引擎已绑定仓库或监控规则，请先解除绑定' });
      }
      db.prepare('DELETE FROM engine WHERE id = ?').run(row.id);
      if (defaultEngineId(db) === row.id) {
        db.prepare("DELETE FROM setting WHERE key = 'default_engine_id'").run();
      }
      return reply.code(204).send();
    });

    app.post('/api/engines/:id/default', async (req, reply) => {
      const { id } = req.params as { id: string };
      const row = getEngineRow(db, Number(id));
      if (!row) return reply.code(404).send({ message: '引擎不存在' });
      if (!row.enabled) return reply.code(400).send({ message: '停用的引擎不能设为默认' });
      setDefaultEngine(db, row.id);
      return dto(row);
    });

    app.post('/api/engines/:id/test', async (req, reply) => {
      const row = getEngineRow(db, Number((req.params as { id: string }).id));
      if (!row) return reply.code(404).send({ message: '引擎不存在' });
      if ((row.kind !== 'pi' && row.kind !== 'pi-cli') || !row.enabled) {
        return reply.code(400).send({ message: '请选择已启用的 Pi 引擎' });
      }
      if (row.kind === 'pi-cli') {
        let cliCfg;
        try {
          cliCfg = parsePiCliConfig(JSON.parse(row.config));
        } catch {
          return reply.code(400).send({ message: '本机 Pi CLI 配置无法读取，请重新保存配置' });
        }
        const controller = new AbortController();
        const cancel = () => controller.abort();
        reply.raw.once('close', cancel);
        try {
          return await probePiCli(cliCfg.piBin, controller.signal);
        } finally {
          reply.raw.off('close', cancel);
        }
      }
      let config: PiConfig | undefined;
      try {
        config = parsePiConfig(JSON.parse(row.config));
      } catch {
        config = undefined;
      }
      if (!config) return reply.code(400).send({ message: 'Pi 引擎配置无法读取，请重新保存配置' });
      const { providerId } = (req.body ?? {}) as { providerId?: number };
      if (providerId !== undefined && (!Number.isSafeInteger(providerId) || providerId < 1)) {
        return reply.code(400).send({ message: '无效的 Provider ID' });
      }
      const provider = resolveProvider(db, credentials, providerId);
      if (!provider) return { ok: false, error: '请先配置可用的 LLM Provider' };
      const controller = new AbortController();
      const cancel = () => controller.abort();
      reply.raw.once('close', cancel);
      try {
        return await testPiProvider(provider, controller.signal, config);
      } finally {
        reply.raw.off('close', cancel);
      }
    });

    app.get('/api/engines/:id/capabilities', async (req, reply) => {
      const { id } = req.params as { id: string };
      const row = getEngineRow(db, Number(id));
      if (!row) return reply.code(404).send({ message: '引擎不存在' });
      try {
        const engine = createEngine(row, db, credentials, opts);
        return await engine.probe();
      } catch (err) {
        if (err instanceof EngineNotSupportedError) {
          return reply.code(400).send({ message: err.message });
        }
        throw err;
      }
    });
  };

  return { register };
}

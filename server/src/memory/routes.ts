import type { FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { MemoryStore, MemoryError, type MemoryInput, type MemoryKind, type MemoryTier } from './store.js';
import { WikiStore, type WikiPageInput, type WikiPageKind } from './wikiStore.js';
import { assembleReviewContext } from './assembler.js';
import { bootstrapRepoWiki } from './wikiBootstrap.js';
import { enrichModuleWikiFromFalsePositive } from './evolutionLearner.js';
import { consolidateOverflowModules, getMemoryHealth, runArchivalScan, runCompaction } from './evolve.js';
import { processFeedback, revokeFeedback, FeedbackError, type FeedbackInput } from './feedback.js';
import { injectionAuditForTask } from '../mcp/injector.js';
import { resolveRepositoryProvider, resolveProvider } from '../providers/ocrProviderConfig.js';
import type { CredentialService } from '../crypto/credentialService.js';
import { clientIpOf } from '../auth/authRoutes.js';

/**
 * Memory + feedback + L1 Wiki REST API:
 *   GET    /api/repos/:id/memory                 (列表，可带 kind/status)
 *   POST   /api/repos/:id/memory                 (新增)
 *   PUT    /api/repos/:id/memory/:entryId        (编辑/停用/归档)
 *   DELETE /api/repos/:id/memory/:entryId
 *   POST   /api/repos/:id/memory/reload          (手工编辑 markdown 后重载)
 *   POST   /api/repos/:id/memory/profile         (冷启动 Wiki 生成，手动触发)
 *   GET    /api/repos/:id/memory/preview         (预览下一次评审的 5 桶注入文本)
 *   GET    /api/repos/:id/memory/wiki            (Wiki 页面列表)
 *   POST   /api/repos/:id/memory/wiki            (新增/更新 Wiki 页面)
 *   PUT    /api/repos/:id/memory/wiki/:pageId    (编辑 Wiki 页面)
 *   DELETE /api/repos/:id/memory/wiki/:pageId    (删除 Wiki 页面)
 *   POST   /api/tasks/:id/feedback               (issue 反馈)
 *   GET    /api/tasks/:id/mcp                    (MCP 注入审计)
 */
export function buildMemoryRoutes(
  db: Database.Database,
  credentials: CredentialService,
  dataDir: string
): { register: (app: FastifyInstance) => void } {
  const store = new MemoryStore(db, dataDir);
  const wikiStore = new WikiStore(db, dataDir);

  const handleError = (err: unknown, reply: import('fastify').FastifyReply) => {
    if (err instanceof MemoryError || err instanceof FeedbackError) {
      return reply.code(err.statusCode).send({ message: err.message });
    }
    throw err;
  };

  const parsePositiveId = (raw: string): number | null => {
    const n = /^\d{1,15}$/.test(raw) ? Number(raw) : NaN;
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  };

  const register = (app: FastifyInstance) => {
    app.get('/api/repos/:id/memory', async (req, reply) => {
      const { id } = req.params as { id: string };
      const repoId = parsePositiveId(id);
      if (repoId === null) return reply.code(400).send({ message: 'repoId 必须是正整数' });
      const q = (req.query ?? {}) as { kind?: string; status?: string };
      return {
        ftsAvailable: store.ftsAvailable(),
        items: store.list(repoId, {
          kind: q.kind as MemoryKind | undefined,
          status: (q.status as 'active' | 'archived' | 'rejected' | 'all') ?? 'active',
        }),
      };
    });

    app.post('/api/repos/:id/memory', async (req, reply) => {
      const { id } = req.params as { id: string };
      const repoId = parsePositiveId(id);
      if (repoId === null) return reply.code(400).send({ message: 'repoId 必须是正整数' });
      const body = (req.body ?? {}) as Partial<MemoryInput>;
      try {
        const entry = store.create({
          repoId,
          kind: body.kind as MemoryKind,
          scope: typeof body.scope === 'string' ? body.scope : null,
          title: typeof body.title === 'string' ? body.title : '',
          body: typeof body.body === 'string' ? body.body : '',
          confidence: typeof body.confidence === 'number' ? body.confidence : 0.85,
          tier: body.tier === 'candidate' || body.tier === 'verified' ? body.tier : 'verified',
          pinned: Boolean(body.pinned),
          symbol: typeof body.symbol === 'string' ? body.symbol : null,
          keywords: typeof body.keywords === 'string' ? body.keywords : null,
          anchorLine: typeof body.anchorLine === 'number' ? body.anchorLine : null,
          status: body.status,
          fingerprint: typeof body.fingerprint === 'string' ? body.fingerprint : null,
        });
        return reply.code(201).send(entry);
      } catch (err) {
        return handleError(err, reply);
      }
    });

    app.put('/api/repos/:id/memory/:entryId', async (req, reply) => {
      const { id, entryId } = req.params as { id: string; entryId: string };
      const repoId = parsePositiveId(id);
      if (repoId === null) return reply.code(400).send({ message: 'repoId 必须是正整数' });
      // Validated positive integer (taint break): only a well-formed id can
      // reach the store.
      const idNum = parsePositiveId(entryId);
      if (idNum === null) {
        return reply.code(400).send({ message: 'entryId 必须是正整数' });
      }
      const body = (req.body ?? {}) as Partial<MemoryInput>;
      try {
        // Explicit field extraction with type guards — only known memory
        // fields can enter the store, never the raw request body.
        const patch: Partial<MemoryInput> = {};
        if (typeof body.kind === 'string') patch.kind = body.kind as MemoryKind;
        if (typeof body.scope === 'string' || body.scope === null) patch.scope = body.scope;
        if (typeof body.title === 'string') patch.title = body.title;
        if (typeof body.body === 'string') patch.body = body.body;
        if (typeof body.confidence === 'number') patch.confidence = body.confidence;
        if (body.status === 'active' || body.status === 'archived' || body.status === 'rejected') {
          patch.status = body.status;
        }
        if (typeof body.fingerprint === 'string' || body.fingerprint === null) {
          patch.fingerprint = body.fingerprint;
        }
        if (body.tier === 'candidate' || body.tier === 'verified') {
          patch.tier = body.tier as MemoryTier;
        }
        if (typeof body.pinned === 'boolean') patch.pinned = body.pinned;
        if (typeof body.stale === 'boolean') patch.stale = body.stale;
        if (typeof body.symbol === 'string' || body.symbol === null) patch.symbol = body.symbol;
        if (typeof body.keywords === 'string' || body.keywords === null) patch.keywords = body.keywords;
        if (typeof body.anchorLine === 'number' || body.anchorLine === null) {
          patch.anchorLine = body.anchorLine;
        }
        return store.update(idNum, patch, repoId);
      } catch (err) {
        return handleError(err, reply);
      }
    });

    app.delete('/api/repos/:id/memory/:entryId', async (req, reply) => {
      const { id, entryId } = req.params as { id: string; entryId: string };
      const repoId = parsePositiveId(id);
      if (repoId === null) return reply.code(400).send({ message: 'repoId 必须是正整数' });
      const idNum = parsePositiveId(entryId);
      if (idNum === null) {
        return reply.code(400).send({ message: 'entryId 必须是正整数' });
      }
      try {
        store.delete(idNum, repoId);
        return reply.code(204).send();
      } catch (err) {
        return handleError(err, reply);
      }
    });

    app.post('/api/repos/:id/memory/reload', async (req, reply) => {
      const { id } = req.params as { id: string };
      const repoId = parsePositiveId(id);
      if (repoId === null) return reply.code(400).send({ message: 'repoId 必须是正整数' });
      try {
        const entryRes = store.reloadFromMarkdown(repoId);
        const wikiRes = wikiStore.reloadFromMarkdown(repoId);
        return { ...entryRes, wikiUpdated: wikiRes.updated, wikiCreated: wikiRes.created };
      } catch (err) {
        return handleError(err, reply);
      }
    });

    // --- Governance REST APIs ---
    app.get('/api/repos/:id/memory/health', async (req, reply) => {
      const { id } = req.params as { id: string };
      const repoId = parsePositiveId(id);
      if (repoId === null) return reply.code(400).send({ message: 'repoId 必须是正整数' });
      return getMemoryHealth(db, store, wikiStore, repoId, dataDir);
    });

    app.get('/api/repos/:id/memory/evolution', async (req, reply) => {
      const { id } = req.params as { id: string };
      const repoId = parsePositiveId(id);
      if (repoId === null) return reply.code(400).send({ message: 'repoId 必须是正整数' });
      const rows = db
        .prepare(
          `SELECT id, repo_id AS repoId, action, target_type AS targetType, target_id AS targetId,
                  task_id AS taskId, detail, created_at AS createdAt
           FROM memory_evolution_log
           WHERE repo_id = ?
           ORDER BY id DESC
           LIMIT 50`
        )
        .all(repoId);
      return { items: rows };
    });

    app.post('/api/repos/:id/memory/gc', async (req, reply) => {
      const { id } = req.params as { id: string };
      const repoId = parsePositiveId(id);
      if (repoId === null) return reply.code(400).send({ message: 'repoId 必须是正整数' });
      const archived = runArchivalScan(store, repoId, { wikiStore, dataDir });
      return { archived };
    });

    app.post('/api/repos/:id/memory/consolidate', async (req, reply) => {
      const { id } = req.params as { id: string };
      const repoId = parsePositiveId(id);
      if (repoId === null) return reply.code(400).send({ message: 'repoId 必须是正整数' });
      const compaction = runCompaction(db, store, repoId, { force: true });
      const overflow = await consolidateOverflowModules(db, credentials, store, wikiStore, repoId);
      return { ...compaction, ...overflow };
    });

    app.post('/api/repos/:id/memory/batch', async (req, reply) => {
      const { id } = req.params as { id: string };
      const repoId = parsePositiveId(id);
      if (repoId === null) return reply.code(400).send({ message: 'repoId 必须是正整数' });
      const body = (req.body ?? {}) as { action?: unknown; ids?: unknown };
      const action = body.action;
      if (action !== 'archive' && action !== 'promote' && action !== 'delete') {
        return reply.code(400).send({ message: 'action 必须是 archive / promote / delete' });
      }
      if (!Array.isArray(body.ids)) {
        return reply.code(400).send({ message: 'ids 必须是数组' });
      }
      const ids = [...new Set(
        body.ids.filter((x): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x > 0)
      )];
      let affected = 0;
      for (const entryId of ids) {
        const entry = store.get(entryId);
        if (!entry || entry.repoId !== repoId) continue;
        if (action === 'archive') {
          store.update(entryId, { status: 'archived' }, repoId);
          affected++;
        } else if (action === 'promote') {
          store.update(
            entryId,
            { tier: 'verified', confidence: Math.max(entry.confidence, 0.65), status: 'active' },
            repoId
          );
          store.logEvolution({
            repoId,
            action: 'candidate_promoted',
            targetType: 'entry',
            targetId: entryId,
            detail: 'promoted via batch action',
          });
          affected++;
        } else {
          store.delete(entryId, repoId);
          affected++;
        }
      }
      return { action, affected };
    });

    // 预览下一次评审的分层 5 桶注入文本（按仓库默认模型窗口计算预算）。
    app.get('/api/repos/:id/memory/preview', async (req, reply) => {
      const { id } = req.params as { id: string };
      const repoId = parsePositiveId(id);
      if (repoId === null) return reply.code(400).send({ message: 'repoId 必须是正整数' });
      const provider = resolveRepositoryProvider(db, credentials, repoId) ?? resolveProvider(db, credentials);
      const assembled = assembleReviewContext(
        db,
        store,
        wikiStore,
        repoId,
        { changedFiles: [], identifiers: [] },
        { contextWindow: provider?.contextWindow ?? undefined }
      );
      return {
        text: assembled.text,
        tokens: assembled.tokens,
        budget: assembled.budget,
        count: assembled.entries.length,
        wikiCount: assembled.wikiPages.length,
      };
    });

    // --- L1 Wiki REST APIs ---
    app.get('/api/repos/:id/memory/wiki', async (req, reply) => {
      const { id } = req.params as { id: string };
      const repoId = parsePositiveId(id);
      if (repoId === null) return reply.code(400).send({ message: 'repoId 必须是正整数' });
      return { items: wikiStore.list(repoId) };
    });

    app.post('/api/repos/:id/memory/wiki', async (req, reply) => {
      const { id } = req.params as { id: string };
      const repoId = parsePositiveId(id);
      if (repoId === null) return reply.code(400).send({ message: 'repoId 必须是正整数' });
      const body = (req.body ?? {}) as Partial<WikiPageInput>;
      try {
        const res = wikiStore.upsert({
          repoId,
          slug: typeof body.slug === 'string' ? body.slug.trim() : '',
          pageKind: body.pageKind as WikiPageKind,
          scope: typeof body.scope === 'string' || body.scope === null ? body.scope : null,
          title: typeof body.title === 'string' ? body.title : '',
          body: typeof body.body === 'string' ? body.body : '',
          pinned: typeof body.pinned === 'boolean' ? body.pinned : undefined,
        });
        if (res.page.pageKind === 'module') wikiStore.rebuildIndex(repoId);
        return reply.code(res.action === 'created' ? 201 : 200).send(res);
      } catch (err) {
        return handleError(err, reply);
      }
    });

    app.put('/api/repos/:id/memory/wiki/:pageId', async (req, reply) => {
      const { id, pageId } = req.params as { id: string; pageId: string };
      const repoId = parsePositiveId(id);
      if (repoId === null) return reply.code(400).send({ message: 'repoId 必须是正整数' });
      const pageIdNum = parsePositiveId(pageId);
      if (pageIdNum === null) return reply.code(400).send({ message: 'pageId 必须是正整数' });
      const body = (req.body ?? {}) as Partial<WikiPageInput>;
      try {
        const prev = wikiStore.get(pageIdNum);
        const patch: Partial<Pick<WikiPageInput, 'pageKind' | 'scope' | 'title' | 'body' | 'pinned' | 'stale' | 'sourceCommit'>> = {};
        if (body.pageKind === 'index' || body.pageKind === 'invariants' || body.pageKind === 'module') {
          patch.pageKind = body.pageKind;
        }
        if (typeof body.scope === 'string' || body.scope === null) patch.scope = body.scope;
        if (typeof body.title === 'string') patch.title = body.title;
        if (typeof body.body === 'string') patch.body = body.body;
        if (typeof body.pinned === 'boolean') patch.pinned = body.pinned;
        if (typeof body.stale === 'boolean') patch.stale = body.stale;
        const updated = wikiStore.update(pageIdNum, patch, repoId);
        if (prev?.pageKind === 'module' || updated.pageKind === 'module') {
          wikiStore.rebuildIndex(repoId);
        }
        return updated;
      } catch (err) {
        return handleError(err, reply);
      }
    });

    app.delete('/api/repos/:id/memory/wiki/:pageId', async (req, reply) => {
      const { id, pageId } = req.params as { id: string; pageId: string };
      const repoId = parsePositiveId(id);
      if (repoId === null) return reply.code(400).send({ message: 'repoId 必须是正整数' });
      const pageIdNum = parsePositiveId(pageId);
      if (pageIdNum === null) return reply.code(400).send({ message: 'pageId 必须是正整数' });
      try {
        const prev = wikiStore.get(pageIdNum);
        wikiStore.delete(pageIdNum, repoId);
        if (prev?.pageKind === 'module') wikiStore.rebuildIndex(repoId);
        return reply.code(204).send();
      } catch (err) {
        return handleError(err, reply);
      }
    });

    // 冷启动画像：扫描工作副本 + CodeGraph（若有），生成/刷新 L1 分层 Wiki。
    app.post('/api/repos/:id/memory/profile', async (req, reply) => {
      const { id } = req.params as { id: string };
      const repoId = parsePositiveId(id);
      if (repoId === null) return reply.code(400).send({ message: 'repoId 必须是正整数' });
      try {
        return await bootstrapRepoWiki(db, credentials, store, wikiStore, dataDir, repoId);
      } catch (err) {
        if (err instanceof MemoryError) {
          return reply.code(err.statusCode).send({ message: err.message });
        }
        const msg = err instanceof Error ? err.message : String(err);
        return reply.code(502).send({ message: `画像生成失败：${msg.slice(0, 300)}` });
      }
    });

    app.post('/api/tasks/:id/feedback', async (req, reply) => {
      const { id } = req.params as { id: string };
      const body = (req.body ?? {}) as FeedbackInput;
      if (!body.issueId || !body.verdict) {
        return reply.code(400).send({ message: '缺少 issueId 或 verdict' });
      }
      if (!Number.isSafeInteger(body.issueId) || body.issueId < 1) {
        return reply.code(400).send({ message: 'issueId 必须为正整数' });
      }
      if (!['false_positive', 'fixed', 'valid', 'wont_fix'].includes(body.verdict)) {
        return reply.code(400).send({ message: 'verdict 无效' });
      }
      try {
        const user = req.authUser;
        const taskId = Number(id);
        const outcome = processFeedback(db, store, taskId, {
          ...body,
          overwrite: body.overwrite === true,
          saveAsPitfall: body.saveAsPitfall === true,
          operator: {
            userId: user && user.id > 0 ? user.id : null,
            operatorName: user ? `${user.displayName} (${user.username})` : null,
            clientIp: clientIpOf(req),
            clientInfo: null,
          },
        });
        if (body.verdict === 'false_positive' && typeof body.note === 'string' && body.note.trim().length >= 8) {
          const row = db
            .prepare(
              `SELECT t.repo_id, ri.file FROM task t JOIN report_issue ri ON ri.id = ? WHERE t.id = ?`
            )
            .get(body.issueId, taskId) as { repo_id: number; file: string | null } | undefined;
          if (row) {
            void enrichModuleWikiFromFalsePositive(db, credentials, store, wikiStore, row.repo_id, {
              file: row.file,
              note: body.note,
              taskId,
            }).catch(() => {});
          }
        }
        return outcome;
      } catch (err) {
        return handleError(err, reply);
      }
    });

    app.delete('/api/tasks/:id/feedback/:issueId', async (req, reply) => {
      const { id, issueId } = req.params as { id: string; issueId: string };
      const taskId = parsePositiveId(id);
      const issueIdNum = parsePositiveId(issueId);
      if (taskId === null || issueIdNum === null) {
        return reply.code(400).send({ message: 'taskId 和 issueId 必须是正整数' });
      }
      try {
        return revokeFeedback(db, store, taskId, issueIdNum);
      } catch (err) {
        return handleError(err, reply);
      }
    });

    app.get('/api/tasks/:id/mcp', async (req) => {
      const { id } = req.params as { id: string };
      return injectionAuditForTask(db, Number(id));
    });

    // 记忆注入审计（任务详情展示注入条数与明细）
    app.get('/api/tasks/:id/memory', async (req) => {
      const { id } = req.params as { id: string };
      const rows = db
        .prepare(
          `SELECT me.id, me.kind, me.title, me.scope, me.confidence
           FROM memory_injection mi JOIN memory_entry me ON me.id = mi.memory_id
           WHERE mi.task_id = ? ORDER BY me.id`
        )
        .all(Number(id)) as unknown as {
        id: number;
        kind: string;
        title: string;
        scope: string | null;
        confidence: number;
      }[];
      return { count: rows.length, entries: rows };
    });
  };

  return { register };
}

import type { FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import type { ReportService } from '../tasks/reportService.js';
import { MemoryStore } from '../memory/store.js';
import { WikiStore } from '../memory/wikiStore.js';
import { enrichModuleWikiFromFalsePositive } from '../memory/evolutionLearner.js';
import { FeedbackError, processFeedback, revokeFeedback, type FeedbackVerdict } from '../memory/feedback.js';
import { clientIpOf } from '../auth/authRoutes.js';
import { ShareError, ShareService } from './shareService.js';
import type { BaseUrlSource } from '../settings/settingsService.js';

/**
 * Share-link routes (access control, phase 2).
 *
 * PUBLIC (exempt from the login guard — see authRoutes):
 *   GET  /api/share/:token/report     read-only report view for a share token
 *   POST /api/share/:token/feedback   verdict on one issue of THAT report
 *
 * ADMIN (behind the login guard as usual):
 *   GET    /api/tasks/:id/share    -> { token, url } | 404
 *   POST   /api/tasks/:id/share    -> create (idempotent), 201
 *   POST   /api/tasks/:id/share/rotate   -> new token, old URLs die
 *   DELETE /api/tasks/:id/share     -> revoke, all URLs die
 *
 * The public route never exposes raw report JSON. Feedback is scoped by the
 * token: the issue must belong to the token's task, so a share link can only
 * annotate its own report.
 */
export function buildShareRoutes(
  db: Database.Database,
  reports: ReportService,
  options: { baseUrl?: BaseUrlSource; dataDir?: string } = {}
): {
  register: (app: FastifyInstance) => void;
  service: ShareService;
  /** Share URL for a task, creating the token on demand (null = no task). */
  shareUrlFor: (taskId: number) => string | null;
} {
  const service = new ShareService(db, reports);
  // Resolved per call so admin-side base-url saves take effect immediately.
  const baseUrl = (): string => {
    const raw = typeof options.baseUrl === 'function' ? options.baseUrl() : options.baseUrl;
    return (raw ?? '').replace(/\/+$/, '');
  };
  const memory = options.dataDir ? new MemoryStore(db, options.dataDir) : null;
  const wikiStore = options.dataDir ? new WikiStore(db, options.dataDir) : null;

  const shareUrlFor = (taskId: number): string | null => {
    try {
      const row = service.ensure(taskId);
      return `${baseUrl()}/share/${row.token}`;
    } catch {
      return null;
    }
  };

  const register = (app: FastifyInstance) => {
    // Public, guard-exempt: token in the path IS the authorization.
    app.get('/api/share/:token/report', async (req, reply) => {
      const { token } = req.params as { token: string };
      const view = service.sharedReport(token);
      if (!view) return reply.code(404).send({ message: '分享链接不存在或已失效' });
      return view;
    });

    // Public feedback: the token scopes which task the issue must belong to.
    app.post('/api/share/:token/feedback', async (req, reply) => {
      const { token } = req.params as { token: string };
      const taskId = service.taskIdFor(token);
      if (taskId === undefined) {
        return reply.code(404).send({ message: '分享链接不存在或已失效' });
      }
      if (!memory) return reply.code(503).send({ message: '反馈功能未启用' });
      const body = (req.body ?? {}) as {
        issueId?: number;
        verdict?: string;
        note?: string;
        overwrite?: boolean;
        saveAsPitfall?: boolean;
        operatorName?: string;
        clientInfo?: string;
      };
      if (!body.issueId || !Number.isSafeInteger(body.issueId) || body.issueId < 1) {
        return reply.code(400).send({ message: 'issueId 必须为正整数' });
      }
      if (!['false_positive', 'fixed', 'wont_fix'].includes(String(body.verdict))) {
        return reply.code(400).send({ message: 'verdict 无效' });
      }
      const ua = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : '';
      const platform =
        typeof req.headers['sec-ch-ua-platform'] === 'string'
          ? req.headers['sec-ch-ua-platform'].replace(/"/g, '')
          : '';
      const rawClientInfo = [
        typeof body.clientInfo === 'string' ? body.clientInfo.trim() : '',
        platform ? `OS:${platform}` : '',
        ua ? `UA:${ua.slice(0, 140)}` : '',
      ]
        .filter(Boolean)
        .join(' | ');
      const authUser = req.authUser;
      const operatorName =
        typeof body.operatorName === 'string' && body.operatorName.trim()
          ? body.operatorName.trim()
          : authUser
            ? `${authUser.displayName} (${authUser.username})`
            : null;
      try {
        const outcome = processFeedback(db, memory, taskId, {
          issueId: body.issueId,
          verdict: body.verdict as FeedbackVerdict,
          note: body.note,
          overwrite: body.overwrite === true,
          saveAsPitfall: body.saveAsPitfall === true,
          operator: {
            userId: authUser && authUser.id > 0 ? authUser.id : null,
            operatorName,
            clientIp: clientIpOf(req),
            clientInfo: rawClientInfo || null,
          },
        });
        if (
          wikiStore &&
          body.verdict === 'false_positive' &&
          typeof body.note === 'string' &&
          body.note.trim().length >= 8
        ) {
          const row = db
            .prepare(`SELECT t.repo_id, ri.file FROM task t JOIN report_issue ri ON ri.id = ? WHERE t.id = ?`)
            .get(body.issueId, taskId) as { repo_id: number; file: string | null } | undefined;
          if (row) {
            void enrichModuleWikiFromFalsePositive(db, undefined, memory, wikiStore, row.repo_id, {
              file: row.file,
              note: body.note,
              taskId,
            }).catch(() => {});
          }
        }
        return outcome;
      } catch (err) {
        if (err instanceof FeedbackError) {
          return reply.code(err.statusCode).send({ message: err.message });
        }
        throw err;
      }
    });

    // Public feedback revoke: token scopes which task the issue must belong to.
    app.delete('/api/share/:token/feedback/:issueId', async (req, reply) => {
      const { token, issueId } = req.params as { token: string; issueId: string };
      const taskId = service.taskIdFor(token);
      if (taskId === undefined) {
        return reply.code(404).send({ message: '分享链接不存在或已失效' });
      }
      if (!memory) return reply.code(503).send({ message: '反馈功能未启用' });
      const issueIdNum = /^\d{1,15}$/.test(issueId) ? Number(issueId) : NaN;
      if (!Number.isSafeInteger(issueIdNum) || issueIdNum < 1) {
        return reply.code(400).send({ message: 'issueId 必须为正整数' });
      }
      try {
        return revokeFeedback(db, memory, taskId, issueIdNum);
      } catch (err) {
        if (err instanceof FeedbackError) {
          return reply.code(err.statusCode).send({ message: err.message });
        }
        throw err;
      }
    });

    const handle = (err: unknown, reply: import('fastify').FastifyReply) => {
      if (err instanceof ShareError) return reply.code(err.statusCode).send({ message: err.message });
      throw err;
    };

    app.get('/api/tasks/:id/share', async (req, reply) => {
      const { id } = req.params as { id: string };
      try {
        const row = service.get(Number(id));
        if (!row) return reply.code(404).send({ message: '该任务没有分享链接' });
        return { token: row.token, url: `${baseUrl()}/share/${row.token}`, rotatedAt: row.rotated_at };
      } catch (err) {
        return handle(err, reply);
      }
    });

    app.post('/api/tasks/:id/share', async (req, reply) => {
      const { id } = req.params as { id: string };
      try {
        const row = service.ensure(Number(id));
        return reply.code(201).send({
          token: row.token,
          url: `${baseUrl()}/share/${row.token}`,
          rotatedAt: row.rotated_at,
        });
      } catch (err) {
        return handle(err, reply);
      }
    });

    app.post('/api/tasks/:id/share/rotate', async (req, reply) => {
      const { id } = req.params as { id: string };
      try {
        const row = service.rotate(Number(id));
        return {
          token: row.token,
          url: `${baseUrl()}/share/${row.token}`,
          rotatedAt: row.rotated_at,
        };
      } catch (err) {
        return handle(err, reply);
      }
    });

    app.delete('/api/tasks/:id/share', async (req, reply) => {
      const { id } = req.params as { id: string };
      try {
        service.revoke(Number(id));
        return reply.code(204).send();
      } catch (err) {
        return handle(err, reply);
      }
    });
  };

  return { register, service, shareUrlFor };
}

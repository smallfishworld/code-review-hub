import type { FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import {
  DashboardService,
  type DashboardFilter,
  type DefectVerdict,
} from './dashboardService.js';

const VALID_VERDICTS = new Set<DefectVerdict>(['pending', 'fixed', 'false_positive', 'wont_fix']);

function parseList(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  const items = Array.isArray(raw) ? raw : [raw];
  const out: string[] = [];
  for (const item of items) {
    if (typeof item !== 'string') continue;
    for (const part of item.split(',')) {
      const trimmed = part.trim();
      if (trimmed) out.push(trimmed);
    }
  }
  return out;
}

function parseRepoIds(raw: unknown): number[] {
  const out: number[] = [];
  for (const item of parseList(raw)) {
    if (!/^\d{1,15}$/.test(item)) continue;
    const n = Number(item);
    if (Number.isSafeInteger(n) && n > 0) out.push(n);
  }
  return Array.from(new Set(out));
}

function parseFilter(query: Record<string, unknown>, user: import('../auth/authenticator.js').AuthUser | null | undefined): DashboardFilter {
  const repoIds = parseRepoIds(query.repoIds ?? query.repoId);
  const authors = parseList(query.authors ?? query.author);
  const engines = parseList(query.engines ?? query.engine);
  const severities = parseList(query.severities ?? query.severity);
  const categories = parseList(query.categories ?? query.category);
  const verdicts = parseList(query.verdicts ?? query.verdict).filter((v): v is DefectVerdict =>
    VALID_VERDICTS.has(v as DefectVerdict)
  );
  const daysRaw = typeof query.days === 'string' && /^\d+$/.test(query.days) ? Number(query.days) : undefined;
  const from = typeof query.from === 'string' && query.from.trim() ? query.from.trim() : undefined;
  const to = typeof query.to === 'string' && query.to.trim() ? query.to.trim() : undefined;
  const fromNode = typeof query.fromNode === 'string' && query.fromNode.trim() ? query.fromNode.trim() : undefined;
  const toNode = typeof query.toNode === 'string' && query.toNode.trim() ? query.toNode.trim() : undefined;
  const q = typeof query.q === 'string' && query.q.trim() ? query.q.trim() : undefined;
  const mine = query.mine === '1' || query.mine === 'true';
  const includeSuppressed = query.includeSuppressed === '1' || query.includeSuppressed === 'true';

  return {
    ...(repoIds.length ? { repoIds } : {}),
    ...(authors.length ? { authors } : {}),
    ...(engines.length ? { engines } : {}),
    ...(severities.length ? { severities } : {}),
    ...(categories.length ? { categories } : {}),
    ...(verdicts.length ? { verdicts } : {}),
    ...(daysRaw && daysRaw > 0 ? { days: Math.min(daysRaw, 3650) } : {}),
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
    ...(fromNode ? { fromNode } : {}),
    ...(toNode ? { toNode } : {}),
    ...(q ? { q } : {}),
    ...(mine ? { mine: true } : {}),
    ...(includeSuppressed ? { includeSuppressed: true } : {}),
    user,
  };
}

function formatExportTimestamp(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
}

export function buildDashboardRoutes(db: Database.Database): {
  register: (app: FastifyInstance) => void;
  service: DashboardService;
} {
  const service = new DashboardService(db);

  const register = (app: FastifyInstance) => {
    app.get('/api/dashboard/live-status', async () => service.getLiveStatus());

    app.get('/api/dashboard/nodes', async (req) => {
      const query = (req.query ?? {}) as Record<string, unknown>;
      const repoIds = parseRepoIds(query.repoIds ?? query.repoId);
      const q = typeof query.q === 'string' && query.q.trim() ? query.q.trim() : undefined;
      const limit =
        typeof query.limit === 'string' && /^\d+$/.test(query.limit) ? Number(query.limit) : undefined;
      return service.listNodes({
        ...(repoIds.length ? { repoIds } : {}),
        ...(q ? { q } : {}),
        ...(limit ? { limit } : {}),
      });
    });

    app.get('/api/dashboard/overview', async (req) => {
      const filter = parseFilter((req.query ?? {}) as Record<string, unknown>, req.authUser);
      return service.getOverview(filter);
    });

    app.get('/api/dashboard/issues', async (req) => {
      const query = (req.query ?? {}) as Record<string, unknown>;
      const filter = parseFilter(query, req.authUser);
      const limit =
        typeof query.limit === 'string' && /^\d+$/.test(query.limit) ? Number(query.limit) : undefined;
      const offset =
        typeof query.offset === 'string' && /^\d+$/.test(query.offset) ? Number(query.offset) : undefined;
      const sortBy =
        query.sortBy === 'severity' || query.sortBy === 'id' || query.sortBy === 'recent'
          ? query.sortBy
          : 'recent';
      return service.listIssues({ ...filter, limit, offset, sortBy });
    });

    app.get('/api/dashboard/export.csv', async (req, reply) => {
      const filter = parseFilter((req.query ?? {}) as Record<string, unknown>, req.authUser);
      const csv = service.exportIssuesCsv(filter);
      const fileName = `crh-defects-${formatExportTimestamp()}.csv`;
      return reply
        .header('Content-Type', 'text/csv; charset=utf-8')
        .header('Content-Disposition', `attachment; filename="${fileName}"`)
        .send(csv);
    });
  };

  return { register, service };
}

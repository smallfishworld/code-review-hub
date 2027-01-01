import Fastify from 'fastify';
import { checkDependencies, formatReport } from './deps/detector.js';
import { repairDependency, RepairError } from './deps/repair.js';
import { openDatabase } from './db/database.js';
import { SecretStore } from './crypto/secrets.js';
import { CredentialService } from './crypto/credentialService.js';
import { buildRepoRoutes } from './repos/repoRoutes.js';
import { TaskQueue } from './tasks/taskQueue.js';
import { ReportService } from './tasks/reportService.js';
import { scrubCachedGitCredentials } from './vcs/git.js';
import { TaskEventHub } from './tasks/taskEvents.js';
import { buildTaskRoutes } from './tasks/taskRoutes.js';
import { WorkspaceInitService } from './tasks/workspaceInit.js';
import { EngineExecutor } from './engines/executor.js';
import { bootstrapEngines } from './engines/registry.js';
import { buildEngineRoutes } from './engines/routes.js';
import { buildMcpRoutes } from './mcp/routes.js';
import { ensureBuiltinCodeGraph, ensureBuiltinMemoryQuery } from './mcp/injector.js';
import { buildMemoryRoutes } from './memory/routes.js';
import { MonitorService } from './monitor/monitorService.js';
import { buildMonitorRoutes } from './monitor/monitorRoutes.js';
import { buildProviderRoutes } from './providers/providerRoutes.js';
import { buildNotificationRoutes } from './notifications/notificationRoutes.js';
import { buildShareRoutes } from './share/shareRoutes.js';
import { buildAuthRoutes } from './auth/authRoutes.js';
import { InitialAdminSetupError } from './auth/authenticator.js';
import { registerAuditInterceptor } from './audit/auditInterceptor.js';
import { buildAuditRoutes } from './audit/auditRoutes.js';
import { AuditAlertDispatcher } from './audit/auditAlerts.js';
import { SettingsService } from './settings/settingsService.js';
import { buildSettingsRoutes } from './settings/settingsRoutes.js';
import { LogService } from './logs/logService.js';
import { buildLogRoutes } from './logs/logRoutes.js';
import { buildDashboardRoutes } from './dashboard/dashboardRoutes.js';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import fastifyStatic from '@fastify/static';
import { readHttpsOptions } from './startup/https.js';
import { browserUrl, shouldOpenBrowser, openBrowser } from './startup/browser.js';

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '0.0.0.0';
const dataDir = process.env.DATA_DIR ?? join(process.cwd(), 'data');
const maxReviewConcurrency = Number(process.env.REVIEW_MAX_CONCURRENCY ?? 4);
/** Set AUTH_REQUIRED=false to disable the admin-password guard. */
const authRequired = process.env.AUTH_REQUIRED !== 'false';

/** Runtime log sink shared by every service and the web console. */
const logs = new LogService(5000, dataDir);

const logLevel = process.env.LOG_LEVEL ?? 'info';

const webDist = findWebDist();
const https = readHttpsOptions(process.env, webDist);
const protocol = https ? 'https' : 'http';
const app = Fastify({
  ...(https ? { https } : {}),
  trustProxy: process.env.TRUST_PROXY === 'true',
  disableRequestLogging: logLevel !== 'debug',
  logger: {
    level: logLevel,
    // Mirror pino output into the runtime log so the web console sees HTTP
    // errors too. Per-request info chatter is excluded unless LOG_LEVEL=debug.
    stream: {
      write(msg: string) {
        try {
          const row = JSON.parse(msg) as { level?: number; msg?: string; err?: { message?: string } };
          const level =
            row.level === 50 ? 'error' : row.level === 40 ? 'warn' : (row.level ?? 30) <= 20 ? 'debug' : 'info';
          if (level === 'info' && (row.msg === 'request completed' || row.msg === 'incoming request')) return;
          const text = row.err?.message ? `${row.msg}: ${row.err.message}` : (row.msg ?? msg.trim());
          logs.log(level, 'server', text);
        } catch {
          logs.info('server', msg.trim());
        }
      },
    },
  },
});

/** Locate the built SPA (web/dist) relative to the repo root. */
function findWebDist(): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, '../../web/dist'), // server/dist -> repo/web/dist
    resolve(here, '../../../web/dist'), // server/src -> repo/web/dist (tsx)
    resolve(process.cwd(), 'web/dist'),
  ];
  return candidates.find((p) => existsSync(join(p, 'index.html'))) ?? null;
}

async function main() {
  if (!Number.isSafeInteger(maxReviewConcurrency) || maxReviewConcurrency < 1) {
    throw new Error('REVIEW_MAX_CONCURRENCY 必须是正整数');
  }
  // Startup dependency check: svn/git are conditional (per repo type),
  // OCR tasks probe their own CLI, Pi runs through its bundled SDK.
  let depReport = await checkDependencies();
  app.log.info(formatReport(depReport));
  logs.info('server', `服务启动 (data: ${dataDir})`);

  // --- core services -------------------------------------------------------
  const db = openDatabase({ dataDir });
  await scrubCachedGitCredentials(dataDir, (cache) => {
    logs.warn('server', `无法清理 Git 缓存凭据: ${cache}`);
  });
  const credentials = new CredentialService(db, new SecretStore(join(dataDir, 'keys')));
  bootstrapEngines(db); // 幂等：空库插入默认 ocr 引擎并设为全局默认
  ensureBuiltinMemoryQuery(db); // 幂等：内置记忆查询 MCP 桥（system 行，管理员可停用）
  ensureBuiltinCodeGraph(db);
  const engineExecutor = new EngineExecutor(db, credentials, { dataDir, logs });
  const reports = new ReportService(db);
  reports.recoverLegacyIndexes(dataDir);
  const queue = new TaskQueue(db, engineExecutor.execute, maxReviewConcurrency, logs, reports, 3000);
  const events = new TaskEventHub(db, queue, reports, dataDir, credentials);
  events.start();

  const monitor = new MonitorService(db, credentials, queue, { dataDir, logs });
  const workspaceInit = new WorkspaceInitService(db, credentials, dataDir, logs);
  // Runtime-editable settings; the fallback matches the pre-setting behavior.
  const settings = new SettingsService(db, {
    fallbackBaseUrl: https ? browserUrl(host, port, protocol) : `http://localhost:${port}`,
  });

  // --- HTTP routes ---------------------------------------------------------
  // Auth guard first: it hooks onRequest for /api/*.
  let notifyRegistrationFn:
    | ((r: { username: string; displayName: string; email: string | null; reason: string }) => void)
    | null = null;
  const authRoutes = buildAuthRoutes(db, {
    loginRequired: authRequired,
    dataDir,
    initialAdminPassword: process.env.INIT_ADMIN_PASSWORD,
    onRegistrationSubmitted: (req) => {
      notifyRegistrationFn?.(req);
    },
  });
  authRoutes.register(app);
  registerAuditInterceptor(app, authRoutes.audit);

  if (authRequired && authRoutes.initialAdmin) {
    const { username, filePath } = authRoutes.initialAdmin;
    const loginUrl = `${(process.env.PUBLIC_BASE_URL || browserUrl(host, port, protocol)).replace(/\/+$/, '')}/login`;
    logs.info('server', `首次启动已自动创建超级管理员账号：用户名 ${username}，首次登录须修改密码。`);
    console.log('\n------------------------------------------------------------');
    console.log('  首次启动已自动创建超级管理员账号，请登录并尽快修改密码：');
    console.log(`    登录地址：${loginUrl}`);
    console.log(`    用户名：  ${username}`);
    if (filePath) {
      console.log(`    密码文件：${filePath}（修改密码后自动删除）`);
    } else {
      console.log('    请使用部署时通过 INIT_ADMIN_PASSWORD 设置的密码。');
    }
    console.log('------------------------------------------------------------\n');
  }

  app.get('/api/health', async () => ({ status: 'ok' }));
  app.get('/api/deps', async () => depReport);
  app.post('/api/deps/check', async () => {
    depReport = await checkDependencies();
    return depReport;
  });
  app.post('/api/deps/:command/repair', async (req, reply) => {
    const { command } = req.params as { command: string };
    try {
      const result = await repairDependency(command, {
        onLog: (msg) => logs.info('deps', msg),
      });
      depReport = result.report;
      return result;
    } catch (err) {
      if (err instanceof RepairError) {
        return reply.code(err.statusCode).send({ message: err.message });
      }
      throw err;
    }
  });

  buildRepoRoutes(db, credentials, {
    onRepoChange: (repoId) => {
      monitor.syncRepo(repoId);
      queue.kick();
    },
    cancelRepoTasks: (repoId) => {
      const n = queue.cancelByRepo(repoId);
      if (n > 0) logs.info('task', `仓库 #${repoId} 已删除，取消其 ${n} 个未完成任务`);
    },
    dataDir,
    workspaceInit,
  }).register(app);
  buildTaskRoutes(db, credentials, queue, dataDir).register(app);
  const share = buildShareRoutes(db, reports, {
    baseUrl: () => settings.effectiveBaseUrl(),
    dataDir,
  });
  share.register(app);
  buildMonitorRoutes(db, monitor).register(app);
  buildLogRoutes(logs).register(app);
  buildProviderRoutes(db, credentials).register(app);
  buildEngineRoutes(db, credentials, { dataDir }).register(app);
  buildMcpRoutes(db).register(app);
  buildMemoryRoutes(db, credentials, dataDir).register(app);
  buildSettingsRoutes(db, settings).register(app);
  buildDashboardRoutes(db).register(app);
  const notifications = buildNotificationRoutes(db, credentials, {
    reports,
    senderOptions: {
      baseUrl: () => settings.effectiveBaseUrl(),
      // Pushed links point at the read-only share page, not the console.
      shareUrlFor: share.shareUrlFor,
    },
  });
  notifications.register(app);
  notifications.sender?.start(events);
  notifyRegistrationFn = (req) => {
    void notifications.sender?.notifyRegistration(req);
  };
  const auditAlerts = new AuditAlertDispatcher(
    db,
    (alert) =>
      notifications.sender
        ? notifications.sender.notifyAuditAlert(alert)
        : Promise.resolve({ channelCount: 0, sent: 0, failed: 0 }),
    logs
  );
  authRoutes.audit.setEventListener((record) => auditAlerts.handleRecord(record));
  buildAuditRoutes(authRoutes.audit, { alerts: auditAlerts }).register(app);

  // --- static SPA (production build) ---------------------------------------
  if (webDist) {
    await app.register(fastifyStatic, { root: webDist, prefix: '/' });
    // SPA fallback: any non-API GET returns index.html so client routes work
    app.setNotFoundHandler((req, reply) => {
      if (req.method === 'GET' && !req.url.startsWith('/api/')) {
        return reply.sendFile('index.html');
      }
      return reply.code(404).send({ message: 'Not Found' });
    });
    app.log.info(`serving web console from ${webDist}`);
  } else {
    app.log.warn('web/dist not found — run `npm run build:web` to serve the console');
  }

  // --- startup recovery ----------------------------------------------------
  queue.recoverFromRestart();
  monitor.start();
  authRoutes.audit.startRetentionTimer(logs);

  app.addHook('onClose', async () => {
    authRoutes.audit.stopRetentionTimer();
    monitor.stop();
    await queue.drainForShutdown();
    db.close();
  });

  await app.listen({ port, host });
  if (process.argv.includes('--service')) {
    // systemd sends SIGTERM to the main process first (KillMode=mixed).
    // Leave time for the manager to reap children after our bounded drain.
    process.once('SIGTERM', () => {
      monitor.stop();
      queue.stop();
      setTimeout(() => {
        console.warn('Service shutdown timed out; unfinished reviews will use startup recovery.');
        process.exit(1);
      }, 30_000);
      void app.close().then(() => process.exit(0), (error) => {
        console.error('Service shutdown failed:', error);
        process.exit(1);
      });
    });
  }
  app.log.info(`code review platform listening on ${protocol}://${host}:${port} (data: ${dataDir})`);
  if (webDist && shouldOpenBrowser(process.env, process.platform, Boolean(process.stdout.isTTY), process.argv.includes('--open-browser'))) {
    const address = app.server.address();
    const actualPort = typeof address === 'object' && address ? address.port : port;
    openBrowser(browserUrl(host, actualPort, protocol), (message) => logs.warn('server', `Browser launch failed: ${message}`));
  }
}

main().catch((err) => {
  if (err instanceof InitialAdminSetupError) console.error(err.message);
  app.log.error(err);
  process.exit(1);
});

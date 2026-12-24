import { startPiTimer } from './piTimer.js';
import { execFileSync, fork } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { TaskSpawnHandler } from '../../tasks/taskQueue.js';
import type { EngineProbe } from '../types.js';
import type { PiJob, PiReply, PiStats } from './contracts.js';
import { scrubPiError } from './piRuntime.js';

const fromSource = import.meta.url.endsWith('.ts');
const workerPath = fileURLToPath(new URL(fromSource ? './piWorker.ts' : './piWorker.js', import.meta.url));
const localRequire = createRequire(import.meta.url);
const WINDOWS = process.platform === 'win32';
const MAX_STDERR_CHARS = 4_096;
const KILL_GRACE_MS = WINDOWS ? 3_000 : 1_500;

export function probePi(): EngineProbe {
  try {
    const [major, minor] = process.versions.node.split('.').map(Number);
    if (major < 22 || (major === 22 && minor < 19)) throw new Error('Pi 需要 Node.js >= 22.19.0');
    if (!existsSync(workerPath)) throw new Error('缺少 Pi 评审进程，请重新构建服务');
    const { version } = localRequire('@earendil-works/pi-agent-core/package.json') as { version: string };
    return { ok: true, version, degraded: [] };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message.split('\n')[0] : String(err), degraded: [] };
  }
}

function workerEnv(home: string): NodeJS.ProcessEnv {
  // Never inherit the server's secrets, model keys, git helpers or NODE_OPTIONS.
  // PATH and PATHEXT are preserved so user-configured stdio MCP commands (npx, uvx, python3) resolve.
  const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home };
  for (const key of ['PATH', 'PATHEXT', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'NODE_EXTRA_CA_CERTS', 'VITEST']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

/** Isolate the agent from the service and await process exit before releasing the slot. */
export async function runPiJob(
  job: PiJob,
  signal: AbortSignal | undefined,
  onSpawn: TaskSpawnHandler,
  onProgress?: (stats: PiStats) => void
): Promise<PiReply> {
  signal?.throwIfAborted();
  const home = mkdtempSync(join(tmpdir(), 'crh-pi-'));
  try {
    return await new Promise<PiReply>((resolve, reject) => {
      const child = fork(workerPath, [], {
        cwd: home,
        env: workerEnv(home),
        execArgv: fromSource ? ['--import', pathToFileURL(localRequire.resolve('tsx')).href] : [],
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      });
      let stderrTail = '';
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        stderrTail = (stderrTail + chunk).slice(-MAX_STDERR_CHARS);
      });

      let response: PiReply | undefined;
      let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
      const stop = (error: string) => {
        if (!response) response = { ok: false, error, retryable: false };
        // Give the worker a brief window to run `finally { mcpSession.dispose() }`
        // and reap its stdio MCP child processes before force-killing.
        // On Windows, `child.kill('SIGTERM')` immediately terminates the process
        // (preventing IPC handling), so rely on `{ type: 'abort' }` IPC first when connected.
        try {
          if (child.connected) {
            child.send({ type: 'abort' });
            if (!WINDOWS) child.kill('SIGTERM');
          } else if (!WINDOWS) {
            child.kill('SIGTERM');
          }
        } catch {
          /* ignore */
        }
        if (!forceKillTimer) {
          forceKillTimer = setTimeout(() => {
            if (WINDOWS && child.pid) {
              try {
                execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
                  windowsHide: true,
                  stdio: 'ignore',
                  timeout: 3_000,
                });
                return;
              } catch {
                /* fall through to child.kill */
              }
            }
            try { child.kill('SIGKILL'); } catch { /* ignore */ }
          }, KILL_GRACE_MS);
        }
      };
      const cancel = () => stop('Pi 评审已取消');
      const clearDeadline = startPiTimer(job.config.timeoutSec, () => stop('Pi 评审超时'));
      const cleanup = () => {
        clearDeadline();
        if (forceKillTimer) clearTimeout(forceKillTimer);
        signal?.removeEventListener('abort', cancel);
      };
      child.once('error', (err) => {
        cleanup();
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        reject(new Error('无法启动 Pi 评审进程', { cause: err }));
      });
      child.on('message', (message: PiReply | { progress: PiStats }) => {
        if (response) return;
        if ('progress' in message) onProgress?.(message.progress);
        else response = message;
      });
      child.once('exit', (code, cause) => {
        cleanup();
        if (response && (!response.ok || code === 0)) {
          resolve(response);
          return;
        }
        const cleanedStderr = scrubPiError(stderrTail.trim(), job.provider.apiKey);
        const detail = cleanedStderr ? ` — ${cleanedStderr.split('\n').slice(-4).join(' | ').slice(0, 400)}` : '';
        resolve({
          ok: false,
          retryable: false,
          error: `Pi 评审进程异常退出 (${cause ?? code})${detail}`,
        });
      });
      signal?.addEventListener('abort', cancel, { once: true });
      onSpawn({ kill: cancel });
      if (signal?.aborted) cancel();
      else child.send(job, (err) => { if (err && !response) stop('Pi 评审进程通信失败'); });
    });
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  }
}

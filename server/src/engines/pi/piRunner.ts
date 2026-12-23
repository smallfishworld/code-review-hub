import { startPiTimer } from './piTimer.js';
import { fork } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { TaskSpawnHandler } from '../../tasks/taskQueue.js';
import type { EngineProbe } from '../types.js';
import type { PiJob, PiReply, PiStats } from './contracts.js';

const fromSource = import.meta.url.endsWith('.ts');
const workerPath = fileURLToPath(new URL(fromSource ? './piWorker.ts' : './piWorker.js', import.meta.url));
const localRequire = createRequire(import.meta.url);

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
  const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home };
  for (const key of ['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'NODE_EXTRA_CA_CERTS']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

/** Isolate the agent from the service and await process exit before releasing the slot. */
export async function runPiJob(job: PiJob, signal: AbortSignal | undefined, onSpawn: TaskSpawnHandler, onProgress?: (stats: PiStats) => void): Promise<PiReply> {
  signal?.throwIfAborted();
  const home = mkdtempSync(join(tmpdir(), 'crh-pi-'));
  try {
    return await new Promise<PiReply>((resolve, reject) => {
      const child = fork(workerPath, [], {
        cwd: home,
        env: workerEnv(home),
        execArgv: fromSource ? ['--import', pathToFileURL(localRequire.resolve('tsx')).href] : [],
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      });
      let response: PiReply | undefined;
      const stop = (error: string) => {
        response = { ok: false, error, retryable: false };
        child.kill('SIGKILL');
      };
      const cancel = () => stop('Pi 评审已取消');
      const clearDeadline = startPiTimer(job.config.timeoutSec, () => stop('Pi 评审超时'));
      const cleanup = () => {
        clearDeadline();
        signal?.removeEventListener('abort', cancel);
      };
      child.once('error', (err) => {
        cleanup();
        child.kill('SIGKILL');
        reject(new Error('无法启动 Pi 评审进程', { cause: err }));
      });
      child.on('message', (message: PiReply | { progress: PiStats }) => {
        if (response) return;
        if ('progress' in message) onProgress?.(message.progress);
        else response = message;
      });
      child.once('exit', (code, cause) => {
        cleanup();
        if (response && (!response.ok || code === 0)) resolve(response);
        else resolve({ ok: false, retryable: false, error: `Pi 评审进程异常退出 (${cause ?? code})` });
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

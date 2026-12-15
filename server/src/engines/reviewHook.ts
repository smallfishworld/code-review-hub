import { spawn } from 'node:child_process';
import type { TaskSpawnHandler } from '../tasks/taskQueue.js';

export type ReviewHookPhase = 'pre' | 'post';

export interface ReviewHookOptions {
  phase: ReviewHookPhase;
  command: string;
  cwd: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
  onSpawn?: TaskSpawnHandler;
}

export interface ReviewHookResult {
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  error?: string;
}

const DEFAULT_TIMEOUT_MS = 5 * 60_000;
const MAX_OUTPUT_BYTES = 8 * 1024;

function appendTail(current: string, chunk: Buffer): string {
  const combined = current + chunk.toString('utf8');
  if (combined.length <= MAX_OUTPUT_BYTES) return combined;
  return combined.slice(-MAX_OUTPUT_BYTES);
}

/**
 * Execute a repository pre-review or post-review shell command inside the
 * prepared workspace directory with bounded output capture, timeout, and
 * task-cancellation support.
 */
export function runReviewHookCommand(opts: ReviewHookOptions): Promise<ReviewHookResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return new Promise<ReviewHookResult>((resolve) => {
    if (opts.signal?.aborted) {
      resolve({
        ok: false,
        exitCode: null,
        timedOut: false,
        stdout: '',
        stderr: '',
        error: '任务已取消',
      });
      return;
    }

    const child = spawn(opts.command, {
      cwd: opts.cwd,
      shell: true,
      env: { ...process.env, ...(opts.env ?? {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const killChild = () => {
      try {
        if (!child.killed) child.kill();
      } catch {
        // ignore kill errors on already-exited process
      }
    };

    opts.onSpawn?.({ kill: killChild });

    const onAbort = () => killChild();
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            killChild();
          }, timeoutMs)
        : undefined;

    const finish = (result: ReviewHookResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout = appendTail(stdout, chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = appendTail(stderr, chunk);
    });

    child.on('error', (err) => {
      finish({
        ok: false,
        exitCode: null,
        timedOut,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
        error: err.message,
      });
    });

    child.on('close', (code) => {
      const out = stdout.trim();
      const errOut = stderr.trim();
      if (timedOut) {
        finish({
          ok: false,
          exitCode: code,
          timedOut: true,
          stdout: out,
          stderr: errOut,
          error: `命令执行超时（>${Math.round(timeoutMs / 1000)}s）`,
        });
        return;
      }
      if (code === 0) {
        finish({ ok: true, exitCode: 0, timedOut: false, stdout: out, stderr: errOut });
        return;
      }
      const detail = errOut || out;
      const tail = detail ? `：${detail.split('\n').slice(-3).join(' | ')}` : '';
      finish({
        ok: false,
        exitCode: code,
        timedOut: false,
        stdout: out,
        stderr: errOut,
        error: `退出码 ${code ?? 'unknown'}${tail}`,
      });
    });
  });
}

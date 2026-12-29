import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import type Database from 'better-sqlite3';
import { openDatabase } from '../db/database.js';
import { SecretStore } from '../crypto/secrets.js';
import { CredentialService } from '../crypto/credentialService.js';
import { processFeedback } from '../memory/feedback.js';
import { MemoryStore } from '../memory/store.js';
import { RepoService } from '../repos/repoService.js';
import { ReportService } from '../tasks/reportService.js';
import { TaskQueue, type TaskRecord } from '../tasks/taskQueue.js';
import { TriggerService } from '../tasks/triggerService.js';
import { OcrRunner, workCopyDir } from '../tasks/ocrRunner.js';
import { bootstrapEngines } from './registry.js';
import { EngineExecutor } from './executor.js';
import { OcrEngine, ocrHomeDir } from './ocrEngine.js';
import { setRepoProviderPool } from '../providers/pool.js';
import { LogService } from '../logs/logService.js';
import type { ReviewRequest } from './types.js';

let dir: string;
let db: Database.Database;
let credentials: CredentialService;
let executor: EngineExecutor;
let reports: ReportService;
let queue: TaskQueue;
let repos: RepoService;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'crp-execution-'));
  db = openDatabase({ dataDir: dir });
  credentials = new CredentialService(db, new SecretStore(join(dir, 'keys')));
  bootstrapEngines(db);
  executor = new EngineExecutor(db, credentials, { dataDir: dir });
  reports = new ReportService(db);
  queue = new TaskQueue(db, executor.execute, 2, undefined, reports);
  repos = new RepoService(db, credentials, dir);
  vi.spyOn(OcrEngine.prototype, 'probe').mockResolvedValue({ ok: true, degraded: ['memory', 'mcp'] });
});

afterEach(async () => {
  await queue.idle();
  queue.stop();
  vi.restoreAllMocks();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function addRepo(): number {
  return Number(db.prepare(
    "INSERT INTO repo (type, name, url, branch) VALUES ('git', 'fixture', 'file:///unused.git', 'main')"
  ).run().lastInsertRowid);
}

function writeReport(req: ReviewRequest, description = 'reviewed'): { exitCode: number } {
  writeFileSync(req.reportPath, JSON.stringify({ status: 'success', comments: [{ content: description }] }));
  return { exitCode: 0 };
}

function createSvnRepo(name: string): string {
  const repo = join(dir, name);
  const files = join(dir, `${name}-files`);
  mkdirSync(files);
  writeFileSync(join(files, 'sample.txt'), name);
  execFileSync('svnadmin', ['create', repo]);
  const url = pathToFileURL(repo).href;
  execFileSync('svn', ['import', files, url, '-m', 'fixture', '--non-interactive']);
  return url;
}

describe('engine execution and report publication', () => {
  it('gives the next review the accepted risk and asks for evidence before reporting it again', async () => {
    const repoId = addRepo();
    vi.mocked(OcrEngine.prototype.probe).mockResolvedValue({ ok: true, degraded: ['mcp'] });
    vi.spyOn(OcrEngine.prototype, 'prepare').mockResolvedValue({
      changedFiles: ['src/compat.ts'], identifiers: [],
    });
    const review = vi.spyOn(OcrEngine.prototype, 'review').mockImplementation(async (req) => {
      writeFileSync(req.reportPath, JSON.stringify({ status: 'success', comments: [
        { path: 'src/compat.ts', start_line: 10, content: '保留了旧客户端使用的行为' },
      ] }));
      return { exitCode: 0 };
    });
    const first = queue.enqueue(repoId, 'abcd', 'manual');
    await queue.idle();
    const [issue] = reports.issues(first.id);
    const store = new MemoryStore(db, dir);
    const { memoryId } = processFeedback(db, store, first.id, {
      issueId: issue.id, verdict: 'wont_fix', note: '旧客户端尚未迁移。',
    });
    const currentReason = '不修复原因：在兼容旧客户端期间保留该行为。';
    store.update(memoryId!, { body: currentReason });

    const next = queue.enqueue(repoId, 'dcba', 'manual');
    await queue.idle();
    expect(queue.get(next.id).status).toBe('succeeded');
    const context = review.mock.calls[1][0].requirementText;
    expect(context).toContain('已接受的风险');
    expect(context).toContain('原评审节点 abcd · src/compat.ts:10');
    expect(context).toContain(currentReason);
    expect(context).toContain('仅在有证据表明原理由已失效');
    expect(context).toContain('说明变化及证据');
    expect(reports.issues(next.id)).toHaveLength(1); // Findings emitted by the engine are still preserved.
  });

  it.each([undefined, 'not JSON', '{}', '{"status":"error","comments":[]}'])(
    'fails when an exit-zero engine publishes an unusable report (%s)',
    async (raw) => {
      vi.spyOn(OcrEngine.prototype, 'prepare').mockResolvedValue({ changedFiles: [], identifiers: [] });
      vi.spyOn(OcrEngine.prototype, 'review').mockImplementation(async (req) => {
        if (raw !== undefined) writeFileSync(req.reportPath, raw);
        return { exitCode: 0 };
      });
      const task = queue.enqueue(addRepo(), 'abcd', 'manual');
      await queue.idle();
      expect(queue.get(task.id)).toMatchObject({
        status: 'failed', error: expect.stringContaining('评审报告无效'),
      });
      expect(reports.get(task.id)).toBeNull();
    }
  );

  it('uses the triggering rule only for automatic tasks and keeps its queued engine after a rule edit', async () => {
    const repoId = addRepo();
    const addEngine = (name: string) => Number(db.prepare(
      "INSERT INTO engine (name, kind) VALUES (?, 'ocr')"
    ).run(name).lastInsertRowid);
    const repoEngine = addEngine('repo-engine');
    const ruleEngine = addEngine('rule-engine');
    db.prepare('UPDATE repo SET engine_id = ? WHERE id = ?').run(repoEngine, repoId);
    const ruleId = Number(db.prepare(
      'INSERT INTO monitor_rule (repo_id, interval_seconds, enabled, engine_id) VALUES (?, 60, 1, ?)'
    ).run(repoId, ruleEngine).lastInsertRowid);
    vi.spyOn(OcrEngine.prototype, 'prepare').mockResolvedValue({ changedFiles: [], identifiers: [] });
    vi.spyOn(OcrEngine.prototype, 'review').mockImplementation(async (req) => {
      writeFileSync(req.reportPath, '{"adapter_result":["raw payload"]}');
      return { exitCode: 0 };
    });
    const normalize = vi.spyOn(OcrEngine.prototype, 'normalize').mockReturnValue({
      summary: 'adapter summary',
      issues: [{ file: 'src/app.ts', startLine: 7, description: 'adapter issue' }],
    });
    const manual = queue.enqueue(repoId, 'abcd', 'manual');
    const auto = queue.enqueue(repoId, 'abcd', 'auto', 'author', { monitorRuleId: ruleId });
    db.prepare('UPDATE monitor_rule SET enabled = 0, engine_id = ? WHERE id = ?').run(repoEngine, ruleId);
    await queue.idle();
    expect(queue.get(manual.id)).toMatchObject({ engineId: repoEngine, status: 'succeeded' });
    expect(queue.get(manual.id).monitorRuleId).toBeUndefined();
    expect(queue.get(auto.id)).toMatchObject({ monitorRuleId: ruleId, engineId: ruleEngine, status: 'succeeded' });
    expect(normalize).toHaveBeenCalledTimes(2);
    expect(reports.detail(manual.id)).toMatchObject({ report: { engine: 'repo-engine' } });
    expect(reports.detail(auto.id)).toMatchObject({
      report: { engine: 'rule-engine', summary: 'adapter summary' },
      issues: [{ file: 'src/app.ts', line: 7, description: 'adapter issue' }],
    });
  });

  it('isolates SVN sources after a URL edit, clears the cursor and rejects previously queued revisions', async () => {
    const original = createSvnRepo('original');
    const replacement = createSvnRepo('replacement');
    const repo = await repos.create({ type: 'svn', name: 'fixture', url: original });
    const trigger = new TriggerService(db, credentials, queue, dir);
    const ruleId = Number(db.prepare(
      'INSERT INTO monitor_rule (repo_id, interval_seconds, enabled) VALUES (?, 60, 1)'
    ).run(repo.id).lastInsertRowid);
    db.prepare("INSERT INTO monitor_state (rule_id, last_node, head_node) VALUES (?, '99', '99')").run(ruleId);
    vi.spyOn(OcrEngine.prototype, 'review').mockImplementation(async (req, ctx) => {
      const workspace = workCopyDir(dir, ctx.task.repoId, ctx.task.sourceVersion, ctx.task.workspaceSlot);
      return writeReport(req, readFileSync(join(workspace, 'sample.txt'), 'utf8'));
    });
    const before = (await trigger.triggerSingle(repo.id, '1')).task!;
    await queue.idle();
    expect(reports.issues(before.id)[0].description).toBe('original');
    const queued = Number(db.prepare(
      "INSERT INTO task (repo_id, node, trigger, status) VALUES (?, '1', 'manual', 'queued')"
    ).run(repo.id).lastInsertRowid);

    await repos.update(repo.id, { type: 'svn', name: 'fixture', url: replacement });
    expect(db.prepare('SELECT last_node FROM monitor_state WHERE rule_id = ?').get(ruleId)).toBeUndefined();
    const after = (await trigger.triggerSingle(repo.id, '1')).task!;
    await queue.idle();
    expect(queue.get(queued)).toMatchObject({ status: 'failed', error: expect.stringContaining('仓库来源已变更') });
    expect(queue.get(after.id)).toMatchObject({ sourceVersion: 1, status: 'succeeded' });
    expect(reports.issues(after.id)[0].description).toBe('replacement');
    expect(readFileSync(join(workCopyDir(dir, repo.id), 'sample.txt'), 'utf8')).toBe('original');
  });

  it('repairs a legacy SVN work copy that already points at the wrong URL', async () => {
    const original = createSvnRepo('old');
    const replacement = createSvnRepo('current');
    const repo = await repos.create({ type: 'svn', name: 'fixture', url: replacement });
    const workspace = workCopyDir(dir, repo.id);
    mkdirSync(join(dir, 'workcopies'), { recursive: true });
    execFileSync('svn', ['checkout', original, workspace]);
    vi.spyOn(OcrEngine.prototype, 'review').mockImplementation(async (req) =>
      writeReport(req, readFileSync(join(workspace, 'sample.txt'), 'utf8'))
    );
    const task = queue.enqueue(repo.id, '1', 'manual');
    await queue.idle();
    expect(queue.get(task.id).status).toBe('succeeded');
    expect(reports.issues(task.id)[0].description).toBe('current');
  });
});

describe('parallel review workspaces', () => {
  it.each(['git', 'svn'] as const)('keeps two %s snapshots and ocr configs isolated', async (type) => {
    const origin = join(dir, 'origin');
    let url: string;
    let first: string;
    let second: string;
    if (type === 'git') {
      const git = (args: string[]) => execFileSync('git', args, { cwd: origin, encoding: 'utf8' });
      execFileSync('git', ['init', '-b', 'main', origin], { stdio: 'ignore' });
      const commit = (content: string) => {
        writeFileSync(join(origin, 'sample.txt'), content);
        git(['add', 'sample.txt']);
        git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', content]);
        return git(['rev-parse', 'HEAD']).trim();
      };
      url = origin;
      first = commit('first');
      second = commit('second');
    } else {
      url = createSvnRepo('first');
      execFileSync('svn', ['checkout', url, origin]);
      writeFileSync(join(origin, 'sample.txt'), 'second');
      execFileSync('svn', ['commit', '-m', 'second', origin]);
      first = '1';
      second = '2';
    }

    const sourceVersion = 3;
    const addProvider = (name: string, model: string) => db.prepare(
      "INSERT INTO provider (name, api_base, model, protocol) VALUES (?, 'http://127.0.0.1:11434/v1', ?, 'openai')"
    ).run(name, model).lastInsertRowid;
    addProvider('global', 'global-model');
    const providerId = addProvider('repository', 'repository-model');
    const repoId = Number(db.prepare(
      `INSERT INTO repo (type, name, url, branch, source_version)
       VALUES (?, 'parallel-fixture', ?, 'main', ?)`
    ).run(type, url, sourceVersion).lastInsertRowid);
    setRepoProviderPool(db, repoId, [Number(providerId)]);
    const auth = { type, url, branch: 'main' };
    const tasks: TaskRecord[] = [first, second].map((node, workspaceSlot) => ({
      id: workspaceSlot + 1, repoId, sourceVersion, workspaceSlot, node,
      trigger: 'manual', status: 'running', createdAt: '',
    }));
    const contexts = tasks.map((task) => ({ task, auth, onSpawn() {} }));
    const engines = tasks.map(() => new OcrEngine(1, 'ocr', '{}', db, credentials, { dataDir: dir }));
    const results = await Promise.all(engines.map((engine, i) => engine.prepare(contexts[i])));
    const expected = (slot: number) => workCopyDir(dir, repoId, sourceVersion, slot);
    expect(results.map((result) => result.workspacePath)).toEqual([expected(0), expected(1)]);
    expect(results.map((result) => result.changedFiles)).toEqual([['sample.txt'], ['sample.txt']]);
    expect(expected(0)).toBe(workCopyDir(dir, repoId, sourceVersion));
    expect(expected(1)).not.toBe(expected(0));

    const run = vi.spyOn(OcrRunner.prototype, 'runOcr').mockResolvedValue({ exitCode: 0 });
    await Promise.all(engines.map((engine, i) => engine.review({
      task: tasks[i],
      reportPath: join(dir, `report-${i}.json`),
      mcpServers: { codegraph: { workspace: expected(i) } },
    }, contexts[i])));
    for (const [i, content] of ['first', 'second'].entries()) {
      const [args, , , env] = run.mock.calls[i];
      const home = ocrHomeDir(dir, repoId, sourceVersion, i);
      expect(args[args.indexOf('--repo') + 1]).toBe(expected(i));
      expect(args[args.indexOf('--commit') + 1]).toBe(tasks[i].node);
      expect(readFileSync(join(expected(i), 'sample.txt'), 'utf8')).toBe(content);
      expect(env).toMatchObject({ HOME: home, USERPROFILE: home });
      const config = JSON.parse(readFileSync(join(home, '.opencodereview', 'config.json'), 'utf8'));
      expect(config).toMatchObject({
        provider: 'repository',
        custom_providers: { repository: { model: 'repository-model' } },
        mcp_servers: { codegraph: { workspace: expected(i) } },
      });
    }
  });
});

describe('review cancellation', () => {
  it('cancels a running Git preparation before it can start the review', async () => {
    const remote = join(dir, 'origin');
    execFileSync('git', ['init', '-b', 'main', remote], { stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid',
      'commit', '--allow-empty', '-m', 'fixture'], { cwd: remote, stdio: 'ignore' });
    const repo = await repos.create({ type: 'git', name: 'fixture', url: remote });
    const review = vi.spyOn(OcrEngine.prototype, 'review');
    let children = 0;
    queue.stop();
    queue = new TaskQueue(db, (task, onSpawn, signal) => executor.execute(task, (child) => {
      onSpawn(child);
      if (++children === 1) queue.cancel(task.id);
    }, signal), 2, undefined, reports);
    const id = queue.enqueue(repo.id, 'abcd', 'manual').id;
    await queue.idle();
    expect(children).toBe(1);
    expect(queue.get(id).status).toBe('cancelled');
    expect(review).not.toHaveBeenCalled();
    expect(reports.get(id)).toBeNull();
  });

  it.each([true, false])('does not retry generic OCR failures with project memory (cancelled=%s)', async (cancelled) => {
    const controller = new AbortController();
    const run = vi.spyOn(OcrRunner.prototype, 'runOcr').mockImplementation(async () => {
      if (cancelled) controller.abort(new Error('cancelled by user'));
      return { exitCode: 1, error: 'provider timed out' };
    });
    const engine = new OcrEngine(1, 'ocr', '{}', db, credentials, { dataDir: dir });
    const task = { id: 91, repoId: 1, node: '1', trigger: 'manual', status: 'running', createdAt: '' } as const;
    const result = engine.review(
      { task, reportPath: join(dir, 'report.json'), requirementText: 'project memory' },
      { task, auth: { type: 'svn', url: 'file:///unused' }, signal: controller.signal, onSpawn() {} }
    );
    if (cancelled) await expect(result).rejects.toThrow('cancelled by user');
    else await expect(result).resolves.toMatchObject({ exitCode: 1, error: 'provider timed out' });
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe('ocr concurrency flags', () => {
  /** Args of the single ocr invocation a review with these settings performs. */
  const reviewArgs = async (config: string, req: Partial<ReviewRequest> = {}, logs?: LogService) => {
    const run = vi.spyOn(OcrRunner.prototype, 'runOcr').mockResolvedValue({ exitCode: 0 });
    run.mockClear();
    const engine = new OcrEngine(1, 'ocr', config, db, credentials, { dataDir: dir, logs });
    const task = { id: 92, repoId: 1, node: '1', trigger: 'manual', status: 'running', createdAt: '' } as const;
    await engine.review(
      { task, reportPath: join(dir, 'report.json'), ...req },
      { task, auth: { type: 'svn', url: 'file:///unused' }, onSpawn() {} }
    );
    return run.mock.calls.at(-1)![0];
  };
  const flagValue = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

  it('passes the configured group and request caps to ocr', async () => {
    const args = await reviewArgs('{"concurrency":3,"llmMaxConcurrency":2}');
    expect(flagValue(args, '--concurrency')).toBe('3');
    expect(flagValue(args, '--llm-max-concurrency')).toBe('2');
  });

  it('caps requests with the default for an engine row that has no settings yet', async () => {
    const args = await reviewArgs('{}');
    expect(flagValue(args, '--concurrency')).toBe('8');
    expect(flagValue(args, '--llm-max-concurrency')).toBe('4');
  });

  it('omits the request cap when it is unlimited or the installed ocr lacks the flag', async () => {
    expect((await reviewArgs('{"llmMaxConcurrency":0}')).includes('--llm-max-concurrency')).toBe(false);
    const args = await reviewArgs('{}', { degraded: ['llm-concurrency'] });
    expect(args.includes('--llm-max-concurrency')).toBe(false);
    expect(flagValue(args, '--concurrency')).toBe('8');
  });

  it('keeps the memory option last, where the inline fallback strips only that one', async () => {
    const args = await reviewArgs('{}', { requirementText: 'project memory' });
    expect(args.at(-2)).toBe('--background-file');
    expect(args.indexOf('--llm-max-concurrency')).toBeLessThan(args.indexOf('--background-file'));
    expect(args.indexOf('--concurrency')).toBeLessThan(args.indexOf('--background-file'));
  });

  it('runs with the defaults and says so when the stored settings are damaged', async () => {
    const logs = new LogService(100, join(dir, 'runtime-logs'));
    const args = await reviewArgs('{"concurrency":"many"}', {}, logs);
    expect(flagValue(args, '--llm-max-concurrency')).toBe('4');
    expect(logs.recent({ level: 'warn' }).items.some((line) => line.msg.includes('配置无法解析'))).toBe(true);
  });

  it('passes --effort before --background-file and skips it when degraded or empty', async () => {
    const withEffort = await reviewArgs('{"effort":"low"}', { requirementText: 'memory' });
    expect(flagValue(withEffort, '--effort')).toBe('low');
    expect(withEffort.at(-2)).toBe('--background-file');
    expect(withEffort.indexOf('--effort')).toBeLessThan(withEffort.indexOf('--background-file'));

    const degradedEffort = await reviewArgs('{"effort":"low"}', { degraded: ['effort'] });
    expect(degradedEffort.includes('--effort')).toBe(false);

    const defaultEffort = await reviewArgs('{}');
    expect(defaultEffort.includes('--effort')).toBe(false);
  });

  it('writes focused rule.json by default and cleans it up in builtin mode without instructions', async () => {
    const home = ocrHomeDir(dir, 1, 0, 0);
    const rulePath = join(home, '.opencodereview', 'rule.json');

    await reviewArgs('{"ruleMode":"focused","instructions":"核对错误码表"}');
    expect(existsSync(rulePath)).toBe(true);
    const focused = JSON.parse(readFileSync(rulePath, 'utf8')) as {
      rules: { path: string; rule: string; merge_system_rule: boolean }[];
    };
    expect(focused.rules).toHaveLength(1);
    expect(focused.rules[0].path).toBe('**/*');
    expect(focused.rules[0].merge_system_rule).toBe(false);
    expect(focused.rules[0].rule).toContain('文档与注释缺陷边界');
    expect(focused.rules[0].rule).toContain('【问题】');
    expect(focused.rules[0].rule).toContain('核对错误码表');

    // Switching back to builtin with custom instructions merges with system rules.
    await reviewArgs('{"ruleMode":"builtin","instructions":"额外规则"}');
    const merged = JSON.parse(readFileSync(rulePath, 'utf8')) as {
      rules: { rule: string; merge_system_rule: boolean }[];
    };
    expect(merged.rules[0].merge_system_rule).toBe(true);
    expect(merged.rules[0].rule).toBe('额外规则');

    // Switching back to builtin with empty instructions deletes stale rule.json.
    await reviewArgs('{"ruleMode":"builtin","instructions":""}');
    expect(existsSync(rulePath)).toBe(false);
  });
});

describe('review hook commands', () => {
  it('logs pre-review and post-review command failures without failing the review task', async () => {
    const repoId = addRepo();
    db.prepare(
      'UPDATE repo SET pre_review_command = ?, post_review_command = ? WHERE id = ?'
    ).run(
      'node -e "console.error(\'pre boom\'); process.exit(7)"',
      'node -e "console.error(\'post boom\'); process.exit(9)"',
      repoId
    );

    const logs = new LogService(200, dir);
    const loggedExecutor = new EngineExecutor(db, credentials, { dataDir: dir, logs });
    queue.stop();
    queue = new TaskQueue(db, loggedExecutor.execute, 2, logs, reports);

    vi.spyOn(OcrEngine.prototype, 'prepare').mockResolvedValue({
      changedFiles: ['src/app.ts'],
      identifiers: [],
      workspacePath: dir,
    });
    const review = vi.spyOn(OcrEngine.prototype, 'review').mockImplementation(async (req) => writeReport(req, 'ok'));

    const task = queue.enqueue(repoId, 'abcd', 'manual');
    await queue.idle();

    expect(review).toHaveBeenCalledTimes(1);
    expect(queue.get(task.id)).toMatchObject({ status: 'succeeded' });
    expect(reports.issues(task.id)).toHaveLength(1);

    const errorMsgs = logs.recent({ level: 'error', limit: 50 }).items.map((item) => item.msg);
    expect(errorMsgs.some((m) => m.includes('评审前命令执行失败') && m.includes('pre boom'))).toBe(true);
    expect(errorMsgs.some((m) => m.includes('评审后命令执行失败') && m.includes('post boom'))).toBe(true);
  });
});

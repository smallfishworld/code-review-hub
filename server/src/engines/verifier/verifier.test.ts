import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { openDatabase } from '../../db/database.js';
import { SecretStore } from '../../crypto/secrets.js';
import { CredentialService } from '../../crypto/credentialService.js';
import { requiredAccessFor } from '../../auth/permissions.js';
import { ReportService } from '../../tasks/reportService.js';
import { DashboardService } from '../../dashboard/dashboardService.js';
import {
  DEFAULT_VERIFIER_CONFIG,
  getVerifierConfig,
  resolveEffectiveVerifierConfig,
  resolveVerifierProvider,
  saveVerifierConfig,
} from './verifierConfig.js';
import { readFileWindow, resolveSafeWorkspacePath } from './contextExtractor.js';
import { callVerifierLlm, parseVerifierVerdicts } from './contextVerifier.js';
import * as agentVerifier from './agentVerifier.js';
import { verifyReviewIssues } from './reviewVerifier.js';

let dir: string;
let db: Database.Database;
let credentials: CredentialService;

function addProvider(name = 'verifier-llm', model = 'gpt-test', apiBase = 'http://127.0.0.1:9999/v1'): number {
  const credId = credentials.store(`provider:${name}`, 'llm', 'test-key');
  return Number(
    db
      .prepare(
        "INSERT INTO provider (name, api_base, model, protocol, credential_id) VALUES (?, ?, ?, 'openai', ?)"
      )
      .run(name, apiBase, model, credId).lastInsertRowid
  );
}

function addRepo(name = 'repo-1', verifyOverride: string | null = null): number {
  return Number(
    db
      .prepare(
        "INSERT INTO repo (type, name, url, branch, verify_override) VALUES ('git', ?, 'file:///unused.git', 'main', ?)"
      )
      .run(name, verifyOverride).lastInsertRowid
  );
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'crp-verifier-'));
  db = openDatabase({ dataDir: dir });
  credentials = new CredentialService(db, new SecretStore(join(dir, 'keys')));
});

afterEach(() => {
  vi.restoreAllMocks();
  db?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('verifierConfig', () => {
  it('defaults to enabled auto mode and supports repo-level overrides', () => {
    expect(getVerifierConfig(db)).toEqual(DEFAULT_VERIFIER_CONFIG);
    const provId = addProvider('judge', 'claude-judge');
    const repoOff = addRepo('r-off', 'off');
    const repoAgent = addRepo('r-agent', 'agent');
    const repoInherit = addRepo('r-inherit', null);

    const saved = saveVerifierConfig(db, {
      mode: 'context',
      providerId: provId,
      minRejectConfidence: 0.72,
      highRiskRejectConfidence: 0.9,
      maxAgentTurns: 16,
    });
    expect(saved.providerId).toBe(provId);
    expect(saved.mode).toBe('context');

    expect(resolveEffectiveVerifierConfig(db, repoOff).enabled).toBe(false);
    expect(resolveEffectiveVerifierConfig(db, repoAgent)).toMatchObject({ enabled: true, mode: 'agent' });
    expect(resolveEffectiveVerifierConfig(db, repoInherit)).toMatchObject({ enabled: true, mode: 'context' });

    const resolved = resolveVerifierProvider(db, credentials, { repoId: repoInherit }, saved);
    expect(resolved?.label).toBe('judge · claude-judge');

    expect(() => saveVerifierConfig(db, { providerId: 99999 })).toThrow();
    expect(() => saveVerifierConfig(db, { minRejectConfidence: 0.1 })).toThrow();
  });
});

describe('contextExtractor safety', () => {
  it('blocks path traversal and escaping symlinks while reading numbered windows', () => {
    const ws = join(dir, 'ws');
    const outside = join(dir, 'secret.txt');
    mkdirSync(join(ws, 'src'), { recursive: true });
    writeFileSync(outside, 'SECRET');
    writeFileSync(join(ws, 'src', 'app.ts'), ['l1', 'l2', 'l3', 'l4', 'l5'].join('\n'));
    symlinkSync(outside, join(ws, 'src', 'escape.ts'));

    expect(resolveSafeWorkspacePath(ws, '../secret.txt')).toBeNull();
    expect(resolveSafeWorkspacePath(ws, '/etc/passwd')).toBeNull();
    expect(resolveSafeWorkspacePath(ws, 'src/escape.ts')).toBeNull();

    const win = readFileWindow(ws, 'src/app.ts', 2, 3, 1);
    expect(win).toContain('     1| l1');
    expect(win).toContain('>    2| l2');
    expect(win).toContain('>    3| l3');
    expect(win).toContain('     4| l4');
  });
});

describe('parseVerifierVerdicts', () => {
  it('parses raw, fenced, and wrapped JSON verdicts and filters unknown indices', () => {
    const allowed = new Set([0, 1]);
    const raw = '```json\n[{"index":0,"attribution":false,"factVerified":false,"verdict":"reject","confidence":1.2,"reason":"已判空"},{"index":1,"verdict":"downgrade","confidence":0.8,"severity":"low","reason":"低影响"},{"index":9,"verdict":"reject","confidence":0.99,"reason":"越界"}]\n```';
    const parsed = parseVerifierVerdicts(raw, allowed);
    expect(parsed.size).toBe(2);
    expect(parsed.get(0)).toMatchObject({ verdict: 'reject', confidence: 1, reason: '已判空' });
    expect(parsed.get(1)).toMatchObject({ verdict: 'downgrade', severity: 'low' });
  });

  it('strips <think>...</think> blocks containing brackets before extracting JSON', () => {
    const allowed = new Set([0]);
    const raw = '<think>considering [foo] and [bar] options</think>\n[{"index":0,"verdict":"reject","confidence":0.9,"reason":"误报"}]';
    const parsed = parseVerifierVerdicts(raw, allowed);
    expect(parsed.size).toBe(1);
    expect(parsed.get(0)).toMatchObject({ verdict: 'reject', confidence: 0.9, reason: '误报' });
  });
});

describe('callVerifierLlm reasoning_effort forwarding', () => {
  it('forwards reasoning_effort: none only when settings.reasoning is none', async () => {
    const sentBodies: Record<string, unknown>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
        sentBodies.push(JSON.parse(String(init?.body ?? '{}')));
        return {
          ok: true,
          json: async () => ({
            choices: [{ message: { content: '[]' } }],
            usage: { prompt_tokens: 1, completion_tokens: 1 },
          }),
        };
      })
    );

    const baseSettings = {
      apiBase: 'http://127.0.0.1:11434/v1',
      model: 'qwen3:1.7b',
      protocol: 'openai' as const,
      apiKey: null,
    };
    await callVerifierLlm({ settings: { ...baseSettings, reasoning: 'none' }, prompt: 'hi', timeoutMs: 5000 });
    await callVerifierLlm({ settings: { ...baseSettings, reasoning: 'auto' }, prompt: 'hi', timeoutMs: 5000 });
    await callVerifierLlm({ settings: { ...baseSettings, reasoning: null }, prompt: 'hi', timeoutMs: 5000 });

    expect(sentBodies[0].reasoning_effort).toBe('none');
    expect('reasoning_effort' in sentBodies[1]).toBe(false);
    expect('reasoning_effort' in sentBodies[2]).toBe(false);
  });
});

describe('verifyReviewIssues orchestration', () => {
  it('skips cleanly when disabled, empty, or no provider exists', async () => {
    const repoId = addRepo();
    const resNoProv = await verifyReviewIssues({
      db,
      credentials,
      task: { id: 1, repoId, node: 'abc' },
      auth: { type: 'git', url: 'file:///unused.git' },
      report: { summary: 's', issues: [{ file: 'a.ts', startLine: 1, description: 'bug' }] },
    });
    expect(resNoProv.stats.skippedReason).toBe('no_provider');
    expect(resNoProv.report.issues).toHaveLength(1);

    const resEmpty = await verifyReviewIssues({
      db,
      credentials,
      task: { id: 2, repoId, node: 'abc' },
      auth: { type: 'git', url: 'file:///unused.git' },
      report: { summary: '未发现缺陷', issues: [] },
    });
    expect(resEmpty.stats.skippedReason).toBe('no_issues');

    db.prepare("UPDATE repo SET verify_override = 'off' WHERE id = ?").run(repoId);
    const resOff = await verifyReviewIssues({
      db,
      credentials,
      task: { id: 3, repoId, node: 'abc' },
      auth: { type: 'git', url: 'file:///unused.git' },
      report: { summary: 's', issues: [{ file: 'a.ts', startLine: 1, description: 'bug' }] },
    });
    expect(resOff.stats.skippedReason).toBe('disabled');
  });

  it('enforces risk-tiered confidence thresholds, downgrades, on-demand rewrite, and summary recalculation', async () => {
    const provId = addProvider();
    const repoId = addRepo('r-ctx', 'context');
    saveVerifierConfig(db, {
      providerId: provId,
      mode: 'context',
      allowDowngrade: true,
      allowRewrite: true,
      minRejectConfidence: 0.75,
      highRiskRejectConfidence: 0.88,
    });

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify([
                  { index: 0, attribution: false, factVerified: false, verdict: 'reject', confidence: 0.9, reason: '上下文第5行已有判空防御' },
                  { index: 1, attribution: false, factVerified: false, verdict: 'reject', confidence: 0.82, reason: '疑为误报但需确认' },
                  {
                    index: 2,
                    attribution: true,
                    factVerified: true,
                    verdict: 'downgrade',
                    confidence: 0.85,
                    severity: 'low',
                    reason: '仅影响内部调试日志',
                    rewrittenDescription: '【问题】日志拼接未脱敏\n【原因】直接输出调试参数\n【建议】改为掩码输出',
                  },
                ]),
              },
            },
          ],
          usage: { prompt_tokens: 200, completion_tokens: 100 },
        }),
      })
    );

    const out = await verifyReviewIssues({
      db,
      credentials,
      task: { id: 10, repoId, node: 'abc123' },
      auth: { type: 'git', url: 'file:///unused.git' },
      report: {
        summary: '发现 4 个缺陷',
        issues: [
          { file: 'a.ts', startLine: 10, severity: 'medium', category: 'bug', description: '可能为空' },
          { file: 'b.ts', startLine: 20, severity: 'critical', category: 'security', description: '【问题】SQL 拼接风险' },
          { file: 'c.ts', startLine: 30, severity: 'high', category: 'maintainability', description: '这段非常冗长且没有三段式格式的描述'.repeat(10) },
          { file: 'sup.ts', startLine: 1, severity: 'low', category: 'style', description: '已被记忆抑制' },
        ],
      },
      suppressedIndices: new Set([3]),
    });

    expect(out.stats.rejectedCount).toBe(1);
    expect(out.stats.downgradedCount).toBe(1);
    expect(out.stats.keptCount).toBe(1); // critical security kept because 0.82 < 0.88!
    expect(out.stats.rewrittenCount).toBe(1);
    expect(out.report.issues[0].verifyStatus).toBe('rejected');
    expect(out.report.issues[1].verifyStatus).toBe('kept');
    expect(out.report.issues[1].verifyReason).toContain('未达驳回阈值');
    expect(out.report.issues[2]).toMatchObject({
      verifyStatus: 'downgraded',
      severity: 'low',
      originalSeverity: 'high',
      description: '【问题】日志拼接未脱敏\n【原因】直接输出调试参数\n【建议】改为掩码输出',
    });
    expect(out.report.issues[3].verifyStatus).toBeUndefined(); // suppressed skipped
  });

  it('escalates critical/high or needDeepCheck items in auto mode and stays fail-open on LLM error', async () => {
    const provId = addProvider();
    const repoId = addRepo('r-auto', 'auto');
    saveVerifierConfig(db, { providerId: provId, mode: 'auto' });

    const ws = join(dir, 'ws-auto');
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(ws, 'sec.ts'), 'export function f() {}');

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify([
                  { index: 0, attribution: true, factVerified: true, verdict: 'keep', confidence: 0.6, needDeepCheck: true, reason: '需查调用方' },
                ]),
              },
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 50 },
        }),
      })
    );

    const agentSpy = vi.spyOn(agentVerifier, 'runAgentVerification').mockResolvedValue({
      verdicts: new Map([
        [0, { index: 0, attribution: false, factVerified: false, verdict: 'reject', confidence: 0.95, needDeepCheck: false, reason: 'caller.ts:12 已校验权限' }],
      ]),
      inputTokens: 300,
      outputTokens: 80,
      toolCalls: 2,
      turns: 2,
    });

    const out = await verifyReviewIssues({
      db,
      credentials,
      task: { id: 11, repoId, node: 'abc123' },
      auth: { type: 'git', url: 'file:///unused.git' },
      workspacePath: ws,
      report: {
        summary: '发现 1 个缺陷',
        issues: [{ file: 'sec.ts', startLine: 1, severity: 'high', category: 'security', description: '疑似越权' }],
      },
    });
    expect(agentSpy).toHaveBeenCalledTimes(1);
    expect(out.stats.deepCheckedCount).toBe(1);
    expect(out.stats.rejectedCount).toBe(1);
    expect(out.stats.toolCalls).toBe(2);

    // Fail-open when provider returns HTTP 500
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, status: 500, text: async () => 'boom' })
    );
    const failedOut = await verifyReviewIssues({
      db,
      credentials,
      task: { id: 12, repoId, node: 'abc123' },
      auth: { type: 'git', url: 'file:///unused.git' },
      workspacePath: ws,
      report: {
        summary: '发现 1 个缺陷',
        issues: [{ file: 'sec.ts', startLine: 1, severity: 'medium', category: 'bug', description: '保留原问题' }],
      },
    });
    expect(failedOut.stats.error).toContain('HTTP 500');
    expect(failedOut.report.issues[0].verifyStatus).toBe('error');
    expect(failedOut.report.issues[0].description).toBe('保留原问题');
  });

  it('coerces attribution/factVerified=false to reject and escalates low-confidence medium items with stage1Hints', async () => {
    const provId = addProvider();
    const repoId = addRepo('r-coerce', 'auto');
    saveVerifierConfig(db, {
      providerId: provId,
      mode: 'auto',
      minRejectConfidence: 0.75,
      highRiskRejectConfidence: 0.85,
    });

    const ws = join(dir, 'ws-coerce');
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(ws, 'a.ts'), 'export function a() {}');

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify([
                  // Coerced reject from downgrade (factVerified=false, confidence 0.9 >= 0.75)
                  { index: 0, attribution: true, factVerified: false, verdict: 'downgrade', severity: 'low', confidence: 0.9, reason: '初审描述与源码矛盾' },
                  // Coerced reject from keep (attribution=false, confidence 0.65 < 0.75 -> kept + escalated)
                  { index: 1, attribution: false, factVerified: true, verdict: 'keep', confidence: 0.65, reason: '疑为历史代码' },
                  // Low-confidence medium keep -> escalated with stage1Hints
                  { index: 2, attribution: true, factVerified: true, verdict: 'keep', confidence: 0.7, reason: '需确认边界条件' },
                  // High-confidence medium keep -> NOT escalated
                  { index: 3, attribution: true, factVerified: true, verdict: 'keep', confidence: 0.92, reason: '确认真实缺陷' },
                ]),
              },
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 50 },
        }),
      })
    );

    const agentSpy = vi.spyOn(agentVerifier, 'runAgentVerification').mockImplementation(async (args) => {
      expect(args.stage1Hints).toBeDefined();
      expect(args.stage1Hints?.get(2)?.confidence).toBe(0.7);
      return {
        verdicts: new Map([
          [1, { index: 1, attribution: false, factVerified: true, verdict: 'keep', confidence: 0.9, needDeepCheck: false, reason: '历史未改动代码' }],
          [2, { index: 2, attribution: true, factVerified: true, verdict: 'keep', confidence: 0.88, needDeepCheck: false, reason: '跨文件确认真实越界' }],
        ]),
        inputTokens: 120,
        outputTokens: 60,
        toolCalls: 1,
        turns: 1,
      };
    });

    const out = await verifyReviewIssues({
      db,
      credentials,
      task: { id: 13, repoId, node: 'abc123' },
      auth: { type: 'git', url: 'file:///unused.git' },
      workspacePath: ws,
      report: {
        summary: '发现 4 个缺陷',
        issues: [
          { file: 'a.ts', startLine: 1, severity: 'medium', category: 'bug', description: '幻觉缺陷' },
          { file: 'a.ts', startLine: 2, severity: 'medium', category: 'bug', description: '历史缺陷' },
          { file: 'a.ts', startLine: 3, severity: 'medium', category: 'bug', description: '边界缺陷' },
          { file: 'a.ts', startLine: 4, severity: 'medium', category: 'bug', description: '明确缺陷' },
        ],
      },
    });

    expect(agentSpy).toHaveBeenCalledTimes(1);
    const escalatedIndices = agentSpy.mock.calls[0][0].candidates.map((c) => c.index);
    expect(escalatedIndices).toEqual([1, 2]);
    expect(out.report.issues[0].verifyStatus).toBe('rejected');
    expect(out.report.issues[1].verifyStatus).toBe('rejected'); // coerced from keep + attribution=false
    expect(out.report.issues[2].verifyStatus).toBe('kept');
    expect(out.report.issues[3].verifyStatus).toBe('kept');
    expect(out.stats.rejectedCount).toBe(2);
    expect(out.stats.keptCount).toBe(2);
    expect(out.stats.deepCheckedCount).toBe(2);
  });
});

describe('ReportService restore, Dashboard metrics & RBAC', () => {
  it('excludes rejected issues from active counts/dashboard, tracks interception rate, and restores cleanly', () => {
    const repoId = addRepo('r-audit');
    const taskId = Number(
      db.prepare("INSERT INTO task (repo_id, node, trigger, status, author) VALUES (?, 'n1', 'auto', 'succeeded', 'dev')")
        .run(repoId).lastInsertRowid
    );
    const rawPath = join(dir, 'r.json');
    writeFileSync(rawPath, '{}');

    const reports = new ReportService(db);
    reports.indexNormalizedReport(taskId, {
      rawPath,
      engineName: 'ocr',
      summary: '发现 1 个缺陷（低危 1）',
      issues: [
        { file: 'a.ts', startLine: 1, severity: 'low', category: 'bug', description: '真实问题', verifyStatus: 'downgraded', originalSeverity: 'high', verifyReason: '降级', verifyConfidence: 0.85 },
        { file: 'b.ts', startLine: 2, severity: 'medium', category: 'bug', description: '误报问题', verifyStatus: 'rejected', verifyReason: '已防御', verifyConfidence: 0.92 },
      ],
      verifyStats: {
        enabled: true,
        mode: 'auto',
        providerLabel: 'judge · m',
        inputCount: 2,
        keptCount: 0,
        downgradedCount: 1,
        rejectedCount: 1,
        deepCheckedCount: 0,
        rewrittenCount: 0,
        elapsedMs: 1200,
      },
    });

    const detail = reports.detail(taskId)!;
    expect(detail.report.issueCount).toBe(1);
    expect(detail.issues).toHaveLength(1);
    expect(detail.rejectedIssues).toHaveLength(1);

    const dash = new DashboardService(db);
    const ov1 = dash.getOverview({});
    expect(ov1.kpi.totalIssues).toBe(1);
    expect(ov1.kpi.verifyRejectedCount).toBe(1);
    expect(ov1.kpi.verifyDowngradedCount).toBe(1);
    expect(ov1.kpi.verifyInterceptRate).toBe(50);

    const restored = reports.restoreRejectedIssue(taskId, detail.rejectedIssues[0].id);
    expect(restored?.issueCount).toBe(2);

    const detail2 = reports.detail(taskId)!;
    expect(detail2.rejectedIssues).toHaveLength(0);
    expect(detail2.issues.find((i) => i.id === detail.rejectedIssues[0].id)?.verifyStatus).toBe('restored');
    expect(detail2.report.verifyStats?.rejectedCount).toBe(0);

    const ov2 = dash.getOverview({});
    expect(ov2.kpi.totalIssues).toBe(2);
    expect(ov2.kpi.verifyRestoredCount).toBe(1);

    expect(requiredAccessFor('GET', '/api/settings/verifier')).toBe('authenticated');
    expect(requiredAccessFor('PUT', '/api/settings/verifier')).toBe('engine:edit');
    expect(requiredAccessFor('POST', '/api/tasks/1/issues/2/restore')).toBe('feedback:write');
    expect(requiredAccessFor('POST', '/api/tasks/1/reverify')).toBe('review:trigger');
  });
});

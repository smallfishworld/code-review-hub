import type Database from 'better-sqlite3';
import type { CredentialService } from '../crypto/credentialService.js';
import { resolveTaskProvider, type Protocol } from '../providers/ocrProviderConfig.js';
import { chatEndpoint } from '../providers/providerTester.js';
import { isBugfixCommit } from './evolutionLearner.js';
import { estimateTokens, matchesScope } from './retrieval.js';
import { MemoryStore, type MemoryEntry, type MemoryKind } from './store.js';
import type { WikiPage, WikiStore } from './wikiStore.js';

/**
 * Post-review RAG-before-Write memory distillation (Memory 2.0):
 * - Skips LLM calls completely on clean 0-issue non-bugfix reviews.
 * - Pulls the matching non-pinned module wiki page + Top 8 existing entries
 *   into the prompt so the model emits structured ops (`noop`, `patch_wiki`,
 *   `upsert_entry`, `supersede_entry`).
 * - Still tolerates the legacy candidate JSON array format.
 * - New distilled entries start in `tier='candidate', confidence=0.28`, and
 *   promote to `tier='verified', confidence=0.60` upon corroboration or from
 *   a bugfix commit.
 */

export interface DistillCandidate {
  kind: MemoryKind;
  scope: string | null;
  title: string;
  body: string;
  confidence: number;
}

export type DistillOp =
  | { op: 'noop' }
  | { op: 'patch_wiki'; slug: string; bullet: string }
  | {
      op: 'upsert_entry';
      targetId?: number;
      kind: MemoryKind;
      scope: string | null;
      title: string;
      body: string;
      confidence?: number;
    }
  | {
      op: 'supersede_entry';
      oldId: number;
      kind: MemoryKind;
      scope: string | null;
      title: string;
      body: string;
      confidence?: number;
    };

export interface DistillContext {
  repoId: number;
  taskId: number;
  /** Model the reviewed task ran with (see resolveTaskProvider). */
  providerId?: number;
  changedFiles: string[];
  /** Commit message (used to detect bugfix commits). */
  commitMessage?: string;
  /** Normalized issue descriptions from the report (top N). */
  issueSummaries: string[];
  /** Existing wiki page context injected by RAG-before-Write. */
  existingWiki?: WikiPage | null;
  /** Top existing entries injected by RAG-before-Write. */
  existingEntries?: MemoryEntry[];
}

/** Minimal provider call: anthropic / openai protocols (LLM). */
export async function callLlm(settings: {
  apiBase: string;
  apiKey: string | null;
  model: string;
  protocol: string;
  prompt: string;
  maxTokens?: number;
  maxTokensField?: 'default' | 'max_tokens' | null;
  disableThinking?: boolean;
}): Promise<string> {
  // Same normalisation as reviews and the connectivity test: a base that already
  // ends in /v1 (or the full route) must not gain a second version prefix.
  const endpoint = chatEndpoint(settings.apiBase, settings.protocol as Protocol);
  if (!/^https?:\/\//i.test(endpoint)) throw new Error(`LLM 接口地址必须是 http(s) URL: ${endpoint}`);
  const maxTokens = settings.maxTokens ?? 2000;
  const apiKey = settings.apiKey?.trim() || '';
  const prompt =
    settings.disableThinking && /\bqwen3\b/i.test(settings.model) && !settings.prompt.startsWith('/no_think')
      ? `/no_think\n${settings.prompt}`
      : settings.prompt;
  if (settings.protocol === 'anthropic' || settings.protocol === 'anthropic-bedrock') {
    if (settings.protocol === 'anthropic-bedrock') {
      throw new Error('Bedrock 协议需要 AWS 签名，蒸馏暂不支持该 Provider');
    }
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'anthropic-version': '2023-06-01',
    };
    if (apiKey) headers['x-api-key'] = apiKey;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: settings.model,
        max_tokens: maxTokens,
        messages: [{ role: 'user', content: prompt }],
      }),
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) throw new Error(`LLM HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const data = (await res.json()) as { content?: { text?: string }[] };
    return data.content?.map((c) => c.text ?? '').join('') ?? '';
  }
  // openai (Chat Completions) / openai-responses. Each protocol gets its own request body.
  const responses = settings.protocol === 'openai-responses';
  const headers: Record<string, string> = {
    'content-type': 'application/json',
  };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  const useMaxCompletionTokens =
    !responses &&
    settings.maxTokensField !== 'max_tokens' &&
    /(?:^|\/)(?:o[134](?:[-._]|$)|gpt-5(?:[-._]|$))/i.test(settings.model.trim());
  const body = responses
    ? { model: settings.model, max_output_tokens: maxTokens, input: prompt }
    : useMaxCompletionTokens
      ? { model: settings.model, max_completion_tokens: maxTokens, messages: [{ role: 'user', content: prompt }] }
      : { model: settings.model, max_tokens: maxTokens, messages: [{ role: 'user', content: prompt }] };
  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) throw new Error(`LLM HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = (await res.json()) as {
    output?: { type?: string; content?: { type?: string; text?: string }[] }[];
    output_text?: string;
    choices?: { finish_reason?: string | null; message?: { content?: string | null } }[];
  };
  if (!responses) {
    const choice = data.choices?.[0];
    const content = choice?.message?.content ?? '';
    if (!content.trim() && choice?.finish_reason === 'length') {
      throw new Error(`LLM 输出被 max_tokens(${maxTokens}) 截断，未返回正文（思考过程可能耗尽了输出额度）`);
    }
    return content;
  }
  // `output_text` is an SDK convenience; the raw Responses API returns `output` items.
  if (typeof data.output_text === 'string') return data.output_text;
  return (data.output ?? [])
    .flatMap((item) => item.content ?? [])
    .map((part) => part.text ?? '')
    .join('');
}

const MAX_CANDIDATES = 5;

export function buildDistillPrompt(ctx: DistillContext): string {
  const lines: string[] = [
    '你是一个代码评审平台的项目记忆蒸馏器（RAG-before-Write）。根据本次评审的变更文件、提交信息、评审发现以及现有记忆，',
    '输出最多 5 个操作组成的 JSON 数组（无新知识输出 [{"op":"noop"}] 或 []）。不要输出任何其他文字。',
    '支持的操作类型：',
    '- {"op":"noop"}',
    '- {"op":"patch_wiki","slug":"modules/...","bullet":"- 简短客观的联动点/不变量/Checklist 要点"}',
    '- {"op":"upsert_entry","targetId":可选已有id,"kind":"architecture|convention|pitfall|glossary","scope":"路径前缀或null","title":"...","body":"...","confidence":0.28}',
    '- {"op":"supersede_entry","oldId":旧条目id,"kind":"architecture|convention|pitfall|glossary","scope":"路径前缀或null","title":"...","body":"...","confidence":0.4}',
    '',
    `提交信息: ${ctx.commitMessage?.slice(0, 200) || '（无）'}`,
    `变更文件: ${ctx.changedFiles.slice(0, 30).join(', ') || '（无）'}`,
    '',
    '评审发现摘要:',
    ...(ctx.issueSummaries.length > 0 ? ctx.issueSummaries.slice(0, 20) : ['（本次无发现）']),
  ];
  if (ctx.existingWiki) {
    lines.push(
      '',
      `当前命中模块 Wiki (${ctx.existingWiki.slug}, scope=${ctx.existingWiki.scope ?? 'repo'}):`,
      ctx.existingWiki.body.slice(0, 1200)
    );
  }
  if (ctx.existingEntries && ctx.existingEntries.length > 0) {
    lines.push('', '已有相关记忆条目（避免重复，如佐证请带 targetId，如替代请用 supersede_entry）:');
    for (const e of ctx.existingEntries.slice(0, 8)) {
      lines.push(`- [id=${e.id}, ${e.kind}, ${e.tier}, scope=${e.scope ?? 'repo'}] ${e.title}: ${e.body.slice(0, 120)}`);
    }
  }
  return lines.join('\n');
}

const DISTILL_KINDS: MemoryKind[] = ['architecture', 'convention', 'pitfall', 'glossary'];

/** Parse structured RAG-before-Write ops, also accepting legacy candidate arrays. */
export function parseDistillOps(text: string): DistillOp[] {
  const answer = text.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, '');
  const start = answer.indexOf('[');
  const end = answer.lastIndexOf(']');
  if (start === -1 || end === -1 || end <= start) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(answer.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: DistillOp[] = [];
  for (const raw of parsed.slice(0, MAX_CANDIDATES)) {
    if (!raw || typeof raw !== 'object') continue;
    const c = raw as Record<string, unknown>;
    const op = c.op;
    if (op === 'noop') {
      out.push({ op: 'noop' });
      continue;
    }
    if (op === 'patch_wiki') {
      const slug = typeof c.slug === 'string' ? c.slug.trim() : '';
      const bullet = typeof c.bullet === 'string' ? c.bullet.trim() : '';
      if (slug && bullet) out.push({ op: 'patch_wiki', slug, bullet });
      continue;
    }
    if (op === 'supersede_entry') {
      const oldId = Number(c.oldId);
      const kind = c.kind as MemoryKind;
      const title = typeof c.title === 'string' ? c.title.trim() : '';
      const body = typeof c.body === 'string' ? c.body.trim() : '';
      if (Number.isSafeInteger(oldId) && oldId > 0 && DISTILL_KINDS.includes(kind) && title && body) {
        out.push({
          op: 'supersede_entry',
          oldId,
          kind,
          scope: typeof c.scope === 'string' && c.scope.trim() ? c.scope.trim() : null,
          title,
          body,
          confidence: typeof c.confidence === 'number' ? Math.min(0.6, Math.max(0.2, c.confidence)) : undefined,
        });
      }
      continue;
    }
    // `upsert_entry` or legacy candidate object (no `op` field)
    if (op === 'upsert_entry' || op === undefined) {
      const kind = c.kind as MemoryKind;
      const title = typeof c.title === 'string' ? c.title.trim() : '';
      const body = typeof c.body === 'string' ? c.body.trim() : '';
      if (!DISTILL_KINDS.includes(kind) || !title || !body) continue;
      const targetId =
        typeof c.targetId === 'number' && Number.isSafeInteger(c.targetId) && c.targetId > 0
          ? c.targetId
          : undefined;
      out.push({
        op: 'upsert_entry',
        targetId,
        kind,
        scope: typeof c.scope === 'string' && c.scope.trim() ? c.scope.trim() : null,
        title,
        body,
        confidence: typeof c.confidence === 'number' ? Math.min(0.6, Math.max(0.2, c.confidence)) : undefined,
      });
    }
  }
  return out;
}

/** Parse legacy candidate output (kept exported for existing callers/tests). */
export function parseDistillOutput(text: string): DistillCandidate[] {
  const ops = parseDistillOps(text);
  const out: DistillCandidate[] = [];
  for (const op of ops) {
    if (op.op === 'upsert_entry') {
      out.push({
        kind: op.kind,
        scope: op.scope,
        title: op.title,
        body: op.body,
        confidence: op.confidence ?? 0.4,
      });
    }
  }
  return out;
}

/**
 * Run one distillation. Async fire-and-forget from the task completion hook;
 * all failures land in `setting.memory_distill_last_error`.
 */
export async function runDistillation(
  db: Database.Database,
  credentials: CredentialService,
  store: MemoryStore,
  ctx: DistillContext,
  wikiStore?: WikiStore
): Promise<{ created: number; merged: number } | null> {
  try {
    const bugfix = isBugfixCommit(ctx.commitMessage, ctx.changedFiles);
    if (ctx.issueSummaries.length === 0 && !bugfix) {
      return { created: 0, merged: 0 };
    }

    const provider = resolveTaskProvider(db, credentials, { providerId: ctx.providerId, repoId: ctx.repoId });
    if (!provider) return null;

    // RAG-before-Write context lookup
    let existingWiki = ctx.existingWiki ?? null;
    if (!existingWiki && wikiStore && ctx.changedFiles.length > 0) {
      existingWiki =
        wikiStore
          .list(ctx.repoId, { pageKind: 'module', includeStale: false })
          .find((p) => !p.pinned && p.scope && ctx.changedFiles.some((f) => matchesScope(f, p.scope))) ?? null;
    }
    const existingEntries =
      ctx.existingEntries ??
      store
        .list(ctx.repoId, { status: 'active' })
        .filter((e) =>
          !e.scope || ctx.changedFiles.length === 0
            ? true
            : ctx.changedFiles.some((f) => matchesScope(f, e.scope))
        )
        .slice(0, 8);

    const prompt = buildDistillPrompt({ ...ctx, existingWiki, existingEntries });
    const maxTokens = provider.maxOutputTokens ? Math.min(2000, provider.maxOutputTokens) : 2000;
    const text = await callLlm({
      apiBase: provider.apiBase,
      apiKey: provider.apiKey,
      model: provider.model,
      protocol: provider.protocol,
      prompt,
      maxTokens,
      maxTokensField: provider.maxTokensField,
      disableThinking: true,
    });
    const ops = parseDistillOps(text);
    let created = 0;
    let merged = 0;
    for (const op of ops) {
      if (op.op === 'noop') continue;
      if (op.op === 'patch_wiki') {
        if (!wikiStore) continue;
        const page = wikiStore.getBySlug(ctx.repoId, op.slug);
        if (!page || page.pinned) continue;
        const bullet = op.bullet.startsWith('-') ? op.bullet : `- ${op.bullet}`;
        if (page.body.includes(bullet)) continue;
        const nextBody = `${page.body.trim()}\n${bullet}`;
        if (estimateTokens(nextBody) > 600) continue;
        wikiStore.update(page.id, { body: nextBody }, ctx.repoId);
        store.logEvolution({
          repoId: ctx.repoId,
          action: 'wiki_revise',
          targetType: 'wiki',
          targetId: page.id,
          taskId: ctx.taskId,
          detail: `distill patched ${page.slug}`,
        });
        merged++;
        continue;
      }
      if (op.op === 'supersede_entry') {
        const old = store.get(op.oldId);
        if (!old || old.repoId !== ctx.repoId || old.pinned) continue;
        const replacement = store.create({
          repoId: ctx.repoId,
          kind: op.kind,
          scope: op.scope,
          title: op.title,
          body: op.body,
          confidence: bugfix ? 0.6 : (op.confidence ?? 0.4),
          tier: bugfix ? 'verified' : 'candidate',
          sourceTaskId: ctx.taskId,
        });
        store.update(
          old.id,
          { status: 'archived', supersededByEntryId: replacement.id },
          ctx.repoId
        );
        store.logEvolution({
          repoId: ctx.repoId,
          action: 'compaction_merged',
          targetType: 'entry',
          targetId: old.id,
          taskId: ctx.taskId,
          detail: `superseded by entry #${replacement.id}`,
        });
        created++;
        continue;
      }
      // upsert_entry
      const byTarget =
        op.targetId !== undefined
          ? (() => {
              const found = store.get(op.targetId);
              return found && found.repoId === ctx.repoId ? found : null;
            })()
          : null;
      const existing =
        byTarget ??
        findMergable(db, store, ctx.repoId, {
          kind: op.kind,
          scope: op.scope,
          title: op.title,
          body: op.body,
          confidence: op.confidence ?? 0.28,
        });
      if (existing) {
        const promotedFromCandidate = existing.tier === 'candidate';
        const nextTier = promotedFromCandidate || bugfix ? 'verified' : existing.tier;
        const nextConf =
          promotedFromCandidate || bugfix
            ? Math.max(existing.confidence, 0.6)
            : (existing.confidence * 2 + (op.confidence ?? 0.4)) / 3;
        store.update(
          existing.id,
          {
            body: op.body.length > existing.body.length ? op.body : existing.body,
            confidence: nextConf,
            tier: nextTier,
            status: 'active',
          },
          ctx.repoId
        );
        if (promotedFromCandidate) {
          store.logEvolution({
            repoId: ctx.repoId,
            action: bugfix ? 'bugfix_commit_learned' : 'candidate_promoted',
            targetType: 'entry',
            targetId: existing.id,
            taskId: ctx.taskId,
            detail: `corroborated and promoted to verified`,
          });
        }
        merged++;
      } else {
        const entry = store.create({
          repoId: ctx.repoId,
          kind: op.kind,
          scope: op.scope,
          title: op.title,
          body: op.body,
          confidence: bugfix ? 0.6 : 0.28,
          tier: bugfix ? 'verified' : 'candidate',
          sourceTaskId: ctx.taskId,
        });
        store.logEvolution({
          repoId: ctx.repoId,
          action: bugfix ? 'bugfix_commit_learned' : 'candidate_created',
          targetType: 'entry',
          targetId: entry.id,
          taskId: ctx.taskId,
          detail: bugfix ? `learned from bugfix commit` : `distilled as candidate`,
        });
        created++;
      }
    }
    return { created, merged };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    db.prepare(
      `INSERT INTO setting (key, value) VALUES ('memory_distill_last_error', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    ).run(`${new Date().toISOString()} ${msg}`.slice(0, 500));
    return null;
  }
}

/** Merge rule: same kind + scope + normalized title (design D6). */
function findMergable(
  db: Database.Database,
  store: MemoryStore,
  repoId: number,
  candidate: DistillCandidate
): MemoryEntry | null {
  const normalized = candidate.title.replace(/\s+/g, '').toLowerCase();
  const rows = db
    .prepare(
      `SELECT id FROM memory_entry
       WHERE repo_id = ? AND kind = ? AND status IN ('active','archived') ORDER BY id`
    )
    .all(repoId, candidate.kind) as unknown as { id: number }[];
  for (const r of rows) {
    const e = store.get(r.id);
    if (!e) continue;
    if ((e.scope ?? '') !== (candidate.scope ?? '')) continue;
    const norm = e.title.replace(/\s+/g, '').toLowerCase();
    if (norm === normalized) return e;
  }
  return null;
}

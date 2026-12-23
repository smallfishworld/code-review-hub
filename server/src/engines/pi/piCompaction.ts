import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Api, AssistantMessage, Model, Models } from '@earendil-works/pi-ai';
import type { PiStats } from './contracts.js';
import { estimateTokens } from './piLimits.js';
import { appendPiTrace } from './piTrace.js';

export interface ReportedUsageBaseline {
  messageCount: number;
  totalTokens: number;
}

/**
 * Estimate token count for a single AgentMessage without counting internal
 * metadata, JSON structural overhead, thinking text, or thinkingSignature blobs.
 */
export function estimateMessageTokens(message: AgentMessage): number {
  const record = message as unknown as Record<string, unknown>;
  const content = record.content;
  if (typeof content === 'string') return estimateTokens(content) + 8;
  if (!Array.isArray(content)) return 8;
  let total = 8;
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    const block = part as Record<string, unknown>;
    if (block.type === 'text' && typeof block.text === 'string') {
      total += estimateTokens(block.text);
    } else if (block.type === 'toolCall') {
      const name = typeof block.name === 'string' ? block.name : '';
      const args = block.arguments !== undefined ? JSON.stringify(block.arguments) : '';
      total += estimateTokens(name) + estimateTokens(args) + 12;
    }
  }
  return total;
}

/**
 * Estimate total prompt tokens for the upcoming request.
 */
export function estimateContextTokens(
  systemPrompt: string,
  messages: AgentMessage[],
  toolDefsText: string,
  baseline?: ReportedUsageBaseline
): number {
  let full = estimateTokens(systemPrompt) + estimateTokens(toolDefsText);
  for (const message of messages) full += estimateMessageTokens(message);
  if (baseline && baseline.messageCount > 0 && baseline.messageCount <= messages.length) {
    let delta = 0;
    for (let i = baseline.messageCount; i < messages.length; i += 1) {
      delta += estimateMessageTokens(messages[i]);
    }
    return Math.max(full, baseline.totalTokens + delta);
  }
  return full;
}

const FOLDABLE_TOOLS = new Set(['read_file', 'search_code', 'get_diff', 'list_files', 'query_code_graph']);

function isFoldableTool(toolName: string): boolean {
  return FOLDABLE_TOOLS.has(toolName) || toolName.startsWith('mcp__');
}

/**
 * Find the message index where the last `keepTurns` complete assistant turns begin.
 * Unlike raw message slicing, this preserves ALL toolResult messages when a 200k
 * model issues 8–15 parallel tool calls in a single turn.
 */
export function findRecentTurnBoundary(messages: AgentMessage[], keepTurns = 3): number {
  let assistantSeen = 0;
  let cutIndex = messages.length;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const role = (messages[i] as { role?: string }).role;
    if (role === 'assistant') {
      assistantSeen += 1;
      cutIndex = i;
      // Include an immediately preceding user steer/followUp prompt if present.
      if (i > 0 && (messages[i - 1] as { role?: string }).role === 'user') {
        cutIndex = i - 1;
      }
      if (assistantSeen >= keepTurns) return cutIndex;
    }
  }
  return assistantSeen > 0 ? cutIndex : messages.length;
}

/**
 * Level-1 context control (zero LLM cost):
 * Collapse large historical read-only tool outputs outside the recent turns
 * into short stubs so long reviews do not prematurely hit the context ceiling.
 */
export function foldOldToolResults(
  messages: AgentMessage[],
  keepRecentMessages = 12,
  minCharsToFold = 800
): { messages: AgentMessage[]; foldedCount: number } {
  const byTurn = findRecentTurnBoundary(messages, 3);
  const byCount = Math.max(0, messages.length - keepRecentMessages);
  // Use whichever keeps MORE recent context so a 12-tool parallel turn is never folded immediately.
  const cutoff = Math.min(byTurn < messages.length ? byTurn : byCount, byCount);
  if (cutoff <= 1) return { messages, foldedCount: 0 };
  let foldedCount = 0;
  const next = messages.map((msg, idx) => {
    if (idx >= cutoff) return msg;
    const rec = msg as unknown as Record<string, unknown>;
    if (rec.role !== 'toolResult' || rec.isError === true) return msg;
    const toolName = typeof rec.toolName === 'string' ? rec.toolName : '';
    if (!isFoldableTool(toolName)) return msg;
    const content = rec.content;
    if (!Array.isArray(content)) return msg;
    const textParts = content.filter(
      (p): p is { type: 'text'; text: string } =>
        Boolean(p && typeof p === 'object' && (p as Record<string, unknown>).type === 'text' && typeof (p as Record<string, unknown>).text === 'string')
    );
    const totalChars = textParts.reduce((sum, p) => sum + p.text.length, 0);
    if (totalChars < minCharsToFold) return msg;
    foldedCount += 1;
    const details = rec.details as Record<string, unknown> | undefined;
    const hint = typeof details?.path === 'string'
      ? ` ${details.path}`
      : typeof details?.file === 'string'
        ? ` ${details.file}`
        : '';
    return {
      ...msg,
      content: [{
        type: 'text' as const,
        text: `[已折叠历史工具输出：${toolName}${hint}，原长约 ${totalChars} 字符。如需核实细节可重新调用该工具]`,
      }],
    } as AgentMessage;
  });
  return { messages: foldedCount > 0 ? next : messages, foldedCount };
}

function serializeForCompaction(messages: AgentMessage[], maxToolChars = 1_500): string {
  const lines: string[] = [];
  for (const msg of messages) {
    const rec = msg as unknown as Record<string, unknown>;
    const role = String(rec.role ?? 'unknown');
    if (role === 'system') continue;
    const content = rec.content;
    if (typeof content === 'string') {
      lines.push(`[${role}] ${content.slice(0, 3_000)}`);
      continue;
    }
    if (!Array.isArray(content)) continue;
    const chunks: string[] = [];
    for (const part of content) {
      if (!part || typeof part !== 'object') continue;
      const b = part as Record<string, unknown>;
      if (b.type === 'text' && typeof b.text === 'string') {
        const limit = role === 'toolResult' ? maxToolChars : 3_000;
        chunks.push(b.text.length > limit ? `${b.text.slice(0, limit)}…[截断]` : b.text);
      } else if (b.type === 'toolCall') {
        chunks.push(`call:${String(b.name)}(${JSON.stringify(b.arguments ?? {}).slice(0, 400)})`);
      }
    }
    if (chunks.length) {
      const label = role === 'toolResult' ? `toolResult:${String(rec.toolName ?? '')}` : role;
      lines.push(`[${label}] ${chunks.join(' ')}`);
    }
  }
  return lines.join('\n').slice(0, 60_000);
}

export interface ReviewCompactionOptions {
  messages: AgentMessage[];
  model: Model<Api>;
  models: Models;
  fetch: typeof globalThis.fetch;
  signal?: AbortSignal;
  timeoutMs: number;
  draftSummary: string;
  unreadSummary: string;
  stats: PiStats;
  tracePath?: string;
  keepRecentTurns?: number;
}

/**
 * Level-2 context control (review-aware LLM summarization):
 * Summarizes older turns while preserving the last N complete assistant turns
 * (including all parallel tool results), authoritative draft IDs, and unread hunks.
 * Disables model reasoning during the summarization request so reasoning models
 * do not exhaust the summary budget on chain-of-thought.
 */
export async function compactReviewHistory(
  opts: ReviewCompactionOptions
): Promise<{ messages: AgentMessage[]; compacted: boolean }> {
  const keepTurns = opts.keepRecentTurns ?? 3;
  const firstNonSystem = opts.messages.findIndex((m) => (m as { role?: string }).role !== 'system');
  const start = firstNonSystem >= 0 ? firstNonSystem : 0;
  const body = opts.messages.slice(start);
  const cut = findRecentTurnBoundary(body, keepTurns);
  if (cut <= 1 || cut >= body.length) {
    return { messages: opts.messages, compacted: false };
  }

  const older = body.slice(0, cut);
  let recent = body.slice(cut);
  while (recent.length > 0 && (recent[0] as { role?: string }).role === 'toolResult') {
    older.push(recent[0]);
    recent = recent.slice(1);
  }
  if (older.length < 2 || recent.length === 0) return { messages: opts.messages, compacted: false };

  const transcript = serializeForCompaction(older);
  const systemPrompt = [
    '你是代码评审会话的上下文压缩器。请将以下较早的评审历史浓缩为一份简洁、事实准确的中文状态摘要。',
    '必须保留：1) 已审阅的文件与关键结论；2) 已排除的疑点（避免重复查）；3) 待继续核实的调用链/边界线索。',
    '不要捏造未出现的行号或代码。直接输出摘要正文，控制在 1500 字以内。',
  ].join('\n');
  const userPrompt = [
    '=== 较早评审历史 ===',
    transcript,
    opts.draftSummary ? `\n=== 当前已记录草稿缺陷（权威状态） ===\n${opts.draftSummary}` : '',
    opts.unreadSummary ? `\n=== 尚未读取的变更范围（权威状态） ===\n${opts.unreadSummary}` : '',
  ].filter(Boolean).join('\n');

  const startedAt = Date.now();
  try {
    // Clone model with reasoning=false so thinking models do not spend the summary budget on CoT.
    const summaryModel: Model<Api> = { ...opts.model, reasoning: false };
    const stream = opts.models.streamSimple(
      summaryModel,
      {
        systemPrompt,
        messages: [{ role: 'user', content: [{ type: 'text', text: userPrompt }], timestamp: Date.now() }],
      },
      {
        fetch: opts.fetch,
        signal: opts.signal,
        timeoutMs: Math.min(opts.timeoutMs, 120_000),
        maxRetries: 0,
        maxRetryDelayMs: 0,
        reasoning: undefined,
        maxTokens: Math.min(4_096, Math.max(2_048, opts.model.maxTokens || 4_096)),
      }
    );
    const result: AssistantMessage = await stream.result();
    opts.stats.llmRequests = (opts.stats.llmRequests ?? 0) + 1;
    if (result.usage) {
      const n = (v: unknown) => (Number.isFinite(v) ? (v as number) : 0);
      opts.stats.inputTokens += n(result.usage.input) + n(result.usage.cacheRead);
      opts.stats.outputTokens += n(result.usage.output);
    }
    const summaryText = result.content
      .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
      .map((c) => c.text)
      .join('\n')
      .trim();
    if (!summaryText) throw new Error('empty compaction summary');

    opts.stats.compactions = (opts.stats.compactions ?? 0) + 1;
    appendPiTrace(opts.tracePath, {
      kind: 'compaction',
      ok: true,
      durationMs: Date.now() - startedAt,
      count: older.length,
      message: `Compacted ${older.length} older messages, kept ${recent.length} recent`,
    });

    const summaryBlock = [
      '<review-session-compaction>',
      summaryText,
      opts.draftSummary ? `\n[权威草稿缺陷状态]\n${opts.draftSummary}` : '',
      opts.unreadSummary ? `\n[权威未读变更范围]\n${opts.unreadSummary}` : '',
      '</review-session-compaction>',
    ].filter(Boolean).join('\n');

    const leadingSystem = opts.messages.slice(0, start);
    const compactedMsg = {
      role: 'user',
      content: [{ type: 'text', text: summaryBlock }],
      timestamp: Date.now(),
    } as AgentMessage;

    return {
      messages: [...leadingSystem, compactedMsg, ...recent],
      compacted: true,
    };
  } catch (err) {
    appendPiTrace(opts.tracePath, {
      kind: 'compaction',
      ok: false,
      durationMs: Date.now() - startedAt,
      message: err instanceof Error ? err.message.slice(0, 200) : 'compaction failed',
    });
    const folded = foldOldToolResults(opts.messages, 6, 200);
    return { messages: folded.messages, compacted: folded.foldedCount > 0 };
  }
}

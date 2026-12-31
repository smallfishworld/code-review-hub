import type { ChannelService } from './channelService.js';
import { renderTemplate } from './chatChannel.js';
import type { NotificationContext, NotificationLevel } from './types.js';

/**
 * Gateway channel ('gateway' type): point-to-point message delivery through
 * a generic REST push gateway.
 *
 * Recipients come from the notification context `author`:
 *  - success notifications carry the commit author's account id;
 *  - admin alerts (failure / registration) carry a comma-joined admin list.
 * The field is split and delivered as one batch POST:
 * `{items: [{receiverUid, title, body, url, level?}]}` — any gateway implementing
 * this envelope works. Auth and routing specifics (which header carries the
 * key, account-id format, rate limits) are concerns of the gateway service,
 * not of this platform.
 *
 * Message text is template-driven (same placeholders as chat channels):
 * the first rendered line becomes the title, the remaining lines the body.
 * Length limits are per-channel configuration; when unset the text is sent
 * as-is and over-limit messages are the gateway's problem (reported back
 * through the batch `rejected` field).
 *
 * The gateway validates synchronously (HTTP 4xx) and usually queues
 * asynchronously (2xx = accepted; delivery outcomes live in the gateway).
 * Per-item validation failures reported in the `rejected` response field
 * are surfaced as an error so the notification log never reports "sent"
 * for a message nobody received.
 */

export const DEFAULT_GATEWAY_TEMPLATE = [
  '【代码评审】{{repo}} {{node}} {{status}}',
  '上库人员：{{author}}',
  '摘要：{{summary}}',
].join('\n');

/**
 * Split a comma / semicolon / whitespace separated recipient field into
 * lowercased unique ids (lowercasing here keeps dedup exact).
 */
export function parseReceivers(author: string): string[] {
  const seen = new Set<string>();
  for (const token of author.split(/[,;\s]+/)) {
    const uid = token.trim().toLowerCase();
    if (uid) seen.add(uid);
  }
  return [...seen];
}

const VALID_LEVELS: readonly NotificationLevel[] = ['info', 'success', 'warning', 'error'];

export interface GatewayMessage {
  title: string;
  body?: string;
  url?: string;
  level?: NotificationLevel;
}

function clip(value: string, limit?: number): string {
  return typeof limit === 'number' && limit > 0 && value.length > limit
    ? value.slice(0, limit)
    : value;
}

/** Render the channel template: first line → title, rest → body. */
export function buildGatewayMessage(
  context: NotificationContext,
  options: { template?: string | null; titleLimit?: number; bodyLimit?: number } = {}
): GatewayMessage {
  const source =
    options.template && options.template.trim() !== ''
      ? options.template
      : DEFAULT_GATEWAY_TEMPLATE;
  const rendered = renderTemplate(source, context);
  const [titleLine, ...rest] = rendered.split('\n');
  const title = clip(titleLine.trim(), options.titleLimit);
  const body = clip(rest.join('\n').trim(), options.bodyLimit);
  const url = /^https?:\/\//i.test(context.report_url) ? context.report_url : undefined;
  const level =
    context.level && VALID_LEVELS.includes(context.level) ? context.level : undefined;
  return {
    title,
    body: body || undefined,
    url,
    ...(level ? { level } : {}),
  };
}

interface BatchResponse {
  queued?: number;
  rejected?: { index: number; message: string }[];
}

export class GatewayChannel {
  constructor(
    private readonly channels: ChannelService,
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  /** Send the review notification derived from the context. */
  async send(channelId: number, context: NotificationContext): Promise<void> {
    const receivers = parseReceivers(context.author);
    if (receivers.length === 0) {
      throw new Error('推送收件人为空（未提供收件人账号）');
    }
    const channel = this.channels.get(channelId);
    const { apiUrl, headers, titleLimit, bodyLimit } = this.channels.gatewayConfig(channelId);
    const message = buildGatewayMessage(context, {
      template: channel.template,
      titleLimit,
      bodyLimit,
    });
    await this.deliver(apiUrl, headers, receivers, message);
  }

  private async deliver(
    apiUrl: string,
    headers: Record<string, string>,
    receivers: string[],
    message: GatewayMessage
  ): Promise<void> {
    if (!apiUrl) throw new Error('推送接口地址未配置');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const res = await this.fetchImpl(apiUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({
          items: receivers.map((receiverUid) => ({ receiverUid, ...message })),
        }),
        signal: controller.signal,
      });
      const bodyText = (await res.text().catch(() => '')).slice(0, 300);
      if (!res.ok) {
        throw new Error(`推送接口返回 HTTP ${res.status}${bodyText ? `：${bodyText}` : ''}`);
      }
      // Response fields are optional: only enforce the batch contract when
      // the gateway actually speaks it.
      let parsed: BatchResponse = {};
      try {
        parsed = JSON.parse(bodyText) as BatchResponse;
      } catch {
        // 2xx with an unparsable body — accept.
      }
      const rejected = parsed.rejected ?? [];
      if (rejected.length > 0) {
        const detail = rejected.map((r) => r.message).join('; ');
        throw new Error(`推送接口拒绝 ${rejected.length} 个收件人：${detail}`);
      }
      if (typeof parsed.queued === 'number' && parsed.queued === 0) {
        throw new Error('推送接口未接受任何消息');
      }
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        throw new Error('推送接口请求超时（15 秒）', { cause: err });
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
}

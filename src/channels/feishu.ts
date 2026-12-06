import type { JarvisConfig } from "../config.ts";
import type { JarvisOrchestrator } from "../core/orchestrator.ts";
import type { JarvisStore } from "../storage/db.ts";
import type { FeedbackSignal, ProactiveTraceRecord } from "../types.ts";
import { handleChannelInput } from "./commands.ts";
import type { ChannelAdapter, ChannelStatus } from "./types.ts";

/**
 * Feishu / Lark Standalone Personal Bot Adapter (Webhook mode).
 * Designed strictly for a dedicated personal bot isolated from work groups.
 * Handles:
 *  - URL verification challenge
 *  - im.message.receive_v1 (P2P text messages)
 *  - Interactive card action callbacks (accepted / dismissed / muted_category)
 */
export class FeishuChannelAdapter implements ChannelAdapter {
  public readonly name = "feishu" as const;
  private readonly config: JarvisConfig;
  private readonly store: JarvisStore;
  private readonly orchestrator: JarvisOrchestrator;
  private readonly allowlist: ReadonlySet<string>;
  private cachedToken = "";
  private tokenExpiresAt = 0;
  private lastError: string | null = null;
  private readonly seenEventIds = new Set<string>();

  constructor(config: JarvisConfig, store: JarvisStore, orchestrator: JarvisOrchestrator) {
    this.config = config;
    this.store = store;
    this.orchestrator = orchestrator;
    this.allowlist = new Set(config.feishuAllowedOpenIds);
  }

  public isEnabled(): boolean {
    return Boolean(this.config.feishuAppId && this.config.feishuAppSecret);
  }

  public getStatus(): ChannelStatus {
    return {
      name: this.name,
      enabled: this.isEnabled(),
      mode: "webhook",
      defaultTargetConfigured: Boolean(this.config.feishuDefaultOpenId),
      allowlistSize: this.allowlist.size,
      running: this.isEnabled(),
      lastError: this.lastError,
    };
  }

  public async start(): Promise<void> {
    // Webhook-driven; no background loop needed.
  }

  public async stop(): Promise<void> {
    // No background loop to tear down.
  }

  public isAllowed(openId: string): boolean {
    if (this.allowlist.size === 0) return true;
    return this.allowlist.has(openId);
  }

  public async handleWebhook(
    payload: Record<string, unknown>,
    sendOverrides?: {
      sendText?: (openId: string, text: string) => Promise<void>;
      sendCard?: (openId: string, trace: ProactiveTraceRecord) => Promise<void>;
    }
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    // 1. Feishu URL verification challenge
    if (payload.type === "url_verification" && typeof payload.challenge === "string") {
      return { status: 200, body: { challenge: payload.challenge } };
    }

    // Optional verification token check
    const header = (payload.header || {}) as Record<string, unknown>;
    const token = String(header.token || payload.token || "");
    if (this.config.feishuVerificationToken && token !== this.config.feishuVerificationToken) {
      return { status: 403, body: { ok: false, error: "Invalid verification token" } };
    }

    const doSendText = sendOverrides?.sendText ?? ((id, t) => this.sendText(id, t));
    const doSendCard = sendOverrides?.sendCard ?? ((id, tr) => this.sendProactiveCard(id, tr));

    // 2. Interactive card button feedback callback
    const action = payload.action as { value?: Record<string, unknown> } | undefined;
    if (action?.value && typeof action.value.traceId === "string" && typeof action.value.signal === "string") {
      const openId = String(payload.open_id || "");
      if (openId && !this.isAllowed(openId)) {
        return { status: 403, body: { ok: false, error: "Sender not in allowlist" } };
      }
      const traceId = action.value.traceId;
      const signal = action.value.signal as FeedbackSignal;
      const updated = this.store.recordFeedback(traceId, signal);
      const toastMsg = updated
        ? `已记录反馈(${signal})，${updated.category} 权重已调优`
        : "未找到对应 Trace";
      return {
        status: 200,
        body: {
          toast: { type: "success", content: toastMsg },
        },
      };
    }

    // 3. im.message.receive_v1 event
    const eventId = String(header.event_id || "");
    if (eventId) {
      if (this.seenEventIds.has(eventId)) {
        return { status: 200, body: { ok: true, deduplicated: true } };
      }
      this.seenEventIds.add(eventId);
      if (this.seenEventIds.size > 500) {
        this.seenEventIds.clear();
      }
    }

    const eventType = String(header.event_type || "");
    if (eventType !== "im.message.receive_v1") {
      return { status: 200, body: { ok: true, ignored: eventType || "unknown" } };
    }

    const event = (payload.event || {}) as Record<string, unknown>;
    const sender = (event.sender || {}) as { sender_id?: { open_id?: string } };
    const message = (event.message || {}) as {
      message_id?: string;
      chat_type?: string;
      message_type?: string;
      content?: string;
    };

    // Enforce P2P-only isolation so Jarvis never replies inside noisy work groups
    if (message.chat_type && message.chat_type !== "p2p") {
      return { status: 200, body: { ok: true, ignored: "non_p2p_chat" } };
    }

    const openId = sender.sender_id?.open_id || "";
    if (!openId || !this.isAllowed(openId)) {
      return { status: 200, body: { ok: true, blocked: "sender_not_allowed" } };
    }

    let text = "";
    if (message.content) {
      try {
        const parsed = JSON.parse(message.content) as { text?: string };
        text = String(parsed.text || "").trim();
      } catch {
        text = message.content.trim();
      }
    }
    if (!text) {
      return { status: 200, body: { ok: true, ignored: "empty_text" } };
    }

    this.store.enqueueMailbox(`fs_${message.message_id || Date.now()}`, "feishu", {
      openId,
      text,
    });

    const out = await handleChannelInput(text, this.config, this.store, this.orchestrator);
    if (out.proactiveCard) {
      await doSendCard(openId, out.proactiveCard);
    } else {
      await doSendText(openId, out.replyText);
    }

    return { status: 200, body: { ok: true, handled: true } };
  }

  public async sendText(openId: string, text: string): Promise<void> {
    const token = await this.getTenantAccessToken();
    const res = await fetch(
      `${this.config.feishuApiBase}/open-apis/im/v1/messages?receive_id_type=open_id`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          receive_id: openId,
          msg_type: "text",
          content: JSON.stringify({ text }),
        }),
      }
    );
    if (!res.ok) {
      this.lastError = `Feishu sendText HTTP ${res.status}`;
      throw new Error(this.lastError);
    }
  }

  public async sendProactiveCard(openId: string, trace: ProactiveTraceRecord): Promise<void> {
    const token = await this.getTenantAccessToken();
    const card = {
      config: { wide_screen_mode: true },
      header: {
        title: { tag: "plain_text", content: `Jarvis 轻触达 · ${trace.category}` },
        template: "wathet",
      },
      elements: [
        {
          tag: "markdown",
          content: `**${trace.title}**\n${trace.body}\n\n\`Net=${trace.score.netUtility} | mode=${trace.contextSnapshot.mode}\``,
        },
        {
          tag: "action",
          actions: [
            {
              tag: "button",
              text: { tag: "plain_text", content: "有帮助" },
              type: "primary",
              value: { traceId: trace.id, signal: "accepted" },
            },
            {
              tag: "button",
              text: { tag: "plain_text", content: "少推此类" },
              type: "default",
              value: { traceId: trace.id, signal: "dismissed" },
            },
            {
              tag: "button",
              text: { tag: "plain_text", content: "静音该类" },
              type: "danger",
              value: { traceId: trace.id, signal: "muted_category" },
            },
          ],
        },
      ],
    };

    const res = await fetch(
      `${this.config.feishuApiBase}/open-apis/im/v1/messages?receive_id_type=open_id`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          receive_id: openId,
          msg_type: "interactive",
          content: JSON.stringify(card),
        }),
      }
    );
    if (!res.ok) {
      this.lastError = `Feishu sendCard HTTP ${res.status}`;
      throw new Error(this.lastError);
    }
  }

  private async getTenantAccessToken(): Promise<string> {
    const now = Date.now();
    if (this.cachedToken && now < this.tokenExpiresAt) {
      return this.cachedToken;
    }
    const res = await fetch(
      `${this.config.feishuApiBase}/open-apis/auth/v3/tenant_access_token/internal`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          app_id: this.config.feishuAppId,
          app_secret: this.config.feishuAppSecret,
        }),
      }
    );
    if (!res.ok) {
      throw new Error(`Feishu auth HTTP ${res.status}`);
    }
    const data = (await res.json()) as {
      tenant_access_token?: string;
      expire?: number;
      msg?: string;
    };
    if (!data.tenant_access_token) {
      throw new Error(`Feishu auth failed: ${data.msg || "missing token"}`);
    }
    this.cachedToken = data.tenant_access_token;
    this.tokenExpiresAt = now + Math.max(60, (data.expire ?? 7200) - 300) * 1000;
    return this.cachedToken;
  }
}

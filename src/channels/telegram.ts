import type { JarvisConfig } from "../config.ts";
import type { JarvisOrchestrator } from "../core/orchestrator.ts";
import type { JarvisStore } from "../storage/db.ts";
import type { FeedbackSignal, ProactiveTraceRecord } from "../types.ts";
import { handleChannelInput } from "./commands.ts";
import type { ChannelAdapter, ChannelStatus } from "./types.ts";

export interface TelegramUpdate {
  update_id: number;
  message?: {
    message_id: number;
    text?: string;
    chat: { id: number };
    from?: { id: number; username?: string };
  };
  callback_query?: {
    id: string;
    data?: string;
    from: { id: number };
    message?: { chat: { id: number }; message_id: number };
  };
}

/**
 * Telegram Long-Polling Bot Adapter.
 * Zero public IP, zero HTTPS domain, zero tunnel required — works behind NAT/home Wi-Fi
 * while giving instant 5G mobile access on iPhone Telegram + inline feedback buttons.
 */
export class TelegramChannelAdapter implements ChannelAdapter {
  public readonly name = "telegram" as const;
  private readonly config: JarvisConfig;
  private readonly store: JarvisStore;
  private readonly orchestrator: JarvisOrchestrator;
  private readonly allowlist: ReadonlySet<string>;
  private running = false;
  private offset = 0;
  private lastError: string | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(config: JarvisConfig, store: JarvisStore, orchestrator: JarvisOrchestrator) {
    this.config = config;
    this.store = store;
    this.orchestrator = orchestrator;
    this.allowlist = new Set(config.telegramAllowedChatIds);
  }

  public isEnabled(): boolean {
    return Boolean(this.config.telegramBotToken);
  }

  public getStatus(): ChannelStatus {
    return {
      name: this.name,
      enabled: this.isEnabled(),
      mode: "long_polling",
      defaultTargetConfigured: Boolean(this.config.telegramDefaultChatId),
      allowlistSize: this.allowlist.size,
      running: this.running,
      lastError: this.lastError,
    };
  }

  public isAllowed(chatId: string): boolean {
    if (this.allowlist.size === 0) return true;
    return this.allowlist.has(chatId);
  }

  public async start(): Promise<void> {
    if (!this.isEnabled() || this.running) return;
    this.running = true;
    this.lastError = null;
    this.scheduleNextPoll(100);
  }

  public async stop(): Promise<void> {
    this.running = false;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private scheduleNextPoll(delayMs: number): void {
    if (!this.running) return;
    this.pollTimer = setTimeout(() => {
      void this.pollOnce();
    }, delayMs);
  }

  private async pollOnce(): Promise<void> {
    if (!this.running) return;
    try {
      const data = (await this.callApi("getUpdates", {
        offset: this.offset,
        timeout: 20,
        allowed_updates: ["message", "callback_query"],
      })) as { ok?: boolean; result?: TelegramUpdate[] };

      if (data.ok && Array.isArray(data.result)) {
        for (const update of data.result) {
          this.offset = Math.max(this.offset, update.update_id + 1);
          await this.processUpdate(update);
        }
      }
      this.lastError = null;
      this.scheduleNextPoll(200);
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.scheduleNextPoll(5000);
    }
  }

  /**
   * Exposed for unit testing without requiring a live Telegram network call.
   */
  public async processUpdate(
    update: TelegramUpdate,
    sendOverrides?: {
      sendText?: (chatId: string, text: string) => Promise<void>;
      sendCard?: (chatId: string, trace: ProactiveTraceRecord) => Promise<void>;
      answerCallback?: (callbackId: string, text: string) => Promise<void>;
    }
  ): Promise<{ handled: boolean; blocked?: boolean; reply?: string }> {
    const doSendText = sendOverrides?.sendText ?? ((c, t) => this.sendText(c, t));
    const doSendCard = sendOverrides?.sendCard ?? ((c, tr) => this.sendProactiveCard(c, tr));
    const doAnswerCb =
      sendOverrides?.answerCallback ??
      ((id, t) =>
        this.callApi("answerCallbackQuery", { callback_query_id: id, text: t }).then(() => undefined));

    // Handle inline feedback button clicks ("有帮助 / 少推此类 / 静音该类")
    if (update.callback_query?.data) {
      const chatId = String(update.callback_query.message?.chat.id || update.callback_query.from.id);
      if (!this.isAllowed(chatId)) {
        return { handled: false, blocked: true };
      }
      const parts = update.callback_query.data.split(":");
      if (parts.length === 3 && parts[0] === "fb") {
        const signal = parts[1] as FeedbackSignal;
        const traceId = parts[2];
        const updated = this.store.recordFeedback(traceId, signal);
        const ack = updated
          ? `已记录反馈(${signal})，${updated.category} 防打扰权重已更新`
          : "未找到对应 Trace";
        await doAnswerCb(update.callback_query.id, ack);
        await doSendText(chatId, `✓ ${ack}`);
        return { handled: true, reply: ack };
      }
      return { handled: false };
    }

    if (!update.message?.text) {
      return { handled: false };
    }

    const chatId = String(update.message.chat.id);
    if (!this.isAllowed(chatId)) {
      return { handled: false, blocked: true };
    }

    this.store.enqueueMailbox(`tg_${update.update_id}`, "telegram", {
      chatId,
      text: update.message.text,
    });

    const out = await handleChannelInput(
      update.message.text,
      this.config,
      this.store,
      this.orchestrator
    );

    if (out.proactiveCard) {
      await doSendCard(chatId, out.proactiveCard);
    } else {
      const suffix =
        this.allowlist.size === 0 && update.message.text.trim() === "/start"
          ? `\n\n🔒 安全提示：你的 chat_id 为 ${chatId}，建议写入 .env 的 TELEGRAM_ALLOWED_CHAT_IDS=${chatId} 锁定仅本人可用。`
          : "";
      await doSendText(chatId, `${out.replyText}${suffix}`);
    }

    return { handled: true, reply: out.replyText };
  }

  public async sendText(chatId: string, text: string): Promise<void> {
    await this.callApi("sendMessage", {
      chat_id: chatId,
      text,
    });
  }

  public async sendProactiveCard(chatId: string, trace: ProactiveTraceRecord): Promise<void> {
    const text = [
      `🔔 Jarvis 轻触达 · [${trace.category}]`,
      `${trace.title}`,
      trace.body ? `\n${trace.body}` : "",
      `\n(Net=${trace.score.netUtility} · mode=${trace.contextSnapshot.mode})`,
    ]
      .filter(Boolean)
      .join("\n");

    await this.callApi("sendMessage", {
      chat_id: chatId,
      text,
      reply_markup: {
        inline_keyboard: [
          [
            { text: "👍 有帮助", callback_data: `fb:accepted:${trace.id}` },
            { text: "👎 少推此类", callback_data: `fb:dismissed:${trace.id}` },
            { text: "🔇 静音该类", callback_data: `fb:muted_category:${trace.id}` },
          ],
        ],
      },
    });
  }

  private async callApi(method: string, body: Record<string, unknown>): Promise<unknown> {
    const base = this.config.telegramApiBase.replace(/\/+$/, "");
    const res = await fetch(`${base}/bot${this.config.telegramBotToken}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(`Telegram ${method} HTTP ${res.status}`);
    }
    return res.json();
  }
}

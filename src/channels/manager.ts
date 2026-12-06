import type { JarvisConfig } from "../config.ts";
import type { JarvisOrchestrator } from "../core/orchestrator.ts";
import type { JarvisStore } from "../storage/db.ts";
import type { ProactiveTraceRecord } from "../types.ts";
import { FeishuChannelAdapter } from "./feishu.ts";
import { TelegramChannelAdapter } from "./telegram.ts";
import type { ChannelStatus } from "./types.ts";

export class ChannelManager {
  public readonly telegram: TelegramChannelAdapter;
  public readonly feishu: FeishuChannelAdapter;
  private readonly config: JarvisConfig;

  constructor(config: JarvisConfig, store: JarvisStore, orchestrator: JarvisOrchestrator) {
    this.config = config;
    this.telegram = new TelegramChannelAdapter(config, store, orchestrator);
    this.feishu = new FeishuChannelAdapter(config, store, orchestrator);
  }

  public async startAll(): Promise<void> {
    if (this.telegram.isEnabled()) {
      await this.telegram.start();
    }
    if (this.feishu.isEnabled()) {
      await this.feishu.start();
    }
  }

  public async stopAll(): Promise<void> {
    await this.telegram.stop();
    await this.feishu.stop();
  }

  public getStatuses(): ChannelStatus[] {
    return [this.telegram.getStatus(), this.feishu.getStatus()];
  }

  /**
   * Dispatches a proactive card ONLY if AntiDisturbanceEngine explicitly decided `notify`.
   * Fail-closed guarantee: suppressed or deferred events never leave the local trace log.
   */
  public async dispatchIfAllowed(trace: ProactiveTraceRecord): Promise<{
    dispatchedTo: string[];
    errors: string[];
  }> {
    const dispatchedTo: string[] = [];
    const errors: string[] = [];

    if (trace.decision !== "notify") {
      return { dispatchedTo, errors };
    }

    if (this.telegram.isEnabled() && this.config.telegramDefaultChatId) {
      try {
        await this.telegram.sendProactiveCard(this.config.telegramDefaultChatId, trace);
        dispatchedTo.push("telegram");
      } catch (err) {
        errors.push(`telegram: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (this.feishu.isEnabled() && this.config.feishuDefaultOpenId) {
      try {
        await this.feishu.sendProactiveCard(this.config.feishuDefaultOpenId, trace);
        dispatchedTo.push("feishu");
      } catch (err) {
        errors.push(`feishu: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    return { dispatchedTo, errors };
  }
}

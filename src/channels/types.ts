import type { FeedbackSignal, ProactiveTraceRecord } from "../types.ts";

export type ChannelName = "telegram" | "feishu";

export interface InboundChannelMessage {
  channel: ChannelName;
  chatId: string;
  senderId: string;
  text: string;
  messageId: string;
  receivedAt: string;
}

export interface InboundChannelFeedback {
  channel: ChannelName;
  chatId: string;
  senderId: string;
  traceId: string;
  signal: FeedbackSignal;
}

export interface ChannelStatus {
  name: ChannelName;
  enabled: boolean;
  mode: "long_polling" | "webhook";
  defaultTargetConfigured: boolean;
  allowlistSize: number;
  running: boolean;
  lastError: string | null;
}

export interface ChannelAdapter {
  readonly name: ChannelName;
  isEnabled(): boolean;
  getStatus(): ChannelStatus;
  start(): Promise<void>;
  stop(): Promise<void>;
  sendText(chatId: string, text: string): Promise<void>;
  sendProactiveCard(chatId: string, trace: ProactiveTraceRecord): Promise<void>;
}

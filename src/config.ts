import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export interface JarvisConfig {
  port: number;
  host: string;
  dataDir: string;
  apiToken: string;
  llmProvider: "gemini" | "openai" | "anthropic" | "offline";
  geminiApiKey: string;
  geminiApiBase: string;
  geminiModel: string;
  geminiFastModel: string;
  geminiStoreInteractions: boolean;
  geminiUseDecisionApi: boolean;
  dailyTokenBudget: number;
  openaiApiKey: string;
  openaiBaseUrl: string;
  openaiModel: string;
  anthropicApiKey: string;
  anthropicModel: string;
  dailyInterruptionBudget: number;
  quietStartHour: number;
  quietEndHour: number;
  utilityThreshold: number;
  // In-Process Quiet Evening Scheduler (V1.1)
  schedulerEnabled: boolean;
  eveningDigestHour: number;
  eveningDigestMinute: number;
  // Mobile Chat Channel Adapters (V0.2)
  telegramBotToken: string;
  telegramApiBase: string;
  telegramAllowedChatIds: string[];
  telegramDefaultChatId: string;
  feishuAppId: string;
  feishuAppSecret: string;
  feishuApiBase: string;
  feishuVerificationToken: string;
  feishuAllowedOpenIds: string[];
  feishuDefaultOpenId: string;
}

function splitCsv(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function loadDotEnv(cwd: string): void {
  const envPath = path.join(cwd, ".env");
  if (!existsSync(envPath)) return;
  const lines = readFileSync(envPath, "utf8").split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

export function loadConfig(cwd = process.cwd()): JarvisConfig {
  loadDotEnv(cwd);
  const rawProvider = (process.env.JARVIS_LLM_PROVIDER || "").toLowerCase();
  const geminiApiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "";
  const llmProvider: JarvisConfig["llmProvider"] =
    rawProvider === "gemini" || rawProvider === "openai" || rawProvider === "anthropic" || rawProvider === "offline"
      ? rawProvider
      : geminiApiKey
        ? "gemini"
        : "offline";

  return {
    port: Number(process.env.PORT || 8787),
    host: process.env.HOST || "0.0.0.0",
    dataDir: path.resolve(cwd, process.env.JARVIS_DATA_DIR || "./data"),
    apiToken: process.env.JARVIS_API_TOKEN || "",
    llmProvider,
    geminiApiKey,
    geminiApiBase: (
      process.env.GEMINI_API_BASE || "https://generativelanguage.googleapis.com"
    ).replace(/\/+$/, ""),
    geminiModel: process.env.GEMINI_MODEL || "gemini-4-hydrogen",
    geminiFastModel: process.env.GEMINI_FAST_MODEL || "gemini-3.5-flash-lite",
    geminiStoreInteractions: process.env.GEMINI_STORE_INTERACTIONS === "true",
    geminiUseDecisionApi: process.env.GEMINI_USE_DECISION_API === "true",
    dailyTokenBudget: Number(process.env.JARVIS_DAILY_TOKEN_BUDGET || 120000),
    openaiApiKey: process.env.OPENAI_API_KEY || "",
    openaiBaseUrl: (process.env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, ""),
    openaiModel: process.env.OPENAI_MODEL || "gpt-4o-mini",
    anthropicApiKey: process.env.ANTHROPIC_API_KEY || "",
    anthropicModel: process.env.ANTHROPIC_MODEL || "claude-3-5-sonnet-latest",
    dailyInterruptionBudget: Number(process.env.JARVIS_DAILY_BUDGET || 5),
    quietStartHour: Number(process.env.JARVIS_QUIET_START_HOUR || 23),
    quietEndHour: Number(process.env.JARVIS_QUIET_END_HOUR || 8),
    utilityThreshold: Number(process.env.JARVIS_UTILITY_THRESHOLD || 0.22),
    schedulerEnabled: process.env.JARVIS_SCHEDULER_ENABLED !== "false",
    eveningDigestHour: Number(process.env.JARVIS_EVENING_DIGEST_HOUR || 21),
    eveningDigestMinute: Number(process.env.JARVIS_EVENING_DIGEST_MINUTE || 30),
    telegramBotToken: process.env.TELEGRAM_BOT_TOKEN || "",
    telegramApiBase: (process.env.TELEGRAM_API_BASE || "https://api.telegram.org").replace(/\/+$/, ""),
    telegramAllowedChatIds: splitCsv(process.env.TELEGRAM_ALLOWED_CHAT_IDS),
    telegramDefaultChatId: process.env.TELEGRAM_DEFAULT_CHAT_ID || "",
    feishuAppId: process.env.FEISHU_APP_ID || "",
    feishuAppSecret: process.env.FEISHU_APP_SECRET || "",
    feishuApiBase: (process.env.FEISHU_API_BASE || "https://open.feishu.cn").replace(/\/+$/, ""),
    feishuVerificationToken: process.env.FEISHU_VERIFICATION_TOKEN || "",
    feishuAllowedOpenIds: splitCsv(process.env.FEISHU_ALLOWED_OPEN_IDS),
    feishuDefaultOpenId: process.env.FEISHU_DEFAULT_OPEN_ID || "",
  };
}

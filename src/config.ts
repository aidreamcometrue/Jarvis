import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export interface JarvisConfig {
  port: number;
  host: string;
  dataDir: string;
  apiToken: string;
  llmProvider: "openai" | "anthropic" | "offline";
  openaiApiKey: string;
  openaiBaseUrl: string;
  openaiModel: string;
  anthropicApiKey: string;
  anthropicModel: string;
  dailyInterruptionBudget: number;
  quietStartHour: number;
  quietEndHour: number;
  utilityThreshold: number;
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
  const rawProvider = (process.env.JARVIS_LLM_PROVIDER || "offline").toLowerCase();
  const llmProvider: JarvisConfig["llmProvider"] =
    rawProvider === "openai" || rawProvider === "anthropic" ? rawProvider : "offline";

  return {
    port: Number(process.env.PORT || 8787),
    host: process.env.HOST || "0.0.0.0",
    dataDir: path.resolve(cwd, process.env.JARVIS_DATA_DIR || "./data"),
    apiToken: process.env.JARVIS_API_TOKEN || "",
    llmProvider,
    openaiApiKey: process.env.OPENAI_API_KEY || "",
    openaiBaseUrl: (process.env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, ""),
    openaiModel: process.env.OPENAI_MODEL || "gpt-4o-mini",
    anthropicApiKey: process.env.ANTHROPIC_API_KEY || "",
    anthropicModel: process.env.ANTHROPIC_MODEL || "claude-3-5-sonnet-latest",
    dailyInterruptionBudget: Number(process.env.JARVIS_DAILY_BUDGET || 5),
    quietStartHour: Number(process.env.JARVIS_QUIET_START_HOUR || 23),
    quietEndHour: Number(process.env.JARVIS_QUIET_END_HOUR || 8),
    utilityThreshold: Number(process.env.JARVIS_UTILITY_THRESHOLD || 0.22),
  };
}

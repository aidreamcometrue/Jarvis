import { randomUUID } from "node:crypto";
import type { JarvisConfig } from "../config.ts";
import type { JarvisStore } from "../storage/db.ts";
import type {
  FinOpsAttributionReport,
  FinOpsDecision,
  FinOpsUsageRecord,
  ModelTier,
  WorkerExecutionResult,
} from "../types.ts";

// Conservative USD-per-1M-token blended estimates for personal FinOps ledger visibility
const BLENDED_USD_PER_1M_TOKENS: Record<ModelTier, number> = {
  L0: 0,
  L1: 0.25,
  L2: 2.0,
};

export function estimateTokens(text: string): number {
  if (!text) return 0;
  // Rough CJK + Latin hybrid token estimator (~1 token per 2.2 chars)
  return Math.max(1, Math.ceil(text.length / 2.2));
}

/**
 * FinOps 3-Tier Cascade Router & Runaway Circuit Breaker (V0.6).
 *
 * Tiers:
 *  - L0 (0 tokens): Deterministic local rules (FocusGuard, BalanceCoach check-ins, Guardrails)
 *  - L1 (fast/cheap): `gemini-3.5-flash-lite` / `gpt-4o-mini` for diary, summaries, short replies
 *  - L2 (frontier): `gemini-4-hydrogen` / `gemini-4-neon` for complex planning & architecture trade-offs
 *
 * Safety & Cost Controls:
 *  - Daily token budget cap: >= 80% auto-downgrades L2 -> L1; >= 100% hard-falls back to L0
 *  - Loop & consecutive-error circuit breaker: 3 consecutive failures OR 3 identical repeated
 *    prompts within 60s trip the breaker and halt cloud token spend immediately.
 */
export class FinOpsRouter {
  private readonly config: JarvisConfig;
  private readonly store: JarvisStore;
  private readonly consecutiveErrors = new Map<string, number>();
  private recentPrompts: Array<{ text: string; atMs: number }> = [];

  constructor(config: JarvisConfig, store: JarvisStore) {
    this.config = config;
    this.store = store;
  }

  public recordFailure(routeKey: string): number {
    const next = (this.consecutiveErrors.get(routeKey) ?? 0) + 1;
    this.consecutiveErrors.set(routeKey, next);
    return next;
  }

  public recordSuccess(routeKey: string): void {
    this.consecutiveErrors.set(routeKey, 0);
  }

  public resetBreakers(): void {
    this.consecutiveErrors.clear();
    this.recentPrompts = [];
  }

  public route(
    userMessage: string,
    worker: WorkerExecutionResult["worker"],
    hasDeterministicWorkerReply: boolean,
    nowMs = Date.now()
  ): FinOpsDecision {
    const datePrefix = new Date(nowMs).toISOString().slice(0, 10);
    const dailyTokensUsed = this.store.getDailyTokenTotal(datePrefix);
    const dailyTokenBudget = Math.max(1000, this.config.dailyTokenBudget);

    // 1. Identical-prompt runaway loop detector (3 repeats in 60s)
    const normalized = userMessage.trim().toLowerCase();
    this.recentPrompts = this.recentPrompts.filter((p) => nowMs - p.atMs <= 60_000);
    this.recentPrompts.push({ text: normalized, atMs: nowMs });
    const repeatCount = this.recentPrompts.filter((p) => p.text === normalized).length;
    if (repeatCount >= 3) {
      return {
        tier: "L0",
        model: "deterministic-v1",
        downgradedFrom: "L2",
        circuitBroken: true,
        reason: `死循环熔断：60 秒内检测到相同请求重复 ${repeatCount} 次，已切回 L0 零成本模式。`,
        dailyTokensUsed,
        dailyTokenBudget,
      };
    }

    // 2. Consecutive provider/tool failure breaker (>= 3 errors)
    const errCount = this.consecutiveErrors.get(worker) ?? 0;
    if (errCount >= 3) {
      return {
        tier: "L0",
        model: "deterministic-v1",
        downgradedFrom: "L2",
        circuitBroken: true,
        reason: `连续报错熔断：${worker} 连续失败 ${errCount} 次，强制降级至 L0 防空转烧账单。`,
        dailyTokensUsed,
        dailyTokenBudget,
      };
    }

    // 3. Deterministic worker replies need 0 cloud LLM tokens
    if (hasDeterministicWorkerReply || this.config.llmProvider === "offline") {
      return {
        tier: "L0",
        model: "deterministic-v1",
        downgradedFrom: null,
        circuitBroken: false,
        reason: hasDeterministicWorkerReply
          ? `确定性 Worker(${worker}) 已产出准确结果，L0 零 Token 直出。`
          : "当前为本地离线模式，运行于 L0。",
        dailyTokensUsed,
        dailyTokenBudget,
      };
    }

    // 4. Determine ideal tier (L1 fast vs L2 frontier)
    const needsFrontier =
      userMessage.length >= 120 ||
      /(架构|权衡|方案|拆解|对比|深度分析|规划|复盘|trade-?off|architecture|design|plan)/i.test(
        userMessage
      );
    let targetTier: ModelTier = needsFrontier ? "L2" : "L1";
    let downgradedFrom: ModelTier | null = null;
    let reason = needsFrontier
      ? "复杂规划/深度分析请求，路由至 L2 旗舰模型。"
      : "轻量日常对话，路由至 L1 极速低成本模型。";

    // 5. Daily Token Budget Enforcement
    const usageRatio = dailyTokensUsed / dailyTokenBudget;
    if (usageRatio >= 1.0) {
      return {
        tier: "L0",
        model: "deterministic-v1",
        downgradedFrom: targetTier,
        circuitBroken: true,
        reason: `当日 Token 预算已满(${dailyTokensUsed}/${dailyTokenBudget})，硬熔断切回 L0 零费用模式。`,
        dailyTokensUsed,
        dailyTokenBudget,
      };
    }
    if (usageRatio >= 0.8 && targetTier === "L2") {
      downgradedFrom = "L2";
      targetTier = "L1";
      reason = `当日 Token 预算达 ${(usageRatio * 100).toFixed(0)}% 预警线，自动将 L2 降级至 L1 保预算。`;
    }

    const model = this.resolveModelForTier(targetTier);
    return {
      tier: targetTier,
      model,
      downgradedFrom,
      circuitBroken: false,
      reason,
      dailyTokensUsed,
      dailyTokenBudget,
    };
  }

  public logUsage(input: {
    decision: FinOpsDecision;
    provider: string;
    workerRoute: string;
    promptText: string;
    outputText: string;
  }): FinOpsUsageRecord {
    const inTok = input.decision.tier === "L0" ? 0 : estimateTokens(input.promptText);
    const outTok = input.decision.tier === "L0" ? 0 : estimateTokens(input.outputText);
    const rate = BLENDED_USD_PER_1M_TOKENS[input.decision.tier];
    const estimatedUsd = Number((((inTok + outTok) / 1_000_000) * rate).toFixed(6));

    const rec: FinOpsUsageRecord = {
      id: `fin_${randomUUID().slice(0, 10)}`,
      tier: input.decision.tier,
      provider: input.provider,
      model: input.decision.model,
      workerRoute: input.workerRoute,
      inputTokensEst: inTok,
      outputTokensEst: outTok,
      estimatedUsd,
      downgradedFrom: input.decision.downgradedFrom,
      circuitBroken: input.decision.circuitBroken,
      createdAt: new Date().toISOString(),
    };
    this.store.addFinOpsUsage(rec);
    return rec;
  }

  private resolveModelForTier(tier: ModelTier): string {
    if (tier === "L0") return "deterministic-v1";
    if (this.config.llmProvider === "gemini") {
      return tier === "L1" ? this.config.geminiFastModel : this.config.geminiModel;
    }
    if (this.config.llmProvider === "openai") {
      return this.config.openaiModel;
    }
    if (this.config.llmProvider === "anthropic") {
      return this.config.anthropicModel;
    }
    return "deterministic-v1";
  }
}

/**
 * Computes FinOps tier call shares, circuit-breaker counts, and estimated cost savings
 * relative to routing every turn to the L2 frontier model.
 */
export function computeFinOpsAttribution(
  store: JarvisStore,
  sinceIso = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString()
): FinOpsAttributionReport {
  const rows = store.listFinOpsUsageSince(sinceIso);
  const byTier = { L0: 0, L1: 0, L2: 0 };
  let downgradeCount = 0;
  let circuitBreakerCount = 0;
  let totalTokens = 0;
  let actualUsd = 0;
  let baselineAllL2Usd = 0;

  const L2_RATE = BLENDED_USD_PER_1M_TOKENS.L2;
  const L0_DEFLECTED_TOKENS_EST = 600;

  for (const r of rows) {
    if (r.tier === "L0" || r.tier === "L1" || r.tier === "L2") {
      byTier[r.tier] += 1;
    }
    if (r.downgradedFrom) downgradeCount += 1;
    if (r.circuitBroken) circuitBreakerCount += 1;

    const toks = r.inputTokensEst + r.outputTokensEst;
    totalTokens += toks;
    actualUsd += r.estimatedUsd;

    const baselineToks = r.tier === "L0" ? L0_DEFLECTED_TOKENS_EST : Math.max(toks, 1);
    baselineAllL2Usd += (baselineToks / 1_000_000) * L2_RATE;
  }

  const totalCalls = rows.length;
  const pct = (n: number) =>
    totalCalls > 0 ? Number(((n / totalCalls) * 100).toFixed(1)) : 0;

  const savedUsd = Math.max(0, baselineAllL2Usd - actualUsd);
  const savedPct =
    baselineAllL2Usd > 0 ? Number(((savedUsd / baselineAllL2Usd) * 100).toFixed(1)) : 0;

  return {
    sinceIso,
    totalCalls,
    byTier,
    tierSharePct: {
      L0: pct(byTier.L0),
      L1: pct(byTier.L1),
      L2: pct(byTier.L2),
    },
    downgradeCount,
    circuitBreakerCount,
    totalTokens,
    actualUsd: Number(actualUsd.toFixed(6)),
    baselineAllL2Usd: Number(baselineAllL2Usd.toFixed(6)),
    savedUsd: Number(savedUsd.toFixed(6)),
    savedPct,
  };
}

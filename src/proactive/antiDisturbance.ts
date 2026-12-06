import { randomUUID } from "node:crypto";
import type { JarvisConfig } from "../config.ts";
import type {
  DeviceActivityMode,
  DeviceContextSnapshot,
  ProactiveCandidate,
  ProactiveDecision,
  ProactiveTraceRecord,
  ScoreBreakdown,
} from "../types.ts";

const MODE_CONTEXT_LOAD: Record<DeviceActivityMode, number> = {
  idle: 0.04,
  commuting: 0.14,
  meeting: 0.45,
  deep_focus: 0.52,
  workout: 0.58,
  dating: 0.68,
  driving: 0.72,
  sleeping: 0.82,
};

const HARD_SILENCE_MODES: ReadonlySet<DeviceActivityMode> = new Set([
  "sleeping",
  "driving",
  "dating",
  "workout",
]);

function isQuietHour(hour: number, startHour: number, endHour: number): boolean {
  if (startHour === endHour) return false;
  if (startHour > endHour) {
    return hour >= startHour || hour < endHour;
  }
  return hour >= startHour && hour < endHour;
}

/**
 * AdTech-inspired Expected-Utility Anti-Disturbance Engine.
 *
 * Strictly decouples Stage 1 ("When to interrupt" — deterministic & auditable)
 * from Stage 2 ("What to say" — LLM/template synthesis), directly inspired by
 * ProAgentBench / PROEVENT ("The Benchmark is Silence") and Ads negative-feedback scoring.
 *
 * NetUtility = P(helpful) * Value(estimatedValue, urgency)
 *            - ContextLoadCost(deviceMode, focusMode, calendar)
 *            - FatigueCost(sentToday/budget, recentDismissals)
 *            - CategoryPenalty(online negative feedback)
 *            - QuietHourPenalty
 */
export class AntiDisturbanceEngine {
  private readonly config: JarvisConfig;

  constructor(config: JarvisConfig) {
    this.config = config;
  }

  public evaluate(
    candidate: ProactiveCandidate,
    context: DeviceContextSnapshot,
    categoryPenalty = 0
  ): ProactiveTraceRecord {
    const start = performance.now();

    const expectedValue = Number(
      (candidate.confidence * (0.55 * candidate.estimatedValue + 0.45 * candidate.urgency)).toFixed(4)
    );

    const isCriticalEmergency =
      (candidate.category === "health_safety" || candidate.category === "urgent_travel") &&
      candidate.urgency >= 0.88 &&
      candidate.requiresActionNow &&
      candidate.confidence >= 0.8;

    let hardGateBlocked: string | null = null;
    let decision: ProactiveDecision;
    let reason: string;

    const baseModeLoad = MODE_CONTEXT_LOAD[context.mode] ?? 0.2;
    const focusExtra = context.isFocusModeOn ? 0.16 : 0;
    const calExtra = context.inCalendarEvent ? 0.12 : 0;
    const contextLoadCost = Number(Math.min(0.95, baseModeLoad + focusExtra + calExtra).toFixed(4));

    const budgetRatio = context.notificationsSentToday / Math.max(1, this.config.dailyInterruptionBudget);
    const dismissalBackoff = Math.min(0.45, context.recentDismissals24h * 0.12);
    const fatigueCost = Number(Math.min(0.75, budgetRatio * 0.28 + dismissalBackoff).toFixed(4));

    const quiet = isQuietHour(context.localHour, this.config.quietStartHour, this.config.quietEndHour);
    const quietHourPenalty = quiet && !isCriticalEmergency ? 0.35 : 0;

    const boundedCategoryPenalty = Number(Math.max(0, Math.min(0.95, categoryPenalty)).toFixed(4));

    const netUtility = Number(
      (
        expectedValue -
        contextLoadCost -
        fatigueCost -
        boundedCategoryPenalty -
        quietHourPenalty
      ).toFixed(4)
    );

    // Fail-closed hard gates first
    if (candidate.category === "promo_noise") {
      hardGateBlocked = "promo_noise_blocked";
      decision = "suppress_silent";
      reason = "硬门禁拦截：促销/低信噪比噪音类默认静默，零打扰。";
    } else if (isCriticalEmergency) {
      decision = "notify";
      reason = `高危紧急放行：${candidate.category}（urgency=${candidate.urgency}），穿透 ${context.mode} 保护。`;
    } else if (boundedCategoryPenalty >= 0.45) {
      hardGateBlocked = "category_muted_by_feedback";
      decision = "suppress_silent";
      reason = `负反馈熔断：用户对该类别(${candidate.category})历史拒收/静音权重过高(${boundedCategoryPenalty})，自动静默。`;
    } else if (HARD_SILENCE_MODES.has(context.mode)) {
      hardGateBlocked = `hard_silence_mode:${context.mode}`;
      decision = expectedValue >= 0.42 ? "defer_to_digest" : "suppress_silent";
      reason = `场景硬保护(${context.mode})：非生命/行程紧急事项禁止打断，降级为${
        decision === "defer_to_digest" ? "日终简报" : "静默丢弃"
      }。`;
    } else if (context.notificationsSentToday >= this.config.dailyInterruptionBudget) {
      hardGateBlocked = "daily_budget_exhausted";
      decision = expectedValue >= 0.45 ? "defer_to_digest" : "suppress_silent";
      reason = `当日打扰预算已满(${context.notificationsSentToday}/${this.config.dailyInterruptionBudget})，转入日终汇总。`;
    } else if (netUtility >= this.config.utilityThreshold) {
      decision = "notify";
      reason = `效用达标放行：NetUtility(${netUtility}) >= 阈值(${this.config.utilityThreshold})，当前状态(${context.mode})允许轻触达。`;
    } else if (expectedValue >= 0.42) {
      decision = "defer_to_digest";
      reason = `克制延后：内容有价值(EV=${expectedValue})，但当前打扰代价偏高(Net=${netUtility})，暂存日终简报与日记。`;
    } else {
      decision = "suppress_silent";
      reason = `低净效用静默：NetUtility(${netUtility}) < 阈值，优先保护用户注意力。`;
    }

    const score: ScoreBreakdown = {
      expectedValue,
      contextLoadCost,
      fatigueCost,
      categoryPenalty: boundedCategoryPenalty,
      quietHourPenalty,
      netUtility,
      threshold: this.config.utilityThreshold,
      hardGateBlocked,
    };

    const latencyMs = Number((performance.now() - start).toFixed(3));
    return {
      id: `tr_${randomUUID().slice(0, 12)}`,
      candidateId: candidate.id,
      category: candidate.category,
      title: candidate.title,
      body: candidate.body,
      decision,
      reason,
      score,
      contextSnapshot: context,
      latencyMs,
      createdAt: candidate.createdAt ?? new Date().toISOString(),
    };
  }
}

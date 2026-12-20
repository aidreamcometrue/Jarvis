import type { JarvisConfig } from "../config.ts";
import { runThresholdSweep } from "../eval/benchmark.ts";
import type { JarvisStore } from "../storage/db.ts";
import type { JarvisViewCard, ThresholdCalibrationReport } from "../types.ts";

/**
 * Online-Offline Joint Utility Threshold Calibrator (V1.5).
 *
 * Bridges real user mobile feedback (`proactive_traces`) with the 50-scenario
 * offline Pareto frontier (`runThresholdSweep`):
 *  - Cold start (< 3 feedback points): recommends `keep` without overreacting to noise
 *  - High online annoyance (dismissalRate >= 0.40): proposes `+0.04` tightening,
 *    capped at the highest offline threshold preserving >= 94% True-Value Hit Rate
 *  - High acceptance (acceptRate >= 0.80 && dismissalRate <= 0.10): proposes `-0.02`
 *    loosening, strictly floored at the offline 0.0% FPIR safety boundary
 *  - Human-in-the-loop only: never mutates live policy automatically.
 */
export function calibrateUtilityThreshold(
  config: JarvisConfig,
  store: JarvisStore,
  nowMs = Date.now()
): ThresholdCalibrationReport {
  const currentThreshold = Number(config.utilityThreshold.toFixed(2));
  const sweep = runThresholdSweep();

  const zeroFpirPoints = sweep.points.filter(
    (p) => p.criticalMissCount === 0 && p.falsePositiveInterruptionRate === 0
  );
  const highHitPoints = sweep.points.filter(
    (p) => p.criticalMissCount === 0 && p.trueValueHitRate >= 0.94
  );

  const minZeroFpirThreshold =
    zeroFpirPoints.length > 0 ? zeroFpirPoints[0].threshold : 0.22;
  const maxHighHitThreshold =
    highHitPoints.length > 0
      ? highHitPoints[highHitPoints.length - 1].threshold
      : 0.48;

  const feedbackTraces = store
    .listProactiveTraces(200)
    .filter((t) => Boolean(t.feedback));

  const totalFeedback = feedbackTraces.length;
  const acceptedCount = feedbackTraces.filter((t) => t.feedback === "accepted").length;
  const negativeCount = feedbackTraces.filter(
    (t) => t.feedback === "dismissed" || t.feedback === "muted_category"
  ).length;
  const snoozedCount = feedbackTraces.filter((t) => t.feedback === "snoozed").length;

  const acceptRate =
    totalFeedback > 0 ? Number((acceptedCount / totalFeedback).toFixed(4)) : 0;
  const dismissalRate =
    totalFeedback > 0 ? Number((negativeCount / totalFeedback).toFixed(4)) : 0;

  let action: ThresholdCalibrationReport["action"] = "keep";
  let suggestedThreshold = currentThreshold;
  let reason = `当前阈值 ${currentThreshold.toFixed(2)} 处于离线安全区间 [${minZeroFpirThreshold.toFixed(2)}, ${maxHighHitThreshold.toFixed(2)}] 且线上反馈平稳，建议维持不变。`;

  if (totalFeedback < 3) {
    action = "keep";
    suggestedThreshold = currentThreshold;
    reason = `线上反馈样本不足（${totalFeedback}/3 条），维持当前阈值 ${currentThreshold.toFixed(2)}，待积累更多手机端点击后再标定。`;
  } else if (dismissalRate >= 0.4) {
    const tightened = Math.min(
      maxHighHitThreshold,
      Number((currentThreshold + 0.04).toFixed(2))
    );
    if (tightened > currentThreshold) {
      action = "tighten";
      suggestedThreshold = tightened;
      reason = `近期负反馈率偏高（${(dismissalRate * 100).toFixed(1)}% · ${negativeCount}/${totalFeedback}），建议将 JARVIS_UTILITY_THRESHOLD 上调至 ${tightened.toFixed(2)}（不超过离线高命中上界 ${maxHighHitThreshold.toFixed(2)}）。`;
    } else {
      action = "keep";
      suggestedThreshold = currentThreshold;
      reason = `近期负反馈率偏高（${(dismissalRate * 100).toFixed(1)}%），但当前阈值已触达离线高命中上界 ${maxHighHitThreshold.toFixed(2)}，建议优先使用按类别静音而非继续抬高全局阈值。`;
    }
  } else if (acceptRate >= 0.8 && dismissalRate <= 0.1) {
    const loosened = Math.max(
      minZeroFpirThreshold,
      Number((currentThreshold - 0.02).toFixed(2))
    );
    if (loosened < currentThreshold) {
      action = "loosen";
      suggestedThreshold = loosened;
      reason = `近期采纳率高且零打扰感（采纳 ${(acceptRate * 100).toFixed(1)}%），可适度放宽阈值至 ${loosened.toFixed(2)}（严守离线 0% FPIR 底线 ${minZeroFpirThreshold.toFixed(2)}）。`;
    } else {
      action = "keep";
      suggestedThreshold = currentThreshold;
      reason = `近期采纳率优异（${(acceptRate * 100).toFixed(1)}%），当前阈值 ${currentThreshold.toFixed(2)} 已贴近离线 0% FPIR 安全底线 ${minZeroFpirThreshold.toFixed(2)}，不建议继续下调以防误打扰反弹。`;
    }
  }

  const actionLabel =
    action === "tighten"
      ? `建议调紧 (${currentThreshold.toFixed(2)} → ${suggestedThreshold.toFixed(2)})`
      : action === "loosen"
        ? `建议轻放 (${currentThreshold.toFixed(2)} → ${suggestedThreshold.toFixed(2)})`
        : `建议维持 (${currentThreshold.toFixed(2)})`;

  const fallback = [
    `🎯 Jarvis 阈值在线标定建议：${actionLabel}`,
    `- 线上反馈：共 ${totalFeedback} 条（采纳 ${acceptedCount} / 拒收或静音 ${negativeCount} / 稍后 ${snoozedCount}）`,
    `- 离线安全窗：[${minZeroFpirThreshold.toFixed(2)} (0% FPIR 底线), ${maxHighHitThreshold.toFixed(2)} (≥94% 命中上界)]`,
    `- 判断：${reason}`,
  ].join("\n");

  const viewCard: JarvisViewCard = {
    id: `view_cal_${new Date(nowMs).toISOString().slice(0, 10)}`,
    title: `阈值标定建议 · ${actionLabel}`,
    fallback,
    items: [
      {
        type: "stat_grid",
        key: "cal_stats",
        stats: [
          { label: "当前阈值", value: currentThreshold.toFixed(2) },
          { label: "建议阈值", value: suggestedThreshold.toFixed(2) },
          { label: "采纳率", value: `${(acceptRate * 100).toFixed(0)}%` },
          { label: "负反馈率", value: `${(dismissalRate * 100).toFixed(0)}%` },
        ],
      },
      {
        type: "row",
        key: "cal_reason",
        title: "离线安全窗与人工确认说明",
        subtitle: reason,
      },
    ],
  };

  return {
    timestamp: new Date(nowMs).toISOString(),
    action,
    currentThreshold,
    suggestedThreshold,
    offlineSafeBounds: {
      minZeroFpirThreshold,
      maxHighHitThreshold,
    },
    onlineStats: {
      totalFeedback,
      acceptedCount,
      negativeCount,
      snoozedCount,
      acceptRate,
      dismissalRate,
    },
    reason,
    viewCard,
  };
}

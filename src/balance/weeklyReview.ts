import type { JarvisStore } from "../storage/db.ts";
import type { JarvisViewCard, WeeklyReviewReport } from "../types.ts";

/**
 * 7-Day Life × Work Balance, Anti-Disturbance & FinOps Weekly Review (V0.6).
 * Gives the user a calm weekly birds-eye summary on mobile without daily dashboard anxiety.
 */
export function buildWeeklyReview(
  store: JarvisStore,
  nowMs = Date.now()
): WeeklyReviewReport {
  const endDate = new Date(nowMs).toISOString().slice(0, 10);
  const startMs = nowMs - 6 * 24 * 3600 * 1000;
  const startDate = new Date(startMs).toISOString().slice(0, 10);
  const sinceIso = new Date(startMs).toISOString();

  const telemetries = store.getTelemetryRange(startDate, endDate);
  const traces = store.getTracesSince(sinceIso);
  const finops = store.getFinOpsSummarySince(sinceIso);

  const sleepVals = telemetries
    .map((t) => t.sleepHours)
    .filter((v): v is number => typeof v === "number");
  const avgSleepHours =
    sleepVals.length > 0
      ? Number((sleepVals.reduce((a, b) => a + b, 0) / sleepVals.length).toFixed(2))
      : null;

  const workoutDays = telemetries.filter((t) => t.workoutDone).length;
  const overworkDays = telemetries.filter(
    (t) => t.workHours >= 9.5 || t.meetingCount >= 6
  ).length;

  const totalNotified = traces.filter((t) => t.decision === "notify").length;
  const totalDeferred = traces.filter((t) => t.decision === "defer_to_digest").length;
  const totalSuppressedNoise = traces.filter((t) => t.decision === "suppress_silent").length;
  const feedbackAccepted = traces.filter((t) => t.feedback === "accepted").length;
  const feedbackDismissed = traces.filter(
    (t) => t.feedback === "dismissed" || t.feedback === "muted_category"
  ).length;

  const heldBackTotal = totalDeferred + totalSuppressedNoise;
  const headline =
    overworkDays >= 3
      ? `本周有 ${overworkDays} 天处于高负荷状态，下周需收紧非核心工作并优先保睡眠`
      : avgSleepHours !== null && avgSleepHours < 6.5
        ? `近 7 天平均睡眠 ${avgSleepHours}h 偏低，已建议继续启用过劳保护`
        : `近 7 天节奏稳健：替你拦下 ${heldBackTotal} 次潜在打扰，仅放行 ${totalNotified} 次高价值触达`;

  const sleepDisplay = avgSleepHours === null ? "未记录" : `${avgSleepHours} h`;
  const fallback = [
    `📊 Jarvis 7 日周度复盘 (${startDate} ~ ${endDate})`,
    `- 结论：${headline}`,
    `- 身体与负荷：均睡 ${sleepDisplay} | 训练 ${workoutDays} 天 | 过劳预警 ${overworkDays} 天`,
    `- 防打扰战绩：放行 ${totalNotified} 次 | 延后汇总 ${totalDeferred} 条 | 静默拦噪 ${totalSuppressedNoise} 条`,
    `- 用户反馈：采纳 ${feedbackAccepted} / 拒收或静音 ${feedbackDismissed}`,
    `- 7 日 FinOps：${finops.totalTokens} tokens (约 $${finops.estimatedUsd.toFixed(4)})`,
  ].join("\n");

  const viewCard: JarvisViewCard = {
    id: `view_weekly_${endDate}`,
    title: `7 日平衡复盘 (${startDate.slice(5)} ~ ${endDate.slice(5)})`,
    fallback,
    items: [
      {
        type: "stat_grid",
        key: "weekly_stats",
        stats: [
          { label: "均睡时长", value: sleepDisplay },
          { label: "训练天数", value: `${workoutDays} 天` },
          { label: "拦下打扰", value: `${heldBackTotal} 次` },
          { label: "7日估算费用", value: `$${finops.estimatedUsd.toFixed(4)}` },
        ],
      },
      {
        type: "markdown",
        key: "weekly_headline",
        text: headline,
      },
    ],
  };

  const markdown = [
    `# Jarvis 7-Day Weekly Review (${startDate} ~ ${endDate})`,
    "",
    `> ${headline}`,
    "",
    `- **身体与节奏**：记录 ${telemetries.length} 天｜平均睡眠 **${sleepDisplay}**｜完成训练 **${workoutDays}** 天｜高负荷过劳天 **${overworkDays}** 天`,
    `- **防打扰统计**：放行 **${totalNotified}** 次｜延后简报 **${totalDeferred}** 条｜静默拦噪 **${totalSuppressedNoise}** 条（采纳 ${feedbackAccepted} / 拒收 ${feedbackDismissed}）`,
    `- **FinOps 账本**：共调用 ${finops.calls} 次（L0:${finops.byTier.L0 ?? 0} / L1:${finops.byTier.L1 ?? 0} / L2:${finops.byTier.L2 ?? 0}），累计 **${finops.totalTokens}** tokens（约 **$${finops.estimatedUsd.toFixed(4)}**）`,
    "",
  ].join("\n");

  return {
    startDate,
    endDate,
    daysTracked: telemetries.length,
    avgSleepHours,
    workoutDays,
    overworkDays,
    totalNotified,
    totalDeferred,
    totalSuppressedNoise,
    feedbackAccepted,
    feedbackDismissed,
    totalTokens7d: finops.totalTokens,
    estimatedUsd7d: finops.estimatedUsd,
    headline,
    viewCard,
    markdown,
  };
}

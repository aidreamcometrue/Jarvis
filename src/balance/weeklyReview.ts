import { HerderEngine } from "../herder/herderEngine.ts";
import type { JarvisStore } from "../storage/db.ts";
import type {
  CumulativeFatigueAlert,
  JarvisViewCard,
  WeeklyReviewReport,
} from "../types.ts";

const ONE_DAY_MS = 86_400_000;

/**
 * Computes longest strictly consecutive calendar-day streak from YYYY-MM-DD strings.
 * Unlogged calendar gaps cleanly reset the streak so missing days never create false alerts.
 */
export function computeMaxConsecutiveDays(dates: string[]): number {
  const dayMsList = [...new Set(dates)]
    .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
    .map((d) => {
      const [y, m, day] = d.split("-").map(Number);
      return Date.UTC(y, m - 1, day);
    })
    .sort((a, b) => a - b);

  if (dayMsList.length === 0) return 0;

  let maxStreak = 1;
  let curStreak = 1;
  for (let i = 1; i < dayMsList.length; i += 1) {
    if (dayMsList[i] - dayMsList[i - 1] === ONE_DAY_MS) {
      curStreak += 1;
      if (curStreak > maxStreak) maxStreak = curStreak;
    } else {
      curStreak = 1;
    }
  }
  return maxStreak;
}

/**
 * 7-Day Life × Work Balance, Anti-Disturbance, Cumulative Fatigue & FinOps Weekly Review.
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
  const overworkTelemetries = telemetries.filter(
    (t) => t.workHours >= 9.0 || t.meetingCount >= 5
  );
  const overworkDays = telemetries.filter(
    (t) => t.workHours >= 9.5 || t.meetingCount >= 6
  ).length;

  const lowSleepDates = telemetries
    .filter((t) => typeof t.sleepHours === "number" && t.sleepHours < 6.0)
    .map((t) => t.date);
  const consecutiveLowSleepDays = computeMaxConsecutiveDays(lowSleepDates);
  const consecutiveOverworkDays = computeMaxConsecutiveDays(
    overworkTelemetries.map((t) => t.date)
  );

  let cumulativeFatigueAlert: CumulativeFatigueAlert = {
    active: false,
    level: "none",
    reason: "近 7 日未检出连续低睡眠或连续过劳累积模式。",
    recommendation: "保持当前作息与安静守护节奏即可。",
  };

  if (consecutiveLowSleepDays >= 2 || consecutiveOverworkDays >= 3) {
    const parts: string[] = [];
    if (consecutiveLowSleepDays >= 2) {
      parts.push(`连续 ${consecutiveLowSleepDays} 天睡眠 < 6h`);
    }
    if (consecutiveOverworkDays >= 3) {
      parts.push(`连续 ${consecutiveOverworkDays} 天高负荷工作`);
    }
    cumulativeFatigueAlert = {
      active: true,
      level: "high",
      reason: `累积倦怠高危预警：${parts.join(" + ")}`,
      recommendation: "强烈建议立刻延后所有非 P0 工作并预留 1 个完整恢复晚间，避免连续透支。",
    };
  } else if (overworkDays >= 2 || (avgSleepHours !== null && avgSleepHours < 6.5)) {
    cumulativeFatigueAlert = {
      active: true,
      level: "watch",
      reason: `轻度疲劳观察：高负荷 ${overworkDays} 天 / 均睡 ${avgSleepHours ?? "未记录"}h`,
      recommendation: "建议明晚开启专注/静音恢复窗口，控制非必要会议数量。",
    };
  }

  const totalNotified = traces.filter((t) => t.decision === "notify").length;
  const totalDeferred = traces.filter((t) => t.decision === "defer_to_digest").length;
  const totalSuppressedNoise = traces.filter((t) => t.decision === "suppress_silent").length;
  const feedbackAccepted = traces.filter((t) => t.feedback === "accepted").length;
  const feedbackDismissed = traces.filter(
    (t) => t.feedback === "dismissed" || t.feedback === "muted_category"
  ).length;

  const heldBackTotal = totalDeferred + totalSuppressedNoise;
  const herderMetrics = new HerderEngine(store).computeMetrics();
  const herderSummary = {
    trustMode: herderMetrics.trustMode,
    verifiedTasksCount: herderMetrics.verifiedTasksCount,
    tasksPerIntervention: herderMetrics.tasksPerIntervention,
    interruptionsSavedPct: herderMetrics.interruptionsSavedPct,
    suggestionAgreementRate: herderMetrics.suggestionAgreementRate,
    activeRulesCount: herderMetrics.activeRulesCount,
  };
  const agreeDisplay =
    herderSummary.suggestionAgreementRate === null
      ? "采样中"
      : `${(herderSummary.suggestionAgreementRate * 100).toFixed(0)}%`;

  const allSkills = store.listCrystallizedSkills(100, true);
  const archivedCount = allSkills.filter((s) => Boolean(s.archived)).length;
  const activeCount = allSkills.length - archivedCount;
  const totalReuseCount = allSkills.reduce((acc, s) => acc + s.reuseCount, 0);
  const totalSuccessCount = allSkills.reduce((acc, s) => acc + (s.successCount ?? 0), 0);
  const totalFailureCount = allSkills.reduce((acc, s) => acc + (s.failureCount ?? 0), 0);
  const degradedActiveCount = allSkills.filter(
    (s) =>
      !s.archived &&
      (s.failureCount ?? 0) >= 2 &&
      (s.failureCount ?? 0) > (s.successCount ?? 0)
  ).length;
  const skillSummary = {
    totalCount: allSkills.length,
    activeCount,
    archivedCount,
    totalReuseCount,
    totalSuccessCount,
    totalFailureCount,
    degradedActiveCount,
  };

  const headline =
    cumulativeFatigueAlert.level === "high"
      ? `${cumulativeFatigueAlert.reason}，建议优先恢复体力`
      : overworkDays >= 3
        ? `本周有 ${overworkDays} 天处于高负荷状态，下周需收紧非核心工作并优先保睡眠`
        : avgSleepHours !== null && avgSleepHours < 6.5
          ? `近 7 天平均睡眠 ${avgSleepHours}h 偏低，已建议继续启用过劳保护`
          : `近 7 天节奏稳健：替你拦下 ${heldBackTotal} 次潜在打扰，仅放行 ${totalNotified} 次高价值触达`;

  const sleepDisplay = avgSleepHours === null ? "未记录" : `${avgSleepHours} h`;
  const fallback = [
    `📊 Jarvis 7 日周度复盘 (${startDate} ~ ${endDate})`,
    `- 结论：${headline}`,
    `- 身体与负荷：均睡 ${sleepDisplay} | 训练 ${workoutDays} 天 | 连续低睡 ${consecutiveLowSleepDays} 天 | 连续高负荷 ${consecutiveOverworkDays} 天`,
    ...(cumulativeFatigueAlert.active
      ? [`- ⚠️ 累积疲劳(${cumulativeFatigueAlert.level.toUpperCase()})：${cumulativeFatigueAlert.recommendation}`]
      : []),
    `- 防打扰战绩：放行 ${totalNotified} 次 | 延后汇总 ${totalDeferred} 条 | 静默拦噪 ${totalSuppressedNoise} 条`,
    `- 用户反馈：采纳 ${feedbackAccepted} / 拒收或静音 ${feedbackDismissed}`,
    `- 主管协同（${herderSummary.trustMode}）：已验收 ${herderSummary.verifiedTasksCount} 项 | 单位介入产出 ${herderSummary.tasksPerIntervention} | 自动省打扰 ${herderSummary.interruptionsSavedPct}% | 建议一致率 ${agreeDisplay}`,
    `- Skill 资产质量：活跃 ${skillSummary.activeCount} / 归档 ${skillSummary.archivedCount} | 累计复用 ${skillSummary.totalReuseCount} 次（成功 ${skillSummary.totalSuccessCount} / 驳回 ${skillSummary.totalFailureCount}）`,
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
          { label: "连续低睡", value: `${consecutiveLowSleepDays} 天` },
          { label: "7日估算费用", value: `$${finops.estimatedUsd.toFixed(4)}` },
        ],
      },
      {
        type: "markdown",
        key: "weekly_headline",
        text: cumulativeFatigueAlert.active
          ? `${headline}\n\n**恢复建议**：${cumulativeFatigueAlert.recommendation}`
          : headline,
      },
    ],
  };

  const markdown = [
    `# Jarvis 7-Day Weekly Review (${startDate} ~ ${endDate})`,
    "",
    `> ${headline}`,
    "",
    `- **身体与节奏**：记录 ${telemetries.length} 天｜平均睡眠 **${sleepDisplay}**｜完成训练 **${workoutDays}** 天｜连续低睡眠 **${consecutiveLowSleepDays}** 天｜连续高负荷 **${consecutiveOverworkDays}** 天`,
    `- **累积疲劳预警**：\`${cumulativeFatigueAlert.level.toUpperCase()}\` — ${cumulativeFatigueAlert.reason}`,
    `- **防打扰统计**：放行 **${totalNotified}** 次｜延后简报 **${totalDeferred}** 条｜静默拦噪 **${totalSuppressedNoise}** 条（采纳 ${feedbackAccepted} / 拒收 ${feedbackDismissed}）`,
    `- **主管协同北极星**：模式 \`${herderSummary.trustMode}\`｜已验收任务 **${herderSummary.verifiedTasksCount}**｜单位介入有效产出 **${herderSummary.tasksPerIntervention}**｜自动省打扰 **${herderSummary.interruptionsSavedPct}%**｜建议一致率 **${agreeDisplay}**`,
    `- **Skill 复利与质量**：活跃 **${skillSummary.activeCount}** / 已归档 **${skillSummary.archivedCount}**（待减法退化 ${skillSummary.degradedActiveCount}）｜累计复用 **${skillSummary.totalReuseCount}** 次（成功 ${skillSummary.totalSuccessCount} / 驳回 ${skillSummary.totalFailureCount}）`,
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
    consecutiveLowSleepDays,
    consecutiveOverworkDays,
    cumulativeFatigueAlert,
    totalNotified,
    totalDeferred,
    totalSuppressedNoise,
    feedbackAccepted,
    feedbackDismissed,
    totalTokens7d: finops.totalTokens,
    estimatedUsd7d: finops.estimatedUsd,
    herderSummary,
    skillSummary,
    headline,
    viewCard,
    markdown,
  };
}

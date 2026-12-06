import type { BalanceSnapshot, JarvisViewCard, PendingAsk } from "../types.ts";

/**
 * Structured Mobile View Card Builder (Persona `persona-view` + mandatory `fallback` pattern).
 * Every card fits cleanly on one phone screen and always carries a plain-text `fallback`
 * for non-rich channels (Telegram text, SMS, watch, logs).
 */
export function buildBalanceViewCard(snap: BalanceSnapshot): JarvisViewCard {
  const workRatio = Number((snap.workLoadScore / 100).toFixed(2));
  const fallback = [
    `[生活×工作平衡 · ${snap.mode}] ${snap.headline}`,
    `工作负荷 ${snap.workLoadScore}/100 | 生活活力 ${snap.lifeVitalityScore}/100 | 过劳熔断=${snap.burnoutBrakeActive ? "ON" : "OFF"}`,
    snap.guidance,
  ].join("\n");

  return {
    id: `view_balance_${snap.date}`,
    title: `生活 × 工作平衡 (${snap.mode})`,
    fallback,
    items: [
      {
        type: "stat_grid",
        key: "balance_stats",
        stats: [
          { label: "工作负荷", value: `${snap.workLoadScore}/100` },
          { label: "生活活力", value: `${snap.lifeVitalityScore}/100` },
          { label: "待推工作 P0", value: String(snap.openCounts.workP0) },
          { label: "生活待办", value: String(snap.openCounts.lifeTotal) },
        ],
      },
      {
        type: "progress",
        key: "work_load_bar",
        label: snap.burnoutBrakeActive ? "过劳保护已触发" : "今日负荷水位",
        ratio: workRatio,
        detail: snap.guidance,
      },
    ],
  };
}

export function buildPendingAskViewCard(ask: PendingAsk): JarvisViewCard {
  const fallback = [
    `[待你确认 · 不阻塞当前对话] ${ask.question}`,
    ask.contextSummary ? `背景：${ask.contextSummary}` : "",
    `可选项：${ask.options.map((o) => `${o.id}(${o.label})`).join(" / ")}`,
  ]
    .filter(Boolean)
    .join("\n");

  return {
    id: `view_${ask.id}`,
    title: "需你拍板（非阻塞卡片）",
    fallback,
    items: [
      { type: "markdown", text: `**${ask.question}**\n${ask.contextSummary}` },
      ...ask.options.map((opt) => ({
        type: "row" as const,
        key: `opt_${opt.id}`,
        title: opt.label,
        subtitle: opt.description,
        action: {
          id: `${ask.id}_${opt.id}`,
          label: opt.label,
          endpoint: `/api/asks/${ask.id}/resolve`,
          payload: { selectedOptionId: opt.id },
        },
      })),
    ],
  };
}

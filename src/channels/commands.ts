import type { JarvisConfig } from "../config.ts";
import type { JarvisOrchestrator } from "../core/orchestrator.ts";
import { runSilenceBenchmark } from "../eval/benchmark.ts";
import type { JarvisStore } from "../storage/db.ts";
import type { DeviceActivityMode, ProactiveTraceRecord } from "../types.ts";

const MODE_ALIAS: Record<string, { mode: DeviceActivityMode; label: string }> = {
  idle: { mode: "idle", label: "空闲 · 可轻触达" },
  focus: { mode: "deep_focus", label: "深度专注 · 防打扰" },
  deep_focus: { mode: "deep_focus", label: "深度专注 · 防打扰" },
  workout: { mode: "workout", label: "健身训练 · 零打扰" },
  driving: { mode: "driving", label: "驾驶中 · 仅急事穿透" },
  dating: { mode: "dating", label: "约会在场 · 零打扰" },
  meeting: { mode: "meeting", label: "会议中 · 防打扰" },
  commuting: { mode: "commuting", label: "通勤中 · 低成本" },
  sleep: { mode: "sleeping", label: "睡眠 · 仅紧急穿透" },
  sleeping: { mode: "sleeping", label: "睡眠 · 仅紧急穿透" },
};

export interface CommandOutput {
  replyText: string;
  proactiveCard?: ProactiveTraceRecord;
}

/**
 * Shared mobile slash-command router for both Telegram & Feishu Bots.
 * Keeps all mobile chat channels 100% consistent with Single Front-Door Persona.
 */
export async function handleChannelInput(
  text: string,
  config: JarvisConfig,
  store: JarvisStore,
  orchestrator: JarvisOrchestrator
): Promise<CommandOutput> {
  const trimmed = text.trim();
  if (!trimmed) {
    return { replyText: "收到空消息，可直接发文字或输入 /help 查看快捷指令。" };
  }

  if (trimmed === "/start" || trimmed === "/help") {
    return {
      replyText: [
        "你好，我是 Jarvis（Single Front-Door Persona）。",
        "直接发任何文字即可对话；也支持以下手机端快捷指令：",
        "",
        "/mode <idle|focus|workout|driving|dating|sleep> — 切换设备防打扰模式",
        "/status — 查看当前状态、今日打扰预算与类别惩罚权重",
        "/diary — 立即生成并阅读今日 Persona 日记",
        "/profile — 查看动态衰减用户画像",
        "/bench — 实跑 24 场景防打扰 Silence Benchmark",
        "/test_push — 触发一次真实主动触达门控测试（放行则带反馈按钮）",
      ].join("\n"),
    };
  }

  if (trimmed.startsWith("/mode")) {
    const arg = trimmed.split(/\s+/)[1]?.toLowerCase() || "";
    const mapped = MODE_ALIAS[arg];
    if (!mapped) {
      return {
        replyText:
          "用法：/mode <idle|focus|workout|driving|dating|meeting|commuting|sleep>",
      };
    }
    const prev = store.getDeviceContext();
    store.setDeviceContext({
      ...prev,
      mode: mapped.mode,
      isFocusModeOn: mapped.mode !== "idle" && mapped.mode !== "commuting",
      inCalendarEvent: mapped.mode === "meeting",
      updatedAt: new Date().toISOString(),
    });
    return { replyText: `已切换设备保护模式为：${mapped.label}` };
  }

  if (trimmed === "/status") {
    const ctx = store.getDeviceContext();
    const penalties = store.getAllCategoryPenalties();
    const penLines = Object.entries(penalties).map(
      ([cat, p]) => `  - ${cat}: penalty=${p.penalty} (采纳 ${p.acceptCount} / 拒收 ${p.dismissCount})`
    );
    return {
      replyText: [
        `当前模式：${ctx.mode} (Focus=${ctx.isFocusModeOn ? "ON" : "OFF"})`,
        `今日已打扰：${ctx.notificationsSentToday} / ${config.dailyInterruptionBudget}`,
        `24h 负反馈次数：${ctx.recentDismissals24h}`,
        `静默时段：${config.quietStartHour}:00 - ${config.quietEndHour}:00`,
        penLines.length > 0 ? `类别负反馈权重：\n${penLines.join("\n")}` : "类别负反馈权重：暂无",
      ].join("\n"),
    };
  }

  if (trimmed === "/diary") {
    const entry = orchestrator.getMemoryEngine().writeDailyDiary();
    return {
      replyText: [
        `📓 Jarvis Persona Diary (${entry.date} · ${entry.moodTone})`,
        "",
        entry.summary,
        "",
        `明日微调：${entry.tomorrowAdjustment}`,
      ].join("\n"),
    };
  }

  if (trimmed === "/profile") {
    const facts = orchestrator.getMemoryEngine().getRankedProfile().slice(0, 8);
    if (facts.length === 0) {
      return { replyText: "当前暂无活跃用户画像，可发「记住：...」写入。" };
    }
    const lines = facts.map(
      (f) =>
        `- [${f.category}] ${f.factKey}: ${f.factValue} (w=${(
          f.effectiveWeight ?? f.baseWeight
        ).toFixed(2)})`
    );
    return { replyText: `动态衰减画像（按权重排序）：\n${lines.join("\n")}` };
  }

  if (trimmed === "/bench") {
    const r = runSilenceBenchmark();
    return {
      replyText: [
        `Silence Benchmark (${r.totalCases} 场景实测)`,
        `- Exact Match: ${(r.exactMatchAccuracy * 100).toFixed(1)}%`,
        `- 误打扰率 FPIR: ${(r.falsePositiveInterruptionRate * 100).toFixed(1)}%`,
        `- 沉默准确率: ${(r.silenceAccuracy * 100).toFixed(1)}%`,
        `- 高价值命中率: ${(r.trueValueHitRate * 100).toFixed(1)}%`,
        `- 紧急漏报: ${r.criticalMissCount} | P95: ${r.p95LatencyMs.toFixed(3)} ms`,
      ].join("\n"),
    };
  }

  if (trimmed === "/test_push") {
    const trace = orchestrator.evaluateProactiveEvent({
      id: `test_${Date.now()}`,
      category: "financial_due",
      title: "测试轻触达：信用卡账单今日到期确认",
      body: "这是防打扰引擎实时评估结果，点击下方按钮可训练你的偏好权重。",
      urgency: 0.85,
      estimatedValue: 0.9,
      confidence: 0.94,
      requiresActionNow: true,
    });

    if (trace.decision === "notify") {
      return {
        replyText: `门控放行（NetUtility=${trace.score.netUtility}），已下发交互反馈卡片：`,
        proactiveCard: trace,
      };
    }
    return {
      replyText: `门控已拦截（${trace.decision}）：${trace.reason}\n(Net=${trace.score.netUtility}, mode=${trace.contextSnapshot.mode})`,
    };
  }

  // Regular free-text conversation -> Single Front-Door Persona
  const result = await orchestrator.handleUserMessage(trimmed);
  return {
    replyText: `${result.assistantMessage.content}\n\n[worker: ${result.workerResult.worker}]`,
  };
}

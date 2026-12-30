import { buildWeeklyReview } from "../balance/weeklyReview.ts";
import type { JarvisConfig } from "../config.ts";
import type { JarvisOrchestrator } from "../core/orchestrator.ts";
import { runSilenceBenchmark, runThresholdSweep } from "../eval/benchmark.ts";
import { diffLatestSnapshots } from "../eval/diffReport.ts";
import { buildSystemHealthReport } from "../eval/healthReport.ts";
import { scanSessionWatchdog } from "../herder/liveRunner.ts";
import { computeFinOpsAttribution } from "../llm/finopsRouter.ts";
import { buildEveningDigest } from "../proactive/digest.ts";
import { calibrateUtilityThreshold } from "../proactive/thresholdCalibrator.ts";
import { runRuntimeConformance } from "../runtime/conformance.ts";
import { runDoctorDiagnostics } from "../runtime/doctor.ts";
import { evaluateSecurityPosture } from "../runtime/securityPosture.ts";
import type { JarvisStore } from "../storage/db.ts";
import { writePortableBackupSnapshot } from "../storage/exporter.ts";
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
        "/balance — 查看今日生活×工作平衡与过劳保护态",
        "/focus — 只看当下最该推进的 1 件高杠杆事（不堆清单）",
        "/add <work|life> [P0|P1|P2] <标题> — 快速记录工作或生活承诺",
        "/done <id前缀> — 标记承诺完成",
        "/job <重任务标题> — 异步拉起带断点续传与独立验收的后台重任务",
        "/jobs — 查看后台重任务断点进度与 Verifier 证据状态",
        "/board — 查看个人主管（Herder）多 Agent 看板、信任阶梯与单位介入效率",
        "/herd <codex|claude|agy|pi|jarvis> <任务> — 派发任务给本地智能体并走独立审批管道",
        "/steer <hs_id> <插话要求> — 全双工实时插话改向（不中断重启）",
        "/session <hs_id> — 查看单任务的完整审批溯源、插话时间线与交付产物预览",
        "/crystallize <hs_id|job_id> — 将已验收任务防污染沉淀为可复用 Markdown Skill",
        "/trust <observe|assist|auto> — 切换信任阶梯（观察 / 规则辅助 / 自动低危）",
        "/handoff — 生成跨端一句接续简报（Super Input → Mini Output）",
        "/watchdog — 扫描主管看板挂起超时或反复插话卡死会话（0 Token）",
        "/finops — 查看近 7 日 L0/L1/L2 分层路由占比与省钱归因",
        "/prune — 减法体检：识别过期记忆、僵尸待办、高频静音规则与退化 Skill（不删红线边界）",
        "/skills — 查看已从验收通过重任务沉淀的复用 Skill",
        "/match <任务描述> — 检索可复用的同域已验收 Skill 模板",
        "/checkin sleep=7.5 work=8 meetings=2 workout=yes — 同步今日体征",
        "/status — 查看当前状态、今日打扰预算与类别惩罚权重",
        "/diary — 立即生成并阅读今日 Persona 日记",
        "/digest — 查看今日白天延后汇总的晚间简报",
        "/weekly — 查看近 7 日生活×工作与 FinOps 周度复盘",
        "/profile — 查看动态衰减用户画像",
        "/bench — 实跑 50 场景防打扰 Silence Benchmark",
        "/sweep — 扫描多组效用阈值，输出 FPIR vs 高价值命中率 Pareto 权衡表",
        "/calibrate — 联合线上负反馈与离线安全窗，输出个性化阈值调参建议",
        "/security — 一键自检运行态安全姿态（白名单 / 鉴权口令 / 备份新鲜度，零密钥输出）",
        "/report — 导出 V2.7 端到端健康与评测总卡（含 50 项铁律 + 50 场景 + FinOps）",
        "/diff — 对比最新两份历史评测基线快照，自动检出 FPIR / 延迟 / 铁律退化",
        "/doctor — 运行 6 项一键环境与运行态自检（Node / SQLite / 目录 / 安全 / 零误打扰门禁）",
        "/scheduler — 查看晚间静默调度器窗口与近期自动整合记录",
        "/backup — 生成脱敏 SHA-256 个人记忆可移植 JSON 备份快照",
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

  if (trimmed === "/balance" || trimmed === "/focus") {
    const snap = orchestrator.getBalanceEngine().computeBalanceSnapshot();
    const lines = [
      `⚖️ 生活×工作平衡 (${snap.mode})`,
      `- 工作负荷：${snap.workLoadScore}/100 | 生活活力：${snap.lifeVitalityScore}/100`,
      `- 过劳保护：${snap.burnoutBrakeActive ? "已激活（冻结非 P0 工作）" : "未触发"}`,
      `- 待办概况：工作 ${snap.openCounts.workTotal}（P0: ${snap.openCounts.workP0}） / 生活 ${snap.openCounts.lifeTotal}`,
      "",
      `判断：${snap.headline}`,
      `建议：${snap.guidance}`,
    ];
    if (snap.topFocusCommitment) {
      lines.push(
        `\n唯一推荐聚焦：[${snap.topFocusCommitment.domain} ${snap.topFocusCommitment.priority}] ${snap.topFocusCommitment.title} (${snap.topFocusCommitment.id})`
      );
    }
    return { replyText: lines.join("\n") };
  }

  if (trimmed.startsWith("/add ")) {
    const m = trimmed.match(/^\/add\s+(work|life)\s+(?:(P0|P1|P2)\s+)?(.+)$/i);
    if (!m) {
      return { replyText: "用法：/add <work|life> [P0|P1|P2] <事项标题>" };
    }
    const item = orchestrator.getBalanceEngine().addCommitment({
      domain: m[1].toLowerCase() as "work" | "life",
      priority: (m[2]?.toUpperCase() as "P0" | "P1" | "P2") || "P1",
      title: m[3].trim(),
    });
    return {
      replyText: `已加入${item.domain === "work" ? "工作" : "生活"}账本 (${item.priority} · ${item.id})：${item.title}\n最小起手步：${item.nextMicroStep}`,
    };
  }

  if (trimmed.startsWith("/done ")) {
    const prefix = trimmed.slice(6).trim();
    const updated = store.updateCommitmentStatus(prefix, "done");
    if (!updated) {
      return { replyText: `未找到以 ${prefix} 开头的承诺 ID。` };
    }
    return { replyText: `✓ 已标记完成：[${updated.domain} ${updated.priority}] ${updated.title}` };
  }

  if (trimmed.startsWith("/checkin")) {
    const patch: Record<string, unknown> = {};
    const sleep = trimmed.match(/sleep=(\d+(?:\.\d+)?)/i);
    const work = trimmed.match(/work=(\d+(?:\.\d+)?)/i);
    const meetings = trimmed.match(/meetings=(\d+)/i);
    const workout = trimmed.match(/workout=(yes|true|1|no|false|0)/i);
    if (sleep) patch.sleepHours = Number(sleep[1]);
    if (work) patch.workHours = Number(work[1]);
    if (meetings) patch.meetingCount = Number(meetings[1]);
    if (workout) patch.workoutDone = /^(yes|true|1)$/i.test(workout[1]);

    if (Object.keys(patch).length === 0) {
      return { replyText: "用法：/checkin sleep=7.5 work=8 meetings=2 workout=yes" };
    }
    orchestrator.getBalanceEngine().updateTelemetry(patch);
    const snap = orchestrator.getBalanceEngine().computeBalanceSnapshot();
    return {
      replyText: `体征已更新。\n状态：${snap.headline}\n建议：${snap.guidance}`,
    };
  }

  if (trimmed === "/jobs") {
    const list = store.listBackgroundJobs(8);
    if (list.length === 0) {
      return { replyText: "当前无后台重任务（可用 /job <标题> 异步拉起）。" };
    }
    return {
      replyText:
        "后台重任务（Checkpointing & Actor-Verifier）：\n" +
        list
          .map(
            (j) =>
              `- [${j.status}] ${j.title} (${j.currentStepIndex}/${j.steps.length} 步 · ${j.id})`
          )
          .join("\n"),
    };
  }

  if (trimmed.startsWith("/job ")) {
    const title = trimmed.slice(5).trim();
    if (!title) return { replyText: "用法：/job <重任务标题>" };
    const { job, pendingAsk, matchedSkill } = orchestrator.getJobRunner().createAndRun({ title });
    const reuseHint = matchedSkill ? `（自动复用 Skill: ${matchedSkill.skill.slug}）` : "";
    return {
      replyText:
        job.status === "suspended_approval"
          ? `后台重任务 ${job.id}${reuseHint} 已落盘前 ${job.currentStepIndex}/${job.steps.length} 步，停在外部写断点（待拍板卡 ${pendingAsk?.id}），批准后自动断点续跑。`
          : `后台重任务 ${job.id}${reuseHint} 已完成并通过独立 Verifier 核验（${job.status}）。`,
    };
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

  if (trimmed === "/digest") {
    const digest = buildEveningDigest(store);
    return { replyText: digest.viewCard.fallback };
  }

  if (trimmed === "/weekly") {
    const weekly = buildWeeklyReview(store);
    return { replyText: weekly.viewCard.fallback };
  }

  if (trimmed === "/prune") {
    const report = orchestrator.getSubtractionCurator().audit();
    return { replyText: report.viewCard.fallback };
  }

  if (trimmed === "/skills") {
    const list = store.listCrystallizedSkills(10);
    if (list.length === 0) {
      return { replyText: "当前暂无已沉淀的复用 Skill（重任务通过 Verifier 验收后可一键沉淀）。" };
    }
    return {
      replyText:
        `已沉淀复用 Skill（${list.length} 项）：\n` +
        list
          .map(
            (s) =>
              `- [${s.domain}] ${s.title} (${s.slug} · 复用 ${s.reuseCount} 次 · 来源 ${s.sourceJobId})`
          )
          .join("\n"),
    };
  }

  if (trimmed.startsWith("/match ")) {
    const raw = trimmed.slice(7).trim();
    const isLife = /^life\s+/i.test(raw);
    const query = isLife ? raw.replace(/^life\s+/i, "").trim() : raw;
    const domain = isLife ? "life" : "work";
    const m = orchestrator.getJobRunner().getSkillMatcher().match({ query, domain });
    if (!m) {
      return { replyText: `未在 ${domain} 域命中可复用的已验收 Skill（查询：${query}）。` };
    }
    return {
      replyText: `${m.reason}\n命中词元：${m.matchedTokens.join(" / ")}\n历史复用次数：${m.skill.reuseCount}`,
    };
  }

  if (trimmed === "/concerns") {
    const list = store.listConcerns(true);
    if (list.length === 0) {
      return { replyText: "当前无进行中的安静关注项（可直接说「帮我盯着...」登记）。" };
    }
    return {
      replyText:
        "安静关注项（push=asked，有确切进展才打扰）：\n" +
        list.map((c) => `- [${c.domain}] ${c.title} (${c.id})`).join("\n"),
    };
  }

  if (trimmed === "/conformance") {
    const r = await runRuntimeConformance();
    return {
      replyText: [
        `Runtime Conformance (${r.passed}/${r.total} 通过)`,
        ...r.checks.map((c) => `${c.pass ? "✔" : "✘"} [${c.id}] ${c.name}`),
      ].join("\n"),
    };
  }

  if (trimmed === "/report") {
    const conf = await runRuntimeConformance();
    const report = buildSystemHealthReport(store, orchestrator, {
      conformance: { passed: conf.passed, total: conf.total, failed: conf.failed },
      dailyTokenBudget: config.dailyTokenBudget,
      writeMarkdownSnapshot: false,
    });
    return { replyText: report.viewCard.fallback };
  }

  if (trimmed === "/scheduler") {
    const hh = String(config.eveningDigestHour).padStart(2, "0");
    const mm = String(config.eveningDigestMinute).padStart(2, "0");
    const runs = store.listSchedulerRuns(5);
    const lines = [
      `🌙 晚间静默调度器：${config.schedulerEnabled ? "已开启" : "已关闭"}（窗口 ${hh}:${mm} - ${config.quietStartHour}:00）`,
      runs.length === 0
        ? "暂无自动整合记录（空日静默归档，绝不无效推送）。"
        : runs.map((r) => `- [${r.status}] ${r.runKey}: ${r.summary}`).join("\n"),
    ];
    return { replyText: lines.join("\n") };
  }

  if (trimmed === "/backup") {
    const { bundle, filePath } = writePortableBackupSnapshot(config, store, "personal_private");
    return {
      replyText: [
        `💾 已导出脱敏可移植个人备份（${bundle.schemaVersion}）`,
        `- 条目：画像 ${bundle.counts.activeFacts} · 日记 ${bundle.counts.diaries} · 承诺 ${bundle.counts.commitments} · Skill ${bundle.counts.skills}`,
        `- 校验 SHA-256：${bundle.integritySha256.slice(0, 16)}…`,
        `- 文件路径：${filePath}（已物理剥离全部密钥）`,
      ].join("\n"),
    };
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

  if (trimmed === "/sweep") {
    const s = runThresholdSweep();
    return {
      replyText: [
        `📊 防打扰阈值灵敏度 Pareto 扫描（${s.totalCases} 场景 · 推荐阈值 ${s.recommendedThreshold.toFixed(2)}）`,
        ...s.points.map(
          (p) =>
            `- th=${p.threshold.toFixed(2)}${p.isRecommended ? " ★" : ""}: Exact ${(p.exactMatchAccuracy * 100).toFixed(1)}% | Hit ${(p.trueValueHitRate * 100).toFixed(1)}% | FPIR ${(p.falsePositiveInterruptionRate * 100).toFixed(1)}% | 放/延/静=${p.notifyCount}/${p.deferCount}/${p.suppressCount}`
        ),
      ].join("\n"),
    };
  }

  if (trimmed === "/calibrate") {
    const cal = calibrateUtilityThreshold(config, store);
    return { replyText: cal.viewCard.fallback };
  }

  if (trimmed === "/security") {
    const posture = evaluateSecurityPosture(config, store);
    return { replyText: posture.viewCard.fallback };
  }

  if (trimmed === "/diff") {
    const diff = diffLatestSnapshots(store.dataDir);
    return { replyText: diff.viewCard.fallback };
  }

  if (trimmed === "/doctor") {
    const doc = runDoctorDiagnostics(config, store);
    return { replyText: doc.viewCard.fallback };
  }

  if (trimmed === "/board") {
    const h = orchestrator.getHerderEngine();
    const m = h.computeMetrics();
    const sessions = store.listHerderSessions(6);
    const pending = store.listApprovalItems(5, true);
    return {
      replyText: [
        `🧭 个人主管看板（模式 ${m.trustMode} · 验收任务 ${m.verifiedTasksCount} · 单位介入产出 ${m.tasksPerIntervention}）`,
        `- 自动省打扰：${m.interruptionsSavedPct}%（${m.autoHandledCount}/${m.totalEvaluatedApprovals}）| 建议一致率：${m.suggestionAgreementRate === null ? "采样中" : `${(m.suggestionAgreementRate * 100).toFixed(1)}%`}`,
        `- 待拍板审批：${pending.length} 项 | 生效规则：${m.activeRulesCount} 条`,
        ...(sessions.length === 0
          ? ["- 当前看板为空（可用 /herd codex <任务> 派发）"]
          : sessions.map(
              (s) =>
                `- [${s.status}] ${s.agentKind} · ${s.title} (${s.id}${s.steeredCount > 0 ? ` · 插话${s.steeredCount}次` : ""})`
            )),
      ].join("\n"),
    };
  }

  if (trimmed === "/handoff") {
    const brief = orchestrator
      .getHerderEngine()
      .buildCrossDeviceHandoff(orchestrator.getBalanceEngine());
    return { replyText: brief.viewCard.fallback };
  }

  if (trimmed === "/watchdog") {
    const alerts = scanSessionWatchdog(store.listHerderSessions(50));
    if (alerts.length === 0) {
      return { replyText: "🐕 Watchdog 巡检正常：当前无挂起超时或死循环插话会话。" };
    }
    return {
      replyText:
        `🐕 Watchdog 发现 ${alerts.length} 项异常会话：\n` +
        alerts
          .map((a) => `- [${a.kind}] ${a.agentKind} · ${a.title} (${a.sessionId}): ${a.detail}`)
          .join("\n"),
    };
  }

  if (trimmed === "/finops") {
    const attr = computeFinOpsAttribution(store);
    return {
      replyText: [
        `💰 FinOps 7 日省钱归因（共 ${attr.totalCalls} 次调用）`,
        `- 分层占比：L0 ${attr.tierSharePct.L0}% (${attr.byTier.L0}) · L1 ${attr.tierSharePct.L1}% (${attr.byTier.L1}) · L2 ${attr.tierSharePct.L2}% (${attr.byTier.L2})`,
        `- 自动降级：${attr.downgradeCount} 次 | 熔断保护：${attr.circuitBreakerCount} 次`,
        `- 实际费用：$${attr.actualUsd.toFixed(4)} vs 全量 L2 基线 $${attr.baselineAllL2Usd.toFixed(4)}（节省 ${attr.savedPct}%）`,
      ].join("\n"),
    };
  }

  if (trimmed.startsWith("/trust ")) {
    const raw = trimmed.slice(7).trim().toLowerCase();
    if (raw !== "observe" && raw !== "assist" && raw !== "auto") {
      return { replyText: "用法：/trust <observe|assist|auto>" };
    }
    orchestrator.getHerderEngine().setTrustMode(raw);
    return {
      replyText: `已切换主管信任阶梯为：${raw}（硬安全护栏在任何模式下均强制人工确认）。`,
    };
  }

  if (trimmed.startsWith("/herd ")) {
    const m = trimmed.match(/^\/herd\s+(codex|claude|agy|antigravity|pi|jarvis)\s+(.+)$/i);
    if (!m) {
      return { replyText: "用法：/herd <codex|claude|agy|pi|jarvis> <任务描述>" };
    }
    const raw = m[1].toLowerCase();
    const agentKind =
      raw === "codex"
        ? "codex"
        : raw === "claude"
          ? "claude_code"
          : raw === "agy" || raw === "antigravity"
            ? "antigravity"
            : raw === "pi"
              ? "pi"
              : "jarvis_local";
    const { session } = orchestrator.getHerderEngine().dispatchSession({
      agentKind,
      title: m[2].trim(),
    });
    return { replyText: `已派发 ${session.id} (${session.agentKind})：${session.summary}` };
  }

  if (trimmed.startsWith("/steer ")) {
    const m = trimmed.match(/^\/steer\s+(hs_[a-z0-9-]+)\s+(.+)$/i);
    if (!m) {
      return { replyText: "用法：/steer <hs_id> <实时插话纠偏指令>" };
    }
    try {
      const s = orchestrator.getHerderEngine().steerSession(m[1], m[2], "bot");
      return { replyText: `✓ 全双工插话已同步至 ${s.id}：${s.summary}` };
    } catch (e) {
      return { replyText: `插话失败：${e instanceof Error ? e.message : String(e)}` };
    }
  }

  if (trimmed.startsWith("/session ")) {
    const sid = trimmed.slice(9).trim();
    const detail = orchestrator.getHerderEngine().getSessionDetail(sid);
    if (!detail) {
      return { replyText: `未找到主管任务会话：${sid}` };
    }
    const s = detail.session;
    return {
      replyText: [
        `🔎 任务时间线 · ${s.title} (${s.id} · ${s.agentKind} · ${s.status})`,
        `- 审批记录：${detail.approvals.length} 条 | 实时插话：${s.steerLog.length} 条 | 验收：${s.verified ? "✅" : "待完成"}`,
        ...detail.approvals.map(
          (a) =>
            `  • [${a.status}] ${a.redactedCommand} (${a.finalSource ?? a.suggestedSource}: ${a.finalAction ?? a.suggestedAction})`
        ),
        ...s.steerLog.map((e, i) => `  • 插话#${i + 1} [${e.sourceDevice}]: ${e.instruction}`),
      ].join("\n"),
    };
  }

  if (trimmed.startsWith("/crystallize ")) {
    const targetId = trimmed.slice(13).trim();
    try {
      const skill = targetId.startsWith("hs_")
        ? orchestrator.getSkillCrystallizer().crystallizeFromHerderSession(targetId)
        : orchestrator.getSkillCrystallizer().crystallizeFromJob(targetId);
      return {
        replyText: `✨ 已通过防污染验收入库并沉淀 Skill：${skill.title} (${skill.slug}.md · ${skill.stepsSummary.length} 步)`,
      };
    } catch (e) {
      return {
        replyText: `沉淀被门控拒绝：${e instanceof Error ? e.message : String(e)}`,
      };
    }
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

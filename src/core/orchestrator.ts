import { randomUUID } from "node:crypto";
import { LifeWorkBalanceEngine } from "../balance/lifeWorkEngine.ts";
import type { JarvisConfig } from "../config.ts";
import { LLMProvider } from "../llm/provider.ts";
import { DiaryMemoryEngine } from "../memory/diaryMemory.ts";
import { AntiDisturbanceEngine } from "../proactive/antiDisturbance.ts";
import type { JarvisStore } from "../storage/db.ts";
import type {
  ChatMessage,
  DeviceActivityMode,
  DeviceContextSnapshot,
  ProactiveCandidate,
  ProactiveTraceRecord,
  WorkerExecutionResult,
} from "../types.ts";

const PERSONA_SYSTEM_PROMPT = `You are Jarvis, a restrained, sharp, low-noise personal AI companion.
Principles:
1. Single Front-Door Persona: Never expose noisy multi-agent chatter to the user; absorb internal worker results into one calm, concise voice.
2. Respect Attention: Prefer silence or concise bullet points over verbosity.
3. Honest Boundaries: Never fabricate verified actions or hide failures.`;

/**
 * Single Front-Door Persona + Invisible Multi-Worker Orchestrator.
 *
 * User talks ONLY to Jarvis. Behind the scenes, lightweight deterministic routing
 * delegates to specialist workers (FocusGuard, MemoryCurator, BriefingSynth, TaskPlanner)
 * with fail-closed write approval boundaries.
 */
export class JarvisOrchestrator {
  private readonly store: JarvisStore;
  private readonly memory: DiaryMemoryEngine;
  private readonly balance: LifeWorkBalanceEngine;
  private readonly antiDisturbance: AntiDisturbanceEngine;
  private readonly llm: LLMProvider;
  private readonly activeLeases = new Set<string>();

  constructor(config: JarvisConfig, store: JarvisStore) {
    this.store = store;
    this.memory = new DiaryMemoryEngine(store);
    this.balance = new LifeWorkBalanceEngine(store);
    this.antiDisturbance = new AntiDisturbanceEngine(config);
    this.llm = new LLMProvider(config);
  }

  public getMemoryEngine(): DiaryMemoryEngine {
    return this.memory;
  }

  public getBalanceEngine(): LifeWorkBalanceEngine {
    return this.balance;
  }

  public getAntiDisturbanceEngine(): AntiDisturbanceEngine {
    return this.antiDisturbance;
  }

  public getLLMProvider(): LLMProvider {
    return this.llm;
  }

  public async handleUserMessage(text: string): Promise<{
    userMessage: ChatMessage;
    assistantMessage: ChatMessage;
    workerResult: WorkerExecutionResult;
    context: DeviceContextSnapshot;
  }> {
    const leaseKey = "chat_turn";
    if (this.activeLeases.has(leaseKey)) {
      throw new Error("Atomic lease busy: another turn is currently executing.");
    }
    this.activeLeases.add(leaseKey);

    try {
      const nowIso = new Date().toISOString();
      const userMessage: ChatMessage = {
        id: `msg_${randomUUID().slice(0, 10)}`,
        role: "user",
        content: text.trim(),
        createdAt: nowIso,
      };
      this.store.addMessage(userMessage);

      // Update last interaction freshness in device context
      const ctx = this.store.getDeviceContext();
      ctx.lastUserReplyMinutesAgo = 0;
      ctx.updatedAt = nowIso;
      this.store.setDeviceContext(ctx);

      // Silent internal routing (invisible multi-worker execution)
      const workerResult = this.routeAndRunSilentWorker(text.trim(), ctx);

      // Persist extracted user facts non-destructively
      if (workerResult.extractedFacts) {
        for (const ef of workerResult.extractedFacts) {
          this.memory.recordFact({
            factKey: ef.factKey,
            factValue: ef.factValue,
            category: ef.category,
            halfLifeDays: ef.halfLifeDays,
            source: `worker:${workerResult.worker}`,
          });
        }
      }

      const rankedProfile = this.memory.getRankedProfile();
      const history = this.store.getRecentMessages(12);
      const llmRes = await this.llm.generate({
        systemPrompt: PERSONA_SYSTEM_PROMPT,
        history,
        userMessage: text.trim(),
        activeFacts: rankedProfile,
        workerContext: workerResult.summary,
      });

      const assistantMessage: ChatMessage = {
        id: `msg_${randomUUID().slice(0, 10)}`,
        role: "assistant",
        content: llmRes.content,
        workerRoute: workerResult.worker,
        createdAt: new Date().toISOString(),
      };
      this.store.addMessage(assistantMessage);

      return {
        userMessage,
        assistantMessage,
        workerResult,
        context: this.store.getDeviceContext(),
      };
    } finally {
      this.activeLeases.delete(leaseKey);
    }
  }

  public evaluateProactiveEvent(
    candidate: ProactiveCandidate,
    overrideContext?: Partial<DeviceContextSnapshot>
  ): ProactiveTraceRecord {
    const baseCtx = this.store.getDeviceContext();
    const ctx: DeviceContextSnapshot = {
      ...baseCtx,
      ...overrideContext,
      updatedAt: new Date().toISOString(),
    };
    const penaltyInfo = this.store.getCategoryPenalty(candidate.category);
    const trace = this.antiDisturbance.evaluate(candidate, ctx, penaltyInfo.penalty);
    this.store.addProactiveTrace(trace);
    return trace;
  }

  private routeAndRunSilentWorker(
    text: string,
    ctx: DeviceContextSnapshot
  ): WorkerExecutionResult {
    const lower = text.toLowerCase();

    // 1. FocusGuard Worker: detect activity mode switches from natural language
    const modeMatch = this.detectModeSwitch(text);
    if (modeMatch) {
      const updated: DeviceContextSnapshot = {
        ...ctx,
        mode: modeMatch.mode,
        isFocusModeOn:
          modeMatch.mode === "deep_focus" ||
          modeMatch.mode === "workout" ||
          modeMatch.mode === "driving" ||
          modeMatch.mode === "dating" ||
          modeMatch.mode === "sleeping",
        source: "pwa",
        updatedAt: new Date().toISOString(),
      };
      this.store.setDeviceContext(updated);
      return {
        worker: "FocusGuard",
        summary: `已切换设备保护模式为「${modeMatch.label}」。非生命/行程紧急提醒将全部静默拦截并沉入日终简报，等你空下来再看。`,
      };
    }

    // 2. BalanceCoach Worker: detect life/work telemetry, commitment capture, or balance check
    const balanceResult = this.tryHandleBalanceIntent(text);
    if (balanceResult) {
      return balanceResult;
    }

    // 3. BriefingSynth Worker: diary or digest request
    if (/(日记|diary|复盘|简报|digest|今天拦了|今天帮)/i.test(text)) {
      const entry = this.memory.writeDailyDiary();
      return {
        worker: "BriefingSynth",
        summary: `已为你整理今日 Persona 日记（${entry.date} · ${entry.moodTone}）：\n\n${entry.summary}\n\n**明日策略微调**：${entry.tomorrowAdjustment}\n\n（完整 Markdown 日记已同步到「日记」页，随时可审阅修改。）`,
      };
    }

    // 3. MemoryCurator Worker: explicit preference / boundary / remember statement
    if (/(记住|别再|不要打扰|偏好|喜欢|我习惯|remember|prefer|mute)/i.test(text)) {
      const isBoundary = /(别再|不要|禁止|静音|mute|don't)/i.test(text);
      const factKey = isBoundary ? "user_boundary" : "user_preference";
      return {
        worker: "MemoryCurator",
        summary: `明白，我已将这条${isBoundary ? "边界红线" : "偏好"}写入可审计画像（带指数衰减与版本历史），后续主动触达会自动遵守。`,
        extractedFacts: [
          {
            factKey: `${factKey}_${Date.now().toString().slice(-4)}`,
            factValue: text.replace(/^(请)?(记住|帮我记一下)[：:，,\s]*/, "").trim(),
            category: isBoundary ? "boundary" : "preference",
            halfLifeDays: isBoundary ? 180 : 45,
          },
        ],
      };
    }

    // 4. TaskPlanner Worker: fail-closed external action guard
    if (/(发送邮件|下单|转账|支付|发消息给|删除|send email|purchase|pay|delete)/i.test(lower)) {
      return {
        worker: "TaskPlanner",
        summary: `检测到高风险外部写操作意图。遵循 Fail-Closed 安全原则，我不会擅自执行外部支付、发信或删除动作；已为你准备好待确认草稿，需你在手机端明确点击批准后才会放行。`,
        requiresApproval: true,
        approvalAction: text.slice(0, 80),
      };
    }

    // 5. DirectPersona: lightweight response without unnecessary worker overhead
    return {
      worker: "DirectPersona",
      summary: "",
    };
  }

  private tryHandleBalanceIntent(text: string): WorkerExecutionResult | null {
    // Capture sleep hours (e.g. "昨晚睡了5.5小时" / "睡了7小时")
    const sleepMatch = text.match(/睡[了觉]?\s*(\d+(?:\.\d+)?)\s*(小时|h|H)/);
    const workMatch = text.match(/(?:工作|加班|忙)[了]?\s*(\d+(?:\.\d+)?)\s*(小时|h|H)/);
    const meetingMatch = text.match(/开了\s*(\d+)\s*(?:个|场)?会/);
    const workoutDone = /(健身完成|练完了|训练完成|打卡成功|跑完了)/.test(text);

    if (sleepMatch || workMatch || meetingMatch || workoutDone) {
      const patch: Record<string, unknown> = {};
      if (sleepMatch) patch.sleepHours = Number(sleepMatch[1]);
      if (workMatch) patch.workHours = Number(workMatch[1]);
      if (meetingMatch) patch.meetingCount = Number(meetingMatch[1]);
      if (workoutDone) {
        patch.workoutDone = true;
        patch.presenceMinutes = 55;
      }
      this.balance.updateTelemetry(patch);
      const snap = this.balance.computeBalanceSnapshot();
      return {
        worker: "BalanceCoach",
        summary: `已更新今日生活×工作体征。\n\n**当前态**：${snap.headline}\n**建议**：${snap.guidance}`,
      };
    }

    // Capture quick commitment (e.g. "加一个工作P0：完成方案评审" / "生活待办：周六体检")
    const addMatch = text.match(
      /^(?:新增|加一个|添加)?\s*(工作|生活)\s*(P0|P1|P2)?\s*(?:待办|任务|承诺)?[：:\s]+(.+)$/i
    );
    if (addMatch) {
      const domain = addMatch[1] === "工作" ? "work" : "life";
      const priority = (addMatch[2]?.toUpperCase() as "P0" | "P1" | "P2") || "P1";
      const title = addMatch[3].trim();
      const item = this.balance.addCommitment({ domain, priority, title });
      return {
        worker: "BalanceCoach",
        summary: `已收入${domain === "work" ? "工作" : "生活"}账本（${item.priority} · ${item.id}）：「${item.title}」。\n最小起手步：${item.nextMicroStep}\n（严格分域隔离，且 24h 内最多轻推 1 次，不催命。）`,
      };
    }

    // Check balance / next focus
    if (/(平衡|今天最该做|推进什么|现在干嘛|工作负荷|过劳)/i.test(text)) {
      const snap = this.balance.computeBalanceSnapshot();
      return {
        worker: "BalanceCoach",
        summary: [
          `📊 今日生活×工作平衡（${snap.mode}）`,
          `- 工作负荷分：${snap.workLoadScore}/100 | 生活活力分：${snap.lifeVitalityScore}/100`,
          `- 判断：${snap.headline}`,
          `- 行动建议：${snap.guidance}`,
        ].join("\n"),
      };
    }

    return null;
  }

  private detectModeSwitch(
    text: string
  ): { mode: DeviceActivityMode; label: string } | null {
    if (/(去健身|开始训练|撸铁|跑步|workout)/i.test(text)) {
      return { mode: "workout", label: "训练专注（免打扰）" };
    }
    if (/(开车|驾驶|上高架|driving)/i.test(text)) {
      return { mode: "driving", label: "驾驶安全（仅急事穿透）" };
    }
    if (/(约会|看展|吃饭别打扰|dating)/i.test(text)) {
      return { mode: "dating", label: "在场陪伴（零打扰）" };
    }
    if (/(睡觉|晚安|休息了|sleep)/i.test(text)) {
      return { mode: "sleeping", label: "睡眠静音（仅紧急穿透）" };
    }
    if (/(专注|写代码|深度工作|deep focus)/i.test(text)) {
      return { mode: "deep_focus", label: "深度专注（防打扰）" };
    }
    if (/(开会|进会|meeting)/i.test(text)) {
      return { mode: "meeting", label: "会议中（仅紧急提醒）" };
    }
    if (/(忙完了|空闲|解除静音|恢复提醒|idle)/i.test(text)) {
      return { mode: "idle", label: "空闲可用" };
    }
    return null;
  }
}

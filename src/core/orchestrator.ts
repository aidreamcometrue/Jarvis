import { randomUUID } from "node:crypto";
import { LifeWorkBalanceEngine } from "../balance/lifeWorkEngine.ts";
import type { JarvisConfig } from "../config.ts";
import { HerderEngine } from "../herder/herderEngine.ts";
import { BackgroundJobRunner } from "../jobs/backgroundRunner.ts";
import { FinOpsRouter } from "../llm/finopsRouter.ts";
import { LLMProvider } from "../llm/provider.ts";
import { DiaryMemoryEngine } from "../memory/diaryMemory.ts";
import { SubtractionCurator } from "../memory/subtractionCurator.ts";
import { AntiDisturbanceEngine } from "../proactive/antiDisturbance.ts";
import { calibrateUtilityThreshold } from "../proactive/thresholdCalibrator.ts";
import { evaluateSecurityPosture } from "../runtime/securityPosture.ts";
import { SkillCrystallizer } from "../skills/crystallizer.ts";
import type { JarvisStore } from "../storage/db.ts";
import type {
  ChatMessage,
  ContextDeltaSnapshot,
  DeviceActivityMode,
  DeviceContextSnapshot,
  FinOpsDecision,
  PendingAsk,
  ProactiveCandidate,
  ProactiveTraceRecord,
  WatchConcern,
  WorkerExecutionResult,
} from "../types.ts";
import { ContextSnapshotter } from "./contextSnapshot.ts";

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
  private readonly config: JarvisConfig;
  private readonly store: JarvisStore;
  private readonly memory: DiaryMemoryEngine;
  private readonly subtraction: SubtractionCurator;
  private readonly skills: SkillCrystallizer;
  private readonly balance: LifeWorkBalanceEngine;
  private readonly jobs: BackgroundJobRunner;
  private readonly herder: HerderEngine;
  private readonly antiDisturbance: AntiDisturbanceEngine;
  private readonly llm: LLMProvider;
  private readonly finops: FinOpsRouter;
  private readonly snapshotter: ContextSnapshotter;
  private readonly activeLeases = new Set<string>();

  constructor(config: JarvisConfig, store: JarvisStore) {
    this.config = config;
    this.store = store;
    this.memory = new DiaryMemoryEngine(store);
    this.subtraction = new SubtractionCurator(store, this.memory);
    this.skills = new SkillCrystallizer(store);
    this.balance = new LifeWorkBalanceEngine(store);
    this.jobs = new BackgroundJobRunner(store);
    this.herder = new HerderEngine(store);
    this.antiDisturbance = new AntiDisturbanceEngine(config);
    this.llm = new LLMProvider(config);
    this.finops = new FinOpsRouter(config, store);
    this.snapshotter = new ContextSnapshotter();
  }

  public getHerderEngine(): HerderEngine {
    return this.herder;
  }

  public getSubtractionCurator(): SubtractionCurator {
    return this.subtraction;
  }

  public getSkillCrystallizer(): SkillCrystallizer {
    return this.skills;
  }

  public getJobRunner(): BackgroundJobRunner {
    return this.jobs;
  }

  public getFinOpsRouter(): FinOpsRouter {
    return this.finops;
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
    contextDelta: ContextDeltaSnapshot;
    finopsDecision: FinOpsDecision;
    pendingAsk?: PendingAsk;
    createdConcern?: WatchConcern;
  }> {
    const leaseKey = "chat_turn";
    if (this.activeLeases.has(leaseKey)) {
      throw new Error("Atomic lease busy: another turn is currently executing.");
    }
    this.activeLeases.add(leaseKey);

    try {
      const prepared = this.prepareTurn(text);
      const llmRes = await this.llm.generate({
        systemPrompt: `${PERSONA_SYSTEM_PROMPT}\n\n${prepared.contextDelta.renderedBlock}`,
        history: prepared.history,
        userMessage: prepared.cleanText,
        activeFacts: prepared.rankedProfile,
        workerContext: prepared.workerResult.summary,
        modelOverride: prepared.finopsDecision.model,
        forceOffline: prepared.finopsDecision.tier === "L0",
      });

      this.finops.logUsage({
        decision: prepared.finopsDecision,
        provider: llmRes.provider,
        workerRoute: prepared.workerResult.worker,
        promptText: `${prepared.contextDelta.renderedBlock}\n${prepared.cleanText}`,
        outputText: llmRes.content,
      });

      const assistantMessage: ChatMessage = {
        id: `msg_${randomUUID().slice(0, 10)}`,
        role: "assistant",
        content: llmRes.content,
        workerRoute: `${prepared.workerResult.worker}:${prepared.finopsDecision.tier}`,
        createdAt: new Date().toISOString(),
      };
      this.store.addMessage(assistantMessage);

      return {
        userMessage: prepared.userMessage,
        assistantMessage,
        workerResult: prepared.workerResult,
        context: this.store.getDeviceContext(),
        contextDelta: prepared.contextDelta,
        finopsDecision: prepared.finopsDecision,
        pendingAsk: prepared.pendingAsk,
        createdConcern: prepared.createdConcern,
      };
    } finally {
      this.activeLeases.delete(leaseKey);
    }
  }

  /**
   * Mobile SSE streaming turn handler: yields meta -> incremental delta chunks -> done.
   */
  public async *handleUserMessageStream(text: string): AsyncGenerator<
    | {
        type: "meta";
        worker: WorkerExecutionResult["worker"];
        tier: FinOpsDecision["tier"];
        model: string;
        finopsReason: string;
        contextDelta: ContextDeltaSnapshot;
      }
    | { type: "delta"; text: string }
    | { type: "done"; assistantMessage: ChatMessage; finopsDecision: FinOpsDecision }
  > {
    const leaseKey = "chat_turn";
    if (this.activeLeases.has(leaseKey)) {
      throw new Error("Atomic lease busy: another turn is currently executing.");
    }
    this.activeLeases.add(leaseKey);

    try {
      const prepared = this.prepareTurn(text);
      yield {
        type: "meta",
        worker: prepared.workerResult.worker,
        tier: prepared.finopsDecision.tier,
        model: prepared.finopsDecision.model,
        finopsReason: prepared.finopsDecision.reason,
        contextDelta: prepared.contextDelta,
      };

      let fullText = "";
      let usedProvider = "offline";
      for await (const chunk of this.llm.generateStream({
        systemPrompt: `${PERSONA_SYSTEM_PROMPT}\n\n${prepared.contextDelta.renderedBlock}`,
        history: prepared.history,
        userMessage: prepared.cleanText,
        activeFacts: prepared.rankedProfile,
        workerContext: prepared.workerResult.summary,
        modelOverride: prepared.finopsDecision.model,
        forceOffline: prepared.finopsDecision.tier === "L0",
      })) {
        fullText += chunk.delta;
        usedProvider = chunk.provider;
        yield { type: "delta", text: chunk.delta };
      }

      this.finops.logUsage({
        decision: prepared.finopsDecision,
        provider: usedProvider,
        workerRoute: prepared.workerResult.worker,
        promptText: `${prepared.contextDelta.renderedBlock}\n${prepared.cleanText}`,
        outputText: fullText,
      });

      const assistantMessage: ChatMessage = {
        id: `msg_${randomUUID().slice(0, 10)}`,
        role: "assistant",
        content: fullText,
        workerRoute: `${prepared.workerResult.worker}:${prepared.finopsDecision.tier}`,
        createdAt: new Date().toISOString(),
      };
      this.store.addMessage(assistantMessage);

      yield {
        type: "done",
        assistantMessage,
        finopsDecision: prepared.finopsDecision,
      };
    } finally {
      this.activeLeases.delete(leaseKey);
    }
  }

  private prepareTurn(text: string) {
    const cleanText = text.trim();
    const nowIso = new Date().toISOString();
    const userMessage: ChatMessage = {
      id: `msg_${randomUUID().slice(0, 10)}`,
      role: "user",
      content: cleanText,
      createdAt: nowIso,
    };
    this.store.addMessage(userMessage);

    const ctx = this.store.getDeviceContext();
    ctx.lastUserReplyMinutesAgo = 0;
    ctx.updatedAt = nowIso;
    this.store.setDeviceContext(ctx);

    const { workerResult, pendingAsk, createdConcern } = this.routeAndRunSilentWorker(
      cleanText,
      ctx
    );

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

    const contextDelta = this.snapshotter.capture({
      device: this.store.getDeviceContext(),
      balance: this.balance.computeBalanceSnapshot(),
      openAsks: this.store.listPendingAsks(true),
      watchingConcerns: this.store.listConcerns(true),
      dailyBudgetLimit: this.config.dailyInterruptionBudget,
    });

    const finopsDecision = this.finops.route(
      cleanText,
      workerResult.worker,
      Boolean(workerResult.summary)
    );

    return {
      cleanText,
      userMessage,
      workerResult,
      pendingAsk,
      createdConcern,
      contextDelta,
      finopsDecision,
      rankedProfile: this.memory.getRankedProfile(),
      history: this.store.getRecentMessages(12),
    };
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
  ): {
    workerResult: WorkerExecutionResult;
    pendingAsk?: PendingAsk;
    createdConcern?: WatchConcern;
  } {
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
        workerResult: {
          worker: "FocusGuard",
          summary: `已切换设备保护模式为「${modeMatch.label}」。非生命/行程紧急提醒将全部静默拦截并沉入日终简报，等你空下来再看。`,
        },
      };
    }

    // 2. BalanceCoach Worker: detect life/work telemetry, commitment capture, or balance check
    const balanceResult = this.tryHandleBalanceIntent(text);
    if (balanceResult) {
      return { workerResult: balanceResult };
    }

    // 2.2 Herder Supervisor: Multi-Agent Dispatch, Full-Duplex Steer, Trust Ladder & Cross-Device Handoff (V2.0)
    const trustSwitch = text.match(/(?:切到|切换|进入)\s*(observe|assist|auto)\s*(?:模式|信任)?/i);
    if (trustSwitch) {
      const nextMode = trustSwitch[1].toLowerCase() as "observe" | "assist" | "auto";
      this.herder.setTrustMode(nextMode);
      return {
        workerResult: {
          worker: "TaskPlanner",
          summary: `已将个人主管（Herder）信任模式切换为「${nextMode}」（observe=只观察建议 / assist=仅执行明确规则 / auto=规则+高置信先例自动放行；硬安全护栏在任何模式下均强制人工确认）。`,
        },
      };
    }

    if (/(切到手机接着做|跨端接续|接着做|主管看板|handoff)/i.test(text)) {
      const brief = this.herder.buildCrossDeviceHandoff(this.balance);
      return {
        workerResult: {
          worker: "BriefingSynth",
          summary: brief.viewCard.fallback,
        },
      };
    }

    const steerMatch = text.match(/^(?:插话|纠偏|改向|steer)\s+(hs_[a-z0-9-]+)[：:\s]+(.+)$/i);
    if (steerMatch) {
      try {
        const steered = this.herder.steerSession(steerMatch[1], steerMatch[2], "mobile");
        return {
          workerResult: {
            worker: "TaskPlanner",
            summary: `全双工实时插话已送达任务 ${steered.id}（${steered.agentKind}）：${steered.summary}`,
          },
        };
      } catch (e) {
        return {
          workerResult: {
            worker: "TaskPlanner",
            summary: `插话失败：${e instanceof Error ? e.message : String(e)}`,
          },
        };
      }
    }

    const dispatchMatch = text.match(
      /^(?:派给|交给|让)\s*(codex|claude(?:\s*code)?|antigravity|agy|pi|jarvis)[：:\s]+(.+)$/i
    );
    if (dispatchMatch) {
      const rawAgent = dispatchMatch[1].toLowerCase().replace(/\s+/g, "");
      const agentKind =
        rawAgent === "codex"
          ? "codex"
          : rawAgent.startsWith("claude")
            ? "claude_code"
            : rawAgent === "antigravity" || rawAgent === "agy"
              ? "antigravity"
              : rawAgent === "pi"
                ? "pi"
                : "jarvis_local";
      const { session, approval } = this.herder.dispatchSession({
        agentKind,
        title: dispatchMatch[2].trim(),
      });
      return {
        workerResult: {
          worker: "TaskPlanner",
          summary: `主管已派发任务 ${session.id} 给 ${session.agentKind}：${session.summary}`,
          requiresApproval: approval.status === "pending",
          approvalAction: approval.status === "pending" ? approval.redactedCommand : undefined,
        },
      };
    }

    // 2.5 BackgroundJob Worker: async heavy multi-step Super Agent delegation with checkpointing
    if (/^(?:后台跑|后台执行|异步执行|深度调研|重任务)[：:\s]+(.+)$/i.test(text)) {
      const m = text.match(/^(?:后台跑|后台执行|异步执行|深度调研|重任务)[：:\s]+(.+)$/i);
      const title = m ? m[1].trim() : text;
      const { job, pendingAsk, matchedSkill } = this.jobs.createAndRun({ title });
      const reuseNote = matchedSkill
        ? `（已自动复用已验收入库 Skill「${matchedSkill.skill.slug}」，累计复用 ${matchedSkill.skill.reuseCount} 次）`
        : "";
      const summary =
        job.status === "suspended_approval"
          ? `已拉起异步重任务（${job.id}）${reuseNote}并完成前 ${job.currentStepIndex}/${job.steps.length} 步本地产物落盘；当前停在外部写步骤断点，已发非阻塞确认卡（${pendingAsk?.id}），你点选批准后将从断点续跑并走独立 Verifier 验收。`
          : `异步重任务（${job.id}）${reuseNote}已完成全部 ${job.steps.length} 步并通过独立 Actor-Verifier 强证据验收（状态：${job.status}）。`;
      return {
        pendingAsk,
        workerResult: {
          worker: "TaskPlanner",
          summary,
          requiresApproval: job.status === "suspended_approval",
        },
      };
    }

    // 3. BriefingSynth Worker: Persona-style watch concern ("帮我盯着..." / "关注一下...")
    if (/(帮我盯|盯着|关注一下|有变化告诉我|watch )/i.test(text)) {
      const target = text.replace(/^(请)?(帮我盯着|帮我盯|盯着|关注一下)[：:\s]*/, "").trim();
      const domain = /(机票|天气|体检|降价|快递|房租|手冲|咖啡)/.test(target) ? "life" : "work";
      const concern: WatchConcern = {
        id: `cnc_${randomUUID().slice(0, 8)}`,
        domain,
        title: target.slice(0, 48),
        watchTarget: target,
        pushPolicy: "asked",
        status: "watching",
        evidenceReport: null,
        createdAt: new Date().toISOString(),
        closedAt: null,
      };
      this.store.saveConcern(concern);
      return {
        createdConcern: concern,
        workerResult: {
          worker: "BriefingSynth",
          summary: `已登记安静关注项（${concern.id} · push=asked）：「${concern.title}」。\n巡检没事绝不打扰，有确切进展或证据时才会按防打扰门控向你汇报并关闭。`,
        },
      };
    }

    // 4. BriefingSynth Worker: diary or digest request
    if (/(日记|diary|复盘|简报|digest|今天拦了|今天帮)/i.test(text)) {
      const entry = this.memory.writeDailyDiary();
      return {
        workerResult: {
          worker: "BriefingSynth",
          summary: `已为你整理今日 Persona 日记（${entry.date} · ${entry.moodTone}）：\n\n${entry.summary}\n\n**明日策略微调**：${entry.tomorrowAdjustment}\n\n（完整 Markdown 日记已同步到「日记」页，随时可审阅修改。）`,
        },
      };
    }

    // 4.5 MemoryCurator Worker: Subtraction Curator bloat & staleness audit (V0.8)
    if (/(减法体检|减法整理|清理冗余|瘦身|断舍离|\bprune\b)/i.test(text)) {
      const report = this.subtraction.audit();
      return {
        workerResult: {
          worker: "MemoryCurator",
          summary: report.viewCard.fallback,
        },
      };
    }

    // 4.6 FocusGuard Worker: Security Posture & Threshold Calibration natural-language routing (V1.6)
    if (/(安全状态|安全姿态|安全自检|检查安全|security posture|security check)/i.test(text)) {
      const posture = evaluateSecurityPosture(this.config, this.store);
      return {
        workerResult: {
          worker: "FocusGuard",
          summary: posture.viewCard.fallback,
        },
      };
    }

    if (/(标定.*阈值|阈值.*标定|阈值调参|防打扰调参|calibrate threshold)/i.test(text)) {
      const cal = calibrateUtilityThreshold(this.config, this.store);
      return {
        workerResult: {
          worker: "FocusGuard",
          summary: cal.viewCard.fallback,
        },
      };
    }

    // 5. MemoryCurator Worker: explicit preference / boundary / remember statement
    if (/(记住|别再|不要打扰|偏好|喜欢|我习惯|remember|prefer|mute)/i.test(text)) {
      const isBoundary = /(别再|不要|禁止|静音|mute|don't)/i.test(text);
      const factKey = isBoundary ? "user_boundary" : "user_preference";
      return {
        workerResult: {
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
        },
      };
    }

    // 6. TaskPlanner Worker: fail-closed non-blocking mobile approval card (Persona wait:false pattern)
    if (/(发送邮件|下单|转账|支付|发消息给|删除|send email|purchase|pay|delete)/i.test(lower)) {
      const ask: PendingAsk = {
        id: `ask_${randomUUID().slice(0, 8)}`,
        question: `确认执行高风险外部写操作？`,
        contextSummary: `待确认指令：「${text.slice(0, 80)}」（批准前不会产生外部副作用）`,
        options: [
          { id: "approve", label: "批准执行", description: "授权本次外部动作" },
          { id: "draft_only", label: "仅存草稿", description: "保留方案不外发" },
          { id: "reject", label: "取消操作", description: "直接放弃不执行" },
        ],
        status: "pending",
        selectedOptionId: null,
        answerNote: null,
        waitMode: "non_blocking",
        createdAt: new Date().toISOString(),
        resolvedAt: null,
      };
      this.store.savePendingAsk(ask);
      return {
        pendingAsk: ask,
        workerResult: {
          worker: "TaskPlanner",
          summary: `检测到高风险外部写操作，已生成**非阻塞确认卡片**（${ask.id}）。\n我不会阻塞你继续聊别的事——你有空时在手机卡片点选「批准 / 仅存草稿 / 取消」即可，未批准前绝不私自执行。`,
          requiresApproval: true,
          approvalAction: text.slice(0, 80),
        },
      };
    }

    // 7. DirectPersona: lightweight response without unnecessary worker overhead
    return {
      workerResult: {
        worker: "DirectPersona",
        summary: "",
      },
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

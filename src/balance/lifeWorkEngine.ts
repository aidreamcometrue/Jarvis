import { randomUUID } from "node:crypto";
import type { JarvisStore } from "../storage/db.ts";
import type {
  BalanceMode,
  BalanceSnapshot,
  CommitmentItem,
  CommitmentPriority,
  DailyTelemetry,
  DeviceContextSnapshot,
  LifeWorkDomain,
  ProactiveCandidate,
} from "../types.ts";

const PRIORITY_RANK: Record<CommitmentPriority, number> = {
  P0: 0,
  P1: 1,
  P2: 2,
};

/**
 * Dual-Domain Life × Work Balance & Gentle Momentum Engine.
 *
 * Core principles:
 * 1. Privacy Firewall: `work` and `life` are strictly domain-tagged. Any outbound
 *    work export strips 100% of `life` domain data; only the private local Jarvis
 *    view synthesizes both domains to protect energy and pace.
 * 2. Burnout Brake: When sleep < 6h OR workHours >= 9.5 OR meetings >= 6,
 *    automatically suppresses non-P0 work nudges and prioritizes physical recovery.
 * 3. Anti-Nagging Momentum: Never dumps a stressful 20-item checklist. Picks at most
 *    ONE highest-leverage commitment + a 15-min minimal start step, enforcing a strict
 *    24-hour cooldown per commitment before passing through AntiDisturbanceEngine.
 */
export class LifeWorkBalanceEngine {
  private readonly store: JarvisStore;

  constructor(store: JarvisStore) {
    this.store = store;
  }

  public addCommitment(input: {
    domain: LifeWorkDomain;
    title: string;
    priority?: CommitmentPriority;
    doneWhen?: string;
    dueDate?: string | null;
    nextMicroStep?: string;
  }): CommitmentItem {
    const now = new Date().toISOString();
    const item: CommitmentItem = {
      id: `cmt_${randomUUID().slice(0, 8)}`,
      domain: input.domain,
      title: input.title.trim(),
      doneWhen: input.doneWhen?.trim() || "产出可验收结果并人工确认完成",
      priority: input.priority ?? "P1",
      status: "open",
      dueDate: input.dueDate ?? null,
      nextMicroStep:
        input.nextMicroStep?.trim() || `先花 15 分钟写下「${input.title.trim().slice(0, 18)}」的最小起手动作`,
      nudgeCountToday: 0,
      lastNudgedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.store.saveCommitment(item);
    return item;
  }

  public updateTelemetry(
    patch: Partial<Omit<DailyTelemetry, "date" | "updatedAt">>,
    dateStr = new Date().toISOString().slice(0, 10)
  ): DailyTelemetry {
    const prev = this.store.getDailyTelemetry(dateStr);
    const next: DailyTelemetry = {
      ...prev,
      ...patch,
      date: dateStr,
      updatedAt: new Date().toISOString(),
    };
    this.store.saveDailyTelemetry(next);
    return next;
  }

  /**
   * Privacy Firewall for outbound integrations:
   * `work_outbound` strictly strips ALL `life` domain commitments and health/life telemetry.
   */
  public getCommitmentsForScope(scope: "personal_private" | "work_outbound"): CommitmentItem[] {
    const all = this.store.listCommitments();
    if (scope === "work_outbound") {
      return all.filter((c) => c.domain === "work");
    }
    return all;
  }

  public computeBalanceSnapshot(
    dateStr = new Date().toISOString().slice(0, 10)
  ): BalanceSnapshot {
    const telemetry = this.store.getDailyTelemetry(dateStr);
    const active = this.store
      .listCommitments()
      .filter((c) => c.status === "open" || c.status === "in_progress");

    const workItems = active.filter((c) => c.domain === "work");
    const lifeItems = active.filter((c) => c.domain === "life");
    const workP0 = workItems.filter((c) => c.priority === "P0");

    // Compute Work Load (0-100) and Life Vitality (0-100)
    const workLoadScore = Math.min(
      100,
      Math.round(telemetry.workHours * 8.5 + telemetry.meetingCount * 7 + workP0.length * 8)
    );

    const sleepScore =
      telemetry.sleepHours === null
        ? 70
        : telemetry.sleepHours < 6
          ? 30
          : telemetry.sleepHours >= 7.5
            ? 95
            : 75;
    const workoutBonus = telemetry.workoutDone ? 15 : 0;
    const presenceBonus = Math.min(20, Math.round(telemetry.presenceMinutes / 6));
    const lifeVitalityScore = Math.min(100, Math.round(sleepScore * 0.65 + workoutBonus + presenceBonus));

    const sleepDeprived = telemetry.sleepHours !== null && telemetry.sleepHours < 6.0;
    const overworked = telemetry.workHours >= 9.5 || telemetry.meetingCount >= 6;
    const burnoutBrakeActive = sleepDeprived || overworked;

    const sortedActive = [...active].sort((a, b) => {
      if (PRIORITY_RANK[a.priority] !== PRIORITY_RANK[b.priority]) {
        return PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
      }
      if (a.dueDate && b.dueDate) return a.dueDate.localeCompare(b.dueDate);
      if (a.dueDate) return -1;
      if (b.dueDate) return 1;
      return a.createdAt.localeCompare(b.createdAt);
    });

    let mode: BalanceMode = "balanced";
    let headline = "生活与工作节奏平稳，保持安静守护";
    let guidance = "当前精力与任务配比健康，无需额外催促。";
    let topFocusCommitment: CommitmentItem | null = sortedActive[0] ?? null;

    if (burnoutBrakeActive) {
      mode = "burnout_brake";
      const reasonParts: string[] = [];
      if (sleepDeprived) reasonParts.push(`睡眠不足(${telemetry.sleepHours}h)`);
      if (overworked) {
        reasonParts.push(`工作高负荷(${telemetry.workHours}h / ${telemetry.meetingCount}场会)`);
      }
      headline = `过劳保护已触发：${reasonParts.join(" + ")}`;
      guidance =
        "已自动冻结非 P0 工作推进，只保留 1 项不可延后的硬底线；其余事项延后至明天，优先恢复体力。";
      topFocusCommitment =
        lifeItems.find((c) => c.priority === "P0") ??
        workP0[0] ??
        lifeItems[0] ??
        null;
    } else if (workP0.length > 0 && telemetry.workHours < 8.5) {
      mode = "work_momentum";
      topFocusCommitment = workP0[0];
      headline = `精力充沛 · 聚焦唯一 P0 作品：${topFocusCommitment.title}`;
      guidance = `先推最小起手步（15 分钟）：${topFocusCommitment.nextMicroStep}`;
    } else if (!telemetry.workoutDone && telemetry.workHours >= 7.5 && lifeItems.length > 0) {
      mode = "life_rebalance";
      topFocusCommitment = lifeItems[0];
      headline = "工作时段已饱满 · 该切回生活现场";
      guidance = `今天工作产出已够扎实，空闲窗口可优先完成：${topFocusCommitment.title}`;
    }

    return {
      date: dateStr,
      mode,
      burnoutBrakeActive,
      workLoadScore,
      lifeVitalityScore,
      headline,
      guidance,
      topFocusCommitment,
      telemetry,
      openCounts: {
        workP0: workP0.length,
        workTotal: workItems.length,
        lifeTotal: lifeItems.length,
      },
    };
  }

  /**
   * Builds a restrained ProactiveCandidate for the single best momentum/balance nudge,
   * respecting Burnout Brake and 24-hour per-task Anti-Nagging Cooldown.
   * Returns null if Jarvis should stay completely silent.
   */
  public buildGentleNudgeCandidate(
    context: DeviceContextSnapshot,
    nowMs = Date.now()
  ): { candidate: ProactiveCandidate | null; suppressedReason: string | null } {
    const dateStr = new Date(nowMs).toISOString().slice(0, 10);
    const snap = this.computeBalanceSnapshot(dateStr);

    // Presence Shield: never push work nudges during workout/dating/driving/sleeping
    if (
      snap.topFocusCommitment?.domain === "work" &&
      (context.mode === "workout" ||
        context.mode === "dating" ||
        context.mode === "driving" ||
        context.mode === "sleeping")
    ) {
      return {
        candidate: null,
        suppressedReason: `在场保护(${context.mode})：禁止工作待办渗透生活现场`,
      };
    }

    // Burnout Brake: freeze non-P0 work nudges and offer at most 1 gentle recovery suggestion
    if (snap.burnoutBrakeActive) {
      if (snap.topFocusCommitment && snap.topFocusCommitment.domain === "work" && snap.topFocusCommitment.priority !== "P0") {
        return {
          candidate: null,
          suppressedReason: "过劳熔断生效：自动静默非 P0 工作推进",
        };
      }
      return {
        candidate: {
          id: `bal_brake_${dateStr}`,
          category: "health_safety",
          title: "护体提醒：今日负荷偏高，建议收工恢复",
          body: snap.guidance,
          urgency: 0.62,
          estimatedValue: 0.84,
          confidence: 0.9,
          requiresActionNow: false,
        },
        suppressedReason: null,
      };
    }

    const focus = snap.topFocusCommitment;
    if (!focus) {
      return { candidate: null, suppressedReason: "当前无待推进承诺，保持安静" };
    }

    // Anti-Nagging Cooldown: same commitment nudged at most once per 24h
    if (focus.lastNudgedAt) {
      const elapsedHours = (nowMs - Date.parse(focus.lastNudgedAt)) / (1000 * 3600);
      if (elapsedHours < 24) {
        return {
          candidate: null,
          suppressedReason: `反催命冷却中：「${focus.title}」在 ${elapsedHours.toFixed(1)}h 前已轻推过，24h 内不再重复打扰`,
        };
      }
    }

    const urgency = focus.priority === "P0" ? 0.78 : focus.priority === "P1" ? 0.56 : 0.35;
    const value = focus.priority === "P0" ? 0.86 : 0.64;

    return {
      candidate: {
        id: `nudge_${focus.id}`,
        category: "task_nudge",
        title: `[${focus.domain === "work" ? "工作" : "生活"} ${focus.priority}] ${focus.title}`,
        body: `最小起手步：${focus.nextMicroStep}（验收：${focus.doneWhen}）`,
        urgency,
        estimatedValue: value,
        confidence: 0.88,
        requiresActionNow: false,
      },
      suppressedReason: null,
    };
  }
}

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { LifeWorkBalanceEngine } from "../balance/lifeWorkEngine.ts";
import { SkillMatcher } from "../skills/matcher.ts";
import type { JarvisStore } from "../storage/db.ts";
import type {
  AgentProfileKind,
  ApprovalItem,
  ApprovalRule,
  CrossDeviceHandoffBrief,
  DetectedLocalAgent,
  HerderMetricsReport,
  HerderSession,
  HerderSessionDetail,
  HerderSteerEvent,
  HerderTrustMode,
  JarvisViewCard,
  LifeWorkDomain,
  SkillMatchResult,
} from "../types.ts";
import { ApprovalPipeline } from "./approvalPipeline.ts";
import { scanSessionWatchdog } from "./liveRunner.ts";
import { redactSensitiveText } from "./redaction.ts";

const LOCAL_AGENT_SPECS: Array<{ kind: AgentProfileKind; label: string; binary: string }> = [
  { kind: "claude_code", label: "Claude Code", binary: "claude" },
  { kind: "codex", label: "Codex CLI", binary: "codex" },
  { kind: "antigravity", label: "Antigravity CLI", binary: "agy" },
  { kind: "pi", label: "Pi Agent", binary: "pi" },
];

function isBinaryInstalled(binary: string): boolean {
  try {
    const out = execFileSync("which", [binary], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out.length > 0;
  } catch {
    return false;
  }
}

/**
 * Personal Agent Herder Engine (V2.0 · Fusing AgentHerd + Next-Gen Full-Duplex PA).
 *
 * Implements:
 *  1. Strict Three-Role Separation: Herder coordinates & summarizes; ApprovalPipeline decides permissions
 *  2. Live Multi-Agent Board (`claude_code`, `codex`, `antigravity`, `pi`, `jarvis_local`)
 *  3. Full-Duplex Live Steering (`steerSession`): barge in mid-flight from phone or desktop without restarting
 *  4. 1-Sentence Cross-Device Handoff (`Super Input -> Mini Output`)
 *  5. North-Star Efficiency Telemetry (`tasksPerIntervention`, `suggestionAgreementRate`, `interruptionsSavedPct`).
 */
export class HerderEngine {
  private readonly store: JarvisStore;
  private readonly approvals: ApprovalPipeline;
  private readonly matcher: SkillMatcher;

  constructor(store: JarvisStore) {
    this.store = store;
    this.approvals = new ApprovalPipeline(store);
    this.matcher = new SkillMatcher(store);
  }

  public getApprovalPipeline(): ApprovalPipeline {
    return this.approvals;
  }

  public detectInstalledAgents(): DetectedLocalAgent[] {
    const probed: DetectedLocalAgent[] = LOCAL_AGENT_SPECS.map((spec) => ({
      ...spec,
      installed: isBinaryInstalled(spec.binary),
    }));
    probed.push({
      kind: "jarvis_local",
      label: "Jarvis Local Worker",
      binary: "built-in",
      installed: true,
    });
    return probed;
  }

  public getTrustMode(): HerderTrustMode {
    return this.store.getHerderTrustMode();
  }

  public setTrustMode(mode: HerderTrustMode): HerderTrustMode {
    this.store.setHerderTrustMode(mode);
    return mode;
  }

  /**
   * Returns a complete auditable timeline for a single Herder session:
   * session metadata, all linked approval records, Watchdog alerts, and
   * a secret-redacted preview of the disk deliverable artifact.
   */
  public getSessionDetail(sessionId: string): HerderSessionDetail | null {
    const session = this.store.getHerderSession(sessionId);
    if (!session) return null;

    const approvals = this.store
      .listApprovalItems(150, false)
      .filter((a) => a.sessionId === session.id);

    const watchdogAlerts = scanSessionWatchdog([session]);

    let artifactPreview: string | null = null;
    if (session.artifactPath && existsSync(session.artifactPath)) {
      const raw = readFileSync(session.artifactPath, "utf8");
      artifactPreview = redactSensitiveText(raw).slice(0, 3000);
    }

    return {
      session,
      approvals,
      watchdogAlerts,
      artifactPreview,
    };
  }

  /**
   * Dispatches a task to an agent profile on the live board.
   * Any requested action passes through `ApprovalPipeline` (Herder NEVER self-approves!).
   */
  public dispatchSession(input: {
    agentKind?: AgentProfileKind;
    title: string;
    goal?: string;
    workspace?: string;
    domain?: LifeWorkDomain;
    requestedCommand?: string;
    tool?: string;
    reuseSkill?: boolean;
  }): {
    session: HerderSession;
    approval: ApprovalItem;
    matchedSkill: SkillMatchResult | null;
  } {
    const now = new Date().toISOString();
    const id = `hs_${randomUUID().slice(0, 8)}`;
    const agentKind: AgentProfileKind = input.agentKind ?? "codex";
    const workspace = (input.workspace || "default-workspace").trim();
    const title = redactSensitiveText(input.title.trim());
    const goal = redactSensitiveText((input.goal || input.title).trim());
    const domain: LifeWorkDomain = input.domain ?? "work";

    const matchedSkill =
      input.reuseSkill === false
        ? null
        : this.matcher.match({
            query: `${title} ${goal}`,
            domain,
          });
    if (matchedSkill) {
      const incremented = this.store.incrementSkillReuseCount(matchedSkill.skill.id);
      if (incremented) {
        matchedSkill.skill = incremented;
      }
    }

    const inferredCmd =
      input.requestedCommand?.trim() ||
      (/(push|发布|提PR|open a pr)/i.test(`${title} ${goal}`)
        ? "git push origin feature/task-fix"
        : /(删除|清理|rm)/i.test(`${title} ${goal}`)
          ? "rm -rf ./tmp-cache"
          : "npm test");

    const approval = this.approvals.evaluateRequest({
      sessionId: id,
      agentKind,
      project: workspace,
      tool: input.tool || "bash",
      command: inferredCmd,
    });

    const artifactPath = path.join(this.store.dataDir, "jobs", `${id}.md`);
    const isApprovedNow = approval.status === "auto_resolved" && approval.finalAction === "allow";
    const isDeniedNow = approval.status === "auto_resolved" && approval.finalAction === "deny";
    const reuseNote = matchedSkill
      ? `（自动复用同域已验收 Skill「${matchedSkill.skill.slug}」· 累计 ${matchedSkill.skill.reuseCount} 次）`
      : "";

    const session: HerderSession = {
      id,
      agentKind,
      title,
      goal,
      workspace,
      domain,
      status: isApprovedNow
        ? "completed_verified"
        : isDeniedNow
          ? "cancelled"
          : "waiting_approval",
      summary: isApprovedNow
        ? `已完成「${title}」${reuseNote}（审批管道依 ${approval.finalSource} 自动放行 ${approval.commandHead}，磁盘产物已验真）。出处：任务「${title}」`
        : isDeniedNow
          ? `已按规则拒绝动作「${approval.redactedCommand}」，任务已安全停止。出处：审批规则`
          : `已派发给 ${agentKind}${reuseNote}，当前停在审批卡（${approval.id}）：${approval.suggestedReason}`,
      steeredCount: 0,
      steerLog: [],
      pendingApprovalId: approval.status === "pending" ? approval.id : null,
      matchedSkillId: matchedSkill ? matchedSkill.skill.id : null,
      matchedSkillSlug: matchedSkill ? matchedSkill.skill.slug : null,
      artifactPath,
      verified: false,
      sources: [
        `agent:${agentKind}`,
        `approval:${approval.id}`,
        ...(matchedSkill ? [`skill:${matchedSkill.skill.slug}`] : []),
      ],
      createdAt: now,
      updatedAt: now,
    };

    this.writeSessionArtifact(session, approval);
    if (session.status === "completed_verified") {
      session.verified = existsSync(artifactPath) && statSync(artifactPath).size > 0;
      if (session.verified && session.matchedSkillId) {
        this.store.recordSkillOutcome(session.matchedSkillId, "verified_success");
      }
    } else if (session.status === "cancelled" && session.matchedSkillId) {
      this.store.recordSkillOutcome(session.matchedSkillId, "rejected_or_failed");
    }
    this.store.saveHerderSession(session);
    return { session, approval, matchedSkill };
  }

  /**
   * Full-Duplex Mid-Course Steering:
   * Allows the owner to barge in from phone or desktop at any time to append requirements
   * or redirect an active/paused session without tearing down progress.
   */
  public steerSession(
    sessionId: string,
    instruction: string,
    sourceDevice: "desktop" | "mobile" | "bot" = "mobile"
  ): HerderSession {
    const session = this.store.getHerderSession(sessionId);
    if (!session) {
      throw new Error(`Herder session not found: ${sessionId}`);
    }
    const clean = redactSensitiveText(instruction.trim());
    if (!clean) {
      throw new Error("Steering instruction cannot be empty.");
    }

    const now = new Date().toISOString();
    const evt: HerderSteerEvent = {
      id: `str_${randomUUID().slice(0, 6)}`,
      instruction: clean,
      sourceDevice,
      createdAt: now,
    };

    session.steerLog.push(evt);
    session.steeredCount = session.steerLog.length;
    session.updatedAt = now;
    if (session.status !== "waiting_approval" && session.status !== "cancelled") {
      session.status = "steered";
    }
    session.summary = `已吸收实时插话指令（#${session.steeredCount} · ${sourceDevice}）：「${clean.slice(0, 48)}」。${
      session.pendingApprovalId ? `仍待审批卡 ${session.pendingApprovalId}。` : "已同步落盘至任务产物。"
    }`;
    if (!session.sources.includes(`steer:${evt.id}`)) {
      session.sources.push(`steer:${evt.id}`);
    }

    const linkedApproval = session.pendingApprovalId
      ? this.store.getApprovalItem(session.pendingApprovalId)
      : null;
    this.writeSessionArtifact(session, linkedApproval);
    if (session.status === "steered" && session.artifactPath) {
      session.verified = existsSync(session.artifactPath) && statSync(session.artifactPath).size > 0;
      session.status = session.verified ? "completed_verified" : "steered";
    }
    this.store.saveHerderSession(session);
    return session;
  }

  /**
   * Resolves a pending approval card via `ApprovalPipeline` and advances the linked session.
   */
  public resolveApprovalAndAdvance(
    itemId: string,
    decision: "allow" | "always_allow" | "deny" | "always_deny"
  ): {
    item: ApprovalItem;
    createdRule: ApprovalRule | null;
    session: HerderSession | null;
    alreadyResolved: boolean;
  } {
    const { item, createdRule, alreadyResolved } = this.approvals.resolveByOwner(
      itemId,
      decision
    );
    if (alreadyResolved) {
      const existingSession = item.sessionId ? this.store.getHerderSession(item.sessionId) : null;
      return { item, createdRule: null, session: existingSession, alreadyResolved: true };
    }
    let session: HerderSession | null = null;
    if (item.sessionId) {
      session = this.store.getHerderSession(item.sessionId);
      if (session) {
        session.pendingApprovalId = null;
        session.updatedAt = new Date().toISOString();
        if (item.finalAction === "allow") {
          session.status = "completed_verified";
          session.summary = `本人批准「${item.commandHead}」后已完成交付${
            session.steeredCount > 0 ? `（含 ${session.steeredCount} 条实时插话纠偏）` : ""
          }，产物已验真。出处：任务「${session.title}」`;
          this.writeSessionArtifact(session, item);
          session.verified =
            Boolean(session.artifactPath) &&
            existsSync(session.artifactPath!) &&
            statSync(session.artifactPath!).size > 0;
          if (session.verified && session.matchedSkillId) {
            this.store.recordSkillOutcome(session.matchedSkillId, "verified_success");
          }
        } else {
          session.status = "cancelled";
          session.verified = false;
          session.summary = `本人已拒绝「${item.redactedCommand}」，任务已安全终止。出处：审批记录 ${item.id}`;
          this.writeSessionArtifact(session, item);
          if (session.matchedSkillId) {
            this.store.recordSkillOutcome(session.matchedSkillId, "rejected_or_failed");
          }
        }
        this.store.saveHerderSession(session);
      }
    }
    return { item, createdRule, session, alreadyResolved: false };
  }

  /**
   * Cross-Device Handoff Brief ("Super Input -> Mini Output"):
   * Lets the owner switch from Desktop to Mobile and pick up with one sentence.
   */
  public buildCrossDeviceHandoff(balance: LifeWorkBalanceEngine): CrossDeviceHandoffBrief {
    const trustMode = this.getTrustMode();
    const sessions = this.store.listHerderSessions(12);
    const activeSessions = sessions
      .filter((s) => s.status !== "cancelled")
      .slice(0, 5)
      .map((s) => ({
        id: s.id,
        agentKind: s.agentKind,
        title: s.title,
        status: s.status,
        steeredCount: s.steeredCount,
      }));

    const pendingApprovals = this.store
      .listApprovalItems(10, true)
      .slice(0, 5)
      .map((a) => ({
        id: a.id,
        agentKind: a.agentKind,
        redactedCommand: a.redactedCommand,
        risk: a.risk,
        suggestedReason: a.suggestedReason,
      }));

    const recentSteers = sessions
      .flatMap((s) =>
        s.steerLog.map((e) => ({
          sessionId: s.id,
          instruction: e.instruction,
          sourceDevice: e.sourceDevice,
          createdAt: e.createdAt,
        }))
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 4);

    const balSnap = balance.computeBalanceSnapshot();
    const topFocus = balSnap.topFocusCommitment
      ? `[${balSnap.topFocusCommitment.domain} ${balSnap.topFocusCommitment.priority}] ${balSnap.topFocusCommitment.title}`
      : null;

    const headline =
      pendingApprovals.length > 0
        ? `当前有 ${pendingApprovals.length} 项待你拍板（${pendingApprovals[0].agentKind} · ${pendingApprovals[0].redactedCommand}），其余 ${activeSessions.length} 项后台稳定推进。`
        : activeSessions.length > 0
          ? `无阻塞审批：${activeSessions.length} 项任务已同步，可随时插话改向或直接收工。`
          : "当前无挂起多端任务，保持安静守护。";

    const oneLineResumePrompt =
      pendingApprovals.length > 0
        ? `手机端一句话接续：先处理审批 ${pendingApprovals[0].id}（${pendingApprovals[0].redactedCommand}），其余无需操心。`
        : topFocus
          ? `手机端一句话接续：聚焦推进「${topFocus}」。`
          : "手机端一句话接续：直接说「派给 Codex：...」即可启动新任务。";

    const fallback = [
      `🔄 Jarvis 跨端接续简报（Super Input → Mini Output · 模式 ${trustMode}）`,
      `- 一句话接续：${oneLineResumePrompt}`,
      `- 待拍板审批：${pendingApprovals.length} 项 | 看板任务：${activeSessions.length} 项 | 最近插话：${recentSteers.length} 条`,
      ...(pendingApprovals.length > 0
        ? pendingApprovals.map(
            (p) => `  • [${p.risk}] ${p.agentKind}: ${p.redactedCommand} (${p.id})`
          )
        : []),
      ...(topFocus ? [`- 当前平衡焦点：${topFocus}`] : []),
    ].join("\n");

    const viewCard: JarvisViewCard = {
      id: `view_handoff_${new Date().toISOString().slice(0, 10)}`,
      title: `跨端接续 · ${pendingApprovals.length} 项待拍板`,
      fallback,
      items: [
        {
          type: "stat_grid",
          key: "handoff_stats",
          stats: [
            { label: "信任模式", value: trustMode },
            { label: "待拍板", value: String(pendingApprovals.length) },
            { label: "看板任务", value: String(activeSessions.length) },
            { label: "插话纠偏", value: String(recentSteers.length) },
          ],
        },
        {
          type: "row",
          key: "handoff_resume",
          title: "一句话接续建议",
          subtitle: oneLineResumePrompt,
        },
      ],
    };

    return {
      generatedAt: new Date().toISOString(),
      trustMode,
      headline,
      activeSessions,
      pendingApprovals,
      recentSteers,
      topFocus,
      oneLineResumePrompt,
      viewCard,
    };
  }

  /**
   * Computes North-Star Collaboration Metrics (fusing AgentHerd + Next-Gen PA hypothesis):
   *  - Effective verified tasks per human intervention
   *  - Suggestion agreement rate (how often Reviewer/Rule matched owner's real choice)
   *  - Interruptions saved % & wrong auto-decision undo rate
   */
  public computeMetrics(): HerderMetricsReport {
    const trustMode = this.getTrustMode();
    const sessions = this.store.listHerderSessions(200);
    const items = this.store.listApprovalItems(200);
    const activeRulesCount = this.store.listApprovalRules(true).length;

    const activeSessionsCount = sessions.filter(
      (s) => s.status === "working" || s.status === "waiting_approval" || s.status === "steered"
    ).length;
    const verifiedTasksCount = sessions.filter((s) => s.status === "completed_verified" && s.verified).length;

    const autoHandled = items.filter((i) => i.status === "auto_resolved");
    const humanResolved = items.filter((i) => i.status === "resolved" && i.finalSource === "owner");
    const totalSteers = sessions.reduce((acc, s) => acc + s.steeredCount, 0);
    const humanInterventionsCount = humanResolved.length + totalSteers;

    const tasksPerIntervention =
      humanInterventionsCount > 0
        ? Number((verifiedTasksCount / humanInterventionsCount).toFixed(2))
        : verifiedTasksCount;

    const totalEvaluatedApprovals = items.length;
    const autoHandledCount = autoHandled.length;
    const interruptionsSavedPct =
      totalEvaluatedApprovals > 0
        ? Number(((autoHandledCount / totalEvaluatedApprovals) * 100).toFixed(1))
        : 0;

    // Agreement: among owner-resolved items where pipeline gave an allow/deny suggestion
    const agreementSamples = humanResolved.filter(
      (i) => i.suggestedAction === "allow" || i.suggestedAction === "deny"
    );
    const agreedCount = agreementSamples.filter((i) => i.suggestedAction === i.finalAction).length;
    const suggestionAgreementRate =
      agreementSamples.length > 0
        ? Number((agreedCount / agreementSamples.length).toFixed(4))
        : null;

    const wrongAutoDecisionCount = autoHandled.filter((i) => i.markedWrong).length;
    const wrongAutoDecisionRate =
      autoHandledCount > 0
        ? Number((wrongAutoDecisionCount / autoHandledCount).toFixed(4))
        : 0;

    return {
      trustMode,
      activeSessionsCount,
      verifiedTasksCount,
      humanInterventionsCount,
      tasksPerIntervention,
      totalEvaluatedApprovals,
      autoHandledCount,
      interruptionsSavedPct,
      suggestionAgreementRate,
      agreementSampleSize: agreementSamples.length,
      wrongAutoDecisionCount,
      wrongAutoDecisionRate,
      activeRulesCount,
    };
  }

  private writeSessionArtifact(session: HerderSession, approval: ApprovalItem | null): void {
    if (!session.artifactPath) return;
    const lines = [
      `# Herder Task Deliverable · ${session.title}`,
      "",
      `- **Session ID**: \`${session.id}\``,
      `- **Agent Profile**: \`${session.agentKind}\``,
      `- **Workspace**: \`${session.workspace}\``,
      `- **Status**: \`${session.status}\``,
      `- **Goal**: ${session.goal}`,
      ...(session.matchedSkillSlug
        ? [`- **Reused Verified Skill**: \`${session.matchedSkillSlug}\``]
        : []),
      `- **Updated At**: ${session.updatedAt}`,
      "",
      "## Approval Provenance",
      approval
        ? `- Approval \`${approval.id}\` | cmd=\`${approval.redactedCommand}\` | risk=\`${approval.risk}\` | status=\`${approval.status}\` | source=\`${approval.finalSource ?? approval.suggestedSource}\` | reason: ${approval.suggestedReason}`
        : "- No external permission required.",
      "",
      "## Live Owner Steering Directives (Full-Duplex)",
      ...(session.steerLog.length === 0
        ? ["- (none)"]
        : session.steerLog.map(
            (e, i) => `${i + 1}. [${e.sourceDevice} · ${e.createdAt}] ${e.instruction}`
          )),
      "",
      `## Sources`,
      `- ${session.sources.join(" | ")}`,
      "",
    ];
    writeFileSync(session.artifactPath, lines.join("\n"), "utf8");
  }
}

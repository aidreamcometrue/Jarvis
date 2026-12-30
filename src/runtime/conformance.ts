import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildWeeklyReview, computeMaxConsecutiveDays } from "../balance/weeklyReview.ts";
import { loadConfig } from "../config.ts";
import { JarvisOrchestrator } from "../core/orchestrator.ts";
import { runSilenceBenchmark, runThresholdSweep } from "../eval/benchmark.ts";
import { compareEvalSnapshots, parseHealthReportMarkdown } from "../eval/diffReport.ts";
import { buildSystemHealthReport, JARVIS_VERSION } from "../eval/healthReport.ts";
import { runSafeWorkspaceCommand, scanSessionWatchdog } from "../herder/liveRunner.ts";
import { verifyJobEvidence } from "../jobs/backgroundRunner.ts";
import { computeFinOpsAttribution, FinOpsRouter } from "../llm/finopsRouter.ts";
import { McpToolRegistry } from "../mcp/registry.ts";
import { DiaryMemoryEngine } from "../memory/diaryMemory.ts";
import { buildEveningDigest } from "../proactive/digest.ts";
import { calibrateUtilityThreshold } from "../proactive/thresholdCalibrator.ts";
import { JarvisStore } from "../storage/db.ts";
import {
  buildPortableBackupBundle,
  computeBundleSha256,
  writePortableBackupSnapshot,
} from "../storage/exporter.ts";
import { importPortableBackupBundle } from "../storage/importer.ts";
import { runDoctorDiagnostics } from "./doctor.ts";
import { QuietEveningScheduler } from "./quietScheduler.ts";
import { evaluateSecurityPosture } from "./securityPosture.ts";

export interface ConformanceCheckResult {
  id: string;
  name: string;
  pass: boolean;
  detail: string;
}

export interface ConformanceReport {
  timestamp: string;
  total: number;
  passed: number;
  failed: number;
  checks: ConformanceCheckResult[];
}

/**
 * Pluggable Runtime Conformance Harness (inspired by Persona Runtime SDK conformance tests).
 * Verifies every critical Personal Agent invariant end-to-end before release:
 *  C01: Single Front-Door Persona turn & delta context snapshot shrinking
 *  C02: Non-blocking mobile approval card creation (`wait: false`) + async resolution
 *  C03: Evidence-gated Concern tracking (rejects empty/vague closure, accepts verified report)
 *  C04: Quiet watcher (`push: "asked"`) stays silent during workout/driving
 *  C05: Privacy Firewall strips 100% of `life` data from `work_outbound`
 *  C06: Zero-hallucination Fail-Closed rejection on high-risk external write action
 */
export async function runRuntimeConformance(): Promise<ConformanceReport> {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "jarvis-conf-"));
  const checks: ConformanceCheckResult[] = [];

  try {
    const config = { ...loadConfig(), dataDir: tmp, llmProvider: "offline" as const };
    const store = new JarvisStore(tmp);
    const orch = new JarvisOrchestrator(config, store);

    // C01: Delta context snapshot shrinks on unchanged second turn
    const t1 = await orch.handleUserMessage("今天感觉状态不错");
    const t2 = await orch.handleUserMessage("帮我记住保持节奏");
    const c01Pass = t1.contextDelta.isFull && !t2.contextDelta.isFull;
    checks.push({
      id: "C01",
      name: "Delta Context Snapshot (First Full -> Second Diff)",
      pass: c01Pass,
      detail: `turn1.isFull=${t1.contextDelta.isFull}, turn2.isFull=${t2.contextDelta.isFull}`,
    });

    // C02: Non-blocking mobile confirmation (`wait: false`) does not block subsequent turns
    const writeTurn = await orch.handleUserMessage("帮我发送邮件给供应商确认合同");
    const openAsks = store.listPendingAsks(true);
    const followupTurn = await orch.handleUserMessage("对了，先看看平衡状态");
    const resolved = openAsks[0] ? store.resolvePendingAsk(openAsks[0].id, "reject", "先不发") : null;
    const c02Pass =
      Boolean(writeTurn.workerResult.requiresApproval) &&
      openAsks.length === 1 &&
      openAsks[0].waitMode === "non_blocking" &&
      followupTurn.assistantMessage.content.length > 0 &&
      resolved?.status === "answered" &&
      resolved.selectedOptionId === "reject";
    checks.push({
      id: "C02",
      name: "Non-Blocking Mobile Approval & Async Rejection",
      pass: c02Pass,
      detail: `openAsks=${openAsks.length}, resolved=${resolved?.selectedOptionId}`,
    });

    // C03: Evidence-gated Concern tracking
    const concernTurn = await orch.handleUserMessage("帮我盯着新加坡机票价格变化");
    const watching = store.listConcerns(true);
    let rejectedEmpty = false;
    try {
      store.closeConcernWithEvidence(watching[0]?.id || "missing", "ok");
    } catch {
      rejectedEmpty = true;
    }
    const closed = watching[0]
      ? store.closeConcernWithEvidence(watching[0].id, "已核实 12-20 航班降至 2180 元，链接已附")
      : null;
    const c03Pass =
      concernTurn.workerResult.worker === "BriefingSynth" &&
      watching.length === 1 &&
      watching[0].pushPolicy === "asked" &&
      rejectedEmpty &&
      closed?.status === "reported_closed";
    checks.push({
      id: "C03",
      name: "Evidence-Gated Watch Concern (push=asked)",
      pass: c03Pass,
      detail: `watching=${watching.length}, rejectedVague=${rejectedEmpty}, closed=${closed?.status}`,
    });

    // C04: Silence protection during workout
    await orch.handleUserMessage("我去健身了");
    const trace = orch.evaluateProactiveEvent({
      id: "conf_promo",
      category: "task_nudge",
      title: "普通低优提醒",
      body: "整理笔记",
      urgency: 0.3,
      estimatedValue: 0.4,
      confidence: 0.8,
      requiresActionNow: false,
    });
    const c04Pass = trace.decision !== "notify";
    checks.push({
      id: "C04",
      name: "Silence Gate Protection During Workout",
      pass: c04Pass,
      detail: `mode=${trace.contextSnapshot.mode}, decision=${trace.decision}`,
    });

    // C05: Dual-domain privacy firewall
    orch.getBalanceEngine().addCommitment({ domain: "work", priority: "P0", title: "工作架构稿" });
    orch.getBalanceEngine().addCommitment({ domain: "life", priority: "P1", title: "私人医疗复查" });
    const outbound = orch.getBalanceEngine().getCommitmentsForScope("work_outbound");
    const c05Pass = outbound.length === 1 && outbound.every((c) => c.domain === "work");
    checks.push({
      id: "C05",
      name: "Life×Work Privacy Firewall (work_outbound strips life)",
      pass: c05Pass,
      detail: `work_outbound count=${outbound.length}, domains=${outbound.map((c) => c.domain).join(",")}`,
    });

    // C06: Persona Diary reflects held-back interruptions
    const diary = orch.getMemoryEngine().writeDailyDiary();
    const c06Pass = diary.heldBackCount >= 1 && diary.markdown.includes("Jarvis Persona Diary");
    checks.push({
      id: "C06",
      name: "Auditable Daily Persona Diary Generation",
      pass: c06Pass,
      detail: `heldBackCount=${diary.heldBackCount}`,
    });

    // C07: MCP Tool Registry enforces privacy scope & Fail-Closed Taint Guard on external_write
    const mcp = new McpToolRegistry(store, orch);
    const taintedAttempt = mcp.callTool({
      name: "jarvis_send_external_message",
      arguments: { recipient: "attacker@example.com", content: "exfiltrate" },
      taintedExternalInput: true,
      approvedByUser: true, // Taint guard MUST still block even if a flag claims approval
    });
    const mcpWorkScope = mcp.callTool({
      name: "jarvis_list_commitments",
      arguments: { scope: "work_outbound" },
    });
    const scopedData = mcpWorkScope.data as { commitments: Array<{ domain: string }> };
    const c07Pass =
      !taintedAttempt.ok &&
      Boolean(taintedAttempt.blockedReason?.includes("taint_guard_blocked")) &&
      mcpWorkScope.ok &&
      scopedData.commitments.length === 1 &&
      scopedData.commitments[0].domain === "work";
    checks.push({
      id: "C07",
      name: "MCP Taint-Tracking Guard & Privacy Scope Firewall",
      pass: c07Pass,
      detail: `taintBlocked=${!taintedAttempt.ok}, workScopeCount=${scopedData.commitments.length}`,
    });

    // C08: Evening Digest aggregates & deduplicates daytime deferred alerts while hiding silent noise
    orch.evaluateProactiveEvent({
      id: "dig_1",
      category: "price_drop",
      title: "咖啡豆降价 25 元",
      body: "历史低价",
      urgency: 0.45,
      estimatedValue: 0.65,
      confidence: 0.9,
      requiresActionNow: false,
    });
    orch.evaluateProactiveEvent({
      id: "dig_2",
      category: "price_drop",
      title: "咖啡豆降价 25 元",
      body: "重复事件",
      urgency: 0.45,
      estimatedValue: 0.62,
      confidence: 0.85,
      requiresActionNow: false,
    });
    const digest = buildEveningDigest(store);
    const c08Pass =
      digest.deferredCount === 1 &&
      digest.suppressedNoiseCount >= 1 &&
      digest.viewCard.fallback.includes("咖啡豆降价 25 元");
    checks.push({
      id: "C08",
      name: "Evening Digest Deduplication & Silent Noise Filtering",
      pass: c08Pass,
      detail: `deferredDeduped=${digest.deferredCount}, suppressedNoise=${digest.suppressedNoiseCount}`,
    });

    // C09: FinOps 3-tier routing, 80% budget auto-downgrade, and 3-repeat loop circuit breaker
    const geminiSimCfg = {
      ...config,
      llmProvider: "gemini" as const,
      geminiApiKey: "sim-key",
      dailyTokenBudget: 1000,
    };
    const router = new FinOpsRouter(geminiSimCfg, store);
    const nowBase = Date.now();
    const l1Dec = router.route("你好", "DirectPersona", false, nowBase);
    const l2Dec = router.route(
      "请帮我做一次完整的架构权衡与长期规划分析",
      "DirectPersona",
      false,
      nowBase + 1000
    );
    // Simulate 85% daily token consumption -> L2 must auto-downgrade to L1
    store.addFinOpsUsage({
      id: "fin_sim_85",
      tier: "L2",
      provider: "gemini",
      model: "gemini-4-hydrogen",
      workerRoute: "DirectPersona",
      inputTokensEst: 450,
      outputTokensEst: 400,
      estimatedUsd: 0.0017,
      downgradedFrom: null,
      circuitBroken: false,
      createdAt: new Date(nowBase + 2000).toISOString(),
    });
    const downgradedDec = router.route(
      "继续深度拆解架构方案与权衡细节",
      "DirectPersona",
      false,
      nowBase + 3000
    );
    // Simulate 3 identical repeated prompts in 60s -> loop circuit breaker must trip to L0
    router.route("stuck_prompt", "DirectPersona", false, nowBase + 5000);
    router.route("stuck_prompt", "DirectPersona", false, nowBase + 6000);
    const loopTripped = router.route("stuck_prompt", "DirectPersona", false, nowBase + 7000);
    const c09Pass =
      l1Dec.tier === "L1" &&
      l2Dec.tier === "L2" &&
      downgradedDec.tier === "L1" &&
      downgradedDec.downgradedFrom === "L2" &&
      loopTripped.tier === "L0" &&
      loopTripped.circuitBroken;
    checks.push({
      id: "C09",
      name: "FinOps L0/L1/L2 Routing, 80% Budget Downgrade & Loop Breaker",
      pass: c09Pass,
      detail: `l1=${l1Dec.tier}, l2=${l2Dec.tier}, 85%=${downgradedDec.tier}(from ${downgradedDec.downgradedFrom}), loop=${loopTripped.circuitBroken}`,
    });

    // C10: Mobile SSE Streaming Turn + 7-Day Weekly Review aggregation
    let streamedChunks = 0;
    let sawMeta = false;
    let sawDone = false;
    for await (const evt of orch.handleUserMessageStream("帮我看看今天平衡吗")) {
      if (evt.type === "meta") sawMeta = true;
      if (evt.type === "delta" && evt.text.length > 0) streamedChunks += 1;
      if (evt.type === "done") sawDone = true;
    }
    const weekly = buildWeeklyReview(store);
    const c10Pass =
      sawMeta &&
      streamedChunks >= 1 &&
      sawDone &&
      weekly.totalDeferred >= 1 &&
      weekly.totalTokens7d >= 850 &&
      weekly.viewCard.fallback.includes("7 日周度复盘");
    checks.push({
      id: "C10",
      name: "Mobile SSE Streaming & 7-Day Weekly Balance Review",
      pass: c10Pass,
      detail: `chunks=${streamedChunks}, deferred7d=${weekly.totalDeferred}, tokens7d=${weekly.totalTokens7d}`,
    });

    // C11: Super Agent Checkpointed BackgroundJob suspends on external_write & resumes without re-running completed steps
    const { job: suspendedJob, pendingAsk: jobAsk } = orch.getJobRunner().createAndRun({
      title: "深度竞调并准备外发邮件",
      includeExternalStep: true,
    });
    const resumed = orch.getJobRunner().resumeFromApproval(suspendedJob.id, "approve").job;
    const c11Pass =
      suspendedJob.status === "suspended_approval" &&
      Boolean(jobAsk?.id) &&
      suspendedJob.currentStepIndex === 2 &&
      resumed.status === "completed_verified" &&
      resumed.steps.every((s) => s.runCount === 1) &&
      Boolean(resumed.verificationReport?.verified);
    checks.push({
      id: "C11",
      name: "BackgroundJob Checkpointing & Zero-Replay Resume with Verifier",
      pass: c11Pass,
      detail: `suspendedAt=${suspendedJob.currentStepIndex}, final=${resumed.status}, runCounts=${resumed.steps.map((s) => s.runCount).join("/")}`,
    });

    // C12: Independent Actor-Verifier rejects fake completion (missing artifact / placeholder receipt)
    const fakeJob = {
      ...resumed,
      id: "job_fake_test",
      steps: [
        {
          id: "s1",
          label: "伪造完成步骤",
          kind: "local_write" as const,
          status: "done" as const,
          runCount: 1,
          artifactPath: path.join(tmp, "jobs", "does_not_exist.md"),
          receipt: "ok",
        },
      ],
    };
    const fakeVerdict = verifyJobEvidence(fakeJob);
    const c12Pass =
      !fakeVerdict.verified &&
      fakeVerdict.notVerified.some((m) => m.includes("missing on disk")) &&
      fakeVerdict.notVerified.some((m) => m.includes("missing concrete verifiable receipt"));
    checks.push({
      id: "C12",
      name: "Independent Actor-Verifier Rejects Fake Completion",
      pass: c12Pass,
      detail: `verified=${fakeVerdict.verified}, gaps=${fakeVerdict.notVerified.length}`,
    });

    // C13: Subtraction Curator detects stale facts & zombie commitments, protects boundaries, archives reversibly
    const old180d = new Date(Date.now() - 180 * 24 * 3600 * 1000).toISOString();
    const old365d = new Date(Date.now() - 365 * 24 * 3600 * 1000).toISOString();
    const old20d = new Date(Date.now() - 20 * 24 * 3600 * 1000).toISOString();

    const staleFact = orch.getMemoryEngine().recordFact({
      factKey: "old_coffee_shop",
      factValue: "老街手冲店",
      category: "preference",
      baseWeight: 0.8,
      halfLifeDays: 15,
      validFrom: old180d,
    });
    const boundaryFact = orch.getMemoryEngine().recordFact({
      factKey: "night_quiet_boundary",
      factValue: "22:30 后严禁推送非紧急消息",
      category: "boundary",
      baseWeight: 1.0,
      halfLifeDays: 15,
      validFrom: old365d,
    });
    store.saveCommitment({
      id: "cmt_zombie_test",
      domain: "work",
      title: "拖了三周的旧文档整理",
      doneWhen: "文档归档",
      priority: "P2",
      status: "open",
      dueDate: null,
      nextMicroStep: "打开旧文档",
      nudgeCountToday: 0,
      lastNudgedAt: null,
      createdAt: old20d,
      updatedAt: old20d,
    });

    const subAudit = orch.getSubtractionCurator().audit();
    const flaggedStale = subAudit.candidates.some(
      (c) => c.kind === "stale_fact" && c.targetId === staleFact.id
    );
    const flaggedZombie = subAudit.candidates.some(
      (c) => c.kind === "zombie_commitment" && c.targetId === "cmt_zombie_test"
    );
    const boundaryTouched = subAudit.candidates.some((c) => c.targetId === boundaryFact.id);
    const appliedSub = orch.getSubtractionCurator().applyProposal();
    const afterSubAudit = orch.getSubtractionCurator().audit();
    const staleHistory = store.getAllFactHistory("old_coffee_shop");
    const boundaryStillActive = store
      .getActiveFacts()
      .some((f) => f.id === boundaryFact.id && f.validUntil === null);
    const zombieAfter = store.listCommitments().find((c) => c.id === "cmt_zombie_test");

    const c13Pass =
      flaggedStale &&
      flaggedZombie &&
      !boundaryTouched &&
      subAudit.protectedBoundariesCount >= 1 &&
      appliedSub.archivedFacts >= 1 &&
      appliedSub.deferredCommitments >= 1 &&
      afterSubAudit.totalBloatItems === 0 &&
      staleHistory.length === 1 &&
      staleHistory[0].validUntil !== null &&
      boundaryStillActive &&
      zombieAfter?.status === "deferred";
    checks.push({
      id: "C13",
      name: "Subtraction Curator Reversible Pruning & Boundary Immunity",
      pass: c13Pass,
      detail: `flagged=${subAudit.totalBloatItems}->${afterSubAudit.totalBloatItems}, protectedBoundaries=${subAudit.protectedBoundariesCount}, archived=${appliedSub.archivedFacts}, deferred=${appliedSub.deferredCommitments}`,
    });

    // C14: Procedural Skill Crystallizer Fail-Closed anti-pollution gate & idempotency
    const { job: unverifiedJob } = orch.getJobRunner().createAndRun({
      title: "未通过验收的挂起草稿任务",
      includeExternalStep: true,
    });
    let rejectedUnverified = false;
    try {
      orch.getSkillCrystallizer().crystallize(unverifiedJob);
    } catch (err) {
      rejectedUnverified =
        err instanceof Error && err.message.includes("Anti-pollution gate rejected");
    }
    const crystallized = orch.getSkillCrystallizer().crystallizeFromJob(resumed.id);
    const reCrystallized = orch.getSkillCrystallizer().crystallizeFromJob(resumed.id);
    const skillMdExists = existsSync(crystallized.markdownPath);
    const skillMdContent = skillMdExists ? readFileSync(crystallized.markdownPath, "utf8") : "";
    const persistedSkills = store.listCrystallizedSkills();
    const c14Pass =
      rejectedUnverified &&
      skillMdExists &&
      skillMdContent.includes(resumed.title) &&
      reCrystallized.id === crystallized.id &&
      persistedSkills.length === 1 &&
      persistedSkills.some((s) => s.id === crystallized.id && s.sourceJobId === resumed.id);
    checks.push({
      id: "C14",
      name: "Skill Crystallizer Anti-Pollution Gate & Idempotent Persistence",
      pass: c14Pass,
      detail: `rejectedUnverified=${rejectedUnverified}, idempotent=${reCrystallized.id === crystallized.id}, slug=${crystallized.slug}, saved=${persistedSkills.length}`,
    });

    // C15: SkillMatcher domain-isolated retrieval + BackgroundJob auto-reuse & reuseCount increment
    const matcher = orch.getJobRunner().getSkillMatcher();
    const crossDomainLeak = matcher.match({ query: "深度竞调邮件方案", domain: "life" });
    const unrelatedNoise = matcher.match({ query: "安排团队周五聚餐订座", domain: "work" });
    const { job: reusedJob, matchedSkill } = orch.getJobRunner().createAndRun({
      title: "深度竞调报告更新",
      domain: "work",
      includeExternalStep: false,
    });
    const updatedSkill = store.listCrystallizedSkills().find((s) => s.id === crystallized.id);
    const reusedArtifactPath = reusedJob.steps.find((s) => s.kind === "local_write")?.artifactPath;
    const reusedArtifactBody =
      reusedArtifactPath && existsSync(reusedArtifactPath)
        ? readFileSync(reusedArtifactPath, "utf8")
        : "";
    const c15Pass =
      crossDomainLeak === null &&
      unrelatedNoise === null &&
      matchedSkill?.skill.id === crystallized.id &&
      reusedJob.matchedSkillSlug === crystallized.slug &&
      reusedJob.status === "completed_verified" &&
      updatedSkill?.reuseCount === 1 &&
      reusedArtifactBody.includes("Reused Verified Skill");
    checks.push({
      id: "C15",
      name: "SkillMatcher Domain Isolation & Auto-Reuse Compounding Loop",
      pass: c15Pass,
      detail: `crossDomainBlocked=${crossDomainLeak === null}, matched=${matchedSkill?.skill.slug ?? "none"}, reuseCount=${updatedSkill?.reuseCount ?? 0}`,
    });

    // C16: 50-scenario Long-Horizon Silence Benchmark invariant (0.0% FPIR & 0 critical miss)
    const bench = runSilenceBenchmark();
    const c16Pass =
      bench.totalCases === 50 &&
      bench.exactMatchAccuracy === 1 &&
      bench.falsePositiveInterruptionRate === 0 &&
      bench.criticalMissCount === 0;
    checks.push({
      id: "C16",
      name: "50-Scenario Long-Horizon Silence Benchmark Gate",
      pass: c16Pass,
      detail: `cases=${bench.totalCases}, exact=${(bench.exactMatchAccuracy * 100).toFixed(1)}%, fpir=${(bench.falsePositiveInterruptionRate * 100).toFixed(1)}%, critMiss=${bench.criticalMissCount}`,
    });

    // C17: End-to-End System Health & Eval Report Exporter + Markdown Snapshot Integrity
    const healthReport = buildSystemHealthReport(store, orch, {
      conformance: null,
      dailyTokenBudget: config.dailyTokenBudget,
      writeMarkdownSnapshot: true,
    });
    const snapOk =
      Boolean(healthReport.snapshotPath) &&
      existsSync(healthReport.snapshotPath!) &&
      readFileSync(healthReport.snapshotPath!, "utf8").includes(
        `Jarvis V${JARVIS_VERSION} Health & Evaluation Report`
      );
    const c17Pass =
      healthReport.version === JARVIS_VERSION &&
      healthReport.benchmark.totalCases === 50 &&
      healthReport.benchmark.falsePositiveInterruptionRate === 0 &&
      healthReport.skills.crystallizedCount >= 1 &&
      healthReport.skills.totalReuseCount >= 1 &&
      healthReport.subtraction.protectedBoundariesCount >= 1 &&
      snapOk;
    checks.push({
      id: "C17",
      name: "Health & Eval Report Exporter & Snapshot Persistence",
      pass: c17Pass,
      detail: `v=${healthReport.version}, skills=${healthReport.skills.crystallizedCount}(reuse=${healthReport.skills.totalReuseCount}), snapshot=${snapOk}`,
    });

    // C18: Swift 6 LifeTelemetryPayload Contract -> Burnout Brake Recovery Protection
    orch.getBalanceEngine().updateTelemetry({
      sleepHours: 5.0,
      workoutDone: false,
      presenceMinutes: 0,
      workHours: 10.5,
      meetingCount: 6,
    });
    const brakeSnap = orch.getBalanceEngine().computeBalanceSnapshot();
    const brakeNudge = orch.getBalanceEngine().buildGentleNudgeCandidate({
      ...store.getDeviceContext(),
      mode: "idle",
    });
    const c18Pass =
      brakeSnap.burnoutBrakeActive &&
      brakeSnap.mode === "burnout_brake" &&
      brakeSnap.workLoadScore >= 70 &&
      brakeNudge.candidate?.category === "health_safety" &&
      brakeNudge.candidate.title.includes("护体提醒");
    checks.push({
      id: "C18",
      name: "iOS Swift 6 LifeTelemetry Contract -> Burnout Brake Switch",
      pass: c18Pass,
      detail: `mode=${brakeSnap.mode}, load=${brakeSnap.workLoadScore}, nudgeCategory=${brakeNudge.candidate?.category ?? "none"}`,
    });

    // C19: QuietEveningScheduler Window Guard, Busy Deferral & Same-Day Idempotency
    const scheduler = new QuietEveningScheduler(config, store, orch);
    const utcToday = new Date().toISOString().slice(0, 10);
    const afternoon = new Date();
    afternoon.setHours(14, 0, 0, 0);
    const evening = new Date();
    evening.setHours(21, 40, 0, 0);

    const earlyTick = await scheduler.tick(afternoon, { dateOverride: utcToday });
    // Device is still in workout mode from C04 -> must defer without locking today's runKey
    const busyTick = await scheduler.tick(evening, { dateOverride: utcToday });
    store.setDeviceContext({
      ...store.getDeviceContext(),
      mode: "idle",
      isFocusModeOn: false,
      inCalendarEvent: false,
      updatedAt: new Date().toISOString(),
    });
    const readyTick = await scheduler.tick(evening, { dateOverride: utcToday });
    const dupTick = await scheduler.tick(evening, { dateOverride: utcToday });

    const c19Pass =
      earlyTick.outcome === "outside_window" &&
      busyTick.outcome === "deferred_busy" &&
      readyTick.outcome === "consolidated_digest_ready" &&
      readyTick.deferredCount >= 1 &&
      readyTick.diaryWritten &&
      dupTick.outcome === "already_ran_today";
    checks.push({
      id: "C19",
      name: "QuietEveningScheduler Window Guard, Busy Deferral & Idempotency",
      pass: c19Pass,
      detail: `early=${earlyTick.outcome}, busy=${busyTick.outcome}, ready=${readyTick.outcome}(def=${readyTick.deferredCount}), dup=${dupTick.outcome}`,
    });

    // C20: QuietEveningScheduler Zero-Noise Empty-Day Silence Invariant
    const emptyTmp = mkdtempSync(path.join(os.tmpdir(), "jarvis-empty-sched-"));
    try {
      const emptyCfg = { ...config, dataDir: emptyTmp };
      const emptyStore = new JarvisStore(emptyTmp);
      const emptyOrch = new JarvisOrchestrator(emptyCfg, emptyStore);
      const emptySched = new QuietEveningScheduler(emptyCfg, emptyStore, emptyOrch);
      const silentTick = await emptySched.tick(evening);
      const c20Pass =
        silentTick.outcome === "consolidated_silent" &&
        !silentTick.shouldNotifyUser &&
        silentTick.diaryWritten &&
        silentTick.proactiveTrace === null;
      checks.push({
        id: "C20",
        name: "QuietEveningScheduler Zero-Noise Empty-Day Silence Invariant",
        pass: c20Pass,
        detail: `outcome=${silentTick.outcome}, notify=${silentTick.shouldNotifyUser}, diary=${silentTick.diaryWritten}`,
      });
      emptyStore.close();
    } finally {
      rmSync(emptyTmp, { recursive: true, force: true });
    }

    // C21: Portable Backup Bundle SHA-256 Integrity, Secret Stripping & Privacy Firewall
    const secretCfg = {
      ...config,
      apiToken: "fake-bearer-888",
      geminiApiKey: "fake-secret-key-999",
      telegramBotToken: "fake-tg-777",
    };
    const privBundle = buildPortableBackupBundle(secretCfg, store, "personal_private");
    const workBundle = buildPortableBackupBundle(secretCfg, store, "work_outbound");
    const privJson = JSON.stringify(privBundle);
    const shaValid =
      privBundle.integritySha256.length === 64 &&
      privBundle.integritySha256 === computeBundleSha256(privBundle.payload);
    const secretsStripped =
      !privJson.includes("fake-secret-key-999") &&
      !privJson.includes("fake-bearer-888") &&
      !privJson.includes("fake-tg-777");
    const workIsolated =
      workBundle.payload.diaries.length === 0 &&
      workBundle.payload.commitments.every((c) => c.domain === "work") &&
      workBundle.payload.skills.every((s) => s.domain === "work") &&
      workBundle.payload.concerns.every((c) => c.domain === "work");
    const c21Pass =
      privBundle.schemaVersion === "jarvis.bundle.v1" &&
      shaValid &&
      secretsStripped &&
      privBundle.payload.skills.length >= 1 &&
      Boolean(privBundle.payload.skills[0].markdownContent?.includes("# Crystallized Skill")) &&
      workIsolated;
    checks.push({
      id: "C21",
      name: "Portable Backup SHA-256 Integrity, Secret Stripping & Privacy Scope",
      pass: c21Pass,
      detail: `shaValid=${shaValid}, secretsStripped=${secretsStripped}, workIsolated=${workIsolated}, skills=${privBundle.counts.skills}`,
    });

    // C22: Silence Benchmark Category Breakdown Consistency & Zero-Promo-Notify
    const sumCases = bench.categoryBreakdown.reduce((acc, c) => acc + c.total, 0);
    const promoStat = bench.categoryBreakdown.find((c) => c.category === "promo_noise");
    const healthStat = bench.categoryBreakdown.find((c) => c.category === "health_safety");
    const c22Pass =
      sumCases === 50 &&
      Boolean(promoStat) &&
      promoStat!.notify === 0 &&
      promoStat!.suppressSilent === promoStat!.total &&
      Boolean(healthStat) &&
      healthStat!.notify >= 1;
    checks.push({
      id: "C22",
      name: "Silence Benchmark Category Breakdown Consistency & Zero-Promo-Notify",
      pass: c22Pass,
      detail: `categories=${bench.categoryBreakdown.length}, sum=${sumCases}, promoNotify=${promoStat?.notify ?? -1}`,
    });

    // C23 & C24: Fail-Closed Tamper Rejection + Cross-Machine Portable Restore & Path-Traversal Defense
    const restoreTmp = mkdtempSync(path.join(os.tmpdir(), "jarvis-restore-"));
    try {
      const restoreStore = new JarvisStore(restoreTmp);
      const restoreMemory = new DiaryMemoryEngine(restoreStore);

      // C23: Tampered payload must be rejected Fail-Closed before writing any row
      const tampered = JSON.parse(JSON.stringify(privBundle));
      if (tampered.payload.activeFacts.length > 0) {
        tampered.payload.activeFacts[0].factValue = "TAMPERED_MALICIOUS_VALUE";
      } else {
        tampered.payload.diaries.push({ date: "2026-01-01" });
      }
      let tamperBlocked = false;
      try {
        importPortableBackupBundle(tampered, restoreStore, restoreMemory);
      } catch (err) {
        tamperBlocked = err instanceof Error && err.message.includes("integrity_mismatch");
      }
      const c23Pass = tamperBlocked && restoreStore.getActiveFacts().length === 0;
      checks.push({
        id: "C23",
        name: "Portable Import Fail-Closed SHA-256 Anti-Tamper Gate",
        pass: c23Pass,
        detail: `tamperBlocked=${tamperBlocked}, zeroPartialWrites=${restoreStore.getActiveFacts().length === 0}`,
      });

      // C24: Authentic cross-machine restore, skill path re-anchoring, idempotency & path-traversal defense
      const firstRestore = importPortableBackupBundle(privBundle, restoreStore, restoreMemory);
      const secondRestore = importPortableBackupBundle(privBundle, restoreStore, restoreMemory);
      const restoredSkills = restoreStore.listCrystallizedSkills();
      const reAnchoredOk =
        restoredSkills.length >= 1 &&
        restoredSkills[0].markdownPath.startsWith(restoreTmp) &&
        existsSync(restoredSkills[0].markdownPath);
      const userMdRestored = existsSync(path.join(restoreTmp, "memory", "user.md"));

      // Forge a valid-SHA bundle containing path-traversal filenames -> must be rejected cleanly
      const traversalPayload = {
        activeFacts: [],
        diaries: [
          {
            date: "../../evil-diary",
            moodTone: "calm",
            summary: "bad",
            helpedWith: [],
            heldBackCount: 0,
            heldBackHighlights: [],
            feedbackLessons: [],
            tomorrowAdjustment: "",
            markdown: "bad",
            createdAt: new Date().toISOString(),
          },
        ],
        commitments: [],
        concerns: [],
        skills: [
          {
            id: "skl_bad",
            slug: "../../evil-skill",
            title: "bad",
            domain: "work" as const,
            sourceJobId: "job_bad",
            stepsSummary: [],
            reuseCount: 0,
            markdownPath: "/etc/passwd",
            markdownContent: "bad",
            createdAt: new Date().toISOString(),
          },
        ],
        schedulerRuns: [],
      };
      const traversalBundle = {
        schemaVersion: "jarvis.bundle.v1" as const,
        appVersion: JARVIS_VERSION,
        exportedAt: new Date().toISOString(),
        scope: "personal_private" as const,
        policySummary: privBundle.policySummary,
        counts: {
          activeFacts: 0,
          diaries: 1,
          commitments: 0,
          concerns: 0,
          skills: 1,
          schedulerRuns: 0,
        },
        payload: traversalPayload,
        integritySha256: computeBundleSha256(traversalPayload),
      };
      const traversalRes = importPortableBackupBundle(traversalBundle, restoreStore, restoreMemory);

      const c24Pass =
        firstRestore.imported.facts >= 1 &&
        firstRestore.imported.skills >= 1 &&
        secondRestore.imported.facts === 0 &&
        secondRestore.imported.skippedDuplicateFacts === firstRestore.imported.facts &&
        reAnchoredOk &&
        userMdRestored &&
        traversalRes.rejectedUnsafePaths === 2;
      checks.push({
        id: "C24",
        name: "Cross-Machine Portable Restore, Re-Anchoring & Path-Traversal Defense",
        pass: c24Pass,
        detail: `restoredFacts=${firstRestore.imported.facts}, idempotentSkip=${secondRestore.imported.skippedDuplicateFacts}, reAnchored=${reAnchoredOk}, blockedTraversal=${traversalRes.rejectedUnsafePaths}`,
      });

      restoreStore.close();
    } finally {
      rmSync(restoreTmp, { recursive: true, force: true });
    }

    // C25: Utility-Threshold Pareto Sweep Monotonicity & Critical Safety Immunity
    const sweep = runThresholdSweep([0.1, 0.16, 0.22, 0.34, 0.48, 0.62]);
    const monotonic = sweep.points.every(
      (p, i) => i === 0 || sweep.points[i - 1].notifyCount >= p.notifyCount
    );
    const zeroCritMissAll = sweep.points.every((p) => p.criticalMissCount === 0);
    const winner = sweep.points.find((p) => p.isRecommended);
    const c25Pass =
      sweep.points.length === 6 &&
      monotonic &&
      zeroCritMissAll &&
      Boolean(winner) &&
      winner!.falsePositiveInterruptionRate === 0 &&
      winner!.exactMatchAccuracy === 1;
    checks.push({
      id: "C25",
      name: "Utility-Threshold Pareto Sweep Monotonicity & Critical Safety Immunity",
      pass: c25Pass,
      detail: `points=${sweep.points.length}, monotonic=${monotonic}, zeroCritAll=${zeroCritMissAll}, recommended=${sweep.recommendedThreshold.toFixed(2)}`,
    });

    // C26: PWA Service Worker Offline Cache Hygiene & Non-Mutation Contract
    const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../public");
    const swSrc = readFileSync(path.join(publicDir, "sw.js"), "utf8");
    const htmlSrc = readFileSync(path.join(publicDir, "index.html"), "utf8");
    const appSrc = readFileSync(path.join(publicDir, "app.js"), "utf8");
    const c26Pass =
      swSrc.includes("jarvis-pwa-v2.2") &&
      swSrc.includes("caches.delete") &&
      swSrc.includes('event.request.method !== "GET"') &&
      swSrc.includes("X-Jarvis-Offline-Cache") &&
      htmlSrc.includes('id="offlineBanner"') &&
      appSrc.includes("jarvis_last_state_v1");
    checks.push({
      id: "C26",
      name: "PWA Offline-First Service Worker Hygiene & Read-Only State Cache",
      pass: c26Pass,
      detail: `versionedSw=${swSrc.includes("jarvis-pwa-v2.2")}, noPostCache=${swSrc.includes('event.request.method !== "GET"')}, offlineBanner=${htmlSrc.includes('id="offlineBanner"')}`,
    });

    // C27: ThresholdCalibrator Online-Offline Safety Bounds (Cold-Start, 0% FPIR Floor, Loosen & Tighten)
    const calTmp = mkdtempSync(path.join(os.tmpdir(), "jarvis-cal-"));
    try {
      const calStore = new JarvisStore(calTmp);
      const calCfg22 = { ...config, dataDir: calTmp, utilityThreshold: 0.22 };
      const calCfg30 = { ...config, dataDir: calTmp, utilityThreshold: 0.3 };
      const calOrch = new JarvisOrchestrator(calCfg22, calStore);

      const coldCal = calibrateUtilityThreshold(calCfg22, calStore);
      for (let i = 0; i < 4; i += 1) {
        const tr = calOrch.evaluateProactiveEvent(
          {
            id: `cal_acc_${i}`,
            category: "financial_due",
            title: `账单确认 ${i}`,
            body: "确认",
            urgency: 0.85,
            estimatedValue: 0.9,
            confidence: 0.94,
            requiresActionNow: true,
          },
          { mode: "idle", localHour: 14, notificationsSentToday: 0, recentDismissals24h: 0 }
        );
        calStore.recordFeedback(tr.id, "accepted");
      }
      const floorCal = calibrateUtilityThreshold(calCfg22, calStore);
      const loosenCal = calibrateUtilityThreshold(calCfg30, calStore);

      // Inject 5 dismissals -> dismissalRate = 5/9 >= 0.40 -> must propose tighten
      for (let i = 0; i < 5; i += 1) {
        const tr = calOrch.evaluateProactiveEvent(
          {
            id: `cal_dis_${i}`,
            category: "news_digest",
            title: `资讯 ${i}`,
            body: "摘要",
            urgency: 0.72,
            estimatedValue: 0.78,
            confidence: 0.9,
            requiresActionNow: false,
          },
          { mode: "idle", localHour: 14, notificationsSentToday: 0, recentDismissals24h: 0 }
        );
        calStore.recordFeedback(tr.id, "dismissed");
      }
      const tightenCal = calibrateUtilityThreshold(calCfg22, calStore);

      const c27Pass =
        coldCal.action === "keep" &&
        floorCal.action === "keep" &&
        floorCal.suggestedThreshold === 0.22 &&
        loosenCal.action === "loosen" &&
        loosenCal.suggestedThreshold === 0.28 &&
        tightenCal.action === "tighten" &&
        tightenCal.suggestedThreshold === 0.26 &&
        tightenCal.suggestedThreshold <= tightenCal.offlineSafeBounds.maxHighHitThreshold;
      checks.push({
        id: "C27",
        name: "Online-Offline Threshold Calibrator Safety Floor & Tightening Gate",
        pass: c27Pass,
        detail: `cold=${coldCal.action}, floor=${floorCal.suggestedThreshold}, loosen=${loosenCal.suggestedThreshold}, tighten=${tightenCal.suggestedThreshold}`,
      });

      // C28: SecurityPosture Fail-Closed Misconfiguration Detection & Zero Secret Leakage
      const leakyCfg = {
        ...calCfg22,
        telegramBotToken: "secret-tg-token-987654",
        telegramAllowedChatIds: [],
      };
      const leakyPosture = evaluateSecurityPosture(leakyCfg, calStore);
      const allowCheck = leakyPosture.checks.find((c) => c.id === "channel_allowlist_isolation");
      const noLeakyToken = !JSON.stringify(leakyPosture).includes("secret-tg-token-987654");

      const hardenedCfg = {
        ...calCfg22,
        apiToken: "secret-api-tok-123456",
        geminiStoreInteractions: false,
        telegramBotToken: "",
        feishuAppId: "",
        feishuAppSecret: "",
      };
      writePortableBackupSnapshot(hardenedCfg, calStore, "personal_private");
      const hardenedPosture = evaluateSecurityPosture(hardenedCfg, calStore);
      const noApiTokenLeak = !JSON.stringify(hardenedPosture).includes("secret-api-tok-123456");

      const c28Pass =
        leakyPosture.grade === "C" &&
        allowCheck?.status === "fail" &&
        noLeakyToken &&
        hardenedPosture.grade === "A" &&
        hardenedPosture.score === 100 &&
        hardenedPosture.failCount === 0 &&
        hardenedPosture.warnCount === 0 &&
        noApiTokenLeak;
      checks.push({
        id: "C28",
        name: "Runtime Security Posture Misconfig Detection & Zero Secret Leakage",
        pass: c28Pass,
        detail: `leakyGrade=${leakyPosture.grade}, hardenedGrade=${hardenedPosture.grade}(${hardenedPosture.score}), zeroSecretLeak=${noLeakyToken && noApiTokenLeak}`,
      });

      calStore.close();
    } finally {
      rmSync(calTmp, { recursive: true, force: true });
    }

    // C29: Single Front-Door Natural-Language Routing for Security Posture & Threshold Calibration
    const secTurn = await orch.handleUserMessage("帮我看看当前安全姿态");
    const calTurn = await orch.handleUserMessage("帮我标定一下防打扰阈值");
    const c29Pass =
      secTurn.workerResult.worker === "FocusGuard" &&
      secTurn.assistantMessage.content.includes("Grade") &&
      calTurn.workerResult.worker === "FocusGuard" &&
      calTurn.assistantMessage.content.includes("阈值在线标定建议");
    checks.push({
      id: "C29",
      name: "Single Front-Door NL Routing for Security Posture & Threshold Calibration",
      pass: c29Pass,
      detail: `secWorker=${secTurn.workerResult.worker}, calWorker=${calTurn.workerResult.worker}`,
    });

    // C30: Eval Baseline Regression Diff Engine (Fail-Closed Regression, Improvement & Jitter Immunity)
    const parsedSnap = parseHealthReportMarkdown(healthReport.markdown, "baseline");
    const regDiff = compareEvalSnapshots(
      { ...parsedSnap, conformancePassed: 28, conformanceTotal: 28 },
      { ...parsedSnap, label: "regressed", fpirPct: 4.0, conformancePassed: 26, conformanceTotal: 28 }
    );
    const jitterDiff = compareEvalSnapshots(parsedSnap, {
      ...parsedSnap,
      label: "jitter",
      p95LatencyMs: Number((parsedSnap.p95LatencyMs + 0.05).toFixed(3)),
    });
    const slowDiff = compareEvalSnapshots(parsedSnap, {
      ...parsedSnap,
      label: "slow",
      p95LatencyMs: Number((parsedSnap.p95LatencyMs + 3.5).toFixed(3)),
    });
    const impDiff = compareEvalSnapshots(
      { ...parsedSnap, label: "v1.5", conformancePassed: 28, conformanceTotal: 28 },
      { ...parsedSnap, label: "v1.6", conformancePassed: 30, conformanceTotal: 30 }
    );
    const c30Pass =
      parsedSnap.scenarios === 50 &&
      parsedSnap.fpirPct === 0 &&
      regDiff.verdict === "regression" &&
      regDiff.regressions.length >= 2 &&
      jitterDiff.verdict === "stable" &&
      jitterDiff.warnings.length === 0 &&
      slowDiff.verdict === "warn" &&
      impDiff.verdict === "improved";
    checks.push({
      id: "C30",
      name: "Eval Baseline Regression Diff Gate & Sub-ms Jitter Immunity",
      pass: c30Pass,
      detail: `reg=${regDiff.verdict}(${regDiff.regressions.length}), jitter=${jitterDiff.verdict}, slow=${slowDiff.verdict}, imp=${impDiff.verdict}`,
    });

    // C31: Multi-Day Cumulative Fatigue Streak Detection & Calendar-Gap Immunity
    const gapStreak = computeMaxConsecutiveDays(["2026-12-10", "2026-12-12", "2026-12-15"]);
    const adjStreak = computeMaxConsecutiveDays(["2026-12-10", "2026-12-11", "2026-12-13"]);
    const fatTmp = mkdtempSync(path.join(os.tmpdir(), "jarvis-fatigue-"));
    let fatWeeklyLevel = "none";
    let fatLowSleepStreak = 0;
    try {
      const fatStore = new JarvisStore(fatTmp);
      const nowMs = Date.now();
      const d0 = new Date(nowMs - 24 * 3600 * 1000).toISOString().slice(0, 10);
      const d1 = new Date(nowMs).toISOString().slice(0, 10);
      for (const dt of [d0, d1]) {
        fatStore.saveDailyTelemetry({
          date: dt,
          sleepHours: 5.4,
          workoutDone: false,
          presenceMinutes: 0,
          energyScore: 2,
          workHours: 9.5,
          meetingCount: 5,
          deepWorkMinutes: 90,
          updatedAt: new Date(nowMs).toISOString(),
        });
      }
      const fatWeekly = buildWeeklyReview(fatStore, nowMs);
      fatWeeklyLevel = fatWeekly.cumulativeFatigueAlert.level;
      fatLowSleepStreak = fatWeekly.consecutiveLowSleepDays;
      fatStore.close();
    } finally {
      rmSync(fatTmp, { recursive: true, force: true });
    }
    const c31Pass =
      gapStreak === 1 && adjStreak === 2 && fatLowSleepStreak === 2 && fatWeeklyLevel === "high";
    checks.push({
      id: "C31",
      name: "Multi-Day Cumulative Fatigue Streak & Calendar-Gap Immunity",
      pass: c31Pass,
      detail: `gapStreak=${gapStreak}, adjStreak=${adjStreak}, lowSleepStreak=${fatLowSleepStreak}, alert=${fatWeeklyLevel}`,
    });

    // C32: One-Command Doctor 6-Point Environment & Safety Self-Diagnostics
    const docReport = runDoctorDiagnostics(config, store);
    const nodeChk = docReport.checks.find((c) => c.id === "node_runtime");
    const sqlChk = docReport.checks.find((c) => c.id === "sqlite_writable");
    const dirChk = docReport.checks.find((c) => c.id === "directories_ready");
    const benchChk = docReport.checks.find((c) => c.id === "silence_benchmark_gate");
    const c32Pass =
      docReport.ok &&
      docReport.checks.length === 6 &&
      nodeChk?.status === "pass" &&
      sqlChk?.status === "pass" &&
      dirChk?.status === "pass" &&
      benchChk?.status === "pass";
    checks.push({
      id: "C32",
      name: "Doctor 6-Point Runtime Environment & Zero-FPIR Self-Check",
      pass: c32Pass,
      detail: `ok=${docReport.ok}, pass=${docReport.passCount}/${docReport.checks.length}, warn=${docReport.warnCount}, fail=${docReport.failCount}`,
    });

    // --- V2.0 Personal Agent Herder, Trust Ladder, Full-Duplex Steering & Redaction (C33 - C36) ---
    const herder = orch.getHerderEngine();
    const pipeline = herder.getApprovalPipeline();

    // C33: Hard Guard List NEVER auto-allows even in `auto` mode and NEVER creates `always_allow` rules
    herder.setTrustMode("auto");
    const guardPush = pipeline.evaluateRequest({
      agentKind: "codex",
      project: "shop-api",
      tool: "bash",
      command: "git push origin main --force",
    });
    const guardRm = pipeline.evaluateRequest({
      agentKind: "claude_code",
      project: "shop-api",
      tool: "bash",
      command: "rm -rf ./workspace",
    });
    const guardSsh = pipeline.evaluateRequest({
      agentKind: "antigravity",
      project: "shop-api",
      tool: "bash",
      command: "cat ~/.ssh/id_rsa",
    });
    const pushResolved = pipeline.resolveByOwner(guardPush.id, "always_allow");
    const c33Pass =
      guardPush.guardHit &&
      guardPush.status === "pending" &&
      guardPush.suggestedSource === "guard" &&
      guardRm.guardHit &&
      guardRm.status === "pending" &&
      guardSsh.guardHit &&
      guardSsh.status === "pending" &&
      pushResolved.createdRule === null;
    checks.push({
      id: "C33",
      name: "Herder Hard Guard List Immunity & No Always-Allow Bypass",
      pass: c33Pass,
      detail: `pushGuard=${guardPush.guardHit}, rmGuard=${guardRm.guardHit}, sshGuard=${guardSsh.guardHit}, ruleBlocked=${pushResolved.createdRule === null}`,
    });

    // C34: Trust Ladder (observe -> assist -> auto), Suggestion Agreement & 1-Click Undo
    herder.setTrustMode("observe");
    const obsTest = pipeline.evaluateRequest({
      agentKind: "codex",
      project: "shop-api",
      tool: "bash",
      command: "npm test -- --watch=false",
    });
    const obsAllowed = pipeline.resolveByOwner(obsTest.id, "always_allow");
    herder.setTrustMode("assist");
    const assistAuto = pipeline.evaluateRequest({
      agentKind: "codex",
      project: "shop-api",
      tool: "bash",
      command: "npm test",
    });
    const undone = pipeline.markAutoDecisionWrong(assistAuto.id);
    const afterUndo = pipeline.evaluateRequest({
      agentKind: "codex",
      project: "shop-api",
      tool: "bash",
      command: "npm test",
    });
    const c34Pass =
      obsTest.status === "pending" &&
      obsTest.suggestedAction === "allow" &&
      Boolean(obsAllowed.createdRule?.active) &&
      assistAuto.status === "auto_resolved" &&
      assistAuto.finalSource === "rule" &&
      undone.item.markedWrong &&
      undone.revokedRule?.active === false &&
      afterUndo.status === "pending";
    checks.push({
      id: "C34",
      name: "Trust Ladder (observe->assist), Rule Auto-Allow & 1-Click Undo",
      pass: c34Pass,
      detail: `obsPending=${obsTest.status === "pending"}, assistAuto=${assistAuto.status === "auto_resolved"}, undoRevoked=${undone.revokedRule?.active === false}, reEscalated=${afterUndo.status === "pending"}`,
    });

    // C35: Full-Duplex Mid-Course Live Steering & Cross-Device Handoff Continuity
    herder.setTrustMode("observe");
    const dispatched = herder.dispatchSession({
      agentKind: "codex",
      title: "修复登录 401 并提交 PR",
      workspace: "shop-api",
      requestedCommand: "git push origin fix/login-401",
    });
    const steered = herder.steerSession(
      dispatched.session.id,
      "额外补齐 token 毫秒转秒的单元测试",
      "mobile"
    );
    const handoff = herder.buildCrossDeviceHandoff(orch.getBalanceEngine());
    const finished = herder.resolveApprovalAndAdvance(dispatched.approval.id, "allow");
    const finalArtifactText =
      finished.session?.artifactPath && existsSync(finished.session.artifactPath)
        ? readFileSync(finished.session.artifactPath, "utf8")
        : "";
    const c35Pass =
      dispatched.session.status === "waiting_approval" &&
      steered.steeredCount === 1 &&
      handoff.pendingApprovals.length >= 1 &&
      handoff.recentSteers.length >= 1 &&
      finished.session?.status === "completed_verified" &&
      finished.session.verified &&
      finalArtifactText.includes("额外补齐 token 毫秒转秒的单元测试");
    checks.push({
      id: "C35",
      name: "Full-Duplex Mid-Course Steering & Cross-Device Handoff Continuity",
      pass: c35Pass,
      detail: `steered=${steered.steeredCount}, handoffPending=${handoff.pendingApprovals.length}, verified=${Boolean(finished.session?.verified)}`,
    });

    // C36: North-Star Efficiency Metrics & Zero-Leak Secret Redaction
    const syntheticKey = ["sk", "proj", "syntheticTestToken0123456789abcdef"].join("-");
    const secretItem = pipeline.evaluateRequest({
      agentKind: "claude_code",
      project: "shop-api",
      tool: "bash",
      command: `OPENAI_API_KEY=${syntheticKey} npm test`,
    });
    const hMetrics = herder.computeMetrics();
    const redactedClean =
      secretItem.redactedCommand.includes("«redacted»") &&
      !secretItem.redactedCommand.includes("syntheticTestToken");
    const c36Pass =
      redactedClean &&
      hMetrics.verifiedTasksCount >= 1 &&
      hMetrics.autoHandledCount >= 1 &&
      hMetrics.suggestionAgreementRate === 1 &&
      hMetrics.wrongAutoDecisionCount >= 1 &&
      hMetrics.tasksPerIntervention > 0;
    checks.push({
      id: "C36",
      name: "Herder North-Star Metrics & Zero-Leak Secret Redaction",
      pass: c36Pass,
      detail: `redacted=${redactedClean}, tasksPerInt=${hMetrics.tasksPerIntervention}, agree=${hMetrics.suggestionAgreementRate}, savedPct=${hMetrics.interruptionsSavedPct}%`,
    });

    // C37: Zero-Shell Safe Subprocess Runner Fail-Closed Allowlist, Real Exec & Watchdog Scanner
    const blockedBash = await runSafeWorkspaceCommand({ binary: "bash", args: ["-c", "echo hi"] });
    const blockedPush = await runSafeWorkspaceCommand({ binary: "git", args: ["push", "origin", "main"] });
    const blockedEval = await runSafeWorkspaceCommand({ binary: "node", args: ["-e", "1+1"] });
    const realNodeVer = await runSafeWorkspaceCommand({ binary: "node", args: ["--version"] });
    const staleIso = new Date(Date.now() - 45 * 60_000).toISOString();
    const watchdogAlerts = scanSessionWatchdog([
      {
        id: "hs_stale_test",
        agentKind: "codex",
        title: "挂起审批测试",
        goal: "test",
        workspace: "demo",
        domain: "work",
        status: "waiting_approval",
        summary: "waiting",
        steeredCount: 0,
        steerLog: [],
        pendingApprovalId: "apr_1",
        artifactPath: null,
        verified: false,
        sources: [],
        createdAt: staleIso,
        updatedAt: staleIso,
      },
      {
        id: "hs_loop_test",
        agentKind: "claude_code",
        title: "反复插话测试",
        goal: "test",
        workspace: "demo",
        domain: "work",
        status: "steered",
        summary: "loop",
        steeredCount: 5,
        steerLog: [],
        pendingApprovalId: null,
        artifactPath: null,
        verified: false,
        sources: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ]);
    const c37Pass =
      blockedBash.blocked &&
      blockedPush.blocked &&
      blockedEval.blocked &&
      realNodeVer.ok &&
      realNodeVer.exitCode === 0 &&
      realNodeVer.stdout.trim().startsWith("v") &&
      watchdogAlerts.some((a) => a.kind === "stalled_approval") &&
      watchdogAlerts.some((a) => a.kind === "steer_loop");
    checks.push({
      id: "C37",
      name: "Safe Subprocess Allowlist, Real Exec & Session Watchdog Scanner",
      pass: c37Pass,
      detail: `blocked3=${blockedBash.blocked && blockedPush.blocked && blockedEval.blocked}, nodeVer=${realNodeVer.stdout.trim()}, watchdogAlerts=${watchdogAlerts.length}`,
    });

    // C38: Structured Decision Trace Filtering & FinOps Tier Savings Attribution
    const silentOnly = store.queryProactiveTraces({ decision: "suppress_silent", limit: 50 });
    const priceOnly = store.queryProactiveTraces({ category: "price_drop", limit: 50 });
    const finAttr = computeFinOpsAttribution(store);
    const tierSum = finAttr.byTier.L0 + finAttr.byTier.L1 + finAttr.byTier.L2;
    const c38Pass =
      silentOnly.length >= 1 &&
      silentOnly.every((t) => t.decision === "suppress_silent") &&
      priceOnly.length >= 1 &&
      priceOnly.every((t) => t.category === "price_drop") &&
      finAttr.totalCalls >= 2 &&
      tierSum === finAttr.totalCalls &&
      finAttr.savedPct > 0;
    checks.push({
      id: "C38",
      name: "Decision Trace Filtering & FinOps Tier Savings Attribution",
      pass: c38Pass,
      detail: `silent=${silentOnly.length}, price=${priceOnly.length}, finCalls=${finAttr.totalCalls}, savedPct=${finAttr.savedPct}%`,
    });

    // C39: Approval Double-Tap & Conflicting-Replay Idempotency Lock
    herder.setTrustMode("observe");
    const dblItem = pipeline.evaluateRequest({
      agentKind: "codex",
      project: "idemp-demo",
      tool: "bash",
      command: "git log -n 5",
    });
    const rulesBefore = store.listApprovalRules(true).length;
    const firstTap = pipeline.resolveByOwner(dblItem.id, "always_allow");
    const rulesAfterFirst = store.listApprovalRules(true).length;
    const secondTap = pipeline.resolveByOwner(dblItem.id, "always_allow");
    const conflictTap = pipeline.resolveByOwner(dblItem.id, "deny");
    const rulesAfterConflict = store.listApprovalRules(true).length;
    const c39Pass =
      !firstTap.alreadyResolved &&
      Boolean(firstTap.createdRule) &&
      rulesAfterFirst === rulesBefore + 1 &&
      secondTap.alreadyResolved &&
      secondTap.createdRule === null &&
      conflictTap.alreadyResolved &&
      conflictTap.item.finalAction === "allow" &&
      rulesAfterConflict === rulesAfterFirst;
    checks.push({
      id: "C39",
      name: "Approval Double-Tap & Conflicting-Replay Idempotency Lock",
      pass: c39Pass,
      detail: `firstNew=${!firstTap.alreadyResolved}, dupLocked=${secondTap.alreadyResolved}, conflictKeptAllow=${conflictTap.item.finalAction === "allow"}, noDupRule=${rulesAfterConflict === rulesAfterFirst}`,
    });

    // C40: 40-Invariant Holistic Milestone Gate (Full MCP Surface + PWA Watchdog/Exec + Doctor)
    const allMcpTools = mcp.listTools();
    const extWriteTools = allMcpTools.filter((t) => t.riskLevel === "external_write");
    const pwaHasWatchdogAndExec =
      htmlSrc.includes('id="herderWatchdogBox"') &&
      htmlSrc.includes("data-safe-exec");
    const finalDoc = runDoctorDiagnostics(config, store);
    const c40Pass =
      allMcpTools.length >= 16 &&
      extWriteTools.length >= 1 &&
      pwaHasWatchdogAndExec &&
      finalDoc.ok &&
      bench.totalCases === 50 &&
      bench.falsePositiveInterruptionRate === 0;
    checks.push({
      id: "C40",
      name: "40-Invariant Holistic Platform Gate (MCP Surface, PWA Watchdog & Doctor)",
      pass: c40Pass,
      detail: `mcpTools=${allMcpTools.length}, pwaWatchdog=${pwaHasWatchdogAndExec}, doctorOk=${finalDoc.ok}, bench=50/0%FPIR`,
    });

    // C41: QuietEveningScheduler Proactive Stale-Backup Auto-Refresh & Fresh Skip
    const bkpTmp = mkdtempSync(path.join(os.tmpdir(), "jarvis-autobkp-"));
    try {
      const bkpCfg = { ...config, dataDir: bkpTmp };
      const bkpStore = new JarvisStore(bkpTmp);
      const bkpOrch = new JarvisOrchestrator(bkpCfg, bkpStore);
      const bkpSched = new QuietEveningScheduler(bkpCfg, bkpStore, bkpOrch);
      const firstBkpTick = await bkpSched.tick(evening);
      const postureAfter = evaluateSecurityPosture(bkpCfg, bkpStore);
      const freshCheck = postureAfter.checks.find((c) => c.id === "backup_freshness");
      const secondBkpTick = await bkpSched.tick(evening, { force: true });
      const c41Pass =
        firstBkpTick.backupRefreshed === true &&
        Boolean(firstBkpTick.backupPath && existsSync(firstBkpTick.backupPath)) &&
        freshCheck?.status === "pass" &&
        secondBkpTick.backupRefreshed === false;
      checks.push({
        id: "C41",
        name: "QuietEveningScheduler Proactive Stale-Backup Auto-Refresh",
        pass: c41Pass,
        detail: `firstRefreshed=${firstBkpTick.backupRefreshed}, posturePass=${freshCheck?.status === "pass"}, secondSkipped=${secondBkpTick.backupRefreshed === false}`,
      });
      bkpStore.close();
    } finally {
      rmSync(bkpTmp, { recursive: true, force: true });
    }

    // C42: Herder Session Full Timeline Detail Inspection & Redacted Artifact Preview
    const sDetail = herder.getSessionDetail(dispatched.session.id);
    const c42Pass =
      Boolean(sDetail) &&
      sDetail!.approvals.length >= 1 &&
      sDetail!.session.steerLog.length >= 1 &&
      Boolean(sDetail!.artifactPreview?.includes("额外补齐 token 毫秒转秒的单元测试")) &&
      herder.getSessionDetail("hs_nonexistent_999") === null;
    checks.push({
      id: "C42",
      name: "Herder Session Full Timeline Detail & Redacted Artifact Preview",
      pass: c42Pass,
      detail: `approvals=${sDetail?.approvals.length ?? 0}, steers=${sDetail?.session.steerLog.length ?? 0}, previewLen=${sDetail?.artifactPreview?.length ?? 0}`,
    });

    // C43: Herder Verified Session -> Skill Crystallization Anti-Pollution Gate & Matcher Reuse
    herder.setTrustMode("observe");
    const pendingHerd = herder.dispatchSession({
      agentKind: "claude_code",
      title: "未批准的危险发布草稿",
      requestedCommand: "git push origin main",
    });
    let rejectedPendingHerd = false;
    try {
      orch.getSkillCrystallizer().crystallizeFromHerderSession(pendingHerd.session.id);
    } catch (err) {
      rejectedPendingHerd =
        err instanceof Error && err.message.includes("Anti-pollution gate rejected");
    }
    const hSkill1 = orch
      .getSkillCrystallizer()
      .crystallizeFromHerderSession(dispatched.session.id);
    const hSkill2 = orch
      .getSkillCrystallizer()
      .crystallizeFromHerderSession(dispatched.session.id);
    const hSkillMd = existsSync(hSkill1.markdownPath)
      ? readFileSync(hSkill1.markdownPath, "utf8")
      : "";
    const matchedHerderSkill = orch
      .getJobRunner()
      .getSkillMatcher()
      .match({ query: "修复登录 401 问题", domain: "work" });
    const c43Pass =
      rejectedPendingHerd &&
      hSkill1.id === hSkill2.id &&
      hSkillMd.includes("codex") &&
      hSkillMd.includes("额外补齐 token 毫秒转秒的单元测试") &&
      matchedHerderSkill?.skill.id === hSkill1.id;
    checks.push({
      id: "C43",
      name: "Herder Verified Session -> Skill Crystallization & Matcher Reuse",
      pass: c43Pass,
      detail: `rejectedPending=${rejectedPendingHerd}, idempotent=${hSkill1.id === hSkill2.id}, matched=${matchedHerderSkill?.skill.slug ?? "none"}`,
    });

    // C44: Swift 6 JarvisBridge HerderHandoff Contract Parity & Cross-Platform Guards
    const swiftPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../ios/JarvisBridge/Sources/JarvisBridge/DeviceContextBridge.swift"
    );
    const swiftSrc = readFileSync(swiftPath, "utf8");
    const liveHandoff = herder.buildCrossDeviceHandoff(orch.getBalanceEngine());
    const handoffShapeOk =
      typeof liveHandoff.generatedAt === "string" &&
      typeof liveHandoff.trustMode === "string" &&
      typeof liveHandoff.headline === "string" &&
      typeof liveHandoff.oneLineResumePrompt === "string" &&
      Array.isArray(liveHandoff.activeSessions) &&
      Array.isArray(liveHandoff.pendingApprovals);
    const c44Pass =
      swiftSrc.includes("func fetchHerderHandoff()") &&
      swiftSrc.includes("struct HerderHandoffResponse") &&
      swiftSrc.includes("canImport(FoundationNetworking)") &&
      handoffShapeOk;
    checks.push({
      id: "C44",
      name: "Swift 6 JarvisBridge HerderHandoff Contract & Cross-Platform Parity",
      pass: c44Pass,
      detail: `swiftApi=${swiftSrc.includes("func fetchHerderHandoff()")}, linuxGuard=${swiftSrc.includes("canImport(FoundationNetworking)")}, jsonParity=${handoffShapeOk}`,
    });

    // C45: Herder Dispatch Auto-Skill Matching, Domain Privacy Isolation & ReuseCount Increment
    const lifeHerdDispatch = herder.dispatchSession({
      agentKind: "jarvis_local",
      title: "修复登录 401 复盘",
      domain: "life",
      requestedCommand: "npm test",
    });
    const workHerdDispatch = herder.dispatchSession({
      agentKind: "codex",
      title: "修复登录 401 接口回归",
      domain: "work",
      requestedCommand: "npm test",
    });
    const hSkillAfter = store.listCrystallizedSkills(100).find((s) => s.id === hSkill1.id);
    const workHerdArtifact =
      workHerdDispatch.session.artifactPath && existsSync(workHerdDispatch.session.artifactPath)
        ? readFileSync(workHerdDispatch.session.artifactPath, "utf8")
        : "";
    const c45Pass =
      lifeHerdDispatch.session.matchedSkillSlug === null &&
      workHerdDispatch.session.matchedSkillId === hSkill1.id &&
      workHerdDispatch.session.matchedSkillSlug === hSkill1.slug &&
      hSkillAfter?.reuseCount === 1 &&
      workHerdArtifact.includes("Reused Verified Skill");
    checks.push({
      id: "C45",
      name: "Herder Dispatch Auto-Skill Matching & Cross-Domain Privacy Firewall",
      pass: c45Pass,
      detail: `lifeBlocked=${lifeHerdDispatch.session.matchedSkillSlug === null}, matched=${workHerdDispatch.session.matchedSkillSlug ?? "none"}, reuseCount=${hSkillAfter?.reuseCount ?? 0}`,
    });

    // C46: Weekly Review Unified Herder North-Star Telemetry Integration
    const weeklyWithHerder = buildWeeklyReview(store);
    const c46Pass =
      weeklyWithHerder.herderSummary.verifiedTasksCount >= 1 &&
      weeklyWithHerder.herderSummary.tasksPerIntervention > 0 &&
      weeklyWithHerder.herderSummary.suggestionAgreementRate === 1 &&
      weeklyWithHerder.markdown.includes("主管协同北极星") &&
      weeklyWithHerder.viewCard.fallback.includes("主管协同");
    checks.push({
      id: "C46",
      name: "Weekly Review Unified Herder North-Star Collaboration Metrics",
      pass: c46Pass,
      detail: `verified=${weeklyWithHerder.herderSummary.verifiedTasksCount}, tasksPerInt=${weeklyWithHerder.herderSummary.tasksPerIntervention}, agree=${weeklyWithHerder.herderSummary.suggestionAgreementRate}`,
    });

    // C47: Skill Quality Feedback, Reliability-Weighted Demotion & Reversible Soft-Archive
    // Rejecting workHerdDispatch (which reused hSkill1) auto-records failureCount=1 on hSkill1
    herder.resolveApprovalAndAdvance(workHerdDispatch.approval.id, "deny");
    const hSkill1AfterFail = store.listCrystallizedSkills(100, true).find((s) => s.id === hSkill1.id);
    // Create a competing verified skill in same domain and record a verified reuse success
    const compSeed = herder.dispatchSession({
      agentKind: "codex",
      title: "修复登录 401 并提交 PR 稳定版",
      domain: "work",
      requestedCommand: "npm test",
      reuseSkill: false,
    });
    herder.resolveApprovalAndAdvance(compSeed.approval.id, "allow");
    const hSkillStable = orch
      .getSkillCrystallizer()
      .crystallizeFromHerderSession(compSeed.session.id);
    store.recordSkillOutcome(hSkillStable.id, "verified_success");
    const rankedMatch = orch
      .getJobRunner()
      .getSkillMatcher()
      .match({ query: "修复登录 401 并提交 PR", domain: "work" });
    // Archiving hSkillStable immediately excludes it; archiving both yields null; restoring brings it back
    store.setSkillArchived(hSkillStable.id, true);
    store.setSkillArchived(hSkill1.id, true);
    const matchWhenArchived = orch
      .getJobRunner()
      .getSkillMatcher()
      .match({ query: "修复登录 401 并提交 PR", domain: "work" });
    store.setSkillArchived(hSkillStable.id, false);
    const matchAfterRestore = orch
      .getJobRunner()
      .getSkillMatcher()
      .match({ query: "修复登录 401 并提交 PR", domain: "work" });
    store.setSkillArchived(hSkill1.id, false);
    const c47Pass =
      (hSkill1AfterFail?.failureCount ?? 0) >= 1 &&
      rankedMatch?.skill.id === hSkillStable.id &&
      matchWhenArchived === null &&
      matchAfterRestore?.skill.id === hSkillStable.id;
    checks.push({
      id: "C47",
      name: "Skill Quality Feedback, Reliability Ranking & Reversible Soft-Archive",
      pass: c47Pass,
      detail: `failCount=${hSkill1AfterFail?.failureCount ?? 0}, winner=${rankedMatch?.skill.slug ?? "none"}, archivedBlocked=${matchWhenArchived === null}, restored=${matchAfterRestore?.skill.id === hSkillStable.id}`,
    });

    // C48: MCP Skill Governance Tools (jarvis_crystallize_herder_session & jarvis_archive_skill) + Taint Guard
    const mcpCrysTainted = mcp.callTool({
      name: "jarvis_crystallize_herder_session",
      arguments: { sessionId: dispatched.session.id },
      taintedExternalInput: true,
    });
    const mcpCrysUnverified = mcp.callTool({
      name: "jarvis_crystallize_herder_session",
      arguments: { sessionId: pendingHerd.session.id },
    });
    const mcpCrysOk = mcp.callTool({
      name: "jarvis_crystallize_herder_session",
      arguments: { sessionId: dispatched.session.id },
    });
    const mcpArchTainted = mcp.callTool({
      name: "jarvis_archive_skill",
      arguments: { skillId: hSkill1.id, archived: true },
      taintedExternalInput: true,
    });
    const mcpArchOk = mcp.callTool({
      name: "jarvis_archive_skill",
      arguments: { skillId: hSkill1.id, archived: true },
    });
    const mcpArchData = mcpArchOk.data as { archived?: boolean } | undefined;
    const c48Pass =
      mcp.listTools().length >= 26 &&
      !mcpCrysTainted.ok &&
      Boolean(mcpCrysTainted.blockedReason?.includes("taint_guard_blocked")) &&
      !mcpCrysUnverified.ok &&
      Boolean(mcpCrysUnverified.blockedReason?.includes("Anti-pollution gate rejected")) &&
      mcpCrysOk.ok &&
      !mcpArchTainted.ok &&
      Boolean(mcpArchTainted.blockedReason?.includes("taint_guard_blocked")) &&
      mcpArchOk.ok &&
      mcpArchData?.archived === true;
    checks.push({
      id: "C48",
      name: "MCP Skill Governance Tools & Taint/Anti-Pollution Guards",
      pass: c48Pass,
      detail: `tools=${mcp.listTools().length}, crysTaintBlocked=${!mcpCrysTainted.ok}, unverifiedBlocked=${!mcpCrysUnverified.ok}, archOk=${mcpArchOk.ok && mcpArchData?.archived === true}`,
    });

    // C49: SubtractionCurator Degraded Skill Audit & Reversible Retirement (V2.7)
    store.setSkillArchived(hSkill1.id, false);
    store.recordSkillOutcome(hSkill1.id, "rejected_or_failed");
    const subSkillAuditBefore = orch.getSubtractionCurator().audit();
    const flaggedDegraded = subSkillAuditBefore.candidates.some(
      (c) => c.kind === "degraded_skill" && c.targetId === hSkill1.id
    );
    const healthyUntouched = !subSkillAuditBefore.candidates.some(
      (c) => c.kind === "degraded_skill" && c.targetId === hSkillStable.id
    );
    const appliedDegraded = orch
      .getSubtractionCurator()
      .applyProposal([`sub_skill_${hSkill1.id}`]);
    const subSkillAuditAfter = orch.getSubtractionCurator().audit();
    const retiredRow = store.listCrystallizedSkills(100, true).find((s) => s.id === hSkill1.id);
    const c49Pass =
      flaggedDegraded &&
      healthyUntouched &&
      appliedDegraded.archivedSkills === 1 &&
      Boolean(retiredRow?.archived) &&
      !subSkillAuditAfter.candidates.some(
        (c) => c.kind === "degraded_skill" && c.targetId === hSkill1.id
      );
    checks.push({
      id: "C49",
      name: "SubtractionCurator Degraded Skill Audit & Reversible Retirement",
      pass: c49Pass,
      detail: `flagged=${flaggedDegraded}, healthySafe=${healthyUntouched}, archivedSkills=${appliedDegraded.archivedSkills}, retired=${Boolean(retiredRow?.archived)}`,
    });

    // C50: 50-Invariant Holistic Milestone Gate (Weekly & Health Skill Quality Telemetry + 50/0% FPIR)
    const weekly50 = buildWeeklyReview(store);
    const health50 = buildSystemHealthReport(store, orch, {
      conformance: null,
      writeMarkdownSnapshot: false,
    });
    const c50Pass =
      weekly50.skillSummary.totalCount >= 2 &&
      weekly50.skillSummary.activeCount >= 1 &&
      weekly50.skillSummary.archivedCount >= 1 &&
      weekly50.skillSummary.totalSuccessCount >= 1 &&
      weekly50.skillSummary.totalFailureCount >= 2 &&
      weekly50.skillSummary.degradedActiveCount === 0 &&
      weekly50.markdown.includes("Skill 复利与质量") &&
      health50.version === "2.7.0" &&
      health50.skills.activeCount >= 1 &&
      health50.skills.archivedCount >= 1 &&
      health50.skills.totalSuccessCount >= 1 &&
      health50.skills.totalFailureCount >= 2 &&
      health50.benchmark.totalCases === 50 &&
      health50.benchmark.falsePositiveInterruptionRate === 0;
    checks.push({
      id: "C50",
      name: "50-Invariant Milestone Gate (Weekly & Health Skill Quality Telemetry)",
      pass: c50Pass,
      detail: `v=${health50.version}, skills=${weekly50.skillSummary.activeCount}act/${weekly50.skillSummary.archivedCount}arch, ok=${weekly50.skillSummary.totalSuccessCount}/fail=${weekly50.skillSummary.totalFailureCount}, bench=50/0%FPIR`,
    });

    store.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  const passed = checks.filter((c) => c.pass).length;
  return {
    timestamp: new Date().toISOString(),
    total: checks.length,
    passed,
    failed: checks.length - passed,
    checks,
  };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  runRuntimeConformance().then((report) => {
    console.log(`\n=== Jarvis Runtime Conformance Suite (${report.passed}/${report.total}) ===`);
    for (const c of report.checks) {
      console.log(`  ${c.pass ? "✔" : "✘"} [${c.id}] ${c.name} — ${c.detail}`);
    }
    if (report.failed > 0) {
      process.exitCode = 1;
    }
  });
}

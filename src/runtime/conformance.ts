import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildWeeklyReview } from "../balance/weeklyReview.ts";
import { loadConfig } from "../config.ts";
import { JarvisOrchestrator } from "../core/orchestrator.ts";
import { verifyJobEvidence } from "../jobs/backgroundRunner.ts";
import { FinOpsRouter } from "../llm/finopsRouter.ts";
import { McpToolRegistry } from "../mcp/registry.ts";
import { buildEveningDigest } from "../proactive/digest.ts";
import { JarvisStore } from "../storage/db.ts";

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

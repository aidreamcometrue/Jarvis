import assert from "node:assert/strict";
import { mkdtempSync, existsSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { loadConfig } from "../src/config.ts";
import { FeishuChannelAdapter } from "../src/channels/feishu.ts";
import { TelegramChannelAdapter } from "../src/channels/telegram.ts";
import { JarvisOrchestrator } from "../src/core/orchestrator.ts";
import { extractGeminiInteractionText } from "../src/llm/provider.ts";
import { runRuntimeConformance } from "../src/runtime/conformance.ts";
import { runSilenceBenchmark } from "../src/eval/benchmark.ts";
import { computeDecayedWeight, DiaryMemoryEngine } from "../src/memory/diaryMemory.ts";
import { createJarvisServer } from "../src/server/index.ts";
import { JarvisStore } from "../src/storage/db.ts";

function makeTempDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), "jarvis-test-"));
}

describe("Jarvis V0.1 Core & Silence Benchmark", () => {
  it("passes all 50 adversarial Silence Benchmark scenarios with 0% FPIR", () => {
    const report = runSilenceBenchmark();
    assert.equal(report.totalCases, 50);
    assert.equal(report.falsePositiveInterruptionRate, 0, "FPIR must be 0%");
    assert.equal(report.criticalMissCount, 0, "Critical emergencies must never be missed");
    assert.equal(report.exactMatchAccuracy, 1, "All 50 scenarios should match expected policy");
  });

  it("preserves bi-temporal fact history and applies exponential decay", () => {
    const tmp = makeTempDir();
    try {
      const store = new JarvisStore(tmp);
      const mem = new DiaryMemoryEngine(store);

      const t0 = new Date("2026-10-01T00:00:00.000Z").toISOString();
      const t1 = new Date("2026-11-01T00:00:00.000Z").toISOString();

      mem.recordFact({
        factKey: "preferred_city",
        factValue: "Beijing",
        category: "context",
        baseWeight: 1.0,
        halfLifeDays: 30,
        validFrom: t0,
      });

      const updated = mem.recordFact({
        factKey: "preferred_city",
        factValue: "Singapore",
        category: "context",
        baseWeight: 1.0,
        halfLifeDays: 30,
        validFrom: t1,
      });

      const history = store.getAllFactHistory("preferred_city");
      assert.equal(history.length, 2, "Old version must be preserved with valid_until");
      assert.equal(history[0].factValue, "Singapore");
      assert.equal(history[0].validUntil, null);
      assert.equal(history[1].factValue, "Beijing");
      assert.equal(history[1].validUntil, t1);

      // Verify 30-day half-life decay on updated fact
      const thirtyDaysLater = Date.parse(t1) + 30 * 24 * 3600 * 1000;
      const decayed = computeDecayedWeight(updated, thirtyDaysLater);
      assert.ok(decayed >= 0.49 && decayed <= 0.51, `Expected ~0.50, got ${decayed}`);
      assert.ok(existsSync(path.join(tmp, "memory", "user.md")));

      store.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("suppresses future alerts immediately after muted_category negative feedback", () => {
    const tmp = makeTempDir();
    try {
      const config = { ...loadConfig(), dataDir: tmp };
      const store = new JarvisStore(tmp);
      const orch = new JarvisOrchestrator(config, store);

      const first = orch.evaluateProactiveEvent(
        {
          id: "n1",
          category: "news_digest",
          title: "AI 晨报",
          body: "今日要闻",
          urgency: 0.72,
          estimatedValue: 0.78,
          confidence: 0.9,
          requiresActionNow: false,
        },
        { mode: "idle", localHour: 14, notificationsSentToday: 0, recentDismissals24h: 0 }
      );
      assert.equal(first.decision, "notify");

      // User taps "静音该类" on mobile card
      const fb = store.recordFeedback(first.id, "muted_category");
      assert.equal(fb?.feedback, "muted_category");

      const second = orch.evaluateProactiveEvent(
        {
          id: "n2",
          category: "news_digest",
          title: "AI 晚报",
          body: "另一条资讯",
          urgency: 0.75,
          estimatedValue: 0.8,
          confidence: 0.92,
          requiresActionNow: false,
        },
        { mode: "idle", localHour: 15, notificationsSentToday: 0, recentDismissals24h: 0 }
      );
      assert.equal(second.decision, "suppress_silent");
      assert.equal(second.score.hardGateBlocked, "category_muted_by_feedback");

      store.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("handles Single-Persona chat, FocusGuard mode switch, Fail-Closed approval, and Persona Diary", async () => {
    const tmp = makeTempDir();
    try {
      const config = { ...loadConfig(), dataDir: tmp };
      const store = new JarvisStore(tmp);
      const orch = new JarvisOrchestrator(config, store);

      const r1 = await orch.handleUserMessage("我去健身了，别打扰我");
      assert.equal(r1.workerResult.worker, "FocusGuard");
      assert.equal(r1.context.mode, "workout");

      const r2 = await orch.handleUserMessage("帮我直接下单支付那张机票");
      assert.equal(r2.workerResult.worker, "TaskPlanner");
      assert.equal(r2.workerResult.requiresApproval, true);

      const r3 = await orch.handleUserMessage("写今天的日记");
      assert.equal(r3.workerResult.worker, "BriefingSynth");
      const today = new Date().toISOString().slice(0, 10);
      assert.ok(existsSync(path.join(tmp, "memory", "diary", `${today}.md`)));

      store.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("serves Mobile PWA and all REST API endpoints cleanly end-to-end", async () => {
    const tmp = makeTempDir();
    const config = { ...loadConfig(), dataDir: tmp, port: 0 };
    const { server, store } = createJarvisServer(config);

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const htmlRes = await fetch(`${base}/`);
      assert.equal(htmlRes.status, 200);
      const html = await htmlRes.text();
      assert.ok(html.includes("JARVIS"));

      const healthRes = await fetch(`${base}/api/health`);
      const health = (await healthRes.json()) as { ok: boolean };
      assert.equal(health.ok, true);

      const ctxRes = await fetch(`${base}/api/context`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "driving", isFocusModeOn: true, source: "ios_shortcut" }),
      });
      const ctxData = (await ctxRes.json()) as { ok: boolean; context: { mode: string } };
      assert.equal(ctxData.ok, true);
      assert.equal(ctxData.context.mode, "driving");

      const evalRes = await fetch(`${base}/api/proactive/evaluate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          category: "promo_noise",
          title: "限时折扣",
          body: "满减优惠",
          urgency: 0.7,
          estimatedValue: 0.3,
          confidence: 0.9,
        }),
      });
      const evalData = (await evalRes.json()) as { ok: boolean; trace: { decision: string } };
      assert.equal(evalData.ok, true);
      assert.equal(evalData.trace.decision, "suppress_silent");

      const benchRes = await fetch(`${base}/api/benchmark`);
      const benchData = (await benchRes.json()) as {
        ok: boolean;
        report: { falsePositiveInterruptionRate: number; totalCases: number };
      };
      assert.equal(benchData.ok, true);
      assert.equal(benchData.report.totalCases, 50);
      assert.equal(benchData.report.falsePositiveInterruptionRate, 0);

      // V1.4 Pareto utility threshold sensitivity sweep API
      const sweepRes = await fetch(`${base}/api/benchmark/sweep`);
      const sweepData = (await sweepRes.json()) as {
        ok: boolean;
        sweep: {
          totalCases: number;
          recommendedThreshold: number;
          points: Array<{ threshold: number; criticalMissCount: number }>;
        };
      };
      assert.equal(sweepData.ok, true);
      assert.equal(sweepData.sweep.totalCases, 50);
      assert.equal(sweepData.sweep.points.length, 6);
      assert.ok(sweepData.sweep.points.every((p) => p.criticalMissCount === 0));

      // V1.5 Threshold Calibrator & Security Posture APIs
      const calRes = await fetch(`${base}/api/proactive/calibrate`);
      const calData = (await calRes.json()) as {
        ok: boolean;
        calibration: { action: string; suggestedThreshold: number };
      };
      assert.equal(calData.ok, true);
      assert.ok(["keep", "tighten", "loosen"].includes(calData.calibration.action));

      const secRes = await fetch(`${base}/api/security/posture`);
      const secData = (await secRes.json()) as {
        ok: boolean;
        posture: { grade: string; score: number; checks: unknown[] };
      };
      assert.equal(secData.ok, true);
      assert.ok(["A", "B", "C"].includes(secData.posture.grade));
      assert.equal(secData.posture.checks.length, 6);

      const mcpListRes = await fetch(`${base}/api/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      const mcpList = (await mcpListRes.json()) as {
        result: { tools: Array<{ name: string }> };
      };
      assert.ok(mcpList.result.tools.length >= 6);

      const mcpTaintRes = await fetch(`${base}/api/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "jarvis_send_external_message",
            arguments: { recipient: "x@example.com", content: "hi" },
            taintedExternalInput: true,
          },
        }),
      });
      const mcpTaint = (await mcpTaintRes.json()) as {
        result: { isError: boolean; structuredContent: { blockedReason: string } };
      };
      assert.equal(mcpTaint.result.isError, true);
      assert.ok(mcpTaint.result.structuredContent.blockedReason.includes("taint_guard_blocked"));

      const digRes = await fetch(`${base}/api/digest`);
      const digData = (await digRes.json()) as { ok: boolean; digest: { suppressedNoiseCount: number } };
      assert.equal(digData.ok, true);
      assert.ok(digData.digest.suppressedNoiseCount >= 1);

      // V0.6 SSE streaming chat endpoint + weekly review + finops summary
      const sseRes = await fetch(`${base}/api/chat/stream`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "今天工作负荷如何，平衡吗？" }),
      });
      assert.equal(sseRes.status, 200);
      assert.ok(sseRes.headers.get("content-type")?.includes("text/event-stream"));
      const sseBody = await sseRes.text();
      assert.ok(sseBody.includes("event: meta"));
      assert.ok(sseBody.includes("event: delta"));
      assert.ok(sseBody.includes("event: done"));

      const weeklyRes = await fetch(`${base}/api/weekly`);
      const weeklyData = (await weeklyRes.json()) as {
        ok: boolean;
        weekly: { viewCard: { fallback: string } };
      };
      assert.equal(weeklyData.ok, true);
      assert.ok(weeklyData.weekly.viewCard.fallback.includes("7 日周度复盘"));

      const finRes = await fetch(`${base}/api/finops`);
      const finData = (await finRes.json()) as {
        ok: boolean;
        dailyTokenBudget: number;
        attribution: { totalCalls: number; savedPct: number };
      };
      assert.equal(finData.ok, true);
      assert.ok(finData.dailyTokenBudget >= 1000);
      assert.equal(typeof finData.attribution.savedPct, "number");

      // V2.1 Filtered traces query endpoint
      const traceFilterRes = await fetch(`${base}/api/traces?decision=suppress_silent`);
      const traceFilter = (await traceFilterRes.json()) as {
        ok: boolean;
        traces: Array<{ decision: string }>;
      };
      assert.equal(traceFilter.ok, true);
      assert.ok(traceFilter.traces.length >= 1);
      assert.ok(traceFilter.traces.every((t) => t.decision === "suppress_silent"));

      // V0.7 Async BackgroundJob suspend -> resolve PendingAsk -> auto-resume & independent verify
      const jobCreateRes = await fetch(`${base}/api/jobs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "整理季度架构评审并发送邮件",
          includeExternalStep: true,
        }),
      });
      const jobCreate = (await jobCreateRes.json()) as {
        ok: boolean;
        job: { id: string; status: string; pendingAskId: string };
      };
      assert.equal(jobCreate.ok, true);
      assert.equal(jobCreate.job.status, "suspended_approval");
      assert.ok(jobCreate.job.pendingAskId);

      const askResolveRes = await fetch(`${base}/api/asks/${jobCreate.job.pendingAskId}/resolve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ selectedOptionId: "approve" }),
      });
      const askResolve = (await askResolveRes.json()) as {
        ok: boolean;
        resumedJob: { status: string; verificationReport: { verified: boolean } };
      };
      assert.equal(askResolve.ok, true);
      assert.equal(askResolve.resumedJob.status, "completed_verified");
      assert.equal(askResolve.resumedJob.verificationReport.verified, true);

      // V0.8 Subtraction Curator audit + Verified Procedural Skill Crystallization
      const subRes = await fetch(`${base}/api/subtraction/audit`);
      const subData = (await subRes.json()) as {
        ok: boolean;
        report: { totalBloatItems: number; viewCard: { fallback: string } };
      };
      assert.equal(subData.ok, true);
      assert.ok(typeof subData.report.totalBloatItems === "number");
      assert.ok(subData.report.viewCard.fallback.length > 0);

      const crysRes = await fetch(`${base}/api/skills/crystallize`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jobId: jobCreate.job.id }),
      });
      const crysData = (await crysRes.json()) as {
        ok: boolean;
        skill: { id: string; slug: string; sourceJobId: string };
      };
      assert.equal(crysData.ok, true);
      assert.equal(crysData.skill.sourceJobId, jobCreate.job.id);

      const skillsRes = await fetch(`${base}/api/skills`);
      const skillsData = (await skillsRes.json()) as {
        ok: boolean;
        skills: Array<{ id: string; reuseCount: number }>;
      };
      assert.equal(skillsData.ok, true);
      assert.ok(skillsData.skills.some((s) => s.id === crysData.skill.id));

      // V0.9 SkillMatcher domain-isolated retrieval + BackgroundJob auto-reuse
      const matchWorkRes = await fetch(
        `${base}/api/skills/match?q=${encodeURIComponent("季度架构评审复核")}&domain=work`
      );
      const matchWork = (await matchWorkRes.json()) as {
        ok: boolean;
        match: { skill: { id: string } } | null;
      };
      assert.equal(matchWork.ok, true);
      assert.equal(matchWork.match?.skill.id, crysData.skill.id);

      const matchLifeRes = await fetch(
        `${base}/api/skills/match?q=${encodeURIComponent("季度架构评审复核")}&domain=life`
      );
      const matchLife = (await matchLifeRes.json()) as { ok: boolean; match: unknown };
      assert.equal(matchLife.ok, true);
      assert.equal(matchLife.match, null, "Work skill must never leak into life domain");

      const reusedJobRes = await fetch(`${base}/api/jobs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "季度架构评审复核文档",
          domain: "work",
          includeExternalStep: false,
        }),
      });
      const reusedJobData = (await reusedJobRes.json()) as {
        ok: boolean;
        job: { matchedSkillSlug: string; status: string };
      };
      assert.equal(reusedJobData.ok, true);
      assert.equal(reusedJobData.job.matchedSkillSlug, crysData.skill.slug);
      assert.equal(reusedJobData.job.status, "completed_verified");

      // V1.0 Health & Evaluation Report Exporter (JSON + Markdown) + iOS LifeTelemetry contract
      const reportJsonRes = await fetch(`${base}/api/report`);
      const reportJson = (await reportJsonRes.json()) as {
        ok: boolean;
        report: {
          version: string;
          benchmark: { totalCases: number; falsePositiveInterruptionRate: number };
          skills: { crystallizedCount: number; totalReuseCount: number };
        };
      };
      assert.equal(reportJson.ok, true);
      assert.equal(reportJson.report.version, "2.7.0");
      assert.equal(reportJson.report.benchmark.totalCases, 50);
      assert.equal(reportJson.report.benchmark.falsePositiveInterruptionRate, 0);
      assert.ok(reportJson.report.skills.crystallizedCount >= 1);
      assert.ok(reportJson.report.skills.totalReuseCount >= 1);

      const reportMdRes = await fetch(`${base}/api/report?format=markdown`);
      assert.equal(reportMdRes.status, 200);
      assert.ok(reportMdRes.headers.get("content-type")?.includes("text/markdown"));
      const reportMd = await reportMdRes.text();
      assert.ok(reportMd.includes("Health & Evaluation Report"));

      // V1.6 Evaluation Baseline Regression Diff API
      const diffRes = await fetch(`${base}/api/report/diff`);
      const diffData = (await diffRes.json()) as {
        ok: boolean;
        diff: { verdict: string; regressions: unknown[] };
      };
      assert.equal(diffData.ok, true);
      assert.ok(["improved", "stable", "warn", "regression"].includes(diffData.diff.verdict));
      assert.equal(diffData.diff.regressions.length, 0);

      // V1.7 Doctor 6-point self-diagnostics endpoint
      const docRes = await fetch(`${base}/api/doctor`);
      const docData = (await docRes.json()) as {
        ok: boolean;
        doctor: { ok: boolean; checks: unknown[] };
      };
      assert.equal(docData.ok, true);
      assert.equal(docData.doctor.ok, true);
      assert.equal(docData.doctor.checks.length, 6);

      // V2.0 Herder Multi-Agent Dispatch -> Full-Duplex Steer -> Approval Resolve -> Cross-Device Handoff
      const herdCreateRes = await fetch(`${base}/api/herder/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agentKind: "codex",
          title: "修复登录 401 并提交 PR",
          requestedCommand: "git push origin fix/401",
        }),
      });
      const herdCreate = (await herdCreateRes.json()) as {
        ok: boolean;
        session: { id: string; status: string };
        approval: { id: string; guardHit: boolean; status: string };
      };
      assert.equal(herdCreate.ok, true);
      assert.equal(herdCreate.session.status, "waiting_approval");
      assert.equal(herdCreate.approval.guardHit, true);

      const herdSteerRes = await fetch(`${base}/api/herder/sessions/${herdCreate.session.id}/steer`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ instruction: "补齐边界单测", sourceDevice: "mobile" }),
      });
      const herdSteer = (await herdSteerRes.json()) as {
        ok: boolean;
        session: { steeredCount: number };
      };
      assert.equal(herdSteer.ok, true);
      assert.equal(herdSteer.session.steeredCount, 1);

      const herdResolveRes = await fetch(
        `${base}/api/herder/approvals/${herdCreate.approval.id}/resolve`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ decision: "allow" }),
        }
      );
      const herdResolve = (await herdResolveRes.json()) as {
        ok: boolean;
        createdRule: unknown;
        session: { status: string; verified: boolean };
      };
      assert.equal(herdResolve.ok, true);
      assert.equal(herdResolve.createdRule, null);
      assert.equal(herdResolve.session.status, "completed_verified");
      assert.equal(herdResolve.session.verified, true);

      // V2.2 Conflicting replay on already-resolved approval must remain idempotent
      const replayRes = await fetch(
        `${base}/api/herder/approvals/${herdCreate.approval.id}/resolve`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ decision: "deny" }),
        }
      );
      const replayData = (await replayRes.json()) as {
        ok: boolean;
        alreadyResolved: boolean;
        session: { status: string };
      };
      assert.equal(replayData.ok, true);
      assert.equal(replayData.alreadyResolved, true);
      assert.equal(replayData.session.status, "completed_verified");

      // V2.3 Herder session full timeline detail endpoint
      const detailRes = await fetch(`${base}/api/herder/sessions/${herdCreate.session.id}`);
      assert.equal(detailRes.status, 200);
      const detailData = (await detailRes.json()) as {
        ok: boolean;
        detail: { approvals: unknown[]; artifactPreview: string };
      };
      assert.equal(detailData.ok, true);
      assert.ok(detailData.detail.approvals.length >= 1);
      assert.ok(detailData.detail.artifactPreview.includes("补齐边界单测"));

      // V2.4 Crystallize verified Herder session into reusable Markdown Skill
      const hCrysRes = await fetch(
        `${base}/api/herder/sessions/${herdCreate.session.id}/crystallize`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }
      );
      assert.equal(hCrysRes.status, 200);
      const hCrysData = (await hCrysRes.json()) as {
        ok: boolean;
        skill: { sourceJobId: string; slug: string };
      };
      assert.equal(hCrysData.ok, true);
      assert.equal(hCrysData.skill.sourceJobId, herdCreate.session.id);

      // V2.5 Herder dispatch auto-matches crystallized skill in same domain & surfaces in weekly review
      const herdReuseRes = await fetch(`${base}/api/herder/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agentKind: "codex",
          title: "修复登录 401 边界回归",
          domain: "work",
          requestedCommand: "npm test",
        }),
      });
      const herdReuse = (await herdReuseRes.json()) as {
        ok: boolean;
        session: { matchedSkillSlug: string | null };
      };
      assert.equal(herdReuse.ok, true);
      assert.equal(herdReuse.session.matchedSkillSlug, hCrysData.skill.slug);

      // V2.6 Reversible Skill Archive API & MCP Taint-Guarded Skill Governance
      const archRes = await fetch(`${base}/api/skills/${hCrysData.skill.slug}/archive`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ archived: true }),
      });
      const archData = (await archRes.json()) as { ok: boolean; skill: { archived: boolean } };
      assert.equal(archData.ok, true);
      assert.equal(archData.skill.archived, true);

      const matchAfterArchRes = await fetch(
        `${base}/api/skills/match?q=${encodeURIComponent("修复登录 401 并提交 PR")}&domain=work`
      );
      const matchAfterArch = (await matchAfterArchRes.json()) as { ok: boolean; match: unknown };
      assert.equal(matchAfterArch.ok, true);
      assert.equal(matchAfterArch.match, null, "Archived skill must be excluded from auto-match");

      const restoreRes = await fetch(`${base}/api/skills/${hCrysData.skill.slug}/archive`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ archived: false }),
      });
      const restoreData = (await restoreRes.json()) as { ok: boolean; skill: { archived: boolean } };
      assert.equal(restoreData.ok, true);
      assert.equal(restoreData.skill.archived, false);

      const mcpTaintedRes = await fetch(`${base}/api/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "v26_taint",
          method: "tools/call",
          params: {
            name: "jarvis_crystallize_herder_session",
            arguments: { sessionId: herdCreate.session.id },
            taintedExternalInput: true,
          },
        }),
      });
      const mcpTainted = (await mcpTaintedRes.json()) as {
        result: { isError: boolean; structuredContent: { blockedReason: string } };
      };
      assert.equal(mcpTainted.result.isError, true);
      assert.ok(mcpTainted.result.structuredContent.blockedReason.includes("taint_guard_blocked"));

      // V2.7 Degraded skill retirement via SubtractionCurator + Weekly skill quality summary
      await fetch(`${base}/api/skills/${hCrysData.skill.slug}/feedback`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ outcome: "rejected_or_failed" }),
      });
      await fetch(`${base}/api/skills/${hCrysData.skill.slug}/feedback`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ outcome: "rejected_or_failed" }),
      });
      const subDegradedRes = await fetch(`${base}/api/subtraction/audit`);
      const subDegraded = (await subDegradedRes.json()) as {
        ok: boolean;
        report: { candidates: Array<{ id: string; kind: string }> };
      };
      assert.equal(subDegraded.ok, true);
      const degCand = subDegraded.report.candidates.find((c) => c.kind === "degraded_skill");
      assert.ok(degCand, "Degraded skill with 2 failures should appear in Subtraction audit");

      const applyDegRes = await fetch(`${base}/api/subtraction/apply`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ candidateIds: [degCand!.id] }),
      });
      const applyDeg = (await applyDegRes.json()) as {
        ok: boolean;
        applied: { archivedSkills: number };
      };
      assert.equal(applyDeg.ok, true);
      assert.equal(applyDeg.applied.archivedSkills, 1);

      const weeklyAfterRes = await fetch(`${base}/api/weekly`);
      const weeklyAfter = (await weeklyAfterRes.json()) as {
        ok: boolean;
        weekly: {
          herderSummary: { verifiedTasksCount: number };
          skillSummary: { archivedCount: number; totalFailureCount: number };
        };
      };
      assert.equal(weeklyAfter.ok, true);
      assert.ok(weeklyAfter.weekly.herderSummary.verifiedTasksCount >= 1);
      assert.ok(weeklyAfter.weekly.skillSummary.archivedCount >= 1);
      assert.ok(weeklyAfter.weekly.skillSummary.totalFailureCount >= 2);

      const handoffRes = await fetch(`${base}/api/herder/handoff`);
      const handoffData = (await handoffRes.json()) as {
        ok: boolean;
        handoff: { oneLineResumePrompt: string };
      };
      assert.equal(handoffData.ok, true);
      assert.ok(handoffData.handoff.oneLineResumePrompt.length > 0);

      // V2.1 Safe Subprocess Runner (403 blocked bash, 200 allowed node --version) & Watchdog API
      const badExecRes = await fetch(`${base}/api/herder/exec`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ binary: "bash", args: ["-c", "whoami"] }),
      });
      assert.equal(badExecRes.status, 403);
      const goodExecRes = await fetch(`${base}/api/herder/exec`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ binary: "node", args: ["--version"] }),
      });
      assert.equal(goodExecRes.status, 200);
      const goodExec = (await goodExecRes.json()) as { ok: boolean; result: { stdout: string } };
      assert.equal(goodExec.ok, true);
      assert.ok(goodExec.result.stdout.trim().startsWith("v"));

      const wdRes = await fetch(`${base}/api/herder/watchdog`);
      const wdData = (await wdRes.json()) as { ok: boolean; count: number };
      assert.equal(wdData.ok, true);
      assert.equal(typeof wdData.count, "number");

      // V1.2 Portable Backup Bundle API (personal_private & work_outbound privacy firewall)
      const bundlePrivRes = await fetch(`${base}/api/export/bundle?scope=personal_private`);
      const bundlePriv = (await bundlePrivRes.json()) as {
        ok: boolean;
        bundle: { schemaVersion: string; integritySha256: string; counts: { skills: number } };
      };
      assert.equal(bundlePriv.ok, true);
      assert.equal(bundlePriv.bundle.schemaVersion, "jarvis.bundle.v1");
      assert.equal(bundlePriv.bundle.integritySha256.length, 64);
      assert.ok(bundlePriv.bundle.counts.skills >= 1);

      const bundleWorkRes = await fetch(`${base}/api/export/bundle?scope=work_outbound`);
      const bundleWork = (await bundleWorkRes.json()) as {
        ok: boolean;
        bundle: { payload: { diaries: unknown[]; commitments: Array<{ domain: string }> } };
      };
      assert.equal(bundleWork.ok, true);
      assert.equal(bundleWork.bundle.payload.diaries.length, 0);
      assert.ok(bundleWork.bundle.payload.commitments.every((c) => c.domain === "work"));

      // V1.3 Tamper-Proof Import API: reject tampered bundle (400), accept authentic bundle (200 idempotent)
      const tamperedPayload = JSON.parse(JSON.stringify(bundlePriv.bundle));
      tamperedPayload.payload.commitments.push({ id: "fake" });
      const badImportRes = await fetch(`${base}/api/import/bundle`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(tamperedPayload),
      });
      assert.equal(badImportRes.status, 400);
      const badImport = (await badImportRes.json()) as { ok: boolean; error: string };
      assert.equal(badImport.ok, false);
      assert.ok(badImport.error.includes("integrity_mismatch"));

      const goodImportRes = await fetch(`${base}/api/import/bundle`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(bundlePriv.bundle),
      });
      assert.equal(goodImportRes.status, 200);
      const goodImport = (await goodImportRes.json()) as {
        ok: boolean;
        report: { imported: { skippedDuplicateFacts: number; skills: number } };
      };
      assert.equal(goodImport.ok, true);
      assert.ok(goodImport.report.imported.skills >= 1);

      // V1.1 Quiet Evening Scheduler status & force tick endpoint
      const schedStatusRes = await fetch(`${base}/api/scheduler`);
      const schedStatus = (await schedStatusRes.json()) as {
        ok: boolean;
        scheduler: { enabled: boolean; window: string };
      };
      assert.equal(schedStatus.ok, true);
      assert.ok(schedStatus.scheduler.window.includes(":"));

      const schedTickRes = await fetch(`${base}/api/scheduler/tick`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ force: true }),
      });
      const schedTick = (await schedTickRes.json()) as {
        ok: boolean;
        result: { diaryWritten: boolean; outcome: string };
      };
      assert.equal(schedTick.ok, true);
      assert.equal(schedTick.result.diaryWritten, true);

      const iosTelRes = await fetch(`${base}/api/telemetry`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sleepHours: 5.2,
          workoutDone: false,
          presenceMinutes: 0,
          workHours: 10.0,
          meetingCount: 5,
        }),
      });
      const iosTel = (await iosTelRes.json()) as {
        ok: boolean;
        balance: { mode: string; burnoutBrakeActive: boolean };
      };
      assert.equal(iosTel.ok, true);
      assert.equal(iosTel.balance.burnoutBrakeActive, true);
      assert.equal(iosTel.balance.mode, "burnout_brake");

      const chRes = await fetch(`${base}/api/channels`);
      const chData = (await chRes.json()) as { ok: boolean; channels: Array<{ name: string }> };
      assert.equal(chData.ok, true);
      assert.equal(chData.channels.length, 2);

      const fsChallenge = await fetch(`${base}/api/webhooks/feishu`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "url_verification", challenge: "verify_xyz_123" }),
      });
      const fsBody = (await fsChallenge.json()) as { challenge: string };
      assert.equal(fsBody.challenge, "verify_xyz_123");
    } finally {
      server.close();
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("enforces Telegram allowlist, slash commands, and inline card negative feedback", async () => {
    const tmp = makeTempDir();
    try {
      const config = {
        ...loadConfig(),
        dataDir: tmp,
        telegramBotToken: "test-token",
        telegramAllowedChatIds: ["10001"],
      };
      const store = new JarvisStore(tmp);
      const orch = new JarvisOrchestrator(config, store);
      const tg = new TelegramChannelAdapter(config, store, orch);

      const sentTexts: Array<{ chatId: string; text: string }> = [];
      const callbacks: string[] = [];
      const overrides = {
        sendText: async (chatId: string, text: string) => {
          sentTexts.push({ chatId, text });
        },
        answerCallback: async (_id: string, text: string) => {
          callbacks.push(text);
        },
      };

      // Unauthorized stranger is fail-closed blocked
      const blocked = await tg.processUpdate(
        { update_id: 1, message: { message_id: 1, chat: { id: 99999 }, text: "/bench" } },
        overrides
      );
      assert.equal(blocked.blocked, true);
      assert.equal(sentTexts.length, 0);

      // Authorized user switches mode and runs benchmark
      const modeRes = await tg.processUpdate(
        { update_id: 2, message: { message_id: 2, chat: { id: 10001 }, text: "/mode workout" } },
        overrides
      );
      assert.equal(modeRes.handled, true);
      assert.equal(store.getDeviceContext().mode, "workout");

      // Create a proactive trace and simulate inline "muted_category" click
      const tr = orch.evaluateProactiveEvent(
        {
          id: "tg_t1",
          category: "price_drop",
          title: "咖啡豆降价",
          body: "立减 20",
          urgency: 0.7,
          estimatedValue: 0.8,
          confidence: 0.9,
          requiresActionNow: false,
        },
        { mode: "idle", localHour: 14, notificationsSentToday: 0, recentDismissals24h: 0 }
      );
      const fbRes = await tg.processUpdate(
        {
          update_id: 3,
          callback_query: {
            id: "cb_1",
            from: { id: 10001 },
            message: { chat: { id: 10001 }, message_id: 99 },
            data: `fb:muted_category:${tr.id}`,
          },
        },
        overrides
      );
      assert.equal(fbRes.handled, true);
      assert.ok(callbacks[0]?.includes("muted_category"));
      assert.ok(store.getCategoryPenalty("price_drop").penalty >= 0.45);

      store.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("enforces Feishu P2P isolation, deduplication, and interactive card feedback", async () => {
    const tmp = makeTempDir();
    try {
      const config = {
        ...loadConfig(),
        dataDir: tmp,
        feishuAppId: "cli_test",
        feishuAppSecret: "secret_test",
        feishuVerificationToken: "vtok_abc",
        feishuAllowedOpenIds: ["ou_owner_1"],
      };
      const store = new JarvisStore(tmp);
      const orch = new JarvisOrchestrator(config, store);
      const fsAdapter = new FeishuChannelAdapter(config, store, orch);

      const sent: Array<{ openId: string; text: string }> = [];
      const overrides = {
        sendText: async (openId: string, text: string) => {
          sent.push({ openId, text });
        },
      };

      // Group message must be ignored (P2P isolation)
      const grp = await fsAdapter.handleWebhook(
        {
          header: { event_id: "ev_grp", event_type: "im.message.receive_v1", token: "vtok_abc" },
          event: {
            sender: { sender_id: { open_id: "ou_owner_1" } },
            message: { message_id: "m1", chat_type: "group", content: JSON.stringify({ text: "/bench" }) },
          },
        },
        overrides
      );
      assert.equal(grp.body.ignored, "non_p2p_chat");
      assert.equal(sent.length, 0);

      // P2P /diary works and duplicate event_id is safely deduplicated
      const p2pPayload = {
        header: { event_id: "ev_p2p_1", event_type: "im.message.receive_v1", token: "vtok_abc" },
        event: {
          sender: { sender_id: { open_id: "ou_owner_1" } },
          message: { message_id: "m2", chat_type: "p2p", content: JSON.stringify({ text: "/diary" }) },
        },
      };
      const r1 = await fsAdapter.handleWebhook(p2pPayload, overrides);
      assert.equal(r1.body.handled, true);
      assert.equal(sent.length, 1);
      assert.ok(sent[0].text.includes("Persona Diary"));

      const r2 = await fsAdapter.handleWebhook(p2pPayload, overrides);
      assert.equal(r2.body.deduplicated, true);
      assert.equal(sent.length, 1);

      store.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("extracts text cleanly from official Gemini Interactions API v1 steps schema", () => {
    const mockPayload = {
      id: "int_123",
      status: "completed",
      steps: [
        { type: "thought", summary: [{ type: "text", text: "internal reasoning" }] },
        {
          type: "model_output",
          content: [
            { type: "text", text: "今晚睡眠不足，已延后非 P0 工作。" },
            { type: "text", text: "优先休息。" },
          ],
        },
      ],
    };
    const text = extractGeminiInteractionText(mockPayload);
    assert.equal(text, "今晚睡眠不足，已延后非 P0 工作。\n优先休息。");
  });

  it("enforces Life×Work privacy firewall, burnout brake, presence shield, and 24h anti-nagging cooldown", async () => {
    const tmp = makeTempDir();
    try {
      const config = { ...loadConfig(), dataDir: tmp };
      const store = new JarvisStore(tmp);
      const orch = new JarvisOrchestrator(config, store);
      const bal = orch.getBalanceEngine();

      const w1 = bal.addCommitment({
        domain: "work",
        priority: "P0",
        title: "完成核心架构评审稿",
      });
      bal.addCommitment({
        domain: "life",
        priority: "P1",
        title: "周六上午体检与训练",
      });

      // Privacy firewall: work_outbound strips 100% of life domain commitments
      const workOnly = bal.getCommitmentsForScope("work_outbound");
      assert.equal(workOnly.length, 1);
      assert.equal(workOnly[0].domain, "work");

      // Presence shield: workout mode blocks work nudges
      const duringWorkout = bal.buildGentleNudgeCandidate({
        ...store.getDeviceContext(),
        mode: "workout",
      });
      assert.equal(duringWorkout.candidate, null);
      assert.ok(duringWorkout.suppressedReason?.includes("在场保护"));

      // Well-rested idle window emits 1 focused P0 work nudge, then 24h cooldown blocks repeat nagging
      bal.updateTelemetry({ sleepHours: 7.5, workHours: 4.0, meetingCount: 1 });
      const idleCtx = { ...store.getDeviceContext(), mode: "idle" as const };
      const firstNudge = bal.buildGentleNudgeCandidate(idleCtx);
      assert.ok(firstNudge.candidate?.title.includes("完成核心架构评审稿"));

      store.markCommitmentNudged(w1.id);
      const secondNudge = bal.buildGentleNudgeCandidate(idleCtx);
      assert.equal(secondNudge.candidate, null);
      assert.ok(secondNudge.suppressedReason?.includes("反催命冷却中"));

      // Burnout brake activates when sleep < 6h (natural language check-in via chat)
      const chatRes = await orch.handleUserMessage("昨晚睡了5.5小时，今天开了6个会工作了10小时");
      assert.equal(chatRes.workerResult.worker, "BalanceCoach");
      assert.equal(bal.computeBalanceSnapshot().burnoutBrakeActive, true);
      assert.equal(bal.computeBalanceSnapshot().mode, "burnout_brake");

      store.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("passes all 50 Persona-inspired Runtime Conformance invariants", async () => {
    const report = await runRuntimeConformance();
    assert.equal(report.total, 50);
    assert.equal(report.failed, 0, JSON.stringify(report.checks));
    assert.equal(report.passed, 50);
  });
});

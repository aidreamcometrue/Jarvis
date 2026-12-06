import assert from "node:assert/strict";
import { mkdtempSync, existsSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { loadConfig } from "../src/config.ts";
import { JarvisOrchestrator } from "../src/core/orchestrator.ts";
import { runSilenceBenchmark } from "../src/eval/benchmark.ts";
import { computeDecayedWeight, DiaryMemoryEngine } from "../src/memory/diaryMemory.ts";
import { createJarvisServer } from "../src/server/index.ts";
import { JarvisStore } from "../src/storage/db.ts";

function makeTempDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), "jarvis-test-"));
}

describe("Jarvis V0.1 Core & Silence Benchmark", () => {
  it("passes all 24 adversarial Silence Benchmark scenarios with 0% FPIR", () => {
    const report = runSilenceBenchmark();
    assert.equal(report.totalCases, 24);
    assert.equal(report.falsePositiveInterruptionRate, 0, "FPIR must be 0%");
    assert.equal(report.criticalMissCount, 0, "Critical emergencies must never be missed");
    assert.equal(report.exactMatchAccuracy, 1, "All 24 scenarios should match expected policy");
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
      assert.equal(benchData.report.totalCases, 24);
      assert.equal(benchData.report.falsePositiveInterruptionRate, 0);
    } finally {
      server.close();
      store.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

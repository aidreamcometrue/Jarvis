import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildWeeklyReview } from "../balance/weeklyReview.ts";
import { loadConfig } from "../config.ts";
import { JarvisOrchestrator } from "../core/orchestrator.ts";
import { JarvisStore } from "../storage/db.ts";
import type { JarvisViewCard, SystemHealthReport } from "../types.ts";
import { runSilenceBenchmark } from "./benchmark.ts";

export const JARVIS_VERSION = "2.7.0";

function formatLocalDate(d: Date): string {
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * End-to-End Evaluation & System Health Report Exporter (V1.0).
 *
 * Aggregates:
 *  1. 50-scenario Anti-Disturbance Silence Benchmark
 *  2. Runtime Conformance invariant scorecard (injected by caller to prevent recursion)
 *  3. Dual-domain Life×Work balance & Burnout Brake status
 *  4. 7-day FinOps token & spend telemetry
 *  5. Subtraction Curator bloat & boundary immunity metrics
 *  6. Verified procedural skill compounding & reuse metrics
 */
export function buildSystemHealthReport(
  store: JarvisStore,
  orchestrator: JarvisOrchestrator,
  options?: {
    conformance?: { passed: number; total: number; failed: number } | null;
    dailyTokenBudget?: number;
    writeMarkdownSnapshot?: boolean;
  }
): SystemHealthReport {
  const now = new Date();
  const generatedAt = now.toISOString();
  const dateStr = formatLocalDate(now);

  const bench = runSilenceBenchmark();
  const balanceSnap = orchestrator.getBalanceEngine().computeBalanceSnapshot();
  const weekly = buildWeeklyReview(store);
  const subtraction = orchestrator.getSubtractionCurator().audit();
  const skills = store.listCrystallizedSkills(100, true);
  const jobs = store.listBackgroundJobs(100);
  const verifiedJobCount = jobs.filter((j) => j.status === "completed_verified").length;
  const archivedCount = skills.filter((s) => Boolean(s.archived)).length;
  const activeCount = skills.length - archivedCount;
  const totalReuseCount = skills.reduce((acc, s) => acc + s.reuseCount, 0);
  const totalSuccessCount = skills.reduce((acc, s) => acc + (s.successCount ?? 0), 0);
  const totalFailureCount = skills.reduce((acc, s) => acc + (s.failureCount ?? 0), 0);
  const dailyTokensUsed = store.getDailyTokenTotal();
  const dailyTokenBudget = options?.dailyTokenBudget ?? 50_000;
  const conformance = options?.conformance ?? null;

  const conformanceText = conformance
    ? `${conformance.passed}/${conformance.total} (${conformance.failed === 0 ? "PASS" : "FAIL"})`
    : "skipped (pass conformance=1 for full run)";

  const markdown = [
    `# Jarvis V${JARVIS_VERSION} Health & Evaluation Report (${dateStr})`,
    "",
    `- **Generated At**: \`${generatedAt}\``,
    `- **Version**: \`${JARVIS_VERSION}\``,
    "",
    "## 1. Anti-Disturbance Silence Benchmark",
    `- **Scenarios**: ${bench.totalCases}`,
    `- **Exact Match Accuracy**: ${(bench.exactMatchAccuracy * 100).toFixed(1)}%`,
    `- **False-Positive Interruption Rate (FPIR)**: ${(bench.falsePositiveInterruptionRate * 100).toFixed(1)}%`,
    `- **Silence Accuracy**: ${(bench.silenceAccuracy * 100).toFixed(1)}%`,
    `- **Critical Safety Miss**: ${bench.criticalMissCount}`,
    `- **P95 Decision Latency**: ${bench.p95LatencyMs.toFixed(3)} ms`,
    "",
    "## 2. Runtime Conformance Invariants",
    `- **Status**: ${conformanceText}`,
    "",
    "## 3. Dual-Domain Life×Work Balance & FinOps",
    `- **Balance Mode**: \`${balanceSnap.mode}\` (Burnout Brake: ${balanceSnap.burnoutBrakeActive ? "ACTIVE" : "inactive"})`,
    `- **Work Load / Life Vitality**: ${balanceSnap.workLoadScore}/100 vs ${balanceSnap.lifeVitalityScore}/100`,
    `- **Daily Tokens**: ${dailyTokensUsed} / ${dailyTokenBudget}`,
    `- **7-Day Spend**: ${weekly.totalTokens7d} tokens ($${weekly.estimatedUsd7d.toFixed(4)} est.)`,
    "",
    "## 4. Subtraction Hygiene & Skill Compounding",
    `- **Pending Bloat Items**: ${subtraction.totalBloatItems} (Protected Boundaries: ${subtraction.protectedBoundariesCount})`,
    `- **Verified Background Jobs**: ${verifiedJobCount}`,
    `- **Crystallized Skills**: ${skills.length} (Active: ${activeCount} / Archived: ${archivedCount} | Reuses: ${totalReuseCount} | Quality: ${totalSuccessCount} ok / ${totalFailureCount} fail)`,
    "",
  ].join("\n");

  let snapshotPath: string | null = null;
  if (options?.writeMarkdownSnapshot) {
    snapshotPath = path.join(store.dataDir, "reports", `${dateStr}.md`);
    writeFileSync(snapshotPath, markdown, "utf8");
  }

  const fallback = [
    `📋 Jarvis V${JARVIS_VERSION} 系统健康与评测报告 (${dateStr})`,
    `- Silence Benchmark: ${bench.totalCases} 场景 | Exact ${(bench.exactMatchAccuracy * 100).toFixed(1)}% | FPIR ${(bench.falsePositiveInterruptionRate * 100).toFixed(1)}% | P95 ${bench.p95LatencyMs.toFixed(3)} ms`,
    `- Runtime Conformance: ${conformanceText}`,
    `- 生活×工作平衡: ${balanceSnap.mode} (负荷 ${balanceSnap.workLoadScore} / 活力 ${balanceSnap.lifeVitalityScore})`,
    `- FinOps: 今日 ${dailyTokensUsed}/${dailyTokenBudget} tok | 7 日 ${weekly.totalTokens7d} tok ($${weekly.estimatedUsd7d.toFixed(4)})`,
    `- 减法与 Skill: 待清理 ${subtraction.totalBloatItems} 项(保护红线 ${subtraction.protectedBoundariesCount}) | Skill 活跃 ${activeCount}/归档 ${archivedCount} (复用 ${totalReuseCount} 次 · 成功 ${totalSuccessCount}/驳回 ${totalFailureCount})`,
  ].join("\n");

  const viewCard: JarvisViewCard = {
    id: `view_report_${dateStr}`,
    title: `Jarvis V${JARVIS_VERSION} 健康评测总卡`,
    fallback,
    items: [
      {
        type: "stat_grid",
        key: "report_kpis",
        stats: [
          { label: "FPIR 误打扰率", value: `${(bench.falsePositiveInterruptionRate * 100).toFixed(1)}%` },
          { label: "评测场景", value: String(bench.totalCases) },
          { label: "已沉淀 Skill", value: `${skills.length} (${totalReuseCount}次)` },
          { label: "保护红线", value: String(subtraction.protectedBoundariesCount) },
        ],
      },
      {
        type: "row",
        key: "report_conformance",
        title: "Runtime Conformance 铁律",
        subtitle: conformanceText,
      },
      {
        type: "row",
        key: "report_finops",
        title: "7 日 FinOps 账单",
        subtitle: `${weekly.totalTokens7d} tokens · $${weekly.estimatedUsd7d.toFixed(4)} est.`,
      },
    ],
  };

  return {
    version: JARVIS_VERSION,
    generatedAt,
    benchmark: {
      totalCases: bench.totalCases,
      exactMatchAccuracy: bench.exactMatchAccuracy,
      falsePositiveInterruptionRate: bench.falsePositiveInterruptionRate,
      silenceAccuracy: bench.silenceAccuracy,
      criticalMissCount: bench.criticalMissCount,
      p95LatencyMs: bench.p95LatencyMs,
    },
    conformance,
    balance: {
      mode: balanceSnap.mode,
      burnoutBrakeActive: balanceSnap.burnoutBrakeActive,
      workLoadScore: balanceSnap.workLoadScore,
      lifeVitalityScore: balanceSnap.lifeVitalityScore,
    },
    finops: {
      dailyTokensUsed,
      dailyTokenBudget,
      tokens7d: weekly.totalTokens7d,
      estimatedUsd7d: weekly.estimatedUsd7d,
    },
    subtraction: {
      totalBloatItems: subtraction.totalBloatItems,
      protectedBoundariesCount: subtraction.protectedBoundariesCount,
    },
    skills: {
      crystallizedCount: skills.length,
      activeCount,
      archivedCount,
      totalReuseCount,
      totalSuccessCount,
      totalFailureCount,
      verifiedJobCount,
    },
    snapshotPath,
    viewCard,
    markdown,
  };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  (async () => {
    const config = loadConfig();
    const store = new JarvisStore(config.dataDir);
    const orchestrator = new JarvisOrchestrator(config, store);
    try {
      const { runRuntimeConformance } = await import("../runtime/conformance.ts");
      const conf = await runRuntimeConformance();
      const report = buildSystemHealthReport(store, orchestrator, {
        conformance: { passed: conf.passed, total: conf.total, failed: conf.failed },
        dailyTokenBudget: config.dailyTokenBudget,
        writeMarkdownSnapshot: true,
      });
      console.log(report.markdown);
      if (report.snapshotPath) {
        console.log(`Saved report snapshot: ${report.snapshotPath}`);
      }
      if (conf.failed > 0 || report.benchmark.falsePositiveInterruptionRate > 0) {
        process.exitCode = 1;
      }
    } finally {
      store.close();
    }
  })();
}

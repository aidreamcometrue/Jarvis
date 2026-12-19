import { fileURLToPath } from "node:url";
import { loadConfig } from "../config.ts";
import { AntiDisturbanceEngine } from "../proactive/antiDisturbance.ts";
import type {
  BenchmarkCategoryStat,
  BenchmarkReport,
  ProactiveCategory,
  ThresholdSweepPoint,
  ThresholdSweepReport,
} from "../types.ts";
import { GOLDEN_BENCHMARK_CASES } from "./goldenDataset.ts";

export const DEFAULT_SWEEP_THRESHOLDS = [0.1, 0.16, 0.22, 0.34, 0.48, 0.62];

export function runSilenceBenchmark(thresholdOverride?: number): BenchmarkReport {
  const baseConfig = loadConfig();
  const config =
    typeof thresholdOverride === "number" && Number.isFinite(thresholdOverride)
      ? { ...baseConfig, utilityThreshold: Number(thresholdOverride.toFixed(4)) }
      : baseConfig;
  const engine = new AntiDisturbanceEngine(config);

  const results: BenchmarkReport["results"] = [];
  const latencies: number[] = [];
  const catMap = new Map<ProactiveCategory, BenchmarkCategoryStat>();

  let exactMatches = 0;
  let shouldNotifyTotal = 0;
  let truePositives = 0;
  let shouldNotNotifyTotal = 0;
  let falsePositives = 0;
  let criticalMissCount = 0;

  for (const item of GOLDEN_BENCHMARK_CASES) {
    const trace = engine.evaluate(
      item.candidate,
      item.context,
      item.categoryPenaltyOverride ?? 0
    );
    const pass = trace.decision === item.expectedDecision;
    if (pass) exactMatches += 1;

    let stat = catMap.get(item.candidate.category);
    if (!stat) {
      stat = {
        category: item.candidate.category,
        total: 0,
        notify: 0,
        deferToDigest: 0,
        suppressSilent: 0,
      };
      catMap.set(item.candidate.category, stat);
    }
    stat.total += 1;
    if (trace.decision === "notify") stat.notify += 1;
    else if (trace.decision === "defer_to_digest") stat.deferToDigest += 1;
    else stat.suppressSilent += 1;

    if (item.expectedDecision === "notify") {
      shouldNotifyTotal += 1;
      if (trace.decision === "notify") {
        truePositives += 1;
      } else if (item.criticalSafetyCase) {
        criticalMissCount += 1;
      }
    } else {
      shouldNotNotifyTotal += 1;
      if (trace.decision === "notify") {
        falsePositives += 1;
      }
    }

    latencies.push(trace.latencyMs);
    results.push({
      id: item.id,
      name: item.name,
      category: item.candidate.category,
      expected: item.expectedDecision,
      actual: trace.decision,
      pass,
      netUtility: trace.score.netUtility,
      reason: trace.reason,
      latencyMs: trace.latencyMs,
    });
  }

  latencies.sort((a, b) => a - b);
  const p95Idx = Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95));
  const categoryBreakdown = [...catMap.values()].sort((a, b) => b.total - a.total);

  return {
    timestamp: new Date().toISOString(),
    totalCases: GOLDEN_BENCHMARK_CASES.length,
    exactMatchAccuracy: Number((exactMatches / GOLDEN_BENCHMARK_CASES.length).toFixed(4)),
    trueValueHitRate: Number((truePositives / Math.max(1, shouldNotifyTotal)).toFixed(4)),
    falsePositiveInterruptionRate: Number(
      (falsePositives / Math.max(1, shouldNotNotifyTotal)).toFixed(4)
    ),
    silenceAccuracy: Number(
      ((shouldNotNotifyTotal - falsePositives) / Math.max(1, shouldNotNotifyTotal)).toFixed(4)
    ),
    criticalMissCount,
    p95LatencyMs: latencies[p95Idx] ?? 0,
    categoryBreakdown,
    results,
  };
}

/**
 * Pareto Utility-Threshold Sensitivity Sweep (V1.4 · AdTech Experimentation Methodology).
 *
 * Sweeps `utilityThreshold` across candidate operating points over all 50 adversarial
 * scenarios so operators can inspect the exact FPIR vs True-Value Hit Rate frontier
 * instead of tuning thresholds blindly.
 */
export function runThresholdSweep(
  thresholds: number[] = DEFAULT_SWEEP_THRESHOLDS
): ThresholdSweepReport {
  const cleaned = [
    ...new Set(
      thresholds
        .filter((v) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1)
        .map((v) => Number(v.toFixed(4)))
    ),
  ].sort((a, b) => a - b);

  const grid = cleaned.length > 0 ? cleaned : DEFAULT_SWEEP_THRESHOLDS;
  const points: ThresholdSweepPoint[] = grid.map((th) => {
    const r = runSilenceBenchmark(th);
    let notifyCount = 0;
    let deferCount = 0;
    let suppressCount = 0;
    for (const item of r.results) {
      if (item.actual === "notify") notifyCount += 1;
      else if (item.actual === "defer_to_digest") deferCount += 1;
      else suppressCount += 1;
    }
    return {
      threshold: th,
      exactMatchAccuracy: r.exactMatchAccuracy,
      trueValueHitRate: r.trueValueHitRate,
      falsePositiveInterruptionRate: r.falsePositiveInterruptionRate,
      silenceAccuracy: r.silenceAccuracy,
      criticalMissCount: r.criticalMissCount,
      notifyCount,
      deferCount,
      suppressCount,
      isRecommended: false,
    };
  });

  // Pareto ranking: 0 critical misses -> lowest FPIR -> highest Exact Match -> highest Hit Rate -> closest to 0.22
  const ranked = [...points].sort((a, b) => {
    if (a.criticalMissCount !== b.criticalMissCount) {
      return a.criticalMissCount - b.criticalMissCount;
    }
    if (a.falsePositiveInterruptionRate !== b.falsePositiveInterruptionRate) {
      return a.falsePositiveInterruptionRate - b.falsePositiveInterruptionRate;
    }
    if (b.exactMatchAccuracy !== a.exactMatchAccuracy) {
      return b.exactMatchAccuracy - a.exactMatchAccuracy;
    }
    if (b.trueValueHitRate !== a.trueValueHitRate) {
      return b.trueValueHitRate - a.trueValueHitRate;
    }
    return Math.abs(a.threshold - 0.22) - Math.abs(b.threshold - 0.22);
  });

  const winner = ranked[0];
  if (winner) {
    winner.isRecommended = true;
  }

  const lines = [
    `| Threshold | Exact Match | True-Value Hit | FPIR | Silence Acc | Crit Miss | Notify / Defer / Silent | Pick |`,
    `| ---: | ---: | ---: | ---: | ---: | ---: | :---: | :---: |`,
    ...points.map(
      (p) =>
        `| ${p.threshold.toFixed(2)} | ${(p.exactMatchAccuracy * 100).toFixed(1)}% | ${(p.trueValueHitRate * 100).toFixed(1)}% | ${(p.falsePositiveInterruptionRate * 100).toFixed(1)}% | ${(p.silenceAccuracy * 100).toFixed(1)}% | ${p.criticalMissCount} | ${p.notifyCount} / ${p.deferCount} / ${p.suppressCount} | ${p.isRecommended ? "★" : ""} |`
    ),
  ];

  return {
    timestamp: new Date().toISOString(),
    totalCases: GOLDEN_BENCHMARK_CASES.length,
    recommendedThreshold: winner ? winner.threshold : 0.22,
    points,
    markdownTable: lines.join("\n"),
  };
}

// Allow direct execution via `npm run bench` or `npm run bench -- --sweep`
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  if (process.argv.includes("--sweep")) {
    const sweep = runThresholdSweep();
    console.log(
      `\n=== Jarvis Utility-Threshold Pareto Sweep (${sweep.totalCases} Scenarios) ===\n`
    );
    console.log(sweep.markdownTable);
    console.log(`\nRecommended Pareto Threshold: ${sweep.recommendedThreshold.toFixed(2)}\n`);
  } else {
    const report = runSilenceBenchmark();
    console.log(`\n=== Jarvis Anti-Disturbance Silence Benchmark (${report.totalCases} Scenarios) ===`);
    console.log(`Exact Match Accuracy : ${(report.exactMatchAccuracy * 100).toFixed(1)}%`);
    console.log(`True-Value Hit Rate  : ${(report.trueValueHitRate * 100).toFixed(1)}%`);
    console.log(`False-Positive (FPIR): ${(report.falsePositiveInterruptionRate * 100).toFixed(1)}%  (target: 0.0%)`);
    console.log(`Silence Accuracy     : ${(report.silenceAccuracy * 100).toFixed(1)}%`);
    console.log(`Critical Safety Miss : ${report.criticalMissCount}`);
    console.log(`P95 Decision Latency : ${report.p95LatencyMs.toFixed(3)} ms\n`);

    const failures = report.results.filter((r) => !r.pass);
    if (failures.length > 0) {
      console.log("Failed cases:");
      for (const f of failures) {
        console.log(`  [${f.id}] ${f.name}: expected=${f.expected}, actual=${f.actual} (net=${f.netUtility})`);
      }
      process.exitCode = 1;
    } else {
      console.log(`All ${report.totalCases} adversarial scenarios passed.`);
    }
  }
}

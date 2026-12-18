import { fileURLToPath } from "node:url";
import { loadConfig } from "../config.ts";
import { AntiDisturbanceEngine } from "../proactive/antiDisturbance.ts";
import type {
  BenchmarkCategoryStat,
  BenchmarkReport,
  ProactiveCategory,
} from "../types.ts";
import { GOLDEN_BENCHMARK_CASES } from "./goldenDataset.ts";

export function runSilenceBenchmark(): BenchmarkReport {
  const config = loadConfig();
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

// Allow direct execution via `npm run bench`
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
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

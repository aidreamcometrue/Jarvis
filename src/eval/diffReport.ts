import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../config.ts";
import type { EvalRegressionDiff, JarvisViewCard, ParsedEvalSnapshot } from "../types.ts";
import { runSilenceBenchmark } from "./benchmark.ts";
import { JARVIS_VERSION } from "./healthReport.ts";

/**
 * Parses a Markdown snapshot produced by `buildSystemHealthReport()` (`data/reports/YYYY-MM-DD.md`).
 */
export function parseHealthReportMarkdown(md: string, label = "snapshot"): ParsedEvalSnapshot {
  const pickNum = (re: RegExp, fallback = 0): number => {
    const m = md.match(re);
    if (!m) return fallback;
    const n = Number(m[1]);
    return Number.isFinite(n) ? n : fallback;
  };
  const verMatch = md.match(/\*\*Version\*\*:\s*`([^`]+)`/);
  const confMatch = md.match(/\*\*Status\*\*:\s*(\d+)\s*\/\s*(\d+)/);

  return {
    label,
    version: verMatch ? verMatch[1] : "unknown",
    scenarios: pickNum(/\*\*Scenarios\*\*:\s*(\d+)/),
    exactMatchPct: pickNum(/\*\*Exact Match Accuracy\*\*:\s*([\d.]+)%/),
    fpirPct: pickNum(/\*\*False-Positive Interruption Rate \(FPIR\)\*\*:\s*([\d.]+)%/),
    silenceAccPct: pickNum(/\*\*Silence Accuracy\*\*:\s*([\d.]+)%/),
    criticalMiss: pickNum(/\*\*Critical Safety Miss\*\*:\s*(\d+)/),
    p95LatencyMs: pickNum(/\*\*P95 Decision Latency\*\*:\s*([\d.]+)\s*ms/),
    conformancePassed: confMatch ? Number(confMatch[1]) : 0,
    conformanceTotal: confMatch ? Number(confMatch[2]) : 0,
  };
}

/**
 * Compares two evaluation snapshots and flags regressions Fail-Closed while tolerating
 * sub-millisecond benchmark jitter (`<= max(baseline * 3, baseline + 1.0 ms)`).
 */
export function compareEvalSnapshots(
  baseline: ParsedEvalSnapshot,
  current: ParsedEvalSnapshot
): EvalRegressionDiff {
  const deltas = {
    scenarios: current.scenarios - baseline.scenarios,
    exactMatchPct: Number((current.exactMatchPct - baseline.exactMatchPct).toFixed(2)),
    fpirPct: Number((current.fpirPct - baseline.fpirPct).toFixed(2)),
    criticalMiss: current.criticalMiss - baseline.criticalMiss,
    p95LatencyMs: Number((current.p95LatencyMs - baseline.p95LatencyMs).toFixed(3)),
    conformancePassed: current.conformancePassed - baseline.conformancePassed,
    conformanceTotal: current.conformanceTotal - baseline.conformanceTotal,
  };

  const regressions: string[] = [];
  const warnings: string[] = [];
  const improvements: string[] = [];

  if (current.fpirPct > baseline.fpirPct) {
    regressions.push(
      `FPIR 误打扰率上升：${baseline.fpirPct.toFixed(1)}% -> ${current.fpirPct.toFixed(1)}% (+${deltas.fpirPct.toFixed(1)}%)`
    );
  } else if (current.fpirPct < baseline.fpirPct) {
    improvements.push(
      `FPIR 误打扰率下降：${baseline.fpirPct.toFixed(1)}% -> ${current.fpirPct.toFixed(1)}%`
    );
  }

  if (current.criticalMiss > baseline.criticalMiss) {
    regressions.push(
      `紧急安全漏报增加：${baseline.criticalMiss} -> ${current.criticalMiss}`
    );
  }

  if (current.exactMatchPct < baseline.exactMatchPct) {
    regressions.push(
      `Exact Match 下降：${baseline.exactMatchPct.toFixed(1)}% -> ${current.exactMatchPct.toFixed(1)}%`
    );
  } else if (current.exactMatchPct > baseline.exactMatchPct) {
    improvements.push(
      `Exact Match 提升：${baseline.exactMatchPct.toFixed(1)}% -> ${current.exactMatchPct.toFixed(1)}%`
    );
  }

  if (current.conformanceTotal > 0 && current.conformancePassed < current.conformanceTotal) {
    regressions.push(
      `Runtime Conformance 出现失败项：${current.conformancePassed}/${current.conformanceTotal}`
    );
  } else if (
    current.conformanceTotal > baseline.conformanceTotal &&
    current.conformancePassed === current.conformanceTotal
  ) {
    improvements.push(
      `Runtime Conformance 扩容全绿：${baseline.conformancePassed}/${baseline.conformanceTotal} -> ${current.conformancePassed}/${current.conformanceTotal}`
    );
  }

  if (deltas.scenarios > 0 && regressions.length === 0) {
    improvements.push(`对抗场景覆盖扩容：${baseline.scenarios} -> ${current.scenarios}`);
  }

  // Latency warning ignores tiny sub-millisecond jitter (< +1.0ms absolute floor)
  const latencyWarnThreshold = Math.max(baseline.p95LatencyMs * 3, baseline.p95LatencyMs + 1.0);
  if (current.p95LatencyMs > latencyWarnThreshold) {
    warnings.push(
      `P95 门控延迟劣化：${baseline.p95LatencyMs.toFixed(3)} ms -> ${current.p95LatencyMs.toFixed(3)} ms`
    );
  }

  const verdict: EvalRegressionDiff["verdict"] =
    regressions.length > 0
      ? "regression"
      : warnings.length > 0
        ? "warn"
        : improvements.length > 0
          ? "improved"
          : "stable";

  const fallback = [
    `📈 Jarvis 评测基线回归对比：${verdict.toUpperCase()} (${baseline.label} -> ${current.label})`,
    `- Benchmark: ${baseline.scenarios}->${current.scenarios} 场景 | Exact ${current.exactMatchPct.toFixed(1)}% | FPIR ${current.fpirPct.toFixed(1)}% | P95 ${current.p95LatencyMs.toFixed(3)} ms`,
    `- Conformance: ${baseline.conformancePassed}/${baseline.conformanceTotal} -> ${current.conformancePassed}/${current.conformanceTotal}`,
    ...(regressions.length > 0 ? [`- ❌ 回归阻断：${regressions.join("；")}`] : []),
    ...(warnings.length > 0 ? [`- ⚠️ 性能提醒：${warnings.join("；")}`] : []),
    ...(improvements.length > 0 ? [`- ✅ 增量提升：${improvements.join("；")}`] : []),
  ].join("\n");

  const viewCard: JarvisViewCard = {
    id: `view_diff_${current.label}`,
    title: `基线回归对比 · ${verdict.toUpperCase()}`,
    fallback,
    items: [
      {
        type: "stat_grid",
        key: "diff_stats",
        stats: [
          { label: "判定结论", value: verdict.toUpperCase() },
          { label: "FPIR 变化", value: `${deltas.fpirPct >= 0 ? "+" : ""}${deltas.fpirPct.toFixed(1)}%` },
          {
            label: "Conformance",
            value: `${current.conformancePassed}/${current.conformanceTotal}`,
          },
          {
            label: "P95 延迟",
            value: `${current.p95LatencyMs.toFixed(3)}ms`,
          },
        ],
      },
      {
        type: "row",
        key: "diff_detail",
        title: `${baseline.label} (v${baseline.version}) → ${current.label} (v${current.version})`,
        subtitle:
          regressions[0] ||
          warnings[0] ||
          improvements[0] ||
          "全部核心指标与上一基线持平，零退化。",
      },
    ],
  };

  const markdown = [
    `# Jarvis Evaluation Regression Diff (${baseline.label} -> ${current.label})`,
    "",
    `- **Verdict**: \`${verdict.toUpperCase()}\``,
    `- **Baseline**: \`${baseline.label}\` (v${baseline.version})`,
    `- **Current**: \`${current.label}\` (v${current.version})`,
    "",
    "| Metric | Baseline | Current | Delta |",
    "| :--- | ---: | ---: | ---: |",
    `| Scenarios | ${baseline.scenarios} | ${current.scenarios} | ${deltas.scenarios >= 0 ? "+" : ""}${deltas.scenarios} |`,
    `| Exact Match | ${baseline.exactMatchPct.toFixed(1)}% | ${current.exactMatchPct.toFixed(1)}% | ${deltas.exactMatchPct >= 0 ? "+" : ""}${deltas.exactMatchPct.toFixed(1)}% |`,
    `| FPIR | ${baseline.fpirPct.toFixed(1)}% | ${current.fpirPct.toFixed(1)}% | ${deltas.fpirPct >= 0 ? "+" : ""}${deltas.fpirPct.toFixed(1)}% |`,
    `| Critical Safety Miss | ${baseline.criticalMiss} | ${current.criticalMiss} | ${deltas.criticalMiss >= 0 ? "+" : ""}${deltas.criticalMiss} |`,
    `| Conformance | ${baseline.conformancePassed}/${baseline.conformanceTotal} | ${current.conformancePassed}/${current.conformanceTotal} | ${deltas.conformancePassed >= 0 ? "+" : ""}${deltas.conformancePassed} |`,
    `| P95 Latency (ms) | ${baseline.p95LatencyMs.toFixed(3)} | ${current.p95LatencyMs.toFixed(3)} | ${deltas.p95LatencyMs >= 0 ? "+" : ""}${deltas.p95LatencyMs.toFixed(3)} |`,
    "",
  ].join("\n");

  return {
    timestamp: new Date().toISOString(),
    verdict,
    baseline,
    current,
    deltas,
    regressions,
    warnings,
    improvements,
    viewCard,
    markdown,
  };
}

/**
 * Compares the two newest saved snapshots in `data/reports/*.md` (gracefully handling 0 or 1 files).
 */
export function diffLatestSnapshots(dataDir: string): EvalRegressionDiff {
  const reportsDir = path.join(dataDir, "reports");
  const files = existsSync(reportsDir)
    ? readdirSync(reportsDir)
        .filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f))
        .sort()
    : [];

  if (files.length >= 2) {
    const prevName = files[files.length - 2];
    const currName = files[files.length - 1];
    const prevSnap = parseHealthReportMarkdown(
      readFileSync(path.join(reportsDir, prevName), "utf8"),
      prevName.replace(/\.md$/, "")
    );
    const currSnap = parseHealthReportMarkdown(
      readFileSync(path.join(reportsDir, currName), "utf8"),
      currName.replace(/\.md$/, "")
    );
    return compareEvalSnapshots(prevSnap, currSnap);
  }

  if (files.length === 1) {
    const onlyName = files[0];
    const onlySnap = parseHealthReportMarkdown(
      readFileSync(path.join(reportsDir, onlyName), "utf8"),
      onlyName.replace(/\.md$/, "")
    );
    return compareEvalSnapshots(onlySnap, onlySnap);
  }

  // Fresh environment with zero saved snapshots yet -> compare live benchmark against itself
  const b = runSilenceBenchmark();
  const liveSnap: ParsedEvalSnapshot = {
    label: "live",
    version: JARVIS_VERSION,
    scenarios: b.totalCases,
    exactMatchPct: Number((b.exactMatchAccuracy * 100).toFixed(1)),
    fpirPct: Number((b.falsePositiveInterruptionRate * 100).toFixed(1)),
    silenceAccPct: Number((b.silenceAccuracy * 100).toFixed(1)),
    criticalMiss: b.criticalMissCount,
    p95LatencyMs: b.p95LatencyMs,
    conformancePassed: 0,
    conformanceTotal: 0,
  };
  return compareEvalSnapshots(liveSnap, liveSnap);
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const config = loadConfig();
  const diff = diffLatestSnapshots(config.dataDir);
  console.log(`\n${diff.markdown}`);
  if (diff.regressions.length > 0) {
    console.error("Regressions detected:", diff.regressions.join(" | "));
    process.exitCode = 1;
  }
}

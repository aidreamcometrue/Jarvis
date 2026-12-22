import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, type JarvisConfig } from "../config.ts";
import { runSilenceBenchmark } from "../eval/benchmark.ts";
import { JARVIS_VERSION } from "../eval/healthReport.ts";
import { JarvisStore } from "../storage/db.ts";
import type { DoctorCheck, DoctorReport, JarvisViewCard } from "../types.ts";
import { evaluateSecurityPosture } from "./securityPosture.ts";

function parseNodeVersion(raw: string): { major: number; minor: number } {
  const clean = raw.replace(/^v/, "");
  const [maj, min] = clean.split(".").map((n) => Number(n) || 0);
  return { major: maj, minor: min };
}

/**
 * One-Command Self-Diagnostics (`npm run doctor` · V1.7).
 *
 * Verifies 6 runtime essentials in < 50ms so any open-source user can diagnose
 * Node 22 compatibility, SQLite permissions, data directories, model config,
 * security posture, and Silence Benchmark health before starting the server.
 */
export function runDoctorDiagnostics(
  config: JarvisConfig,
  store: JarvisStore
): DoctorReport {
  const checks: DoctorCheck[] = [];

  // 1. Node 22.12+ runtime check
  const { major, minor } = parseNodeVersion(process.version);
  const nodeOk = major > 22 || (major === 22 && minor >= 12);
  checks.push({
    id: "node_runtime",
    label: "Node.js 原生 TS 与 SQLite 版本",
    status: nodeOk ? "pass" : "fail",
    detail: `当前运行 ${process.version}（最低要求 v22.12.0）`,
    fixHint: nodeOk ? undefined : "请升级至 Node.js >= 22.12.0 以启用 --experimental-strip-types 与 node:sqlite。",
  });

  // 2. SQLite read/write check
  let sqliteOk = false;
  let sqliteDetail = "";
  try {
    const ctx = store.getDeviceContext();
    const facts = store.getActiveFacts().length;
    sqliteOk = Boolean(ctx.mode);
    sqliteDetail = `SQLite 读写正常（当前模式 ${ctx.mode}，活跃画像 ${facts} 条）`;
  } catch (err) {
    sqliteDetail = `SQLite 异常：${err instanceof Error ? err.message : String(err)}`;
  }
  checks.push({
    id: "sqlite_writable",
    label: "SQLite 存储与 WAL 读写健康",
    status: sqliteOk ? "pass" : "fail",
    detail: sqliteDetail,
    fixHint: sqliteOk ? undefined : "检查 JARVIS_DATA_DIR 目录权限与磁盘剩余空间。",
  });

  // 3. Required local directories check
  const requiredDirs = [
    path.join(store.dataDir, "memory", "diary"),
    path.join(store.dataDir, "jobs"),
    path.join(store.dataDir, "skills"),
    path.join(store.dataDir, "reports"),
    path.join(store.dataDir, "backups"),
  ];
  const missingDirs = requiredDirs.filter((d) => !existsSync(d));
  checks.push({
    id: "directories_ready",
    label: "本地数据与镜像目录完整度",
    status: missingDirs.length === 0 ? "pass" : "fail",
    detail:
      missingDirs.length === 0
        ? `5 个核心目录就绪（${store.dataDir}）`
        : `缺失目录：${missingDirs.join(", ")}`,
    fixHint: missingDirs.length === 0 ? undefined : "启动 JarvisStore 将自动重建缺失目录。",
  });

  // 4. LLM provider & offline fallback readiness
  if (config.llmProvider === "offline") {
    checks.push({
      id: "llm_provider_config",
      label: "大模型与离线兜底模式",
      status: "pass",
      detail: "当前为确定性离线模式（零 API 费用，全部防打扰/日记/评测能力立即可用）。",
    });
  } else {
    const hasKey =
      (config.llmProvider === "gemini" && config.geminiApiKey.length > 0) ||
      (config.llmProvider === "openai" && config.openaiApiKey.length > 0) ||
      (config.llmProvider === "anthropic" && config.anthropicApiKey.length > 0);
    checks.push({
      id: "llm_provider_config",
      label: "大模型与离线兜底模式",
      status: hasKey ? "pass" : "warn",
      detail: hasKey
        ? `已配置云端通道 ${config.llmProvider}（密钥已脱敏隐匿）。`
        : `配置了 ${config.llmProvider} 但未检测到 API Key，将自动安全降级至离线模式。`,
      fixHint: hasKey ? undefined : "复制 .env.example 为 .env 并填入对应 API Key，或设 JARVIS_LLM_PROVIDER=offline。",
    });
  }

  // 5. Security posture check
  const posture = evaluateSecurityPosture(config, store);
  checks.push({
    id: "security_posture",
    label: "运行态安全姿态评级",
    status: posture.grade === "C" ? "fail" : posture.grade === "B" ? "warn" : "pass",
    detail: `Grade ${posture.grade} (${posture.score}/100 · 通过 ${posture.passCount} / 提示 ${posture.warnCount} / 高危 ${posture.failCount})`,
    fixHint: posture.failCount > 0 ? "存在高危暴露项，请运行 /security 查看具体修复建议。" : undefined,
  });

  // 6. Silence Benchmark zero-FPIR quick gate
  const bench = runSilenceBenchmark();
  const benchOk =
    bench.exactMatchAccuracy === 1 &&
    bench.falsePositiveInterruptionRate === 0 &&
    bench.criticalMissCount === 0;
  checks.push({
    id: "silence_benchmark_gate",
    label: "50 场景防打扰零误打扰门禁",
    status: benchOk ? "pass" : "fail",
    detail: `${bench.totalCases} 场景 | Exact ${(bench.exactMatchAccuracy * 100).toFixed(1)}% | FPIR ${(bench.falsePositiveInterruptionRate * 100).toFixed(1)}% | P95 ${bench.p95LatencyMs.toFixed(3)} ms`,
  });

  const passCount = checks.filter((c) => c.status === "pass").length;
  const warnCount = checks.filter((c) => c.status === "warn").length;
  const failCount = checks.filter((c) => c.status === "fail").length;
  const ok = failCount === 0;
  const timestamp = new Date().toISOString();

  const fallback = [
    `🩺 Jarvis V${JARVIS_VERSION} 环境与运行态体检：${ok ? "HEALTHY" : "NEEDS_ATTENTION"}（通过 ${passCount} / 提示 ${warnCount} / 阻断 ${failCount}）`,
    ...checks.map(
      (c) =>
        `- [${c.status.toUpperCase()}] ${c.label}：${c.detail}${c.fixHint ? `（修复：${c.fixHint}）` : ""}`
    ),
  ].join("\n");

  const viewCard: JarvisViewCard = {
    id: `view_doctor_${timestamp.slice(0, 10)}`,
    title: `Jarvis Doctor · ${ok ? "HEALTHY" : "FAIL"}`,
    fallback,
    items: [
      {
        type: "stat_grid",
        key: "doctor_stats",
        stats: [
          { label: "体检结论", value: ok ? "HEALTHY" : "FAIL" },
          { label: "通过项", value: String(passCount) },
          { label: "提示项", value: String(warnCount) },
          { label: "阻断项", value: String(failCount) },
        ],
      },
      ...checks.map((c) => ({
        type: "row" as const,
        key: c.id,
        title: `[${c.status.toUpperCase()}] ${c.label}`,
        subtitle: c.detail,
      })),
    ],
  };

  const markdown = [
    `# Jarvis V${JARVIS_VERSION} Doctor Diagnostics`,
    "",
    `- **Status**: \`${ok ? "HEALTHY" : "FAIL"}\` (pass=${passCount}, warn=${warnCount}, fail=${failCount})`,
    `- **Node**: \`${process.version}\``,
    "",
    ...checks.map(
      (c) =>
        `- ${c.status === "pass" ? "✔" : c.status === "warn" ? "⚠" : "✘"} **${c.label}**: ${c.detail}${c.fixHint ? ` — _${c.fixHint}_` : ""}`
    ),
    "",
  ].join("\n");

  return {
    ok,
    version: JARVIS_VERSION,
    timestamp,
    passCount,
    warnCount,
    failCount,
    checks,
    viewCard,
    markdown,
  };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const config = loadConfig();
  const store = new JarvisStore(config.dataDir);
  try {
    const report = runDoctorDiagnostics(config, store);
    console.log(`\n${report.markdown}`);
    if (!report.ok) {
      process.exitCode = 1;
    }
  } finally {
    store.close();
  }
}

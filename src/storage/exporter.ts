import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, type JarvisConfig } from "../config.ts";
import { JARVIS_VERSION } from "../eval/healthReport.ts";
import type { PortableBackupBundle } from "../types.ts";
import { JarvisStore } from "./db.ts";

function formatLocalDate(d: Date): string {
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

export function computeBundleSha256(payload: PortableBackupBundle["payload"]): string {
  return createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex");
}

/**
 * Portable Personal Data Bundle Exporter (V1.2 · Zero Lock-In Data Ownership).
 *
 * Exports auditable, secret-free JSON snapshots of user memory, Persona diaries,
 * commitments, watch concerns, and verified Markdown skills:
 *  - Strictly omits all API keys, bot tokens, and bearer credentials
 *  - Enforces the Life×Work Privacy Firewall (`work_outbound` physically strips
 *    100% of `life` domain items and private personal diaries)
 *  - Attaches a deterministic SHA-256 checksum over the canonical payload.
 */
export function buildPortableBackupBundle(
  config: JarvisConfig,
  store: JarvisStore,
  scope: "personal_private" | "work_outbound" = "personal_private"
): PortableBackupBundle {
  const isWorkOnly = scope === "work_outbound";

  const activeFacts = isWorkOnly
    ? store.getActiveFacts().filter((f) => f.category === "boundary" || f.category === "goal")
    : store.getActiveFacts();

  const diaries = isWorkOnly ? [] : store.listDiaries(60);

  const commitments = isWorkOnly
    ? store.listCommitments("work")
    : store.listCommitments();

  const concerns = isWorkOnly
    ? store.listConcerns(false).filter((c) => c.domain === "work")
    : store.listConcerns(false);

  const rawSkills = isWorkOnly
    ? store.listCrystallizedSkills(100).filter((s) => s.domain === "work")
    : store.listCrystallizedSkills(100);

  const skills = rawSkills.map((s) => ({
    ...s,
    markdownContent: existsSync(s.markdownPath) ? readFileSync(s.markdownPath, "utf8") : null,
  }));

  const schedulerRuns = isWorkOnly ? [] : store.listSchedulerRuns(30);

  const payload: PortableBackupBundle["payload"] = {
    activeFacts,
    diaries,
    commitments,
    concerns,
    skills,
    schedulerRuns,
  };

  return {
    schemaVersion: "jarvis.bundle.v1",
    appVersion: JARVIS_VERSION,
    exportedAt: new Date().toISOString(),
    scope,
    policySummary: {
      llmProvider: config.llmProvider,
      dailyInterruptionBudget: config.dailyInterruptionBudget,
      quietHours: `${config.quietStartHour}:00 - ${config.quietEndHour}:00`,
      utilityThreshold: config.utilityThreshold,
    },
    counts: {
      activeFacts: activeFacts.length,
      diaries: diaries.length,
      commitments: commitments.length,
      concerns: concerns.length,
      skills: skills.length,
      schedulerRuns: schedulerRuns.length,
    },
    payload,
    integritySha256: computeBundleSha256(payload),
  };
}

export function writePortableBackupSnapshot(
  config: JarvisConfig,
  store: JarvisStore,
  scope: "personal_private" | "work_outbound" = "personal_private"
): { bundle: PortableBackupBundle; filePath: string } {
  const bundle = buildPortableBackupBundle(config, store, scope);
  const dateStr = formatLocalDate(new Date());
  const suffix = scope === "work_outbound" ? "-work" : "";
  const filePath = path.join(store.dataDir, "backups", `jarvis-backup-${dateStr}${suffix}.json`);
  writeFileSync(filePath, JSON.stringify(bundle, null, 2), "utf8");
  return { bundle, filePath };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const config = loadConfig();
  const store = new JarvisStore(config.dataDir);
  try {
    const scope = process.argv.includes("--work-only") ? "work_outbound" : "personal_private";
    const { bundle, filePath } = writePortableBackupSnapshot(config, store, scope);
    console.log(
      `\nJarvis Portable Backup (${bundle.schemaVersion} · scope=${bundle.scope})\n` +
        `  File   : ${filePath}\n` +
        `  Counts : facts=${bundle.counts.activeFacts}, diaries=${bundle.counts.diaries}, commitments=${bundle.counts.commitments}, skills=${bundle.counts.skills}\n` +
        `  SHA256 : ${bundle.integritySha256}\n`
    );
  } finally {
    store.close();
  }
}

import { timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../config.ts";
import { DiaryMemoryEngine } from "../memory/diaryMemory.ts";
import type { PortableBackupBundle, PortableImportReport } from "../types.ts";
import { JarvisStore } from "./db.ts";
import { computeBundleSha256 } from "./exporter.ts";

const SAFE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SAFE_SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,60}$/;

function verifySha256ConstantTime(expectedHex: string, actualHex: string): boolean {
  if (!/^[a-f0-9]{64}$/i.test(expectedHex) || !/^[a-f0-9]{64}$/i.test(actualHex)) {
    return false;
  }
  const a = Buffer.from(expectedHex.toLowerCase(), "hex");
  const b = Buffer.from(actualHex.toLowerCase(), "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Tamper-Proof Portable Backup Importer (V1.3 · Cross-Machine Zero-Lock-In Restore).
 *
 * Security & correctness invariants:
 *  1. Fail-Closed Integrity Gate: recomputes SHA-256 over `bundle.payload` using
 *     constant-time comparison; rejects tampered/corrupted bundles before writing a single row.
 *  2. Path-Traversal Defense & Cross-Machine Re-Anchoring: validates diary dates (`YYYY-MM-DD`)
 *     and skill slugs (`[a-z0-9_-]`), ignoring untrusted source absolute paths and writing
 *     restored Markdown artifacts strictly inside `store.dataDir`.
 *  3. Idempotent Bi-Temporal Merge: skips exact duplicate active facts, preserves higher
 *     existing `reuseCount` on already-present skills, and syncs `data/memory/user.md`.
 */
export function importPortableBackupBundle(
  rawBundle: unknown,
  store: JarvisStore,
  memory: DiaryMemoryEngine
): PortableImportReport {
  if (!rawBundle || typeof rawBundle !== "object") {
    throw new Error("Invalid backup bundle: expected JSON object.");
  }
  const bundle = rawBundle as Partial<PortableBackupBundle>;
  if (bundle.schemaVersion !== "jarvis.bundle.v1") {
    throw new Error(
      `Unsupported bundle schemaVersion: ${String(bundle.schemaVersion ?? "missing")}`
    );
  }
  if (!bundle.payload || typeof bundle.payload !== "object") {
    throw new Error("Invalid backup bundle: missing payload.");
  }
  if (typeof bundle.integritySha256 !== "string") {
    throw new Error("Invalid backup bundle: missing integritySha256.");
  }

  const computedSha = computeBundleSha256(bundle.payload);
  if (!verifySha256ConstantTime(bundle.integritySha256, computedSha)) {
    throw new Error(
      `integrity_mismatch: bundle SHA-256 verification failed (expected=${bundle.integritySha256.slice(0, 12)}..., actual=${computedSha.slice(0, 12)}...).`
    );
  }

  const payload = bundle.payload;
  const imported = {
    facts: 0,
    skippedDuplicateFacts: 0,
    diaries: 0,
    commitments: 0,
    concerns: 0,
    skills: 0,
    schedulerRuns: 0,
  };
  let rejectedUnsafePaths = 0;

  // 1. Merge active facts non-destructively (skip exact active key+value duplicates)
  const existingFacts = store.getActiveFacts();
  for (const f of payload.activeFacts ?? []) {
    const isDup = existingFacts.some(
      (ef) => ef.factKey === f.factKey && ef.factValue === f.factValue && ef.category === f.category
    );
    if (isDup) {
      imported.skippedDuplicateFacts += 1;
      continue;
    }
    memory.recordFact({
      factKey: f.factKey,
      factValue: f.factValue,
      category: f.category,
      baseWeight: f.baseWeight,
      halfLifeDays: f.halfLifeDays,
      validFrom: f.validFrom,
      source: f.source || "portable_import",
    });
    imported.facts += 1;
  }

  // 2. Restore Persona diaries (SQLite + local data/memory/diary/YYYY-MM-DD.md)
  for (const d of payload.diaries ?? []) {
    if (!SAFE_DATE_RE.test(String(d.date || ""))) {
      rejectedUnsafePaths += 1;
      continue;
    }
    store.saveDiary(d);
    if (typeof d.markdown === "string" && d.markdown.length > 0) {
      writeFileSync(path.join(store.dataDir, "memory", "diary", `${d.date}.md`), d.markdown, "utf8");
    }
    imported.diaries += 1;
  }

  // 3. Restore commitments
  for (const c of payload.commitments ?? []) {
    store.saveCommitment(c);
    imported.commitments += 1;
  }

  // 4. Restore watch concerns
  for (const concern of payload.concerns ?? []) {
    store.saveConcern(concern);
    imported.concerns += 1;
  }

  // 5. Restore verified skills (re-anchored to destination store.dataDir/skills/<slug>.md)
  const existingSkills = store.listCrystallizedSkills(200);
  for (const s of payload.skills ?? []) {
    const slug = String(s.slug || "").toLowerCase();
    if (!SAFE_SLUG_RE.test(slug)) {
      rejectedUnsafePaths += 1;
      continue;
    }
    const localMdPath = path.join(store.dataDir, "skills", `${slug}.md`);
    if (typeof s.markdownContent === "string" && s.markdownContent.length > 0) {
      writeFileSync(localMdPath, s.markdownContent, "utf8");
    }
    const prev = existingSkills.find((es) => es.slug === slug);
    store.saveCrystallizedSkill({
      id: prev ? prev.id : s.id,
      slug,
      title: s.title,
      domain: s.domain,
      sourceJobId: s.sourceJobId,
      stepsSummary: s.stepsSummary,
      reuseCount: Math.max(prev ? prev.reuseCount : 0, Number(s.reuseCount || 0)),
      successCount: Math.max(prev ? (prev.successCount ?? 0) : 0, Number(s.successCount ?? 0)),
      failureCount: Math.max(prev ? (prev.failureCount ?? 0) : 0, Number(s.failureCount ?? 0)),
      archived: Boolean(s.archived ?? prev?.archived ?? false),
      markdownPath: localMdPath,
      createdAt: prev ? prev.createdAt : s.createdAt,
    });
    imported.skills += 1;
  }

  // 6. Restore scheduler runs so mid-evening restore does not double-trigger today
  for (const run of payload.schedulerRuns ?? []) {
    store.saveSchedulerRun(run);
    imported.schedulerRuns += 1;
  }

  memory.syncUserProfileMarkdown();

  return {
    bundleVersion: bundle.schemaVersion,
    scope: bundle.scope === "work_outbound" ? "work_outbound" : "personal_private",
    integritySha256: computedSha,
    imported,
    rejectedUnsafePaths,
  };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const filePath = process.argv[2];
  if (!filePath || !existsSync(filePath)) {
    console.error("Usage: npm run restore -- <path/to/jarvis-backup.json>");
    process.exit(1);
  }
  const config = loadConfig();
  const store = new JarvisStore(config.dataDir);
  const memory = new DiaryMemoryEngine(store);
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    const report = importPortableBackupBundle(parsed, store, memory);
    console.log(
      `\nJarvis Portable Restore SUCCEEDED (${report.bundleVersion} · scope=${report.scope})\n` +
        `  SHA256   : ${report.integritySha256}\n` +
        `  Imported : facts=${report.imported.facts} (dupSkipped=${report.imported.skippedDuplicateFacts}), diaries=${report.imported.diaries}, commitments=${report.imported.commitments}, skills=${report.imported.skills}\n`
    );
  } finally {
    store.close();
  }
}

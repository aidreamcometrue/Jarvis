import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import type { JarvisStore } from "../storage/db.ts";
import type { BackgroundJob, CrystallizedSkill } from "../types.ts";

function toSlug(title: string, jobId: string): string {
  const ascii = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return ascii ? `${ascii}-${jobId.slice(-4)}` : `skill-${jobId.slice(-6)}`;
}

/**
 * Procedural Skill Crystallizer (Hermes-inspired compounding loop · V0.8).
 *
 * Fail-Closed Anti-Pollution Gate:
 * Only jobs that have passed independent Actor-Verifier (`status === "completed_verified"`
 * AND `verificationReport?.verified === true`) are eligible to be crystallized into
 * reusable Markdown Skills under `data/skills/<slug>.md`.
 */
export class SkillCrystallizer {
  private readonly store: JarvisStore;

  constructor(store: JarvisStore) {
    this.store = store;
  }

  public crystallizeFromJob(jobId: string): CrystallizedSkill {
    const job = this.store.getBackgroundJob(jobId);
    if (!job) {
      throw new Error(`Job not found: ${jobId}`);
    }
    return this.crystallize(job);
  }

  public crystallize(job: BackgroundJob): CrystallizedSkill {
    if (job.status !== "completed_verified" || !job.verificationReport?.verified) {
      throw new Error(
        `Anti-pollution gate rejected crystallization: job ${job.id} is not completed_verified (status=${job.status}).`
      );
    }

    const slug = toSlug(job.title, job.id);
    const markdownPath = path.join(this.store.dataDir, "skills", `${slug}.md`);
    const now = new Date().toISOString();
    const stepsSummary = job.steps.map(
      (s, i) => `${i + 1}. [${s.kind}] ${s.label} (receipt: ${s.receipt || "verified"})`
    );

    const md = [
      `---`,
      `name: ${slug}`,
      `domain: ${job.domain}`,
      `source_job: ${job.id}`,
      `verified_at: ${job.verificationReport.verifiedAt}`,
      `---`,
      "",
      `# Crystallized Skill · ${job.title}`,
      "",
      `- **Goal**: ${job.goal}`,
      `- **Done When**: ${job.doneWhen}`,
      `- **Verified Evidence**: ${job.verificationReport.checkedEvidence.join(" | ")}`,
      "",
      "## Deterministic Execution Steps",
      ...stepsSummary,
      "",
      "## Safety Guardrails",
      "- Keep `read_only` context gathering separate from `external_write` approval gates.",
      "- Re-run independent `verifyJobEvidence` on every reuse.",
      "",
    ].join("\n");

    const existing = this.store
      .listCrystallizedSkills(100)
      .find((s) => s.sourceJobId === job.id || s.slug === slug);

    writeFileSync(markdownPath, md, "utf8");

    const skill: CrystallizedSkill = {
      id: existing ? existing.id : `skl_${randomUUID().slice(0, 8)}`,
      slug,
      title: job.title,
      domain: job.domain,
      sourceJobId: job.id,
      stepsSummary,
      reuseCount: existing ? existing.reuseCount : 0,
      markdownPath,
      createdAt: existing ? existing.createdAt : now,
    };
    this.store.saveCrystallizedSkill(skill);
    return skill;
  }
}

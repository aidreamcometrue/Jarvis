import { randomUUID } from "node:crypto";
import { existsSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { JarvisStore } from "../storage/db.ts";
import type { BackgroundJob, CrystallizedSkill, HerderSession } from "../types.ts";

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
      successCount: existing ? (existing.successCount ?? 0) : 0,
      failureCount: existing ? (existing.failureCount ?? 0) : 0,
      archived: existing ? Boolean(existing.archived) : false,
      markdownPath,
      createdAt: existing ? existing.createdAt : now,
    };
    this.store.saveCrystallizedSkill(skill);
    return skill;
  }

  /**
   * Crystallizes a verified V2.0 HerderSession into a reusable Markdown Skill (V2.4).
   * Fail-Closed Anti-Pollution Gate: rejects any session not `completed_verified && verified`
   * or missing a non-empty deliverable artifact on disk.
   */
  public crystallizeFromHerderSession(sessionId: string): CrystallizedSkill {
    const session = this.store.getHerderSession(sessionId);
    if (!session) {
      throw new Error(`Herder session not found: ${sessionId}`);
    }
    return this.crystallizeHerderSession(session);
  }

  public crystallizeHerderSession(session: HerderSession): CrystallizedSkill {
    const artifactOk =
      Boolean(session.artifactPath) &&
      existsSync(session.artifactPath!) &&
      statSync(session.artifactPath!).size > 0;
    if (session.status !== "completed_verified" || !session.verified || !artifactOk) {
      throw new Error(
        `Anti-pollution gate rejected crystallization: herder session ${session.id} is not completed_verified with disk artifact (status=${session.status}, verified=${session.verified}).`
      );
    }

    const approvals = this.store
      .listApprovalItems(150, false)
      .filter((a) => a.sessionId === session.id);

    const slug = toSlug(session.title, session.id);
    const markdownPath = path.join(this.store.dataDir, "skills", `${slug}.md`);
    const now = new Date().toISOString();

    const stepsSummary: string[] = [
      `1. [dispatch:${session.agentKind}] ${session.title} (workspace: ${session.workspace})`,
      ...approvals.map(
        (a, i) =>
          `${i + 2}. [approval:${a.finalSource ?? a.suggestedSource}] ${a.redactedCommand} -> ${a.finalAction ?? a.suggestedAction}`
      ),
      ...session.steerLog.map(
        (e, i) =>
          `${approvals.length + i + 2}. [steer:${e.sourceDevice}] ${e.instruction}`
      ),
    ];

    const md = [
      `---`,
      `name: ${slug}`,
      `domain: ${session.domain}`,
      `source_session: ${session.id}`,
      `agent_profile: ${session.agentKind}`,
      `verified_at: ${session.updatedAt}`,
      `---`,
      "",
      `# Crystallized Skill · ${session.title}`,
      "",
      `- **Agent Profile**: \`${session.agentKind}\``,
      `- **Goal**: ${session.goal}`,
      `- **Verified Deliverable**: \`${path.basename(session.artifactPath!)}\``,
      "",
      "## Verified Trajectory & Steering Lessons",
      ...stepsSummary,
      "",
      "## Safety Guardrails",
      "- Preserve Three-Role Separation: Herder coordinates while ApprovalPipeline enforces Hard Guard List.",
      "- Re-verify disk artifact integrity on every reuse.",
      "",
    ].join("\n");

    const existing = this.store
      .listCrystallizedSkills(100)
      .find((s) => s.sourceJobId === session.id || s.slug === slug);

    writeFileSync(markdownPath, md, "utf8");

    const skill: CrystallizedSkill = {
      id: existing ? existing.id : `skl_${randomUUID().slice(0, 8)}`,
      slug,
      title: session.title,
      domain: session.domain,
      sourceJobId: session.id,
      stepsSummary,
      reuseCount: existing ? existing.reuseCount : 0,
      successCount: existing ? (existing.successCount ?? 0) : 0,
      failureCount: existing ? (existing.failureCount ?? 0) : 0,
      archived: existing ? Boolean(existing.archived) : false,
      markdownPath,
      createdAt: existing ? existing.createdAt : now,
    };
    this.store.saveCrystallizedSkill(skill);
    return skill;
  }
}

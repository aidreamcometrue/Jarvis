import { randomUUID } from "node:crypto";
import { existsSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { SkillMatcher } from "../skills/matcher.ts";
import type { JarvisStore } from "../storage/db.ts";
import type {
  BackgroundJob,
  JobStep,
  JobVerificationReport,
  LifeWorkDomain,
  PendingAsk,
  SkillMatchResult,
} from "../types.ts";

const PLACEHOLDER_RECEIPTS = new Set(["", "ok", "done", "success", "mock", "todo", "tbd"]);

/**
 * Independent Actor-Verifier (Super Agent anti-fake-completion layer).
 *
 * Strictly separated from the Actor that ran the steps:
 *  - Verifies every step reached `done`
 *  - Verifies claimed `artifactPath` actually exists on disk with non-zero bytes
 *  - Rejects empty/placeholder receipts ("ok", "done", etc.)
 *  - Explicitly lists every unverified gap under `notVerified` instead of faking success.
 */
export function verifyJobEvidence(job: BackgroundJob): JobVerificationReport {
  const checkedEvidence: string[] = [];
  const notVerified: string[] = [];

  for (const step of job.steps) {
    if (step.status !== "done") {
      notVerified.push(`[${step.id}] ${step.label}: status=${step.status} (not done)`);
      continue;
    }

    if (step.artifactPath) {
      if (existsSync(step.artifactPath)) {
        const bytes = statSync(step.artifactPath).size;
        if (bytes > 0) {
          checkedEvidence.push(
            `[${step.id}] artifact verified on disk (${bytes} bytes): ${path.basename(step.artifactPath)}`
          );
        } else {
          notVerified.push(`[${step.id}] artifact exists but is empty (0 bytes): ${step.artifactPath}`);
        }
      } else {
        notVerified.push(`[${step.id}] claimed artifact missing on disk: ${step.artifactPath}`);
      }
    }

    const cleanReceipt = (step.receipt || "").trim();
    if (!cleanReceipt || PLACEHOLDER_RECEIPTS.has(cleanReceipt.toLowerCase()) || cleanReceipt.length < 6) {
      notVerified.push(`[${step.id}] ${step.label}: missing concrete verifiable receipt`);
    } else {
      checkedEvidence.push(`[${step.id}] receipt=${cleanReceipt}`);
    }
  }

  return {
    verified: notVerified.length === 0 && checkedEvidence.length > 0,
    checkedEvidence,
    notVerified,
    verifiedAt: new Date().toISOString(),
  };
}

/**
 * Super Agent Async BackgroundJob Runner with Checkpointing (V0.7).
 *
 * Bridges light Personal Agent UX with heavy multi-step Super Agent execution:
 *  - Persists exact `currentStepIndex` checkpoint to SQLite after every step
 *  - Suspends cleanly on `external_write` steps by issuing a non-blocking mobile PendingAsk card
 *  - Resumes from exact saved checkpoint without re-running completed earlier steps
 *  - Hands off to independent `verifyJobEvidence` before marking `completed_verified`.
 */
export class BackgroundJobRunner {
  private readonly store: JarvisStore;
  private readonly matcher: SkillMatcher;

  constructor(store: JarvisStore) {
    this.store = store;
    this.matcher = new SkillMatcher(store);
  }

  public getSkillMatcher(): SkillMatcher {
    return this.matcher;
  }

  public createAndRun(input: {
    title: string;
    goal?: string;
    domain?: LifeWorkDomain;
    doneWhen?: string;
    includeExternalStep?: boolean;
    reuseSkill?: boolean;
  }): { job: BackgroundJob; pendingAsk?: PendingAsk; matchedSkill?: SkillMatchResult | null } {
    const id = `job_${randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    const domain: LifeWorkDomain = input.domain ?? "work";
    const includeExternal =
      input.includeExternalStep ??
      /(发送|外发|邮件|下单|支付|提交PR|发布|email|send|publish|pay)/i.test(
        `${input.title} ${input.goal || ""}`
      );

    const matchedSkill =
      input.reuseSkill === false
        ? null
        : this.matcher.match({
            query: `${input.title} ${input.goal || ""}`,
            domain,
          });

    if (matchedSkill) {
      const incremented = this.store.incrementSkillReuseCount(matchedSkill.skill.id);
      if (incremented) {
        matchedSkill.skill = incremented;
      }
    }

    const steps: JobStep[] = [
      {
        id: "s1_context",
        label: matchedSkill
          ? `汇总上下文并复用 Skill「${matchedSkill.skill.slug}」（只读）`
          : "汇总上下文与前置约束（只读）",
        kind: "read_only",
        status: "pending",
        runCount: 0,
      },
      {
        id: "s2_artifact",
        label: "生成结构化本地交付物（Markdown 落盘）",
        kind: "local_write",
        status: "pending",
        runCount: 0,
      },
    ];

    if (includeExternal) {
      steps.push({
        id: "s3_external",
        label: "外部副作用动作（需手机非阻塞审批后执行）",
        kind: "external_write",
        status: "pending",
        runCount: 0,
      });
    }

    const job: BackgroundJob = {
      id,
      domain,
      title: input.title.trim(),
      goal: (input.goal || input.title).trim(),
      doneWhen: input.doneWhen?.trim() || "本地产物落盘且通过独立 Verifier 证据核验",
      status: "queued",
      currentStepIndex: 0,
      steps,
      pendingAskId: null,
      matchedSkillId: matchedSkill ? matchedSkill.skill.id : null,
      matchedSkillSlug: matchedSkill ? matchedSkill.skill.slug : null,
      verificationReport: null,
      createdAt: now,
      updatedAt: now,
    };

    this.store.saveBackgroundJob(job);
    const result = this.advance(job.id, false);
    return { ...result, matchedSkill };
  }

  /**
   * Resumes a suspended job after the user resolves its non-blocking mobile approval card.
   */
  public resumeFromApproval(
    jobId: string,
    decision: "approve" | "reject" | "draft_only"
  ): { job: BackgroundJob; pendingAsk?: PendingAsk } {
    const job = this.store.getBackgroundJob(jobId);
    if (!job) {
      throw new Error(`BackgroundJob not found: ${jobId}`);
    }

    if (decision === "reject") {
      job.status = "cancelled";
      job.pendingAskId = null;
      job.updatedAt = new Date().toISOString();
      this.store.saveBackgroundJob(job);
      return { job };
    }

    if (decision === "draft_only") {
      // Drop pending external_write step and verify local artifacts only
      job.steps = job.steps.filter((s) => s.kind !== "external_write");
      job.pendingAskId = null;
      job.currentStepIndex = Math.min(job.currentStepIndex, job.steps.length);
      this.store.saveBackgroundJob(job);
      return this.advance(job.id, false);
    }

    // Approved: resume from exact checkpoint with external step authorized
    job.pendingAskId = null;
    this.store.saveBackgroundJob(job);
    return this.advance(job.id, true);
  }

  /**
   * Advances job from `job.currentStepIndex` step-by-step, saving a checkpoint after every step.
   */
  public advance(
    jobId: string,
    externalStepApproved: boolean
  ): { job: BackgroundJob; pendingAsk?: PendingAsk } {
    const job = this.store.getBackgroundJob(jobId);
    if (!job) {
      throw new Error(`BackgroundJob not found: ${jobId}`);
    }
    if (job.status === "cancelled" || job.status === "completed_verified") {
      return { job };
    }

    job.status = "running";
    job.updatedAt = new Date().toISOString();
    this.store.saveBackgroundJob(job);

    while (job.currentStepIndex < job.steps.length) {
      const step = job.steps[job.currentStepIndex];

      // Never re-run already completed steps across crash/resume checkpoints
      if (step.status === "done") {
        job.currentStepIndex += 1;
        continue;
      }

      if (step.kind === "external_write" && !externalStepApproved) {
        step.status = "waiting_approval";
        const ask: PendingAsk = {
          id: `ask_${randomUUID().slice(0, 8)}`,
          question: `后台任务「${job.title}」已到外部写步骤，是否批准继续？`,
          contextSummary: `Checkpoint ${job.currentStepIndex + 1}/${job.steps.length}：已完成前面 ${job.currentStepIndex} 步本地产物，批准后将从断点续跑。`,
          options: [
            { id: "approve", label: "批准续跑", description: "授权当前外部步骤并完成验收" },
            { id: "draft_only", label: "仅留本地产物", description: "跳过外发，直接验收本地文档" },
            { id: "reject", label: "取消任务", description: "终止该后台任务" },
          ],
          status: "pending",
          selectedOptionId: null,
          answerNote: null,
          waitMode: "non_blocking",
          createdAt: new Date().toISOString(),
          resolvedAt: null,
        };
        this.store.savePendingAsk(ask);
        job.status = "suspended_approval";
        job.pendingAskId = ask.id;
        job.updatedAt = new Date().toISOString();
        this.store.saveBackgroundJob(job);
        return { job, pendingAsk: ask };
      }

      // Execute step deterministically and save checkpoint
      step.runCount += 1;
      const doneAt = new Date().toISOString();
      if (step.kind === "read_only") {
        const factsCount = this.store.getActiveFacts().length;
        const openCommitments = this.store
          .listCommitments(job.domain)
          .filter((c) => c.status !== "done").length;
        const skillTag = job.matchedSkillSlug ? `,reused_skill=${job.matchedSkillSlug}` : "";
        step.receipt = `context_gathered:facts=${factsCount},open_${job.domain}=${openCommitments}${skillTag}`;
      } else if (step.kind === "local_write") {
        const artifactPath = path.join(this.store.dataDir, "jobs", `${job.id}.md`);
        const mdLines = [
          `# Background Job Artifact · ${job.title}`,
          "",
          `- **Job ID**: \`${job.id}\``,
          `- **Domain**: \`${job.domain}\``,
          `- **Goal**: ${job.goal}`,
          `- **Done When**: ${job.doneWhen}`,
          ...(job.matchedSkillSlug ? [`- **Reused Verified Skill**: \`${job.matchedSkillSlug}\``] : []),
          `- **Generated At**: ${doneAt}`,
          "",
          "## Structured Execution Brief",
          "1. Read-only context gathered cleanly without leaking cross-domain data.",
          "2. Actionable deliverable persisted locally for independent Verifier inspection.",
          "",
        ];
        writeFileSync(artifactPath, mdLines.join("\n"), "utf8");
        step.artifactPath = artifactPath;
        step.receipt = `artifact_written:${path.basename(artifactPath)}`;
      } else {
        step.receipt = `external_action_approved_and_queued:${job.id}`;
      }

      step.status = "done";
      step.completedAt = doneAt;
      job.currentStepIndex += 1;
      job.updatedAt = doneAt;
      // Persist checkpoint immediately after each step
      this.store.saveBackgroundJob(job);
    }

    // Independent Actor-Verifier phase
    const report = verifyJobEvidence(job);
    job.verificationReport = report;
    job.status = report.verified ? "completed_verified" : "failed_verification";
    job.updatedAt = new Date().toISOString();
    this.store.saveBackgroundJob(job);
    return { job };
  }
}

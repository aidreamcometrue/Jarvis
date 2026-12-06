import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import type { JarvisStore } from "../storage/db.ts";
import type { DiaryEntry, MemoryFact } from "../types.ts";

/**
 * Exponential decay inspired by User Profile tag-decay modeling & Ebbinghaus curve.
 * Effective weight = baseWeight * 0.5 ^ (ageDays / halfLifeDays)
 */
export function computeDecayedWeight(fact: MemoryFact, nowMs = Date.now()): number {
  const fromMs = Date.parse(fact.validFrom);
  if (Number.isNaN(fromMs)) return fact.baseWeight;
  const ageDays = Math.max(0, (nowMs - fromMs) / (1000 * 3600 * 24));
  const halfLife = Math.max(1, fact.halfLifeDays);
  const decayed = fact.baseWeight * Math.pow(0.5, ageDays / halfLife);
  return Number(Math.max(0.05, Math.min(1, decayed)).toFixed(4));
}

export class DiaryMemoryEngine {
  private readonly store: JarvisStore;

  constructor(store: JarvisStore) {
    this.store = store;
  }

  public recordFact(input: {
    factKey: string;
    factValue: string;
    category: MemoryFact["category"];
    baseWeight?: number;
    halfLifeDays?: number;
    source?: string;
    validFrom?: string;
  }): MemoryFact {
    const fact: MemoryFact = {
      id: `fact_${randomUUID().slice(0, 10)}`,
      factKey: input.factKey,
      factValue: input.factValue,
      category: input.category,
      baseWeight: input.baseWeight ?? 0.85,
      halfLifeDays: input.halfLifeDays ?? (input.category === "boundary" ? 180 : 30),
      validFrom: input.validFrom ?? new Date().toISOString(),
      validUntil: null,
      source: input.source ?? "conversation",
    };
    this.store.upsertFact(fact);
    this.syncUserProfileMarkdown();
    return {
      ...fact,
      effectiveWeight: computeDecayedWeight(fact),
    };
  }

  public getRankedProfile(nowMs = Date.now()): MemoryFact[] {
    return this.store
      .getActiveFacts()
      .map((f) => ({
        ...f,
        effectiveWeight: computeDecayedWeight(f, nowMs),
      }))
      .sort((a, b) => (b.effectiveWeight ?? 0) - (a.effectiveWeight ?? 0));
  }

  public deleteFact(factId: string): boolean {
    const ok = this.store.invalidateFact(factId);
    if (ok) this.syncUserProfileMarkdown();
    return ok;
  }

  /**
   * Hermes-style human-readable, auditable Markdown mirror of decayed profile.
   */
  public syncUserProfileMarkdown(): string {
    const ranked = this.getRankedProfile();
    const lines = [
      "# User Profile (Bi-Temporal & Decay-Aware)",
      "",
      `> Updated: ${new Date().toISOString()}`,
      "> All edits are versioned non-destructively in SQLite (`valid_until`), and weights decay exponentially over time.",
      "",
    ];
    if (ranked.length === 0) {
      lines.push("_No active facts recorded yet._");
    } else {
      lines.push("| Category | Key | Value | Effective Weight | Half-Life (d) | Valid From |");
      lines.push("| :--- | :--- | :--- | ---: | ---: | :--- |");
      for (const f of ranked) {
        lines.push(
          `| ${f.category} | ${f.factKey} | ${f.factValue} | ${(f.effectiveWeight ?? f.baseWeight).toFixed(2)} | ${f.halfLifeDays} | ${f.validFrom.slice(0, 10)} |`
        );
      }
    }
    const md = `${lines.join("\n")}\n`;
    writeFileSync(path.join(this.store.dataDir, "memory", "user.md"), md, "utf8");
    return md;
  }

  /**
   * Sleep-Time Persona Diary Consolidation (Scallopbot + Letta inspired):
   * Compresses raw daily conversations, held-back interruptions, and user feedback
   * into an inspectable first-person Persona Diary entry.
   */
  public writeDailyDiary(dateStr = new Date().toISOString().slice(0, 10)): DiaryEntry {
    const messages = this.store.getMessagesByDate(dateStr);
    const traces = this.store.getTracesByDate(dateStr);
    const userMsgs = messages.filter((m) => m.role === "user");

    const notified = traces.filter((t) => t.decision === "notify");
    const heldBack = traces.filter((t) => t.decision !== "notify");
    const dismissed = traces.filter(
      (t) => t.feedback === "dismissed" || t.feedback === "muted_category"
    );
    const accepted = traces.filter((t) => t.feedback === "accepted");

    const helpedWith =
      userMsgs.length > 0
        ? userMsgs.slice(-5).map((m) => `回应诉求：「${m.content.slice(0, 46)}」`)
        : ["今天处于安静待命状态，未主动打扰。"];

    const heldBackHighlights = heldBack
      .slice(0, 5)
      .map(
        (t) =>
          `拦截「${t.title}」(${t.category}) → ${t.decision}（${t.reason}）`
      );

    const feedbackLessons: string[] = [];
    for (const d of dismissed) {
      feedbackLessons.push(
        `负反馈纠偏：「${d.title}」被标记为 ${d.feedback}，已自动提高 ${d.category} 的打扰惩罚权重。`
      );
    }
    for (const a of accepted) {
      feedbackLessons.push(
        `正向确认：「${a.title}」被采纳，保留 ${a.category} 在当前场景下的触达节奏。`
      );
    }
    if (feedbackLessons.length === 0) {
      feedbackLessons.push("今日暂无负反馈投诉，继续保持克制推送阈值。");
    }

    const moodTone =
      dismissed.length > 0
        ? "自省与收敛"
        : heldBack.length >= 2
          ? "安静守护"
          : "平稳专注";

    const tomorrowAdjustment =
      dismissed.length > 0
        ? `明天对 ${[...new Set(dismissed.map((d) => d.category))].join(" / ")} 类提醒进一步提高门控阈值，非紧急一律沉入晚间简报。`
        : "明天继续坚守「有把握才开口、专注/驾驶/健身零打扰」原则，并在空闲窗口汇总延后事项。";

    const summary = `今天共对话 ${userMsgs.length} 轮，评估主动触达 ${traces.length} 次：放行 ${notified.length} 次、为你拦下 ${heldBack.length} 次潜在打扰，收到 ${accepted.length} 次采纳与 ${dismissed.length} 次负反馈。`;

    const markdown = [
      `# Jarvis Persona Diary · ${dateStr}`,
      "",
      `- **今日基调**：${moodTone}`,
      `- **一句话复盘**：${summary}`,
      "",
      "## 1. 今天一起做成的事",
      ...helpedWith.map((item) => `- ${item}`),
      "",
      `## 2. 今天替你挡掉的打扰（共 ${heldBack.length} 次）`,
      ...(heldBackHighlights.length > 0
        ? heldBackHighlights.map((item) => `- ${item}`)
        : ["- 今日无多余主动噪音事件。"]),
      "",
      "## 3. 从你的反馈中学到的边界",
      ...feedbackLessons.map((item) => `- ${item}`),
      "",
      "## 4. 明天我要怎么调整",
      `> ${tomorrowAdjustment}`,
      "",
    ].join("\n");

    const entry: DiaryEntry = {
      date: dateStr,
      moodTone,
      summary,
      helpedWith,
      heldBackCount: heldBack.length,
      heldBackHighlights,
      feedbackLessons,
      tomorrowAdjustment,
      markdown,
      createdAt: new Date().toISOString(),
    };

    this.store.saveDiary(entry);
    writeFileSync(
      path.join(this.store.dataDir, "memory", "diary", `${dateStr}.md`),
      markdown,
      "utf8"
    );
    return entry;
  }
}

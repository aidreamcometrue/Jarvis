import type { JarvisStore } from "../storage/db.ts";
import type {
  JarvisViewCard,
  ProactiveCategory,
  SubtractionAuditReport,
  SubtractionCandidate,
} from "../types.ts";
import { computeDecayedWeight, DiaryMemoryEngine } from "./diaryMemory.ts";

/**
 * Subtraction Curator (减法整理器 · V0.8).
 *
 * Inspired by AdTech strategy retirement ("减法 Agent"):
 * Most Personal Agents only ADD memories, tasks, and rules until the system
 * becomes noisy and stale. Subtraction Curator periodically audits three bloat sources:
 *  1. Decayed stale memories (`effectiveWeight <= 0.15`), STRICTLY protecting `boundary` facts
 *  2. Zombie commitments untouched for >= 14 days or nudged >= 3 times with no progress
 *  3. Chronically muted notification categories (`penalty >= 0.45 && dismissCount >= 3`)
 *
 * Never silently deletes anything: produces an inspectable 1-screen proposal card
 * and applies only reversible, bi-temporal archival upon explicit user confirmation.
 */
export class SubtractionCurator {
  private readonly store: JarvisStore;
  private readonly memory: DiaryMemoryEngine;

  constructor(store: JarvisStore, memory: DiaryMemoryEngine) {
    this.store = store;
    this.memory = memory;
  }

  public audit(nowMs = Date.now()): SubtractionAuditReport {
    const candidates: SubtractionCandidate[] = [];
    const activeFacts = this.store.getActiveFacts();
    let protectedBoundariesCount = 0;

    // 1. Audit stale decayed memories (hard-protect `boundary` facts)
    for (const fact of activeFacts) {
      if (fact.category === "boundary") {
        protectedBoundariesCount += 1;
        continue;
      }
      const w = computeDecayedWeight(fact, nowMs);
      if (w <= 0.15) {
        candidates.push({
          id: `sub_fact_${fact.id}`,
          kind: "stale_fact",
          targetId: fact.id,
          label: `过期画像：${fact.factKey} = ${fact.factValue}`,
          reason: `指数衰减权重已降至 ${w.toFixed(2)}（≤ 0.15 阈值），建议归档瘦身`,
          reversibleAction: "非破坏性标记 valid_until（保留历史版本可查）",
        });
      }
    }

    // 2. Audit zombie commitments (>= 14 days stagnant OR nudged >= 3 times)
    const commitments = this.store
      .listCommitments()
      .filter((c) => c.status === "open" || c.status === "in_progress");
    for (const c of commitments) {
      const ageDays = Math.max(0, (nowMs - Date.parse(c.updatedAt)) / (1000 * 3600 * 24));
      if (ageDays >= 14 || c.nudgeCountToday >= 3) {
        candidates.push({
          id: `sub_cmt_${c.id}`,
          kind: "zombie_commitment",
          targetId: c.id,
          label: `僵尸待办：[${c.domain} ${c.priority}] ${c.title}`,
          reason:
            ageDays >= 14
              ? `连续 ${Math.floor(ageDays)} 天未推进，建议断舍离或降级归档`
              : `已轻推 ${c.nudgeCountToday} 次仍未推进，避免持续制造焦虑`,
          reversibleAction: "移出当前聚焦队列并标记为 deferred",
        });
      }
    }

    // 3. Audit chronically noisy notification categories (not yet permanently locked at 0.95)
    const penalties = this.store.getAllCategoryPenalties();
    for (const [cat, info] of Object.entries(penalties)) {
      if (info.penalty >= 0.45 && info.penalty < 0.95 && info.dismissCount >= 3) {
        candidates.push({
          id: `sub_cat_${cat}`,
          kind: "noisy_category",
          targetId: cat,
          label: `高频静音类别：${cat}`,
          reason: `累计拒收 ${info.dismissCount} 次（penalty=${info.penalty}），建议锁定永久静音`,
          reversibleAction: "锁定 penalty=0.95 永久静音，跳过后续评估开销",
        });
      }
    }

    // 4. Audit degraded active procedural skills (V2.7: failureCount >= 2 && failureCount > successCount)
    const activeSkills = this.store.listCrystallizedSkills(100, false);
    for (const skill of activeSkills) {
      const successes = skill.successCount ?? 0;
      const failures = skill.failureCount ?? 0;
      if (failures >= 2 && failures > successes) {
        candidates.push({
          id: `sub_skill_${skill.id}`,
          kind: "degraded_skill",
          targetId: skill.id,
          label: `退化 Skill：[${skill.domain}] ${skill.title} (${skill.slug})`,
          reason: `复用驳回 ${failures} 次（仅成功 ${successes} 次），建议可逆软归档停止自动注入`,
          reversibleAction: "标记 archived=1 暂停自动匹配（保留磁盘 .md 随时可一键恢复）",
        });
      }
    }

    const fallback =
      candidates.length === 0
        ? `🧹 减法体检通过：当前记忆、待办与通知规则都很清爽（已保护 ${protectedBoundariesCount} 条红线边界）。`
        : [
            `🧹 Jarvis 减法瘦身提案（发现 ${candidates.length} 项可清理冗余 · 保护 ${protectedBoundariesCount} 条边界）`,
            ...candidates.slice(0, 6).map((c, i) => `${i + 1}. ${c.label} — ${c.reason}`),
          ].join("\n");

    const viewCard: JarvisViewCard = {
      id: `view_subtraction_${new Date(nowMs).toISOString().slice(0, 10)}`,
      title: `减法整理提案 (${candidates.length} 项)`,
      fallback,
      items: [
        {
          type: "stat_grid",
          key: "sub_stats",
          stats: [
            { label: "可清理冗余", value: String(candidates.length) },
            { label: "受保护红线", value: String(protectedBoundariesCount) },
          ],
        },
        ...candidates.slice(0, 5).map((c) => ({
          type: "row" as const,
          key: c.id,
          title: c.label,
          subtitle: c.reason,
        })),
      ],
    };

    return {
      timestamp: new Date(nowMs).toISOString(),
      totalBloatItems: candidates.length,
      protectedBoundariesCount,
      candidates,
      viewCard,
    };
  }

  /**
   * Applies approved subtraction proposals non-destructively (reversible archival only).
   */
  public applyProposal(
    candidateIds?: string[],
    nowMs = Date.now()
  ): {
    archivedFacts: number;
    deferredCommitments: number;
    confirmedMutedCategories: number;
    archivedSkills: number;
  } {
    const report = this.audit(nowMs);
    const idSet = candidateIds && candidateIds.length > 0 ? new Set(candidateIds) : null;
    const selected = idSet
      ? report.candidates.filter((c) => idSet.has(c.id) || idSet.has(c.targetId))
      : report.candidates;

    let archivedFacts = 0;
    let deferredCommitments = 0;
    let confirmedMutedCategories = 0;
    let archivedSkills = 0;

    for (const item of selected) {
      if (item.kind === "stale_fact") {
        if (this.memory.deleteFact(item.targetId)) {
          archivedFacts += 1;
        }
      } else if (item.kind === "zombie_commitment") {
        if (this.store.updateCommitmentStatus(item.targetId, "deferred")) {
          deferredCommitments += 1;
        }
      } else if (item.kind === "noisy_category") {
        if (this.store.lockCategoryPermanentMute(item.targetId as ProactiveCategory)) {
          confirmedMutedCategories += 1;
        }
      } else if (item.kind === "degraded_skill") {
        if (this.store.setSkillArchived(item.targetId, true)) {
          archivedSkills += 1;
        }
      }
    }

    return { archivedFacts, deferredCommitments, confirmedMutedCategories, archivedSkills };
  }
}

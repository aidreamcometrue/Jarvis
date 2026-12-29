import { existsSync } from "node:fs";
import type { JarvisStore } from "../storage/db.ts";
import type { LifeWorkDomain, SkillMatchResult } from "../types.ts";

const STOP_TOKENS = new Set([
  // Generic Chinese bigrams that appear across unrelated jobs
  "整理",
  "任务",
  "一下",
  "帮我",
  "准备",
  "进行",
  "处理",
  "完成",
  "执行",
  "相关",
  "工作",
  "生活",
  // Generic English words
  "the",
  "and",
  "for",
  "with",
  "task",
  "job",
  "skill",
  "help",
  "run",
  "make",
  "send",
  "check",
]);

/**
 * Extracts normalized bilingual tokens (ASCII words + CJK character bigrams)
 * without any external tokenizer dependencies.
 */
export function extractBilingualTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  const lower = text.toLowerCase();

  // 1. ASCII alphanumeric tokens (length >= 2)
  const asciiMatches = lower.match(/[a-z0-9]{2,}/g) ?? [];
  for (const w of asciiMatches) {
    if (!STOP_TOKENS.has(w)) {
      tokens.add(w);
    }
  }

  // 2. CJK contiguous runs -> sliding 2-char bigrams
  const cjkRuns = lower.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  for (const run of cjkRuns) {
    for (let i = 0; i < run.length - 1; i += 1) {
      const bg = run.slice(i, i + 2);
      if (!STOP_TOKENS.has(bg)) {
        tokens.add(bg);
      }
    }
  }

  return tokens;
}

/**
 * Procedural Skill Matcher (V0.9 · Verified Skill Retrieval & Reuse).
 *
 * Searches crystallized Markdown skills (`data/skills/*.md`) before launching a new
 * BackgroundJob so verified past workflows compound over time:
 *  - Strict Life×Work Privacy Firewall: never matches across `work` and `life` domains
 *  - Disk integrity check: skips any skill whose Markdown file was deleted on disk
 *  - Bilingual Dice/Overlap scoring with stop-token filtering to avoid false positives.
 */
export class SkillMatcher {
  private readonly store: JarvisStore;

  constructor(store: JarvisStore) {
    this.store = store;
  }

  public match(input: {
    query: string;
    domain: LifeWorkDomain;
    minScore?: number;
  }): SkillMatchResult | null {
    const threshold = input.minScore ?? 0.25;
    const queryTokens = extractBilingualTokens(input.query);
    if (queryTokens.size === 0) return null;

    const skills = this.store.listCrystallizedSkills(100, false);
    let best: SkillMatchResult | null = null;

    for (const skill of skills) {
      // Skip reversibly archived / muted skills
      if (skill.archived) continue;
      // Strict domain isolation (work skill never leaks into life job and vice versa)
      if (skill.domain !== input.domain) continue;
      // Never reuse broken or missing skill files on disk
      if (!existsSync(skill.markdownPath)) continue;

      // Tokenize semantic title only (exclude random hex suffix in generated slugs)
      const skillTokens = extractBilingualTokens(skill.title);
      if (skillTokens.size === 0) continue;

      const matched: string[] = [];
      for (const tok of queryTokens) {
        if (skillTokens.has(tok)) {
          matched.push(tok);
        }
      }
      if (matched.length === 0) continue;

      const dice = (2 * matched.length) / (queryTokens.size + skillTokens.size);
      const overlap = matched.length / Math.min(queryTokens.size, skillTokens.size);
      const lexicalScore = 0.6 * dice + 0.4 * overlap;

      // Reliability-weighted adjustment (V2.6): reward verified successes, demote rejected/failed skills
      const successes = skill.successCount ?? 0;
      const failures = skill.failureCount ?? 0;
      const reliabilityBonus = Math.min(0.12, successes * 0.04);
      const reliabilityPenalty = Math.min(0.45, failures * 0.18);
      const score = Number(
        Math.max(0, Math.min(1, lexicalScore + reliabilityBonus - reliabilityPenalty)).toFixed(4)
      );

      // Guard against single noisy overlap when both texts are long
      const minRequiredMatches = Math.min(queryTokens.size, skillTokens.size) >= 4 ? 2 : 1;
      if (matched.length < minRequiredMatches || score < threshold) {
        continue;
      }

      if (!best || score > best.score) {
        const qualityTag =
          successes > 0 || failures > 0 ? `, ok=${successes}/fail=${failures}` : "";
        best = {
          skill,
          score,
          matchedTokens: matched.slice(0, 8),
          reason: `命中同域(${skill.domain})已验收入库 Skill「${skill.title}」(${skill.slug}, score=${score}${qualityTag})`,
        };
      }
    }

    return best;
  }
}

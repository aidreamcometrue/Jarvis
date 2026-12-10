import type { JarvisStore } from "../storage/db.ts";
import type { JarvisViewCard, ProactiveCategory, ProactiveTraceRecord } from "../types.ts";

export interface DigestBucket {
  category: ProactiveCategory;
  count: number;
  items: Array<{
    traceId: string;
    title: string;
    body: string;
    expectedValue: number;
    heldDuringMode: string;
    reason: string;
    createdAt: string;
  }>;
}

export interface EveningDigest {
  date: string;
  deferredCount: number;
  suppressedNoiseCount: number;
  notifiedCount: number;
  buckets: DigestBucket[];
  viewCard: JarvisViewCard;
  markdown: string;
}

/**
 * Aggregates all daytime `defer_to_digest` events held back by AntiDisturbanceEngine
 * into a single calm, deduplicated Evening Digest card, while keeping `suppress_silent`
 * pure noise out of sight (reporting only a single aggregate counter).
 */
export function buildEveningDigest(
  store: JarvisStore,
  dateStr = new Date().toISOString().slice(0, 10)
): EveningDigest {
  const traces = store.getTracesByDate(dateStr);
  const deferredRaw = traces.filter((t) => t.decision === "defer_to_digest");
  const suppressedNoiseCount = traces.filter((t) => t.decision === "suppress_silent").length;
  const notifiedCount = traces.filter((t) => t.decision === "notify").length;

  // Deduplicate by normalized title + category, keeping highest expectedValue entry
  const dedupMap = new Map<string, ProactiveTraceRecord>();
  for (const tr of deferredRaw) {
    const key = `${tr.category}::${tr.title.trim().toLowerCase()}`;
    const prev = dedupMap.get(key);
    if (!prev || tr.score.expectedValue > prev.score.expectedValue) {
      dedupMap.set(key, tr);
    }
  }

  const deduped = [...dedupMap.values()].sort(
    (a, b) => b.score.expectedValue - a.score.expectedValue
  );

  const byCategory = new Map<ProactiveCategory, DigestBucket>();
  for (const tr of deduped) {
    let bucket = byCategory.get(tr.category);
    if (!bucket) {
      bucket = { category: tr.category, count: 0, items: [] };
      byCategory.set(tr.category, bucket);
    }
    bucket.count += 1;
    bucket.items.push({
      traceId: tr.id,
      title: tr.title,
      body: tr.body,
      expectedValue: tr.score.expectedValue,
      heldDuringMode: tr.contextSnapshot.mode,
      reason: tr.reason,
      createdAt: tr.createdAt,
    });
  }

  const buckets = [...byCategory.values()].sort((a, b) => b.count - a.count);

  const summaryLines =
    deduped.length === 0
      ? ["今日暂无白天延后的待看事项，已为你静默过滤 " + suppressedNoiseCount + " 条低信噪比噪音。"]
      : deduped.slice(0, 6).map(
          (tr, idx) =>
            `${idx + 1}. [${tr.category}] ${tr.title}（当时处于 ${tr.contextSnapshot.mode}，EV=${tr.score.expectedValue}）`
        );

  const fallback = [
    `🌆 Jarvis 晚间简报 (${dateStr})`,
    `白天放行 ${notifiedCount} 次 · 延后汇总 ${deduped.length} 条 · 静默拦噪 ${suppressedNoiseCount} 条`,
    "",
    ...summaryLines,
  ].join("\n");

  const viewCard: JarvisViewCard = {
    id: `view_digest_${dateStr}`,
    title: `晚间简报 (${dateStr})`,
    fallback,
    items: [
      {
        type: "stat_grid",
        key: "digest_stats",
        stats: [
          { label: "待看汇总", value: String(deduped.length) },
          { label: "静默拦噪", value: String(suppressedNoiseCount) },
          { label: "白天放行", value: String(notifiedCount) },
        ],
      },
      ...deduped.slice(0, 5).map((tr) => ({
        type: "row" as const,
        key: `dig_${tr.id}`,
        title: `[${tr.category}] ${tr.title}`,
        subtitle: `因 ${tr.contextSnapshot.mode} 暂存 · EV=${tr.score.expectedValue}`,
      })),
    ],
  };

  const markdown = [
    `# Jarvis Evening Digest · ${dateStr}`,
    "",
    `- 白天轻触达放行：**${notifiedCount}** 次`,
    `- 白天克制延后待看：**${deduped.length}** 条（去重后）`,
    `- 纯噪音静默拦截：**${suppressedNoiseCount}** 条`,
    "",
    "## 值得晚间顺手处理的汇总",
    ...summaryLines.map((l) => (l.startsWith("今日暂无") ? `- ${l}` : l)),
    "",
  ].join("\n");

  return {
    date: dateStr,
    deferredCount: deduped.length,
    suppressedNoiseCount,
    notifiedCount,
    buckets,
    viewCard,
    markdown,
  };
}

import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import type { JarvisConfig } from "../config.ts";
import type { JarvisOrchestrator } from "../core/orchestrator.ts";
import { buildEveningDigest } from "../proactive/digest.ts";
import type { JarvisStore } from "../storage/db.ts";
import { writePortableBackupSnapshot } from "../storage/exporter.ts";
import type {
  DeviceActivityMode,
  ProactiveTraceRecord,
  QuietSchedulerRun,
  QuietSchedulerTickResult,
} from "../types.ts";

const BUSY_DEFER_MODES: ReadonlySet<DeviceActivityMode> = new Set([
  "sleeping",
  "driving",
  "dating",
  "workout",
  "meeting",
]);

function formatLocalDate(d: Date): string {
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * In-Process Quiet Evening Scheduler (V1.1 · Silence-First Autonomous Consolidation).
 *
 * Design invariants:
 *  1. Strictly respects the configured evening window (`[eveningDigestHour:Min, quietStartHour)`).
 *  2. Never interrupts during busy/in-presence modes (`workout`, `dating`, `driving`, `sleeping`,
 *     `meeting`, or `inCalendarEvent`) — defers without consuming today's idempotency lock.
 *  3. Same-day idempotency persisted in SQLite (`scheduler_runs`) so restarts never double-run.
 *  4. Zero-Noise Silence Rule: if there are 0 deferred daytime items and 0 subtraction bloat items,
 *     consolidates the Persona Diary quietly on disk and emits ZERO notifications (`shouldNotifyUser: false`).
 *  5. Any candidate evening nudge MUST still pass through `AntiDisturbanceEngine` (never bypasses the gate).
 */
export class QuietEveningScheduler {
  private readonly config: JarvisConfig;
  private readonly store: JarvisStore;
  private readonly orchestrator: JarvisOrchestrator;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly onNotifyCandidate?: (trace: ProactiveTraceRecord) => Promise<void>;

  constructor(
    config: JarvisConfig,
    store: JarvisStore,
    orchestrator: JarvisOrchestrator,
    onNotifyCandidate?: (trace: ProactiveTraceRecord) => Promise<void>
  ) {
    this.config = config;
    this.store = store;
    this.orchestrator = orchestrator;
    this.onNotifyCandidate = onNotifyCandidate;
  }

  public start(intervalMs = 60_000): void {
    if (!this.config.schedulerEnabled || this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, intervalMs);
    // Never keep short-lived test/CLI processes alive
    this.timer.unref();
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public getStatus(): {
    enabled: boolean;
    running: boolean;
    window: string;
    recentRuns: QuietSchedulerRun[];
  } {
    const hh = String(this.config.eveningDigestHour).padStart(2, "0");
    const mm = String(this.config.eveningDigestMinute).padStart(2, "0");
    const qh = String(this.config.quietStartHour).padStart(2, "0");
    return {
      enabled: this.config.schedulerEnabled,
      running: this.timer !== null,
      window: `${hh}:${mm} - ${qh}:00`,
      recentRuns: this.store.listSchedulerRuns(7),
    };
  }

  public async tick(
    now = new Date(),
    options?: { force?: boolean; dateOverride?: string }
  ): Promise<QuietSchedulerTickResult> {
    const dateStr = options?.dateOverride ?? formatLocalDate(now);
    const runKey = `evening_consolidation:${dateStr}`;
    const existing = this.store.getSchedulerRun(runKey);
    if (existing && !options?.force) {
      return {
        runKey,
        date: dateStr,
        outcome: "already_ran_today",
        shouldNotifyUser: false,
        deferredCount: 0,
        bloatCount: 0,
        diaryWritten: false,
        proactiveTrace: null,
        summary: `今日晚间静默整合已执行过（${existing.status}），跳过重复运行。`,
      };
    }

    const hour = now.getHours();
    const minute = now.getMinutes();
    const afterStart =
      hour > this.config.eveningDigestHour ||
      (hour === this.config.eveningDigestHour && minute >= this.config.eveningDigestMinute);
    const beforeQuiet = hour < this.config.quietStartHour;

    if (!options?.force && (!afterStart || !beforeQuiet)) {
      return {
        runKey,
        date: dateStr,
        outcome: "outside_window",
        shouldNotifyUser: false,
        deferredCount: 0,
        bloatCount: 0,
        diaryWritten: false,
        proactiveTrace: null,
        summary: `当前时段(${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")})不在晚间整合窗内，保持静默。`,
      };
    }

    const ctx = this.store.getDeviceContext();
    if (!options?.force && (BUSY_DEFER_MODES.has(ctx.mode) || ctx.inCalendarEvent)) {
      return {
        runKey,
        date: dateStr,
        outcome: "deferred_busy",
        shouldNotifyUser: false,
        deferredCount: 0,
        bloatCount: 0,
        diaryWritten: false,
        proactiveTrace: null,
        summary: `当前处于保护场景(${ctx.mode}${ctx.inCalendarEvent ? "+会议" : ""})，暂缓晚间整合直到空闲。`,
      };
    }

    // Consolidate daytime held-back digest, Persona Diary, Subtraction hygiene, and stale-backup refresh
    const digest = buildEveningDigest(this.store, dateStr);
    this.orchestrator.getMemoryEngine().writeDailyDiary(dateStr);
    const sub = this.orchestrator.getSubtractionCurator().audit(now.getTime());
    const backupCheck = this.ensureFreshPortableBackup(now.getTime());

    // Zero-Noise Silence Rule: nothing worth surfacing -> consolidate quietly, zero pings
    if (digest.deferredCount === 0 && sub.totalBloatItems === 0) {
      const summary = `静默完成 ${dateStr} 日记归档${backupCheck.backupRefreshed ? "与自动 SHA-256 备份保鲜" : ""}：今日无延后待看项且无冗余积压，保持彻底安静。`;
      this.store.saveSchedulerRun({
        runKey,
        status: "consolidated_silent",
        summary,
        createdAt: now.toISOString(),
      });
      return {
        runKey,
        date: dateStr,
        outcome: "consolidated_silent",
        shouldNotifyUser: false,
        deferredCount: 0,
        bloatCount: 0,
        diaryWritten: true,
        backupRefreshed: backupCheck.backupRefreshed,
        backupPath: backupCheck.backupPath,
        proactiveTrace: null,
        summary,
      };
    }

    // Surface at most ONE gentle evening summary candidate — still gated by AntiDisturbanceEngine
    const trace = this.orchestrator.evaluateProactiveEvent(
      {
        id: `quiet_sched_${dateStr}`,
        category: "news_digest",
        title: `晚间汇总：${digest.deferredCount} 条白天延后待看${sub.totalBloatItems > 0 ? ` · ${sub.totalBloatItems} 项减法提案` : ""}`,
        body: digest.viewCard.fallback,
        urgency: 0.55,
        estimatedValue: digest.deferredCount > 0 ? 0.82 : 0.62,
        confidence: 0.9,
        requiresActionNow: false,
      },
      { localHour: hour }
    );

    const shouldNotifyUser = trace.decision === "notify";
    if (shouldNotifyUser && this.onNotifyCandidate) {
      await this.onNotifyCandidate(trace);
    }

    const summary = shouldNotifyUser
      ? `已完成 ${dateStr} 晚间整合并通过防打扰门控轻触达（延后 ${digest.deferredCount} 条 / 减法 ${sub.totalBloatItems} 项${backupCheck.backupRefreshed ? " / 自动刷新备份" : ""}）。`
      : `已完成 ${dateStr} 晚间整合与日记落盘（防打扰门控判 ${trace.decision}，未主动打扰，手机端随时可查${backupCheck.backupRefreshed ? "，已静默刷新备份" : ""}）。`;

    this.store.saveSchedulerRun({
      runKey,
      status: "consolidated_digest_ready",
      summary,
      createdAt: now.toISOString(),
    });

    return {
      runKey,
      date: dateStr,
      outcome: "consolidated_digest_ready",
      shouldNotifyUser,
      deferredCount: digest.deferredCount,
      bloatCount: sub.totalBloatItems,
      diaryWritten: true,
      backupRefreshed: backupCheck.backupRefreshed,
      backupPath: backupCheck.backupPath,
      proactiveTrace: trace,
      summary,
    };
  }

  /**
   * Silently refreshes the secret-free SHA-256 backup if missing or >= 6 days old
   * (1-day proactive buffer ahead of the 7-day SecurityPosture freshness guard).
   */
  private ensureFreshPortableBackup(
    nowMs: number,
    maxAgeDays = 6
  ): { backupRefreshed: boolean; backupPath: string | null } {
    const backupDir = path.join(this.store.dataDir, "backups");
    let newestMtime = -1;
    let newestPath: string | null = null;
    if (existsSync(backupDir)) {
      const files = readdirSync(backupDir).filter(
        (f) => f.startsWith("jarvis-backup-") && f.endsWith(".json")
      );
      for (const fn of files) {
        const full = path.join(backupDir, fn);
        const st = statSync(full);
        if (st.mtimeMs > newestMtime) {
          newestMtime = st.mtimeMs;
          newestPath = full;
        }
      }
    }
    const ageDays = newestMtime > 0 ? Math.max(0, (nowMs - newestMtime) / (1000 * 3600 * 24)) : Infinity;
    if (ageDays < maxAgeDays) {
      return { backupRefreshed: false, backupPath: newestPath };
    }
    const { filePath } = writePortableBackupSnapshot(this.config, this.store, "personal_private");
    return { backupRefreshed: true, backupPath: filePath };
  }
}

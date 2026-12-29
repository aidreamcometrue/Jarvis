import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  ApprovalItem,
  ApprovalRule,
  BackgroundJob,
  ChatMessage,
  CommitmentItem,
  CommitmentStatus,
  CrystallizedSkill,
  DailyTelemetry,
  DeviceContextSnapshot,
  DiaryEntry,
  FeedbackSignal,
  FinOpsUsageRecord,
  HerderSession,
  HerderTrustMode,
  MemoryFact,
  PendingAsk,
  ProactiveCategory,
  ProactiveTraceRecord,
  QuietSchedulerRun,
  WatchConcern,
} from "../types.ts";

export class JarvisStore {
  private readonly db: DatabaseSync;
  public readonly dataDir: string;

  constructor(dataDir: string, dbFileName = "jarvis.db") {
    this.dataDir = dataDir;
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(path.join(dataDir, "memory", "diary"), { recursive: true });
    mkdirSync(path.join(dataDir, "jobs"), { recursive: true });
    mkdirSync(path.join(dataDir, "skills"), { recursive: true });
    mkdirSync(path.join(dataDir, "reports"), { recursive: true });
    mkdirSync(path.join(dataDir, "backups"), { recursive: true });
    const dbPath = dbFileName === ":memory:" ? ":memory:" : path.join(dataDir, dbFileName);
    this.db = new DatabaseSync(dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        worker_route TEXT,
        trace_id TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS user_facts (
        id TEXT PRIMARY KEY,
        fact_key TEXT NOT NULL,
        fact_value TEXT NOT NULL,
        category TEXT NOT NULL,
        base_weight REAL NOT NULL,
        half_life_days REAL NOT NULL,
        valid_from TEXT NOT NULL,
        valid_until TEXT,
        source TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_user_facts_key_valid
        ON user_facts (fact_key, valid_until);

      CREATE TABLE IF NOT EXISTS diary_entries (
        date TEXT PRIMARY KEY,
        mood_tone TEXT NOT NULL,
        summary TEXT NOT NULL,
        helped_with_json TEXT NOT NULL,
        held_back_count INTEGER NOT NULL,
        held_back_json TEXT NOT NULL,
        feedback_lessons_json TEXT NOT NULL,
        tomorrow_adjustment TEXT NOT NULL,
        markdown TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS proactive_traces (
        id TEXT PRIMARY KEY,
        candidate_id TEXT NOT NULL,
        category TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        decision TEXT NOT NULL,
        reason TEXT NOT NULL,
        score_json TEXT NOT NULL,
        context_json TEXT NOT NULL,
        feedback TEXT,
        latency_ms REAL NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS category_penalties (
        category TEXT PRIMARY KEY,
        penalty REAL NOT NULL,
        dismiss_count INTEGER NOT NULL DEFAULT 0,
        accept_count INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS device_context (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        context_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      -- NanoClaw-inspired unidirectional event mailbox for external triggers (iOS Shortcuts / Webhooks)
      CREATE TABLE IF NOT EXISTS inbound_mailbox (
        id TEXT PRIMARY KEY,
        channel TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL
      );

      -- Dual-domain commitments ledger (work vs life strictly domain-tagged)
      CREATE TABLE IF NOT EXISTS commitments (
        id TEXT PRIMARY KEY,
        domain TEXT NOT NULL,
        title TEXT NOT NULL,
        done_when TEXT NOT NULL,
        priority TEXT NOT NULL,
        status TEXT NOT NULL,
        due_date TEXT,
        next_micro_step TEXT NOT NULL,
        nudge_count_today INTEGER NOT NULL DEFAULT 0,
        last_nudged_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      -- Daily life × work telemetry (sleep, workout, presence vs work hours & meetings)
      CREATE TABLE IF NOT EXISTS daily_telemetry (
        date TEXT PRIMARY KEY,
        sleep_hours REAL,
        workout_done INTEGER NOT NULL DEFAULT 0,
        presence_minutes INTEGER NOT NULL DEFAULT 0,
        energy_score INTEGER,
        work_hours REAL NOT NULL DEFAULT 0,
        meeting_count INTEGER NOT NULL DEFAULT 0,
        deep_work_minutes INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      -- Non-blocking mobile confirmation cards (Persona wait:false ask_user pattern)
      CREATE TABLE IF NOT EXISTS pending_asks (
        id TEXT PRIMARY KEY,
        question TEXT NOT NULL,
        context_summary TEXT NOT NULL,
        options_json TEXT NOT NULL,
        status TEXT NOT NULL,
        selected_option_id TEXT,
        answer_note TEXT,
        wait_mode TEXT NOT NULL,
        created_at TEXT NOT NULL,
        resolved_at TEXT
      );

      -- Evidence-gated watch concerns (Persona kind="concern" + push="asked" quiet watcher pattern)
      CREATE TABLE IF NOT EXISTS watch_concerns (
        id TEXT PRIMARY KEY,
        domain TEXT NOT NULL,
        title TEXT NOT NULL,
        watch_target TEXT NOT NULL,
        push_policy TEXT NOT NULL,
        status TEXT NOT NULL,
        evidence_report TEXT,
        created_at TEXT NOT NULL,
        closed_at TEXT
      );

      -- FinOps token & cost accounting ledger (V0.6)
      CREATE TABLE IF NOT EXISTS finops_ledger (
        id TEXT PRIMARY KEY,
        tier TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        worker_route TEXT NOT NULL,
        input_tokens_est INTEGER NOT NULL,
        output_tokens_est INTEGER NOT NULL,
        estimated_usd REAL NOT NULL,
        downgraded_from TEXT,
        circuit_broken INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      -- Super Agent async background jobs with checkpointing & Actor-Verifier (V0.7)
      CREATE TABLE IF NOT EXISTS background_jobs (
        id TEXT PRIMARY KEY,
        domain TEXT NOT NULL,
        title TEXT NOT NULL,
        goal TEXT NOT NULL,
        done_when TEXT NOT NULL,
        status TEXT NOT NULL,
        current_step_index INTEGER NOT NULL,
        steps_json TEXT NOT NULL,
        pending_ask_id TEXT,
        matched_skill_id TEXT,
        matched_skill_slug TEXT,
        verification_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      -- Hermes-inspired crystallized procedural skills from verified trajectories (V0.8 + V2.6 quality)
      CREATE TABLE IF NOT EXISTS crystallized_skills (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        domain TEXT NOT NULL,
        source_job_id TEXT NOT NULL,
        steps_json TEXT NOT NULL,
        reuse_count INTEGER NOT NULL DEFAULT 0,
        success_count INTEGER NOT NULL DEFAULT 0,
        failure_count INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0,
        markdown_path TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      -- Idempotent Quiet Evening Scheduler run ledger (V1.1)
      CREATE TABLE IF NOT EXISTS scheduler_runs (
        run_key TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        summary TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      -- V2.0 Herder trust-ladder mode, multi-agent sessions, approval rules & decision memory
      CREATE TABLE IF NOT EXISTS herder_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS herder_sessions (
        id TEXT PRIMARY KEY,
        agent_kind TEXT NOT NULL,
        title TEXT NOT NULL,
        goal TEXT NOT NULL,
        workspace TEXT NOT NULL,
        domain TEXT NOT NULL,
        status TEXT NOT NULL,
        summary TEXT NOT NULL,
        steered_count INTEGER NOT NULL DEFAULT 0,
        steer_log_json TEXT NOT NULL,
        pending_approval_id TEXT,
        matched_skill_id TEXT,
        matched_skill_slug TEXT,
        artifact_path TEXT,
        verified INTEGER NOT NULL DEFAULT 0,
        sources_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS approval_rules (
        id TEXT PRIMARY KEY,
        agent_kind TEXT NOT NULL,
        tool TEXT NOT NULL,
        command_head TEXT NOT NULL,
        project TEXT NOT NULL,
        action TEXT NOT NULL,
        created_from_item_id TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        revoked_at TEXT
      );

      CREATE TABLE IF NOT EXISTS approval_items (
        id TEXT PRIMARY KEY,
        session_id TEXT,
        agent_kind TEXT NOT NULL,
        project TEXT NOT NULL,
        tool TEXT NOT NULL,
        command_head TEXT NOT NULL,
        redacted_command TEXT NOT NULL,
        risk TEXT NOT NULL,
        guard_hit INTEGER NOT NULL DEFAULT 0,
        trust_mode_at_eval TEXT NOT NULL,
        suggested_action TEXT NOT NULL,
        suggested_source TEXT NOT NULL,
        suggested_confidence REAL NOT NULL,
        suggested_reason TEXT NOT NULL,
        matched_rule_id TEXT,
        precedent_ids_json TEXT NOT NULL,
        final_action TEXT,
        final_source TEXT,
        status TEXT NOT NULL,
        marked_wrong INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        resolved_at TEXT
      );
    `);

    // Backwards-compatible SQLite migration for existing databases upgraded from V0.7/V0.8
    const jobCols = (
      this.db.prepare(`PRAGMA table_info(background_jobs)`).all() as Array<Record<string, unknown>>
    ).map((c) => String(c.name));
    if (!jobCols.includes("matched_skill_id")) {
      this.db.exec(`ALTER TABLE background_jobs ADD COLUMN matched_skill_id TEXT`);
    }
    if (!jobCols.includes("matched_skill_slug")) {
      this.db.exec(`ALTER TABLE background_jobs ADD COLUMN matched_skill_slug TEXT`);
    }

    // Backwards-compatible migration for existing V2.0-V2.4 herder_sessions tables
    const herdCols = (
      this.db.prepare(`PRAGMA table_info(herder_sessions)`).all() as Array<Record<string, unknown>>
    ).map((c) => String(c.name));
    if (!herdCols.includes("matched_skill_id")) {
      this.db.exec(`ALTER TABLE herder_sessions ADD COLUMN matched_skill_id TEXT`);
    }
    if (!herdCols.includes("matched_skill_slug")) {
      this.db.exec(`ALTER TABLE herder_sessions ADD COLUMN matched_skill_slug TEXT`);
    }

    // Backwards-compatible migration for existing V0.8-V2.5 crystallized_skills tables
    const skillCols = (
      this.db.prepare(`PRAGMA table_info(crystallized_skills)`).all() as Array<
        Record<string, unknown>
      >
    ).map((c) => String(c.name));
    if (!skillCols.includes("success_count")) {
      this.db.exec(
        `ALTER TABLE crystallized_skills ADD COLUMN success_count INTEGER NOT NULL DEFAULT 0`
      );
    }
    if (!skillCols.includes("failure_count")) {
      this.db.exec(
        `ALTER TABLE crystallized_skills ADD COLUMN failure_count INTEGER NOT NULL DEFAULT 0`
      );
    }
    if (!skillCols.includes("archived")) {
      this.db.exec(
        `ALTER TABLE crystallized_skills ADD COLUMN archived INTEGER NOT NULL DEFAULT 0`
      );
    }
  }

  public close(): void {
    this.db.close();
  }

  public addMessage(msg: ChatMessage): void {
    const stmt = this.db.prepare(`
      INSERT INTO messages (id, role, content, worker_route, trace_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      msg.id,
      msg.role,
      msg.content,
      msg.workerRoute ?? null,
      msg.traceId ?? null,
      msg.createdAt
    );
  }

  public getRecentMessages(limit = 30): ChatMessage[] {
    const rows = this.db
      .prepare(
        `SELECT id, role, content, worker_route, trace_id, created_at
         FROM messages ORDER BY created_at DESC LIMIT ?`
      )
      .all(limit) as Array<Record<string, unknown>>;

    return rows.reverse().map((r) => ({
      id: String(r.id),
      role: r.role as ChatMessage["role"],
      content: String(r.content),
      workerRoute: r.worker_route ? String(r.worker_route) : undefined,
      traceId: r.trace_id ? String(r.trace_id) : undefined,
      createdAt: String(r.created_at),
    }));
  }

  public getMessagesByDate(datePrefix: string): ChatMessage[] {
    const rows = this.db
      .prepare(
        `SELECT id, role, content, worker_route, trace_id, created_at
         FROM messages WHERE created_at LIKE ? ORDER BY created_at ASC`
      )
      .all(`${datePrefix}%`) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: String(r.id),
      role: r.role as ChatMessage["role"],
      content: String(r.content),
      workerRoute: r.worker_route ? String(r.worker_route) : undefined,
      traceId: r.trace_id ? String(r.trace_id) : undefined,
      createdAt: String(r.created_at),
    }));
  }

  /**
   * Bi-temporal non-destructive fact update (Zep/Graphiti pattern):
   * invalidates the previous active version of the same fact_key with valid_until = now,
   * preserving full historical audit trail instead of silently overwriting.
   */
  public upsertFact(fact: MemoryFact): void {
    const now = fact.validFrom;
    this.db
      .prepare(
        `UPDATE user_facts SET valid_until = ?
         WHERE fact_key = ? AND valid_until IS NULL`
      )
      .run(now, fact.factKey);

    this.db
      .prepare(
        `INSERT INTO user_facts
         (id, fact_key, fact_value, category, base_weight, half_life_days, valid_from, valid_until, source)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        fact.id,
        fact.factKey,
        fact.factValue,
        fact.category,
        fact.baseWeight,
        fact.halfLifeDays,
        fact.validFrom,
        fact.validUntil,
        fact.source
      );
  }

  public invalidateFact(factId: string, nowIso = new Date().toISOString()): boolean {
    const res = this.db
      .prepare(`UPDATE user_facts SET valid_until = ? WHERE id = ? AND valid_until IS NULL`)
      .run(nowIso, factId);
    return Number(res.changes) > 0;
  }

  public getActiveFacts(): MemoryFact[] {
    const rows = this.db
      .prepare(
        `SELECT id, fact_key, fact_value, category, base_weight, half_life_days, valid_from, valid_until, source
         FROM user_facts WHERE valid_until IS NULL ORDER BY valid_from DESC`
      )
      .all() as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: String(r.id),
      factKey: String(r.fact_key),
      factValue: String(r.fact_value),
      category: r.category as MemoryFact["category"],
      baseWeight: Number(r.base_weight),
      halfLifeDays: Number(r.half_life_days),
      validFrom: String(r.valid_from),
      validUntil: r.valid_until ? String(r.valid_until) : null,
      source: String(r.source),
    }));
  }

  public getAllFactHistory(factKey: string): MemoryFact[] {
    const rows = this.db
      .prepare(
        `SELECT id, fact_key, fact_value, category, base_weight, half_life_days, valid_from, valid_until, source
         FROM user_facts WHERE fact_key = ? ORDER BY valid_from DESC`
      )
      .all(factKey) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: String(r.id),
      factKey: String(r.fact_key),
      factValue: String(r.fact_value),
      category: r.category as MemoryFact["category"],
      baseWeight: Number(r.base_weight),
      halfLifeDays: Number(r.half_life_days),
      validFrom: String(r.valid_from),
      validUntil: r.valid_until ? String(r.valid_until) : null,
      source: String(r.source),
    }));
  }

  public saveDiary(entry: DiaryEntry): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO diary_entries
         (date, mood_tone, summary, helped_with_json, held_back_count, held_back_json,
          feedback_lessons_json, tomorrow_adjustment, markdown, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        entry.date,
        entry.moodTone,
        entry.summary,
        JSON.stringify(entry.helpedWith),
        entry.heldBackCount,
        JSON.stringify(entry.heldBackHighlights),
        JSON.stringify(entry.feedbackLessons),
        entry.tomorrowAdjustment,
        entry.markdown,
        entry.createdAt
      );
  }

  public listDiaries(limit = 14): DiaryEntry[] {
    const rows = this.db
      .prepare(`SELECT * FROM diary_entries ORDER BY date DESC LIMIT ?`)
      .all(limit) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      date: String(r.date),
      moodTone: String(r.mood_tone),
      summary: String(r.summary),
      helpedWith: JSON.parse(String(r.helped_with_json)),
      heldBackCount: Number(r.held_back_count),
      heldBackHighlights: JSON.parse(String(r.held_back_json)),
      feedbackLessons: JSON.parse(String(r.feedback_lessons_json)),
      tomorrowAdjustment: String(r.tomorrow_adjustment),
      markdown: String(r.markdown),
      createdAt: String(r.created_at),
    }));
  }

  public addProactiveTrace(trace: ProactiveTraceRecord): void {
    this.db
      .prepare(
        `INSERT INTO proactive_traces
         (id, candidate_id, category, title, body, decision, reason, score_json, context_json, feedback, latency_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        trace.id,
        trace.candidateId,
        trace.category,
        trace.title,
        trace.body,
        trace.decision,
        trace.reason,
        JSON.stringify(trace.score),
        JSON.stringify(trace.contextSnapshot),
        trace.feedback ?? null,
        trace.latencyMs,
        trace.createdAt
      );
  }

  public listProactiveTraces(limit = 30): ProactiveTraceRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM proactive_traces ORDER BY created_at DESC LIMIT ?`)
      .all(limit) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: String(r.id),
      candidateId: String(r.candidate_id),
      category: r.category as ProactiveCategory,
      title: String(r.title),
      body: String(r.body),
      decision: r.decision as ProactiveTraceRecord["decision"],
      reason: String(r.reason),
      score: JSON.parse(String(r.score_json)),
      contextSnapshot: JSON.parse(String(r.context_json)),
      feedback: r.feedback ? (r.feedback as FeedbackSignal) : undefined,
      latencyMs: Number(r.latency_ms),
      createdAt: String(r.created_at),
    }));
  }

  public queryProactiveTraces(filter: {
    decision?: ProactiveTraceRecord["decision"];
    category?: ProactiveCategory;
    limit?: number;
  }): ProactiveTraceRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.decision) {
      clauses.push("decision = ?");
      params.push(filter.decision);
    }
    if (filter.category) {
      clauses.push("category = ?");
      params.push(filter.category);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(200, filter.limit ?? 50));
    params.push(limit);

    const rows = this.db
      .prepare(`SELECT * FROM proactive_traces ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: String(r.id),
      candidateId: String(r.candidate_id),
      category: r.category as ProactiveCategory,
      title: String(r.title),
      body: String(r.body),
      decision: r.decision as ProactiveTraceRecord["decision"],
      reason: String(r.reason),
      score: JSON.parse(String(r.score_json)),
      contextSnapshot: JSON.parse(String(r.context_json)),
      feedback: r.feedback ? (r.feedback as FeedbackSignal) : undefined,
      latencyMs: Number(r.latency_ms),
      createdAt: String(r.created_at),
    }));
  }

  public getTracesByDate(datePrefix: string): ProactiveTraceRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM proactive_traces WHERE created_at LIKE ? ORDER BY created_at ASC`)
      .all(`${datePrefix}%`) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: String(r.id),
      candidateId: String(r.candidate_id),
      category: r.category as ProactiveCategory,
      title: String(r.title),
      body: String(r.body),
      decision: r.decision as ProactiveTraceRecord["decision"],
      reason: String(r.reason),
      score: JSON.parse(String(r.score_json)),
      contextSnapshot: JSON.parse(String(r.context_json)),
      feedback: r.feedback ? (r.feedback as FeedbackSignal) : undefined,
      latencyMs: Number(r.latency_ms),
      createdAt: String(r.created_at),
    }));
  }

  public countNotificationsToday(datePrefix: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM proactive_traces
         WHERE decision = 'notify' AND created_at LIKE ?`
      )
      .get(`${datePrefix}%`) as Record<string, unknown>;
    return Number(row?.cnt ?? 0);
  }

  public countRecentDismissals(sinceIso: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM proactive_traces
         WHERE feedback IN ('dismissed', 'muted_category') AND created_at >= ?`
      )
      .get(sinceIso) as Record<string, unknown>;
    return Number(row?.cnt ?? 0);
  }

  public recordFeedback(traceId: string, signal: FeedbackSignal): ProactiveTraceRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM proactive_traces WHERE id = ?`)
      .get(traceId) as Record<string, unknown> | undefined;
    if (!row) return null;

    this.db
      .prepare(`UPDATE proactive_traces SET feedback = ? WHERE id = ?`)
      .run(signal, traceId);

    const category = String(row.category) as ProactiveCategory;
    const current = this.getCategoryPenalty(category);
    let nextPenalty = current.penalty;
    let dismissCount = current.dismissCount;
    let acceptCount = current.acceptCount;

    if (signal === "accepted") {
      acceptCount += 1;
      nextPenalty = Math.max(0, Number((nextPenalty - 0.08).toFixed(3)));
    } else if (signal === "dismissed") {
      dismissCount += 1;
      nextPenalty = Math.min(0.85, Number((nextPenalty + 0.16).toFixed(3)));
    } else if (signal === "muted_category") {
      dismissCount += 2;
      nextPenalty = Math.min(0.95, Number((nextPenalty + 0.45).toFixed(3)));
    } else if (signal === "snoozed") {
      nextPenalty = Math.min(0.85, Number((nextPenalty + 0.05).toFixed(3)));
    }

    this.db
      .prepare(
        `INSERT OR REPLACE INTO category_penalties
         (category, penalty, dismiss_count, accept_count, updated_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(category, nextPenalty, dismissCount, acceptCount, new Date().toISOString());

    return this.listProactiveTraces(50).find((t) => t.id === traceId) ?? null;
  }

  public getCategoryPenalty(category: ProactiveCategory): {
    penalty: number;
    dismissCount: number;
    acceptCount: number;
  } {
    const row = this.db
      .prepare(`SELECT penalty, dismiss_count, accept_count FROM category_penalties WHERE category = ?`)
      .get(category) as Record<string, unknown> | undefined;

    if (!row) {
      return { penalty: 0, dismissCount: 0, acceptCount: 0 };
    }
    return {
      penalty: Number(row.penalty),
      dismissCount: Number(row.dismiss_count),
      acceptCount: Number(row.accept_count),
    };
  }

  public getAllCategoryPenalties(): Record<string, { penalty: number; dismissCount: number; acceptCount: number }> {
    const rows = this.db.prepare(`SELECT * FROM category_penalties`).all() as Array<Record<string, unknown>>;
    const out: Record<string, { penalty: number; dismissCount: number; acceptCount: number }> = {};
    for (const r of rows) {
      out[String(r.category)] = {
        penalty: Number(r.penalty),
        dismissCount: Number(r.dismiss_count),
        acceptCount: Number(r.accept_count),
      };
    }
    return out;
  }

  public lockCategoryPermanentMute(category: ProactiveCategory): boolean {
    const cur = this.getCategoryPenalty(category);
    if (cur.penalty >= 0.95) return false;
    this.db
      .prepare(
        `INSERT OR REPLACE INTO category_penalties
         (category, penalty, dismiss_count, accept_count, updated_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(category, 0.95, Math.max(cur.dismissCount, 3), cur.acceptCount, new Date().toISOString());
    return true;
  }

  public setDeviceContext(ctx: DeviceContextSnapshot): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO device_context (id, context_json, updated_at)
         VALUES (1, ?, ?)`
      )
      .run(JSON.stringify(ctx), ctx.updatedAt);
  }

  public getDeviceContext(): DeviceContextSnapshot {
    const row = this.db
      .prepare(`SELECT context_json FROM device_context WHERE id = 1`)
      .get() as Record<string, unknown> | undefined;

    const now = new Date();
    const todayPrefix = now.toISOString().slice(0, 10);
    const since24h = new Date(now.getTime() - 24 * 3600 * 1000).toISOString();

    if (!row) {
      return {
        mode: "idle",
        localHour: now.getHours(),
        batteryLevel: 0.85,
        isFocusModeOn: false,
        inCalendarEvent: false,
        lastUserReplyMinutesAgo: 30,
        notificationsSentToday: this.countNotificationsToday(todayPrefix),
        recentDismissals24h: this.countRecentDismissals(since24h),
        source: "pwa",
        updatedAt: now.toISOString(),
      };
    }

    const parsed = JSON.parse(String(row.context_json)) as DeviceContextSnapshot;
    return {
      ...parsed,
      notificationsSentToday: this.countNotificationsToday(todayPrefix),
      recentDismissals24h: this.countRecentDismissals(since24h),
    };
  }

  public enqueueMailbox(id: string, channel: string, payload: unknown): void {
    this.db
      .prepare(
        `INSERT INTO inbound_mailbox (id, channel, payload_json, status, created_at)
         VALUES (?, ?, ?, 'processed', ?)`
      )
      .run(id, channel, JSON.stringify(payload), new Date().toISOString());
  }

  public saveCommitment(item: CommitmentItem): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO commitments
         (id, domain, title, done_when, priority, status, due_date, next_micro_step,
          nudge_count_today, last_nudged_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        item.id,
        item.domain,
        item.title,
        item.doneWhen,
        item.priority,
        item.status,
        item.dueDate,
        item.nextMicroStep,
        item.nudgeCountToday,
        item.lastNudgedAt,
        item.createdAt,
        item.updatedAt
      );
  }

  public listCommitments(domain?: "work" | "life"): CommitmentItem[] {
    const rows = (
      domain
        ? this.db
            .prepare(`SELECT * FROM commitments WHERE domain = ? ORDER BY updated_at DESC`)
            .all(domain)
        : this.db.prepare(`SELECT * FROM commitments ORDER BY updated_at DESC`).all()
    ) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: String(r.id),
      domain: r.domain as CommitmentItem["domain"],
      title: String(r.title),
      doneWhen: String(r.done_when),
      priority: r.priority as CommitmentItem["priority"],
      status: r.status as CommitmentStatus,
      dueDate: r.due_date ? String(r.due_date) : null,
      nextMicroStep: String(r.next_micro_step),
      nudgeCountToday: Number(r.nudge_count_today),
      lastNudgedAt: r.last_nudged_at ? String(r.last_nudged_at) : null,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  public updateCommitmentStatus(idOrPrefix: string, status: CommitmentStatus): CommitmentItem | null {
    const target = this.listCommitments().find(
      (c) => c.id === idOrPrefix || c.id.startsWith(idOrPrefix)
    );
    if (!target) return null;
    const next: CommitmentItem = {
      ...target,
      status,
      updatedAt: new Date().toISOString(),
    };
    this.saveCommitment(next);
    return next;
  }

  public markCommitmentNudged(id: string, nowIso = new Date().toISOString()): void {
    this.db
      .prepare(
        `UPDATE commitments
         SET nudge_count_today = nudge_count_today + 1, last_nudged_at = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(nowIso, nowIso, id);
  }

  public getDailyTelemetry(dateStr = new Date().toISOString().slice(0, 10)): DailyTelemetry {
    const row = this.db
      .prepare(`SELECT * FROM daily_telemetry WHERE date = ?`)
      .get(dateStr) as Record<string, unknown> | undefined;

    if (!row) {
      return {
        date: dateStr,
        sleepHours: null,
        workoutDone: false,
        presenceMinutes: 0,
        energyScore: null,
        workHours: 0,
        meetingCount: 0,
        deepWorkMinutes: 0,
        updatedAt: new Date().toISOString(),
      };
    }

    return {
      date: String(row.date),
      sleepHours: row.sleep_hours === null ? null : Number(row.sleep_hours),
      workoutDone: Boolean(row.workout_done),
      presenceMinutes: Number(row.presence_minutes),
      energyScore: row.energy_score === null ? null : Number(row.energy_score),
      workHours: Number(row.work_hours),
      meetingCount: Number(row.meeting_count),
      deepWorkMinutes: Number(row.deep_work_minutes),
      updatedAt: String(row.updated_at),
    };
  }

  public saveDailyTelemetry(t: DailyTelemetry): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO daily_telemetry
         (date, sleep_hours, workout_done, presence_minutes, energy_score,
          work_hours, meeting_count, deep_work_minutes, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        t.date,
        t.sleepHours,
        t.workoutDone ? 1 : 0,
        t.presenceMinutes,
        t.energyScore,
        t.workHours,
        t.meetingCount,
        t.deepWorkMinutes,
        t.updatedAt
      );
  }

  public savePendingAsk(ask: PendingAsk): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO pending_asks
         (id, question, context_summary, options_json, status, selected_option_id,
          answer_note, wait_mode, created_at, resolved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        ask.id,
        ask.question,
        ask.contextSummary,
        JSON.stringify(ask.options),
        ask.status,
        ask.selectedOptionId,
        ask.answerNote,
        ask.waitMode,
        ask.createdAt,
        ask.resolvedAt
      );
  }

  public listPendingAsks(onlyOpen = false): PendingAsk[] {
    const rows = (
      onlyOpen
        ? this.db
            .prepare(`SELECT * FROM pending_asks WHERE status = 'pending' ORDER BY created_at DESC`)
            .all()
        : this.db.prepare(`SELECT * FROM pending_asks ORDER BY created_at DESC LIMIT 30`).all()
    ) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: String(r.id),
      question: String(r.question),
      contextSummary: String(r.context_summary),
      options: JSON.parse(String(r.options_json)),
      status: r.status as PendingAsk["status"],
      selectedOptionId: r.selected_option_id ? String(r.selected_option_id) : null,
      answerNote: r.answer_note ? String(r.answer_note) : null,
      waitMode: r.wait_mode as PendingAsk["waitMode"],
      createdAt: String(r.created_at),
      resolvedAt: r.resolved_at ? String(r.resolved_at) : null,
    }));
  }

  public resolvePendingAsk(
    idOrPrefix: string,
    selectedOptionId: string,
    note?: string
  ): PendingAsk | null {
    const target = this.listPendingAsks(true).find(
      (a) => a.id === idOrPrefix || a.id.startsWith(idOrPrefix)
    );
    if (!target) return null;
    const resolved: PendingAsk = {
      ...target,
      status: selectedOptionId === "dismiss" ? "dismissed" : "answered",
      selectedOptionId,
      answerNote: note ?? null,
      resolvedAt: new Date().toISOString(),
    };
    this.savePendingAsk(resolved);
    return resolved;
  }

  public saveConcern(concern: WatchConcern): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO watch_concerns
         (id, domain, title, watch_target, push_policy, status, evidence_report, created_at, closed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        concern.id,
        concern.domain,
        concern.title,
        concern.watchTarget,
        concern.pushPolicy,
        concern.status,
        concern.evidenceReport,
        concern.createdAt,
        concern.closedAt
      );
  }

  public listConcerns(onlyWatching = false): WatchConcern[] {
    const rows = (
      onlyWatching
        ? this.db
            .prepare(`SELECT * FROM watch_concerns WHERE status = 'watching' ORDER BY created_at DESC`)
            .all()
        : this.db.prepare(`SELECT * FROM watch_concerns ORDER BY created_at DESC LIMIT 30`).all()
    ) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: String(r.id),
      domain: r.domain as WatchConcern["domain"],
      title: String(r.title),
      watchTarget: String(r.watch_target),
      pushPolicy: r.push_policy as WatchConcern["pushPolicy"],
      status: r.status as WatchConcern["status"],
      evidenceReport: r.evidence_report ? String(r.evidence_report) : null,
      createdAt: String(r.created_at),
      closedAt: r.closed_at ? String(r.closed_at) : null,
    }));
  }

  /**
   * Evidence-gated concern closure (Persona concern_report pattern):
   * refuses to close a watch concern unless non-empty concrete evidence is recorded.
   */
  public closeConcernWithEvidence(idOrPrefix: string, evidenceReport: string): WatchConcern | null {
    const cleanEvidence = evidenceReport.trim();
    if (cleanEvidence.length < 4) {
      throw new Error("Evidence gate rejected closure: concrete evidence summary is required.");
    }
    const target = this.listConcerns(true).find(
      (c) => c.id === idOrPrefix || c.id.startsWith(idOrPrefix)
    );
    if (!target) return null;
    const closed: WatchConcern = {
      ...target,
      status: "reported_closed",
      evidenceReport: cleanEvidence,
      closedAt: new Date().toISOString(),
    };
    this.saveConcern(closed);
    return closed;
  }

  public addFinOpsUsage(rec: FinOpsUsageRecord): void {
    this.db
      .prepare(
        `INSERT INTO finops_ledger
         (id, tier, provider, model, worker_route, input_tokens_est, output_tokens_est,
          estimated_usd, downgraded_from, circuit_broken, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        rec.id,
        rec.tier,
        rec.provider,
        rec.model,
        rec.workerRoute,
        rec.inputTokensEst,
        rec.outputTokensEst,
        rec.estimatedUsd,
        rec.downgradedFrom ?? null,
        rec.circuitBroken ? 1 : 0,
        rec.createdAt
      );
  }

  public getDailyTokenTotal(datePrefix = new Date().toISOString().slice(0, 10)): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(input_tokens_est + output_tokens_est), 0) AS total
         FROM finops_ledger WHERE created_at LIKE ?`
      )
      .get(`${datePrefix}%`) as Record<string, unknown>;
    return Number(row?.total ?? 0);
  }

  public getFinOpsSummarySince(sinceIso: string): {
    totalTokens: number;
    estimatedUsd: number;
    calls: number;
    byTier: Record<string, number>;
  } {
    const rows = this.db
      .prepare(
        `SELECT tier, input_tokens_est, output_tokens_est, estimated_usd
         FROM finops_ledger WHERE created_at >= ?`
      )
      .all(sinceIso) as Array<Record<string, unknown>>;

    let totalTokens = 0;
    let estimatedUsd = 0;
    const byTier: Record<string, number> = { L0: 0, L1: 0, L2: 0 };
    for (const r of rows) {
      const t = Number(r.input_tokens_est) + Number(r.output_tokens_est);
      totalTokens += t;
      estimatedUsd += Number(r.estimated_usd);
      const tier = String(r.tier);
      byTier[tier] = (byTier[tier] ?? 0) + 1;
    }
    return {
      totalTokens,
      estimatedUsd: Number(estimatedUsd.toFixed(5)),
      calls: rows.length,
      byTier,
    };
  }

  public listFinOpsUsageSince(sinceIso: string): FinOpsUsageRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM finops_ledger WHERE created_at >= ? ORDER BY created_at DESC`)
      .all(sinceIso) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: String(r.id),
      tier: r.tier as FinOpsUsageRecord["tier"],
      provider: String(r.provider),
      model: String(r.model),
      workerRoute: String(r.worker_route),
      inputTokensEst: Number(r.input_tokens_est),
      outputTokensEst: Number(r.output_tokens_est),
      estimatedUsd: Number(r.estimated_usd),
      downgradedFrom: r.downgraded_from
        ? (String(r.downgraded_from) as FinOpsUsageRecord["tier"])
        : null,
      circuitBroken: Boolean(r.circuit_broken),
      createdAt: String(r.created_at),
    }));
  }

  public getTelemetryRange(startDate: string, endDate: string): DailyTelemetry[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM daily_telemetry WHERE date >= ? AND date <= ? ORDER BY date ASC`
      )
      .all(startDate, endDate) as Array<Record<string, unknown>>;

    return rows.map((row) => ({
      date: String(row.date),
      sleepHours: row.sleep_hours === null ? null : Number(row.sleep_hours),
      workoutDone: Boolean(row.workout_done),
      presenceMinutes: Number(row.presence_minutes),
      energyScore: row.energy_score === null ? null : Number(row.energy_score),
      workHours: Number(row.work_hours),
      meetingCount: Number(row.meeting_count),
      deepWorkMinutes: Number(row.deep_work_minutes),
      updatedAt: String(row.updated_at),
    }));
  }

  public getTracesSince(sinceIso: string): ProactiveTraceRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM proactive_traces WHERE created_at >= ? ORDER BY created_at ASC`)
      .all(sinceIso) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: String(r.id),
      candidateId: String(r.candidate_id),
      category: r.category as ProactiveCategory,
      title: String(r.title),
      body: String(r.body),
      decision: r.decision as ProactiveTraceRecord["decision"],
      reason: String(r.reason),
      score: JSON.parse(String(r.score_json)),
      contextSnapshot: JSON.parse(String(r.context_json)),
      feedback: r.feedback ? (r.feedback as FeedbackSignal) : undefined,
      latencyMs: Number(r.latency_ms),
      createdAt: String(r.created_at),
    }));
  }

  public saveBackgroundJob(job: BackgroundJob): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO background_jobs
         (id, domain, title, goal, done_when, status, current_step_index,
          steps_json, pending_ask_id, matched_skill_id, matched_skill_slug,
          verification_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        job.id,
        job.domain,
        job.title,
        job.goal,
        job.doneWhen,
        job.status,
        job.currentStepIndex,
        JSON.stringify(job.steps),
        job.pendingAskId,
        job.matchedSkillId ?? null,
        job.matchedSkillSlug ?? null,
        job.verificationReport ? JSON.stringify(job.verificationReport) : null,
        job.createdAt,
        job.updatedAt
      );
  }

  public getBackgroundJob(idOrPrefix: string): BackgroundJob | null {
    return (
      this.listBackgroundJobs().find(
        (j) => j.id === idOrPrefix || j.id.startsWith(idOrPrefix)
      ) ?? null
    );
  }

  public getBackgroundJobByAskId(askId: string): BackgroundJob | null {
    return this.listBackgroundJobs().find((j) => j.pendingAskId === askId) ?? null;
  }

  public listBackgroundJobs(limit = 30): BackgroundJob[] {
    const rows = this.db
      .prepare(`SELECT * FROM background_jobs ORDER BY updated_at DESC LIMIT ?`)
      .all(limit) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: String(r.id),
      domain: r.domain as BackgroundJob["domain"],
      title: String(r.title),
      goal: String(r.goal),
      doneWhen: String(r.done_when),
      status: r.status as BackgroundJob["status"],
      currentStepIndex: Number(r.current_step_index),
      steps: JSON.parse(String(r.steps_json)),
      pendingAskId: r.pending_ask_id ? String(r.pending_ask_id) : null,
      matchedSkillId: r.matched_skill_id ? String(r.matched_skill_id) : null,
      matchedSkillSlug: r.matched_skill_slug ? String(r.matched_skill_slug) : null,
      verificationReport: r.verification_json
        ? JSON.parse(String(r.verification_json))
        : null,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  public saveCrystallizedSkill(skill: CrystallizedSkill): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO crystallized_skills
         (id, slug, title, domain, source_job_id, steps_json, reuse_count,
          success_count, failure_count, archived, markdown_path, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        skill.id,
        skill.slug,
        skill.title,
        skill.domain,
        skill.sourceJobId,
        JSON.stringify(skill.stepsSummary),
        skill.reuseCount,
        skill.successCount ?? 0,
        skill.failureCount ?? 0,
        skill.archived ? 1 : 0,
        skill.markdownPath,
        skill.createdAt
      );
  }

  public incrementSkillReuseCount(skillId: string): CrystallizedSkill | null {
    const target = this.listCrystallizedSkills(100, true).find((s) => s.id === skillId);
    if (!target) return null;
    this.db
      .prepare(`UPDATE crystallized_skills SET reuse_count = reuse_count + 1 WHERE id = ?`)
      .run(skillId);
    return {
      ...target,
      reuseCount: target.reuseCount + 1,
    };
  }

  public recordSkillOutcome(
    skillId: string,
    outcome: "verified_success" | "rejected_or_failed"
  ): CrystallizedSkill | null {
    const target = this.listCrystallizedSkills(100, true).find(
      (s) => s.id === skillId || s.id.startsWith(skillId) || s.slug === skillId
    );
    if (!target) return null;
    if (outcome === "verified_success") {
      this.db
        .prepare(`UPDATE crystallized_skills SET success_count = success_count + 1 WHERE id = ?`)
        .run(target.id);
      return {
        ...target,
        successCount: (target.successCount ?? 0) + 1,
      };
    }
    this.db
      .prepare(`UPDATE crystallized_skills SET failure_count = failure_count + 1 WHERE id = ?`)
      .run(target.id);
    return {
      ...target,
      failureCount: (target.failureCount ?? 0) + 1,
    };
  }

  public setSkillArchived(idOrPrefix: string, archived: boolean): CrystallizedSkill | null {
    const target = this.listCrystallizedSkills(100, true).find(
      (s) => s.id === idOrPrefix || s.id.startsWith(idOrPrefix) || s.slug === idOrPrefix
    );
    if (!target) return null;
    this.db
      .prepare(`UPDATE crystallized_skills SET archived = ? WHERE id = ?`)
      .run(archived ? 1 : 0, target.id);
    return {
      ...target,
      archived,
    };
  }

  public listCrystallizedSkills(limit = 30, includeArchived = true): CrystallizedSkill[] {
    const rows = (
      includeArchived
        ? this.db
            .prepare(`SELECT * FROM crystallized_skills ORDER BY created_at DESC LIMIT ?`)
            .all(limit)
        : this.db
            .prepare(
              `SELECT * FROM crystallized_skills WHERE archived = 0 ORDER BY created_at DESC LIMIT ?`
            )
            .all(limit)
    ) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: String(r.id),
      slug: String(r.slug),
      title: String(r.title),
      domain: r.domain as CrystallizedSkill["domain"],
      sourceJobId: String(r.source_job_id),
      stepsSummary: JSON.parse(String(r.steps_json)),
      reuseCount: Number(r.reuse_count),
      successCount: Number(r.success_count ?? 0),
      failureCount: Number(r.failure_count ?? 0),
      archived: Boolean(r.archived),
      markdownPath: String(r.markdown_path),
      createdAt: String(r.created_at),
    }));
  }

  public getSchedulerRun(runKey: string): QuietSchedulerRun | null {
    const row = this.db
      .prepare(`SELECT * FROM scheduler_runs WHERE run_key = ?`)
      .get(runKey) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      runKey: String(row.run_key),
      status: row.status as QuietSchedulerRun["status"],
      summary: String(row.summary),
      createdAt: String(row.created_at),
    };
  }

  public saveSchedulerRun(run: QuietSchedulerRun): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO scheduler_runs (run_key, status, summary, created_at)
         VALUES (?, ?, ?, ?)`
      )
      .run(run.runKey, run.status, run.summary, run.createdAt);
  }

  public listSchedulerRuns(limit = 10): QuietSchedulerRun[] {
    const rows = this.db
      .prepare(`SELECT * FROM scheduler_runs ORDER BY created_at DESC LIMIT ?`)
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      runKey: String(r.run_key),
      status: r.status as QuietSchedulerRun["status"],
      summary: String(r.summary),
      createdAt: String(r.created_at),
    }));
  }

  // --- V2.0 Herder Trust-Ladder, Multi-Agent Sessions & Decision Memory ---

  public getHerderTrustMode(): HerderTrustMode {
    const row = this.db
      .prepare(`SELECT value FROM herder_settings WHERE key = 'trust_mode'`)
      .get() as Record<string, unknown> | undefined;
    const val = row ? String(row.value) : "observe";
    return val === "assist" || val === "auto" ? val : "observe";
  }

  public setHerderTrustMode(mode: HerderTrustMode): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO herder_settings (key, value, updated_at)
         VALUES ('trust_mode', ?, ?)`
      )
      .run(mode, new Date().toISOString());
  }

  public saveHerderSession(session: HerderSession): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO herder_sessions
         (id, agent_kind, title, goal, workspace, domain, status, summary, steered_count,
          steer_log_json, pending_approval_id, matched_skill_id, matched_skill_slug,
          artifact_path, verified, sources_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        session.id,
        session.agentKind,
        session.title,
        session.goal,
        session.workspace,
        session.domain,
        session.status,
        session.summary,
        session.steeredCount,
        JSON.stringify(session.steerLog),
        session.pendingApprovalId,
        session.matchedSkillId ?? null,
        session.matchedSkillSlug ?? null,
        session.artifactPath,
        session.verified ? 1 : 0,
        JSON.stringify(session.sources),
        session.createdAt,
        session.updatedAt
      );
  }

  public getHerderSession(idOrPrefix: string): HerderSession | null {
    return (
      this.listHerderSessions(100).find(
        (s) => s.id === idOrPrefix || s.id.startsWith(idOrPrefix)
      ) ?? null
    );
  }

  public listHerderSessions(limit = 30): HerderSession[] {
    const rows = this.db
      .prepare(`SELECT * FROM herder_sessions ORDER BY updated_at DESC LIMIT ?`)
      .all(limit) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: String(r.id),
      agentKind: r.agent_kind as HerderSession["agentKind"],
      title: String(r.title),
      goal: String(r.goal),
      workspace: String(r.workspace),
      domain: r.domain as HerderSession["domain"],
      status: r.status as HerderSession["status"],
      summary: String(r.summary),
      steeredCount: Number(r.steered_count),
      steerLog: JSON.parse(String(r.steer_log_json)),
      pendingApprovalId: r.pending_approval_id ? String(r.pending_approval_id) : null,
      matchedSkillId: r.matched_skill_id ? String(r.matched_skill_id) : null,
      matchedSkillSlug: r.matched_skill_slug ? String(r.matched_skill_slug) : null,
      artifactPath: r.artifact_path ? String(r.artifact_path) : null,
      verified: Boolean(r.verified),
      sources: JSON.parse(String(r.sources_json)),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  public saveApprovalRule(rule: ApprovalRule): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO approval_rules
         (id, agent_kind, tool, command_head, project, action, created_from_item_id, active, created_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        rule.id,
        rule.agentKind,
        rule.tool,
        rule.commandHead,
        rule.project,
        rule.action,
        rule.createdFromItemId,
        rule.active ? 1 : 0,
        rule.createdAt,
        rule.revokedAt
      );
  }

  public listApprovalRules(onlyActive = false): ApprovalRule[] {
    const rows = (
      onlyActive
        ? this.db
            .prepare(`SELECT * FROM approval_rules WHERE active = 1 ORDER BY created_at DESC`)
            .all()
        : this.db.prepare(`SELECT * FROM approval_rules ORDER BY created_at DESC LIMIT 100`).all()
    ) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: String(r.id),
      agentKind: r.agent_kind as ApprovalRule["agentKind"],
      tool: String(r.tool),
      commandHead: String(r.command_head),
      project: String(r.project),
      action: r.action as ApprovalRule["action"],
      createdFromItemId: String(r.created_from_item_id),
      active: Boolean(r.active),
      createdAt: String(r.created_at),
      revokedAt: r.revoked_at ? String(r.revoked_at) : null,
    }));
  }

  public revokeApprovalRule(idOrPrefix: string): ApprovalRule | null {
    const target = this.listApprovalRules(true).find(
      (r) => r.id === idOrPrefix || r.id.startsWith(idOrPrefix)
    );
    if (!target) return null;
    const updated: ApprovalRule = {
      ...target,
      active: false,
      revokedAt: new Date().toISOString(),
    };
    this.saveApprovalRule(updated);
    return updated;
  }

  public saveApprovalItem(item: ApprovalItem): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO approval_items
         (id, session_id, agent_kind, project, tool, command_head, redacted_command, risk,
          guard_hit, trust_mode_at_eval, suggested_action, suggested_source, suggested_confidence,
          suggested_reason, matched_rule_id, precedent_ids_json, final_action, final_source,
          status, marked_wrong, created_at, resolved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        item.id,
        item.sessionId,
        item.agentKind,
        item.project,
        item.tool,
        item.commandHead,
        item.redactedCommand,
        item.risk,
        item.guardHit ? 1 : 0,
        item.trustModeAtEval,
        item.suggestedAction,
        item.suggestedSource,
        item.suggestedConfidence,
        item.suggestedReason,
        item.matchedRuleId,
        JSON.stringify(item.precedentIds),
        item.finalAction,
        item.finalSource,
        item.status,
        item.markedWrong ? 1 : 0,
        item.createdAt,
        item.resolvedAt
      );
  }

  public getApprovalItem(idOrPrefix: string): ApprovalItem | null {
    return (
      this.listApprovalItems(150).find(
        (i) => i.id === idOrPrefix || i.id.startsWith(idOrPrefix)
      ) ?? null
    );
  }

  public listApprovalItems(limit = 60, onlyPending = false): ApprovalItem[] {
    const rows = (
      onlyPending
        ? this.db
            .prepare(`SELECT * FROM approval_items WHERE status = 'pending' ORDER BY created_at DESC LIMIT ?`)
            .all(limit)
        : this.db
            .prepare(`SELECT * FROM approval_items ORDER BY created_at DESC LIMIT ?`)
            .all(limit)
    ) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: String(r.id),
      sessionId: r.session_id ? String(r.session_id) : null,
      agentKind: r.agent_kind as ApprovalItem["agentKind"],
      project: String(r.project),
      tool: String(r.tool),
      commandHead: String(r.command_head),
      redactedCommand: String(r.redacted_command),
      risk: r.risk as ApprovalItem["risk"],
      guardHit: Boolean(r.guard_hit),
      trustModeAtEval: r.trust_mode_at_eval as ApprovalItem["trustModeAtEval"],
      suggestedAction: r.suggested_action as ApprovalItem["suggestedAction"],
      suggestedSource: r.suggested_source as ApprovalItem["suggestedSource"],
      suggestedConfidence: Number(r.suggested_confidence),
      suggestedReason: String(r.suggested_reason),
      matchedRuleId: r.matched_rule_id ? String(r.matched_rule_id) : null,
      precedentIds: JSON.parse(String(r.precedent_ids_json)),
      finalAction: r.final_action ? (r.final_action as ApprovalItem["finalAction"]) : null,
      finalSource: r.final_source ? (r.final_source as ApprovalItem["finalSource"]) : null,
      status: r.status as ApprovalItem["status"],
      markedWrong: Boolean(r.marked_wrong),
      createdAt: String(r.created_at),
      resolvedAt: r.resolved_at ? String(r.resolved_at) : null,
    }));
  }
}

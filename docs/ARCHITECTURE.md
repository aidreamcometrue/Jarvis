# Jarvis Architecture Decision Records (ADR)

## ADR-001: Single Front-Door Persona over Visible Multi-Agent Swarms
- **Context**: Multi-agent group chats create novelty on Day 1 and severe orchestration fatigue by Day 7.
- **Decision**: Expose a single unified persona (`Jarvis`) to the user. Specialist workers (`FocusGuard`, `MemoryCurator`, `BriefingSynth`, `TaskPlanner`) execute silently behind an atomic turn lease and emit concise provenance tags (`workerRoute`) only as unobtrusive metadata.

## ADR-002: Decoupled Two-Stage Proactive Gate ("The Benchmark is Silence")
- **Context**: Prompting an LLM to decide "should I notify the user?" yields chronic over-interruption (high false-positive rate).
- **Decision**: Separate **Stage 1 (Deterministic Utility Gate)** from **Stage 2 (Message Synthesis)**. Every proactive candidate is scored against device activity mode, Focus Mode, quiet hours, daily interruption budget, 24h dismissal fatigue, and online category penalty, and written to `proactive_traces` in SQLite for replay evaluation.

## ADR-003: Bi-Temporal Decay-Aware Memory + Daily Persona Diary
- **Context**: Naive vector RAG accumulates stale contradictions and cannot be audited by the user.
- **Decision**: Store user facts with `valid_from` / `valid_until` non-destructive versioning and exponential half-life decay, mirrored to human-readable `data/memory/user.md`. Run daily Sleep-Time Consolidation to generate inspectable first-person `data/memory/diary/YYYY-MM-DD.md` reflections.

## ADR-004: Zero-Dependency Node 22 Core + Mobile PWA + Swift 6 iOS Bridge
- **Context**: Heavy dependency graphs break cross-machine setup and bloat startup time.
- **Decision**: Build the runtime purely on Node 22 native TypeScript (`--experimental-strip-types`), `node:sqlite`, `node:http`, and `node:test`. Deliver immediate iPhone usability via an installable PWA plus a compilable Swift 6 `JarvisBridge` package for native iOS App Intents / Shortcuts context ingestion.

## ADR-005: Delta-Only Real-Time Context Snapshots (`<jarvis-context>`)
- **Context**: Repeating unchanged state (mode, budget, open concerns) on every turn wastes prompt tokens and creates context drift.
- **Decision**: Compute a structured diff snapshot (`ContextSnapshotter`) each turn—emitting full state on Turn 1 and strictly changed fields on subsequent turns.

## ADR-006: Non-Blocking Mobile Confirmation Cards (`wait: false`)
- **Context**: Blocking a chat turn while waiting for a user to tap "Approve/Reject" on their phone freezes all follow-up messages and background updates.
- **Decision**: Persist high-risk external write approvals as asynchronous `pending_asks` cards rendered with single-submit mobile actions (`JarvisViewCard` with mandatory plain-text `fallback`), allowing the user to continue chatting uninterrupted until they resolve the card.

## ADR-007: Evidence-Gated Watch Concerns (`push: "asked"`)
- **Context**: Background watchers that notify on every check create severe notification fatigue, while vague "done" statuses encourage hallucinated completion.
- **Decision**: Separate `watch_concerns` from ordinary todos with default `pushPolicy: "asked"` (silent unless a verified high-value change clears `AntiDisturbanceEngine`), and enforce non-empty concrete evidence before allowing closure (`closeConcernWithEvidence`).

## ADR-008: Standardized Runtime Conformance Suite
- **Context**: As providers (Gemini 4 Interactions/Decisions API, OpenAI, Anthropic, offline) and channels (PWA, Telegram, Feishu) evolve, safety and silence invariants must never regress.
- **Decision**: Maintain an executable `npm run conformance` suite testing delta context shrinking, non-blocking approvals, evidence-gated concern closure, silence gating, privacy firewall isolation, daily diary consolidation, MCP taint-tracking, and evening digest aggregation.

## ADR-009: Zero-Dependency MCP JSON-RPC Tool Gateway + Taint-Tracking Sidecar
- **Context**: Exposing personal context to external coding/research agents without strict read/write separation creates indirect prompt-injection exfiltration risk.
- **Decision**: Implement a standard JSON-RPC 2.0 MCP endpoint (`POST /api/mcp` for `initialize`, `tools/list`, `tools/call`) with explicit tool risk tiers (`read_only` / `local_write` / `external_write`). Any call flagged `taintedExternalInput: true` is unconditionally Fail-Closed blocked from invoking `external_write` tools, and `work_outbound` scope strips 100% of `life` data.

## ADR-010: Deduplicated Evening Digest for Held-Back Events
- **Context**: Deferring daytime interruptions without surfacing a clean summary causes users to distrust silent agents ("did it drop something important?").
- **Decision**: Aggregate daytime `defer_to_digest` traces via `EveningDigestAggregator` (deduplicated by category + title, ranked by `expectedValue`) into one calm evening card (`GET /api/digest` + `/digest` + Mobile PWA), while keeping `suppress_silent` pure noise out of sight except for a single count.

## ADR-011: FinOps 3-Tier Cascade Router & Runaway Circuit Breaker
- **Context**: Always-on Personal Agents risk runaway background token bills when routing every simple message to frontier models or looping on repeated tool errors.
- **Decision**: Route turns across `L0` (deterministic local workers, 0 tokens), `L1` (`gemini-3.5-flash-lite` fast tier), and `L2` (`gemini-4-hydrogen` / `gemini-4-neon` deep planning tier). Enforce daily token budget downgrade (`>=80%` `L2 -> L1`, `>=100%` `-> L0`) plus a 3-error / 3-repeat-prompt circuit breaker logged to SQLite `finops_ledger`.

## ADR-012: Mobile-First SSE Streaming & Zero-Build Container Deployment
- **Context**: Waiting for complete responses feels sluggish on mobile 5G, and running only on a laptop disconnects when the lid closes.
- **Decision**: Expose `POST /api/chat/stream` (`text/event-stream`) backed by Gemini Interactions API `stream: true` (`step.delta`) and ship a zero-`npm-install` Node 22 `Dockerfile` + `render.yaml` for 1-click 24×7 cloud hosting.

## ADR-013: Light Personal Agent + On-Demand Checkpointed Super Agent Jobs
- **Context**: Heavy multi-step tasks should not slow down or block the everyday lightweight Personal Agent loop, nor lose progress when waiting for human approval on mobile.
- **Decision**: Persist heavy tasks as SQLite-backed `background_jobs` with step-by-step Checkpointing (`currentStepIndex`). Any `external_write` step suspends cleanly (`suspended_approval`), links a non-blocking `pending_asks` mobile card, and resumes from the exact next step upon approval without re-executing completed steps (`runCount === 1`).

## ADR-014: Independent Actor-Verifier Separation (Anti-Fake-Completion)
- **Context**: LLMs frequently claim "Done!" even when an output file is missing, empty, or lacks a concrete execution receipt.
- **Decision**: Separate step execution (`BackgroundJobRunner`) from completion verification (`verifyJobEvidence`). Verifier inspects actual disk artifact existence/size and rejects placeholder receipts (`"ok"`, `"done"`), explicitly recording gaps in `notVerified` and setting `failed_verification` instead of faking success.

## ADR-015: Subtraction Curator (Reversible Bloat Pruning with Boundary Immunity)
- **Context**: Personal Agents that only accumulate memories, commitments, and alert rules inevitably degrade into high-noise, high-latency clutter after weeks of use.
- **Decision**: Add `SubtractionCurator` (`src/memory/subtractionCurator.ts`) to audit three bloat sources on demand: (1) decayed facts (`effectiveWeight <= 0.15`), strictly protecting `category === "boundary"` rules from ever being pruned; (2) zombie commitments (`>= 14` days stagnant or `nudgeCountToday >= 3`); and (3) chronically dismissed alert categories (`penalty >= 0.45 && penalty < 0.95 && dismissCount >= 3`). Never silently deletes data: surfaces an inspectable proposal card and applies only reversible archival (`valid_until` / `deferred` / `penalty = 0.95` permanent mute lock).

## ADR-016: Verifier-Gated Procedural Skill Crystallization (Anti-Pollution Loop)
- **Context**: Auto-saving every agent trajectory as a reusable skill quickly pollutes memory with broken, unverified, or half-finished workflows.
- **Decision**: Add `SkillCrystallizer` (`src/skills/crystallizer.ts`) enforcing a strict Fail-Closed anti-pollution gate: only `BackgroundJob` records with `status === "completed_verified"` AND `verificationReport.verified === true` can be crystallized into human-readable Markdown skills (`data/skills/<slug>.md`) indexed idempotently by `source_job_id` in SQLite `crystallized_skills`.

## ADR-017: Domain-Isolated Skill Retrieval & Backwards-Compatible SQLite Migrations
- **Context**: Crystallized skills only create compounding value when retrieved automatically on future similar jobs, yet naive keyword matching risks leaking `work` skills into `life` contexts or false-matching generic verbs; meanwhile adding new SQLite columns breaks existing live databases without explicit migrations.
- **Decision**: Add zero-dependency bilingual `SkillMatcher` (`src/skills/matcher.ts`) using CJK bigram + ASCII token Dice/overlap scoring with generic stop-token filtering, disk Markdown existence verification, and strict `skill.domain === query.domain` privacy isolation. Wire automatic match & `reuse_count` increment into `BackgroundJobRunner`, backed by idempotent `PRAGMA table_info` + `ALTER TABLE` schema evolution in `JarvisStore`.

## ADR-018: Non-Recursive Health & Evaluation Report Exporter + Swift 6 HealthKit Telemetry Contract
- **Context**: Shipping V1.0 requires a single-command, verifiable system scorecard (Silence Benchmark + Conformance + FinOps + Subtraction + Skill reuse) and a native iOS contract to feed Apple Health sleep/workout signals directly into the Burnout Brake.
- **Decision**: Implement `buildSystemHealthReport()` (`src/eval/healthReport.ts`, `npm run report`, `GET /api/report`) accepting precomputed conformance results (breaking any circular import or recursive execution when tested inside `C17`), and extend Swift 6 `JarvisContextClient` with strongly-typed `LifeTelemetryPayload` / `BalanceSyncResponse` (`syncLifeTelemetry(_:)`) matching `POST /api/telemetry`.

## ADR-019: Silence-First In-Process Quiet Evening Scheduler & Automated CI Gate
- **Context**: Daily Persona Diary consolidation and Evening Digest aggregation should run automatically without external cron setup, yet naive background timers spam empty "nothing happened" pings, interrupt workouts/meetings, or duplicate across restarts.
- **Decision**: Add `QuietEveningScheduler` (`src/runtime/quietScheduler.ts`) backed by SQLite `scheduler_runs` for same-day idempotency, `.unref()` non-blocking intervals, strict busy-mode deferral without locking `run_key`, and a Zero-Noise Silence Rule (`consolidated_silent` when `deferredCount === 0 && bloatCount === 0`). Pair with zero-dependency `scripts/audit.mjs` (`npm run audit`) and `.github/workflows/ci.yml` executing Node 22 audit + 50-scenario benchmark + 22-invariant conformance + tests + Linux Swift 6 typecheck on every push.

## ADR-020: Secret-Free SHA-256 Portable Data Bundles & Cross-Platform Swift 6 CI
- **Context**: Users must retain 100% ownership of personal memory, Persona diaries, and verified skills without vendor lock-in or credential leakage; meanwhile GitHub Actions `macos-latest` runners starved in queue for 15 minutes and cancelled.
- **Decision**: Implement `buildPortableBackupBundle()` (`src/storage/exporter.ts`, `npm run backup`, `GET /api/export/bundle`) exporting canonical SHA-256 verified JSON snapshots with zero credentials and strict `work_outbound` privacy firewall filtering. Add `#if canImport(FoundationNetworking)` + `withCheckedThrowingContinuation` fallback to `DeviceContextBridge.swift` so Swift 6 typechecking runs fast and reliably on `ubuntu-latest` (`swift:6.0-noble`) in GitHub Actions while keeping native `URLSession.data(for:)` on Apple platforms.

## ADR-021: Constant-Time Anti-Tamper Bundle Restore & Cross-Machine Path Re-Anchoring
- **Context**: Importing a backup bundle across machines (e.g., laptop -> Docker VPS or new Mac) risks two critical bugs: (1) trusting corrupted/tampered JSON payloads, and (2) breaking disk references or enabling path traversal if untrusted `markdownPath` / `slug` / `date` values are written verbatim.
- **Decision**: Implement `importPortableBackupBundle()` (`src/storage/importer.ts`, `npm run restore`, `POST /api/import/bundle`) with constant-time `timingSafeEqual` SHA-256 verification before any write (Fail-Closed HTTP 400 on mismatch), strict regex sanitization of diary dates (`YYYY-MM-DD`) and skill slugs (`[a-z0-9_-]`), automatic re-anchoring of restored Markdown files inside the destination `store.dataDir`, and idempotent bi-temporal fact deduplication.

## ADR-022: Utility-Threshold Pareto Sensitivity Sweep & Offline-First PWA Caching
- **Context**: Hardcoding a single `utilityThreshold` without visualizing its sensitivity hides whether the operating point sits on a cliff; meanwhile commuting users on subways lose access to recent diaries and profiles if the PWA Service Worker only caches static shells.
- **Decision**: Add `runThresholdSweep()` (`npm run sweep`, `GET /api/benchmark/sweep`, MCP `jarvis_sweep_utility_threshold`) scanning candidate thresholds across all 50 scenarios to expose the monotonic FPIR vs True-Value Hit Rate Pareto frontier with zero critical safety misses. Upgrade `public/sw.js` to versioned `jarvis-pwa-v1.4` / `jarvis-state-v1.4` with stale-cache eviction on `activate`, read-only `GET /api/state` offline fallback (strictly bypassing mutating requests), and a live offline banner in the Mobile PWA.

## ADR-023: Online-Offline Threshold Calibration & Zero-Secret Security Posture Auditing
- **Context**: Real user tolerance drifts over time, yet purely reactive online threshold tuning risks either dropping below the 0% FPIR safety floor or tightening so far that high-value alerts disappear; simultaneously self-hosted Personal Agents frequently suffer accidental open bots or exposed ports without bearer tokens.
- **Decision**: Add `calibrateUtilityThreshold()` (`src/proactive/thresholdCalibrator.ts`, `GET /api/proactive/calibrate`, `/calibrate`) clamping online feedback proposals strictly inside the offline 50-scenario safe window (`[minZeroFpirThreshold, maxHighHitThreshold]`, human-in-the-loop only), paired with `evaluateSecurityPosture()` (`src/runtime/securityPosture.ts`, `GET /api/security/posture`, `/security`) grading 6 live hardening controls (`A/B/C`) with zero credential emission.

## ADR-024: Natural-Language Security/Calibration Routing & Baseline Regression Diff Gate
- **Context**: Users on mobile prefer saying "check security posture" or "calibrate threshold" directly to the Single Front-Door Persona instead of memorizing slash commands; meanwhile daily Markdown evaluation reports need automated regression comparison that blocks FPIR/Conformance drops without crying wolf over sub-millisecond benchmark jitter.
- **Decision**: Wire Security Posture and Threshold Calibration directly into `JarvisOrchestrator` (`FocusGuard` silent worker) and add `src/eval/diffReport.ts` (`npm run diff`, `GET /api/report/diff`, `/diff`, MCP `jarvis_diff_eval_reports`) comparing consecutive `data/reports/*.md` snapshots with Fail-Closed regression exit codes and a `+1.0 ms` sub-millisecond jitter floor.

## ADR-025: Calendar-Gap-Immune Cumulative Fatigue Detection & One-Command `npm run doctor`
- **Context**: Acute single-day burnout brakes miss multi-day cumulative exhaustion (2+ consecutive short-sleep nights or 3+ heavy-load days), yet naive streak counters falsely connect non-adjacent dates when users skip logging a day; meanwhile new self-hosters benefit from a single startup preflight check.
- **Decision**: Add `computeMaxConsecutiveDays()` (exact 86,400,000 ms UTC calendar-day adjacency) and `cumulativeFatigueAlert` (`none | watch | high`) to `buildWeeklyReview()`, paired with `runDoctorDiagnostics()` (`src/runtime/doctor.ts`, `npm run doctor`, `GET /api/doctor`, `/doctor`, MCP `jarvis_run_doctor`) validating Node 22.12+, SQLite WAL read/write, required data directories, LLM fallback config, security posture, and the 50-scenario 0% FPIR gate.

## ADR-026: Three-Role Separation Herder & Trust Ladder (`observe -> assist -> auto`)
- **Context**: Supervising multiple local coding agents (Claude Code, Codex, Antigravity, Pi) turns the owner into a human switchboard if every routine command interrupts, yet blindly auto-approving commands violates zero-trust security.
- **Decision**: Split responsibilities cleanly across **Herder** (`src/herder/herderEngine.ts`, coordinates & summarizes, never self-approves), **ApprovalPipeline** (`src/herder/approvalPipeline.ts`, `Hard Guard List -> Owner Rules -> Precedent Memory -> Low-Risk Reviewer -> Owner`), and **Agents**. Enforce progressive trust (`observe` records agreement, `assist` applies explicit owner rules, `auto` applies high-confidence non-high-risk precedents), with Hard Guard hits (`git push`, `rm -rf`, `.env`/`.ssh`, pipe-to-shell, sudo) unconditionally escalated and barred from creating `always_allow` bypasses, plus 1-click Undo (`markAutoDecisionWrong`) and automatic secret redaction (`«redacted»`).

## ADR-027: Full-Duplex Mid-Course Live Steering & Cross-Device Handoff (`Super Input -> Mini Output`)
- **Context**: Blocking a conversation until an agent finishes or forcing full task restarts on requirement changes wastes attention; switching from desktop to mobile frequently requires repeating context.
- **Decision**: Add `steerSession()` (`POST /api/herder/sessions/:id/steer`, `/steer`) so the owner can inject live requirements mid-flight without resetting progress, and `buildCrossDeviceHandoff()` (`GET /api/herder/handoff`, `/handoff`) collapsing active multi-agent state, waiting approvals, steering history, and top Life×Work commitment into a one-sentence mobile resume brief tracked by North-Star `tasksPerIntervention`.

## ADR-028: Zero-Shell Safe Subprocess Runner, Session Watchdog & FinOps Savings Attribution
- **Context**: Local agent supervisors need real command execution for verification (`git status`, `node --version`, `npm test`) without opening shell-injection or credential-read vectors, plus token-free stall detection and transparent FinOps cost-savings proof.
- **Decision**: Implement `runSafeWorkspaceCommand()` (`src/herder/liveRunner.ts`, `POST /api/herder/exec`) strictly via `execFile` argv arrays with binary + subcommand allowlists, timeout kills, and `redactSensitiveText()` output scrubbing; add zero-token `scanSessionWatchdog()` (`GET /api/herder/watchdog`, `/watchdog`) for stalled approvals/tasks/steer-loops, `GET /api/traces` filtering, and `computeFinOpsAttribution()` calculating exact savings vs an all-L2 frontier baseline.

## ADR-029: Approval Double-Tap Idempotency Lock & Mobile Watchdog Preflight (40-Invariant Milestone)
- **Context**: Mobile 5G users frequently double-tap approval buttons before a card dismisses; without an idempotency guard on `status === "pending"`, replays can duplicate `ApprovalRule` records or flip an already-approved session to cancelled.
- **Decision**: Enforce strict pending-state idempotency in `ApprovalPipeline.resolveByOwner()` and `HerderEngine.resolveApprovalAndAdvance()` returning `alreadyResolved: true` with zero side effects on replayed or conflicting clicks, surface live Watchdog alerts and 1-tap allowlisted workspace preflight controls in the Mobile/Desktop Herder Command Center, and lock the entire platform behind 40 executable Conformance invariants (`C01–C40`).

## ADR-030: Proactive Stale-Backup Auto-Refresh & Herder Session Timeline Inspector
- **Context**: Live dogfooding revealed that portable SHA-256 backups age past the 7-day `SecurityPosture` threshold when not refreshed manually; meanwhile supervising multiple background tasks requires inspecting a single session's complete approval trail, steering directives, and redacted deliverable without opening raw files.
- **Decision**: Wire `ensureFreshPortableBackup()` inside `QuietEveningScheduler.tick()` to silently write a new secret-free SHA-256 backup whenever the newest snapshot is `>= 6` days old (1-day proactive margin, skipping fresh backups), and expose `HerderEngine.getSessionDetail()` (`GET /api/herder/sessions/:id`, `/session`, MCP `jarvis_get_herder_session_detail`, PWA expandable timeline drawer).

## ADR-031: Herder-to-Skill Compounding Bridge & Swift 6 iOS Handoff Client
- **Context**: Verified multi-agent deliveries supervised by the V2.0 Herder (along with real owner steering lessons) should compound into reusable Markdown skills under the same anti-pollution gate as BackgroundJobs; meanwhile native iOS Lock-Screen Widgets and Shortcuts need a typed Swift 6 client to fetch the Cross-Device Handoff brief.
- **Decision**: Extend `SkillCrystallizer` with `crystallizeFromHerderSession()` (`POST /api/herder/sessions/:id/crystallize`, `/crystallize`, PWA 1-tap button) enforcing `completed_verified && verified && non-empty disk artifact` before writing idempotent `data/skills/<slug>.md` searchable by `SkillMatcher`, and add `fetchHerderHandoff()` (`HerderHandoffResponse`) to Swift 6 `JarvisContextClient`.

## ADR-032: Herder Dispatch Auto-Skill Compounding & Unified Weekly North-Star Telemetry
- **Context**: Crystallized Herder skills should automatically inform future similar dispatches (strictly respecting Life×Work domain isolation), while existing V2.0–V2.4 SQLite databases require zero-downtime column evolution; simultaneously the 7-day Weekly Review should unify Life×Work energy balance, Anti-Disturbance metrics, FinOps spend, and Herder North-Star collaboration efficiency in one view.
- **Decision**: Wire `SkillMatcher` inside `HerderEngine.dispatchSession()` (incrementing `reuse_count`, embedding `Reused Verified Skill` into artifacts, and persisting `matched_skill_id/slug` via idempotent `PRAGMA table_info(herder_sessions)` + `ALTER TABLE` migration), and embed `herderSummary` directly into `buildWeeklyReview()`.

## ADR-033: Skill Reliability Weighting, Reversible Soft-Archive & Taint-Guarded MCP Governance
- **Context**: Once skills auto-inject into future Herder dispatches, low-quality or obsolete skills that cause user rejections must not keep winning retrieval purely on lexical overlap; additionally, external MCP clients need controlled access to Herder crystallization and skill archiving without allowing tainted external content to poison the procedural skill library.
- **Decision**: Add idempotent `success_count`, `failure_count`, and `archived` columns to `crystallized_skills` (`PRAGMA table_info` + `ALTER TABLE`), auto-record outcomes in `HerderEngine`, apply bounded reliability scoring (`+0.04/success` up to `+0.12`, `-0.18/failure` up to `-0.45`) and archived-skip inside `SkillMatcher`, expose reversible archive/feedback REST + PWA controls, and add taint-guarded MCP tools `jarvis_crystallize_herder_session` and `jarvis_archive_skill` (26 tools total).

## ADR-034: Degraded Skill Retirement in SubtractionCurator & 50-Invariant Telemetry Milestone
- **Context**: Even with negative scoring in `SkillMatcher`, repeatedly rejected skills (`failureCount >= 2 && failureCount > successCount`) should be proactively surfaced for reversible retirement alongside stale memories and zombie commitments, and their lifecycle metrics should be visible in weekly and health summaries.
- **Decision**: Extend `SubtractionCurator` with a fourth bloat detector (`kind: "degraded_skill"`) that reversibly archives failing skills via `setSkillArchived(id, true)` (`applied.archivedSkills`), add `skillSummary` to `buildWeeklyReview()` and active/archived/ok/fail telemetry to `buildSystemHealthReport()`, and reach the 50-invariant Runtime Conformance milestone (`C01–C50`) alongside the 50-scenario `0.0% FPIR` Silence Benchmark.

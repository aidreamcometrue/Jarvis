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

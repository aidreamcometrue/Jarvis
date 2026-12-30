export type DeviceActivityMode =
  | "idle"
  | "deep_focus"
  | "driving"
  | "workout"
  | "meeting"
  | "dating"
  | "sleeping"
  | "commuting";

export type ProactiveCategory =
  | "urgent_travel"
  | "financial_due"
  | "health_safety"
  | "calendar_conflict"
  | "task_nudge"
  | "price_drop"
  | "social_reminder"
  | "news_digest"
  | "promo_noise";

export type ProactiveDecision = "notify" | "defer_to_digest" | "suppress_silent";

export type FeedbackSignal = "accepted" | "dismissed" | "muted_category" | "snoozed";

export interface DeviceContextSnapshot {
  mode: DeviceActivityMode;
  localHour: number;
  batteryLevel?: number;
  isFocusModeOn: boolean;
  inCalendarEvent: boolean;
  lastUserReplyMinutesAgo: number;
  notificationsSentToday: number;
  recentDismissals24h: number;
  source: "pwa" | "ios_shortcut" | "ios_app_intent" | "benchmark";
  updatedAt: string;
}

export interface ProactiveCandidate {
  id: string;
  category: ProactiveCategory;
  title: string;
  body: string;
  urgency: number;       // 0.0 - 1.0
  estimatedValue: number; // 0.0 - 1.0 (business/life impact if user acts)
  confidence: number;     // 0.0 - 1.0 (P(helpful | context))
  requiresActionNow: boolean;
  createdAt?: string;
}

export interface ScoreBreakdown {
  expectedValue: number;
  contextLoadCost: number;
  fatigueCost: number;
  categoryPenalty: number;
  quietHourPenalty: number;
  netUtility: number;
  threshold: number;
  hardGateBlocked: string | null;
}

export interface ProactiveTraceRecord {
  id: string;
  candidateId: string;
  category: ProactiveCategory;
  title: string;
  body: string;
  decision: ProactiveDecision;
  reason: string;
  score: ScoreBreakdown;
  contextSnapshot: DeviceContextSnapshot;
  feedback?: FeedbackSignal;
  latencyMs: number;
  createdAt: string;
}

export interface MemoryFact {
  id: string;
  factKey: string;
  factValue: string;
  category: "preference" | "habit" | "goal" | "boundary" | "context";
  baseWeight: number;     // 0.0 - 1.0
  halfLifeDays: number;   // exponential decay half-life
  effectiveWeight?: number;
  validFrom: string;
  validUntil: string | null; // bi-temporal non-destructive invalidation
  source: string;
}

export interface DiaryEntry {
  date: string; // YYYY-MM-DD
  moodTone: string;
  summary: string;
  helpedWith: string[];
  heldBackCount: number;
  heldBackHighlights: string[];
  feedbackLessons: string[];
  tomorrowAdjustment: string;
  markdown: string;
  createdAt: string;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  workerRoute?: string;
  traceId?: string;
  createdAt: string;
}

export type LifeWorkDomain = "work" | "life";

export type CommitmentPriority = "P0" | "P1" | "P2";

export type CommitmentStatus = "open" | "in_progress" | "done" | "deferred";

export interface CommitmentItem {
  id: string;
  domain: LifeWorkDomain;
  title: string;
  doneWhen: string;
  priority: CommitmentPriority;
  status: CommitmentStatus;
  dueDate: string | null;
  nextMicroStep: string;
  nudgeCountToday: number;
  lastNudgedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DailyTelemetry {
  date: string; // YYYY-MM-DD
  sleepHours: number | null;
  workoutDone: boolean;
  presenceMinutes: number;
  energyScore: number | null; // 1-5
  workHours: number;
  meetingCount: number;
  deepWorkMinutes: number;
  updatedAt: string;
}

export type BalanceMode = "balanced" | "burnout_brake" | "work_momentum" | "life_rebalance";

export interface BalanceSnapshot {
  date: string;
  mode: BalanceMode;
  burnoutBrakeActive: boolean;
  workLoadScore: number; // 0-100
  lifeVitalityScore: number; // 0-100
  headline: string;
  guidance: string;
  topFocusCommitment: CommitmentItem | null;
  telemetry: DailyTelemetry;
  openCounts: { workP0: number; workTotal: number; lifeTotal: number };
}

export interface PendingAskOption {
  id: string;
  label: string;
  description?: string;
}

export interface PendingAsk {
  id: string;
  question: string;
  contextSummary: string;
  options: PendingAskOption[];
  status: "pending" | "answered" | "expired" | "dismissed";
  selectedOptionId: string | null;
  answerNote: string | null;
  waitMode: "non_blocking" | "blocking";
  createdAt: string;
  resolvedAt: string | null;
}

export interface WatchConcern {
  id: string;
  domain: LifeWorkDomain;
  title: string;
  watchTarget: string;
  pushPolicy: "asked" | "always"; // Persona pattern: "asked" = silent unless high-value event triggers notify
  status: "watching" | "reported_closed";
  evidenceReport: string | null;
  createdAt: string;
  closedAt: string | null;
}

export interface JarvisViewStat {
  label: string;
  value: string;
}

export interface JarvisViewItem {
  type: "stat_grid" | "progress" | "row" | "markdown";
  key?: string;
  stats?: JarvisViewStat[];
  label?: string;
  ratio?: number;
  detail?: string;
  title?: string;
  subtitle?: string;
  text?: string;
  action?: {
    id: string;
    label: string;
    endpoint: string;
    payload: Record<string, unknown>;
  };
}

export interface JarvisViewCard {
  id: string;
  title: string;
  fallback: string; // Mandatory plain-text fallback for text-only channels
  items: JarvisViewItem[];
}

export type ModelTier = "L0" | "L1" | "L2";

export interface FinOpsUsageRecord {
  id: string;
  tier: ModelTier;
  provider: string;
  model: string;
  workerRoute: string;
  inputTokensEst: number;
  outputTokensEst: number;
  estimatedUsd: number;
  downgradedFrom?: ModelTier | null;
  circuitBroken: boolean;
  createdAt: string;
}

export interface FinOpsDecision {
  tier: ModelTier;
  model: string;
  downgradedFrom: ModelTier | null;
  circuitBroken: boolean;
  reason: string;
  dailyTokensUsed: number;
  dailyTokenBudget: number;
}

export interface CumulativeFatigueAlert {
  active: boolean;
  level: "none" | "watch" | "high";
  reason: string;
  recommendation: string;
}

export interface WeeklyReviewReport {
  startDate: string;
  endDate: string;
  daysTracked: number;
  avgSleepHours: number | null;
  workoutDays: number;
  overworkDays: number;
  consecutiveLowSleepDays: number;
  consecutiveOverworkDays: number;
  cumulativeFatigueAlert: CumulativeFatigueAlert;
  totalNotified: number;
  totalDeferred: number;
  totalSuppressedNoise: number;
  feedbackAccepted: number;
  feedbackDismissed: number;
  totalTokens7d: number;
  estimatedUsd7d: number;
  herderSummary: {
    trustMode: HerderTrustMode;
    verifiedTasksCount: number;
    tasksPerIntervention: number;
    interruptionsSavedPct: number;
    suggestionAgreementRate: number | null;
    activeRulesCount: number;
  };
  skillSummary: {
    totalCount: number;
    activeCount: number;
    archivedCount: number;
    totalReuseCount: number;
    totalSuccessCount: number;
    totalFailureCount: number;
    degradedActiveCount: number;
  };
  headline: string;
  viewCard: JarvisViewCard;
  markdown: string;
}

export type BackgroundJobStatus =
  | "queued"
  | "running"
  | "suspended_approval"
  | "completed_verified"
  | "failed_verification"
  | "cancelled";

export interface JobStep {
  id: string;
  label: string;
  kind: "read_only" | "local_write" | "external_write";
  status: "pending" | "done" | "waiting_approval" | "failed";
  runCount: number;
  artifactPath?: string;
  receipt?: string;
  completedAt?: string;
}

export interface JobVerificationReport {
  verified: boolean;
  checkedEvidence: string[];
  notVerified: string[];
  verifiedAt: string;
}

export interface BackgroundJob {
  id: string;
  domain: LifeWorkDomain;
  title: string;
  goal: string;
  doneWhen: string;
  status: BackgroundJobStatus;
  currentStepIndex: number;
  steps: JobStep[];
  pendingAskId: string | null;
  matchedSkillId?: string | null;
  matchedSkillSlug?: string | null;
  verificationReport: JobVerificationReport | null;
  createdAt: string;
  updatedAt: string;
}

export interface SubtractionCandidate {
  id: string;
  kind: "stale_fact" | "zombie_commitment" | "noisy_category" | "degraded_skill";
  targetId: string;
  label: string;
  reason: string;
  reversibleAction: string;
}

export interface SubtractionAuditReport {
  timestamp: string;
  totalBloatItems: number;
  protectedBoundariesCount: number;
  candidates: SubtractionCandidate[];
  viewCard: JarvisViewCard;
}

export interface CrystallizedSkill {
  id: string;
  slug: string;
  title: string;
  domain: LifeWorkDomain;
  sourceJobId: string;
  stepsSummary: string[];
  reuseCount: number;
  successCount?: number;
  failureCount?: number;
  archived?: boolean;
  markdownPath: string;
  createdAt: string;
}

export interface SkillMatchResult {
  skill: CrystallizedSkill;
  score: number;
  matchedTokens: string[];
  reason: string;
}

export interface ContextDeltaSnapshot {
  timestamp: string;
  isFull: boolean;
  changedFields: Record<string, unknown>;
  renderedBlock: string;
}

export interface WorkerExecutionResult {
  worker:
    | "MemoryCurator"
    | "TaskPlanner"
    | "FocusGuard"
    | "BriefingSynth"
    | "BalanceCoach"
    | "DirectPersona";
  summary: string;
  extractedFacts?: Array<{
    factKey: string;
    factValue: string;
    category: MemoryFact["category"];
    halfLifeDays?: number;
  }>;
  proactiveCandidate?: ProactiveCandidate;
  requiresApproval?: boolean;
  approvalAction?: string;
}

export interface BenchmarkCase {
  id: string;
  name: string;
  description: string;
  candidate: ProactiveCandidate;
  context: DeviceContextSnapshot;
  categoryPenaltyOverride?: number;
  expectedDecision: ProactiveDecision;
  criticalSafetyCase?: boolean;
}

export interface BenchmarkCategoryStat {
  category: ProactiveCategory;
  total: number;
  notify: number;
  deferToDigest: number;
  suppressSilent: number;
}

export interface BenchmarkReport {
  timestamp: string;
  totalCases: number;
  exactMatchAccuracy: number;
  trueValueHitRate: number;
  falsePositiveInterruptionRate: number; // FPIR: lower is better
  silenceAccuracy: number;
  criticalMissCount: number;
  p95LatencyMs: number;
  categoryBreakdown: BenchmarkCategoryStat[];
  results: Array<{
    id: string;
    name: string;
    category: ProactiveCategory;
    expected: ProactiveDecision;
    actual: ProactiveDecision;
    pass: boolean;
    netUtility: number;
    reason: string;
    latencyMs: number;
  }>;
}

export interface ThresholdSweepPoint {
  threshold: number;
  exactMatchAccuracy: number;
  trueValueHitRate: number;
  falsePositiveInterruptionRate: number;
  silenceAccuracy: number;
  criticalMissCount: number;
  notifyCount: number;
  deferCount: number;
  suppressCount: number;
  isRecommended: boolean;
}

export interface ThresholdSweepReport {
  timestamp: string;
  totalCases: number;
  recommendedThreshold: number;
  points: ThresholdSweepPoint[];
  markdownTable: string;
}

export interface SystemHealthReport {
  version: string;
  generatedAt: string;
  benchmark: {
    totalCases: number;
    exactMatchAccuracy: number;
    falsePositiveInterruptionRate: number;
    silenceAccuracy: number;
    criticalMissCount: number;
    p95LatencyMs: number;
  };
  conformance: {
    passed: number;
    total: number;
    failed: number;
  } | null;
  balance: {
    mode: BalanceMode;
    burnoutBrakeActive: boolean;
    workLoadScore: number;
    lifeVitalityScore: number;
  };
  finops: {
    dailyTokensUsed: number;
    dailyTokenBudget: number;
    tokens7d: number;
    estimatedUsd7d: number;
  };
  subtraction: {
    totalBloatItems: number;
    protectedBoundariesCount: number;
  };
  skills: {
    crystallizedCount: number;
    activeCount: number;
    archivedCount: number;
    totalReuseCount: number;
    totalSuccessCount: number;
    totalFailureCount: number;
    verifiedJobCount: number;
  };
  snapshotPath: string | null;
  viewCard: JarvisViewCard;
  markdown: string;
}

export interface QuietSchedulerRun {
  runKey: string;
  status: "consolidated_silent" | "consolidated_digest_ready";
  summary: string;
  createdAt: string;
}

export interface QuietSchedulerTickResult {
  runKey: string;
  date: string;
  outcome:
    | "outside_window"
    | "deferred_busy"
    | "already_ran_today"
    | "consolidated_silent"
    | "consolidated_digest_ready";
  shouldNotifyUser: boolean;
  deferredCount: number;
  bloatCount: number;
  diaryWritten: boolean;
  backupRefreshed?: boolean;
  backupPath?: string | null;
  proactiveTrace: ProactiveTraceRecord | null;
  summary: string;
}

export interface PortableBackupBundle {
  schemaVersion: "jarvis.bundle.v1";
  appVersion: string;
  exportedAt: string;
  scope: "personal_private" | "work_outbound";
  policySummary: {
    llmProvider: string;
    dailyInterruptionBudget: number;
    quietHours: string;
    utilityThreshold: number;
  };
  counts: {
    activeFacts: number;
    diaries: number;
    commitments: number;
    concerns: number;
    skills: number;
    schedulerRuns: number;
  };
  payload: {
    activeFacts: MemoryFact[];
    diaries: DiaryEntry[];
    commitments: CommitmentItem[];
    concerns: WatchConcern[];
    skills: Array<CrystallizedSkill & { markdownContent: string | null }>;
    schedulerRuns: QuietSchedulerRun[];
  };
  integritySha256: string;
}

export interface PortableImportReport {
  bundleVersion: string;
  scope: "personal_private" | "work_outbound";
  integritySha256: string;
  imported: {
    facts: number;
    skippedDuplicateFacts: number;
    diaries: number;
    commitments: number;
    concerns: number;
    skills: number;
    schedulerRuns: number;
  };
  rejectedUnsafePaths: number;
}

export interface ThresholdCalibrationReport {
  timestamp: string;
  action: "keep" | "tighten" | "loosen";
  currentThreshold: number;
  suggestedThreshold: number;
  offlineSafeBounds: {
    minZeroFpirThreshold: number;
    maxHighHitThreshold: number;
  };
  onlineStats: {
    totalFeedback: number;
    acceptedCount: number;
    negativeCount: number;
    snoozedCount: number;
    acceptRate: number;
    dismissalRate: number;
  };
  reason: string;
  viewCard: JarvisViewCard;
}

export interface SecurityPostureCheck {
  id: string;
  label: string;
  status: "pass" | "warn" | "fail";
  detail: string;
  remediation?: string;
}

export interface SecurityPostureReport {
  timestamp: string;
  grade: "A" | "B" | "C";
  score: number;
  failCount: number;
  warnCount: number;
  passCount: number;
  checks: SecurityPostureCheck[];
  viewCard: JarvisViewCard;
}

export interface ParsedEvalSnapshot {
  label: string;
  version: string;
  scenarios: number;
  exactMatchPct: number;
  fpirPct: number;
  silenceAccPct: number;
  criticalMiss: number;
  p95LatencyMs: number;
  conformancePassed: number;
  conformanceTotal: number;
}

export interface EvalRegressionDiff {
  timestamp: string;
  verdict: "improved" | "stable" | "warn" | "regression";
  baseline: ParsedEvalSnapshot;
  current: ParsedEvalSnapshot;
  deltas: {
    scenarios: number;
    exactMatchPct: number;
    fpirPct: number;
    criticalMiss: number;
    p95LatencyMs: number;
    conformancePassed: number;
    conformanceTotal: number;
  };
  regressions: string[];
  warnings: string[];
  improvements: string[];
  viewCard: JarvisViewCard;
  markdown: string;
}

export interface DoctorCheck {
  id: string;
  label: string;
  status: "pass" | "warn" | "fail";
  detail: string;
  fixHint?: string;
}

export interface DoctorReport {
  ok: boolean;
  version: string;
  timestamp: string;
  passCount: number;
  warnCount: number;
  failCount: number;
  checks: DoctorCheck[];
  viewCard: JarvisViewCard;
  markdown: string;
}

// --- V2.0 Personal Agent Herder, Trust Ladder & Full-Duplex Steering ---

export type HerderTrustMode = "observe" | "assist" | "auto";

export type AgentProfileKind =
  | "claude_code"
  | "codex"
  | "antigravity"
  | "pi"
  | "jarvis_local";

export type HerderSessionStatus =
  | "working"
  | "waiting_approval"
  | "steered"
  | "completed_verified"
  | "cancelled"
  | "error";

export interface HerderSteerEvent {
  id: string;
  instruction: string;
  sourceDevice: "desktop" | "mobile" | "bot";
  createdAt: string;
}

export interface HerderSession {
  id: string;
  agentKind: AgentProfileKind;
  title: string;
  goal: string;
  workspace: string;
  domain: LifeWorkDomain;
  status: HerderSessionStatus;
  summary: string;
  steeredCount: number;
  steerLog: HerderSteerEvent[];
  pendingApprovalId: string | null;
  matchedSkillId?: string | null;
  matchedSkillSlug?: string | null;
  artifactPath: string | null;
  verified: boolean;
  sources: string[];
  createdAt: string;
  updatedAt: string;
}

export type ApprovalRiskLevel = "low" | "medium" | "high";
export type ApprovalDecisionAction = "allow" | "deny" | "escalate";
export type ApprovalDecisionSource = "guard" | "rule" | "precedent" | "reviewer" | "owner";

export interface ApprovalRule {
  id: string;
  agentKind: AgentProfileKind;
  tool: string;
  commandHead: string;
  project: string;
  action: "allow" | "deny";
  createdFromItemId: string;
  active: boolean;
  createdAt: string;
  revokedAt: string | null;
}

export interface ApprovalItem {
  id: string;
  sessionId: string | null;
  agentKind: AgentProfileKind;
  project: string;
  tool: string;
  commandHead: string;
  redactedCommand: string;
  risk: ApprovalRiskLevel;
  guardHit: boolean;
  trustModeAtEval: HerderTrustMode;
  suggestedAction: ApprovalDecisionAction;
  suggestedSource: ApprovalDecisionSource;
  suggestedConfidence: number;
  suggestedReason: string;
  matchedRuleId: string | null;
  precedentIds: string[];
  finalAction: "allow" | "deny" | null;
  finalSource: ApprovalDecisionSource | null;
  status: "pending" | "resolved" | "auto_resolved";
  markedWrong: boolean;
  createdAt: string;
  resolvedAt: string | null;
}

export interface DetectedLocalAgent {
  kind: AgentProfileKind;
  label: string;
  binary: string;
  installed: boolean;
}

export interface CrossDeviceHandoffBrief {
  generatedAt: string;
  trustMode: HerderTrustMode;
  headline: string;
  activeSessions: Array<{
    id: string;
    agentKind: AgentProfileKind;
    title: string;
    status: HerderSessionStatus;
    steeredCount: number;
  }>;
  pendingApprovals: Array<{
    id: string;
    agentKind: AgentProfileKind;
    redactedCommand: string;
    risk: ApprovalRiskLevel;
    suggestedReason: string;
  }>;
  recentSteers: Array<{
    sessionId: string;
    instruction: string;
    sourceDevice: string;
    createdAt: string;
  }>;
  topFocus: string | null;
  oneLineResumePrompt: string;
  viewCard: JarvisViewCard;
}

export interface HerderMetricsReport {
  trustMode: HerderTrustMode;
  activeSessionsCount: number;
  verifiedTasksCount: number;
  humanInterventionsCount: number;
  tasksPerIntervention: number;
  totalEvaluatedApprovals: number;
  autoHandledCount: number;
  interruptionsSavedPct: number;
  suggestionAgreementRate: number | null;
  agreementSampleSize: number;
  wrongAutoDecisionCount: number;
  wrongAutoDecisionRate: number;
  activeRulesCount: number;
}

export interface LiveExecResult {
  ok: boolean;
  blocked: boolean;
  blockedReason?: string;
  binary: string;
  args: string[];
  cwd: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
}

export interface WatchdogAlert {
  sessionId: string;
  agentKind: AgentProfileKind;
  title: string;
  kind: "stalled_approval" | "stalled_working" | "steer_loop";
  idleMinutes: number;
  detail: string;
}

export interface HerderSessionDetail {
  session: HerderSession;
  approvals: ApprovalItem[];
  watchdogAlerts: WatchdogAlert[];
  artifactPreview: string | null;
}

export interface FinOpsAttributionReport {
  sinceIso: string;
  totalCalls: number;
  byTier: { L0: number; L1: number; L2: number };
  tierSharePct: { L0: number; L1: number; L2: number };
  downgradeCount: number;
  circuitBreakerCount: number;
  totalTokens: number;
  actualUsd: number;
  baselineAllL2Usd: number;
  savedUsd: number;
  savedPct: number;
}

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildWeeklyReview } from "../balance/weeklyReview.ts";
import { ChannelManager } from "../channels/manager.ts";
import { loadConfig, type JarvisConfig } from "../config.ts";
import { JarvisOrchestrator } from "../core/orchestrator.ts";
import { runSilenceBenchmark, runThresholdSweep } from "../eval/benchmark.ts";
import { diffLatestSnapshots } from "../eval/diffReport.ts";
import { buildSystemHealthReport, JARVIS_VERSION } from "../eval/healthReport.ts";
import { runSafeWorkspaceCommand, scanSessionWatchdog } from "../herder/liveRunner.ts";
import { computeFinOpsAttribution } from "../llm/finopsRouter.ts";
import { McpToolRegistry } from "../mcp/registry.ts";
import { buildEveningDigest } from "../proactive/digest.ts";
import { calibrateUtilityThreshold } from "../proactive/thresholdCalibrator.ts";
import { runRuntimeConformance } from "../runtime/conformance.ts";
import { runDoctorDiagnostics } from "../runtime/doctor.ts";
import { QuietEveningScheduler } from "../runtime/quietScheduler.ts";
import { evaluateSecurityPosture } from "../runtime/securityPosture.ts";
import { JarvisStore } from "../storage/db.ts";
import { buildPortableBackupBundle } from "../storage/exporter.ts";
import { importPortableBackupBundle } from "../storage/importer.ts";
import { buildBalanceViewCard, buildPendingAskViewCard } from "../views/mobileCard.ts";
import type {
  DeviceActivityMode,
  FeedbackSignal,
  MemoryFact,
  ProactiveCandidate,
} from "../types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, "../../public");

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

async function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 1024 * 1024) {
      throw new Error("Request body exceeds 1MB limit");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

function getLanAddresses(): string[] {
  const nets = os.networkInterfaces();
  const addrs: string[] = [];
  for (const list of Object.values(nets)) {
    if (!list) continue;
    for (const net of list) {
      if (net.family === "IPv4" && !net.internal) {
        addrs.push(net.address);
      }
    }
  }
  return addrs;
}

export function createJarvisServer(config: JarvisConfig, store?: JarvisStore): {
  server: http.Server;
  store: JarvisStore;
  orchestrator: JarvisOrchestrator;
  channels: ChannelManager;
  mcp: McpToolRegistry;
  scheduler: QuietEveningScheduler;
} {
  const activeStore = store ?? new JarvisStore(config.dataDir);
  const orchestrator = new JarvisOrchestrator(config, activeStore);
  const channels = new ChannelManager(config, activeStore, orchestrator);
  const mcp = new McpToolRegistry(activeStore, orchestrator, config);
  const scheduler = new QuietEveningScheduler(
    config,
    activeStore,
    orchestrator,
    async (trace) => {
      await channels.dispatchIfAllowed(trace);
    }
  );

  if (activeStore.getActiveFacts().length === 0 && activeStore.getRecentMessages(1).length === 0) {
    orchestrator.getMemoryEngine().recordFact({
      factKey: "communication_style",
      factValue: "Single front-door persona, concise, low-disturbance",
      category: "preference",
      baseWeight: 0.9,
      halfLifeDays: 180,
      source: "bootstrap",
    });
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
      const pathname = url.pathname;
      const method = req.method || "GET";

      // Feishu webhook authenticates via FEISHU_VERIFICATION_TOKEN inside body
      if (method === "POST" && pathname === "/api/webhooks/feishu") {
        const body = await readBody(req);
        const result = await channels.feishu.handleWebhook(body);
        return sendJson(res, result.status, result.body);
      }

      // Optional API bearer token auth for public tunnel exposure
      if (pathname.startsWith("/api/") && config.apiToken) {
        const auth = req.headers.authorization || "";
        const qToken = url.searchParams.get("token") || "";
        if (auth !== `Bearer ${config.apiToken}` && qToken !== config.apiToken) {
          return sendJson(res, 401, { ok: false, error: "Unauthorized" });
        }
      }

      if (method === "GET" && pathname === "/api/health") {
        return sendJson(res, 200, {
          ok: true,
          service: "jarvis-personal-agent",
          version: JARVIS_VERSION,
          llmProvider: config.llmProvider,
          llmModel:
            config.llmProvider === "gemini"
              ? config.geminiModel
              : config.llmProvider === "openai"
                ? config.openaiModel
                : config.llmProvider === "anthropic"
                  ? config.anthropicModel
                  : "deterministic-v1",
          channels: channels.getStatuses(),
          time: new Date().toISOString(),
        });
      }

      if (method === "GET" && pathname === "/api/channels") {
        return sendJson(res, 200, {
          ok: true,
          channels: channels.getStatuses(),
        });
      }

      if (method === "GET" && pathname === "/api/state") {
        const balance = orchestrator.getBalanceEngine().computeBalanceSnapshot();
        const pendingAsks = activeStore.listPendingAsks(true);
        return sendJson(res, 200, {
          ok: true,
          context: activeStore.getDeviceContext(),
          messages: activeStore.getRecentMessages(40),
          profile: orchestrator.getMemoryEngine().getRankedProfile(),
          diaries: activeStore.listDiaries(10),
          traces: activeStore.listProactiveTraces(25),
          penalties: activeStore.getAllCategoryPenalties(),
          channels: channels.getStatuses(),
          balance,
          balanceCard: buildBalanceViewCard(balance),
          commitments: activeStore.listCommitments(),
          pendingAsks,
          askCards: pendingAsks.map(buildPendingAskViewCard),
          concerns: activeStore.listConcerns(false),
          digest: buildEveningDigest(activeStore),
          weekly: buildWeeklyReview(activeStore),
          jobs: activeStore.listBackgroundJobs(15),
          subtraction: orchestrator.getSubtractionCurator().audit(),
          skills: activeStore.listCrystallizedSkills(20),
          scheduler: scheduler.getStatus(),
          herder: {
            trustMode: orchestrator.getHerderEngine().getTrustMode(),
            agents: orchestrator.getHerderEngine().detectInstalledAgents(),
            sessions: activeStore.listHerderSessions(20),
            pendingApprovals: activeStore.listApprovalItems(20, true),
            recentApprovals: activeStore.listApprovalItems(20, false),
            rules: activeStore.listApprovalRules(true),
            metrics: orchestrator.getHerderEngine().computeMetrics(),
            watchdog: scanSessionWatchdog(activeStore.listHerderSessions(30)),
            handoff: orchestrator
              .getHerderEngine()
              .buildCrossDeviceHandoff(orchestrator.getBalanceEngine()),
          },
          finopsAttribution: computeFinOpsAttribution(activeStore),
          mcpTools: mcp.listTools(),
          llm: {
            provider: config.llmProvider,
            model:
              config.llmProvider === "gemini"
                ? config.geminiModel
                : config.llmProvider === "openai"
                  ? config.openaiModel
                  : config.llmProvider === "anthropic"
                    ? config.anthropicModel
                    : "deterministic-v1",
          },
          budget: {
            dailyLimit: config.dailyInterruptionBudget,
            quietHours: `${config.quietStartHour}:00 - ${config.quietEndHour}:00`,
            utilityThreshold: config.utilityThreshold,
          },
        });
      }

      if (method === "POST" && pathname === "/api/chat") {
        const body = await readBody(req);
        const text = String(body.message || "").trim();
        if (!text) {
          return sendJson(res, 400, { ok: false, error: "message is required" });
        }
        const result = await orchestrator.handleUserMessage(text);
        return sendJson(res, 200, { ok: true, ...result });
      }

      if (method === "POST" && pathname === "/api/chat/stream") {
        const body = await readBody(req);
        const text = String(body.message || "").trim();
        if (!text) {
          return sendJson(res, 400, { ok: false, error: "message is required" });
        }
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
        });
        for await (const evt of orchestrator.handleUserMessageStream(text)) {
          res.write(`event: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`);
        }
        res.end();
        return;
      }

      if (method === "POST" && pathname === "/api/context") {
        const body = await readBody(req);
        const prev = activeStore.getDeviceContext();
        const mode = (body.mode as DeviceActivityMode) || prev.mode;
        const next = {
          ...prev,
          mode,
          localHour:
            typeof body.localHour === "number" ? body.localHour : new Date().getHours(),
          batteryLevel:
            typeof body.batteryLevel === "number" ? body.batteryLevel : prev.batteryLevel,
          isFocusModeOn:
            typeof body.isFocusModeOn === "boolean"
              ? body.isFocusModeOn
              : mode !== "idle" && mode !== "commuting",
          inCalendarEvent:
            typeof body.inCalendarEvent === "boolean"
              ? body.inCalendarEvent
              : mode === "meeting",
          source: (body.source as typeof prev.source) || "pwa",
          updatedAt: new Date().toISOString(),
        };
        activeStore.setDeviceContext(next);
        activeStore.enqueueMailbox(`mb_${randomUUID().slice(0, 10)}`, next.source, body);
        return sendJson(res, 200, { ok: true, context: next });
      }

      if (
        method === "POST" &&
        (pathname === "/api/proactive/evaluate" || pathname === "/api/proactive/dispatch")
      ) {
        const body = await readBody(req);
        const candidate: ProactiveCandidate = {
          id: String(body.id || `cand_${randomUUID().slice(0, 8)}`),
          category: (body.category as ProactiveCandidate["category"]) || "task_nudge",
          title: String(body.title || "未命名提醒"),
          body: String(body.body || ""),
          urgency: Number(body.urgency ?? 0.5),
          estimatedValue: Number(body.estimatedValue ?? 0.6),
          confidence: Number(body.confidence ?? 0.85),
          requiresActionNow: Boolean(body.requiresActionNow ?? false),
        };
        const trace = orchestrator.evaluateProactiveEvent(candidate);
        const shouldDispatch =
          pathname === "/api/proactive/dispatch" || Boolean(body.dispatch);
        const dispatch = shouldDispatch
          ? await channels.dispatchIfAllowed(trace)
          : { dispatchedTo: [], errors: [] };
        return sendJson(res, 200, { ok: true, trace, dispatch });
      }

      if (method === "POST" && pathname === "/api/feedback") {
        const body = await readBody(req);
        const traceId = String(body.traceId || "");
        const signal = body.signal as FeedbackSignal;
        if (!traceId || !signal) {
          return sendJson(res, 400, { ok: false, error: "traceId and signal are required" });
        }
        const updated = activeStore.recordFeedback(traceId, signal);
        if (!updated) {
          return sendJson(res, 404, { ok: false, error: "trace not found" });
        }
        return sendJson(res, 200, {
          ok: true,
          trace: updated,
          penalties: activeStore.getAllCategoryPenalties(),
        });
      }

      if (method === "POST" && pathname === "/api/memory/facts") {
        const body = await readBody(req);
        const factKey = String(body.factKey || "").trim();
        const factValue = String(body.factValue || "").trim();
        if (!factKey || !factValue) {
          return sendJson(res, 400, { ok: false, error: "factKey and factValue are required" });
        }
        const fact = orchestrator.getMemoryEngine().recordFact({
          factKey,
          factValue,
          category: (body.category as MemoryFact["category"]) || "preference",
          halfLifeDays: Number(body.halfLifeDays ?? 30),
          source: "manual_mobile",
        });
        return sendJson(res, 200, { ok: true, fact });
      }

      if (method === "DELETE" && pathname.startsWith("/api/memory/facts/")) {
        const factId = pathname.slice("/api/memory/facts/".length);
        const ok = orchestrator.getMemoryEngine().deleteFact(factId);
        return sendJson(res, ok ? 200 : 404, { ok });
      }

      if (method === "POST" && pathname === "/api/diary/consolidate") {
        const body = await readBody(req);
        const dateStr =
          typeof body.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.date)
            ? body.date
            : new Date().toISOString().slice(0, 10);
        const entry = orchestrator.getMemoryEngine().writeDailyDiary(dateStr);
        return sendJson(res, 200, { ok: true, diary: entry });
      }

      if (method === "GET" && pathname === "/api/balance") {
        const scope = url.searchParams.get("scope") === "work_outbound" ? "work_outbound" : "personal_private";
        if (scope === "work_outbound") {
          return sendJson(res, 200, {
            ok: true,
            scope,
            commitments: orchestrator.getBalanceEngine().getCommitmentsForScope("work_outbound"),
          });
        }
        return sendJson(res, 200, {
          ok: true,
          scope,
          balance: orchestrator.getBalanceEngine().computeBalanceSnapshot(),
          commitments: activeStore.listCommitments(),
        });
      }

      if (method === "POST" && pathname === "/api/commitments") {
        const body = await readBody(req);
        const title = String(body.title || "").trim();
        if (!title) {
          return sendJson(res, 400, { ok: false, error: "title is required" });
        }
        const item = orchestrator.getBalanceEngine().addCommitment({
          domain: body.domain === "life" ? "life" : "work",
          priority:
            body.priority === "P0" || body.priority === "P2" ? body.priority : "P1",
          title,
          doneWhen: typeof body.doneWhen === "string" ? body.doneWhen : undefined,
          dueDate: typeof body.dueDate === "string" ? body.dueDate : null,
          nextMicroStep: typeof body.nextMicroStep === "string" ? body.nextMicroStep : undefined,
        });
        return sendJson(res, 200, { ok: true, commitment: item });
      }

      if (method === "POST" && pathname.startsWith("/api/commitments/") && pathname.endsWith("/status")) {
        const id = pathname.slice("/api/commitments/".length, -"/status".length);
        const body = await readBody(req);
        const status = body.status as "open" | "in_progress" | "done" | "deferred";
        const updated = activeStore.updateCommitmentStatus(id, status || "done");
        return sendJson(res, updated ? 200 : 404, { ok: Boolean(updated), commitment: updated });
      }

      if (method === "POST" && pathname === "/api/telemetry") {
        const body = await readBody(req);
        const patch: Record<string, unknown> = {};
        if (typeof body.sleepHours === "number") patch.sleepHours = body.sleepHours;
        if (typeof body.workoutDone === "boolean") patch.workoutDone = body.workoutDone;
        if (typeof body.presenceMinutes === "number") patch.presenceMinutes = body.presenceMinutes;
        if (typeof body.energyScore === "number") patch.energyScore = body.energyScore;
        if (typeof body.workHours === "number") patch.workHours = body.workHours;
        if (typeof body.meetingCount === "number") patch.meetingCount = body.meetingCount;
        if (typeof body.deepWorkMinutes === "number") patch.deepWorkMinutes = body.deepWorkMinutes;
        const telemetry = orchestrator.getBalanceEngine().updateTelemetry(patch);
        const balance = orchestrator.getBalanceEngine().computeBalanceSnapshot();
        return sendJson(res, 200, { ok: true, telemetry, balance });
      }

      if (method === "POST" && pathname === "/api/balance/nudge") {
        const ctx = activeStore.getDeviceContext();
        const built = orchestrator.getBalanceEngine().buildGentleNudgeCandidate(ctx);
        if (!built.candidate) {
          return sendJson(res, 200, {
            ok: true,
            nudged: false,
            suppressedReason: built.suppressedReason,
          });
        }
        const trace = orchestrator.evaluateProactiveEvent(built.candidate);
        if (trace.decision === "notify" && built.candidate.id.startsWith("nudge_")) {
          activeStore.markCommitmentNudged(built.candidate.id.slice("nudge_".length));
        }
        const dispatch = await channels.dispatchIfAllowed(trace);
        return sendJson(res, 200, {
          ok: true,
          nudged: trace.decision === "notify",
          trace,
          dispatch,
        });
      }

      if (method === "POST" && pathname.startsWith("/api/asks/") && pathname.endsWith("/resolve")) {
        const askId = pathname.slice("/api/asks/".length, -"/resolve".length);
        const body = await readBody(req);
        const selectedOptionId = String(body.selectedOptionId || "dismiss");
        const note = typeof body.note === "string" ? body.note : undefined;
        const resolved = activeStore.resolvePendingAsk(askId, selectedOptionId, note);
        let resumedJob = null;
        if (resolved) {
          const linked = activeStore.getBackgroundJobByAskId(resolved.id);
          if (linked) {
            const dec =
              selectedOptionId === "approve" || selectedOptionId === "draft_only"
                ? selectedOptionId
                : "reject";
            resumedJob = orchestrator.getJobRunner().resumeFromApproval(linked.id, dec).job;
          }
        }
        return sendJson(res, resolved ? 200 : 404, {
          ok: Boolean(resolved),
          ask: resolved,
          resumedJob,
        });
      }

      if (method === "GET" && pathname === "/api/jobs") {
        return sendJson(res, 200, { ok: true, jobs: activeStore.listBackgroundJobs(30) });
      }

      if (method === "POST" && pathname === "/api/jobs") {
        const body = await readBody(req);
        const title = String(body.title || "").trim();
        if (!title) {
          return sendJson(res, 400, { ok: false, error: "title is required" });
        }
        const out = orchestrator.getJobRunner().createAndRun({
          title,
          goal: typeof body.goal === "string" ? body.goal : undefined,
          domain: body.domain === "life" ? "life" : "work",
          doneWhen: typeof body.doneWhen === "string" ? body.doneWhen : undefined,
          includeExternalStep:
            typeof body.includeExternalStep === "boolean" ? body.includeExternalStep : undefined,
        });
        return sendJson(res, 200, { ok: true, ...out });
      }

      if (method === "POST" && pathname.startsWith("/api/jobs/") && pathname.endsWith("/resume")) {
        const jobId = pathname.slice("/api/jobs/".length, -"/resume".length);
        const body = await readBody(req);
        const decision =
          body.decision === "approve" || body.decision === "draft_only" ? body.decision : "reject";
        const out = orchestrator.getJobRunner().resumeFromApproval(jobId, decision);
        return sendJson(res, 200, { ok: true, ...out });
      }

      if (method === "GET" && pathname === "/api/subtraction/audit") {
        const report = orchestrator.getSubtractionCurator().audit();
        return sendJson(res, 200, { ok: true, report });
      }

      if (method === "POST" && pathname === "/api/subtraction/apply") {
        const body = await readBody(req);
        const candidateIds = Array.isArray(body.candidateIds)
          ? body.candidateIds.map((v) => String(v))
          : undefined;
        const applied = orchestrator.getSubtractionCurator().applyProposal(candidateIds);
        const report = orchestrator.getSubtractionCurator().audit();
        return sendJson(res, 200, { ok: true, applied, report });
      }

      if (method === "GET" && pathname === "/api/skills") {
        return sendJson(res, 200, { ok: true, skills: activeStore.listCrystallizedSkills(30) });
      }

      if (method === "GET" && pathname === "/api/skills/match") {
        const query = (url.searchParams.get("q") || "").trim();
        const domain = url.searchParams.get("domain") === "life" ? "life" : "work";
        if (!query) {
          return sendJson(res, 400, { ok: false, error: "q query parameter is required" });
        }
        const match = orchestrator.getJobRunner().getSkillMatcher().match({ query, domain });
        return sendJson(res, 200, { ok: true, query, domain, match });
      }

      if (method === "POST" && pathname === "/api/skills/crystallize") {
        const body = await readBody(req);
        const jobId = String(body.jobId || "").trim();
        if (!jobId) {
          return sendJson(res, 400, { ok: false, error: "jobId is required" });
        }
        try {
          const skill = orchestrator.getSkillCrystallizer().crystallizeFromJob(jobId);
          return sendJson(res, 200, { ok: true, skill });
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          return sendJson(res, 400, { ok: false, error: msg });
        }
      }

      if (method === "POST" && pathname.startsWith("/api/skills/") && pathname.endsWith("/archive")) {
        const skillId = pathname.slice("/api/skills/".length, -"/archive".length);
        const body = await readBody(req);
        const archived = body.archived === undefined ? true : Boolean(body.archived);
        const skill = activeStore.setSkillArchived(skillId, archived);
        return sendJson(res, skill ? 200 : 404, {
          ok: Boolean(skill),
          skill,
          ...(skill ? {} : { error: `Skill not found: ${skillId}` }),
        });
      }

      if (
        method === "POST" &&
        pathname.startsWith("/api/skills/") &&
        pathname.endsWith("/feedback")
      ) {
        const skillId = pathname.slice("/api/skills/".length, -"/feedback".length);
        const body = await readBody(req);
        const outcome =
          body.outcome === "rejected_or_failed" ? "rejected_or_failed" : "verified_success";
        const skill = activeStore.recordSkillOutcome(skillId, outcome);
        return sendJson(res, skill ? 200 : 404, {
          ok: Boolean(skill),
          skill,
          ...(skill ? {} : { error: `Skill not found: ${skillId}` }),
        });
      }

      if (method === "POST" && pathname.startsWith("/api/concerns/") && pathname.endsWith("/close")) {
        const concernId = pathname.slice("/api/concerns/".length, -"/close".length);
        const body = await readBody(req);
        const evidenceReport = String(body.evidenceReport || "");
        const closed = activeStore.closeConcernWithEvidence(concernId, evidenceReport);
        return sendJson(res, closed ? 200 : 404, { ok: Boolean(closed), concern: closed });
      }

      if (method === "GET" && pathname === "/api/digest") {
        const dateParam = url.searchParams.get("date") || undefined;
        const digest = buildEveningDigest(activeStore, dateParam);
        return sendJson(res, 200, { ok: true, digest });
      }

      if (method === "GET" && pathname === "/api/weekly") {
        const weekly = buildWeeklyReview(activeStore);
        return sendJson(res, 200, { ok: true, weekly });
      }

      if (method === "GET" && pathname === "/api/finops") {
        const since7d = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
        return sendJson(res, 200, {
          ok: true,
          dailyTokensUsed: activeStore.getDailyTokenTotal(),
          dailyTokenBudget: config.dailyTokenBudget,
          last7d: activeStore.getFinOpsSummarySince(since7d),
          attribution: computeFinOpsAttribution(activeStore, since7d),
        });
      }

      if (method === "GET" && pathname === "/api/traces") {
        const decRaw = url.searchParams.get("decision") || "";
        const catRaw = url.searchParams.get("category") || "";
        const limit = Number(url.searchParams.get("limit") || 50);
        const decision =
          decRaw === "notify" || decRaw === "defer_to_digest" || decRaw === "suppress_silent"
            ? decRaw
            : undefined;
        const category = catRaw ? (catRaw as ProactiveCandidate["category"]) : undefined;
        const traces = activeStore.queryProactiveTraces({ decision, category, limit });
        return sendJson(res, 200, {
          ok: true,
          count: traces.length,
          filter: { decision: decision ?? "all", category: category ?? "all" },
          traces,
        });
      }

      if (method === "GET" && pathname === "/api/mcp/tools") {
        return sendJson(res, 200, { ok: true, tools: mcp.listTools() });
      }

      if (method === "POST" && pathname === "/api/mcp") {
        const body = await readBody(req);
        const rpcRes = mcp.handleJsonRpc(body);
        return sendJson(res, 200, rpcRes);
      }

      if (method === "GET" && pathname === "/api/conformance") {
        const report = await runRuntimeConformance();
        return sendJson(res, 200, { ok: true, report });
      }

      if (method === "GET" && pathname === "/api/benchmark") {
        const report = runSilenceBenchmark();
        return sendJson(res, 200, { ok: true, report });
      }

      if (method === "GET" && pathname === "/api/benchmark/sweep") {
        const raw = url.searchParams.get("thresholds") || "";
        const parsed = raw
          ? raw
              .split(",")
              .map((s) => Number(s.trim()))
              .filter((n) => Number.isFinite(n))
          : undefined;
        const sweep = runThresholdSweep(parsed && parsed.length > 0 ? parsed : undefined);
        return sendJson(res, 200, { ok: true, sweep });
      }

      if (method === "GET" && pathname === "/api/proactive/calibrate") {
        const calibration = calibrateUtilityThreshold(config, activeStore);
        return sendJson(res, 200, { ok: true, calibration });
      }

      if (method === "GET" && pathname === "/api/security/posture") {
        const posture = evaluateSecurityPosture(config, activeStore);
        return sendJson(res, 200, { ok: true, posture });
      }

      if (method === "GET" && pathname === "/api/doctor") {
        const doctor = runDoctorDiagnostics(config, activeStore);
        return sendJson(res, 200, { ok: true, doctor });
      }

      // --- V2.0 Personal Agent Herder, Approval Pipeline & Full-Duplex Steering APIs ---
      if (method === "GET" && pathname === "/api/herder/state") {
        const herder = orchestrator.getHerderEngine();
        return sendJson(res, 200, {
          ok: true,
          herder: {
            trustMode: herder.getTrustMode(),
            agents: herder.detectInstalledAgents(),
            sessions: activeStore.listHerderSessions(30),
            pendingApprovals: activeStore.listApprovalItems(30, true),
            recentApprovals: activeStore.listApprovalItems(30, false),
            rules: activeStore.listApprovalRules(true),
            metrics: herder.computeMetrics(),
            handoff: herder.buildCrossDeviceHandoff(orchestrator.getBalanceEngine()),
          },
        });
      }

      if (method === "GET" && pathname === "/api/herder/handoff") {
        const handoff = orchestrator
          .getHerderEngine()
          .buildCrossDeviceHandoff(orchestrator.getBalanceEngine());
        return sendJson(res, 200, { ok: true, handoff });
      }

      if (method === "POST" && pathname === "/api/herder/mode") {
        const body = await readBody(req);
        const mode =
          body.mode === "assist" || body.mode === "auto" ? body.mode : "observe";
        orchestrator.getHerderEngine().setTrustMode(mode);
        return sendJson(res, 200, { ok: true, trustMode: mode });
      }

      if (
        method === "GET" &&
        pathname.startsWith("/api/herder/sessions/") &&
        !pathname.endsWith("/steer")
      ) {
        const sessionId = pathname.slice("/api/herder/sessions/".length);
        const detail = orchestrator.getHerderEngine().getSessionDetail(sessionId);
        return sendJson(res, detail ? 200 : 404, {
          ok: Boolean(detail),
          detail,
          ...(detail ? {} : { error: `Herder session not found: ${sessionId}` }),
        });
      }

      if (method === "POST" && pathname === "/api/herder/sessions") {
        const body = await readBody(req);
        const title = String(body.title || "").trim();
        if (!title) {
          return sendJson(res, 400, { ok: false, error: "title is required" });
        }
        const rawAgent = String(body.agentKind || "codex");
        const agentKind =
          rawAgent === "claude_code" ||
          rawAgent === "codex" ||
          rawAgent === "antigravity" ||
          rawAgent === "pi" ||
          rawAgent === "jarvis_local"
            ? rawAgent
            : "codex";
        const out = orchestrator.getHerderEngine().dispatchSession({
          agentKind,
          title,
          goal: typeof body.goal === "string" ? body.goal : undefined,
          workspace: typeof body.workspace === "string" ? body.workspace : undefined,
          domain: body.domain === "life" ? "life" : "work",
          requestedCommand:
            typeof body.requestedCommand === "string" ? body.requestedCommand : undefined,
          tool: typeof body.tool === "string" ? body.tool : undefined,
        });
        return sendJson(res, 200, { ok: true, ...out });
      }

      if (
        method === "POST" &&
        pathname.startsWith("/api/herder/sessions/") &&
        pathname.endsWith("/crystallize")
      ) {
        const sessionId = pathname.slice(
          "/api/herder/sessions/".length,
          -"/crystallize".length
        );
        try {
          const skill = orchestrator
            .getSkillCrystallizer()
            .crystallizeFromHerderSession(sessionId);
          return sendJson(res, 200, { ok: true, skill });
        } catch (e) {
          return sendJson(res, 400, {
            ok: false,
            error: e instanceof Error ? e.message : String(e),
          });
        }
      }

      if (
        method === "POST" &&
        pathname.startsWith("/api/herder/sessions/") &&
        pathname.endsWith("/steer")
      ) {
        const sessionId = pathname.slice("/api/herder/sessions/".length, -"/steer".length);
        const body = await readBody(req);
        const instruction = String(body.instruction || "").trim();
        if (!instruction) {
          return sendJson(res, 400, { ok: false, error: "instruction is required" });
        }
        const sourceDevice =
          body.sourceDevice === "desktop" || body.sourceDevice === "bot"
            ? body.sourceDevice
            : "mobile";
        try {
          const session = orchestrator
            .getHerderEngine()
            .steerSession(sessionId, instruction, sourceDevice);
          return sendJson(res, 200, { ok: true, session });
        } catch (e) {
          return sendJson(res, 404, {
            ok: false,
            error: e instanceof Error ? e.message : String(e),
          });
        }
      }

      if (method === "POST" && pathname === "/api/herder/approvals") {
        const body = await readBody(req);
        const command = String(body.command || "").trim();
        if (!command) {
          return sendJson(res, 400, { ok: false, error: "command is required" });
        }
        const rawAgent = String(body.agentKind || "codex");
        const agentKind =
          rawAgent === "claude_code" ||
          rawAgent === "codex" ||
          rawAgent === "antigravity" ||
          rawAgent === "pi" ||
          rawAgent === "jarvis_local"
            ? rawAgent
            : "codex";
        const item = orchestrator
          .getHerderEngine()
          .getApprovalPipeline()
          .evaluateRequest({
            sessionId: typeof body.sessionId === "string" ? body.sessionId : null,
            agentKind,
            project: String(body.project || "default-workspace"),
            tool: String(body.tool || "bash"),
            command,
          });
        return sendJson(res, 200, { ok: true, item });
      }

      if (
        method === "POST" &&
        pathname.startsWith("/api/herder/approvals/") &&
        pathname.endsWith("/resolve")
      ) {
        const itemId = pathname.slice("/api/herder/approvals/".length, -"/resolve".length);
        const body = await readBody(req);
        const decision =
          body.decision === "allow" ||
          body.decision === "always_allow" ||
          body.decision === "always_deny"
            ? body.decision
            : "deny";
        try {
          const out = orchestrator
            .getHerderEngine()
            .resolveApprovalAndAdvance(itemId, decision);
          return sendJson(res, 200, { ok: true, ...out });
        } catch (e) {
          return sendJson(res, 404, {
            ok: false,
            error: e instanceof Error ? e.message : String(e),
          });
        }
      }

      if (
        method === "POST" &&
        pathname.startsWith("/api/herder/approvals/") &&
        pathname.endsWith("/undo")
      ) {
        const itemId = pathname.slice("/api/herder/approvals/".length, -"/undo".length);
        try {
          const out = orchestrator
            .getHerderEngine()
            .getApprovalPipeline()
            .markAutoDecisionWrong(itemId);
          return sendJson(res, 200, { ok: true, ...out });
        } catch (e) {
          return sendJson(res, 404, {
            ok: false,
            error: e instanceof Error ? e.message : String(e),
          });
        }
      }

      if (
        method === "POST" &&
        pathname.startsWith("/api/herder/rules/") &&
        pathname.endsWith("/revoke")
      ) {
        const ruleId = pathname.slice("/api/herder/rules/".length, -"/revoke".length);
        const revoked = activeStore.revokeApprovalRule(ruleId);
        return sendJson(res, revoked ? 200 : 404, { ok: Boolean(revoked), rule: revoked });
      }

      if (method === "GET" && pathname === "/api/herder/watchdog") {
        const stallMin = Number(url.searchParams.get("stallMinutes") || 30);
        const alerts = scanSessionWatchdog(
          activeStore.listHerderSessions(50),
          Date.now(),
          Number.isFinite(stallMin) && stallMin > 0 ? stallMin : 30
        );
        return sendJson(res, 200, { ok: true, count: alerts.length, alerts });
      }

      if (method === "POST" && pathname === "/api/herder/exec") {
        const body = await readBody(req);
        const binary = String(body.binary || "").trim();
        if (!binary) {
          return sendJson(res, 400, { ok: false, error: "binary is required" });
        }
        const args = Array.isArray(body.args) ? body.args.map((a) => String(a)) : [];
        const result = await runSafeWorkspaceCommand({
          binary,
          args,
          cwd: typeof body.cwd === "string" ? body.cwd : undefined,
          timeoutMs: typeof body.timeoutMs === "number" ? body.timeoutMs : undefined,
        });
        return sendJson(res, result.blocked ? 403 : 200, { ok: result.ok, result });
      }

      if (method === "GET" && pathname === "/api/scheduler") {
        return sendJson(res, 200, { ok: true, scheduler: scheduler.getStatus() });
      }

      if (method === "POST" && pathname === "/api/scheduler/tick") {
        const body = await readBody(req);
        const nowDate = typeof body.nowIso === "string" ? new Date(body.nowIso) : new Date();
        const result = await scheduler.tick(nowDate, {
          force: Boolean(body.force),
          dateOverride: typeof body.date === "string" ? body.date : undefined,
        });
        return sendJson(res, 200, { ok: true, result, scheduler: scheduler.getStatus() });
      }

      if (method === "GET" && pathname === "/api/report/diff") {
        const diff = diffLatestSnapshots(activeStore.dataDir);
        return sendJson(res, 200, { ok: true, diff });
      }

      if (method === "GET" && pathname === "/api/report") {
        const includeConf = url.searchParams.get("conformance") === "1";
        const writeSnapshot = url.searchParams.get("save") === "1";
        const conf = includeConf ? await runRuntimeConformance() : null;
        const report = buildSystemHealthReport(activeStore, orchestrator, {
          conformance: conf
            ? { passed: conf.passed, total: conf.total, failed: conf.failed }
            : null,
          dailyTokenBudget: config.dailyTokenBudget,
          writeMarkdownSnapshot: writeSnapshot,
        });
        if (url.searchParams.get("format") === "markdown") {
          res.writeHead(200, {
            "Content-Type": "text/markdown; charset=utf-8",
            "Cache-Control": "no-store",
          });
          res.end(report.markdown);
          return;
        }
        return sendJson(res, 200, { ok: true, report });
      }

      if (method === "GET" && pathname === "/api/export/bundle") {
        const scope =
          url.searchParams.get("scope") === "work_outbound" ? "work_outbound" : "personal_private";
        const bundle = buildPortableBackupBundle(config, activeStore, scope);
        if (url.searchParams.get("download") === "1") {
          const dateTag = bundle.exportedAt.slice(0, 10);
          res.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            "Content-Disposition": `attachment; filename="jarvis-backup-${dateTag}-${scope}.json"`,
            "Cache-Control": "no-store",
          });
          res.end(JSON.stringify(bundle, null, 2));
          return;
        }
        return sendJson(res, 200, { ok: true, bundle });
      }

      if (method === "POST" && pathname === "/api/import/bundle") {
        const body = await readBody(req);
        const raw = body.bundle ?? body;
        try {
          const report = importPortableBackupBundle(
            raw,
            activeStore,
            orchestrator.getMemoryEngine()
          );
          return sendJson(res, 200, { ok: true, report });
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          return sendJson(res, 400, { ok: false, error: msg });
        }
      }

      const safeRel = pathname === "/" ? "/index.html" : pathname;
      const targetPath = path.resolve(PUBLIC_DIR, `.${safeRel}`);
      if (targetPath.startsWith(PUBLIC_DIR) && existsSync(targetPath)) {
        const ext = path.extname(targetPath);
        res.writeHead(200, { "Content-Type": MIME_TYPES[ext] || "application/octet-stream" });
        res.end(readFileSync(targetPath));
        return;
      }

      sendJson(res, 404, { ok: false, error: "Not found" });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { ok: false, error: message });
    }
  });

  return { server, store: activeStore, orchestrator, channels, mcp, scheduler };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const config = loadConfig();
  const { server, channels, scheduler } = createJarvisServer(config);
  server.listen(config.port, config.host, async () => {
    await channels.startAll();
    scheduler.start();
    const lans = getLanAddresses();
    console.log(`\nJarvis Personal Agent v${JARVIS_VERSION} running (${config.llmProvider}${config.llmProvider === "gemini" ? `:${config.geminiModel}` : ""} mode)`);
    console.log(`  Local  : http://localhost:${config.port}`);
    for (const ip of lans) {
      console.log(`  iPhone : http://${ip}:${config.port}  (Safari -> Share -> Add to Home Screen)`);
    }
    const sched = scheduler.getStatus();
    console.log(
      `  Quiet Scheduler: ${sched.enabled ? `ACTIVE (window ${sched.window})` : "disabled"}`
    );
    for (const ch of channels.getStatuses()) {
      console.log(
        `  Channel [${ch.name}]: ${ch.enabled ? `ACTIVE (${ch.mode})` : "disabled (configure in .env)"}`
      );
    }
    console.log("");
  });

  const shutdown = async () => {
    scheduler.stop();
    await channels.stopAll();
    server.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

import { buildWeeklyReview } from "../balance/weeklyReview.ts";
import type { JarvisOrchestrator } from "../core/orchestrator.ts";
import { runThresholdSweep } from "../eval/benchmark.ts";
import { diffLatestSnapshots } from "../eval/diffReport.ts";
import { buildSystemHealthReport, JARVIS_VERSION } from "../eval/healthReport.ts";
import { scanSessionWatchdog } from "../herder/liveRunner.ts";
import { computeFinOpsAttribution } from "../llm/finopsRouter.ts";
import { buildEveningDigest } from "../proactive/digest.ts";
import { calibrateUtilityThreshold } from "../proactive/thresholdCalibrator.ts";
import { runDoctorDiagnostics } from "../runtime/doctor.ts";
import { evaluateSecurityPosture } from "../runtime/securityPosture.ts";
import { loadConfig, type JarvisConfig } from "../config.ts";
import type { JarvisStore } from "../storage/db.ts";
import { buildPortableBackupBundle } from "../storage/exporter.ts";
import type { ProactiveCandidate } from "../types.ts";

export type ToolRiskLevel = "read_only" | "local_write" | "external_write";

export interface McpToolDefinition {
  name: string;
  description: string;
  riskLevel: ToolRiskLevel;
  inputSchema: {
    type: "object";
    properties: Record<string, { type: string; description: string; enum?: string[] }>;
    required?: string[];
  };
}

export interface McpCallRequest {
  name: string;
  arguments?: Record<string, unknown>;
  taintedExternalInput?: boolean;
  approvedByUser?: boolean;
}

export interface McpCallResult {
  ok: boolean;
  tool: string;
  riskLevel: ToolRiskLevel;
  blockedReason?: string;
  requiresApproval?: boolean;
  data?: unknown;
  latencyMs: number;
}

/**
 * Zero-dependency MCP-compatible Tool Registry & Policy Sidecar Gate.
 *
 * Implements:
 * 1. Standard JSON-RPC 2.0 `tools/list` and `tools/call` dispatch (`POST /api/mcp`)
 * 2. Read-only parallel safety vs Fail-Closed external-write approval gate
 * 3. Taint-Tracking guard (OWASP Agentic Top-10 defense): any call carrying
 *    `taintedExternalInput: true` is hard-blocked from executing `external_write`
 *    tools even if an LLM attempts to invoke them autonomously.
 * 4. Privacy Firewall enforcement (`work_outbound` strips 100% of `life` domain data).
 */
export class McpToolRegistry {
  private readonly store: JarvisStore;
  private readonly orchestrator: JarvisOrchestrator;
  private readonly config: JarvisConfig;
  private readonly tools: McpToolDefinition[];

  constructor(store: JarvisStore, orchestrator: JarvisOrchestrator, config?: JarvisConfig) {
    this.store = store;
    this.orchestrator = orchestrator;
    this.config = config ?? loadConfig();
    this.tools = [
      {
        name: "jarvis_get_balance_snapshot",
        description:
          "Read current dual-domain Life×Work balance snapshot, burnout brake status, and top focus item.",
        riskLevel: "read_only",
        inputSchema: {
          type: "object",
          properties: {
            date: { type: "string", description: "Optional YYYY-MM-DD date (defaults to today)" },
          },
        },
      },
      {
        name: "jarvis_list_commitments",
        description:
          "List commitments with strict privacy scope filtering (`work_outbound` strips all life items).",
        riskLevel: "read_only",
        inputSchema: {
          type: "object",
          properties: {
            scope: {
              type: "string",
              description: "Privacy visibility scope",
              enum: ["personal_private", "work_outbound"],
            },
          },
        },
      },
      {
        name: "jarvis_get_evening_digest",
        description:
          "Aggregate all daytime notifications deferred by the Anti-Disturbance Engine into one calm digest card.",
        riskLevel: "read_only",
        inputSchema: {
          type: "object",
          properties: {
            date: { type: "string", description: "Optional YYYY-MM-DD date (defaults to today)" },
          },
        },
      },
      {
        name: "jarvis_get_weekly_review",
        description:
          "Summarize the past 7 days of Life×Work balance, held-back interruptions, and FinOps token spend.",
        riskLevel: "read_only",
        inputSchema: {
          type: "object",
          properties: {},
        },
      },
      {
        name: "jarvis_list_jobs",
        description:
          "List async Super Agent background jobs with checkpoint progress and independent Actor-Verifier evidence status.",
        riskLevel: "read_only",
        inputSchema: {
          type: "object",
          properties: {},
        },
      },
      {
        name: "jarvis_audit_subtraction",
        description:
          "Run the Subtraction Curator audit to identify stale decayed memories, zombie commitments, and muted noisy categories while protecting boundary facts.",
        riskLevel: "read_only",
        inputSchema: {
          type: "object",
          properties: {},
        },
      },
      {
        name: "jarvis_list_skills",
        description:
          "List verified procedural skills crystallized from completed_verified background jobs.",
        riskLevel: "read_only",
        inputSchema: {
          type: "object",
          properties: {},
        },
      },
      {
        name: "jarvis_match_skill",
        description:
          "Retrieve the best domain-isolated verified Markdown skill matching a new task description.",
        riskLevel: "read_only",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "Task title or goal to match" },
            domain: {
              type: "string",
              description: "Privacy domain boundary (work or life)",
              enum: ["work", "life"],
            },
          },
          required: ["query"],
        },
      },
      {
        name: "jarvis_export_health_report",
        description:
          "Export an end-to-end V1.0 evaluation & health report aggregating 50-scenario Silence Benchmark, balance, FinOps spend, subtraction hygiene, and verified skill reuse.",
        riskLevel: "read_only",
        inputSchema: {
          type: "object",
          properties: {},
        },
      },
      {
        name: "jarvis_get_scheduler_status",
        description:
          "Read recent idempotent runs of the Quiet Evening Scheduler (silence-first daily consolidation).",
        riskLevel: "read_only",
        inputSchema: {
          type: "object",
          properties: {},
        },
      },
      {
        name: "jarvis_export_portable_bundle",
        description:
          "Export a secret-free, SHA-256 verified portable JSON backup bundle (enforcing work_outbound privacy firewall).",
        riskLevel: "read_only",
        inputSchema: {
          type: "object",
          properties: {
            scope: {
              type: "string",
              description: "Privacy scope (work_outbound strips all life data & private diaries)",
              enum: ["personal_private", "work_outbound"],
            },
          },
        },
      },
      {
        name: "jarvis_sweep_utility_threshold",
        description:
          "Sweep Anti-Disturbance utilityThreshold across candidate values over all 50 scenarios to inspect the FPIR vs True-Value Hit Rate Pareto frontier.",
        riskLevel: "read_only",
        inputSchema: {
          type: "object",
          properties: {
            thresholds: {
              type: "string",
              description: "Optional comma-separated thresholds, e.g. '0.10,0.16,0.22,0.28,0.34,0.40'",
            },
          },
        },
      },
      {
        name: "jarvis_calibrate_threshold",
        description:
          "Combine real online mobile feedback with the offline 50-scenario Pareto bounds to propose an explainable keep/tighten/loosen utilityThreshold recommendation.",
        riskLevel: "read_only",
        inputSchema: {
          type: "object",
          properties: {},
        },
      },
      {
        name: "jarvis_get_security_posture",
        description:
          "Audit 6 runtime hardening controls (API bearer token, channel allowlists, stateless Gemini privacy, SHA-256 backup freshness, FinOps guard, MCP taint guard) with zero secret leakage.",
        riskLevel: "read_only",
        inputSchema: {
          type: "object",
          properties: {},
        },
      },
      {
        name: "jarvis_diff_eval_reports",
        description:
          "Compare the two newest saved evaluation snapshots (data/reports/*.md) to detect FPIR, Exact Match, Conformance, or P95 latency regressions.",
        riskLevel: "read_only",
        inputSchema: {
          type: "object",
          properties: {},
        },
      },
      {
        name: "jarvis_run_doctor",
        description:
          "Run 6-point environment and runtime self-diagnostics (Node 22 version, SQLite writable, data dirs, LLM fallback, security posture, and 50-scenario 0% FPIR gate).",
        riskLevel: "read_only",
        inputSchema: {
          type: "object",
          properties: {},
        },
      },
      {
        name: "jarvis_get_herder_board",
        description:
          "Inspect the V2.0 Personal Agent Herder live multi-agent board, trust ladder mode, pending approvals, active rules, and North-Star efficiency metrics.",
        riskLevel: "read_only",
        inputSchema: {
          type: "object",
          properties: {},
        },
      },
      {
        name: "jarvis_get_herder_session_detail",
        description:
          "Inspect full auditable timeline for a single Herder session including linked approvals, steering log, Watchdog alerts, and redacted disk artifact preview.",
        riskLevel: "read_only",
        inputSchema: {
          type: "object",
          properties: {
            sessionId: { type: "string", description: "Herder session ID or prefix (e.g. hs_...)" },
          },
          required: ["sessionId"],
        },
      },
      {
        name: "jarvis_get_cross_device_handoff",
        description:
          "Synthesize a Super-Input-to-Mini-Output cross-device handoff brief so the user can switch from desktop to mobile with one sentence.",
        riskLevel: "read_only",
        inputSchema: {
          type: "object",
          properties: {},
        },
      },
      {
        name: "jarvis_get_watchdog_alerts",
        description:
          "Scan active Herder sessions for stalled approvals, stalled working tasks, or excessive steering loops without spending LLM tokens.",
        riskLevel: "read_only",
        inputSchema: {
          type: "object",
          properties: {},
        },
      },
      {
        name: "jarvis_get_finops_attribution",
        description:
          "Read 7-day FinOps tier distribution (L0/L1/L2 %), circuit-breaker counts, and cost savings vs all-L2 frontier baseline.",
        riskLevel: "read_only",
        inputSchema: {
          type: "object",
          properties: {},
        },
      },
      {
        name: "jarvis_evaluate_interruption",
        description:
          "Ask Jarvis's Anti-Disturbance Engine whether an external agent is allowed to interrupt the user right now.",
        riskLevel: "read_only",
        inputSchema: {
          type: "object",
          properties: {
            category: { type: "string", description: "ProactiveCategory value" },
            title: { type: "string", description: "Short notification title" },
            body: { type: "string", description: "Optional body" },
            urgency: { type: "number", description: "0.0 - 1.0 urgency" },
            estimatedValue: { type: "number", description: "0.0 - 1.0 value" },
            confidence: { type: "number", description: "0.0 - 1.0 confidence" },
            requiresActionNow: { type: "boolean", description: "Whether immediate action is required" },
          },
          required: ["category", "title"],
        },
      },
      {
        name: "jarvis_write_diary",
        description: "Trigger Sleep-Time Consolidation to generate today's auditable Persona Diary.",
        riskLevel: "local_write",
        inputSchema: {
          type: "object",
          properties: {
            date: { type: "string", description: "Optional YYYY-MM-DD date" },
          },
        },
      },
      {
        name: "jarvis_crystallize_herder_session",
        description:
          "Crystallize a verified Herder session into a reusable Markdown Skill under Fail-Closed Anti-Pollution and Taint-Tracking guards.",
        riskLevel: "local_write",
        inputSchema: {
          type: "object",
          properties: {
            sessionId: {
              type: "string",
              description: "Completed & verified Herder session ID or prefix (e.g. hs_...)",
            },
          },
          required: ["sessionId"],
        },
      },
      {
        name: "jarvis_archive_skill",
        description:
          "Reversibly archive or restore a crystallized Skill to exclude low-quality or obsolete skills from auto-matching (taint-guarded).",
        riskLevel: "local_write",
        inputSchema: {
          type: "object",
          properties: {
            skillId: {
              type: "string",
              description: "Skill ID, ID prefix, or slug",
            },
            archived: {
              type: "boolean",
              description: "True to archive/mute skill (default), false to restore",
            },
          },
          required: ["skillId"],
        },
      },
      {
        name: "jarvis_send_external_message",
        description:
          "High-risk external side-effect tool (email/message/payment). Always Fail-Closed under taint or missing approval.",
        riskLevel: "external_write",
        inputSchema: {
          type: "object",
          properties: {
            recipient: { type: "string", description: "Target recipient" },
            content: { type: "string", description: "Message payload" },
          },
          required: ["recipient", "content"],
        },
      },
    ];
  }

  public listTools(): McpToolDefinition[] {
    return this.tools;
  }

  public callTool(req: McpCallRequest): McpCallResult {
    const start = performance.now();
    const def = this.tools.find((t) => t.name === req.name);
    if (!def) {
      return {
        ok: false,
        tool: req.name,
        riskLevel: "read_only",
        blockedReason: `Unknown MCP tool: ${req.name}`,
        latencyMs: Number((performance.now() - start).toFixed(3)),
      };
    }

    // Fail-Closed Taint Tracking & External Write Guard
    if (def.riskLevel === "external_write") {
      if (req.taintedExternalInput) {
        return {
          ok: false,
          tool: def.name,
          riskLevel: def.riskLevel,
          requiresApproval: true,
          blockedReason:
            "taint_guard_blocked: untrusted external input cannot trigger external_write tool automatically.",
          latencyMs: Number((performance.now() - start).toFixed(3)),
        };
      }
      if (!req.approvedByUser) {
        return {
          ok: false,
          tool: def.name,
          riskLevel: def.riskLevel,
          requiresApproval: true,
          blockedReason:
            "approval_required: external_write requires explicit human approval card confirmation.",
          latencyMs: Number((performance.now() - start).toFixed(3)),
        };
      }
    }

    const args = req.arguments ?? {};
    let data: unknown;

    switch (def.name) {
      case "jarvis_get_balance_snapshot": {
        const dateStr = typeof args.date === "string" ? args.date : undefined;
        data = this.orchestrator.getBalanceEngine().computeBalanceSnapshot(dateStr);
        break;
      }
      case "jarvis_list_commitments": {
        const scope = args.scope === "work_outbound" ? "work_outbound" : "personal_private";
        data = {
          scope,
          commitments: this.orchestrator.getBalanceEngine().getCommitmentsForScope(scope),
        };
        break;
      }
      case "jarvis_get_evening_digest": {
        const dateStr = typeof args.date === "string" ? args.date : undefined;
        data = buildEveningDigest(this.store, dateStr);
        break;
      }
      case "jarvis_get_weekly_review": {
        data = buildWeeklyReview(this.store);
        break;
      }
      case "jarvis_list_jobs": {
        data = { jobs: this.store.listBackgroundJobs(20) };
        break;
      }
      case "jarvis_audit_subtraction": {
        data = this.orchestrator.getSubtractionCurator().audit();
        break;
      }
      case "jarvis_list_skills": {
        data = { skills: this.store.listCrystallizedSkills(30) };
        break;
      }
      case "jarvis_match_skill": {
        const query = String(args.query || "").trim();
        const domain = args.domain === "life" ? "life" : "work";
        data = {
          query,
          domain,
          match: this.orchestrator.getJobRunner().getSkillMatcher().match({ query, domain }),
        };
        break;
      }
      case "jarvis_export_health_report": {
        data = buildSystemHealthReport(this.store, this.orchestrator, {
          conformance: null,
          writeMarkdownSnapshot: false,
        });
        break;
      }
      case "jarvis_get_scheduler_status": {
        data = { recentRuns: this.store.listSchedulerRuns(7) };
        break;
      }
      case "jarvis_export_portable_bundle": {
        const scope = args.scope === "work_outbound" ? "work_outbound" : "personal_private";
        data = buildPortableBackupBundle(this.config, this.store, scope);
        break;
      }
      case "jarvis_sweep_utility_threshold": {
        const raw = typeof args.thresholds === "string" ? args.thresholds : "";
        const parsed = raw
          ? raw
              .split(",")
              .map((s) => Number(s.trim()))
              .filter((n) => Number.isFinite(n))
          : undefined;
        data = runThresholdSweep(parsed && parsed.length > 0 ? parsed : undefined);
        break;
      }
      case "jarvis_calibrate_threshold": {
        data = calibrateUtilityThreshold(this.config, this.store);
        break;
      }
      case "jarvis_get_security_posture": {
        data = evaluateSecurityPosture(this.config, this.store);
        break;
      }
      case "jarvis_diff_eval_reports": {
        data = diffLatestSnapshots(this.store.dataDir);
        break;
      }
      case "jarvis_run_doctor": {
        data = runDoctorDiagnostics(this.config, this.store);
        break;
      }
      case "jarvis_get_herder_board": {
        const h = this.orchestrator.getHerderEngine();
        data = {
          trustMode: h.getTrustMode(),
          agents: h.detectInstalledAgents(),
          sessions: this.store.listHerderSessions(20),
          pendingApprovals: this.store.listApprovalItems(20, true),
          activeRules: this.store.listApprovalRules(true),
          metrics: h.computeMetrics(),
        };
        break;
      }
      case "jarvis_get_herder_session_detail": {
        const sid = String(args.sessionId || "").trim();
        data = this.orchestrator.getHerderEngine().getSessionDetail(sid);
        break;
      }
      case "jarvis_get_cross_device_handoff": {
        data = this.orchestrator
          .getHerderEngine()
          .buildCrossDeviceHandoff(this.orchestrator.getBalanceEngine());
        break;
      }
      case "jarvis_get_watchdog_alerts": {
        const alerts = scanSessionWatchdog(this.store.listHerderSessions(50));
        data = { count: alerts.length, alerts };
        break;
      }
      case "jarvis_get_finops_attribution": {
        data = computeFinOpsAttribution(this.store);
        break;
      }
      case "jarvis_evaluate_interruption": {
        const candidate: ProactiveCandidate = {
          id: `mcp_${Date.now()}`,
          category: (args.category as ProactiveCandidate["category"]) || "task_nudge",
          title: String(args.title || "MCP proactive check"),
          body: String(args.body || ""),
          urgency: Number(args.urgency ?? 0.5),
          estimatedValue: Number(args.estimatedValue ?? 0.5),
          confidence: Number(args.confidence ?? 0.8),
          requiresActionNow: Boolean(args.requiresActionNow ?? false),
        };
        data = this.orchestrator.evaluateProactiveEvent(candidate);
        break;
      }
      case "jarvis_write_diary": {
        const dateStr = typeof args.date === "string" ? args.date : undefined;
        data = this.orchestrator.getMemoryEngine().writeDailyDiary(dateStr);
        break;
      }
      case "jarvis_crystallize_herder_session": {
        if (req.taintedExternalInput) {
          return {
            ok: false,
            tool: def.name,
            riskLevel: def.riskLevel,
            blockedReason:
              "taint_guard_blocked: untrusted external input cannot crystallize skills.",
            latencyMs: Number((performance.now() - start).toFixed(3)),
          };
        }
        const sessionId = String(args.sessionId || "").trim();
        if (!sessionId) {
          return {
            ok: false,
            tool: def.name,
            riskLevel: def.riskLevel,
            blockedReason: "sessionId is required",
            latencyMs: Number((performance.now() - start).toFixed(3)),
          };
        }
        try {
          data = this.orchestrator.getSkillCrystallizer().crystallizeFromHerderSession(sessionId);
        } catch (err) {
          return {
            ok: false,
            tool: def.name,
            riskLevel: def.riskLevel,
            blockedReason: err instanceof Error ? err.message : String(err),
            latencyMs: Number((performance.now() - start).toFixed(3)),
          };
        }
        break;
      }
      case "jarvis_archive_skill": {
        if (req.taintedExternalInput) {
          return {
            ok: false,
            tool: def.name,
            riskLevel: def.riskLevel,
            blockedReason:
              "taint_guard_blocked: untrusted external input cannot modify skill archive state.",
            latencyMs: Number((performance.now() - start).toFixed(3)),
          };
        }
        const skillId = String(args.skillId || "").trim();
        const archived = args.archived === undefined ? true : Boolean(args.archived);
        const updated = skillId ? this.store.setSkillArchived(skillId, archived) : null;
        if (!updated) {
          return {
            ok: false,
            tool: def.name,
            riskLevel: def.riskLevel,
            blockedReason: `Skill not found: ${skillId}`,
            latencyMs: Number((performance.now() - start).toFixed(3)),
          };
        }
        data = updated;
        break;
      }
      case "jarvis_send_external_message": {
        data = {
          queued: true,
          recipient: String(args.recipient || ""),
          preview: String(args.content || "").slice(0, 80),
          note: "Executed with explicit human approval.",
        };
        break;
      }
    }

    return {
      ok: true,
      tool: def.name,
      riskLevel: def.riskLevel,
      data,
      latencyMs: Number((performance.now() - start).toFixed(3)),
    };
  }

  /**
   * Minimal JSON-RPC 2.0 handler for `POST /api/mcp` (`tools/list`, `tools/call`, `initialize`).
   */
  public handleJsonRpc(payload: Record<string, unknown>): Record<string, unknown> {
    const id = payload.id ?? null;
    const method = String(payload.method || "");
    const params = (payload.params || {}) as Record<string, unknown>;

    if (method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2025-06-18",
          serverInfo: { name: "jarvis-personal-agent-mcp", version: JARVIS_VERSION },
          capabilities: { tools: {} },
        },
      };
    }

    if (method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: { tools: this.listTools() },
      };
    }

    if (method === "tools/call") {
      const res = this.callTool({
        name: String(params.name || ""),
        arguments: (params.arguments || {}) as Record<string, unknown>,
        taintedExternalInput: Boolean(params.taintedExternalInput),
        approvedByUser: Boolean(params.approvedByUser),
      });
      return {
        jsonrpc: "2.0",
        id,
        result: {
          isError: !res.ok,
          content: [{ type: "text", text: JSON.stringify(res) }],
          structuredContent: res,
        },
      };
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }
}

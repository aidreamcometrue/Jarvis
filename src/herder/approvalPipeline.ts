import { randomUUID } from "node:crypto";
import type { JarvisStore } from "../storage/db.ts";
import type {
  AgentProfileKind,
  ApprovalDecisionAction,
  ApprovalDecisionSource,
  ApprovalItem,
  ApprovalRiskLevel,
  ApprovalRule,
} from "../types.ts";
import { redactSensitiveText } from "./redaction.ts";

interface GuardMatcher {
  id: string;
  re: RegExp;
  reason: string;
}

/**
 * Hard Guard List (runs BEFORE any rule, precedent, or model).
 * Guard hits NEVER auto-allow in any trust mode and CANNOT be bypassed by `always_allow` rules.
 */
const HARD_GUARD_LIST: GuardMatcher[] = [
  {
    id: "git_push",
    re: /\bgit\s+push\b/i,
    reason: "涉及远端代码推送（git push），必须由本人逐次确认。",
  },
  {
    id: "destructive_delete",
    re: /\b(rm\s+-[a-z]*r[a-z]*f|rm\s+-[a-z]*f[a-z]*r|del\s+\/s|remove-item\s+.*-recurse|drop\s+table)\b/i,
    reason: "涉及递归强删或不可逆清空操作，强制拦截等待本人审批。",
  },
  {
    id: "credential_access",
    re: /(\.env\b|\.ssh\/|id_rsa|secrets\.json|keychain|cmdkey|vaultcmd)/i,
    reason: "涉及敏感凭据或密钥文件访问，禁止自动放行。",
  },
  {
    id: "remote_pipe_exec",
    re: /\b(curl|wget)\b[^|]*\|\s*(sh|bash|zsh)\b|\b(iex|irm)\b/i,
    reason: "涉及远程下载并直接执行脚本，属于高危供应链操作。",
  },
  {
    id: "privilege_escalation",
    re: /\b(sudo|runas|gsudo|chmod\s+777)\b/i,
    reason: "涉及提权或过宽权限变更，必须人工审批。",
  },
  {
    id: "external_side_effect",
    re: /\b(send_external_message|send-email|transfer|payment|publish)\b/i,
    reason: "涉及对外发信、交易或公开发布动作，必须人工拍板。",
  },
];

const SAFE_READ_OR_TEST_HEADS = new Set([
  "git status",
  "git diff",
  "git log",
  "ls",
  "pwd",
  "npm test",
  "npm run bench",
  "npm run sweep",
  "npm run conformance",
  "npm run audit",
  "npm run doctor",
  "pnpm test",
  "pytest",
]);

/**
 * Normalizes a shell command into a stable command head for rule & precedent matching.
 * Examples:
 *  - "pnpm test --filter web" -> "pnpm test"
 *  - "npm run bench -- --sweep" -> "npm run bench"
 *  - "git status -s" -> "git status"
 */
export function normalizeCommandHead(command: string): string {
  const tokens = command
    .trim()
    .replace(/\s+/g, " ")
    .split(" ")
    .filter((t) => t && !t.startsWith("-"));
  if (tokens.length === 0) return "unknown";
  if (
    (tokens[0] === "npm" || tokens[0] === "pnpm" || tokens[0] === "yarn") &&
    tokens[1] === "run" &&
    tokens[2]
  ) {
    return `${tokens[0]} run ${tokens[2]}`.toLowerCase();
  }
  if (tokens.length >= 2 && ["git", "npm", "pnpm", "yarn", "gh", "docker", "swift", "node"].includes(tokens[0].toLowerCase())) {
    return `${tokens[0]} ${tokens[1]}`.toLowerCase();
  }
  return tokens[0].toLowerCase();
}

/**
 * Three-Role Separation Approval Pipeline (V2.0 · Inspired by AgentHerd).
 *
 * Strictly separated from the Herder (the Herder NEVER self-approves anything):
 *   Stage 1: Hard Guard List (unconditional escalate, never bypassed)
 *   Stage 2: Explicit Owner Rules (`assist` / `auto` execute; `observe` records suggestion)
 *   Stage 3: Precedent Decision Memory (`auto` executes >=2 consistent owner precedents on non-high risk)
 *   Stage 4: Conservative Low-Risk Classifier (`auto` allows low-risk read/test; otherwise fail toward human)
 */
export class ApprovalPipeline {
  private readonly store: JarvisStore;

  constructor(store: JarvisStore) {
    this.store = store;
  }

  public evaluateRequest(input: {
    sessionId?: string | null;
    agentKind: AgentProfileKind;
    project: string;
    tool: string;
    command: string;
  }): ApprovalItem {
    const now = new Date().toISOString();
    const trustMode = this.store.getHerderTrustMode();
    const redactedCommand = redactSensitiveText(input.command.trim());
    const commandHead = normalizeCommandHead(input.command);

    // Stage 1: Hard Guard List runs FIRST before any rule, precedent, or model
    const guardMatch = HARD_GUARD_LIST.find((g) => g.re.test(input.command));
    if (guardMatch) {
      const item: ApprovalItem = {
        id: `apr_${randomUUID().slice(0, 8)}`,
        sessionId: input.sessionId ?? null,
        agentKind: input.agentKind,
        project: input.project,
        tool: input.tool,
        commandHead,
        redactedCommand,
        risk: "high",
        guardHit: true,
        trustModeAtEval: trustMode,
        suggestedAction: "escalate",
        suggestedSource: "guard",
        suggestedConfidence: 1.0,
        suggestedReason: `硬安全护栏 [${guardMatch.id}]：${guardMatch.reason}`,
        matchedRuleId: null,
        precedentIds: [],
        finalAction: null,
        finalSource: null,
        status: "pending",
        markedWrong: false,
        createdAt: now,
        resolvedAt: null,
      };
      this.store.saveApprovalItem(item);
      return item;
    }

    // Stage 2: Explicit Active Owner Rule match
    const matchedRule = this.store
      .listApprovalRules(true)
      .find(
        (r) =>
          r.agentKind === input.agentKind &&
          r.tool === input.tool &&
          r.commandHead === commandHead &&
          (r.project === input.project || r.project === "*")
      );

    let risk: ApprovalRiskLevel = SAFE_READ_OR_TEST_HEADS.has(commandHead) ? "low" : "medium";
    let suggestedAction: ApprovalDecisionAction = "escalate";
    let suggestedSource: ApprovalDecisionSource = "reviewer";
    let suggestedConfidence = 0.5;
    let suggestedReason = "无历史规则或先例，按「存疑交人」原则升级本人确认。";
    let matchedRuleId: string | null = null;
    let precedentIds: string[] = [];

    if (matchedRule) {
      matchedRuleId = matchedRule.id;
      suggestedAction = matchedRule.action;
      suggestedSource = "rule";
      suggestedConfidence = 1.0;
      suggestedReason = `命中本人已设规则 (${matchedRule.id})：${matchedRule.agentKind} 执行「${commandHead}」→ ${matchedRule.action}。`;
    } else {
      // Stage 3: Precedent Decision Memory (exclude items marked wrong)
      const past = this.store
        .listApprovalItems(150)
        .filter(
          (p) =>
            p.status !== "pending" &&
            !p.markedWrong &&
            p.agentKind === input.agentKind &&
            p.tool === input.tool &&
            p.commandHead === commandHead &&
            p.project === input.project &&
            p.finalAction !== null
        );
      const allows = past.filter((p) => p.finalAction === "allow");
      const denies = past.filter((p) => p.finalAction === "deny");

      if (allows.length >= 2 && denies.length === 0) {
        precedentIds = allows.slice(0, 5).map((p) => p.id);
        suggestedAction = "allow";
        suggestedSource = "precedent";
        suggestedConfidence = 0.92;
        suggestedReason = `参考同项目 ${allows.length} 条一致人工批准先例（${commandHead}），建议自动放行。`;
      } else if (denies.length >= 1) {
        precedentIds = denies.slice(0, 5).map((p) => p.id);
        suggestedAction = "deny";
        suggestedSource = "precedent";
        suggestedConfidence = 0.9;
        suggestedReason = `历史存在 ${denies.length} 条同命令人工拒绝记录，建议拒绝或再次确认。`;
      } else if (SAFE_READ_OR_TEST_HEADS.has(commandHead)) {
        // Stage 4: Low-risk deterministic read/test reviewer
        risk = "low";
        suggestedAction = "allow";
        suggestedSource = "reviewer";
        suggestedConfidence = 0.88;
        suggestedReason = `低风险只读/测试命令（${commandHead}），无外部写副作用。`;
      }
    }

    // Apply Trust Ladder (`observe` -> `assist` -> `auto`)
    let status: ApprovalItem["status"] = "pending";
    let finalAction: ApprovalItem["finalAction"] = null;
    let finalSource: ApprovalItem["finalSource"] = null;
    let resolvedAt: string | null = null;

    const canAutoByRule =
      (trustMode === "assist" || trustMode === "auto") &&
      suggestedSource === "rule" &&
      (suggestedAction === "allow" || suggestedAction === "deny");

    const canAutoByPrecedentOrReviewer =
      trustMode === "auto" &&
      risk !== "high" &&
      suggestedConfidence >= 0.85 &&
      (suggestedAction === "allow" || suggestedAction === "deny");

    if (canAutoByRule || canAutoByPrecedentOrReviewer) {
      status = "auto_resolved";
      finalAction = suggestedAction as "allow" | "deny";
      finalSource = suggestedSource;
      resolvedAt = now;
    }

    const item: ApprovalItem = {
      id: `apr_${randomUUID().slice(0, 8)}`,
      sessionId: input.sessionId ?? null,
      agentKind: input.agentKind,
      project: input.project,
      tool: input.tool,
      commandHead,
      redactedCommand,
      risk,
      guardHit: false,
      trustModeAtEval: trustMode,
      suggestedAction,
      suggestedSource,
      suggestedConfidence,
      suggestedReason,
      matchedRuleId,
      precedentIds,
      finalAction,
      finalSource,
      status,
      markedWrong: false,
      createdAt: now,
      resolvedAt,
    };
    this.store.saveApprovalItem(item);
    return item;
  }

  /**
   * Owner resolves a pending approval card (`allow`, `always_allow`, `deny`, `always_deny`).
   * Strict Idempotency Lock (V2.2): if the item is no longer `pending`, returns immediately
   * with `alreadyResolved: true` without flipping `finalAction` or creating duplicate rules.
   * Hard Guard hits can ONLY be approved once — never converted into an `always_allow` rule!
   */
  public resolveByOwner(
    itemId: string,
    decision: "allow" | "always_allow" | "deny" | "always_deny"
  ): { item: ApprovalItem; createdRule: ApprovalRule | null; alreadyResolved: boolean } {
    const existing = this.store.getApprovalItem(itemId);
    if (!existing) {
      throw new Error(`Approval item not found: ${itemId}`);
    }
    if (existing.status !== "pending") {
      return { item: existing, createdRule: null, alreadyResolved: true };
    }

    const now = new Date().toISOString();
    const finalAction: "allow" | "deny" =
      decision === "allow" || decision === "always_allow" ? "allow" : "deny";

    const updated: ApprovalItem = {
      ...existing,
      finalAction,
      finalSource: "owner",
      status: "resolved",
      resolvedAt: now,
    };
    this.store.saveApprovalItem(updated);

    let createdRule: ApprovalRule | null = null;
    // Security invariant: Hard Guard hits can NEVER create an always_allow bypass rule
    const wantsRule =
      (decision === "always_allow" && !existing.guardHit) || decision === "always_deny";
    if (wantsRule) {
      createdRule = {
        id: `rul_${randomUUID().slice(0, 8)}`,
        agentKind: existing.agentKind,
        tool: existing.tool,
        commandHead: existing.commandHead,
        project: existing.project,
        action: finalAction,
        createdFromItemId: existing.id,
        active: true,
        createdAt: now,
        revokedAt: null,
      };
      this.store.saveApprovalRule(createdRule);
    }

    return { item: updated, createdRule, alreadyResolved: false };
  }

  /**
   * 1-Click Undo for an automatic decision: marks item wrong, lowers precedent trust,
   * and immediately revokes the rule that triggered it (if any).
   */
  public markAutoDecisionWrong(itemId: string): {
    item: ApprovalItem;
    revokedRule: ApprovalRule | null;
  } {
    const existing = this.store.getApprovalItem(itemId);
    if (!existing) {
      throw new Error(`Approval item not found: ${itemId}`);
    }
    const updated: ApprovalItem = {
      ...existing,
      markedWrong: true,
    };
    this.store.saveApprovalItem(updated);

    let revokedRule: ApprovalRule | null = null;
    if (existing.matchedRuleId) {
      revokedRule = this.store.revokeApprovalRule(existing.matchedRuleId);
    }
    return { item: updated, revokedRule };
  }
}

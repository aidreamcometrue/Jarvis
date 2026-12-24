import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import type { HerderSession, LiveExecResult, WatchdogAlert } from "../types.ts";
import { redactSensitiveText } from "./redaction.ts";

const SAFE_BINARIES = new Set(["git", "node", "npm", "ls", "pwd", "wc", "head"]);
const SAFE_GIT_SUBCOMMANDS = new Set(["status", "diff", "log", "branch", "rev-parse"]);
const SAFE_NPM_SCRIPTS = new Set([
  "test",
  "bench",
  "sweep",
  "audit",
  "doctor",
  "conformance",
  "diff",
]);
const FORBIDDEN_PATH_RE = /(\/etc\/|\/\.ssh\b|\.env\b|secrets\.json)/i;
const MAX_OUTPUT_CHARS = 2000;

function validateSafeCommand(
  binary: string,
  args: string[]
): { allowed: true } | { allowed: false; reason: string } {
  const cleanBin = path.basename(binary.trim()).toLowerCase();
  if (!SAFE_BINARIES.has(cleanBin)) {
    return {
      allowed: false,
      reason: `binary_not_allowlisted: "${cleanBin}" is blocked by Fail-Closed safe runner (allowed: ${[...SAFE_BINARIES].join(", ")}).`,
    };
  }

  // Block secret/system path arguments globally
  for (const arg of args) {
    if (FORBIDDEN_PATH_RE.test(arg)) {
      return {
        allowed: false,
        reason: `forbidden_path_arg: argument "${redactSensitiveText(arg)}" touches protected credential/system paths.`,
      };
    }
  }

  if (cleanBin === "git") {
    const sub = (args[0] || "").toLowerCase();
    if (!SAFE_GIT_SUBCOMMANDS.has(sub)) {
      return {
        allowed: false,
        reason: `git_subcommand_blocked: "git ${sub || "<empty>"}" is not in read-only allowlist (${[...SAFE_GIT_SUBCOMMANDS].join(", ")}).`,
      };
    }
  } else if (cleanBin === "node") {
    const first = (args[0] || "").toLowerCase();
    if (first === "-e" || first === "--eval" || first === "-p" || first === "--print") {
      return {
        allowed: false,
        reason: `node_eval_blocked: inline eval flags (${first}) are disallowed in safe runner.`,
      };
    }
    if (first !== "--version" && first !== "-v" && first !== "--check") {
      return {
        allowed: false,
        reason: `node_arg_blocked: safe runner permits only --version / --check for node.`,
      };
    }
  } else if (cleanBin === "npm") {
    const sub = (args[0] || "").toLowerCase();
    if (sub === "test") {
      return { allowed: true };
    }
    const script = (args[1] || "").toLowerCase();
    if (sub !== "run" || !SAFE_NPM_SCRIPTS.has(script)) {
      return {
        allowed: false,
        reason: `npm_script_blocked: only read-only/verification npm scripts are allowed (${[...SAFE_NPM_SCRIPTS].join(", ")}).`,
      };
    }
  }

  return { allowed: true };
}

/**
 * Approval-Gated Safe Local Subprocess Runner (V2.1).
 *
 * Strictly uses `execFile` argv arrays (ZERO shell interpolation, NEVER `sh -c`):
 *  - Enforces strict binary & read-only subcommand allowlist Fail-Closed
 *  - Validates existing workspace `cwd`
 *  - Enforces hard timeout watchdog (`<= 15s`)
 *  - Truncates and secret-redacts (`«redacted»`) all stdout/stderr output.
 */
export async function runSafeWorkspaceCommand(input: {
  binary: string;
  args?: string[];
  cwd?: string;
  timeoutMs?: number;
}): Promise<LiveExecResult> {
  const start = performance.now();
  const binary = input.binary.trim();
  const args = (input.args ?? []).map((a) => String(a));
  const cwd = path.resolve(input.cwd || process.cwd());
  const timeoutMs = Math.max(500, Math.min(15_000, input.timeoutMs ?? 5_000));

  const check = validateSafeCommand(binary, args);
  if (!check.allowed) {
    return {
      ok: false,
      blocked: true,
      blockedReason: check.reason,
      binary,
      args,
      cwd,
      exitCode: null,
      timedOut: false,
      durationMs: Number((performance.now() - start).toFixed(2)),
      stdout: "",
      stderr: "",
    };
  }

  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
    return {
      ok: false,
      blocked: true,
      blockedReason: `invalid_cwd: workspace directory does not exist (${cwd}).`,
      binary,
      args,
      cwd,
      exitCode: null,
      timedOut: false,
      durationMs: Number((performance.now() - start).toFixed(2)),
      stdout: "",
      stderr: "",
    };
  }

  return new Promise<LiveExecResult>((resolve) => {
    execFile(
      binary,
      args,
      { cwd, timeout: timeoutMs, maxBuffer: 512 * 1024, encoding: "utf8" },
      (err, stdout, stderr) => {
        const cleanOut = redactSensitiveText(String(stdout || "")).slice(0, MAX_OUTPUT_CHARS);
        const cleanErr = redactSensitiveText(String(stderr || "")).slice(0, MAX_OUTPUT_CHARS);
        const durationMs = Number((performance.now() - start).toFixed(2));
        if (err) {
          const e = err as NodeJS.ErrnoException & { killed?: boolean; code?: number | string };
          const timedOut = Boolean(e.killed);
          const exitCode = typeof e.code === "number" ? e.code : 1;
          resolve({
            ok: false,
            blocked: false,
            binary,
            args,
            cwd,
            exitCode,
            timedOut,
            durationMs,
            stdout: cleanOut,
            stderr: cleanErr || redactSensitiveText(e.message),
          });
          return;
        }
        resolve({
          ok: true,
          blocked: false,
          binary,
          args,
          cwd,
          exitCode: 0,
          timedOut: false,
          durationMs,
          stdout: cleanOut,
          stderr: cleanErr,
        });
      }
    );
  });
}

/**
 * Watchdog Stall & Steer-Loop Scanner (V2.1 · Inspired by AgentHerd Watchdog).
 *
 * Scans active sessions without burning LLM tokens:
 *  - `stalled_approval`: waiting for owner decision longer than `stallMinutes`
 *  - `stalled_working`: stuck in `working` / `steered` longer than `stallMinutes`
 *  - `steer_loop`: steered >= 5 times without reaching `completed_verified`
 */
export function scanSessionWatchdog(
  sessions: HerderSession[],
  nowMs = Date.now(),
  stallMinutes = 30
): WatchdogAlert[] {
  const alerts: WatchdogAlert[] = [];
  for (const s of sessions) {
    if (s.status === "completed_verified" || s.status === "cancelled") continue;

    const updatedMs = Date.parse(s.updatedAt);
    const idleMinutes = Number.isNaN(updatedMs)
      ? 0
      : Math.max(0, Math.round((nowMs - updatedMs) / 60_000));

    if (s.steeredCount >= 5) {
      alerts.push({
        sessionId: s.id,
        agentKind: s.agentKind,
        title: s.title,
        kind: "steer_loop",
        idleMinutes,
        detail: `会话已连续插话 ${s.steeredCount} 次仍未交付，建议拆小目标或人工接管。`,
      });
    } else if (s.status === "waiting_approval" && idleMinutes >= stallMinutes) {
      alerts.push({
        sessionId: s.id,
        agentKind: s.agentKind,
        title: s.title,
        kind: "stalled_approval",
        idleMinutes,
        detail: `审批卡已挂起 ${idleMinutes} 分钟未拍板，任务处于暂停等待态。`,
      });
    } else if ((s.status === "working" || s.status === "steered") && idleMinutes >= stallMinutes) {
      alerts.push({
        sessionId: s.id,
        agentKind: s.agentKind,
        title: s.title,
        kind: "stalled_working",
        idleMinutes,
        detail: `会话已 ${idleMinutes} 分钟无进展更新，疑似卡死，建议插话巡检或中止。`,
      });
    }
  }
  return alerts;
}

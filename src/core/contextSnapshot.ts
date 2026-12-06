import type {
  BalanceSnapshot,
  ContextDeltaSnapshot,
  DeviceContextSnapshot,
  PendingAsk,
  WatchConcern,
} from "../types.ts";

/**
 * Delta-Only Real-Time Context Snapshotter (Persona `<persona-context>` pattern).
 *
 * Instead of resending redundant boilerplate state on every turn, computes a compact
 * diff against the previous snapshot so the LLM prompt only carries what actually changed.
 */
export class ContextSnapshotter {
  private lastState: Record<string, string> | null = null;

  public capture(input: {
    device: DeviceContextSnapshot;
    balance: BalanceSnapshot;
    openAsks: PendingAsk[];
    watchingConcerns: WatchConcern[];
    dailyBudgetLimit: number;
  }): ContextDeltaSnapshot {
    const current: Record<string, string> = {
      device_mode: `${input.device.mode} (focus=${input.device.isFocusModeOn ? "on" : "off"})`,
      budget: `${input.device.notificationsSentToday}/${input.dailyBudgetLimit}`,
      balance_mode: `${input.balance.mode} (workLoad=${input.balance.workLoadScore}, lifeVitality=${input.balance.lifeVitalityScore}, brake=${input.balance.burnoutBrakeActive})`,
      top_focus: input.balance.topFocusCommitment
        ? `[${input.balance.topFocusCommitment.domain} ${input.balance.topFocusCommitment.priority}] ${input.balance.topFocusCommitment.title}`
        : "none",
      pending_asks: String(input.openAsks.length),
      watching_concerns:
        input.watchingConcerns.length > 0
          ? input.watchingConcerns.map((c) => `${c.id}:${c.title}`).join("; ")
          : "none",
    };

    const changedFields: Record<string, unknown> = {};
    const isFull = this.lastState === null;

    for (const [k, v] of Object.entries(current)) {
      if (isFull || this.lastState?.[k] !== v) {
        changedFields[k] = v;
      }
    }

    this.lastState = current;
    const now = new Date().toISOString();

    const lines = Object.entries(changedFields).map(([k, v]) => `- ${k}: ${String(v)}`);
    const renderedBlock =
      lines.length === 0
        ? `<jarvis-context time="${now}" unchanged="true" />`
        : `<jarvis-context time="${now}" kind="${isFull ? "full" : "delta"}">\n${lines.join("\n")}\n</jarvis-context>`;

    return {
      timestamp: now,
      isFull,
      changedFields,
      renderedBlock,
    };
  }

  public reset(): void {
    this.lastState = null;
  }
}

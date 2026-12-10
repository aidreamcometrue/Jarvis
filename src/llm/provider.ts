import type { JarvisConfig } from "../config.ts";
import type { ChatMessage, MemoryFact } from "../types.ts";

export interface LLMGenerateRequest {
  systemPrompt: string;
  history: ChatMessage[];
  userMessage: string;
  activeFacts: MemoryFact[];
  workerContext?: string;
  modelOverride?: string;
  forceOffline?: boolean;
}

export interface LLMGenerateResponse {
  content: string;
  provider: string;
  model: string;
  latencyMs: number;
}

export interface CalibratedHelpfulnessResult {
  probabilityHelpful: number;
  confidence: number;
  source: "gemini-decision-1" | "heuristic";
}

/**
 * Extract plain text from Gemini Interactions API v1 `steps` payload.
 * Follows official ModelOutputStep schema (`type: "model_output"`, `content: [{ type: "text", text }]`).
 */
export function extractGeminiInteractionText(payload: Record<string, unknown>): string {
  const steps = payload.steps;
  if (!Array.isArray(steps)) return "";
  const chunks: string[] = [];
  for (const rawStep of steps) {
    if (!rawStep || typeof rawStep !== "object") continue;
    const step = rawStep as { type?: string; content?: unknown };
    if (step.type !== "model_output") continue;
    if (typeof step.content === "string") {
      chunks.push(step.content);
    } else if (Array.isArray(step.content)) {
      for (const part of step.content) {
        if (part && typeof part === "object") {
          const p = part as { type?: string; text?: string };
          if (p.type === "text" && typeof p.text === "string") {
            chunks.push(p.text);
          }
        }
      }
    }
  }
  return chunks.join("\n").trim();
}

export class LLMProvider {
  private readonly config: JarvisConfig;

  constructor(config: JarvisConfig) {
    this.config = config;
  }

  public async generate(req: LLMGenerateRequest): Promise<LLMGenerateResponse> {
    const start = performance.now();

    if (req.forceOffline) {
      return {
        content: this.offlineRespond(req),
        provider: "offline-l0",
        model: "deterministic-v1",
        latencyMs: Number((performance.now() - start).toFixed(2)),
      };
    }

    if (this.config.llmProvider === "gemini" && this.config.geminiApiKey) {
      const model = req.modelOverride || this.config.geminiModel;
      try {
        const text = await this.callGeminiInteractions(req, model);
        return {
          content: text,
          provider: "gemini",
          model,
          latencyMs: Number((performance.now() - start).toFixed(2)),
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          content: `[Gemini fallback -> offline: ${msg}]\n\n${this.offlineRespond(req)}`,
          provider: "offline-fallback",
          model: "deterministic-v1",
          latencyMs: Number((performance.now() - start).toFixed(2)),
        };
      }
    }

    if (this.config.llmProvider === "openai" && this.config.openaiApiKey) {
      try {
        const text = await this.callOpenAICompatible(req);
        return {
          content: text,
          provider: "openai",
          model: this.config.openaiModel,
          latencyMs: Number((performance.now() - start).toFixed(2)),
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          content: `[LLM fallback -> offline: ${msg}]\n\n${this.offlineRespond(req)}`,
          provider: "offline-fallback",
          model: "deterministic-v1",
          latencyMs: Number((performance.now() - start).toFixed(2)),
        };
      }
    }

    if (this.config.llmProvider === "anthropic" && this.config.anthropicApiKey) {
      try {
        const text = await this.callAnthropic(req);
        return {
          content: text,
          provider: "anthropic",
          model: this.config.anthropicModel,
          latencyMs: Number((performance.now() - start).toFixed(2)),
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          content: `[LLM fallback -> offline: ${msg}]\n\n${this.offlineRespond(req)}`,
          provider: "offline-fallback",
          model: "deterministic-v1",
          latencyMs: Number((performance.now() - start).toFixed(2)),
        };
      }
    }

    return {
      content: this.offlineRespond(req),
      provider: "offline",
      model: "deterministic-v1",
      latencyMs: Number((performance.now() - start).toFixed(2)),
    };
  }

  /**
   * Optional calibrated interruption probability via Gemini Decisions API (`v1beta/decisions`, `gemini-decision-1`).
   * Produces 0 output tokens and calibrated probability P(helpful | context).
   */
  public async calibrateHelpfulness(
    scenarioText: string,
    fallbackProbability: number
  ): Promise<CalibratedHelpfulnessResult> {
    if (!this.config.geminiApiKey || !this.config.geminiUseDecisionApi) {
      return {
        probabilityHelpful: fallbackProbability,
        confidence: fallbackProbability,
        source: "heuristic",
      };
    }

    try {
      const res = await fetch(`${this.config.geminiApiBase}/v1beta/decisions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": this.config.geminiApiKey,
        },
        body: JSON.stringify({
          model: "gemini-decision-1",
          input: scenarioText,
          questions: {
            should_interrupt_now: {
              type: "noul",
              instructions:
                "Would interrupting the user right now with this notification create clear net positive value without causing annoyance or breaking focus?",
            },
          },
        }),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = (await res.json()) as {
        answers?: { should_interrupt_now?: { noul?: number; confidence?: number } };
      };
      const ans = data.answers?.should_interrupt_now;
      if (typeof ans?.noul === "number") {
        return {
          probabilityHelpful: Number(ans.noul.toFixed(4)),
          confidence: Number((ans.confidence ?? Math.max(ans.noul, 1 - ans.noul)).toFixed(4)),
          source: "gemini-decision-1",
        };
      }
    } catch {
      // Fail-safe fallback to deterministic heuristic
    }

    return {
      probabilityHelpful: fallbackProbability,
      confidence: fallbackProbability,
      source: "heuristic",
    };
  }

  /**
   * Streams incremental text chunks (real Gemini Interactions API `stream: true` step.delta
   * when configured, or clean deterministic phrase chunking in offline/L0 mode).
   */
  public async *generateStream(
    req: LLMGenerateRequest
  ): AsyncGenerator<{ delta: string; provider: string; model: string }> {
    if (!req.forceOffline && this.config.llmProvider === "gemini" && this.config.geminiApiKey) {
      const model = req.modelOverride || this.config.geminiModel;
      try {
        yield* this.streamGeminiInteractions(req, model);
        return;
      } catch {
        // Fall through cleanly to offline chunk stream
      }
    }

    const res = await this.generate(req);
    const segments = res.content.match(/.{1,18}/gs) || [res.content];
    for (const seg of segments) {
      yield { delta: seg, provider: res.provider, model: res.model };
    }
  }

  private async *streamGeminiInteractions(
    req: LLMGenerateRequest,
    model: string
  ): AsyncGenerator<{ delta: string; provider: string; model: string }> {
    const historyTranscript = req.history
      .slice(-8)
      .map((m) => `${m.role === "user" ? "User" : "Jarvis"}: ${m.content}`)
      .join("\n");

    const promptInput = historyTranscript
      ? `Recent conversation:\n${historyTranscript}\n\nLatest user message:\n${req.userMessage}`
      : req.userMessage;

    const res = await fetch(`${this.config.geminiApiBase}/v1/interactions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": this.config.geminiApiKey,
      },
      body: JSON.stringify({
        model,
        system_instruction: this.composeSystem(req),
        input: promptInput,
        store: this.config.geminiStoreInteractions,
        stream: true,
      }),
    });

    if (!res.ok || !res.body) {
      throw new Error(`HTTP ${res.status}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const raw = line.slice(5).trim();
        if (!raw || raw === "[DONE]") continue;
        try {
          const evt = JSON.parse(raw) as {
            event_type?: string;
            delta?: { type?: string; text?: string };
          };
          if (evt.event_type === "step.delta" && evt.delta?.type === "text" && evt.delta.text) {
            yield { delta: evt.delta.text, provider: "gemini", model };
          }
        } catch {
          // Ignore malformed SSE comment/heartbeat frames
        }
      }
    }
  }

  /**
   * Official Gemini Interactions API v1 (`POST /v1/interactions`).
   * Defaults to `gemini-4-hydrogen` (or user-configured `gemini-4-neon`, `gemini-3.5-flash-lite`, etc.).
   */
  private async callGeminiInteractions(req: LLMGenerateRequest, model = this.config.geminiModel): Promise<string> {
    const historyTranscript = req.history
      .slice(-8)
      .map((m) => `${m.role === "user" ? "User" : "Jarvis"}: ${m.content}`)
      .join("\n");

    const promptInput = historyTranscript
      ? `Recent conversation:\n${historyTranscript}\n\nLatest user message:\n${req.userMessage}`
      : req.userMessage;

    const res = await fetch(`${this.config.geminiApiBase}/v1/interactions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": this.config.geminiApiKey,
      },
      body: JSON.stringify({
        model,
        system_instruction: this.composeSystem(req),
        input: promptInput,
        store: this.config.geminiStoreInteractions,
      }),
    });

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${await res.text()}`);
    }
    const data = (await res.json()) as Record<string, unknown>;
    return extractGeminiInteractionText(data) || "(empty response)";
  }

  private async callOpenAICompatible(req: LLMGenerateRequest): Promise<string> {
    const messages = [
      { role: "system", content: this.composeSystem(req) },
      ...req.history.slice(-10).map((m) => ({ role: m.role, content: m.content })),
      { role: "user", content: req.userMessage },
    ];

    const res = await fetch(`${this.config.openaiBaseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.config.openaiApiKey}`,
      },
      body: JSON.stringify({
        model: this.config.openaiModel,
        messages,
        temperature: 0.4,
      }),
    });

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${await res.text()}`);
    }
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    return data.choices?.[0]?.message?.content?.trim() || "(empty response)";
  }

  private async callAnthropic(req: LLMGenerateRequest): Promise<string> {
    const messages = [
      ...req.history
        .slice(-10)
        .filter((m) => m.role === "user" || m.role === "assistant")
        .map((m) => ({ role: m.role, content: m.content })),
      { role: "user", content: req.userMessage },
    ];

    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": this.config.anthropicApiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: this.config.anthropicModel,
        max_tokens: 1024,
        system: this.composeSystem(req),
        messages,
      }),
    });

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${await res.text()}`);
    }
    const data = (await res.json()) as {
      content?: Array<{ type?: string; text?: string }>;
    };
    return (
      data.content
        ?.filter((b) => b.type === "text" && b.text)
        .map((b) => b.text)
        .join("\n")
        .trim() || "(empty response)"
    );
  }

  private composeSystem(req: LLMGenerateRequest): string {
    const factLines = req.activeFacts
      .slice(0, 8)
      .map(
        (f) =>
          `- [${f.category}] ${f.factKey}: ${f.factValue} (w=${(
            f.effectiveWeight ?? f.baseWeight
          ).toFixed(2)})`
      )
      .join("\n");

    return [
      req.systemPrompt,
      factLines ? `\nActive Decayed User Profile:\n${factLines}` : "",
      req.workerContext ? `\nSilent Background Worker Context:\n${req.workerContext}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }

  private offlineRespond(req: LLMGenerateRequest): string {
    if (req.workerContext) {
      return req.workerContext;
    }
    const topFact = req.activeFacts[0];
    const memoryHint = topFact
      ? `（已结合你的画像记忆：${topFact.factKey} = ${topFact.factValue}）`
      : "";
    return `收到。我已记录你的输入「${req.userMessage.slice(0, 48)}」${memoryHint}。\n\n当前运行在本地离线模式；在 .env 填入 GEMINI_API_KEY 即可立刻切换至官方 Gemini 4（${this.config.geminiModel}），生活×工作平衡感知、防打扰门控与日记压缩均已实时生效。`;
  }
}

import type { JarvisConfig } from "../config.ts";
import type { ChatMessage, MemoryFact } from "../types.ts";

export interface LLMGenerateRequest {
  systemPrompt: string;
  history: ChatMessage[];
  userMessage: string;
  activeFacts: MemoryFact[];
  workerContext?: string;
}

export interface LLMGenerateResponse {
  content: string;
  provider: string;
  model: string;
  latencyMs: number;
}

export class LLMProvider {
  private readonly config: JarvisConfig;

  constructor(config: JarvisConfig) {
    this.config = config;
  }

  public async generate(req: LLMGenerateRequest): Promise<LLMGenerateResponse> {
    const start = performance.now();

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
    return `收到。我已记录你的输入「${req.userMessage.slice(0, 48)}」${memoryHint}。\n\n当前运行在本地离线模式（零外部 API 费用）；在 .env 填入 OPENAI_API_KEY 或 ANTHROPIC_API_KEY 即可无缝切换云端大模型，所有防打扰门控、日记压缩与 Trace 评测均已实时生效。`;
  }
}

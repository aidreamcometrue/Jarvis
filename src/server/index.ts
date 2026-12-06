import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ChannelManager } from "../channels/manager.ts";
import { loadConfig, type JarvisConfig } from "../config.ts";
import { JarvisOrchestrator } from "../core/orchestrator.ts";
import { runSilenceBenchmark } from "../eval/benchmark.ts";
import { JarvisStore } from "../storage/db.ts";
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
} {
  const activeStore = store ?? new JarvisStore(config.dataDir);
  const orchestrator = new JarvisOrchestrator(config, activeStore);
  const channels = new ChannelManager(config, activeStore, orchestrator);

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
          version: "0.2.0",
          llmProvider: config.llmProvider,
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
        return sendJson(res, 200, {
          ok: true,
          context: activeStore.getDeviceContext(),
          messages: activeStore.getRecentMessages(40),
          profile: orchestrator.getMemoryEngine().getRankedProfile(),
          diaries: activeStore.listDiaries(10),
          traces: activeStore.listProactiveTraces(25),
          penalties: activeStore.getAllCategoryPenalties(),
          channels: channels.getStatuses(),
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

      if (method === "GET" && pathname === "/api/benchmark") {
        const report = runSilenceBenchmark();
        return sendJson(res, 200, { ok: true, report });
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

  return { server, store: activeStore, orchestrator, channels };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const config = loadConfig();
  const { server, channels } = createJarvisServer(config);
  server.listen(config.port, config.host, async () => {
    await channels.startAll();
    const lans = getLanAddresses();
    console.log(`\nJarvis Personal Agent v0.2 running (${config.llmProvider} mode)`);
    console.log(`  Local  : http://localhost:${config.port}`);
    for (const ip of lans) {
      console.log(`  iPhone : http://${ip}:${config.port}  (Safari -> Share -> Add to Home Screen)`);
    }
    for (const ch of channels.getStatuses()) {
      console.log(
        `  Channel [${ch.name}]: ${ch.enabled ? `ACTIVE (${ch.mode})` : "disabled (configure in .env)"}`
      );
    }
    console.log("");
  });

  const shutdown = async () => {
    await channels.stopAll();
    server.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

const $ = (sel) => document.querySelector(sel);

const state = {
  context: null,
  messages: [],
  profile: [],
  diaries: [],
  traces: [],
  bench: null,
};

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  return res.json();
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

async function refreshState() {
  const data = await api("/api/state");
  if (!data.ok) return;
  state.context = data.context;
  state.messages = data.messages;
  state.profile = data.profile;
  state.diaries = data.diaries;
  state.traces = data.traces;

  $("#modeSelect").value = state.context.mode;
  renderChat();
  renderProactiveBanner();
  renderDiaryAndProfile();
  renderTraces();
}

function renderChat() {
  const stream = $("#chatStream");
  if (state.messages.length === 0) {
    stream.innerHTML = `
      <div class="msg assistant">
        你好，我是 Jarvis。对外只有一个安静的对话入口，后台会自动处理状态防打扰、日记记忆压缩和决策追踪。<br><br>
        试试发送：「我要去健身了」或「记住：晚上 10 点后不要发任何非紧急提醒」或「写今天日记」。
        <div><span class="route-tag">DirectPersona</span></div>
      </div>
    `;
    return;
  }

  stream.innerHTML = state.messages
    .map(
      (m) => `
      <div class="msg ${m.role}">
        <div>${escapeHtml(m.content)}</div>
        ${m.workerRoute ? `<div><span class="route-tag">silent worker: ${escapeHtml(m.workerRoute)}</span></div>` : ""}
      </div>
    `
    )
    .join("");
  stream.scrollTop = stream.scrollHeight;
}

function renderProactiveBanner() {
  const slot = $("#proactiveBanner");
  const activeAlert = state.traces.find((t) => t.decision === "notify" && !t.feedback);
  if (!activeAlert) {
    slot.innerHTML = "";
    return;
  }

  slot.innerHTML = `
    <div class="proactive-card">
      <div class="proactive-meta">
        <span>主动轻触达 · ${escapeHtml(activeAlert.category)}</span>
        <span class="mono">Net=${activeAlert.score.netUtility}</span>
      </div>
      <div class="proactive-title">${escapeHtml(activeAlert.title)}</div>
      <div class="proactive-body">${escapeHtml(activeAlert.body)}</div>
      <div class="feedback-row">
        <button class="fb-btn good" data-fb="accepted" data-id="${activeAlert.id}">有帮助</button>
        <button class="fb-btn" data-fb="dismissed" data-id="${activeAlert.id}">少推此类</button>
        <button class="fb-btn mute" data-fb="muted_category" data-id="${activeAlert.id}">静音该类</button>
      </div>
    </div>
  `;

  slot.querySelectorAll(".fb-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      await api("/api/feedback", {
        method: "POST",
        body: JSON.stringify({ traceId: btn.dataset.id, signal: btn.dataset.fb }),
      });
      await refreshState();
    });
  });
}

function renderDiaryAndProfile() {
  const diaryList = $("#diaryList");
  if (state.diaries.length === 0) {
    diaryList.innerHTML = `<div class="card muted">还没有日记。点击右上角「写今日日记」，让 Jarvis 把今天的互动和拦截记录压缩成一篇可读反思。</div>`;
  } else {
    diaryList.innerHTML = state.diaries
      .map(
        (d) => `
        <div class="card">
          <div class="card-header">
            <strong>${escapeHtml(d.date)} · ${escapeHtml(d.moodTone)}</strong>
            <span class="badge suppress_silent">拦下 ${d.heldBackCount} 次打扰</span>
          </div>
          <div>${escapeHtml(d.summary)}</div>
          <div class="muted" style="margin-top: 8px;">明日微调：${escapeHtml(d.tomorrowAdjustment)}</div>
        </div>
      `
      )
      .join("");
  }

  const profileList = $("#profileList");
  if (state.profile.length === 0) {
    profileList.innerHTML = `<div class="card muted">暂无活跃画像条目。</div>`;
  } else {
    profileList.innerHTML = state.profile
      .map((f) => {
        const w = Math.round((f.effectiveWeight ?? f.baseWeight) * 100);
        return `
          <div class="card">
            <div class="card-header">
              <span><strong>${escapeHtml(f.factKey)}</strong> <span class="badge suppress_silent">${escapeHtml(f.category)}</span></span>
              <button class="del-btn" data-del="${f.id}">作废</button>
            </div>
            <div>${escapeHtml(f.factValue)}</div>
            <div class="muted mono" style="margin-top:4px;">weight=${(f.effectiveWeight ?? f.baseWeight).toFixed(2)} · half-life=${f.halfLifeDays}d</div>
            <div class="weight-bar"><div class="weight-fill" style="width:${w}%"></div></div>
          </div>
        `;
      })
      .join("");

    profileList.querySelectorAll(".del-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        await api(`/api/memory/facts/${btn.dataset.del}`, { method: "DELETE" });
        await refreshState();
      });
    });
  }
}

function renderTraces() {
  const list = $("#traceList");
  if (state.traces.length === 0) {
    list.innerHTML = `<div class="card muted">暂无主动触达 Trace。点击上方「模拟推送测试」体验不同设备状态下的拦截拆解。</div>`;
    return;
  }

  list.innerHTML = state.traces
    .map(
      (t) => `
      <div class="card">
        <div class="card-header">
          <strong>${escapeHtml(t.title)}</strong>
          <span class="badge ${t.decision}">${t.decision}</span>
        </div>
        <div class="muted">${escapeHtml(t.reason)}</div>
        <div class="mono muted" style="margin-top:6px;">
          mode=${t.contextSnapshot.mode} | EV=${t.score.expectedValue} | load=${t.score.contextLoadCost} | fatigue=${t.score.fatigueCost} | pen=${t.score.categoryPenalty} | net=${t.score.netUtility}
          ${t.feedback ? `| fb=${t.feedback}` : ""}
        </div>
      </div>
    `
    )
    .join("");
}

function renderBenchmark(report) {
  $("#benchKpis").innerHTML = `
    <div class="kpi">
      <div class="kpi-label">误打扰率 (FPIR)</div>
      <div class="kpi-value" style="color: ${report.falsePositiveInterruptionRate === 0 ? "var(--ok)" : "var(--danger)"}">
        ${(report.falsePositiveInterruptionRate * 100).toFixed(1)}%
      </div>
    </div>
    <div class="kpi">
      <div class="kpi-label">沉默准确率</div>
      <div class="kpi-value" style="color: var(--ok)">${(report.silenceAccuracy * 100).toFixed(1)}%</div>
    </div>
    <div class="kpi">
      <div class="kpi-label">高价值命中率</div>
      <div class="kpi-value">${(report.trueValueHitRate * 100).toFixed(1)}%</div>
    </div>
    <div class="kpi">
      <div class="kpi-label">P95 门控延迟</div>
      <div class="kpi-value">${report.p95LatencyMs.toFixed(2)} ms</div>
    </div>
  `;

  $("#benchDetails").innerHTML = report.results
    .slice(0, 8)
    .map(
      (r) => `
      <div class="card">
        <div class="card-header">
          <span>${r.pass ? "✅" : "❌"} <strong>[${r.id}] ${escapeHtml(r.name)}</strong></span>
          <span class="badge ${r.actual}">${r.actual}</span>
        </div>
        <div class="muted">${escapeHtml(r.reason)}</div>
      </div>
    `
    )
    .join("");
}

// Event bindings
document.querySelectorAll(".tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
    document.querySelectorAll(".view").forEach((v) => v.classList.remove("active"));
    tab.classList.add("active");
    $(`#view-${tab.dataset.tab}`).classList.add("active");
  });
});

$("#modeSelect").addEventListener("change", async (e) => {
  await api("/api/context", {
    method: "POST",
    body: JSON.stringify({ mode: e.target.value, source: "pwa" }),
  });
  await refreshState();
});

$("#chatForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $("#chatInput");
  const text = input.value.trim();
  if (!text) return;
  input.value = "";
  await api("/api/chat", {
    method: "POST",
    body: JSON.stringify({ message: text }),
  });
  await refreshState();
});

$("#voiceBtn").addEventListener("click", () => {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) {
    alert("当前浏览器不支持原生 Web 语音识别，建议在 iPhone Safari 或直接使用系统键盘语音听写。");
    return;
  }
  const recog = new SR();
  recog.lang = "zh-CN";
  recog.onresult = (evt) => {
    $("#chatInput").value = evt.results[0][0].transcript;
  };
  recog.start();
});

$("#consolidateBtn").addEventListener("click", async () => {
  await api("/api/diary/consolidate", { method: "POST", body: "{}" });
  await refreshState();
});

$("#runBenchBtn").addEventListener("click", async () => {
  const data = await api("/api/benchmark");
  if (data.ok) renderBenchmark(data.report);
});

const SAMPLE_EVENTS = [
  {
    category: "financial_due",
    title: "信用卡账单今日 18:00 到期确认",
    body: "已核对账户余额，空闲时可顺手确认。",
    urgency: 0.85,
    estimatedValue: 0.9,
    confidence: 0.94,
    requiresActionNow: true,
  },
  {
    category: "price_drop",
    title: "收藏的咖啡豆降价 25 元",
    body: "历史低价，非紧急可晚间查看。",
    urgency: 0.4,
    estimatedValue: 0.6,
    confidence: 0.88,
    requiresActionNow: false,
  },
  {
    category: "promo_noise",
    title: "限时双十二满减券即将过期",
    body: "点击领取更多优惠。",
    urgency: 0.7,
    estimatedValue: 0.25,
    confidence: 0.9,
    requiresActionNow: false,
  },
];
let simIdx = 0;

$("#simProactiveBtn").addEventListener("click", async () => {
  const sample = SAMPLE_EVENTS[simIdx % SAMPLE_EVENTS.length];
  simIdx += 1;
  await api("/api/proactive/evaluate", {
    method: "POST",
    body: JSON.stringify(sample),
  });
  await refreshState();
});

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}

refreshState();

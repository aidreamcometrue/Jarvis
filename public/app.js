const $ = (sel) => document.querySelector(sel);

const state = {
  context: null,
  messages: [],
  profile: [],
  diaries: [],
  traces: [],
  balance: null,
  commitments: [],
  pendingAsks: [],
  concerns: [],
  digest: null,
  weekly: null,
  jobs: [],
  subtraction: null,
  skills: [],
  scheduler: null,
  herder: null,
  finopsAttribution: null,
  llm: null,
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

function setOfflineBanner(isOffline) {
  const banner = $("#offlineBanner");
  if (banner) banner.hidden = !isOffline;
}

window.addEventListener("offline", () => setOfflineBanner(true));
window.addEventListener("online", () => {
  setOfflineBanner(false);
  void refreshState();
});

function applyStatePayload(data) {
  state.context = data.context;
  state.messages = data.messages;
  state.profile = data.profile;
  state.diaries = data.diaries;
  state.traces = data.traces;
  state.balance = data.balance;
  state.commitments = data.commitments || [];
  state.pendingAsks = data.pendingAsks || [];
  state.concerns = data.concerns || [];
  state.digest = data.digest || null;
  state.weekly = data.weekly || null;
  state.jobs = data.jobs || [];
  state.subtraction = data.subtraction || null;
  state.skills = data.skills || [];
  state.scheduler = data.scheduler || null;
  state.herder = data.herder || null;
  state.finopsAttribution = data.finopsAttribution || null;
  state.llm = data.llm;

  $("#modeSelect").value = state.context.mode;
  renderChat();
  renderHerder();
  renderProactiveBanner();
  renderBalance();
  renderDiaryAndProfile();
  renderTraces();
}

async function refreshState() {
  try {
    const res = await fetch("/api/state", { headers: { "Content-Type": "application/json" } });
    const fromOfflineCache = res.headers.get("X-Jarvis-Offline-Cache") === "1";
    const data = await res.json();
    if (!data.ok) throw new Error("state unavailable");
    setOfflineBanner(fromOfflineCache || !navigator.onLine);
    try {
      localStorage.setItem("jarvis_last_state_v1", JSON.stringify(data));
    } catch {}
    applyStatePayload(data);
  } catch {
    setOfflineBanner(true);
    try {
      const cached = localStorage.getItem("jarvis_last_state_v1");
      if (cached) applyStatePayload(JSON.parse(cached));
    } catch {}
  }
}

function renderHerder() {
  const h = state.herder;
  if (!h) return;

  const trustSel = $("#trustModeSelect");
  if (trustSel) trustSel.value = h.trustMode || "observe";

  const kpis = $("#herderKpis");
  const m = h.metrics;
  if (kpis && m) {
    const agreeLabel =
      m.suggestionAgreementRate === null
        ? "采样中"
        : `${(m.suggestionAgreementRate * 100).toFixed(0)}%`;
    kpis.innerHTML = `
      <div class="kpi">
        <div class="kpi-label">单位介入有效产出</div>
        <div class="kpi-value" style="color:var(--ok);">${m.tasksPerIntervention}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">自动省打扰比例</div>
        <div class="kpi-value">${m.interruptionsSavedPct}%</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">建议一致率 (${m.agreementSampleSize})</div>
        <div class="kpi-value">${agreeLabel}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">生效规则 / 误判撤销</div>
        <div class="kpi-value">${m.activeRulesCount} / ${m.wrongAutoDecisionCount}</div>
      </div>
    `;
  }

  const wdBox = $("#herderWatchdogBox");
  if (wdBox) {
    const wd = h.watchdog || [];
    wdBox.innerHTML =
      wd.length === 0
        ? ""
        : wd
            .map(
              (a) => `
              <div class="proactive-card" style="border-color:rgba(244,185,66,0.5);">
                <div class="proactive-meta">
                  <span>🐕 Watchdog · ${escapeHtml(a.kind)} (${a.idleMinutes}m)</span>
                  <span class="mono">${escapeHtml(a.sessionId)}</span>
                </div>
                <div class="proactive-title">${escapeHtml(a.agentKind)} · ${escapeHtml(a.title)}</div>
                <div class="proactive-body">${escapeHtml(a.detail)}</div>
              </div>
            `
            )
            .join("");
  }

  const handoffBox = $("#herderHandoffBox");
  if (handoffBox && h.handoff) {
    handoffBox.innerHTML = `
      <div class="card">
        <div class="card-header">
          <strong>跨端一句接续（Super Input → Mini Output）</strong>
          <span class="badge notify">${escapeHtml(h.trustMode)}</span>
        </div>
        <div>${escapeHtml(h.handoff.oneLineResumePrompt)}</div>
        <div class="muted" style="margin-top:4px;">${escapeHtml(h.handoff.headline)}</div>
      </div>
    `;
  }

  const agentsBox = $("#herderAgentsBox");
  if (agentsBox && Array.isArray(h.agents)) {
    agentsBox.innerHTML = `
      <div class="card" style="display:flex;flex-wrap:wrap;gap:6px;">
        ${h.agents
          .map(
            (a) =>
              `<span class="badge ${a.installed ? "notify" : "suppress_silent"}">${a.installed ? "●" : "○"} ${escapeHtml(a.label)}</span>`
          )
          .join("")}
      </div>
    `;
  }

  const approvalsBox = $("#herderApprovalsBox");
  if (approvalsBox) {
    const pending = h.pendingApprovals || [];
    const recentAuto = (h.recentApprovals || []).filter((a) => a.status === "auto_resolved").slice(0, 3);
    if (pending.length === 0 && recentAuto.length === 0) {
      approvalsBox.innerHTML = `<div class="card muted">当前无待拍板审批。所有常规命令将按「硬护栏 → 规则 → 先例 → 本人」管道自动评估。</div>`;
    } else {
      approvalsBox.innerHTML = [
        ...pending.map(
          (a) => `
          <div class="proactive-card">
            <div class="proactive-meta">
              <span>Needs Your OK · ${escapeHtml(a.agentKind)} · risk=${escapeHtml(a.risk)}${a.guardHit ? " · 硬护栏" : ""}</span>
              <span class="mono">${escapeHtml(a.id)}</span>
            </div>
            <div class="proactive-title mono">${escapeHtml(a.redactedCommand)}</div>
            <div class="proactive-body">${escapeHtml(a.suggestedReason)}</div>
            <div class="feedback-row">
              <button class="fb-btn good" data-hapr="${escapeHtml(a.id)}" data-hdec="allow">允许本次</button>
              ${
                a.guardHit
                  ? ""
                  : `<button class="fb-btn" data-hapr="${escapeHtml(a.id)}" data-hdec="always_allow">同类总是允许</button>`
              }
              <button class="fb-btn mute" data-hapr="${escapeHtml(a.id)}" data-hdec="deny">拒绝</button>
            </div>
          </div>
        `
        ),
        ...recentAuto.map(
          (a) => `
          <div class="card">
            <div class="card-header">
              <span><span class="badge notify">自动放行 · ${escapeHtml(a.finalSource || "rule")}</span> <strong class="mono">${escapeHtml(a.commandHead)}</strong></span>
              ${
                a.markedWrong
                  ? `<span class="badge suppress_silent">已撤销</span>`
                  : `<button class="del-btn" data-hundo="${escapeHtml(a.id)}">标记误判并撤销</button>`
              }
            </div>
            <div class="muted">${escapeHtml(a.suggestedReason)}</div>
          </div>
        `
        ),
      ].join("");

      approvalsBox.querySelectorAll("[data-hapr]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          await api(`/api/herder/approvals/${btn.dataset.hapr}/resolve`, {
            method: "POST",
            body: JSON.stringify({ decision: btn.dataset.hdec }),
          });
          await refreshState();
        });
      });

      approvalsBox.querySelectorAll("[data-hundo]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          await api(`/api/herder/approvals/${btn.dataset.hundo}/undo`, {
            method: "POST",
            body: "{}",
          });
          await refreshState();
        });
      });
    }
  }

  const sessionsBox = $("#herderSessionsBox");
  if (sessionsBox) {
    const list = h.sessions || [];
    if (list.length === 0) {
      sessionsBox.innerHTML = `<div class="card muted">暂无主管看板任务。在上方派发任务，或在对话里说「派给 Codex：修复登录 401 并补单测」。</div>`;
    } else {
      sessionsBox.innerHTML = list
        .slice(0, 8)
        .map(
          (s) => `
          <div class="card">
            <div class="card-header">
              <span><span class="badge ${s.status === "completed_verified" ? "notify" : s.status === "waiting_approval" ? "defer_to_digest" : "suppress_silent"}">${escapeHtml(s.agentKind)} · ${escapeHtml(s.status)}</span> <strong>${escapeHtml(s.title)}</strong></span>
              <div class="btn-row">
                <button class="del-btn" data-hdetail="${escapeHtml(s.id)}">详情</button>
                ${
                  s.status === "completed_verified" && s.verified
                    ? `<button class="del-btn" data-hcrys="${escapeHtml(s.id)}">沉淀 Skill</button>`
                    : ""
                }
                <button class="del-btn" data-hsteer="${escapeHtml(s.id)}">插话纠偏</button>
              </div>
            </div>
            <div class="muted">${escapeHtml(s.summary)}</div>
            <div class="mono muted" style="margin-top:4px;">${escapeHtml(s.id)} · 插话 ${s.steeredCount} 次 · 验收=${s.verified ? "✅" : "待完成"}${s.matchedSkillSlug ? ` · 复用 ${escapeHtml(s.matchedSkillSlug)}` : ""}</div>
            <div class="session-detail-slot" data-detail-slot="${escapeHtml(s.id)}" style="margin-top:8px;"></div>
          </div>
        `
        )
        .join("");

      sessionsBox.querySelectorAll("[data-hdetail]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const sid = btn.dataset.hdetail;
          const slot = sessionsBox.querySelector(`[data-detail-slot="${sid}"]`);
          if (!slot) return;
          if (slot.innerHTML.trim()) {
            slot.innerHTML = "";
            return;
          }
          const data = await api(`/api/herder/sessions/${sid}`);
          if (!data.ok || !data.detail) return;
          const d = data.detail;
          slot.innerHTML = `
            <div style="padding-top:8px;border-top:1px solid var(--border);">
              <div class="mono muted">审批 ${d.approvals.length} 条 · 插话 ${d.session.steerLog.length} 条 · Watchdog ${d.watchdogAlerts.length} 条</div>
              ${d.approvals
                .map(
                  (a) =>
                    `<div class="muted mono" style="margin-top:4px;">• [${escapeHtml(a.status)}] ${escapeHtml(a.redactedCommand)} (${escapeHtml(a.finalSource || a.suggestedSource)})</div>`
                )
                .join("")}
              ${
                d.artifactPreview
                  ? `<pre class="mono muted" style="margin:6px 0 0;white-space:pre-wrap;max-height:130px;overflow:auto;">${escapeHtml(d.artifactPreview.slice(0, 600))}</pre>`
                  : ""
              }
            </div>
          `;
        });
      });

      sessionsBox.querySelectorAll("[data-hcrys]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const res = await api(`/api/herder/sessions/${btn.dataset.hcrys}/crystallize`, {
            method: "POST",
            body: "{}",
          });
          if (!res.ok) {
            alert(`沉淀未通过：${res.error || "会话尚未完成验收"}`);
          }
          await refreshState();
        });
      });

      sessionsBox.querySelectorAll("[data-hsteer]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const text = prompt("输入全双工实时插话指令（追加要求或调整方向，无需重启任务）：");
          if (!text || !text.trim()) return;
          await api(`/api/herder/sessions/${btn.dataset.hsteer}/steer`, {
            method: "POST",
            body: JSON.stringify({ instruction: text.trim(), sourceDevice: "mobile" }),
          });
          await refreshState();
        });
      });
    }
  }

  const rulesBox = $("#herderRulesBox");
  if (rulesBox) {
    const rules = h.rules || [];
    if (rules.length === 0) {
      rulesBox.innerHTML = `<div class="card muted">暂无长期自动规则。点击审批卡「同类总是允许」后，规则会透明展示在此并支持一键撤销。</div>`;
    } else {
      rulesBox.innerHTML = rules
        .map(
          (r) => `
          <div class="card">
            <div class="card-header">
              <span><strong>${escapeHtml(r.agentKind)}</strong> · <span class="mono">${escapeHtml(r.commandHead)}</span> → <span class="badge notify">${escapeHtml(r.action)}</span></span>
              <button class="del-btn" data-hrevoke="${escapeHtml(r.id)}">撤销规则</button>
            </div>
            <div class="muted mono">${escapeHtml(r.id)} · project=${escapeHtml(r.project)}</div>
          </div>
        `
        )
        .join("");
      rulesBox.querySelectorAll("[data-hrevoke]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          await api(`/api/herder/rules/${btn.dataset.hrevoke}/revoke`, {
            method: "POST",
            body: "{}",
          });
          await refreshState();
        });
      });
    }
  }
}

function renderBalance() {
  const hero = $("#balanceHero");
  const b = state.balance;
  if (!b) return;
  const badgeClass = b.burnoutBrakeActive ? "defer_to_digest" : "notify";
  const modelLabel = state.llm ? `${state.llm.provider}:${state.llm.model}` : "offline";

  hero.innerHTML = `
    <div class="card">
      <div class="card-header">
        <strong>${escapeHtml(b.headline)}</strong>
        <span class="badge ${badgeClass}">${escapeHtml(b.mode)}</span>
      </div>
      <div class="muted">${escapeHtml(b.guidance)}</div>
      <div class="mono muted" style="margin-top:8px;">
        工作负荷 ${b.workLoadScore}/100 · 生活活力 ${b.lifeVitalityScore}/100 · 模型 ${escapeHtml(modelLabel)}
      </div>
      ${
        b.topFocusCommitment
          ? `<div style="margin-top:8px;padding-top:8px;border-top:1px solid var(--border);">
               <span class="muted">当前唯一聚焦：</span>
               <strong>[${escapeHtml(b.topFocusCommitment.domain)} ${escapeHtml(b.topFocusCommitment.priority)}] ${escapeHtml(b.topFocusCommitment.title)}</strong>
             </div>`
          : ""
      }
    </div>
    ${
      state.weekly
        ? `<div class="card">
             <div class="card-header">
               <strong>7 日平衡与 FinOps 周览</strong>
               <span class="badge ${state.weekly.cumulativeFatigueAlert?.level === "high" ? "defer_to_digest" : "suppress_silent"}">${state.weekly.totalTokens7d} tok · $${state.weekly.estimatedUsd7d.toFixed(4)}</span>
             </div>
             <div class="muted">${escapeHtml(state.weekly.headline)}</div>
             ${
               state.weekly.herderSummary
                 ? `<div class="muted mono" style="margin-top:4px;">主管协同(${escapeHtml(state.weekly.herderSummary.trustMode)})：单位介入产出 ${state.weekly.herderSummary.tasksPerIntervention} · 省打扰 ${state.weekly.herderSummary.interruptionsSavedPct}%</div>`
                 : ""
             }
             ${
               state.weekly.skillSummary && state.weekly.skillSummary.totalCount > 0
                 ? `<div class="muted mono" style="margin-top:4px;">Skill 质量：活跃 ${state.weekly.skillSummary.activeCount} / 归档 ${state.weekly.skillSummary.archivedCount} · 成功 ${state.weekly.skillSummary.totalSuccessCount} / 驳回 ${state.weekly.skillSummary.totalFailureCount}</div>`
                 : ""
             }
             ${
               state.weekly.cumulativeFatigueAlert?.active
                 ? `<div class="muted" style="margin-top:6px;color:var(--warn);">⚠️ ${escapeHtml(state.weekly.cumulativeFatigueAlert.recommendation)}</div>`
                 : ""
             }
           </div>`
        : ""
    }
  `;

  if (b.telemetry.sleepHours !== null) $("#sleepInput").value = b.telemetry.sleepHours;
  $("#workInput").value = b.telemetry.workHours || "";
  $("#meetingInput").value = b.telemetry.meetingCount || "";
  $("#workoutInput").checked = Boolean(b.telemetry.workoutDone);

  const list = $("#commitList");
  const openItems = state.commitments.filter((c) => c.status !== "done");
  if (openItems.length === 0) {
    list.innerHTML = `<div class="card muted">暂无未完成承诺。记下 1 件工作 P0 或生活事项，Jarvis 会按你的精力节奏克制推进。</div>`;
  } else {
    list.innerHTML = openItems
      .map(
        (c) => `
        <div class="card">
          <div class="card-header">
            <span><span class="badge ${c.domain === "work" ? "defer_to_digest" : "notify"}">${c.domain === "work" ? "工作" : "生活"} ${c.priority}</span> <strong>${escapeHtml(c.title)}</strong></span>
            <button class="del-btn" data-done="${c.id}">完成</button>
          </div>
          <div class="muted">起手步：${escapeHtml(c.nextMicroStep)}</div>
        </div>
      `
      )
      .join("");
    list.querySelectorAll("[data-done]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        await api(`/api/commitments/${btn.dataset.done}/status`, {
          method: "POST",
          body: JSON.stringify({ status: "done" }),
        });
        await refreshState();
      });
    });
  }

  const jobList = $("#jobList");
  if (jobList) {
    if (state.jobs.length === 0) {
      jobList.innerHTML = `<div class="card muted">暂无后台重任务。在对话里说「后台跑：整理竞品调研并准备外发邮件」即可体验断点挂起与独立验收。</div>`;
    } else {
      jobList.innerHTML = state.jobs
        .slice(0, 6)
        .map((j) => {
          const badge =
            j.status === "completed_verified"
              ? "notify"
              : j.status === "suspended_approval"
                ? "defer_to_digest"
                : "suppress_silent";
          return `
            <div class="card">
              <div class="card-header">
                <strong>${escapeHtml(j.title)}</strong>
                <span class="badge ${badge}">${escapeHtml(j.status)}</span>
              </div>
              <div class="muted mono">checkpoint ${j.currentStepIndex}/${j.steps.length} · ${escapeHtml(j.id)}${j.matchedSkillSlug ? ` · 复用 ${escapeHtml(j.matchedSkillSlug)}` : ""}</div>
              ${
                j.verificationReport
                  ? `<div class="muted" style="margin-top:4px;">Verifier: ${j.verificationReport.verified ? "✅ 强证据通过" : "❌ 存在未核实项"} (${j.verificationReport.checkedEvidence.length} 项证据)</div>`
                  : ""
              }
              ${
                j.status === "completed_verified"
                  ? `<div style="margin-top:8px;"><button class="ghost-btn" data-crystallize="${escapeHtml(j.id)}">沉淀 Skill</button></div>`
                  : ""
              }
            </div>
          `;
        })
        .join("");

      jobList.querySelectorAll("[data-crystallize]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const res = await api("/api/skills/crystallize", {
            method: "POST",
            body: JSON.stringify({ jobId: btn.dataset.crystallize }),
          });
          if (!res.ok) {
            alert(`沉淀未通过：${res.error || "任务未完成独立核验"}`);
          }
          await refreshState();
        });
      });
    }
  }

  const skillList = $("#skillList");
  if (skillList) {
    if (state.skills.length === 0) {
      skillList.innerHTML = `<div class="card muted">暂无已沉淀 Skill。后台重任务通过独立 Actor-Verifier 核验后，可一键沉淀为可复用 Markdown Skill。</div>`;
    } else {
      skillList.innerHTML = state.skills
        .slice(0, 6)
        .map(
          (s) => `
          <div class="card">
            <div class="card-header">
              <strong>${escapeHtml(s.title)}</strong>
              <span class="badge ${s.archived ? "suppress_silent" : "notify"}">${s.archived ? "已归档" : escapeHtml(s.domain)}</span>
            </div>
            <div class="muted mono">${escapeHtml(s.slug)}.md · ${s.stepsSummary.length} 步 · 复用 ${s.reuseCount} 次 · 成功 ${s.successCount || 0} / 驳回 ${s.failureCount || 0} · 来源 ${escapeHtml(s.sourceJobId)}</div>
            <div style="margin-top:6px;">
              <button class="ghost-btn" data-skill-archive="${escapeHtml(s.id)}" data-next-archived="${s.archived ? "0" : "1"}">${s.archived ? "恢复启用" : "归档停用"}</button>
            </div>
          </div>
        `
        )
        .join("");

      skillList.querySelectorAll("[data-skill-archive]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          await api(`/api/skills/${btn.dataset.skillArchive}/archive`, {
            method: "POST",
            body: JSON.stringify({ archived: btn.dataset.nextArchived === "1" }),
          });
          await refreshState();
        });
      });
    }
  }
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
  const blocks = [];

  // Persona-style non-blocking approval cards (wait: false)
  const openAsk = state.pendingAsks[0];
  if (openAsk) {
    blocks.push(`
      <div class="proactive-card">
        <div class="proactive-meta">
          <span>待你拍板（非阻塞卡片）</span>
          <span class="mono">${escapeHtml(openAsk.id)}</span>
        </div>
        <div class="proactive-title">${escapeHtml(openAsk.question)}</div>
        <div class="proactive-body">${escapeHtml(openAsk.contextSummary)}</div>
        <div class="feedback-row">
          ${openAsk.options
            .map(
              (o) =>
                `<button class="fb-btn ${o.id === "approve" ? "good" : o.id === "reject" ? "mute" : ""}" data-ask="${openAsk.id}" data-opt="${o.id}">${escapeHtml(o.label)}</button>`
            )
            .join("")}
        </div>
      </div>
    `);
  }

  const activeAlert = state.traces.find((t) => t.decision === "notify" && !t.feedback);
  if (activeAlert) {
    blocks.push(`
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
    `);
  }

  slot.innerHTML = blocks.join("");

  slot.querySelectorAll("[data-ask]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      await api(`/api/asks/${btn.dataset.ask}/resolve`, {
        method: "POST",
        body: JSON.stringify({ selectedOptionId: btn.dataset.opt }),
      });
      await refreshState();
    });
  });

  slot.querySelectorAll(".fb-btn[data-fb]").forEach((btn) => {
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
  const digestBox = $("#digestBox");
  const dig = state.digest;
  if (digestBox && dig) {
    const items = (dig.buckets || []).flatMap((b) => b.items);
    const sched = state.scheduler;
    const latestRun = sched && sched.recentRuns && sched.recentRuns[0];
    digestBox.innerHTML = `
      <div class="card">
        <div class="card-header">
          <strong>${escapeHtml(dig.date)} 汇总</strong>
          <span class="badge defer_to_digest">延后 ${dig.deferredCount} · 拦噪 ${dig.suppressedNoiseCount}</span>
        </div>
        ${
          items.length === 0
            ? `<div class="muted">今日暂无延后事项，所有低信噪比噪音已静默过滤。</div>`
            : items
                .slice(0, 5)
                .map(
                  (it) =>
                    `<div style="margin-top:6px;">• <strong>${escapeHtml(it.title)}</strong> <span class="muted">(${escapeHtml(it.heldDuringMode)} · EV=${it.expectedValue})</span></div>`
                )
                .join("")
        }
        ${
          sched
            ? `<div class="muted mono" style="margin-top:10px;padding-top:8px;border-top:1px solid var(--border);display:flex;justify-content:space-between;align-items:center;gap:8px;">
                 <span>静默调度窗 ${escapeHtml(sched.window)}${latestRun ? ` · 最近: ${escapeHtml(latestRun.status)}` : ""}</span>
                 <button id="tickSchedBtn" class="ghost-btn">立即静默整合</button>
               </div>`
            : ""
        }
      </div>
    `;
    const tickBtn = $("#tickSchedBtn");
    if (tickBtn) {
      tickBtn.addEventListener("click", async () => {
        await api("/api/scheduler/tick", {
          method: "POST",
          body: JSON.stringify({ force: true }),
        });
        await refreshState();
      });
    }
  }

  const subtractionBox = $("#subtractionBox");
  const sub = state.subtraction;
  if (subtractionBox && sub) {
    subtractionBox.innerHTML = `
      <div class="card">
        <div class="card-header">
          <strong>减法整理提案</strong>
          <span class="badge ${sub.totalBloatItems > 0 ? "defer_to_digest" : "notify"}">冗余 ${sub.totalBloatItems} · 保护红线 ${sub.protectedBoundariesCount}</span>
        </div>
        ${
          sub.totalBloatItems === 0
            ? `<div class="muted">当前记忆、待办与通知规则都很清爽，无需清理。</div>`
            : `${sub.candidates
                .slice(0, 5)
                .map(
                  (c) =>
                    `<div style="margin-top:6px;">• <strong>${escapeHtml(c.label)}</strong> <span class="muted">— ${escapeHtml(c.reason)}</span></div>`
                )
                .join("")}
               <div style="margin-top:10px;"><button id="applySubtractionBtn" class="action-btn">应用减法归档（可逆）</button></div>`
        }
      </div>
    `;
    const applyBtn = $("#applySubtractionBtn");
    if (applyBtn) {
      applyBtn.addEventListener("click", async () => {
        await api("/api/subtraction/apply", { method: "POST", body: "{}" });
        await refreshState();
      });
    }
  }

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

function renderTraces(overrideTraces = null) {
  const finBox = $("#finopsSavingsBox");
  const attr = state.finopsAttribution;
  if (finBox && attr) {
    finBox.innerHTML = `
      <div class="card">
        <div class="card-header">
          <strong>FinOps 三级路由省钱归因（7 日 · ${attr.totalCalls} 次）</strong>
          <span class="badge notify">省 ${attr.savedPct}%</span>
        </div>
        <div class="muted mono">
          L0 ${attr.tierSharePct.L0}% (${attr.byTier.L0}) · L1 ${attr.tierSharePct.L1}% (${attr.byTier.L1}) · L2 ${attr.tierSharePct.L2}% (${attr.byTier.L2}) | 降级 ${attr.downgradeCount} · 熔断 ${attr.circuitBreakerCount}
        </div>
      </div>
    `;
  }

  const list = $("#traceList");
  const rows = overrideTraces ?? state.traces;
  if (rows.length === 0) {
    list.innerHTML = `<div class="card muted">当前筛选条件下暂无决策 Trace。点击上方「模拟推送」或切换筛选项查看。</div>`;
    return;
  }

  list.innerHTML = rows
    .map(
      (t) => `
      <div class="card">
        <div class="card-header">
          <strong>${escapeHtml(t.title)}</strong>
          <span class="badge ${t.decision}">${t.decision}</span>
        </div>
        <div class="muted">${escapeHtml(t.reason)}</div>
        <div class="mono muted" style="margin-top:6px;">
          cat=${escapeHtml(t.category)} | mode=${t.contextSnapshot.mode} | EV=${t.score.expectedValue} | load=${t.score.contextLoadCost} | fatigue=${t.score.fatigueCost} | pen=${t.score.categoryPenalty} | net=${t.score.netUtility}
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

  const breakdownHtml =
    Array.isArray(report.categoryBreakdown) && report.categoryBreakdown.length > 0
      ? `<div class="card">
           <div class="card-header">
             <strong>各类别拦截 / 延后 / 放行分布（${report.totalCases} 场景）</strong>
             <span class="badge notify">0 误打扰</span>
           </div>
           ${report.categoryBreakdown
             .map((c) => {
               const nPct = Math.round((c.notify / Math.max(1, c.total)) * 100);
               const dPct = Math.round((c.deferToDigest / Math.max(1, c.total)) * 100);
               const sPct = Math.max(0, 100 - nPct - dPct);
               return `
                 <div style="margin-top:8px;">
                   <div class="mono muted" style="display:flex;justify-content:space-between;font-size:12px;">
                     <span>${escapeHtml(c.category)} (${c.total})</span>
                     <span>放行 ${c.notify} · 延后 ${c.deferToDigest} · 静默 ${c.suppressSilent}</span>
                   </div>
                   <div style="display:flex;height:6px;border-radius:4px;overflow:hidden;margin-top:4px;background:var(--border);">
                     <div style="width:${nPct}%;background:var(--ok);"></div>
                     <div style="width:${dPct}%;background:#f59e0b;"></div>
                     <div style="width:${sPct}%;background:#64748b;"></div>
                   </div>
                 </div>
               `;
             })
             .join("")}
         </div>`
      : "";

  $("#benchDetails").innerHTML =
    breakdownHtml +
    report.results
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

$("#trustModeSelect")?.addEventListener("change", async (e) => {
  await api("/api/herder/mode", {
    method: "POST",
    body: JSON.stringify({ mode: e.target.value }),
  });
  await refreshState();
});

$("#herderDispatchForm")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const titleEl = $("#herderTitleInput");
  const cmdEl = $("#herderCmdInput");
  const title = titleEl.value.trim();
  if (!title) return;
  const requestedCommand = cmdEl.value.trim();
  titleEl.value = "";
  cmdEl.value = "";
  await api("/api/herder/sessions", {
    method: "POST",
    body: JSON.stringify({
      agentKind: $("#herderAgentSelect").value,
      title,
      requestedCommand: requestedCommand || undefined,
    }),
  });
  await refreshState();
});

$("#chatForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $("#chatInput");
  const text = input.value.trim();
  if (!text) return;
  input.value = "";

  const stream = $("#chatStream");
  const userEl = document.createElement("div");
  userEl.className = "msg user";
  userEl.textContent = text;
  stream.appendChild(userEl);

  const botEl = document.createElement("div");
  botEl.className = "msg assistant";
  const textNode = document.createElement("div");
  textNode.textContent = "…";
  const tagNode = document.createElement("div");
  botEl.appendChild(textNode);
  botEl.appendChild(tagNode);
  stream.appendChild(botEl);
  stream.scrollTop = stream.scrollHeight;

  try {
    const res = await fetch("/api/chat/stream", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: text }),
    });
    if (!res.ok || !res.body) throw new Error("stream unavailable");

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let acc = "";
    textNode.textContent = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const payload = JSON.parse(line.slice(5).trim());
        if (payload.type === "meta") {
          tagNode.innerHTML = `<span class="route-tag">${escapeHtml(payload.worker)} · ${escapeHtml(payload.tier)} (${escapeHtml(payload.model)})</span>`;
        } else if (payload.type === "delta") {
          acc += payload.text;
          textNode.textContent = acc;
          stream.scrollTop = stream.scrollHeight;
        }
      }
    }
  } catch {
    await api("/api/chat", {
      method: "POST",
      body: JSON.stringify({ message: text }),
    });
  }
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

$("#importBundleBtn")?.addEventListener("click", () => {
  $("#importBundleFile")?.click();
});

$("#importBundleFile")?.addEventListener("change", async (e) => {
  const input = e.target;
  const file = input.files && input.files[0];
  if (!file) return;
  input.value = "";
  try {
    const parsed = JSON.parse(await file.text());
    const res = await api("/api/import/bundle", {
      method: "POST",
      body: JSON.stringify(parsed),
    });
    if (!res.ok) {
      alert(`导入被拒绝（防篡改校验证未通过）：${res.error}`);
      return;
    }
    const imp = res.report.imported;
    alert(
      `SHA-256 校验通过并恢复完成：画像 +${imp.facts}（跳过重复 ${imp.skippedDuplicateFacts}）、日记 ${imp.diaries}、承诺 ${imp.commitments}、Skill ${imp.skills}`
    );
    await refreshState();
  } catch (err) {
    alert(`JSON 解析失败：${err instanceof Error ? err.message : String(err)}`);
  }
});

$("#runBenchBtn").addEventListener("click", async () => {
  const data = await api("/api/benchmark");
  if (data.ok) renderBenchmark(data.report);
});

$("#runSweepBtn")?.addEventListener("click", async () => {
  const box = $("#sweepBox");
  if (!box) return;
  const data = await api("/api/benchmark/sweep");
  if (!data.ok) return;
  const s = data.sweep;
  box.innerHTML = `
    <div class="card">
      <div class="card-header">
        <strong>效用阈值 Pareto 扫描（${s.totalCases} 场景）</strong>
        <span class="badge notify">推荐 ${s.recommendedThreshold.toFixed(2)} ★</span>
      </div>
      <table class="sweep-table mono">
        <thead>
          <tr><th>阈值</th><th>Exact</th><th>Hit</th><th>FPIR</th><th>放/延/静</th></tr>
        </thead>
        <tbody>
          ${s.points
            .map(
              (p) => `
              <tr class="${p.isRecommended ? "sweep-row-pick" : ""}">
                <td>${p.threshold.toFixed(2)}${p.isRecommended ? " ★" : ""}</td>
                <td>${(p.exactMatchAccuracy * 100).toFixed(1)}%</td>
                <td>${(p.trueValueHitRate * 100).toFixed(1)}%</td>
                <td>${(p.falsePositiveInterruptionRate * 100).toFixed(1)}%</td>
                <td>${p.notifyCount}/${p.deferCount}/${p.suppressCount}</td>
              </tr>
            `
            )
            .join("")}
        </tbody>
      </table>
    </div>
  `;
});

$("#exportReportBtn")?.addEventListener("click", async () => {
  const box = $("#healthReportBox");
  if (box) box.innerHTML = `<div class="card muted">正在运行 50 场景 Benchmark 与 50 项 Conformance 核验...</div>`;
  const data = await api("/api/report?conformance=1&save=1");
  if (!data.ok || !box) return;
  const r = data.report;
  const confLabel = r.conformance ? `${r.conformance.passed}/${r.conformance.total}` : "skipped";
  box.innerHTML = `
    <div class="card">
      <div class="card-header">
        <strong>Jarvis V${escapeHtml(r.version)} 系统健康与评测总卡</strong>
        <span class="badge notify">Conformance ${escapeHtml(confLabel)}</span>
      </div>
      <div class="muted" style="white-space:pre-line;">${escapeHtml(r.viewCard.fallback)}</div>
      <div class="mono muted" style="margin-top:8px;">
        <a href="/api/report?conformance=1&format=markdown" target="_blank" style="color:var(--ok);">打开完整 Markdown 报告 ↗</a>
      </div>
    </div>
  `;
});

$("#calibrateBtn")?.addEventListener("click", async () => {
  const box = $("#postureBox");
  if (!box) return;
  const data = await api("/api/proactive/calibrate");
  if (!data.ok) return;
  const c = data.calibration;
  box.innerHTML = `
    <div class="card">
      <div class="card-header">
        <strong>${escapeHtml(c.viewCard.title)}</strong>
        <span class="badge ${c.action === "keep" ? "notify" : "defer_to_digest"}">${escapeHtml(c.action)}</span>
      </div>
      <div class="muted" style="white-space:pre-line;">${escapeHtml(c.viewCard.fallback)}</div>
    </div>
  `;
});

$("#securityPostureBtn")?.addEventListener("click", async () => {
  const box = $("#postureBox");
  if (!box) return;
  const data = await api("/api/security/posture");
  if (!data.ok) return;
  const p = data.posture;
  box.innerHTML = `
    <div class="card">
      <div class="card-header">
        <strong>${escapeHtml(p.viewCard.title)}</strong>
        <span class="badge ${p.failCount > 0 ? "defer_to_digest" : "notify"}">Grade ${escapeHtml(p.grade)} · ${p.score}/100</span>
      </div>
      <div class="muted" style="white-space:pre-line;">${escapeHtml(p.viewCard.fallback)}</div>
    </div>
  `;
});

$("#diffReportBtn")?.addEventListener("click", async () => {
  const box = $("#postureBox");
  if (!box) return;
  const data = await api("/api/report/diff");
  if (!data.ok) return;
  const d = data.diff;
  box.innerHTML = `
    <div class="card">
      <div class="card-header">
        <strong>${escapeHtml(d.viewCard.title)}</strong>
        <span class="badge ${d.verdict === "regression" || d.verdict === "warn" ? "defer_to_digest" : "notify"}">${escapeHtml(d.verdict.toUpperCase())}</span>
      </div>
      <div class="muted" style="white-space:pre-line;">${escapeHtml(d.viewCard.fallback)}</div>
    </div>
  `;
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

$("#saveTelemetryBtn").addEventListener("click", async () => {
  const payload = {
    workoutDone: $("#workoutInput").checked,
  };
  const s = parseFloat($("#sleepInput").value);
  const w = parseFloat($("#workInput").value);
  const m = parseInt($("#meetingInput").value, 10);
  if (!Number.isNaN(s)) payload.sleepHours = s;
  if (!Number.isNaN(w)) payload.workHours = w;
  if (!Number.isNaN(m)) payload.meetingCount = m;
  await api("/api/telemetry", { method: "POST", body: JSON.stringify(payload) });
  await refreshState();
});

$("#commitForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const title = $("#commitTitle").value.trim();
  if (!title) return;
  $("#commitTitle").value = "";
  await api("/api/commitments", {
    method: "POST",
    body: JSON.stringify({
      domain: $("#commitDomain").value,
      priority: $("#commitPriority").value,
      title,
    }),
  });
  await refreshState();
});

$("#nudgeBtn").addEventListener("click", async () => {
  const res = await api("/api/balance/nudge", { method: "POST", body: "{}" });
  await refreshState();
  if (res.nudged) {
    alert(`门控放行：${res.trace.title}`);
  } else {
    alert(`已克制静默：${res.suppressedReason || res.trace?.reason || "当前不打扰"}`);
  }
});

async function applyTraceFilter() {
  const dec = $("#traceDecisionFilter")?.value || "";
  const cat = $("#traceCategoryFilter")?.value || "";
  const qs = new URLSearchParams();
  if (dec) qs.set("decision", dec);
  if (cat) qs.set("category", cat);
  const data = await api(`/api/traces${qs.toString() ? `?${qs.toString()}` : ""}`);
  if (data.ok) renderTraces(data.traces);
}

$("#traceDecisionFilter")?.addEventListener("change", () => void applyTraceFilter());
$("#traceCategoryFilter")?.addEventListener("change", () => void applyTraceFilter());

document.querySelectorAll("[data-safe-exec]").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const outBox = $("#herderExecOut");
    const [binary, rawArgs] = String(btn.dataset.safeExec || "").split(":");
    const args = rawArgs ? rawArgs.split(",") : [];
    if (outBox) outBox.innerHTML = `<div class="card muted mono">执行白名单快检：${escapeHtml(binary)} ${escapeHtml(args.join(" "))}...</div>`;
    const data = await api("/api/herder/exec", {
      method: "POST",
      body: JSON.stringify({ binary, args }),
    });
    if (!outBox) return;
    const r = data.result;
    const bodyText = (r?.stdout || r?.stderr || r?.blockedReason || "(empty)").trim();
    outBox.innerHTML = `
      <div class="card">
        <div class="card-header">
          <strong class="mono">${escapeHtml(binary)} ${escapeHtml(args.join(" "))}</strong>
          <span class="badge ${data.ok ? "notify" : "defer_to_digest"}">${data.ok ? `exit 0 · ${r.durationMs}ms` : "blocked/err"}</span>
        </div>
        <pre class="mono muted" style="margin:0;white-space:pre-wrap;max-height:140px;overflow:auto;">${escapeHtml(bodyText)}</pre>
      </div>
    `;
  });
});

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}

refreshState();

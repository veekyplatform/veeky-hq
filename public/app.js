// Veeky HQ — client
import { mountOffice } from "/office.js";

const $ = (id) => document.getElementById(id);
const state = { agents: [], tasks: [], projects: [], messages: [], events: [], artifacts: [], reviews: [], reports: {}, company: "Veeky HQ" };
let office = null;
let filter = "all";
let busy = false;
let pollTimer = null;
let pendingPlan = null;
let officeSig = "";
let MGR = "محسن";

/* The manager's name comes from settings (settings key manager_name), never hardcoded. */
function applyManagerName() {
  const name = MGR;
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
  const hits = [];
  while (walk.nextNode()) {
    const n = walk.currentNode;
    if (n.nodeValue && n.nodeValue.includes("جون")) hits.push(n);
  }
  for (const n of hits) n.nodeValue = n.nodeValue.split("جون").join(name);
  for (const el of document.querySelectorAll("[placeholder]")) {
    if (el.getAttribute("placeholder").includes("جون"))
      el.setAttribute("placeholder", el.getAttribute("placeholder").split("جون").join(name));
  }
  for (const el of document.querySelectorAll("[title]")) {
    if (el.getAttribute("title").includes("جون"))
      el.setAttribute("title", el.getAttribute("title").split("جون").join(name));
  }
}

/* The only voice in the app: Gemini TTS (Charon) played by /api/tts when the user
   presses the hear button. No browser speech, and nothing plays on its own. */
let currentAudio = null;

function stopTts() {
  if (currentAudio) {
    try { currentAudio.pause(); } catch {}
    currentAudio = null;
  }
}

async function playTts(text, btn) {
  const label = btn ? btn.dataset.label || btn.textContent : "";
  if (btn) btn.dataset.label = label;
  stopTts();
  if (btn) { btn.disabled = true; btn.textContent = "…"; }
  let audio = null;
  try {
    const res = await fetch("/api/tts", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: String(text).slice(0, 700) }),
    });
    if (!res.ok) throw new Error("tts " + res.status);
    const url = URL.createObjectURL(await res.blob());
    audio = new Audio(url);
    audio.onended = () => URL.revokeObjectURL(url);
    currentAudio = audio;
    await audio.play();
  } catch {
    if (audio) { try { audio.pause(); } catch {} }
    currentAudio = null;
    if (btn) {
      btn.textContent = "الصوت مش متاح";
      setTimeout(() => { btn.textContent = label; }, 1800);
      return;
    }
  } finally {
    if (btn) btn.disabled = false;
  }
  if (btn) btn.textContent = label;
}

/* ------------------------------ api helpers ------------------------------ */

async function api(path, opts = {}) {
  const res = await fetch(path, {
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    ...opts,
  });
  let data = {};
  try {
    data = await res.json();
  } catch {
    data = {};
  }
  return { status: res.status, data };
}

/* --------------------------------- gate ---------------------------------- */

function showGate(setupRequired) {
  $("gate").classList.remove("hidden");
  $("app").classList.add("hidden");
  $("gateTitle").textContent = state.company || "Veeky HQ";
  $("gateSub").textContent = setupRequired ? "أول مرة نفتح المقر. اعمل كلمة سر للفريق." : "المقر مقفول. اكتب كلمة سر الفريق.";
  $("gateBtn").textContent = setupRequired ? "اعمل المقر" : "افتح المقر";
  $("gatePassword2").classList.toggle("hidden", !setupRequired);
  $("gate").dataset.setup = setupRequired ? "1" : "0";
}

$("gateForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const setupRequired = $("gate").dataset.setup === "1";
  const pwd = $("gatePassword").value;
  const pwd2 = $("gatePassword2").value;
  $("gateError").textContent = "";

  if (setupRequired) {
    if (pwd.length < 6) return ($("gateError").textContent = "كلمة السر 6 حروف على الأقل.");
    if (pwd !== pwd2) return ($("gateError").textContent = "الكلمتين مش زي بعض.");
    const r = await api("/api/auth/setup", { method: "POST", body: JSON.stringify({ password: pwd }) });
    if (!r.data.ok && r.data.error !== "already_setup") {
      return ($("gateError").textContent = "مش قادر أعمل المقر: " + (r.data.error || r.status));
    }
  }
  const r = await api("/api/auth/login", { method: "POST", body: JSON.stringify({ password: pwd }) });
  if (!r.data.ok) return ($("gateError").textContent = "كلمة السر غلط.");
  await boot();
applyManagerName();
});

/* --------------------------------- boot ---------------------------------- */

async function boot() {
  const r = await api("/api/state");
  if (r.status === 401 || (r.data && r.data.needLogin)) {
    showGate(!!(r.data && r.data.setupRequired));
    return;
  }
  $("gate").classList.add("hidden");
  $("app").classList.remove("hidden");
  document.querySelector(".layout").setAttribute("data-panel", "stage");
  applyState(r.data);
  startPolling();
}

function startPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(refresh, 2600);
}

async function refresh() {
  const r = await api("/api/state");
  if (r.status === 401) {
    showGate(false);
    return;
  }
  if (r.data && r.data.ok) applyState(r.data);
}

const inflight = new Set();

async function kickQueued() {
  const queued = (state.tasks || []).filter((t) => t.status === "queued" && t.assignee && !inflight.has(t.id));
  for (const t of queued) {
    if (inflight.size >= 2) break;
    inflight.add(t.id);
    t.status = "working"; // optimistic, the server confirms on the next poll
    fetch(`/api/tasks/${t.id}/execute`, { method: "POST", credentials: "same-origin" })
      .catch(() => {})
      .finally(() => {
        inflight.delete(t.id);
        refresh();
      });
  }
}

function applyState(data) {
  Object.assign(state, data);
  MGR = state.manager || "محسن";

  const sig = (state.agents || []).map((x) => x.id).join(",");
  if (sig && (!office || sig !== officeSig)) {
    if (office) office.destroy();
    office = mountOffice($("office"), { onSelect: openAgentSheet, agents: state.agents });
    officeSig = sig;
  }
  $("brandName").textContent = state.company || "Veeky HQ";
  document.title = (state.company || "Veeky HQ") + " — مقر الشركة";

  const rep = state.reports || {};
  $("statWorking").textContent = rep.working || 0;
  $("statQueued").textContent = rep.queued || 0;
  $("statDone").textContent = rep.done || 0;
  const usageRows = (state.usage && state.usage.rows) || (Array.isArray(state.usage) ? state.usage : []);
  const callsToday = usageRows.reduce((n, u) => n + (u.calls || 0), 0);
  if ($("statCalls")) $("statCalls").textContent = callsToday;
  if ($("statErrors")) $("statErrors").textContent = state.errors15 || 0;

  office?.update({ agents: state.agents, tasks: state.tasks, events: state.events });
  applyManagerName();

  renderMessages();
  renderTasks();
  renderReports();
  renderAssigneeSelect();
  renderTicker();
  renderMobileTeam();
  renderUsage();
  kickQueued();
}

/* -------------------------------- messages ------------------------------- */

let renderedMsgCount = 0;
function renderMessages() {
  const box = $("messages");
  const msgs = state.messages || [];
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  box.innerHTML = "";
  for (const m of msgs) {
    const wrap = document.createElement("div");
    wrap.className = "msg " + (m.role === "user" ? "user" : "manager");
    const b = document.createElement("div");
    b.className = "bubble";
    b.textContent = m.content;
    wrap.appendChild(b);
    if (m.role !== "user") {
      const meta = document.createElement("div");
      meta.className = "meta";
      meta.textContent = (m.agent_id === "john" ? MGR : m.agent_id || MGR) + (m.model ? " · " + m.model : "");
      const hear = document.createElement("button");
      hear.type = "button";
      hear.className = "icon-btn hear";
      hear.textContent = "اسمع";
      hear.title = "اسمع الرد بصوت Charon";
      hear.addEventListener("click", () => playTts(m.content, hear));
      meta.appendChild(document.createTextNode(" "));
      meta.appendChild(hear);
      wrap.appendChild(meta);
    }
    box.appendChild(wrap);
  }
  if (pendingPlan) {
    const card = document.createElement("div");
    card.className = "plan-card";
    const auto = !!pendingPlan.auto;
    card.innerHTML = `
      <div class="plan-head">خطة: ${escapeHtml(pendingPlan.title)}</div>
      <div class="plan-meta">${pendingPlan.tasks} مهمة · ${pendingPlan.mode === "own" ? "كل موظف مشروع" : "مشروع متقسم"} — ${auto ? "الفريق بيشتغل عليها دلوقتي، تابعها في لوحة المهام" : "راجعها في لوحة المهام قبل التنفيذ"}</div>
      <div class="plan-actions">
        ${auto ? "" : '<button class="primary" id="approvePlan" type="button">وافق ونفّذ</button>'}
        <button class="ghost" id="dismissPlan" type="button">${auto ? "تمام" : "بعدين"}</button>
      </div>`;
    box.appendChild(card);
  }
  if (busy) {
    const wrap = document.createElement("div");
    wrap.className = "msg manager pending";
    const b = document.createElement("div");
    b.className = "bubble";
    b.textContent = MGR + " بيكتب…";
    wrap.appendChild(b);
    box.appendChild(wrap);
  }
  $("approvePlan")?.addEventListener("click", async () => {
    if (!pendingPlan) return;
    await api(`/api/projects/${pendingPlan.id}/approve`, { method: "POST" });
    pendingPlan = null;
    await refresh();
  });
  $("dismissPlan")?.addEventListener("click", () => { pendingPlan = null; renderMessages(); });

  if (atBottom || renderedMsgCount !== msgs.length) box.scrollTop = box.scrollHeight;
  renderedMsgCount = msgs.length;
}

/* --------------------------------- chat ---------------------------------- */

async function sendChat(text) {
  if (!text || busy) return;
  busy = true;
  const input = $("chatInput");
  input.value = "";
  input.style.height = "auto";

  const optimistic = { id: "tmp", role: "user", content: text, created_at: new Date().toISOString() };
  state.messages = [...(state.messages || []), optimistic];
  renderMessages();

  try {
    const r = await api("/api/chat", { method: "POST", body: JSON.stringify({ text }) });
    if (!r.data.ok) throw new Error(r.data.error || "failed");
    if (r.data.plan) pendingPlan = r.data.plan;
  } catch (err) {
    state.messages.push({ id: "err", role: "manager", content: "مش قادر أبعت دلوقتي: " + err.message, model: "error" });
  } finally {
    busy = false;
    await refresh();
  }
}

$("btnSend").addEventListener("click", () => sendChat($("chatInput").value.trim()));
$("chatInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    sendChat($("chatInput").value.trim());
  }
});
$("chatInput").addEventListener("input", (e) => {
  e.target.style.height = "auto";
  e.target.style.height = Math.min(110, e.target.scrollHeight) + "px";
});

/* -------------------------------- voice ---------------------------------- */

let recognition = null;
let recording = false;

$("btnMic").addEventListener("click", () => {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) {
    $("voiceNote").textContent = "المتصفح ده مش بيدعم تحويل الكلام لنص. استخدم Chrome أو اكتب.";
    return;
  }
  if (recording) {
    recognition && recognition.stop();
    return;
  }
  recognition = new SR();
  recognition.lang = "ar-EG";
  recognition.interimResults = true;
  recognition.continuous = false;
  recording = true;
  $("btnMic").classList.add("rec");
  $("voiceNote").textContent = "بسمعك…";

  let finalText = "";
  recognition.onresult = (ev) => {
    let interim = "";
    for (let i = ev.resultIndex; i < ev.results.length; i++) {
      const t = ev.results[i][0].transcript;
      if (ev.results[i].isFinal) finalText += t;
      else interim += t;
    }
    $("chatInput").value = (finalText + " " + interim).trim();
  };
  recognition.onerror = (ev) => {
    $("voiceNote").textContent = "المايك اتوقف: " + ev.error;
    stopRec();
  };
  recognition.onend = () => {
    stopRec();
    const text = $("chatInput").value.trim();
    if (text) sendChat(text);
  };
  recognition.start();
});

function stopRec() {
  recording = false;
  $("btnMic").classList.remove("rec");
  setTimeout(() => ($("voiceNote").textContent = ""), 1500);
}

/* ------------------------------ chat log copy ---------------------------- */

$("btnLog").addEventListener("click", async () => {
  const lines = (state.messages || []).map((m) => {
    const who = m.role === "user" ? "إسلام" : MGR;
    const when = new Date(m.created_at).toLocaleString("ar-EG");
    return `[${when}] ${who}: ${m.content}`;
  });
  const text = lines.join("\n\n");
  try {
    await navigator.clipboard.writeText(text);
    $("btnLog").textContent = "اتنسخ ✓";
    setTimeout(() => ($("btnLog").textContent = "السجل"), 1600);
  } catch {
    const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "veeky-hq-chat.txt";
    a.click();
  }
});

/* --------------------------------- tasks --------------------------------- */

function renderAssigneeSelect() {
  const sel = $("taskAssignee");
  if (!sel || sel.dataset.filled === String(state.agents.length)) return;
  const current = sel.value;
  sel.innerHTML = '<option value="">' + MGR + ' يوزّع</option>';
  for (const a of state.agents.filter((x) => x.id !== "john")) {
    const o = document.createElement("option");
    o.value = a.id;
    o.textContent = `${a.name} — ${a.role.slice(0, 26)}`;
    sel.appendChild(o);
  }
  sel.value = current;
  sel.dataset.filled = String(state.agents.length);
}

function agentById(id) {
  return state.agents.find((a) => a.id === id);
}

function statusLabel(s, t) {
  if (s === "blocked") {
    const r = (t && (t.review_reason || t.error)) || "";
    if (r === "no_assignee") return "محتاجة موظف";
    if (/_empty$/.test(r)) return "فشلت — المزود رجّع رد فاضي";
    return "فشلت";
  }
  return { queued: "مستني", working: "شغال", done: "خلّص", failed: "فشل", backlog: "متسجل" }[s] || s;
}

function renderPlans() {
  const planned = (state.projects || []).filter((p) => p.status === "planned");
  if (!planned.length) return "";
  return planned.map((p) => {
    const n = (state.tasks || []).filter((t) => t.project_id === p.id).length;
    return `<div class="plan-card inline"><div class="plan-head">خطة: ${escapeHtml(p.title)}</div>
      <div class="plan-meta">${n} مهمة · ${p.mode === "own" ? "كل موظف مشروع" : "مشروع متقسم"}</div>
      <div class="plan-actions"><button class="primary" data-approve="${p.id}" type="button">وافق ونفّذ</button></div></div>`;
  }).join("");
}

function renderTasks() {
  const list = $("taskList");
  list.innerHTML = renderPlans();
  const needsPerson = (t) => t.status === "blocked" && String(t.review_reason || t.error || "") === "no_assignee";
  const tasks = (state.tasks || []).filter((t) => {
    if (filter === "all") return true;
    if (filter === "queued") return t.status === "queued" || t.status === "backlog";
    if (filter === "needs") return needsPerson(t);
    if (filter === "failed") return (t.status === "failed" || t.status === "blocked") && !needsPerson(t);
    return t.status === filter;
  });
  if (!tasks.length) {
    list.innerHTML = '<p class="muted" style="padding:8px 4px">مفيش مهام هنا لسه.</p>';
    return;
  }
  for (const t of tasks) {
    const a = agentById(t.assignee);
    const card = document.createElement("div");
    card.className = "task-card";
    const art = (state.artifacts || []).find((x) => x.task_id === t.id);
    card.innerHTML = `
      <div class="t-top">
        <div class="t-title">${escapeHtml(t.title)}</div>
        <span class="badge ${t.status}">${statusLabel(t.status, t)}</span>
      </div>
      <div class="t-meta">
        <span>${a ? escapeHtml(a.name) : "غير مسند"}</span>
        <span>·</span>
        <span>${new Date(t.created_at).toLocaleString("ar-EG", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })}</span>
        ${art ? "<span>·</span><span>فيه مخرج</span>" : ""}
        ${t.review_status ? `<span>·</span><span class="${t.review_status === "pass" ? "ok" : "bad"}">مراجعة: ${t.review_status === "pass" ? "عدّى" : "راسب"}</span>` : ""}
        ${t.status === "working" && t.started_at ? `<span>·</span><span>شغال من ${elapsed(t.started_at)}</span>` : ""}
      </div>
      ${art ? `<div class="t-preview">${escapeHtml(art.preview || "")}</div>` : ""}
    `;
    if (t.status === "blocked" || t.status === "failed") {
      const reason = String(t.review_reason || t.error || "");
      const noAssignee = reason === "no_assignee";
      const emptyReply = /_empty$/.test(reason);
      if (emptyReply) {
        const why = document.createElement("div");
        why.className = "t-why";
        why.textContent = "المزود " + ((a && a.provider) || "?") + " / " + ((a && a.model) || "?") + " رجّع رد فاضي (" + reason + ")";
        card.querySelector(".t-meta").appendChild(why);
      }
      const btn = document.createElement("button");
      btn.className = "icon-btn retry";
      if (noAssignee) {
        btn.textContent = "عيّن موظف";
        btn.addEventListener("click", async (e) => {
          e.stopPropagation();
          const free = (state.agents || []).filter((x) => x.active !== 0);
          const pick = prompt("اسم الموظف اللي يتعيّن؟\n" + free.map((x) => x.name).join(" · "));
          const found = free.find((x) => pick && x.name.trim() === String(pick).trim());
          if (!found) return;
          await api(`/api/tasks/${t.id}/assign`, { method: "POST", body: JSON.stringify({ assignee: found.id }) });
          await api(`/api/tasks/${t.id}/execute`, { method: "POST" });
          await refresh();
        });
      } else {
        btn.textContent = "جرّب تاني";
        btn.addEventListener("click", async (e) => {
          e.stopPropagation();
          await api(`/api/tasks/${t.id}/execute`, { method: "POST" });
          await refresh();
        });
      }
      card.querySelector(".t-meta").appendChild(btn);
    }
    card.addEventListener("click", () => openTaskSheet(t));
    list.appendChild(card);
  }
  list.querySelectorAll("[data-approve]").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      await api(`/api/projects/${btn.getAttribute("data-approve")}/approve`, { method: "POST" });
      await refresh();
    });
  });
}

function elapsed(iso) {
  const ms = Date.now() - new Date(iso).getTime();
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s} ثانية`;
  const m = Math.floor(s / 60);
  return `${m} دقيقة`;
}

function escapeHtml(s) {
  return String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

document.querySelectorAll("#taskTabs .tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    document.querySelectorAll("#taskTabs .tab").forEach((t) => t.classList.remove("active"));
    tab.classList.add("active");
    filter = tab.dataset.filter;
    renderTasks();
  });
});

$("addTaskForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const title = $("taskTitle").value.trim();
  if (!title) return;
  const assignee = $("taskAssignee").value;
  const r = await api("/api/tasks", { method: "POST", body: JSON.stringify({ title, assignee, brief: title }) });
  if (r.data.ok) {
    $("taskTitle").value = "";
    await refresh();
  }
});

/* -------------------------------- sheets --------------------------------- */

function openSheet(html) {
  $("sheetBody").innerHTML = html;
  $("sheet").classList.remove("hidden");
  $("sheetBackdrop").classList.remove("hidden");
}
function closeSheet() {
  $("sheet").classList.add("hidden");
  $("sheetBackdrop").classList.add("hidden");
}
$("sheetClose").addEventListener("click", closeSheet);
$("sheetBackdrop").addEventListener("click", closeSheet);


/* ---------------------------- employee add / edit ------------------------- */
function openAgentForm(a) {
  const isNew = !a;
  const cur = a || { name: "", role: "", team: "core", provider: "", model: "", role_type: "executor", color: "#7cc4ff", memory: "" };
  const provs = (state.providers || []).map((p) => p.id);
  const provOpts = provs.map((p) => `<option value="${escapeHtml(p)}" ${p === cur.provider ? "selected" : ""}>${escapeHtml(p)}</option>`).join("");
  openSheet(`
    <h2>${isNew ? "موظف جديد" : "تعديل " + escapeHtml(cur.name)}</h2>
    <div class="form-grid">
      <label>الاسم<input id="fName" value="${escapeHtml(cur.name)}" /></label>
      <label>الدور<input id="fRole" value="${escapeHtml(cur.role)}" placeholder="مثال: كتابة سكريبت" /></label>
      <label>النوع
        <select id="fType">
          <option value="executor" ${cur.role_type === "executor" ? "selected" : ""}>منفذ</option>
          <option value="coordinator" ${cur.role_type === "coordinator" ? "selected" : ""}>منسق</option>
          <option value="reviewer" ${cur.role_type === "reviewer" ? "selected" : ""}>مراجع</option>
        </select>
      </label>
      <label>المزود
        <select id="fProvider">${provOpts || '<option value="">— اعمل مزود الأول —</option>'}</select>
      </label>
      <label>الموديل<input id="fModel" value="${escapeHtml(cur.model)}" placeholder="مثال: gemini-3.5-flash" /></label>
      <label>اللون<input id="fColor" value="${escapeHtml(cur.color)}" /></label>
    </div>
    <label style="display:block;margin-top:8px">ذاكرته / تعليمات ثابتة
      <textarea id="fMemory" rows="4" style="width:100%">${escapeHtml(cur.memory || "")}</textarea>
    </label>
    <div class="artifact-actions">
      <button class="primary" id="saveAgent" type="button">${isNew ? "أضفه" : "احفظ"}</button>
      <button class="icon-btn" id="cancelAgent" type="button">إلغاء</button>
    </div>
  `);
  $("cancelAgent")?.addEventListener("click", closeSheet);
  $("saveAgent")?.addEventListener("click", async () => {
    const body = {
      name: $("fName").value.trim(),
      role: $("fRole").value.trim(),
      role_type: $("fType").value,
      provider: $("fProvider").value,
      model: $("fModel").value.trim(),
      color: $("fColor").value.trim(),
      memory: $("fMemory").value,
    };
    if (!body.name || !body.provider || !body.model) {
      alert("الاسم والمزود والموديل مطلوبين.");
      return;
    }
    const path = isNew ? "/api/agents" : `/api/agents/${a.id}`;
    const r = await api(path, { method: "POST", body: JSON.stringify(body) });
    if (!r.data || !r.data.ok) {
      alert("مش قادر أحفظ: " + ((r.data && r.data.error) || r.status));
      return;
    }
    closeSheet();
    await refresh();
  });
}

async function openAgentSheet(agentId) {
  const a = agentById(agentId);
  if (!a) return;
  const mine = (state.tasks || []).filter((t) => t.assignee === agentId);
  const done = mine.filter((t) => t.status === "done");
  const working = mine.filter((t) => t.status === "working" || t.status === "queued");
  const blocked = mine.filter((t) => t.status === "blocked");
  const revs = (state.reviews || []).filter((r) => r.reviewer_id === agentId);
  const passed = revs.filter((r) => r.verdict === "pass").length;
  const failed = revs.filter((r) => r.verdict === "fail").length;
  const arts = (state.artifacts || []).filter((x) => x.agent_id === agentId).slice(0, 6);
  const last = mine.slice().sort((x, y) => (y.updated_at || "").localeCompare(x.updated_at || ""))[0];
  const roleType = { executor: "منفذ", reviewer: "مراجع", coordinator: "منسق" }[a.role_type] || a.role_type || "—";
  const waiting = !working.length;

  openSheet(`
    <div class="agent-card">
      <div class="agent-avatar" style="color:${a.color}">${escapeHtml(a.name.slice(0, 2))}</div>
      <div>
        <h3>${escapeHtml(a.name)}</h3>
        <p>${escapeHtml(a.role)}</p>
        <p style="margin-top:6px;color:#7f93a9">${roleType} · فريق ${a.team === "education" ? "التعليم" : a.team === "social" ? "السوشيال" : "الإدارة"}</p>
        <p style="margin-top:4px;color:#7f93a9">المزود: <b style="color:#9fdcff">${escapeHtml(a.provider || "—")}/${escapeHtml(a.model || "—")}</b></p>
      </div>
    </div>
    <h3>الحالة</h3>
    <div class="probe">
      <div class="${waiting ? "" : "ok"}">${waiting ? "مستني مهمة — على طاولة الانتظار" : "شغال على: " + escapeHtml(working[0].title)}</div>
      <div>خلّص ${done.length} مهمة · متوقفة ${blocked.length}</div>
      ${revs.length ? `<div>مراجعات: عدّى ${passed} · رسب ${failed}</div>` : ""}
      ${last ? `<div>آخر تشغيل: ${escapeHtml(last.title)} — ${statusLabel(last.status)}${last.review_status ? " · مراجعة: " + (last.review_status === "pass" ? "عدّى" : "راسب") : ""}</div>` : ""}
    </div>
    <h3>آخر المهام</h3>
    <div class="probe">
      ${mine.slice(0, 6).map((t) => `<div>• ${escapeHtml(t.title)} — ${statusLabel(t.status)}${t.review_status ? " · " + (t.review_status === "pass" ? "عدّى" : "راسب") : ""}</div>`).join("") || "<div>لسه مفيش مهام.</div>"}
    </div>
    ${arts.length ? `<h3>مخرجاته</h3><div class="probe">${arts.map((x) => `<div>• ${escapeHtml(x.title || "")} <button class="icon-btn" data-art="${x.id}" type="button">اعرض</button></div>`).join("")}</div>` : ""}
    <h3>ذاكرته</h3>
    <div class="probe"><div style="white-space:pre-wrap">${escapeHtml(a.memory || "لسه مفيش ملاحظات محفوظة.")}</div></div>
    <div class="artifact-actions">
      <button class="primary" id="askAgent" type="button">اطلب منه شغل</button>
      <button class="icon-btn" id="editAgent" type="button">تعديل</button>
      <button class="icon-btn" id="delAgent" type="button">حذف</button>
    </div>
  `);
  $("askAgent")?.addEventListener("click", () => {
    closeSheet();
    switchPanel("chat");
    $("chatInput").value = `عايز ${a.name} يشتغل على: `;
    $("chatInput").focus();
  });
  $("editAgent")?.addEventListener("click", () => openAgentForm(a));
  $("delAgent")?.addEventListener("click", async () => {
    if (!confirm(`تحذف ${a.name}؟ مخرجاته ومهامه القديمة هتفضل محفوظة.`)) return;
    await api(`/api/agents/${a.id}/delete`, { method: "POST" });
    closeSheet();
    await refresh();
  });
  document.querySelectorAll("[data-art]").forEach((b) => {
    b.addEventListener("click", async () => {
      const content = await fetchArtifact(b.getAttribute("data-art"));
      openSheet(`<h2>مخرج</h2><div class="artifact"><pre>${escapeHtml(content || "")}</pre></div>`);
    });
  });
}

function openTaskSheet(task) {
  const art = (state.artifacts || []).find((x) => x.task_id === task.id);
  const a = agentById(task.assignee);
  let fullArtifact = null;
  openSheet(`
    <h2>${escapeHtml(task.title)}</h2>
    <div class="probe">
      <div>المسند: ${a ? escapeHtml(a.name) : "غير مسند"} — ${statusLabel(task.status)}</div>
      <div>اتعمل: ${new Date(task.created_at).toLocaleString("ar-EG")}</div>
      ${task.error ? `<div class="bad">خطأ: ${escapeHtml(task.error)}</div>` : ""}
      ${task.expected ? `<div>المطلوب في المخرج: ${escapeHtml(task.expected)}</div>` : ""}
      ${task.review_status ? `<div class="${task.review_status === "pass" ? "ok" : "bad"}">المراجعة: ${task.review_status === "pass" ? "عدّى" : "راسب"} — ${escapeHtml(task.review_reason || "")}</div>` : ""}
      ${task.attempts ? `<div>عدد المحاولات: ${task.attempts}</div>` : ""}
    </div>
    <h3>البريف</h3>
    <div class="artifact"><pre>${escapeHtml(task.brief || task.title)}</pre></div>
    <div id="artifactSlot"></div>
    <div class="artifact-actions">
      ${task.status !== "done" ? '<button class="primary" id="runTask" type="button">شغّله (منفذ + مراجع)</button>' : ""}
      <button class="ghost" id="deleteTask" type="button">احذف المهمة</button>
    </div>
  `);

  if (art) {
    fetchArtifact(art.id).then((full) => {
      const slot = $("artifactSlot");
      if (!slot) return;
      slot.innerHTML = `
        <h3>المخرج</h3>
        <div class="artifact"><pre id="artifactText">${escapeHtml(full || art.preview || "")}</pre></div>
        <div class="artifact-actions">
          <button class="ghost" id="copyArtifact" type="button">انسخ</button>
          <button class="ghost" id="downloadArtifact" type="button">نزّل</button>
        </div>`;
      $("copyArtifact")?.addEventListener("click", async () => {
        await navigator.clipboard.writeText(full || art.preview || "");
        $("copyArtifact").textContent = "اتنسخ ✓";
      });
      $("downloadArtifact")?.addEventListener("click", () => {
        const blob = new Blob([full || art.preview || ""], { type: "text/plain;charset=utf-8" });
        const link = document.createElement("a");
        link.href = URL.createObjectURL(blob);
        link.download = `${task.title.slice(0, 40)}.txt`;
        link.click();
      });
    });
  }

  $("runTask")?.addEventListener("click", async () => {
    await api(`/api/tasks/${task.id}/execute`, { method: "POST" });
    closeSheet();
    await refresh();
  });
  $("deleteTask")?.addEventListener("click", async () => {
    await api(`/api/tasks/${task.id}/delete`, { method: "POST" });
    closeSheet();
    await refresh();
  });
}

async function fetchArtifact(id) {
  const r = await api(`/api/artifacts/${id}`);
  return r.data && r.data.ok ? r.data.content : null;
}

/* -------------------------------- reports -------------------------------- */

function renderReports() {
  const addBtn = $("newAgent");
  if (addBtn && !addBtn.dataset.bound) {
    addBtn.dataset.bound = "1";
    addBtn.addEventListener("click", () => openAgentForm(null));
  }
  const rep = state.reports || {};
  const body = $("reportsBody");
  body.innerHTML = `
    <div class="rep-row"><span>خلصت</span><b>${rep.done || 0}</b></div>
    <div class="rep-row"><span>شغال دلوقتي</span><b>${rep.working || 0}</b></div>
    <div class="rep-row"><span>مستنية</span><b>${rep.queued || 0}</b></div>
    <div class="rep-row"><span>عدّت المراجعة</span><b>${rep.passed || 0}</b></div>
    <div class="rep-row"><span>رسبت في المراجعة</span><b>${rep.failed || 0}</b></div>
    <div class="rep-row"><span>متوقفة</span><b>${rep.blocked || 0}</b></div>
    <div class="rep-row"><span>متأخرة أكتر من يوم</span><b>${rep.late || 0}</b></div>
    <div class="rep-row"><span>مخرجات متخزنة</span><b>${rep.artifacts || 0}</b></div>
  `;
}

function renderMobileTeam() {
  const box = $("mobileTeam");
  if (!box) return;
  const colors = { working: "#7cc4ff", queued: "#ffb454", done: "#5ee2a0", idle: "#3a4d61" };
  box.innerHTML = (state.agents || []).map((a) => {
    const st = (state.tasks || []).filter((t) => t.assignee === a.id);
    const status = st.some((t) => t.status === "working") ? "working"
      : st.some((t) => t.status === "queued") ? "queued"
      : st.some((t) => t.status === "done") ? "done" : "idle";
    const label = { working: "شغال", queued: "مستني", done: "خلّص", idle: "فاضي" }[status];
    const ev = (state.events || []).find((e) => e.agent_id === a.id);
    return `<div class="chip"><b><i style="background:${colors[status]}"></i>${escapeHtml(a.name)}</b><span>${escapeHtml(a.role.slice(0, 24))}</span><span>${label}${ev ? " · " + escapeHtml((ev.text || "").slice(0, 22)) : ""}</span></div>`;
  }).join("");
}

function renderTicker() {
  const box = $("ticker");
  const events = (state.events || []).slice(0, 6);
  box.innerHTML = "";
  for (const e of events) {
    const a = agentById(e.agent_id);
    const item = document.createElement("div");
    item.className = "ticker-item";
    item.innerHTML = `<b>${a ? escapeHtml(a.name) : "المقر"}</b> · ${escapeHtml(e.text || "")}`;
    box.appendChild(item);
  }
}

function renderUsage() {
  const box = $("usageBox");
  if (!box) return;
  const rows = (state.usage && state.usage.rows) || [];
  box.innerHTML = rows.length
    ? rows.map((r) => `<div><span class="ok">${escapeHtml(r.provider)}/${escapeHtml(r.model)}</span> — ${r.calls} نداء</div>`).join("")
    : "<div>لسه مفيش نداءات النهاردة.</div>";
}

/* ------------------------------- settings -------------------------------- */

$("btnSettings").addEventListener("click", () => {
  $("setCompanyName").value = state.company || "Veeky HQ";
  $("settingsSheet").classList.remove("hidden");
  $("settingsBackdrop").classList.remove("hidden");
  renderUsage();
});
function closeSettings() {
  $("settingsSheet").classList.add("hidden");
  $("settingsBackdrop").classList.add("hidden");
}
$("settingsClose").addEventListener("click", closeSettings);
$("settingsBackdrop").addEventListener("click", closeSettings);

$("btnSaveSettings").addEventListener("click", async () => {
  const companyName = $("setCompanyName").value.trim();
  const password = $("setPassword").value;
  const r = await api("/api/settings", { method: "POST", body: JSON.stringify({ companyName, password }) });
  if (r.data.ok) {
    $("btnSaveSettings").textContent = "اتحفظ ✓";
    setTimeout(() => ($("btnSaveSettings").textContent = "احفظ"), 1500);
    if (password) $("setPassword").value = "";
    await refresh();
  }
});

$("btnProbeModels").addEventListener("click", async () => {
  const box = $("modelProbe");
  box.innerHTML = "بيفحص…";
  const r = await api("/api/models");
  const rows = (r.data && r.data.results) || [];
  box.innerHTML = rows
    .map((m) => `<div class="${m.ok ? "ok" : "bad"}">${m.ok ? "✓" : "✕"} ${escapeHtml(m.name || m.agent)} — ${m.provider}/${m.model}${m.ok ? "" : " — " + escapeHtml(m.error || "")}</div>`)
    .join("");
});

$("btnReports").addEventListener("click", () => {
  const box = $("reportsBox");
  box.classList.toggle("hidden");
  if (window.innerWidth <= 980) switchPanel("tasks");
});

$("btnLock").addEventListener("click", async () => {
  await api("/api/auth/logout", { method: "POST" });
  location.reload();
});

/* ----------------------------- mobile tabs ------------------------------- */

function switchPanel(panel) {
  document.querySelector(".layout").setAttribute("data-panel", panel);
  document.querySelectorAll("#mobileTabs button").forEach((b) => b.classList.toggle("active", b.dataset.panel === panel));
}
document.querySelectorAll("#mobileTabs button").forEach((b) => {
  b.addEventListener("click", () => switchPanel(b.dataset.panel));
});

/* --------------------------------- start --------------------------------- */

applyManagerName();
boot();

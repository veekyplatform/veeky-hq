/* Veeky HQ — الغرفة (room) : additive module, doesn't touch the office view */

const R = {
  agents: [],
  messages: [],
  me: "owner",
  replyTo: null,
  busy: false,
  open: false,
  timer: null,
  scrollStick: true,
  lastId: null,
  suggested: new Set(),
};

const $r = (id) => document.getElementById(id);

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function timeOf(iso) {
  if (!iso) return "";
  const d = new Date(String(iso).includes("T") ? iso : iso.replace(" ", "T") + "Z");
  if (isNaN(d)) return "";
  return d.toLocaleTimeString("ar-EG", { hour: "2-digit", minute: "2-digit" });
}

function providerIcon(p) {
  const map = {
    gemini: "✦",
    groq: "⚡",
    openrouter: "⇄",
    nvidia: "▲",
    cohere: "◈",
    siliconflow: "◐",
    requesty: "⇢",
    aihorde: "✧",
    mistral: "◍",
    workersai: "☁",
  };
  return map[p] || "•";
}

async function rApi(path, opts = {}) {
  const res = await fetch(path, { credentials: "same-origin", headers: { "content-type": "application/json" }, ...opts });
  let data = {};
  try {
    data = await res.json();
  } catch {
    data = {};
  }
  return { status: res.status, data };
}

async function loadAgents() {
  const r = await rApi("/api/state");
  if (r.status === 401) return false;
  R.agents = ((r.data && r.data.agents) || []).filter((a) => a.active !== 0);
  return true;
}

function renderIdentity() {
  const sel = $r("roomIdentity");
  if (!sel) return;
  const cur = R.me;
  const opts = [`<option value="owner">إسلام (أنت)</option>`];
  for (const a of R.agents) {
    const lead = a.role_type === "coordinator" ? " ★" : "";
    opts.push(`<option value="${esc(a.id)}">${esc(a.name)}${lead}</option>`);
  }
  sel.innerHTML = opts.join("");
  sel.value = cur;
  const meAgent = R.agents.find((a) => a.id === cur);
  const label = $r("roomMe");
  if (label) label.textContent = meAgent ? meAgent.name : "إسلام";
  const lead = R.agents.find((a) => a.role_type === "coordinator") || R.agents[0];
  const leadEl = $r("roomLeader");
  if (leadEl) leadEl.textContent = lead ? lead.name : "محسن";
  renderMentionChips();
}

function renderMentionChips() {
  const box = $r("roomMentionChips");
  if (!box) return;
  const chips = ['<button type="button" class="mention-chip all" data-mention="@all">@all</button>'];
  for (const a of R.agents) {
    if (!a.name) continue;
    chips.push('<button type="button" class="mention-chip" data-mention="' + esc("@" + a.name) + '">' + esc("@" + a.name) + "</button>");
  }
  box.innerHTML = chips.join("");
}

function insertMention(token) {
  const inp = $r("roomInput");
  if (!inp || !token) return;
  const start = typeof inp.selectionStart === "number" ? inp.selectionStart : inp.value.length;
  const end = typeof inp.selectionEnd === "number" ? inp.selectionEnd : start;
  const before = inp.value.slice(0, start);
  const after = inp.value.slice(end);
  const lead = before.length && !/\s$/.test(before) ? " " : "";
  const ins = lead + token + " ";
  inp.value = before + ins + after;
  const pos = (before + ins).length;
  inp.focus();
  try { inp.setSelectionRange(pos, pos); } catch (e) {}
}

function renderRoom() {
  const list = $r("roomList");
  if (!list) return;
  if (!R.messages.length) {
    list.innerHTML = `<div class="room-empty">الغرفة فاضية. اكتب أول رسالة، أو نادي حد بـ <b>@all</b>.</div>`;
    return;
  }
  const byId = new Map(R.messages.map((m) => [m.id, m]));
  const html = R.messages.map((m) => {
    const isOwner = m.role === "owner";
    const parent = m.parent_id ? byId.get(m.parent_id) : null;
    const color = m.author_color || (isOwner ? "#3ee0c8" : "#7aa2ff");
    return `<div class="rm-bubble ${isOwner ? "me" : ""}" data-id="${esc(m.id)}" style="--c:${esc(color)}">
      <div class="rm-top">
        <span class="rm-avatar" style="background:${esc(color)}1f;color:${esc(color)}">${esc((m.author_name || "?").slice(0, 1))}</span>
        <span class="rm-name">${esc(m.author_name)}</span>
        ${m.provider ? `<span class="rm-prov" title="${esc(m.provider)}">${providerIcon(m.provider)} ${esc(m.provider)}</span>` : `<span class="rm-prov owner">مالك</span>`}
        <span class="rm-time">${esc(timeOf(m.created_at))}</span>
      </div>
      ${parent ? `<div class="rm-reply">رد على ${esc(parent.author_name)}</div>` : ""}
      <div class="rm-body">${esc(m.body)}</div>
      ${m.proposal_id && R.suggested.has(m.proposal_id) ? `<div class="rm-proposal">اقتراح من المدير — تنفذه؟</div>
      <div class="rm-actions proposal">
        <button type="button" class="primary" data-act="accept" data-pid="${esc(m.proposal_id)}">يلا نعملها</button>
        <button type="button" data-act="ignore" data-pid="${esc(m.proposal_id)}">بلاش</button>
      </div>` : ""}
      <div class="rm-actions">
        <button type="button" data-act="reply">رد</button>
        <button type="button" data-act="delete" class="danger">حذف</button>
      </div>
    </div>`;
  });
  const stick = R.scrollStick;
  const prevTop = list.scrollTop;
  const before = R.lastId;
  list.innerHTML = html.join("");
  const newest = R.messages.length ? R.messages[R.messages.length - 1].id : null;
  const arrived = newest && before && newest !== before;
  R.lastId = newest;
  if (stick) {
    list.scrollTop = list.scrollHeight;
    showNewChip(false);
  } else {
    list.scrollTop = prevTop;
    if (arrived) showNewChip(true);
  }
}

function showNewChip(on) {
  const chip = $r("roomNewChip");
  if (!chip) return;
  chip.classList.toggle("hidden", !on);
}

async function loadRoom() {
  const r = await rApi("/api/room");
  if (r.status === 401) return;
  if (r.data && r.data.ok) {
    R.messages = r.data.messages || [];
    const p = await rApi("/api/proposals");
    R.suggested = new Set(((p.data && p.data.proposals) || []).map((x) => x.id));
    renderRoom();
  }
}

// An unprompted idea from the manager: he asks, the user answers. Nothing runs until then.
async function decideProposal(id, action, btn) {
  if (!id) return;
  if (btn) { btn.disabled = true; btn.textContent = "…"; }
  const r = await rApi("/api/proposals/" + encodeURIComponent(id) + "/" + action, { method: "POST" });
  if (r.data && r.data.ok) {
    R.suggested.delete(id);
    await loadRoom();
  } else if (btn) {
    btn.disabled = false;
    btn.textContent = action === "accept" ? "يلا نعملها" : "بلاش";
  }
}

async function sendRoom() {
  const input = $r("roomInput");
  if (!input || R.busy) return;
  const text = input.value.trim();
  if (!text) return;
  R.busy = true;
  const btn = $r("roomSend");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "بيبعت…";
  }
  const mentionIds = [];
  let all = false;
  if (/@\s*all\b/i.test(text) || /@\s*الكل/.test(text)) all = true;
  for (const a of R.agents) {
    if (a.name && text.includes("@" + a.name)) mentionIds.push(a.id);
  }
  const payload = {
    author_id: R.me,
    body: text,
    parent_id: R.replyTo ? R.replyTo.id : null,
    mentions: all ? ["all"] : mentionIds,
  };
  input.value = "";
  R.replyTo = null;
  renderReplyChip();
  const r = await rApi("/api/room", { method: "POST", body: JSON.stringify(payload) });
  R.busy = false;
  if (btn) {
    btn.disabled = false;
    btn.textContent = "ابعت";
  }
  await loadRoom();
  if (r.data && r.data.errors && r.data.errors.length) {
    const list = $r("roomList");
    if (list) {
      const note = document.createElement("div");
      note.className = "room-note";
      note.textContent = "مش قادرين نوصّل لـ: " + r.data.errors.map((e) => e.agent + " (" + e.error + ")").join(" · ");
      list.appendChild(note);
      list.scrollTop = list.scrollHeight;
    }
  }
}

function renderReplyChip() {
  const chip = $r("roomReplyChip");
  if (!chip) return;
  if (!R.replyTo) {
    chip.classList.add("hidden");
    chip.innerHTML = "";
    return;
  }
  chip.classList.remove("hidden");
  chip.innerHTML = `بترد على <b>${esc(R.replyTo.author_name)}</b> <button type="button" id="roomReplyCancel">×</button>`;
  const c = $r("roomReplyCancel");
  if (c) c.addEventListener("click", () => { R.replyTo = null; renderReplyChip(); });
}

async function deleteMessage(id) {
  const r = await rApi("/api/room/" + encodeURIComponent(id), { method: "DELETE" });
  if (r.status === 401) return;
  R.messages = R.messages.filter((m) => m.id !== id && m.parent_id !== id);
  renderRoom();
}

function restorePanel() {
  const layout = document.querySelector(".layout");
  if (!layout) return;
  if (layout.getAttribute("data-panel") !== "room") return;
  layout.setAttribute("data-panel", "stage");
  document.querySelectorAll("#mobileTabs button").forEach((b) => {
    b.classList.toggle("active", b.dataset.panel === "stage");
  });
}

function showRoom(show) {
  R.open = show;
  const panel = $r("roomPanel");
  if (!panel) return;
  panel.classList.toggle("open", show);
  document.body.classList.toggle("room-open", show);
  if (show) {
    R.scrollStick = true;
    loadAgents().then(() => {
      renderIdentity();
      loadRoom();
    });
    if (R.timer) clearInterval(R.timer);
    R.timer = setInterval(loadRoom, 5000);
  } else {
    if (R.timer) {
      clearInterval(R.timer);
      R.timer = null;
    }
    restorePanel();
  }
}

function wire() {
  const openBtn = $r("btnRoom");
  if (openBtn) openBtn.addEventListener("click", () => showRoom(true));
  const closeBtn = $r("roomClose");
  if (closeBtn) closeBtn.addEventListener("click", () => showRoom(false));
  const tabBtn = document.querySelector('#mobileTabs button[data-panel="room"]');
  if (tabBtn) tabBtn.addEventListener("click", () => showRoom(true));

  const sel = $r("roomIdentity");
  if (sel) sel.addEventListener("change", () => { R.me = sel.value; renderIdentity(); });

  const send = $r("roomSend");
  if (send) send.addEventListener("click", sendRoom);
  const input = $r("roomInput");
  if (input) {
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        sendRoom();
      }
    });
  }

  const newChip = $r("roomNewChip");
  if (newChip) newChip.addEventListener("click", () => {
    const l = $r("roomList");
    if (l) l.scrollTop = l.scrollHeight;
    R.scrollStick = true;
    showNewChip(false);
  });

  const chips = $r("roomMentionChips");
  if (chips) {
    chips.addEventListener("click", (e) => {
      const b = e.target.closest("button[data-mention]");
      if (!b) return;
      insertMention(b.getAttribute("data-mention"));
    });
  }

  const list = $r("roomList");
  if (list) {
    list.addEventListener("scroll", () => {
      R.scrollStick = list.scrollHeight - list.scrollTop - list.clientHeight <= 48;
      if (R.scrollStick) showNewChip(false);
    });
    list.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-act]");
      if (!btn) return;
      const bubble = btn.closest(".rm-bubble");
      if (!bubble) return;
      const id = bubble.dataset.id;
      if (btn.dataset.act === "accept" || btn.dataset.act === "ignore") {
        decideProposal(btn.dataset.pid, btn.dataset.act, btn);
        return;
      }
      if (btn.dataset.act === "delete") {
        deleteMessage(id);
      } else {
        const msg = R.messages.find((m) => m.id === id);
        if (!msg) return;
        R.replyTo = msg;
        renderReplyChip();
        const inp = $r("roomInput");
        if (inp) {
          if (!inp.value.includes("@" + msg.author_name)) inp.value = "@" + msg.author_name + " " + inp.value;
          inp.focus();
        }
      }
    });
  }
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", wire);
else wire();

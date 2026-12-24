// Veeky HQ — project handoff sheet.
// Route: GET /api/projects/:id/handoff  (Pages Functions: a route with fewer
// wildcards beats the /api/[[path]] catch-all, so this file is purely additive.)
//
// What it does: takes one finished (or half-finished) project and returns the
// whole thing as one document — the brief, the manager's assembled delivery,
// and every task with who did it, on which provider/model, what the reviewer
// said, the full output, and the work trail. The room cuts a delivery at 1900
// characters and the artifact endpoint returns one artifact at a time, so until
// now there was no single place that held the whole handoff.
//
// Default response is Markdown (text/markdown). ?format=json returns the same
// data structured. ?download=1 adds a filename so the browser saves it.

const SESSION_COOKIE = "vhq_session";

// Same check as requireSession() in functions/api/[[path]].js. Kept here as a
// copy because that module does not export it; if the session rules change,
// both places change together.
async function requireSession(env, request) {
  const token = parseCookies(request)[SESSION_COOKIE];
  if (!token) return null;
  const row = await env.DB.prepare("SELECT * FROM sessions WHERE token_hash=?").bind(await sha256(token)).first();
  if (!row) return null;
  if (row.expires_at && row.expires_at < new Date().toISOString()) return null;
  return row;
}

function parseCookies(request) {
  const raw = request.headers.get("cookie") || "";
  const out = {};
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i > -1) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

async function sha256(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function json(obj, status = 200, headers = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

// A D1 table that only exists after ensureLoopTables() has run once on the live
// database. Reading it must not 500 an otherwise healthy handoff.
async function safeAll(env, sql, ...args) {
  try {
    const out = await env.DB.prepare(sql).bind(...args).all();
    return (out && out.results) || [];
  } catch {
    return [];
  }
}

async function safeFirst(env, sql, ...args) {
  try {
    return (await env.DB.prepare(sql).bind(...args).first()) || null;
  } catch {
    return null;
  }
}

export async function onRequest(context) {
  const { request, env, params } = context;
  if (request.method !== "GET") {
    return json({ ok: false, error: "method_not_allowed" }, 405, { allow: "GET" });
  }

  const id = String((params && params.id) || "").trim();
  if (!id) return json({ ok: false, error: "no_id" }, 400);

  const session = await requireSession(env, request);
  if (!session) return json({ ok: false, needLogin: true }, 401);

  const project = await env.DB.prepare("SELECT * FROM projects WHERE id=?").bind(id).first();
  if (!project) return json({ ok: false, error: "not_found" }, 404);

  const url = new URL(request.url);
  const wantJson = url.searchParams.get("format") === "json";
  const download = url.searchParams.get("download") === "1";

  const rows = (await env.DB.prepare(
    `SELECT t.id, t.title, t.brief, t.status, t.assignee, t.review_status, t.review_reason,
            t.attempts, t.created_at, t.started_at, t.finished_at, t.error,
            a.name AS assignee_name, a.provider AS agent_provider, a.model AS agent_model
       FROM tasks t
       LEFT JOIN agents a ON a.id = t.assignee
      WHERE t.project_id = ?
      ORDER BY t.created_at, t.id`
  ).bind(id).all()).results || [];

  const tasks = [];
  for (const t of rows) {
    const artifact = await safeFirst(
      env,
      "SELECT id,title,content,model,created_at FROM artifacts WHERE task_id=? ORDER BY created_at DESC LIMIT 1",
      t.id
    );
    const review = await safeFirst(
      env,
      "SELECT verdict,reason,provider,model,attempt,created_at FROM reviews WHERE task_id=? ORDER BY created_at DESC LIMIT 1",
      t.id
    );
    const events = await safeAll(
      env,
      "SELECT type,text,created_at FROM events WHERE task_id=? ORDER BY id LIMIT 40",
      t.id
    );
    tasks.push({ ...t, artifact, review, events });
  }

  const deliverable = await safeFirst(
    env,
    "SELECT id,title,content,model,created_at FROM deliverables WHERE project_id=? ORDER BY created_at DESC LIMIT 1",
    id
  );

  const payload = {
    ok: true,
    project: {
      id: project.id,
      title: project.title,
      brief: project.brief || "",
      mode: project.mode || "split",
      status: project.status || "",
      created_at: project.created_at || "",
      updated_at: project.updated_at || "",
    },
    deliverable,
    tasks,
    counts: countTasks(tasks),
    generated_at: new Date().toISOString(),
  };

  const markdown = renderMarkdown(payload);

  if (wantJson) {
    return json({ ...payload, markdown });
  }

  const headers = {
    "content-type": "text/markdown; charset=utf-8",
    "cache-control": "no-store",
  };
  if (download) {
    const name = fileName(project.title, project.id);
    headers["content-disposition"] = `attachment; filename="${name.ascii}"; filename*=UTF-8''${encodeURIComponent(name.utf8)}`;
  }
  return new Response(markdown, { status: 200, headers });
}

function countTasks(tasks) {
  const out = { total: tasks.length, done: 0, blocked: 0, failed: 0, running: 0 };
  for (const t of tasks) {
    if (t.status === "done") out.done += 1;
    else if (t.status === "blocked") out.blocked += 1;
    else if (t.status === "failed") out.failed += 1;
    else if (t.status === "working" || t.status === "queued") out.running += 1;
  }
  return out;
}

// HTTP headers are latin-1: an Arabic filename has to go in filename*=UTF-8''
// with a plain ASCII filename= next to it for older clients.
function fileName(title, fallbackId) {
  const safeId = String(fallbackId || "project").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "project";
  const base = String(title)
    .replace(/[\\/:*?"<>|]+/g, " ")
    .replace(/\s+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60) || safeId;
  const ascii = base.replace(/[^\x20-\x7E]/g, "").replace(/-+/g, "-").replace(/^-+|-+$/g, "") || safeId;
  return { ascii: ascii + ".md", utf8: base + ".md" };
}

function oneLine(value, fallback = "—") {
  const text = String(value == null ? "" : value).replace(/\s+/g, " ").trim();
  return text || fallback;
}

function block(value) {
  const text = String(value == null ? "" : value).trim();
  return text || "_مفيش._";
}

const STATUS_LABEL = {
  planned: "متخطط",
  approved: "معتمد",
  delivering: "بيتجمّع",
  delivered: "اتسلّم",
  done: "خلص",
  working: "شغال",
  queued: "في الطابور",
  blocked: "واقف",
  failed: "فشل",
  backlog: "مؤجل",
};

function label(status) {
  const key = String(status || "").trim();
  if (!key) return "—";
  return STATUS_LABEL[key] ? `${key} (${STATUS_LABEL[key]})` : key;
}

function renderMarkdown({ project, deliverable, tasks, counts, generated_at }) {
  const lines = [];
  lines.push(`# ${oneLine(project.title, project.id)}`);
  lines.push("");
  lines.push(`- **الحالة:** ${label(project.status)}`);
  lines.push(`- **المهام:** ${counts.total} — خلص ${counts.done}، واقف ${counts.blocked}، فشل ${counts.failed}، شغال ${counts.running}`);
  lines.push(`- **اتعمل:** ${oneLine(project.created_at)}`);
  lines.push(`- **آخر تحديث:** ${oneLine(project.updated_at)}`);
  lines.push(`- **المعرّف:** \`${project.id}\``);
  lines.push("");
  lines.push("## الموجز");
  lines.push("");
  lines.push(block(project.brief));
  lines.push("");

  lines.push("## التسليم");
  lines.push("");
  if (deliverable && deliverable.content) {
    if (deliverable.title) {
      lines.push(`**${oneLine(deliverable.title)}**`);
      lines.push("");
    }
    lines.push(block(deliverable.content));
    lines.push("");
    lines.push(`_التسليم اتعمل بـ ${oneLine(deliverable.model, "غير معروف")} في ${oneLine(deliverable.created_at)}._`);
  } else {
    lines.push("_لسه مفيش تسليم مجمّع للمشروع ده. الشغل الخام تحت._");
  }
  lines.push("");

  lines.push("## الشغل، مهمة بمهمة");
  lines.push("");
  if (!tasks.length) {
    lines.push("_مفيش مهام على المشروع ده._");
    lines.push("");
  }

  tasks.forEach((t, i) => {
    const who = oneLine(t.assignee_name || t.assignee, "مش متعيّنة");
    const model = [t.agent_provider, t.agent_model].filter(Boolean).join("/");
    lines.push(`### ${i + 1}. ${oneLine(t.title, t.id)}`);
    lines.push("");
    lines.push(`- **الحالة:** ${label(t.status)}`);
    lines.push(`- **اللي عملها:** ${who}${model ? ` — \`${model}\`` : ""}`);
    if (t.review) {
      lines.push(`- **المراجعة:** ${oneLine(t.review.verdict)} — ${oneLine(t.review.reason, "من غير سبب مسجّل")}`);
    } else if (t.review_status) {
      lines.push(`- **المراجعة:** ${label(t.review_status)}`);
    }
    if (t.started_at || t.finished_at) {
      lines.push(`- **الوقت:** ${oneLine(t.started_at)} → ${oneLine(t.finished_at)}`);
    }
    if (t.error) {
      lines.push(`- **خطأ:** ${oneLine(t.error)}`);
    }
    if (t.brief && String(t.brief).trim() && String(t.brief).trim() !== String(t.title).trim()) {
      lines.push("");
      lines.push(`**المطلوب:** ${oneLine(t.brief)}`);
    }
    lines.push("");
    lines.push("#### المخرج");
    lines.push("");
    if (t.artifact && t.artifact.content) {
      lines.push(block(t.artifact.content));
      if (t.artifact.model) {
        lines.push("");
        lines.push(`_الموديل: \`${t.artifact.model}\`._`);
      }
    } else {
      lines.push("_مفيش مخرج محفوظ للمهمة دي._");
    }
    lines.push("");
    if (t.events && t.events.length) {
      lines.push("#### سجل الحركة");
      lines.push("");
      for (const e of t.events.slice(-12)) {
        lines.push(`- \`${oneLine(e.created_at)}\` **${oneLine(e.type, "حدث")}** — ${oneLine(e.text, "")}`);
      }
      lines.push("");
    }
  });

  lines.push("---");
  lines.push("");
  lines.push(`_اتولد من Veeky HQ في ${generated_at}._`);
  lines.push("");
  return lines.join("\n");
}

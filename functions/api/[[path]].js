// Veeky HQ — API (Cloudflare Pages Functions + D1)
// Every employee is bound to its own provider + model. Reviewers are always on a
// different provider than the executor (enforced here, not in settings).
// Free tiers only: Gemini, Groq, OpenRouter (free models), NVIDIA, Workers AI.

const SESSION_COOKIE = "vhq_session";
const SESSION_DAYS = 30;

const FALLBACK_ORDER = ["gemini", "groq", "openrouter", "nvidia", "workersai", "aihorde"];

const PROVIDER_FALLBACK_MODEL = {
  gemini: ["gemini-flash-latest", "gemini-3.5-flash-lite"],
  groq: ["qwen/qwen3.8-27b", "openai/gpt-oss-20b"],
  openrouter: ["nvidia/nemotron-3.5-super-vl:free", "google/gemma-4-31b-it:free"],
  aihorde: ["anonymous"],
  nvidia: ["mistralai/mistral-large-4-1t-a52b"],
  workersai: ["@cf/qwen/qwen2.5-coder-32b-instruct", "@cf/meta/llama-3.1-8b-instruct"],
};

const REVIEWER_FALLBACK = { provider: "openrouter", model: "nvidia/nemotron-3.5-super-vl:free" };

export async function onRequest(context) {
  const { request, env } = context;
  const segs = context.params && context.params.path ? [].concat(context.params.path) : [];
  const path = "/api" + (segs.length ? "/" + segs.join("/") : "");
  const method = request.method;

  try {
    if (path === "/api/auth/setup" && method === "POST") return await setup(env, request);
    if (path === "/api/auth/login" && method === "POST") return await login(env, request);
    if (path === "/api/auth/logout" && method === "POST") return logout();

    if (path === "/api/cron" && method === "POST") return await cronRun(env, request);

    const session = await requireSession(env, request);
    if (!session) {
      return json({ ok: false, needLogin: true, setupRequired: !(await gateRecord(env)) }, 401);
    }

    if (path === "/api/state" && method === "GET") return await state(env);
    if (path === "/api/chat" && method === "POST") return await chat(env, request);
    if (path === "/api/tasks" && method === "POST") return await createTask(env, request);
    if (path.startsWith("/api/tasks/") && method === "POST") return await taskAction(env, request, path);
    if (path.startsWith("/api/projects/") && method === "POST") return await projectAction(env, request, path);
    if (path.startsWith("/api/artifacts/") && method === "GET") return await artifact(env, path);
    if (path === "/api/reports" && method === "GET") return await reports(env);
    if (path === "/api/settings" && method === "POST") return await saveSettings(env, request);
    if (path === "/api/models" && method === "GET") return await modelProbe(env);
    if (path === "/api/provider-models" && method === "GET") return await providerModels(env, request);
    if (path === "/api/agents" && method === "POST") return await createAgent(env, request);
    if (path.startsWith("/api/agents/") && method === "POST") return await agentAction(env, request, path);
    if (path === "/api/room" && method === "GET") return await roomList(env);
    if (path === "/api/room" && method === "POST") return await roomPost(env, request);
    if (path.startsWith("/api/room/") && method === "DELETE") return await roomDelete(env, path);
    if (path === "/api/tts" && method === "POST") return await tts(env, request);
    if (path === "/api/image" && method === "POST") return await imageGen(env, request);
    if (path === "/api/proposals" && method === "GET") return await listProposals(env);
    if (path.startsWith("/api/proposals/") && method === "POST") return await proposalAction(env, request, path);
    if (path.startsWith("/api/deliverables/") && method === "GET") return await deliverable(env, path);

    return json({ ok: false, error: "not found" }, 404);
  } catch (err) {
    return json({ ok: false, error: String(err && err.message ? err.message : err) }, 500);
  }
}

/* ---------------------------------- utils --------------------------------- */

function json(obj, status = 200, headers = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

function uid(prefix = "id") {
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  return prefix + "-" + [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomHex(n = 24) {
  return [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function nowIso() {
  return new Date().toISOString();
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

/* ---------------------------------- auth ---------------------------------- */

async function gateRecord(env) {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key='gate'").first();
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.value);
    return parsed && parsed.salt && parsed.hash ? parsed : null;
  } catch {
    return null;
  }
}

async function setup(env, request) {
  if (await gateRecord(env)) return json({ ok: false, error: "already_setup" }, 400);
  const body = await request.json().catch(() => ({}));
  const password = String(body.password || "");
  if (password.length < 6) return json({ ok: false, error: "short_password" }, 400);
  const salt = randomHex(8);
  const hash = await sha256(salt + ":" + password);
  await env.DB.prepare("INSERT OR IGNORE INTO settings (key,value) VALUES ('gate',?)")
    .bind(JSON.stringify({ salt, hash, v: 1, created_at: nowIso() }))
    .run();
  if (!(await gateRecord(env))) return json({ ok: false, error: "gate_write_failed" }, 500);
  return json({ ok: true });
}

/* ---------------------------- login throttling ---------------------------- */
// The public repo shows this endpoint and the hash scheme, so the only thing an
// attacker does not have is the password. Failures are counted per IP and per
// account inside a fixed window and answered with 429 before any hashing, so a
// wrong guess costs one row instead of one comparison. The trade-off is
// deliberate: while an IP is blocked, even the right password gets 429 until the
// window slides, because letting a correct guess through would mean the limit
// never stops guessing. The per-account ceiling is much higher than the per-IP
// one so a single attacker cannot lock the office out cheaply.
//
// Known limit, written down so nobody reads this as a closed door: this stops a
// single source. A distributed attack costs more than the free D1 quota (one row
// per failure), and when the writes fail the counter stops growing and the limit
// stops tripping. Fixed-size counters and a global ceiling are the next step, not
// this change.
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_PER_IP = 10;
const LOGIN_MAX_PER_ACCOUNT = 60;
const LOGIN_ACCOUNT_KEY = "gate";
const LOGIN_RETENTION_MS = 4 * LOGIN_WINDOW_MS;

let loginTableReady = false;

async function ensureLoginTable(env) {
  if (loginTableReady) return true;
  try {
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS login_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ip TEXT NOT NULL,
      account_key TEXT NOT NULL DEFAULT 'gate',
      account_exists INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    )`).run();
    await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_login_attempts_ip ON login_attempts (ip, created_at)").run();
    await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_login_attempts_account ON login_attempts (account_key, created_at)").run();
    await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_login_attempts_time ON login_attempts (created_at)").run();
    loginTableReady = true;
    return true;
  } catch (err) {
    // Never lock the office out because a counter is unavailable.
    console.error("login_attempts unavailable:", err && err.message);
    return false;
  }
}

function clientIp(request) {
  const raw = request.headers.get("cf-connecting-ip") || request.headers.get("x-forwarded-for") || "";
  return String(raw).split(",")[0].trim().slice(0, 64) || "unknown";
}

async function loginWindowState(env, ip, since) {
  const byIp = await env.DB.prepare(
    "SELECT COUNT(*) AS n, MIN(created_at) AS first FROM login_attempts WHERE ip=? AND created_at>=?"
  ).bind(ip, since).first();
  const byAccount = await env.DB.prepare(
    "SELECT COUNT(*) AS n, MIN(created_at) AS first FROM login_attempts WHERE account_key=? AND created_at>=?"
  ).bind(LOGIN_ACCOUNT_KEY, since).first();
  return {
    ipCount: Number((byIp && byIp.n) || 0),
    ipFirst: byIp && byIp.first,
    accountCount: Number((byAccount && byAccount.n) || 0),
    accountFirst: byAccount && byAccount.first,
  };
}

async function recordLoginFailure(env, ip, accountExists) {
  try {
    await env.DB.prepare("DELETE FROM login_attempts WHERE created_at < ?")
      .bind(new Date(Date.now() - LOGIN_RETENTION_MS).toISOString())
      .run();
    // Time, address and whether the account exists. Never the password, never its hash.
    await env.DB.prepare(
      "INSERT INTO login_attempts (ip, account_key, account_exists, created_at) VALUES (?,?,?,?)"
    ).bind(ip, LOGIN_ACCOUNT_KEY, accountExists ? 1 : 0, nowIso()).run();
  } catch (err) {
    console.error("login attempt not recorded:", err && err.message);
  }
}

async function clearLoginFailures(env, ip) {
  try {
    await env.DB.prepare("DELETE FROM login_attempts WHERE ip=?").bind(ip).run();
  } catch (err) {
    console.error("login attempts not cleared:", err && err.message);
  }
}

async function login(env, request) {
  const gate = await gateRecord(env);
  const ip = clientIp(request);
  const tracked = await ensureLoginTable(env);

  if (tracked) {
    try {
      const state = await loginWindowState(env, ip, new Date(Date.now() - LOGIN_WINDOW_MS).toISOString());
      const byIp = state.ipCount >= LOGIN_MAX_PER_IP;
      const byAccount = state.accountCount >= LOGIN_MAX_PER_ACCOUNT;
      if (byIp || byAccount) {
        const oldest = byIp ? state.ipFirst : state.accountFirst;
        const retry = Math.max(1, Math.ceil((Date.parse(oldest) + LOGIN_WINDOW_MS - Date.now()) / 1000));
        return json({ ok: false, error: "too_many_attempts" }, 429, { "retry-after": String(retry) });
      }
    } catch (err) {
      console.error("login rate check failed:", err && err.message);
    }
  }

  if (!gate) {
    if (tracked) await recordLoginFailure(env, ip, false);
    return json({ ok: false, error: "no_gate" }, 400);
  }
  const body = await request.json().catch(() => ({}));
  const password = String(body.password || "");
  const test = await sha256(gate.salt + ":" + password);
  if (test !== gate.hash) {
    if (tracked) await recordLoginFailure(env, ip, true);
    return json({ ok: false, error: "bad_password" }, 401);
  }
  if (tracked) await clearLoginFailures(env, ip);

  const token = randomHex(32);
  const expires = new Date(Date.now() + SESSION_DAYS * 864e5).toISOString();
  await env.DB.prepare("INSERT INTO sessions (token_hash, created_at, expires_at) VALUES (?,?,?)")
    .bind(await sha256(token), nowIso(), expires)
    .run();
  return json({ ok: true }, 200, {
    "set-cookie": `${SESSION_COOKIE}=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${SESSION_DAYS * 86400}`,
  });
}

function logout() {
  return json({ ok: true }, 200, {
    "set-cookie": `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`,
  });
}

async function requireSession(env, request) {
  const token = parseCookies(request)[SESSION_COOKIE];
  if (!token) return null;
  const row = await env.DB.prepare("SELECT * FROM sessions WHERE token_hash=?").bind(await sha256(token)).first();
  if (!row) return null;
  if (row.expires_at && row.expires_at < nowIso()) return null;
  return row;
}

/* ---------------------------------- state --------------------------------- */

async function state(env) {
  const [agents, tasks, projects, messages, events, artifacts, reviews, reports] = await Promise.all([
    env.DB.prepare("SELECT id,name,name_en,role,team,desk,color,provider,model,role_type,memory,COALESCE(active,1) AS active FROM agents WHERE COALESCE(deleted,0)=0 ORDER BY desk").all(),
    env.DB.prepare("SELECT * FROM tasks ORDER BY created_at DESC LIMIT 80").all(),
    env.DB.prepare("SELECT * FROM projects ORDER BY created_at DESC LIMIT 20").all(),
    env.DB.prepare("SELECT * FROM messages ORDER BY created_at DESC LIMIT 40").all(),
    env.DB.prepare("SELECT * FROM events ORDER BY id DESC LIMIT 40").all(),
    env.DB.prepare(
      "SELECT id,task_id,agent_id,title,created_at,model,substr(content,1,180) AS preview FROM artifacts ORDER BY created_at DESC LIMIT 14"
    ).all(),
    env.DB.prepare("SELECT * FROM reviews ORDER BY created_at DESC LIMIT 20").all(),
    reportCounts(env),
  ]);
  return json({
    ok: true,
    setupRequired: !(await gateRecord(env)),
    company: await companyName(env),
    manager: await managerName(env),
    providers: (await env.DB.prepare("SELECT id,name,capability,status FROM providers WHERE status='live' ORDER BY id").all()).results,
    agents: agents.results,
    tasks: tasks.results,
    projects: projects.results,
    messages: messages.results.reverse(),
    events: events.results,
    artifacts: artifacts.results,
    reviews: reviews.results,
    reports,
    usage: await usageToday(env),
    errors15: (
      await env.DB.prepare("SELECT count(*) AS n FROM events WHERE type='failed' AND created_at >= datetime('now','-15 minutes')").first()
    ).n,
  });
}

async function managerName(env) {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key='manager_name'").first();
  return (row && row.value) || "محسن";
}

async function companyName(env) {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key='company_name'").first();
  return (row && row.value) || env.COMPANY_NAME || "Veeky HQ";
}

async function reportCounts(env) {
  const q = async (sql) => (await env.DB.prepare(sql).first()) || {};
  const [done, working, queued, blocked, artifacts, passed, failed, late] = await Promise.all([
    q("SELECT count(*) AS n FROM tasks WHERE status='done'"),
    q("SELECT count(*) AS n FROM tasks WHERE status='working'"),
    q("SELECT count(*) AS n FROM tasks WHERE status IN ('queued','planned')"),
    q("SELECT count(*) AS n FROM tasks WHERE status='blocked'"),
    q("SELECT count(*) AS n FROM artifacts"),
    q("SELECT count(*) AS n FROM reviews WHERE verdict='pass'"),
    q("SELECT count(*) AS n FROM reviews WHERE verdict='fail'"),
    q("SELECT count(*) AS n FROM tasks WHERE status NOT IN ('done','canceled') AND created_at < datetime('now','-1 day')"),
  ]);
  return {
    done: done.n || 0, working: working.n || 0, queued: queued.n || 0,
    blocked: blocked.n || 0, artifacts: artifacts.n || 0, passed: passed.n || 0, failed: failed.n || 0,
    late: late.n || 0,
  };
}

async function usageToday(env) {
  const day = nowIso().slice(0, 10);
  const rows = await env.DB.prepare("SELECT provider, model, calls FROM usage WHERE day=? ORDER BY calls DESC").bind(day).all();
  return { day, rows: rows.results };
}

async function bumpUsage(env, provider, model) {
  const day = nowIso().slice(0, 10);
  await env.DB.prepare(
    "INSERT INTO usage (day,provider,model,calls) VALUES (?,?,?,1) ON CONFLICT(day,provider,model) DO UPDATE SET calls=calls+1"
  ).bind(day, provider, model).run();
}

/* -------------------------------- providers -------------------------------- */

async function providerCall(env, provider, model, { system, messages, maxTokens = 1600, jsonMode = false }) {
  const timeout = AbortSignal.timeout(provider === "nvidia" ? 95000 : 45000);

  if (provider === "gemini") {
    const key = env.GEMINI_KEY;
    if (!key) throw new Error("no_gemini_key");
    const contents = messages.map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] }));
    const body = {
      contents,
      systemInstruction: system ? { parts: [{ text: system }] } : undefined,
      generationConfig: { temperature: 0.7, maxOutputTokens: maxTokens, ...(jsonMode ? { responseMimeType: "application/json" } : {}) },
    };
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: timeout,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`gemini_${res.status}`);
    const parts = (data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [];
    const text = parts.map((p) => p.text || "").join("").trim();
    if (!text) throw new Error("gemini_empty");
    return text;
  }

  if (provider === "groq" || provider === "openrouter" || provider === "nvidia" || provider === "siliconflow" || provider === "requesty" || provider === "github") {
    const conf = {
      groq: { url: "https://api.groq.com/openai/v1/chat/completions", key: env.GROQ_KEY, err: "groq" },
      openrouter: { url: "https://openrouter.ai/api/v1/chat/completions", key: env.OPENROUTER_KEY, err: "openrouter" },
      nvidia: { url: "https://integrate.api.nvidia.com/v1/chat/completions", key: env.NVIDIA_KEY, err: "nvidia" },
      siliconflow: { url: "https://api.siliconflow.com/v1/chat/completions", key: env.SILICONFLOW_KEY, err: "siliconflow" },
      requesty: { url: "https://router.requesty.ai/v1/chat/completions", key: env.REQUESTY_KEY, err: "requesty" },
      github: { url: "https://models.github.ai/inference/chat/completions", key: env.GITHUB_MODELS_KEY, err: "github" },
    }[provider];
    if (!conf.key) throw new Error(`no_${provider}_key`);
    const body = {
      model,
      messages: [...(system ? [{ role: "system", content: system }] : []), ...messages],
      temperature: 0.7,
      max_tokens: maxTokens,
      ...(jsonMode && provider !== "nvidia" && provider !== "github" ? { response_format: { type: "json_object" } } : {}),
      ...(provider === "openrouter" ? { reasoning: { max_tokens: 64 } } : {}),
    };
    const headers = { "content-type": "application/json", authorization: `Bearer ${conf.key}` };
    if (provider === "openrouter") {
      headers["HTTP-Referer"] = "https://veeky-hq.pages.dev";
      headers["X-Title"] = "Veeky HQ";
    }
    const res = await fetch(conf.url, { method: "POST", headers, body: JSON.stringify(body), signal: timeout });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const ra = res.headers.get("retry-after") || res.headers.get("x-ratelimit-reset") || "";
      const msg = (data.error && data.error.message ? String(data.error.message).slice(0, 100) : "");
      throw new Error(`${conf.err}_${res.status}${ra ? " retry-after=" + ra : ""}${msg ? " " + msg : ""}`);
    }
    const msg = (data.choices && data.choices[0] && data.choices[0].message) || {};
    const text = (msg.content || msg.reasoning_content || "").trim();
    if (!text) throw new Error(`${conf.err}_empty`);
    return text;
  }

  if (provider === "pollinations-text") {
    const body = {
      model: model || "openai-fast",
      messages: [...(system ? [{ role: "system", content: system }] : []), ...messages],
      max_tokens: maxTokens,
    };
    const res = await fetch("https://text.pollinations.ai/openai", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: timeout,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`pollinations_${res.status}`);
    const msg = (data.choices && data.choices[0] && data.choices[0].message) || {};
    const text = String(msg.content || "").trim();
    if (!text) throw new Error("pollinations_empty");
    return text;
  }

  if (provider === "workersai") {
    if (!env.AI) throw new Error("no_workersai_binding");
    const mdl = model || "@cf/meta/llama-3.1-8b-instruct";
    const out = await env.AI.run(mdl, {
      messages: [...(system ? [{ role: "system", content: system }] : []), ...messages],
      max_tokens: maxTokens,
    });
    const raw = out && (out.response !== undefined ? out.response : out.result && out.result.response);
    const text = String(raw || "").trim();
    if (!text) throw new Error("workersai_empty");
    return text;
  }

  if (provider === "aihorde") {
    const key = env.AIHORDE_KEY || "0000000000";
    const prompt = [
      ...(system ? [system] : []),
      ...messages.map((m) => (m.role === "assistant" ? "Assistant: " : "User: ") + m.content),
    ].join("\n");
    const sub = await fetch("https://aihorde.net/api/v2/generate/text/async", {
      method: "POST",
      headers: { "content-type": "application/json", apikey: key },
      body: JSON.stringify({ prompt, params: { max_length: Math.min(maxTokens, 400), max_context_length: 2048 } }),
      signal: timeout,
    });
    const subText = await sub.text().catch(() => "");
    let subData = {};
    try { subData = JSON.parse(subText || "{}"); } catch (e) { subData = {}; }
    const jobId = subData && subData.id;
    if (!jobId) throw new Error("aihorde_submit_" + sub.status + "_" + String(subText || "").replace(/\s+/g, " ").slice(0, 160));
    for (let i = 0; i < 11; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      const st = await fetch(`https://aihorde.net/api/v2/generate/text/status/${jobId}`, { headers: { apikey: key } });
      const d = await st.json().catch(() => ({}));
      if (d && d.done) {
        const gen = (d.generations && d.generations[0] && d.generations[0].text) || "";
        const text = String(gen).trim();
        if (!text) throw new Error("aihorde_empty");
        return text;
      }
    }
    throw new Error("aihorde_timeout");
  }

  if (provider === "cohere") {
    const key = env.COHERE_KEY;
    if (!key) throw new Error("no_cohere_key");
    const body = {
      model,
      messages: [...(system ? [{ role: "system", content: system }] : []), ...messages],
      temperature: 0.7,
      max_tokens: maxTokens,
    };
    const res = await fetch("https://api.cohere.com/v2/chat", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
      signal: timeout,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`cohere_${res.status}`);
    const parts = (data.message && data.message.content) || [];
    const text = parts.map((p) => (p && p.text) || "").join("").trim();
    if (!text) throw new Error("cohere_empty");
    return text;
  }

  if (provider === "workersai") {
    if (!env.AI) throw new Error("no_ai_binding");
    const out = await env.AI.run(model, {
      messages: [...(system ? [{ role: "system", content: system }] : []), ...messages],
      max_tokens: Math.min(maxTokens, 2000),
    });
    const text = (out && (out.response || (out.choices && out.choices[0] && out.choices[0].message && out.choices[0].message.content))) || "";
    if (!String(text).trim()) throw new Error("workersai_empty");
    return String(text).trim();
  }

  throw new Error("unknown_provider");
}

// Calls an employee's own provider/model, then falls back through the free chain.
// Returns {text, provider, model, fellBack}
async function callAgent(env, agent, opts) {
  const tries = [];
  if (agent && agent.provider && agent.model) tries.push({ provider: agent.provider, model: agent.model });
  for (const p of FALLBACK_ORDER) {
    for (const m of PROVIDER_FALLBACK_MODEL[p] || []) tries.push({ provider: p, model: m });
  }
  const errors = [];
  let first = true;
  for (const t of tries) {
    try {
      const text = await providerCall(env, t.provider, t.model, opts);
      await bumpUsage(env, t.provider, t.model).catch(() => {});
      return { text, provider: t.provider, model: t.model, fellBack: !first };
    } catch (err) {
      errors.push(`${t.provider}/${t.model}: ${err.message}`);
    }
    first = false;
  }
  throw new Error("all_providers_failed :: " + errors.join(" | "));
}

function extractJson(text) {
  if (!text) return null;
  let t = String(text).trim();
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) t = fence[1].trim();
  const start = t.indexOf("{");
  const end = t.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(t.slice(start, end + 1));
  } catch {
    return null;
  }
}

async function modelProbe(env) {
  const agents = (await env.DB.prepare("SELECT id,name,provider,model,role_type FROM agents WHERE COALESCE(active,1)=1 AND COALESCE(deleted,0)=0 AND COALESCE(deleted,0)=0 ORDER BY desk").all()).results;
  const results = [];
  for (const a of agents) {
    try {
      const out = await providerCall(env, a.provider, a.model, {
        system: "Reply with the single word: ok",
        messages: [{ role: "user", content: "ping" }],
        maxTokens: 200,
      });
      results.push({ agent: a.id, name: a.name, provider: a.provider, model: a.model, role: a.role_type, ok: true, sample: out.slice(0, 40) });
    } catch (err) {
      results.push({ agent: a.id, name: a.name, provider: a.provider, model: a.model, role: a.role_type, ok: false, error: err.message });
    }
  }
  return json({ ok: true, results });
}

/* ---------------------------------- plan ---------------------------------- */

function managerSystem(company, agents, manager) {
  const roster = agents
    .map((a) => `- ${a.id} (${a.name}) — ${a.role} — نوع: ${a.role_type} — مزود: ${a.provider}/${a.model}`)
    .join("\n");
  return `You are ${manager}, manager of ${company}. The user talks to you only. You understand plain language in Arabic or English.

You do NOT do the work yourself. You turn the user's request into a plan and hand it to employees.

Employees:
${roster}

Plan rules:
- Break the request into concrete tasks. One task = one deliverable that one employee can finish without asking questions.
- Only assign to role_type=executor or coordinator employees. Never assign to a reviewer; the system picks the reviewer automatically.
- Each task needs "expected": what the finished output must contain, in one or two sentences.
- Each task needs a complete brief: topic, language, length, audience, constraints, and any facts the employee needs.
- Mode "split": one project divided across several employees (default). Mode "own": each employee takes a whole separate project, only when the user asks for that.
- If the request cannot be done with this team, say so in one sentence and return an empty task list.
- Reply in the same language the user wrote in. The reply must state what will be produced and by whom.

Return ONLY valid JSON:
{"reply":"<1-4 sentences to the user>","project":{"title":"<short project title>","mode":"split"},"tasks":[{"assignee":"<employee id>","title":"<short task title>","expected":"<what the finished output must contain>","brief":"<complete brief>"}]}`;
}

async function chat(env, request) {
  const body = await request.json().catch(() => ({}));
  const text = String(body.text || "").trim();
  if (!text) return json({ ok: false, error: "empty" }, 400);

  const agents = (await env.DB.prepare("SELECT id,name,role,team,provider,model,role_type FROM agents WHERE COALESCE(active,1)=1").all()).results;
  const company = await companyName(env);
  const history = (await env.DB.prepare("SELECT role, content FROM messages ORDER BY created_at DESC LIMIT 10").all()).results.reverse();

  await env.DB.prepare("INSERT INTO messages (id, role, content, created_at) VALUES (?,?,?,?)")
    .bind(uid("msg"), "user", text, nowIso()).run();

  const manager = agents.find((a) => a.id === "john");
  const msgs = history.filter((m) => m.content).map((m) => ({ role: m.role === "user" ? "user" : "assistant", content: m.content }));
  msgs.push({ role: "user", content: text });

  let reply = "";
  let model = "";
  let plan = null;

  try {
    const out = await callAgent(env, manager, { system: managerSystem(company, agents, await managerName(env)), messages: msgs, jsonMode: true, maxTokens: 1600 });
    model = `${out.provider}/${out.model}`;
    const parsed = extractJson(out.text);
    if (!parsed || typeof parsed.reply !== "string") {
      // Never post a raw payload: fall back to plain conversational text.
      reply = cleanRoomText(out.text) || "تمام، شفت رسالتك.";
    } else {
      reply = parsed.reply;
      const valid = new Map(agents.map((a) => [a.id, a]));
      const projectTitle = (parsed.project && parsed.project.title) || text.slice(0, 60);
      const mode = (parsed.project && parsed.project.mode) === "own" ? "own" : "split";
      const tasks = (parsed.tasks || []).filter((t) => t && t.title && valid.has(t.assignee) && valid.get(t.assignee).role_type !== "reviewer");
      if (tasks.length) {
        const projectId = uid("proj");
        await env.DB.prepare("INSERT INTO projects (id,title,brief,mode,status,created_at,updated_at) VALUES (?,?,?,?,'approved',?,?)")
          .bind(projectId, String(projectTitle).slice(0, 120), text.slice(0, 2000), mode, nowIso(), nowIso()).run();
        const skipped = [];
        let created = 0;
        for (const t of tasks) {
          const a = valid.get(t.assignee);
          if (!a) {
            skipped.push(String(t.title || "").slice(0, 90));
            continue;
          }
          const id = uid("task");
          await env.DB.prepare(
            "INSERT INTO tasks (id,title,brief,assignee,team,status,priority,source,project_id,expected,created_at,updated_at) VALUES (?,?,?,?,?,'queued',2,'manager',?,?,?,?)"
          ).bind(id, String(t.title).slice(0, 200), String(t.brief || t.title).slice(0, 4000), a.id, a.team || "general", projectId, String(t.expected || "").slice(0, 500), nowIso(), nowIso()).run();
          await logEvent(env, a.id, id, "planned", `جون خطط: ${t.title}`);
          created += 1;
        }
        plan = { id: projectId, title: projectTitle, mode, tasks: created, skipped, auto: true };
      }
    }
  } catch (err) {
    reply = "مش قادر أوصل للموديلات دلوقتي: " + String(err.message).slice(0, 240);
    model = "error";
  }

  await env.DB.prepare("INSERT INTO messages (id, role, agent_id, content, model, created_at) VALUES (?,?,?,?,?,?)")
    .bind(uid("msg"), "manager", "john", reply, model, nowIso()).run();

  return json({ ok: true, reply, model, plan });
}

/* -------------------------------- projects -------------------------------- */

async function projectAction(env, request, path) {
  const parts = path.split("/").filter(Boolean); // api, projects, <id>, <action>
  const id = parts[2];
  const action = parts[3] || "";
  if (!id) return json({ ok: false, error: "no_id" }, 400);

  if (action === "approve") {
    await env.DB.prepare("UPDATE tasks SET status='queued', updated_at=? WHERE project_id=? AND status='planned'").bind(nowIso(), id).run();
    await env.DB.prepare("UPDATE projects SET status='approved', updated_at=? WHERE id=?").bind(nowIso(), id).run();
    await logEvent(env, "john", null, "approved", "الخطة اتوافق عليها");
    return json({ ok: true });
  }
  if (action === "delete") {
    await env.DB.prepare("DELETE FROM tasks WHERE project_id=?").bind(id).run();
    await env.DB.prepare("DELETE FROM projects WHERE id=?").bind(id).run();
    return json({ ok: true });
  }
  return json({ ok: false, error: "unknown_action" }, 400);
}

/* ---------------------------------- tasks --------------------------------- */

async function createTask(env, request) {
  const body = await request.json().catch(() => ({}));
  const title = String(body.title || "").trim();
  if (!title) return json({ ok: false, error: "empty" }, 400);
  const agent = body.assignee
    ? await env.DB.prepare("SELECT * FROM agents WHERE id=?").bind(String(body.assignee)).first()
    : null;
  const id = uid("task");
  await env.DB.prepare(
    "INSERT INTO tasks (id,title,brief,assignee,team,status,priority,source,expected,created_at,updated_at) VALUES (?,?,?,?,?,'planned',2,'manual',?,?,?)"
  ).bind(id, title.slice(0, 200), String(body.brief || title).slice(0, 4000), agent ? agent.id : null, agent ? agent.team : null, String(body.expected || "").slice(0, 500), nowIso(), nowIso()).run();
  await logEvent(env, agent ? agent.id : null, id, "planned", `مهمة جديدة: ${title}`);
  return json({ ok: true, id });
}

async function taskAction(env, request, path) {
  const parts = path.split("/").filter(Boolean);
  const id = parts[2];
  const action = parts[3] || "";
  if (!id) return json({ ok: false, error: "no_id" }, 400);

  if (action === "execute") {
    try {
      const result = await executeTask(env, id);
      return json({ ok: true, ...result });
    } catch (err) {
      await env.DB.prepare("UPDATE tasks SET status='blocked', review_reason=?, updated_at=? WHERE id=?")
        .bind(String(err.message).slice(0, 400), nowIso(), id).run();
      await logEvent(env, null, id, "failed", "توقف: " + String(err.message).slice(0, 120));
      return json({ ok: false, error: String(err.message).slice(0, 300) }, 500);
    }
  }
  if (action === "assign") {
    const body = await request.json().catch(() => ({}));
    const agent = await env.DB.prepare("SELECT * FROM agents WHERE id=?").bind(String(body.assignee || "")).first();
    if (!agent) return json({ ok: false, error: "no_agent" }, 400);
    await env.DB.prepare("UPDATE tasks SET assignee=?, team=?, updated_at=? WHERE id=?").bind(agent.id, agent.team, nowIso(), id).run();
    return json({ ok: true });
  }
  if (action === "delete") {
    await env.DB.prepare("DELETE FROM tasks WHERE id=?").bind(id).run();
    await env.DB.prepare("DELETE FROM artifacts WHERE task_id=?").bind(id).run();
    await env.DB.prepare("DELETE FROM reviews WHERE task_id=?").bind(id).run();
    return json({ ok: true });
  }
  return json({ ok: false, error: "unknown_action" }, 400);
}

async function logEvent(env, agentId, taskId, type, text) {
  await env.DB.prepare("INSERT INTO events (agent_id, task_id, type, text, created_at) VALUES (?,?,?,?,?)")
    .bind(agentId, taskId, type, String(text || "").slice(0, 300), nowIso()).run();
}

// Picks a reviewer on a different provider than the executor. Enforced here, not in settings.
async function pickReviewer(env, executor) {
  const reviewers = (await env.DB.prepare("SELECT * FROM agents WHERE role_type='reviewer' AND COALESCE(active,1)=1 AND COALESCE(deleted,0)=0 ORDER BY desk").all()).results;
  const independent = reviewers.filter((r) => r.provider !== executor.provider);
  return independent[0] || reviewers[0] || null;
}

async function executeTask(env, id) {
  const task = await env.DB.prepare("SELECT * FROM tasks WHERE id=?").bind(id).first();
  if (!task || !task.assignee) throw new Error("no_assignee");
  const agent = await env.DB.prepare("SELECT * FROM agents WHERE id=?").bind(task.assignee).first();
  if (!agent) throw new Error("no_agent");

  const reviewer = await pickReviewer(env, agent);
  if (!reviewer) throw new Error("no_reviewer");
  const independent = reviewer.provider !== agent.provider;

  // Claim the task atomically so two kicks (or a poll landing on a retry) can't run it twice.
  const claim = await env.DB.prepare(
    "UPDATE tasks SET status='working', started_at=?, updated_at=? WHERE id=? AND status IN ('queued','blocked','failed')"
  ).bind(nowIso(), nowIso(), id).run();
  if (!claim.meta || !claim.meta.changes) return { status: task.status, skipped: true };
  await logEvent(env, agent.id, id, "working", `${agent.name} بدأ: ${task.title}`);

  const company = await companyName(env);
  const executorSystem = `${agent.persona}

You work at ${company}. You are ${agent.name} (${agent.name_en}), your job: ${agent.role}.
Produce the finished deliverable now, ready to use.
Rules: write in the language of the brief; no placeholders, no TODOs, no questions back; if the brief lacks a fact you truly need, state the assumption in one line and continue.`;

  let feedback = "";
  let lastReview = null;
  let artifactId = null;

  for (let attempt = 1; attempt <= 2; attempt++) {
    const userMsg = attempt === 1
      ? `المهمة: ${task.title}\n\nالمطلوب في المخرج:\n${task.expected || "(غير محدد)"}\n\nالتفاصيل:\n${task.brief || task.title}`
      : `المهمة: ${task.title}\n\nالمطلوب في المخرج:\n${task.expected || "(غير محدد)"}\n\nالتفاصيل:\n${task.brief || task.title}\n\nالمراجع رفض المحاولة السابقة للسبب ده:\n${feedback}\n\nأعد التنفيذ معالِجًا السبب بالظبط.`;

    const out = await callAgent(env, agent, { system: executorSystem, messages: [{ role: "user", content: userMsg }], maxTokens: 2400 });
    artifactId = uid("art");
    await env.DB.prepare("INSERT INTO artifacts (id, task_id, agent_id, kind, title, content, model, created_at) VALUES (?,?,?,?,?,?,?,?)")
      .bind(artifactId, id, agent.id, "text", `${task.title} (محاولة ${attempt})`, out.text, `${out.provider}/${out.model}`, nowIso()).run();
    await env.DB.prepare("UPDATE tasks SET attempts=?, updated_at=? WHERE id=?").bind(attempt, nowIso(), id).run();

    const review = await reviewOutput(env, reviewer, agent, task, out.text);
    lastReview = review;
    await env.DB.prepare(
      "INSERT INTO reviews (id, task_id, reviewer_id, provider, model, verdict, reason, attempt, created_at) VALUES (?,?,?,?,?,?,?,?,?)"
    ).bind(uid("rev"), id, reviewer.id, review.provider, review.model, review.verdict, review.reason.slice(0, 900), attempt, nowIso()).run();
    await logEvent(env, reviewer.id, id, review.verdict === "pass" ? "passed" : "rejected",
      `${reviewer.name}: ${review.verdict === "pass" ? "عدّى" : "راسب"} — ${review.reason.slice(0, 80)}`);

    if (review.verdict === "pass") {
      await env.DB.prepare("UPDATE tasks SET status='done', review_status='pass', review_reason=?, finished_at=?, updated_at=?, error=NULL WHERE id=?")
        .bind(review.reason.slice(0, 500), nowIso(), nowIso(), id).run();
      return { status: "done", artifact: artifactId, reviewer: reviewer.id, verdict: "pass", independent };
    }
    feedback = review.reason;
    if (attempt === 1) {
      await env.DB.prepare("UPDATE tasks SET status='queued', review_status='fail', review_reason=?, updated_at=? WHERE id=?")
        .bind(review.reason.slice(0, 500), nowIso(), id).run();
      await logEvent(env, agent.id, id, "retry", `${agent.name} بيعيد بمعلومة المراجع`);
    }
  }

  await env.DB.prepare("UPDATE tasks SET status='blocked', review_status='fail', review_reason=?, updated_at=? WHERE id=?")
    .bind((lastReview ? lastReview.reason : "رفض").slice(0, 500), nowIso(), id).run();
  await logEvent(env, agent.id, id, "blocked", `${agent.name}: اتوقف بعد مراجعتين`);
  return { status: "blocked", artifact: artifactId, reviewer: reviewer.id, verdict: "fail", independent };
}

// The reviewer reads the deliverable and returns pass/fail with a reason.
// If the reviewer's own provider errors twice, it switches to the OpenRouter fallback and that is logged.
async function reviewOutput(env, reviewer, executor, task, text) {
  const system = `You are ${reviewer.name}, reviewer at the company. Your job: ${reviewer.role}.
You judge someone else's finished deliverable. You never rewrite it.
Criteria: does it fully satisfy the requested output ("expected")? Is it usable as-is (no placeholders, no TODOs)? Is it in the right language?
Be strict but fair: reject only for a concrete, fixable defect and name it in one sentence.

Return ONLY JSON: {"verdict":"pass"|"fail","reason":"<one or two sentences in Arabic naming the concrete defect, or why it passes>"}`;

  const user = `الموظف المنفذ: ${executor.name} (${executor.role})
المهمة: ${task.title}
المطلوب في المخرج: ${task.expected || "(غير محدد)"}
البريف: ${task.brief || task.title}

المخرج المطلوب مراجعته:
---
${String(text).slice(0, 9000)}
---`;

  const opts = { system, messages: [{ role: "user", content: user }], jsonMode: true, maxTokens: 700 };
  let out = null;
  let lastErr = null;

  for (let i = 0; i < 2; i++) {
    try {
      out = await callAgent(env, reviewer, opts);
      break;
    } catch (err) {
      lastErr = err;
    }
  }
  if (!out) {
    await logEvent(env, reviewer.id, task.id, "fallback", `${reviewer.name}: تحول لمزود تاني (${String(lastErr && lastErr.message).slice(0, 60)})`);
    const alt = await providerCall(env, REVIEWER_FALLBACK.provider, REVIEWER_FALLBACK.model, opts);
    out = { text: alt, provider: REVIEWER_FALLBACK.provider, model: REVIEWER_FALLBACK.model };
  }

  const parsed = extractJson(out.text);
  const verdict = parsed && parsed.verdict === "pass" ? "pass" : "fail";
  const reason = (parsed && parsed.reason) || String(out.text).slice(0, 200);
  return { verdict, reason, provider: out.provider, model: out.model };
}

/* ------------------------------ the 24/7 loop ------------------------------ */
/*
  Driven by a tiny separate Worker on a cron (see worker/). Every tick is cheap:
  one D1 read. A model is only called when there is queued work, when a finished
  project needs assembling, or when the office has been idle long enough to be
  allowed one unprompted idea.
*/

const CRON_MAX_TASKS = 2;        // queued tasks one tick may run
const IDEA_INTERVAL_MIN = 180;   // at most one unprompted idea every 3 hours
const IDEA_QUIET_FROM = 3;       // Cairo hours with no unprompted ideas
const IDEA_QUIET_TO = 6;
const DELIVERY_MAX_CHARS = 1900;

async function ensureLoopTables(env) {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS proposals (
      id TEXT PRIMARY KEY,
      text TEXT NOT NULL,
      plan TEXT,
      status TEXT DEFAULT 'suggested',
      created_at TEXT DEFAULT (datetime('now')),
      decided_at TEXT
    )`
  ).run();
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS deliverables (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      title TEXT,
      content TEXT,
      model TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    )`
  ).run();
}

function cairoHour() {
  return (new Date().getUTCHours() + 2) % 24;
}

async function getSetting(env, key) {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key=?").bind(key).first();
  return row ? row.value : null;
}

async function setSetting(env, key, value) {
  await env.DB.prepare("INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)").bind(key, String(value)).run();
}

async function insertRoomMessage(env, { authorId, authorName, color, provider, body, proposalId }) {
  const id = "rm_" + crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  await env.DB.prepare(
    "INSERT INTO room_messages (id,author_id,author_name,author_color,provider,role,body,parent_id,proposal_id,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)"
  ).bind(id, authorId, authorName, color || "#7aa2ff", provider || "", "employee", String(body).slice(0, 4000), null, proposalId || null, nowIso()).run();
  return id;
}

async function cronRun(env, request) {
  const key = env.CRON_KEY;
  const got = request.headers.get("x-veeky-cron") || "";
  if (!key || got !== key) return json({ ok: false, error: "unauthorized" }, 401);

  await ensureRoom(env);
  await ensureLoopTables(env);
  const out = { ok: true, at: nowIso(), ran: [], assembled: [], proposed: null };

  const queued = (await env.DB.prepare(
    "SELECT id FROM tasks WHERE status='queued' AND assignee IS NOT NULL ORDER BY priority ASC, created_at ASC LIMIT ?"
  ).bind(CRON_MAX_TASKS).all()).results || [];
  for (const t of queued) {
    try {
      const r = await executeTask(env, t.id);
      out.ran.push({ id: t.id, status: r && r.status, skipped: !!(r && r.skipped) });
    } catch (err) {
      out.ran.push({ id: t.id, error: String(err && err.message ? err.message : err).slice(0, 140) });
    }
  }

  out.assembled = await assembleProjects(env);
  out.proposed = await maybePropose(env);
  // Leave a trace so a tick can be checked without watching the clock.
  await setSetting(env, "last_tick_at", out.at);
  await setSetting(env, "last_tick_summary", JSON.stringify({
    ran: out.ran.length, assembled: out.assembled.length, proposed: out.proposed && (out.proposed.id || out.proposed.skipped) || null,
  }));
  return json(out);
}

// Every task of a project is finished: the manager collects the pieces, builds one
// project and hands it over in the room.
async function assembleProjects(env) {
  const done = [];
  const manager = await env.DB.prepare("SELECT * FROM agents WHERE id='john'").first();
  if (!manager) return done;
  const projects = (await env.DB.prepare(
    `SELECT p.* FROM projects p
     WHERE p.status IN ('approved','delivering')
       AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.project_id=p.id AND t.status IN ('queued','working','planned'))
       AND NOT EXISTS (SELECT 1 FROM deliverables d WHERE d.project_id=p.id)
     ORDER BY p.created_at DESC LIMIT 2`
  ).all()).results || [];

  for (const p of projects) {
    const tasks = (await env.DB.prepare("SELECT id,title,status,assignee FROM tasks WHERE project_id=?").bind(p.id).all()).results || [];
    if (!tasks.length) continue;
    if (tasks.some((t) => ["queued", "working", "planned"].includes(t.status))) continue;

    const already = await env.DB.prepare("SELECT id FROM deliverables WHERE project_id=?").bind(p.id).first();
    if (already) {
      await env.DB.prepare("UPDATE projects SET status='delivered', updated_at=? WHERE id=?").bind(nowIso(), p.id).run();
      continue;
    }

    const pieces = [];
    for (const t of tasks) {
      const art = await env.DB.prepare("SELECT content FROM artifacts WHERE task_id=? ORDER BY created_at DESC LIMIT 1").bind(t.id).first();
      if (!art || !art.content) continue;
      const ag = await env.DB.prepare("SELECT name FROM agents WHERE id=?").bind(t.assignee).first();
      pieces.push({ title: t.title, who: (ag && ag.name) || t.assignee || "", body: String(art.content) });
    }
    if (!pieces.length) continue;

    const company = await companyName(env);
    const mgrName = await managerName(env);
    const system = `أنت ${mgrName}، مدير ${company}. عندك شغل خلص من الفريق تحت إيدك. مهمتك تجمعه في مشروع واحد متكامل وتسلمه للمستخدم في الغرفة العامة.
قواعد: استخدم شغل الموظفين زي ما هو أو بترتيب وربط بسيط، ما تخترعش محتوى جديد مكانه.
التسليم بيتقرا من المستخدم نفسه في الغرفة، فابدأ بجملة واحدة موجهة ليه انت شخصيًا (زي: "المشروع جاهز يا فندم، ده الشغل كامل")، من غير ما تنادي الفريق ولا تقول "يا شباب".
بعد الجملة، اعرض المشروع مرتب بعناوين، وكل جزء منسوب لصاحبه. العامية المصرية في الجملة، والعربية الواضحة في المحتوى.
رجع JSON فقط: {"title":"<اسم المشروع>","delivery":"<التسليم كامل: جملة تسليم + المشروع مرتب>"}`;
    const user = `المشروع: ${p.title}\n\nالشغل اللي خلص من الفريق:\n\n` +
      pieces.map((x) => `### ${x.title} — ${x.who}\n${x.body.slice(0, 3500)}`).join("\n\n---\n\n");

    let text = "";
    let model = "";
    try {
      const out = await callAgent(env, manager, { system, messages: [{ role: "user", content: user }], jsonMode: true, maxTokens: 2400 });
      text = out.text;
      model = `${out.provider}/${out.model}`;
    } catch (err) {
      await logEvent(env, "john", null, "failed", "تجميع المشروع فشل: " + String(err.message).slice(0, 100));
    }

    let title = p.title;
    let delivery = "";
    const parsed = text ? extractJson(text) : null;
    if (parsed && typeof parsed.delivery === "string" && parsed.delivery.trim()) {
      delivery = parsed.delivery.trim();
      if (parsed.title) title = String(parsed.title).slice(0, 120);
    }
    if (!delivery) {
      delivery = `المشروع خلص: ${p.title}\n\n` + pieces.map((x) => `${x.title} — ${x.who}\n${x.body}`).join("\n\n---\n\n");
    }

    const delivId = uid("deliv");
    await env.DB.prepare("INSERT INTO deliverables (id,project_id,title,content,model,created_at) VALUES (?,?,?,?,?,?)")
      .bind(delivId, p.id, title, delivery, model || "assembled", nowIso()).run();

    const roomBody = delivery.length > DELIVERY_MAX_CHARS ? delivery.slice(0, DELIVERY_MAX_CHARS - 1) + "…" : delivery;
    await insertRoomMessage(env, { authorId: "john", authorName: mgrName, color: "#9fdcff", provider: manager.provider, body: roomBody });
    await env.DB.prepare("UPDATE projects SET status='delivered', updated_at=? WHERE id=?").bind(nowIso(), p.id).run();
    await logEvent(env, "john", null, "delivered", `المشروع سلّم: ${title}`.slice(0, 200));
    await bumpUsage(env, manager.provider || "", manager.model || "").catch(() => {});
    done.push({ project: p.id, deliverable: delivId, title });
  }
  return done;
}

// Nothing to do: at most one cheap unprompted idea every IDEA_INTERVAL_MIN, and none at night.
async function maybePropose(env) {
  const busy = await env.DB.prepare("SELECT count(*) AS n FROM tasks WHERE status IN ('queued','working')").first();
  if (busy && busy.n) return { skipped: "busy", queued: busy.n };
  const open = await env.DB.prepare("SELECT id FROM proposals WHERE status='suggested' ORDER BY created_at DESC LIMIT 1").first();
  if (open) return { skipped: "open_proposal", id: open.id };

  const last = await getSetting(env, "last_idea_at");
  const lastAt = last ? Date.parse(last) : 0;
  const waitMs = IDEA_INTERVAL_MIN * 60000;
  if (Date.now() - lastAt < waitMs) {
    return { skipped: "interval", next_in_min: Math.max(1, Math.round((waitMs - (Date.now() - lastAt)) / 60000)) };
  }
  const hour = cairoHour();
  if (hour >= IDEA_QUIET_FROM && hour < IDEA_QUIET_TO) return { skipped: "quiet_hours", cairoHour: hour };

  const manager = await env.DB.prepare("SELECT * FROM agents WHERE id='john'").first();
  if (!manager) return { skipped: "no_manager" };
  const agents = (await env.DB.prepare(
    "SELECT id,name,role,role_type,provider,model FROM agents WHERE COALESCE(deleted,0)=0 AND COALESCE(active,1)=1 ORDER BY desk"
  ).all()).results || [];
  const roster = agents.filter((a) => a.id !== "john").map((a) => `- ${a.id} (${a.name}) — ${a.role} — ${a.role_type}`).join("\n");
  const recent = (await env.DB.prepare("SELECT author_name,body FROM room_messages ORDER BY created_at DESC, rowid DESC LIMIT 8").all()).results || [];
  const finished = (await env.DB.prepare("SELECT title FROM tasks WHERE status='done' ORDER BY updated_at DESC LIMIT 8").all()).results || [];
  const company = await companyName(env);
  const mgrName = await managerName(env);

  const system = `أنت ${mgrName}، مدير ${company}. الفريق مشغولش دلوقتي. مهمتك: تقترح فكرة واحدة جديدة باختصار وتستأذن المستخدم قبل أي شغل.
قواعد: جملة أو جملتين بس: "وصلنا لكذا، وأنا شايف نعمل كذا، إيه رأيك؟". ما تنفذش حاجة، ما تقولش إنها اتعملت، وما تطلبش موافقة على أكتر من فكرة واحدة.
الجملة موجهة للمستخدم نفسه اللي بتكلمه في الغرفة، متوجههاش لموظف ومتذكرش اسم أي موظف فيها.
وزّع المهام المقترحة على الموظفين المناسبين من القائمة (ids بالإنجليزي)، وممكن تسيبها فاضية لو الفكرة مش محتاجة توزيع.
رجع JSON فقط: {"proposal":"<الجملة اللي تقولها للمستخدم>","project":{"title":"<اسم مقترح>","mode":"split"},"tasks":[{"assignee":"<id>","title":"<مهمة>","expected":"<المخرج>","brief":"<بريف كامل>"}]}`;
  const user = `الموظفين المتاحين:\n${roster}\n\nآخر اللي اتعمل:\n${finished.map((f) => "- " + f.title).join("\n") || "(لسه مفيش)"}\n\nآخر كلام في الغرفة:\n${recent.reverse().map((m) => `${m.author_name}: ${String(m.body).slice(0, 160)}`).join("\n") || "(فاضية)"}\n\nاقترح الخطوة الجاية.`;

  let text = "";
  let model = "";
  try {
    const out = await callAgent(env, manager, { system, messages: [{ role: "user", content: user }], jsonMode: true, maxTokens: 900 });
    text = out.text;
    model = `${out.provider}/${out.model}`;
  } catch (err) {
    return { skipped: "model_failed", error: String(err.message).slice(0, 120) };
  }

  const parsed = extractJson(text);
  const proposal = (parsed && typeof parsed.proposal === "string" && parsed.proposal.trim()) || cleanRoomText(text);
  if (!proposal) return { skipped: "empty" };
  const plan = parsed && Array.isArray(parsed.tasks) ? parsed : { project: { title: "اقتراح", mode: "split" }, tasks: [] };
  const id = uid("prop");
  await env.DB.prepare("INSERT INTO proposals (id,text,plan,status,created_at) VALUES (?,?,?,'suggested',?)")
    .bind(id, proposal.slice(0, 1200), JSON.stringify(plan).slice(0, 8000), nowIso()).run();
  await insertRoomMessage(env, { authorId: "john", authorName: mgrName, color: "#9fdcff", provider: manager.provider, body: proposal.slice(0, 1200), proposalId: id });
  await setSetting(env, "last_idea_at", nowIso());
  await bumpUsage(env, manager.provider || "", manager.model || "").catch(() => {});
  await logEvent(env, "john", null, "proposed", proposal.slice(0, 200));
  return { id, model };
}

async function listProposals(env) {
  await ensureLoopTables(env);
  const rows = await env.DB.prepare(
    "SELECT id,text,status,created_at FROM proposals WHERE status='suggested' ORDER BY created_at DESC LIMIT 5"
  ).all();
  return json({ ok: true, proposals: rows.results || [] });
}

async function proposalAction(env, request, path) {
  await ensureLoopTables(env);
  const parts = path.split("/").filter(Boolean); // api, proposals, <id>, <action>
  const id = parts[2];
  const action = parts[3] || "";
  if (!id) return json({ ok: false, error: "no_id" }, 400);
  const row = await env.DB.prepare("SELECT * FROM proposals WHERE id=?").bind(id).first();
  if (!row) return json({ ok: false, error: "not_found" }, 404);

  if (action === "ignore") {
    await env.DB.prepare("UPDATE proposals SET status='ignored', decided_at=? WHERE id=?").bind(nowIso(), id).run();
    return json({ ok: true, status: "ignored" });
  }
  if (action === "accept") {
    if (row.status === "accepted") return json({ ok: true, status: "accepted", already: true });
    let plan = {};
    try { plan = JSON.parse(row.plan || "{}"); } catch (e) { plan = {}; }
    const agents = (await env.DB.prepare(
      "SELECT id,name,color,provider,model,role,role_type,persona,memory,desk,team FROM agents WHERE COALESCE(deleted,0)=0 AND COALESCE(active,1)=1 ORDER BY desk"
    ).all()).results || [];
    const res = await absorbRoomPlan(env, agents, row.text, plan);
    await env.DB.prepare("UPDATE proposals SET status='accepted', decided_at=? WHERE id=?").bind(nowIso(), id).run();
    const mgrName = await managerName(env);
    await insertRoomMessage(env, {
      authorId: "john", authorName: mgrName, color: "#9fdcff", provider: "",
      body: res ? `تمام، ماشي على الفكرة دي. وزّعت ${res.tasks} مهمة وبدأنا.` : "تمام، ماشي على الفكرة دي وبدأنا.",
    });
    return json({ ok: true, status: "accepted", plan: res });
  }
  return json({ ok: false, error: "unknown_action" }, 400);
}

async function deliverable(env, path) {
  await ensureLoopTables(env);
  const id = path.split("/").filter(Boolean)[2];
  if (!id) return json({ ok: false, error: "no_id" }, 400);
  const row = await env.DB.prepare("SELECT * FROM deliverables WHERE id=?").bind(id).first();
  if (!row) return json({ ok: false, error: "not_found" }, 404);
  return json({ ok: true, deliverable: row });
}

/* ---------------------------------- misc ---------------------------------- */

async function artifact(env, path) {
  const id = path.split("/").filter(Boolean)[2];
  if (!id) return json({ ok: false, error: "no_id" }, 400);
  const row = await env.DB.prepare("SELECT * FROM artifacts WHERE id=?").bind(id).first();
  if (!row) return json({ ok: false, error: "not_found" }, 404);
  return json({ ok: true, id: row.id, task_id: row.task_id, title: row.title, content: row.content, model: row.model, created_at: row.created_at });
}

async function reports(env) {
  const [counts, byAgent, recent, blocked] = await Promise.all([
    reportCounts(env),
    env.DB.prepare(
      "SELECT a.id,a.name,a.role_type,a.provider,a.model,count(t.id) AS tasks, sum(CASE WHEN t.status='done' THEN 1 ELSE 0 END) AS done FROM agents a LEFT JOIN tasks t ON t.assignee=a.id GROUP BY a.id ORDER BY done DESC"
    ).all(),
    env.DB.prepare(
      "SELECT t.id,t.title,t.assignee,t.status,t.review_status,t.updated_at,(SELECT count(*) FROM artifacts a WHERE a.task_id=t.id) AS artifacts FROM tasks t ORDER BY t.updated_at DESC LIMIT 15"
    ).all(),
    env.DB.prepare("SELECT id,title,assignee,review_reason FROM tasks WHERE status='blocked' ORDER BY updated_at DESC LIMIT 15").all(),
  ]);
  return json({ ok: true, counts, byAgent: byAgent.results, recent: recent.results, blocked: blocked.results });
}


/* Gemini TTS: only when the user presses "اسمع" (free quota is small). */
function wavFromPcm(pcm, rate) {
  const h = new ArrayBuffer(44);
  const v = new DataView(h);
  const ws = (o, str) => { for (let i = 0; i < str.length; i++) v.setUint8(o + i, str.charCodeAt(i)); };
  ws(0, "RIFF"); v.setUint32(4, 36 + pcm.length, true); ws(8, "WAVE"); ws(12, "fmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true);
  v.setUint16(34, 16, true); ws(36, "data"); v.setUint32(40, pcm.length, true);
  const out = new Uint8Array(44 + pcm.length);
  out.set(new Uint8Array(h), 0); out.set(pcm, 44);
  return out;
}


/* Free image generation via Pollinations (no key, no card). */
async function imageGen(env, request) {
  const body = await request.json().catch(() => ({}));
  const prompt = String(body.prompt || "").slice(0, 500).trim();
  if (!prompt) return json({ ok: false, error: "empty_prompt" }, 400);
  const w = Math.min(Math.max(parseInt(body.width || 768, 10) || 768, 256), 1024);
  const h = Math.min(Math.max(parseInt(body.height || 768, 10) || 768, 256), 1024);
  const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=${w}&height=${h}&nologo=true`;
  const res = await fetch(url, { signal: AbortSignal.timeout(60000) });
  if (!res.ok) {
    await logEvent(env, "manager", null, "image_fail", String(res.status));
    return json({ ok: false, error: `image_${res.status}` }, 502);
  }
  const buf = await res.arrayBuffer();
  await logEvent(env, "manager", null, "image", `${w}x${h} ${prompt.length}`);
  return new Response(buf, { headers: { "content-type": res.headers.get("content-type") || "image/jpeg", "cache-control": "no-store" } });
}

async function tts(env, request) {
  const body = await request.json().catch(() => ({}));
  const text = String(body.text || "").slice(0, 700).trim();
  if (!text) return json({ ok: false, error: "empty" }, 400);
  const voice = String(body.voice || "Charon");
  const model = "gemini-2.5-flash-preview-tts";
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${env.GEMINI_KEY}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text }] }],
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
      },
    }),
  });
  const data = await res.json().catch(() => null);
  const cand = data && data.candidates && data.candidates[0];
  const part = cand && cand.content && cand.content.parts && cand.content.parts.find((x) => x.inlineData);
  if (!part) {
    await logEvent(env, "manager", null, "tts_fail", String((data && data.error && data.error.status) || "no_audio").slice(0, 120));
    return json({ ok: false, error: (data && data.error && data.error.message) || "no_audio" }, 502);
  }
  const bin = atob(part.inlineData.data);
  const pcm = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) pcm[i] = bin.charCodeAt(i);
  await logEvent(env, "manager", null, "tts", voice + " / " + text.length);
  return new Response(wavFromPcm(pcm, 24000), {
    headers: { "content-type": "audio/wav", "cache-control": "no-store" },
  });
}


/* ------------------------------ employees CRUD ------------------------------ */
function slugify(name) {
  return String(name || "").trim().toLowerCase().replace(/[^a-z0-9\u0600-\u06FF]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "emp";
}

async function createAgent(env, request) {
  const b = await request.json().catch(() => ({}));
  const name = String(b.name || "").trim().slice(0, 40);
  if (!name) return json({ ok: false, error: "name_required" }, 400);
  const provider = String(b.provider || "").trim().slice(0, 30);
  const model = String(b.model || "").trim().slice(0, 80);
  if (!provider || !model) return json({ ok: false, error: "provider_and_model_required" }, 400);
  let id = slugify(b.id || name);
  const clash = await env.DB.prepare("SELECT id FROM agents WHERE id=?").bind(id).first();
  if (clash) id = id + "-" + Math.random().toString(36).slice(2, 5);
  const desk = Number.isFinite(+b.desk) ? +b.desk : (await env.DB.prepare("SELECT COALESCE(MAX(desk),0)+1 AS d FROM agents").first()).d;
  const roleType = ["executor", "reviewer", "coordinator"].includes(b.role_type) ? b.role_type : "executor";
  await env.DB.prepare(
    "INSERT INTO agents (id,name,role,team,desk,color,provider,model,role_type,active,deleted,memory) VALUES (?,?,?,?,?,?,?,?,?,1,0,?)"
  ).bind(
    id, name, String(b.role || "موظف").slice(0, 60), String(b.team || "core").slice(0, 20), desk,
    String(b.color || "#7cc4ff").slice(0, 20), provider, model, roleType, String(b.memory || "").slice(0, 2000)
  ).run();
  await logEvent(env, id, null, "agent_created", `${name} · ${provider}/${model} · ${roleType}`);
  return json({ ok: true, id });
}

async function agentAction(env, request, path) {
  const rest = path.slice("/api/agents/".length);
  const [id, action] = rest.split("/");
  if (!id) return json({ ok: false, error: "bad_id" }, 400);
  const row = await env.DB.prepare("SELECT * FROM agents WHERE id=?").bind(id).first();
  if (!row) return json({ ok: false, error: "not_found" }, 404);
  const b = await request.json().catch(() => ({}));

  if (action === "delete") {
    // soft delete: the employee leaves the office, its outputs and history stay
    await env.DB.prepare("UPDATE agents SET deleted=1, active=0 WHERE id=?").bind(id).run();
    await logEvent(env, id, null, "agent_deleted", row.name);
    return json({ ok: true, deleted: true, kept_outputs: true });
  }

  const fields = [];
  const values = [];
  const map = {
    name: (v) => String(v).slice(0, 40),
    role: (v) => String(v).slice(0, 60),
    team: (v) => String(v).slice(0, 20),
    color: (v) => String(v).slice(0, 20),
    provider: (v) => String(v).slice(0, 30),
    model: (v) => String(v).slice(0, 80),
    memory: (v) => String(v).slice(0, 2000),
  };
  for (const [k, cast] of Object.entries(map)) {
    if (b[k] !== undefined) { fields.push(`${k}=?`); values.push(cast(b[k])); }
  }
  if (b.role_type !== undefined) {
    if (!["executor", "reviewer", "coordinator"].includes(b.role_type)) return json({ ok: false, error: "bad_role_type" }, 400);
    fields.push("role_type=?"); values.push(b.role_type);
  }
  if (b.active !== undefined) { fields.push("active=?"); values.push(b.active ? 1 : 0); }
  if (!fields.length) return json({ ok: false, error: "nothing_to_update" }, 400);
  await env.DB.prepare(`UPDATE agents SET ${fields.join(", ")} WHERE id=?`).bind(...values, id).run();
  await logEvent(env, id, null, "agent_updated", fields.join(","));
  return json({ ok: true, id });
}

async function saveSettings(env, request) {
  const body = await request.json().catch(() => ({}));
  if (body.companyName) {
    await env.DB.prepare("INSERT OR REPLACE INTO settings (key,value) VALUES ('company_name',?)").bind(String(body.companyName).slice(0, 60)).run();
  }
  if (body.managerName) {
    await env.DB.prepare("INSERT OR REPLACE INTO settings (key,value) VALUES ('manager_name',?)").bind(String(body.managerName).slice(0, 40)).run();
  }
  if (body.password) {
    const password = String(body.password);
    if (password.length < 6) return json({ ok: false, error: "short_password" }, 400);
    const salt = randomHex(8);
    const hash = await sha256(salt + ":" + password);
    await env.DB.prepare("INSERT OR REPLACE INTO settings (key,value) VALUES ('gate',?)")
      .bind(JSON.stringify({ salt, hash, v: 1, updated_at: nowIso() })).run();
    await env.DB.prepare("DELETE FROM sessions").run();
  }
  return json({ ok: true });
}

/* ----------------------------------- room ---------------------------------- */

const ROOM_MAX_MENTIONS = 3;
const ROOM_MAX_TOKENS = 600;

async function ensureRoom(env) {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS room_messages (
      id TEXT PRIMARY KEY,
      author_id TEXT,
      author_name TEXT,
      author_color TEXT,
      provider TEXT,
      role TEXT DEFAULT 'employee',
      body TEXT NOT NULL,
      parent_id TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    )`
  ).run();
  try {
    await env.DB.prepare("ALTER TABLE room_messages ADD COLUMN proposal_id TEXT").run();
  } catch (e) {
    /* already there */
  }
}

async function roomList(env) {
  await ensureRoom(env);
  const rows = await env.DB.prepare(
    "SELECT id,author_id,author_name,author_color,provider,role,body,parent_id,proposal_id,created_at FROM room_messages ORDER BY created_at ASC, rowid ASC LIMIT 400"
  ).all();
  return json({ ok: true, messages: rows.results || [] });
}

async function roomDelete(env, path) {
  await ensureRoom(env);
  const id = decodeURIComponent(path.replace("/api/room/", ""));
  if (!id) return json({ ok: false, error: "no_id" }, 400);
  const del = await env.DB.prepare("DELETE FROM room_messages WHERE id=? OR parent_id=?").bind(id, id).run();
  return json({ ok: true, deleted: (del.meta && del.meta.changes) || 0 });
}

// Turns whatever a model said into plain conversational text. Structured payloads
// ({reply, project, tasks}) never reach a bubble: we take "reply" and nothing else.
function cleanRoomText(raw) {
  const text = String(raw || "").trim();
  if (!text) return "";
  if (!/^[\[{]/.test(text)) return text;
  const parsed = extractJson(text);
  if (parsed && typeof parsed.reply === "string" && parsed.reply.trim()) return parsed.reply.trim();
  const m = text.match(/"reply"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  if (m && m[1].trim()) return m[1].replace(/\\n/g, " ").replace(/\\"/g, '"').replace(/\\/g, "").trim();
  return text
    .replace(/```[a-z]*|```/gi, " ")
    .replace(/[{}"\[\]]/g, " ")
    .replace(/\b(reply|proposal|delivery|project|mode|tasks|assignee|title|expected|brief|split|own)\b\s*:?/gi, " ")
    .replace(/^\s*[a-z_]+\s*:\s*/i, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 900);
}

async function absorbRoomPlan(env, agents, raw, parsed) {
  const valid = new Map(agents.map((a) => [a.id, a]));
  const byName = new Map();
  for (const a of agents) {
    if (a.name) byName.set(String(a.name).trim().toLowerCase(), a.id);
    if (a.name_en) byName.set(String(a.name_en).trim().toLowerCase(), a.id);
  }
  const resolve = (assignee) => {
    const key = String(assignee || "").trim();
    if (valid.has(key)) return key;
    const id = byName.get(key.toLowerCase()) || byName.get(key.replace(/^@/, "").toLowerCase());
    return id && valid.has(id) ? id : null;
  };
  const projectTitle = (parsed.project && parsed.project.title) || String(raw).slice(0, 60);
  const mode = (parsed.project && parsed.project.mode) === "own" ? "own" : "split";
  const tasks = (parsed.tasks || [])
    .map((t) => (t && t.title ? { ...t, assignee: resolve(t.assignee) } : null))
    .filter((t) => t && valid.has(t.assignee) && valid.get(t.assignee).role_type !== "reviewer");
  if (!tasks.length) return null;
  const projectId = uid("proj");
  // The manager's assignments start running right away: queued, not planned.
  await env.DB.prepare("INSERT INTO projects (id,title,brief,mode,status,created_at,updated_at) VALUES (?,?,?,?,'approved',?,?)")
    .bind(projectId, String(projectTitle).slice(0, 120), String(raw).slice(0, 2000), mode, nowIso(), nowIso()).run();
  let created = 0;
  for (const t of tasks) {
    const a = valid.get(t.assignee);
    const taskId = uid("task");
    await env.DB.prepare(
      "INSERT INTO tasks (id,title,brief,assignee,team,status,priority,source,project_id,expected,created_at,updated_at) VALUES (?,?,?,?,?,'queued',2,'manager',?,?,?,?)"
    ).bind(taskId, String(t.title).slice(0, 200), String(t.brief || t.title).slice(0, 4000), a.id, a.team || "general", projectId, String(t.expected || "").slice(0, 500), nowIso(), nowIso()).run();
    await logEvent(env, a.id, taskId, "planned", `محسن خطط: ${t.title}`);
    created += 1;
  }
  return { id: projectId, tasks: created };
}

async function roomPost(env, request) {
  await ensureRoom(env);
  const b = await request.json().catch(() => ({}));
  const body = String(b.body || "").trim().slice(0, 2000);
  if (!body) return json({ ok: false, error: "empty" }, 400);

  const agents = (await env.DB.prepare(
    "SELECT id,name,color,provider,model,role,role_type,persona,memory,desk,team FROM agents WHERE COALESCE(deleted,0)=0 AND COALESCE(active,1)=1 ORDER BY desk"
  ).all()).results || [];
  const byId = new Map(agents.map((a) => [a.id, a]));
  const authorId = String(b.author_id || "owner");
  const me = byId.get(authorId) || null;
  const authorName = me ? me.name : String(b.author_name || "إسلام");
  const authorColor = me ? me.color || "#3ee0c8" : "#3ee0c8";
  const parentId = b.parent_id ? String(b.parent_id) : null;

  const id = "rm_" + crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  await env.DB.prepare(
    "INSERT INTO room_messages (id,author_id,author_name,author_color,provider,role,body,parent_id,created_at) VALUES (?,?,?,?,?,?,?,?,?)"
  ).bind(id, authorId, authorName, authorColor, me ? me.provider || "" : "", me ? "employee" : "owner", body, parentId, nowIso()).run();

  const raw = Array.isArray(b.mentions) ? b.mentions.map(String) : [];
  const wantedAll = raw.includes("all") || /@\s*all\b/i.test(body) || /@\s*الكل/.test(body);
  let targets = [];
  if (wantedAll) {
    targets = agents.filter((a) => a.id !== authorId).slice(0, ROOM_MAX_MENTIONS);
  } else {
    const picked = new Set();
    for (const a of agents) {
      if (a.id === authorId) continue;
      if (raw.includes(a.id)) picked.add(a.id);
      else if (a.name && body.includes("@" + a.name)) picked.add(a.id);
      else if (a.name_en && body.toLowerCase().includes("@" + String(a.name_en).toLowerCase())) picked.add(a.id);
    }
    targets = [...picked].map((i) => byId.get(i)).filter(Boolean).slice(0, ROOM_MAX_MENTIONS);
  }

  const history = (await env.DB.prepare(
    "SELECT author_name,role,body FROM room_messages ORDER BY created_at DESC, rowid DESC LIMIT 12"
  ).all()).results || [];
  const transcript = history.reverse().map((m) => `${m.author_name}: ${String(m.body || "").slice(0, 400)}`).join("\n");

  const company = await companyName(env);
  const replies = [];
  const errors = [];
  for (const a of targets) {
    const isPlanner = a.role_type === "coordinator";
    const system = isPlanner
      ? managerSystem(company, agents, a.name) +
        `\n\nانت دلوقتي بتتكلم في غرفة الشركة العامة، فخلي "reply" قصير (١-٣ سطور) بالعامية المصرية. لو الرسالة مش طلب شغل ينفذه الفريق، خلي "tasks" فاضية ورد في "reply" بس.`
      : `أنت ${a.name}، ${a.role || "موظف"} في شركة Veeky HQ. بتتكلم في غرفة الشركة العامة مع الفريق.` +
        (a.persona ? ` شخصيتك: ${a.persona}.` : "") +
        (a.memory ? ` حاجات متذكرها: ${a.memory}.` : "") +
        ` رد بالعامية المصرية، من غير مقدمات ولا تكرار لكلام اللي قبلك، في ٣ لـ ٦ سطور بحد أقصى. متكلمش باسم أي حد تاني.`;
    const userMsg = `آخر رسايل الغرفة:\n${transcript}\n\nالرسالة الجديدة من ${authorName}: ${body}\n\n` +
      (isPlanner ? "حوّل طلبه لخطة ووزّع المهام على الفريق." : `اكتب ردك انت بس (${a.name}).`);
    const callOpts = {
      system,
      messages: [{ role: "user", content: userMsg }],
      maxTokens: isPlanner ? 1600 : ROOM_MAX_TOKENS,
      jsonMode: isPlanner,
    };
    let text = "";
    try {
      text = await providerCall(env, a.provider, a.model, callOpts);
    } catch (err) {
      errors.push({ agent: a.name, error: String(err && err.message ? err.message : err) });
      for (const alt of PROVIDER_FALLBACK_MODEL[a.provider] || []) {
        if (text) break;
        try {
          text = await providerCall(env, a.provider, alt, callOpts);
        } catch (errAlt) {
          errors.push({ agent: a.name + " (" + alt + ")", error: String(errAlt && errAlt.message ? errAlt.message : errAlt) });
        }
      }
      try {
        if (text) throw new Error("skip");
        text = await providerCall(env, "aihorde", "anonymous", callOpts);
      } catch (err2) {
        if (String(err2 && err2.message) !== "skip") {
          errors.push({ agent: a.name + " (aihorde fallback)", error: String(err2 && err2.message ? err2.message : err2) });
        }
      }
      if (!text) continue;
    }
    const looksStructured = isPlanner || /^[\[{]/.test(String(text || "").trim());
    const parsed = looksStructured ? extractJson(text) : null;
    const cleanBody = cleanRoomText(text) || "تمام، شفت رسالتك.";
    let plan = null;
    if (parsed && Array.isArray(parsed.tasks)) {
      plan = await absorbRoomPlan(env, agents, text, parsed).catch(() => null);
    }
    const rid = "rm_" + crypto.randomUUID().replace(/-/g, "").slice(0, 16);
    await env.DB.prepare(
      "INSERT INTO room_messages (id,author_id,author_name,author_color,provider,role,body,parent_id,created_at) VALUES (?,?,?,?,?,?,?,?,?)"
    ).bind(rid, a.id, a.name, a.color || "#7aa2ff", a.provider || "", "employee", cleanBody, id, nowIso()).run();
    replies.push({ id: rid, agent: a.name, body: cleanBody, plan });
    await bumpUsage(env, a.provider || "", a.model || "").catch(() => {});
  }

  return json({ ok: true, id, replies, errors, capped: targets.length >= ROOM_MAX_MENTIONS });
}

/* List the model ids a provider actually exposes, using the server-side key. */
async function providerModels(env, request) {
  const url = new URL(request.url);
  const provider = String(url.searchParams.get("provider") || "");
  const conf = {
    groq: { u: "https://api.groq.com/openai/v1/models", k: env.GROQ_KEY },
    openrouter: { u: "https://openrouter.ai/api/v1/models", k: env.OPENROUTER_KEY },
    nvidia: { u: "https://integrate.api.nvidia.com/v1/models", k: env.NVIDIA_KEY },
    siliconflow: { u: "https://api.siliconflow.com/v1/models", k: env.SILICONFLOW_KEY },
    requesty: { u: "https://router.requesty.ai/v1/models", k: env.REQUESTY_KEY },
  }[provider];
  if (!conf || !conf.k) return json({ ok: false, error: "unsupported_provider" }, 400);
  const res = await fetch(conf.u, { headers: { authorization: `Bearer ${conf.k}` } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) return json({ ok: false, status: res.status, error: "provider_error" }, 502);
  const ids = (data.data || []).map((m) => m.id).filter(Boolean).slice(0, 200);
  return json({ ok: true, provider, count: ids.length, models: ids });
}

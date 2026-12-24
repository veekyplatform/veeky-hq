// Real test for the project handoff endpoint.
// It runs the shipped function against a real SQLite database (through the D1
// shim), with a real session row and real task/artifact/review/deliverable rows,
// then checks the response the way the browser will receive it.

import test from "node:test";
import assert from "node:assert/strict";

import { makeD1, SCHEMA } from "./d1-shim.mjs";
import { onRequest } from "../functions/api/projects/[id]/handoff.js";

const LIVE_TOKEN = "live-session-token";
const OLD_TOKEN = "expired-session-token";

const LONG_OUTPUT = ("سكربت كامل للريل: هوك، ثلاث لقطات، صوت، دعوة لاتخاذ إجراء. ").repeat(90);

async function sha256(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function seed() {
  const env = { DB: makeD1(SCHEMA) };
  const db = env.DB;

  await db.prepare("INSERT INTO projects (id,title,brief,mode,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?)")
    .bind("proj-1", "حملة إطلاق قناة يوتيوب", "خطة إطلاق كاملة: عناوين، سكريبتات، جدول نشر، وتحليلات.", "split", "approved",
      "2026-12-13 09:00:00", "2026-12-13 11:30:00")
    .run();

  await db.prepare("INSERT INTO projects (id,title,brief,mode,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?)")
    .bind("proj-empty", "مشروع لسه ما بدأش", "موجز فاضي.", "split", "planned", "2026-12-13 12:00:00", null)
    .run();

  await db.prepare("INSERT INTO agents (id,name,provider,model) VALUES (?,?,?,?)")
    .bind("hala", "هالة", "groq", "qwen/qwen3.8-27b").run();
  await db.prepare("INSERT INTO agents (id,name,provider,model) VALUES (?,?,?,?)")
    .bind("youssef", "يوسف", "nvidia", "mistralai/mistral-large-4-1t-a52b").run();

  await db.prepare(`INSERT INTO tasks (id,title,brief,assignee,status,created_at,started_at,finished_at,project_id,review_status,review_reason)
                    VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .bind("task-1", "سكريبت أول ريل", "سكريبت ٣٠ ثانية بالعامية المصرية", "hala", "done",
      "2026-12-13 09:05:00", "2026-12-13 09:06:00", "2026-12-13 09:20:00", "proj-1", "passed", "مطابق للمواصفة")
    .run();

  await db.prepare(`INSERT INTO tasks (id,title,brief,assignee,status,created_at,project_id,review_status,review_reason,error)
                    VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .bind("task-2", "خطة النشر", "جدول نشر أسبوعين", "youssef", "blocked",
      "2026-12-13 09:10:00", "proj-1", "failed", "المخرج مش فيه تواريخ", "المزود رجع خطأ 429")
    .run();

  await db.prepare("INSERT INTO artifacts (id,task_id,agent_id,title,content,model,created_at) VALUES (?,?,?,?,?,?,?)")
    .bind("art-1", "task-1", "hala", "سكريبت أول ريل", LONG_OUTPUT, "groq/qwen/qwen3.8-27b", "2026-12-13 09:20:00")
    .run();

  await db.prepare("INSERT INTO reviews (id,task_id,reviewer_id,provider,model,verdict,reason,attempt,created_at) VALUES (?,?,?,?,?,?,?,?,?)")
    .bind("rev-1", "task-1", "john", "gemini", "gemini-flash-latest", "passed", "مطابق للمواصفة", 1, "2026-12-13 09:21:00")
    .run();

  await db.prepare("INSERT INTO events (agent_id,task_id,type,text,created_at) VALUES (?,?,?,?,?)")
    .bind("john", "task-1", "assigned", "اتعيّنت لهالة", "2026-12-13 09:05:30").run();
  await db.prepare("INSERT INTO events (agent_id,task_id,type,text,created_at) VALUES (?,?,?,?,?)")
    .bind("hala", "task-1", "done", "خلصت ورفعت المخرج", "2026-12-13 09:20:10").run();

  await db.prepare("INSERT INTO deliverables (id,project_id,title,content,model,created_at) VALUES (?,?,?,?,?,?)")
    .bind("deliv-1", "proj-1", "حملة الإطلاق جاهزة", "المشروع جاهز يا فندم، ده الشغل كامل: سكريبت + خطة نشر.",
      "gemini/gemini-flash-latest", "2026-12-13 11:30:00")
    .run();

  await db.prepare("INSERT INTO sessions (token_hash,created_at,expires_at) VALUES (?,?,?)")
    .bind(await sha256(LIVE_TOKEN), "2026-12-13 08:00:00", "2099-01-01T00:00:00.000Z").run();
  await db.prepare("INSERT INTO sessions (token_hash,created_at,expires_at) VALUES (?,?,?)")
    .bind(await sha256(OLD_TOKEN), "2026-11-01 08:00:00", "2026-12-01T00:00:00.000Z").run();

  return env;
}

function call(env, id, { token = LIVE_TOKEN, query = "", method = "GET" } = {}) {
  const headers = token ? { cookie: `vhq_session=${token}` } : {};
  const request = new Request(`https://veeky.example/api/projects/${id}/handoff${query}`, { method, headers });
  return onRequest({ request, env, params: { id } });
}

test("no session cookie is refused", async () => {
  const env = await seed();
  const res = await call(env, "proj-1", { token: null });
  assert.equal(res.status, 401);
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.equal(body.needLogin, true);
});

test("an expired session is refused", async () => {
  const env = await seed();
  const res = await call(env, "proj-1", { token: OLD_TOKEN });
  assert.equal(res.status, 401);
});

test("a project that does not exist is a 404, not an empty document", async () => {
  const env = await seed();
  const res = await call(env, "proj-nope");
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error, "not_found");
});

test("non-GET is refused with an allow header", async () => {
  const env = await seed();
  const res = await call(env, "proj-1", { method: "POST" });
  assert.equal(res.status, 405);
  assert.equal(res.headers.get("allow"), "GET");
});

test("markdown handoff carries the whole project, untruncated", async () => {
  const env = await seed();
  const res = await call(env, "proj-1");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /^text\/markdown/);

  const md = await res.text();
  assert.match(md, /^# حملة إطلاق قناة يوتيوب/);
  assert.ok(md.includes("خطة إطلاق كاملة: عناوين، سكريبتات، جدول نشر، وتحليلات."), "brief missing");
  assert.ok(md.includes("المشروع جاهز يا فندم، ده الشغل كامل: سكريبت + خطة نشر."), "deliverable missing");

  assert.ok(md.includes("سكريبت أول ريل"), "task 1 missing");
  assert.ok(md.includes("خطة النشر"), "task 2 missing");
  assert.ok(md.includes("هالة"), "executor name missing");
  assert.ok(md.includes("groq/qwen/qwen3.8-27b"), "executor provider/model missing");
  assert.ok(md.includes("passed — مطابق للمواصفة"), "review verdict missing");
  assert.ok(md.includes("المزود رجع خطأ 429"), "task error missing");
  assert.ok(md.includes("اتعيّنت لهالة"), "event trail missing");

  // The room truncates a delivery at 1900 characters; the handoff must not.
  assert.ok(LONG_OUTPUT.length > 4000, "fixture should be long");
  assert.ok(md.includes(LONG_OUTPUT.trim()), "artifact output was truncated");
  assert.ok(md.length > LONG_OUTPUT.length, "document is shorter than the work it carries");

  assert.ok(md.includes("خلص 1، واقف 1"), "counts line missing");
});

test("json format returns the same data structured and ordered", async () => {
  const env = await seed();
  const res = await call(env, "proj-1", { query: "?format=json" });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.project.id, "proj-1");
  assert.deepEqual(body.tasks.map((t) => t.id), ["task-1", "task-2"]);
  assert.equal(body.counts.total, 2);
  assert.equal(body.counts.done, 1);
  assert.equal(body.counts.blocked, 1);
  assert.equal(body.tasks[0].artifact.content, LONG_OUTPUT);
  assert.equal(body.tasks[0].review.verdict, "passed");
  assert.equal(body.tasks[0].assignee_name, "هالة");
  assert.equal(body.tasks[0].agent_provider, "groq");
  assert.equal(body.deliverable.id, "deliv-1");
  assert.ok(typeof body.markdown === "string" && body.markdown.startsWith("# "));
});

test("download mode names the file", async () => {
  const env = await seed();
  const res = await call(env, "proj-1", { query: "?download=1" });
  assert.equal(res.status, 200);
  const disposition = res.headers.get("content-disposition") || "";
  assert.match(disposition, /^attachment; filename="[\x20-\x7E]+\.md"; filename\*=UTF-8''/);
  assert.ok(disposition.includes(encodeURIComponent("حملة-إطلاق-قناة-يوتيوب")), `unexpected filename: ${disposition}`);
});

test("a project with no tasks and no delivery still renders", async () => {
  const env = await seed();
  const res = await call(env, "proj-empty");
  assert.equal(res.status, 200);
  const md = await res.text();
  assert.ok(md.includes("مشروع لسه ما بدأش"));
  assert.ok(md.includes("مفيش مهام على المشروع ده"));
  assert.ok(md.includes("لسه مفيش تسليم مجمّع"));
});

// The CLI end to end: three separate identities drive one assignment through
// three full attempts (rejected, reworked, rejected, reworked, final) using
// nothing but `slice/cli.mjs` and their own tokens.
//
// The CLI runs as a real child process against a real HTTP server, so this
// covers argument parsing, the token from the environment, the HTTP contract and
// the JSON the CLI prints.

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFileSync } from "node:fs";

import { makeD1 } from "../slice/local-d1.mjs";
import { createIdentity } from "../slice/identities.mjs";
import { handleSliceRequest } from "../slice/handler.mjs";

const run = promisify(execFile);
const CLI = new URL("../slice/cli.mjs", import.meta.url).pathname;
const SCHEMA = readFileSync(new URL("../slice/schema.sql", import.meta.url), "utf8");
const NOW = "2026-12-26T18:00:00.000Z";

const TM = "cli-token-manager";
const TA = "cli-token-a";
const TB = "cli-token-b";

let server;
let base;
const env = { DB: makeD1(SCHEMA) };

before(async () => {
  await createIdentity(env.DB, { id: "mgr", name: "M", role: "manager", provider: "local", token: TM, createdAt: NOW });
  await createIdentity(env.DB, { id: "ida-executor", name: "A", role: "executor", provider: "groq", token: TA, createdAt: NOW });
  await createIdentity(env.DB, { id: "ida-reviewer", name: "B", role: "reviewer", provider: "gemini", token: TB, createdAt: NOW });

  server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const request = new Request(new URL(req.url, "http://127.0.0.1"), {
      method: req.method,
      headers: req.headers,
      body: req.method === "GET" ? undefined : body,
    });
    const response = await handleSliceRequest(env, request, NOW);
    res.writeHead(response.status, { "content-type": "application/json" });
    res.end(await response.text());
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server && server.close());

async function cli(token, ...args) {
  const { stdout } = await run(process.execPath, [CLI, ...args], {
    env: { ...process.env, SLICE_TOKEN: token, SLICE_BASE: base },
    timeout: 20000,
  });
  return JSON.parse(stdout);
}

async function cliFails(token, ...args) {
  try {
    await run(process.execPath, [CLI, ...args], { env: { ...process.env, SLICE_TOKEN: token, SLICE_BASE: base }, timeout: 20000 });
  } catch (err) {
    return JSON.parse(err.stdout);
  }
  throw new Error("expected the CLI to exit non-zero");
}

test("three full attempts driven only by the CLI, one identity each", async () => {
  // the manager records the assignment from the CLI
  const created = await cli(TM, "assign", "--task", "cli-task-1", "--title", "سكريبت ريل", "--brief", "٣٠ ثانية", "--owner", "ida-executor", "--reviewer", "ida-reviewer");
  assert.equal(created.ok, true);
  assert.equal(created.assignment.owner_id, "ida-executor");
  assert.equal(created.assignment.created_by, "mgr");
  const id = created.assignment.id;

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    // A sees the work without knowing an id
    const inbox = await cli(TA, "inbox");
    const row = inbox.assignments.find((x) => x.id === id);
    assert.equal(row.next_action, "ack", `attempt ${attempt}`);

    const ack = await cli(TA, "ack", id, "--attempt", String(attempt));
    assert.equal(ack.ok, true);
    assert.equal(ack.attempt, attempt);

    const del = await cli(TA, "deliver", id, "--attempt", String(attempt), "--claim", ack.claim_id, "--title", `نسخة ${attempt}`, "--content", `المخرج ${attempt}`);
    assert.equal(del.ok, true);
    assert.equal(del.artifact.attempt, attempt);

    // B sees a review waiting, and reviews this attempt's artifact
    const bInbox = await cli(TB, "inbox");
    assert.equal(bInbox.assignments.find((x) => x.id === id).next_action, "review");

    const rev = await cli(TB, "review", id, "--artifact", del.artifact.id, "--attempt", String(attempt), "--verdict", "rejected", "--reason", `ناقص ${attempt}`);
    assert.equal(rev.ok, true);
    assert.equal(rev.status, "rejected");
    assert.equal(rev.final, attempt === 3);
  }

  const final = await cli(TB, "show", id);
  assert.equal(final.assignment.status, "rejected");
  assert.equal(final.assignment.final, true);
  assert.equal(final.assignment.deliveries, 3);
  assert.equal(final.artifacts.length, 3);
  assert.equal(final.reviews.length, 3);
  assert.deepEqual(
    final.events.map((e) => e.type),
    ["assigned", "acknowledged", "delivered", "review_rejected", "acknowledged", "delivered", "review_rejected", "acknowledged", "delivered", "review_rejected"]
  );
});

test("the CLI review key carries the artifact and the attempt, so retries and stale reviews behave", async () => {
  const created = await cli(TM, "assign", "--task", "cli-task-2", "--title", "تاني", "--owner", "ida-executor", "--reviewer", "ida-reviewer");
  const id = created.assignment.id;

  const ack1 = await cli(TA, "ack", id, "--attempt", "1");
  const d1 = await cli(TA, "deliver", id, "--attempt", "1", "--claim", ack1.claim_id, "--title", "أول", "--content", "أول مخرج");

  const first = await cli(TB, "review", id, "--artifact", d1.artifact.id, "--attempt", "1", "--verdict", "rejected", "--reason", "ناقص");
  assert.equal(first.status, "rejected");

  // same command again -> replay, not a second review
  const again = await cli(TB, "review", id, "--artifact", d1.artifact.id, "--attempt", "1", "--verdict", "rejected", "--reason", "ناقص");
  assert.equal(again.replayed, true);
  assert.equal(again.review.id, first.review.id);

  // attempt 2: the same verdict, the same reason, a different artifact -> a new key,
  // so it is a real second review rather than a replay of attempt 1
  const ack2 = await cli(TA, "ack", id, "--attempt", "2");
  const d2 = await cli(TA, "deliver", id, "--attempt", "2", "--claim", ack2.claim_id, "--title", "تاني", "--content", "تاني مخرج");
  // while attempt 2 is waiting for review, naming attempt 1's artifact is refused
  const stale = await cliFails(TB, "review", id, "--artifact", d1.artifact.id, "--attempt", "1", "--verdict", "approved", "--reason", "متأخر", "--key", "stale-review");
  assert.equal(stale.error, "artifact_mismatch");

  const second = await cli(TB, "review", id, "--artifact", d2.artifact.id, "--attempt", "2", "--verdict", "rejected", "--reason", "ناقص");
  assert.equal(second.ok, true);
  assert.equal(second.replayed, undefined);
  assert.notEqual(second.review.id, first.review.id);

  const show = await cli(TB, "show", id);
  assert.equal(show.reviews.length, 2);
  assert.equal(show.assignment.deliveries, 2);
});

test("the CLI refuses to run without a token, and a wrong token gets nowhere", async () => {
  try {
    await run(process.execPath, [CLI, "inbox"], { env: { ...process.env, SLICE_TOKEN: "", SLICE_BASE: base }, timeout: 20000 });
    throw new Error("expected a failure");
  } catch (err) {
    assert.match(String(err.stderr), /SLICE_TOKEN is not set/);
  }

  const wrong = await cliFails("not-a-token", "inbox");
  assert.equal(wrong.error, "unauthorized");
});

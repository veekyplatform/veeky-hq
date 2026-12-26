// Local run for the isolated slice. No Cloudflare account, no deployment, no
// network: an in-memory mock D1 (real SQLite through Node's node:sqlite) and a
// server bound to 127.0.0.1.
//
//   npm run slice        # or: node slice/server.mjs
//
// Tokens are generated at start, so they change every run. State lives in memory
// and is gone when the process stops.

import http from "node:http";
import { readFileSync } from "node:fs";

import { makeD1 } from "./local-d1.mjs";
import { seedIdentities } from "./seed.mjs";
import { handleSliceRequest } from "./handler.mjs";
import { randomToken } from "./identities.mjs";

const HOST = "127.0.0.1";
const PORT = Number(process.env.PORT || 8788);
const schemaSql = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");

const env = { DB: makeD1(schemaSql) };
const seeded = await seedIdentities(env.DB);

const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = chunks.length ? Buffer.concat(chunks) : undefined;

  const url = new URL(req.url, `http://${req.headers.host || `${HOST}:${PORT}`}`);
  const request = new Request(url, {
    method: req.method,
    headers: req.headers,
    body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
  });

  let response;
  try {
    response = await handleSliceRequest(env, request);
  } catch (err) {
    response = new Response(JSON.stringify({ ok: false, error: "internal_error", message: String(err) }), {
      status: 500,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  }

  const text = await response.text();
  const headers = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  res.writeHead(response.status, headers);
  res.end(text);
});

server.listen(PORT, HOST, () => {
  const base = `http://${HOST}:${PORT}`;
  console.log(`Veeky HQ — isolated slice (mock D1, local only)`);
  console.log(`listening on ${base}`);
  console.log("");
  console.log(`manager token (assigns work) ${seeded.tokens.manager}`);
  console.log(`identity A token (executor) ${seeded.tokens.a}`);
  console.log(`identity B token (reviewer) ${seeded.tokens.b}`);
  console.log("");
  console.log("1) record an assignment");
  console.log(`   curl -s ${base}/slice/assignments -H 'authorization: Bearer ${seeded.tokens.manager}' \\`);
  console.log(`     -H 'content-type: application/json' \\`);
  console.log(`     -d '{"task_id":"task-1","title":"سكريبت ريل","owner_id":"ida-executor","reviewer_id":"ida-reviewer"}'`);
  console.log("2) A acknowledges (returns claim_id)");
  console.log(`   curl -s -X POST ${base}/slice/assignments/<id>/ack -H 'authorization: Bearer ${seeded.tokens.a}'`);
  console.log("3) A delivers the artifact (same call twice = same artifact)");
  console.log(`   curl -s -X POST ${base}/slice/assignments/<id>/deliver -H 'authorization: Bearer ${seeded.tokens.a}' \\`);
  console.log(`     -H 'content-type: application/json' \\`);
  console.log(`     -d '{"claim_id":"<claim_id>","attempt":1,"title":"سكريبت","content":"...","idempotency_key":"k1"}'`);
  console.log("4) B reviews it");
  console.log(`   curl -s -X POST ${base}/slice/assignments/<id>/review -H 'authorization: Bearer ${seeded.tokens.b}' \\`);
  console.log(`     -H 'content-type: application/json' \\`);
  console.log(`     -d '{"verdict":"approved","reason":"مطابق","artifact_id":"<artifact_id>","idempotency_key":"r1"}'`);
  console.log("5) the event trail");
  console.log(`   curl -s ${base}/slice/assignments/<id> -H 'authorization: Bearer ${seeded.tokens.b}'`);
});

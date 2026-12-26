#!/usr/bin/env node
// Local CLI for ONE identity. It reads that identity's token from the
// environment and never takes it as an argument, so a token cannot end up in
// shell history or in a log.
//
//   SLICE_TOKEN=<token> node slice/cli.mjs inbox [--status delivered]
//   SLICE_TOKEN=<manager token> node slice/cli.mjs assign --task t-1 --title "..." \
//        --owner <executor-id> --reviewer <reviewer-id> [--brief "..."]
//   SLICE_TOKEN=<token> node slice/cli.mjs show <assignment-id>
//   SLICE_TOKEN=<token> node slice/cli.mjs ack <id> --attempt 1 [--key ack-1]
//   SLICE_TOKEN=<token> node slice/cli.mjs deliver <id> --attempt 1 --claim <claim-id> \
//        [--title "..."] [--content "..."] [--content-file out.txt] [--key deliver-1]
//   SLICE_TOKEN=<token> node slice/cli.mjs review <id> --artifact <artifact-id> --attempt 1 \
//        --verdict approved|rejected [--reason "..."] [--key review-1]
//
// SLICE_BASE defaults to http://127.0.0.1:8788 (npm run slice).
// Default keys are derived from the assignment, the attempt and (for a review)
// the artifact, so running the same command again is a safe retry: it replays
// instead of doing the work twice, and a review of a different artifact can
// never collide with another review's key.

import { readFileSync } from "node:fs";

const BASE = (process.env.SLICE_BASE || "http://127.0.0.1:8788").replace(/\/+$/, "");
const TOKEN = process.env.SLICE_TOKEN;

function usage(code = 2) {
  console.error("usage: SLICE_TOKEN=<token> node slice/cli.mjs <assign|inbox|show|ack|deliver|review> ...");
  process.exit(code);
}

function parse(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const name = arg.slice(2);
      const value = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : "true";
      out[name] = value;
    } else {
      out._.push(arg);
    }
  }
  return out;
}

async function request(method, path, body) {
  const headers = { authorization: `Bearer ${TOKEN}` };
  if (body) headers["content-type"] = "application/json";
  const response = await fetch(`${BASE}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await response.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = { raw: text };
  }
  return { status: response.status, body: parsed };
}

function print(result) {
  console.log(JSON.stringify(result.body, null, 2));
  if (result.status >= 400) process.exitCode = 1;
}

if (!TOKEN) {
  console.error("SLICE_TOKEN is not set");
  usage();
}

const args = parse(process.argv.slice(2));
const command = args._[0];
const id = args._[1];

switch (command) {
  case "assign": {
    if (!args.task || !args.title || !args.owner || !args.reviewer) usage();
    print(
      await request("POST", "/slice/assignments", {
        task_id: args.task,
        title: args.title,
        brief: args.brief || undefined,
        owner_id: args.owner,
        reviewer_id: args.reviewer,
      })
    );
    break;
  }
  case "inbox": {
    const query = args.status ? `?status=${encodeURIComponent(args.status)}` : "";
    print(await request("GET", `/slice/assignments${query}`));
    break;
  }
  case "show": {
    if (!id) usage();
    print(await request("GET", `/slice/assignments/${id}`));
    break;
  }
  case "ack": {
    if (!id || !args.attempt) usage();
    print(await request("POST", `/slice/assignments/${id}/ack`, { attempt: Number(args.attempt), idempotency_key: args.key || `ack-${id}-${args.attempt}` }));
    break;
  }
  case "deliver": {
    if (!id || !args.attempt || !args.claim) usage();
    const content = args["content-file"] ? readFileSync(args["content-file"], "utf8") : args.content || "";
    print(
      await request("POST", `/slice/assignments/${id}/deliver`, {
        claim_id: args.claim,
        attempt: Number(args.attempt),
        title: args.title || "artifact",
        content,
        idempotency_key: args.key || `deliver-${id}-${args.attempt}`,
      })
    );
    break;
  }
  case "review": {
    // A review is bound to one artifact of one attempt, so its key carries both.
    if (!id || !args.artifact || !args.attempt || !args.verdict) usage();
    print(
      await request("POST", `/slice/assignments/${id}/review`, {
        artifact_id: args.artifact,
        attempt: Number(args.attempt),
        verdict: args.verdict,
        reason: args.reason || "",
        idempotency_key: args.key || `review-${id}-${args.artifact}-${args.attempt}`,
      })
    );
    break;
  }
  default:
    usage();
}

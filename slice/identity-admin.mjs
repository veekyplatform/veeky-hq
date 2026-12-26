#!/usr/bin/env node
// Issue, rotate or revoke credentials for the local slice without printing
// bearer tokens. Use --state for Wrangler D1, --db only for the mock.

import { readFileSync, writeFileSync, mkdirSync, unlinkSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { fileURLToPath } from "node:url";
import { makeD1File } from "./local-d1.mjs";
import { createIdentity, randomToken, hashToken } from "./identities.mjs";

const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");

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

function fail(message) {
  console.error(message);
  process.exit(2);
}

const args = parse(process.argv.slice(2));
const command = args._[0];
if (!["issue", "rotate", "revoke", "list"].includes(command) || Boolean(args.db) === Boolean(args.state)) {
  fail("usage: identity-admin.mjs <issue|rotate|revoke|list> (--state <local Wrangler state dir> | --db <mock SQLite file>)");
}
if (command !== "list" && !args.id) fail("--id is required");
if (["issue", "rotate"].includes(command) && !args.out) fail("--out is required (use a new private file)");
if (command === "issue" && (!args.provider || !["manager", "executor", "reviewer"].includes(args.role))) fail("issue needs --role and --provider");

const proxy = args.state ? await localProxy(args.state) : null;
const db = proxy?.env.DB ?? makeD1File(args.db, SCHEMA);
try {
  if (command === "list") {
    const { results } = await db.prepare("SELECT id,role,provider,active FROM slice_identities ORDER BY id").all();
    for (const row of results) console.log(`${row.id} ${row.role} ${row.active ? "active" : "revoked"}`);
  } else if (command === "revoke") {
    const result = await db.prepare("UPDATE slice_identities SET active=0 WHERE id=?").bind(args.id).run();
    if (!result.meta.changes) throw new Error("identity_not_found");
    console.log(`revoked id=${args.id}`);
  } else {
    const token = randomToken();
    mkdirSync(dirname(args.out), { recursive: true, mode: 0o700 });
    writeFileSync(args.out, token, { mode: 0o600, flag: "wx" });
    try {
      if (command === "issue") {
        await createIdentity(db, { id: args.id, name: args.name || args.id, role: args.role, provider: args.provider, token });
      } else {
        const result = await db.prepare("UPDATE slice_identities SET token_hash=? WHERE id=? AND active=1").bind(await hashToken(token), args.id).run();
        if (!result.meta.changes) throw new Error("identity_not_found_or_revoked");
      }
    } catch (error) {
      unlinkSync(args.out);
      throw error;
    }
    console.log(`${command === "issue" ? "issued" : "rotated"} id=${args.id}`);
  }
} finally {
  await proxy?.dispose();
}

async function localProxy(state) {
  const { getPlatformProxy } = await import("wrangler");
  return getPlatformProxy({
    configPath: fileURLToPath(new URL("./wrangler.local.toml", import.meta.url)),
    persist: { path: resolve(state, "v3") },
    remoteBindings: false,
    envFiles: [],
  });
}

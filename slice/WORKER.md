# Local Worker and MCP

This Worker uses workerd and a persistent, emulated D1 binding. Nothing is deployed. The local configuration has no routes, account ID, or real database ID; it disables workers.dev and preview URLs. The Worker itself serves only local mode. The separate staging entry and configuration are an unprovisioned candidate. See [staging provisioning](staging/PROVISIONING.md) for its guards and review gates.

## Run and verify

From the repository root, with Node 22 and the project's locked dependencies installed:

```sh
npm test
node slice/scripts/worker-smoke.mjs
```

The smoke script launches `wrangler dev --local` on loopback with a temporary state directory. It provisions three test identities without printing credentials, runs the HTTP MCP flow using the pinned official TypeScript SDK and also tests the stdio adapter, restarts the Worker, rehearses code-only rollback, and removes only its own temporary test files.

To keep local data between starts, use the same state path for every command:

```sh
export WRANGLER_SEND_METRICS=false
umask 077
STATE="$HOME/.veeky-slice-local/state"
TOKENS="$HOME/.veeky-slice-local/tokens"
mkdir -p "$STATE" "$TOKENS"
./node_modules/.bin/wrangler d1 execute veeky-slice-local --local \
  --config slice/wrangler.local.toml --persist-to "$STATE" \
  --file slice/migrations/0001_slice.sql
node slice/identity-admin.mjs issue --state "$STATE" --id local-manager --role manager --provider local --out "$TOKENS/manager"
node slice/identity-admin.mjs issue --state "$STATE" --id local-executor --role executor --provider fixture-a --out "$TOKENS/executor"
node slice/identity-admin.mjs issue --state "$STATE" --id local-reviewer --role reviewer --provider fixture-b --out "$TOKENS/reviewer"
./node_modules/.bin/wrangler dev --local --config slice/wrangler.local.toml \
  --persist-to "$STATE" --ip 127.0.0.1 --port 8789
```

Issue identities once. After a restart reuse the existing D1 state and token files. `npm run slice` is the older in-memory mock, not this Worker.

## MCP clients

Point a Streamable HTTP client at `http://127.0.0.1:8789/mcp` and supply one identity's bearer credential on every request. This is stateless, JSON-response Streamable HTTP (`2025-06-18`); it doesn't use SSE or MCP session IDs. The [official SDK](https://github.com/modelcontextprotocol/typescript-sdk) drives `initialize`, `notifications/initialized`, `tools/list`, then `tools/call`. The server returns its supported version when a client proposes a newer one. The SDK smoke test verifies the negotiated header on subsequent calls. The server accepts native clients without an `Origin` header; when present, the header must exactly match the serving origin. For a stdio client, launch `node slice/mcp-stdio.mjs` with `SLICE_TOKEN` set from the identity's private file and `SLICE_BASE=http://127.0.0.1:8789`. Stdio forwards to the same endpoint and cannot connect outside loopback. Neither transport is wired to a real provider or group bridge.

There are six MCP tools: `create`, `inbox`, `ack`, `deliver`, `review`, and `status`. MCP uses the REST routes and permissions rather than implementing a second workflow. It never exposes the identity directory. Assignment responses still contain the participant IDs needed to identify their roles. Missing, unrecognized and revoked credentials return `401`; the local master rejection fixture returns `403` and grants no access. REST and MCP reject bodies larger than 64 KiB with `413 body_too_large`, including bodies without a declared length. The total limit is 300 requests per minute per isolate; an identity gets 120 GETs and 60 other requests per minute, shared across transports. Rate-limit responses include `Retry-After`. These local limits are not distributed limits for a remote deployment.

## Token lifecycle

Use `identity-admin.mjs` from the operator's machine, not over HTTP or MCP. To avoid concurrent local D1 writers during maintenance, stop the Worker first. The admin tool opens only the local binding with `--state`. `--db` is reserved for the separate SQLite mock. Issue and rotate write a **new** mode-600 file; no plaintext or token hash is logged. Keep these files outside the repository.

```sh
node slice/identity-admin.mjs rotate --state "$STATE" --id local-executor --out "$TOKENS/executor-new"
node slice/identity-admin.mjs revoke --state "$STATE" --id local-reviewer
```

Rotation replaces only the hash on the active identity row. Update that client's secret source to the new file and discard the old file once verified. Revocation deactivates the identity row and invalidates the bearer token without removing assignments or audit history. Do not pass tokens as CLI arguments or copy them into logs.

## Safe rollback

Stop the process, restore the previous compatible Worker code and start it with the **same** `--persist-to` directory. Do not rerun an old migration, reset the state directory or drop tables. The smoke script rehearses this by starting a second Worker revision, then restoring the previous code and comparing the entire assignment response and event trail on the unchanged D1. This proves local code-only rollback, not a Cloudflare deployment or rollback.

# Staging — design and preparation only

Nothing in this folder has been deployed or given any account, secret or database ID. It is the plan and the local pieces for the next
stage, so that the actual step is small and reviewable.

## 1. A staging Worker and D1, isolated from production

| | Production (today) | Staging (this plan) |
| --- | --- | --- |
| Worker / Pages project | `veeky-hq` | `veeky-hq-staging` |
| D1 database | the existing production database | `veeky-hq-staging`, a new database |
| Secrets | the production provider keys | its own set, set by the operator; never a copy of production keys |
| Hostname | `veeky-hq-57q.pages.dev` | its own hostname |

Rules:

- Staging never holds the production database id (`<PRODUCTION_DATABASE_ID_NEVER_USE>`),
  the production API token, or a production key. A staging bug must be unable to
  read or write production data. The production ids are not written anywhere in
  this repository, not even truncated.
- No secret is written into this repository. Secrets go in through the platform's
  secret store, not through a file.
- The slice's tables (`slice_*`) are additive: applying `slice/migrations/0001_slice.sql`
  to staging creates six new tables and touches nothing that exists.

## 2. Migration

`slice/migrations/0001_slice.sql` is the migration. It is identical to
`slice/schema.sql`.

Local:

```bash
npm run slice                 # in-memory mock D1, applies the schema at start
```

A real local D1 (wrangler's local binding, what the D1 test uses):

```bash
node --test test/slice-d1.test.mjs
```

The staging template now points at a dedicated Worker entry with HTTPS origin
and binding guards. It has no deployable D1 ID or marker. See the
[provisioning and free-plan review gates](PROVISIONING.md) before activation.
Use the [local Worker instructions](../WORKER.md) to test today.

## 3. Future deployment and safe rollback (not executed)

- Before any deployment, verify an isolated staging Worker and database binding,
  review authorization, the account and staging rate controls, and record the
  previous compatible Worker version. Apply additive migrations only to staging.
- Roll back the Worker version only. Verify D1 bindings before and after, retain
  all data, and compare the event trail. No migration undo or data reset is part
  of rollback. This has only been rehearsed locally against persistent D1.

## 4. Identity lifecycle

Requirements: issuing and revoking a token must never print the token.

The [local Worker runbook](../WORKER.md) shows issue, rotate and revoke against
the same persistent local D1 as the Worker. No credential is printed.

Design rules for staging and beyond:

- The token is generated, hashed, and written to a file (or straight into the
  secret store). Only the hash reaches the database. The plaintext never appears
  in stdout, logs, the repository or a chat message.
- Revocation is `active = 0`, not a delete: the events and assignments that
  identity acted on must stay readable.
- Rotation replaces only the token hash on the existing active identity, so
  assignments and events keep the same identity ID.
- Tokens are per identity and per environment: a staging token is worthless in
  production.

## 5. HTTPS and rate limits (design)

- TLS only: the Worker is served over HTTPS; the local slice stays on
  `127.0.0.1` and is never exposed.
- Rate limits, per identity and per IP, at the edge:
  - `POST /slice/assignments/:id/ack|deliver|review`: 60 requests / minute per
    identity (a worker loop needs far less; a retry storm is what this stops).
  - `GET /slice/assignments*`: 120 requests / minute per identity.
  - `POST /slice/assignments`: 30 / minute per manager identity.
- Over the limit → `429` with `Retry-After`; the CLI already treats a non-2xx as
  a failure and prints the body.
- Idempotency keys make a 429 safe to retry: the retry cannot double-write.

## 6. MCP surface

See `slice/MCP.md`. Six tools, implemented locally: `create`, `inbox`, `ack`, `deliver`,
`review`, `status`. Nothing wider — no admin, no identity management, no raw SQL.

## 7. Zero-cost plan

See [provisioning and free-plan protection](PROVISIONING.md) for verified plan
limits, the quotas to measure, and the stop conditions. No model calls are
made by this slice, and the local tests incur no service cost.

## 8. Onboarding steps per caller

**Dots (manager).**
1. Operator issues a `manager` identity token (section 4) and hands it over
   outside the repository.
2. Dots calls `POST /slice/assignments` with `task_id`, `title`, `brief`,
   `owner_id`, `reviewer_id`.
3. Dots reads status with `GET /slice/assignments` (everything it assigned).
4. **Blocked:** there is no Pachat bridge. Pachat is a group chat; whether it
   offers a token/API for an agent is unverified, and an earlier Pachat token
   request was not approved. A bridge would translate a Pachat order into the
   one POST above.

**Hermes (executor).**
1. Operator issues an `executor` identity token.
2. The worker loop: `inbox` → `ack` (attempt N) → run the model → `deliver`
   (claim, attempt N) → if rejected, `ack` attempt N+1.
3. `slice/cli.mjs` is the reference client; a real worker would speak the same
   HTTP contract.
4. **Blocked:** Hermes' own interface is unverified. How a local Ollama model
   exposes a task to a script is a separate question from this contract.

**Reviewer (B).**
1. Operator issues a `reviewer` identity token on a **different provider label**
   from the executor (the slice enforces this at assignment time).
2. `inbox` → `review` with the artifact id of the current attempt and the attempt
   number.

## 9. Blockers that need access or a decision

| Blocker | What it needs |
| --- | --- |
| Creating the staging Worker and D1 | Cloudflare access on Veeky's own account (no account may be created here) |
| Applying the migration to staging | the same access, plus a review of this plan |
| Any deploy or rollback | explicit go-ahead; nothing here has run |
| Pachat bridge | whether Pachat exposes an API/token for an agent — unverified; an earlier token request was not approved |
| Hermes worker | Hermes' own interface — unverified |
| Secrets | issued through the platform's secret store; never in the repo, never printed |

# الشريحة المحلية المعزولة — هويتين، إسناد، تسليم، مراجعة، وإعادة شغل

شريحة مستقلة تشتغل محليًا على mock D1. مبنية على طلب مدير المشروع (دوت،
٢٦ ديسمبر ٢٠٢٦) بنطاق مقفول:

1. هويتين منفصلتين (A منفّذ، B مراجع)، وكل واحدة ليها token ومزوّد وصلاحيات خاصة.
2. إسناد مالك (owner assignment) متسجل.
3. A يعمل acknowledge (claim) ويسلّم artifact.
4. B يراجع الـartifact (approved / rejected).
5. event trail بيوضّح كل انتقال.
6. claim/retry idempotent: إعادة المحاولة ما تعملش تنفيذ مكرر.

**قاعدة إعادة الشغل (قرار دوت):** نتيجة `rejected` تتصلح وتتسلّم تانى **مرتين
بالكتير** — يعنى ٣ تسليمات كحد أقصى. **كل إعادة تسليم بـclaim جديد وحدث منفصل
فى الـtrail**، مش نفس الـclaim. بعد التالتة، مرفوض نهائى (`final: true`).

**بعد مراجعة دوت (seq44):** كل تغيير بقى **batch واحد** (transaction واحدة) —
الحالة + النتيجة + الحدث + حجز الـidempotency مع بعض أو ولا حاجة. التسليم مربوط
بالـclaim والمحاولة المتوقعة، المراجعة مربوطة بالـartifact بالظبط، والـcreator
بييجى من هوية المدير الموثقة مش من الـbody. الهويات: A وB للشغل، ومدير بيسجّل
الإسناد (مش بيعمل ack ولا تسليم ولا مراجعة).

**مش موجود هنا:** صفحة منتج، endpoint متركّب على الراوتر الحالي، deploy، D1
إنتاج، أي credentials أو خدمة مدفوعة. الشريحة مش مربوطة بـ`functions/api/[[path]].js`
ومش بتلمس جداول الإنتاج (`agents`, `tasks`, `artifacts`, `events`, ...).

---

# Veeky HQ — local isolated slice: identities, assignment, deliver, review, rework

A self-contained slice that runs locally against a mock D1. Built on the project
manager's order (Dots, 26 Dec 2026): two independent identities with restricted
access, a recorded owner assignment, an acknowledge/deliver step by the owner, a
review by a second identity, an event trail, and idempotent claim/retry.

**Rework rule (Dots' decision):** a `rejected` result can be fixed and delivered
again **at most twice** — three deliveries in total. **Every re-delivery has its
own claim and its own events**, never the previous claim. After the third
rejection the assignment is final (`final: true`).

## Files

```
slice/schema.sql            tables for the slice only (prefixed slice_)
slice/identities.mjs        token hashing, authenticate, scopes, admin gate
slice/store.mjs             D1 access: conditional transitions, events, idempotency rows
slice/handler.mjs           handleSliceRequest(env, request) -> Response
slice/seed.mjs              the two identities (A executor / B reviewer)
slice/local-d1.mjs          D1 stand-in backed by node:sqlite
slice/server.mjs            local server, 127.0.0.1 only
slice/cli.mjs               local CLI for one identity (token from the environment)
slice/identity-admin.mjs    issue/revoke identities without printing the token
slice/migrations/0001_slice.sql  the migration (same as schema.sql)
slice/staging/              staging Worker + D1 plan, deploy/rollback, rate limits, cost
slice/MCP.md                the six-tool MCP surface
slice/SMOKE.md              two-client local smoke test
slice/wrangler.slice.toml   local-only D1 config for the compatibility test
slice/INTEGRATION.md        how Hermes and Dots would connect; simulation vs real
test/slice.test.mjs         14 tests on the stand-in, success and failure paths
test/slice-d1.test.mjs      the same slice on a real local D1 binding (skipped until wrangler is installed)
```

## Run

For the real local Worker with persistent D1, Streamable HTTP MCP and the stdio
adapter, start with [WORKER.md](WORKER.md). The command below runs the older
in-memory mock.

```bash
npm run slice          # node slice/server.mjs — prints the tokens and the curl steps
PORT=9000 npm run slice
```

State is in memory: empty on every start, gone when the process stops. Tokens are
generated at start and printed once; they are stored only as sha256 hashes.

## Test

```bash
npm test               # node --test
```

14 tests on the SQLite stand-in plus one D1 compatibility test. They cover the two
identities and their separate scopes, the ownership checks, the recorded
assignment, the full A→B flow, the rejected path, the rework loop (three attempts,
three claims, three artifacts, three reviews, then final), the event trail, and
every retry case (same key, same key with a different payload, a new key while
awaiting review, a rework delivery on the old claim, and four concurrent
deliveries with the same key).

## Local CLI

```bash
SLICE_TOKEN=<manager token> node slice/cli.mjs assign --task t-1 --title "..." --owner <executor-id> --reviewer <reviewer-id>
SLICE_TOKEN=<manager token> node slice/cli.mjs inbox
SLICE_TOKEN=<A token> node slice/cli.mjs inbox
SLICE_TOKEN=<A token> node slice/cli.mjs ack   <id> --attempt 1
SLICE_TOKEN=<A token> node slice/cli.mjs deliver <id> --attempt 1 --claim <claim-id> --content-file out.txt
SLICE_TOKEN=<B token> node slice/cli.mjs review <id> --artifact <artifact-id> --attempt 1 --verdict approved --reason "مطابق"
SLICE_TOKEN=<A token> node slice/cli.mjs show   <id>
```

The token comes from `SLICE_TOKEN` only, never from an argument. `SLICE_BASE`
defaults to `http://127.0.0.1:8788`. Default idempotency keys are derived from
the assignment, the attempt and (for a review) the artifact, so re-running a
command is a safe retry and two reviews can never share a key.

Identities are issued and revoked locally with `slice/identity-admin.mjs`: the
token is written to a file with mode 600 and never printed. `slice/SMOKE.md` runs
two separate clients through a full assignment; `slice/staging/README.md` is the
staging plan (nothing deployed); `slice/MCP.md` is the six-tool MCP surface.

## Real connection paths

`slice/INTEGRATION.md` covers how Dots (the Pachat manager) and Hermes (the local
model on Eslam's laptop) would connect, what each one would hold, and a table
separating what is simulated here from what a real integration still needs.

## D1 compatibility

`test/slice-d1.test.mjs` runs the slice against a **real local D1 binding**
(`getPlatformProxy` from wrangler → miniflare/workerd) using
`slice/wrangler.slice.toml`: local only, dummy database id, no account, no
production database. It runs and passes.

What it found, and what changed: D1's `exec()` cannot run a statement that spans
more than one line — it splits the string per line and fails with
`D1_EXEC_ERROR: ... incomplete input`. That is the D1 API, not the slice's SQL.
The schema is therefore applied statement by statement in the test, the way
`wrangler d1 execute --file` does it, and everything else (batch transactions,
`INSERT OR IGNORE ... SELECT ... WHERE EXISTS`, `meta.changes`, autoincrement
seq) runs unchanged on D1.

## API

| Call | Who | What |
| --- | --- | --- |
| `POST /slice/assignments` | manager identity | records the assignment: task, owner A, reviewer B; creator from the token |
| `GET /slice/identities` | manager identity | the identities, without tokens |
| `GET /slice/assignments` | A, B, manager | inbox: own assignments (all for the manager), with `next_action` |
| `GET /slice/assignments/:id` | A, B, or manager | assignment + latest artifact/review + all artifacts/reviews + event trail |
| `POST /slice/assignments/:id/ack` | A | claims the work; needs the expected `attempt` and an `idempotency_key`; returns a `claim_id` (a new one after each rejection) |
| `POST /slice/assignments/:id/deliver` | A | delivers the artifact; needs the current `claim_id`, the `attempt` number and an `idempotency_key` |
| `POST /slice/assignments/:id/review` | B | `approved` / `rejected` on a named `artifact_id`; needs `idempotency_key` |

Statuses: `assigned → acknowledged → delivered → approved`, or
`delivered → rejected → acknowledged (new claim) → delivered …` up to three
deliveries, then `rejected` is final.

## Where each requirement lives

1. **Two independent identities.** Two rows in `slice_identities`, each with its
   own token hash, provider and scopes: A gets `assignment:ack` and
   `assignment:deliver`, B gets `assignment:review`. Neither scope set includes
   the other's action, so the wrong identity is refused by scope before any row
   is read.
2. **Owner assignment.** `slice_assignments.owner_id` / `reviewer_id`, written
   once and shown by `GET`. Creation refuses an owner that is not an executor, a
   reviewer that is not a reviewer, the same identity twice, and a reviewer on
   the executor's own provider (the project's one-provider-per-employee rule).
3. **A acknowledges and delivers.** The ACK is the claim: it sets `claim_id`.
   Delivery must present that exact `claim_id`, and is refused before the ACK or
   with a wrong claim.
4. **B reviews.** Only the recorded reviewer, only after delivery.
5. **Event trail.** `slice_events` is append-only and records actor, type,
   from-status, to-status and detail (claim, attempt, artifact, reason) for every
   transition. A retry adds nothing to it.
6. **Idempotent claim/retry.** Two mechanisms, both in the database:
   - every transition is a conditional `UPDATE ... WHERE status=?`, so a second
     attempt changes zero rows and is answered as a replay;
   - artifact and review ids are derived from `(assignment, idempotency_key)` and
     written with `INSERT OR IGNORE`, so a retry after a partial failure repairs
     the row instead of adding a second one.
   The same key with a different payload is `409 idempotency_conflict`; a new key
   while the assignment is `delivered` is `409 already_delivered`; a rework
   delivery on the old claim is `409 rework_not_claimed`.

## Limits (deliberate, for this slice)

- After the third rejected delivery the assignment is final; there is no fourth
  attempt and no escalation path yet.
- Assignment creation and identity listing belong to a recorded manager
  identity (role `manager`, scopes `assignment:create` + `assignment:read`). It
  is not one of the two work identities and cannot ack, deliver or review.
- Provider names on the identities are labels, not live integrations: nothing in
  this slice calls a provider.
- Nothing is mounted on the live API router and there is no page.
- Local only: no Cloudflare account, no credentials, no production D1, no network.

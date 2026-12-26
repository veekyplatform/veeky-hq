# مسارات الاتصال الحقيقية — Hermes ودوت، والمحاكاة مقابل التكامل

الملف ده بيوصّف **إزاى الشريحة تتوصل بالعالم الحقيقى**، وبيفصل بوضوح بين اللى
**بيتحاكى** هنا واللى **تكامل حقيقى** لسه محتاج شغل. مفيش حاجة فى الملف ده
متنفّذة: الشريحة الحالية بتشتغل محليًا بس.

# Real connection paths — Hermes and Dots, simulation vs integration

This file describes how the slice would connect to real callers, and separates
what is **simulated** from what a **real integration** still needs. Nothing here
is wired up: the slice runs locally, against a mock D1, with no network.

## The contract an outside caller needs

Everything the slice needs from a caller is four HTTP calls and one token.

| Need | Where it lives |
| --- | --- |
| Who is calling | `Authorization: Bearer <identity token>`; the token maps to one row in `slice_identities` |
| What they may do | `scopes` on that identity: `assignment:create`, `assignment:read`, `assignment:ack`, `assignment:deliver`, `assignment:review` |
| Find work without an id | `GET /slice/assignments` (inbox: own work for A and B, everything for the manager, plus `next_action`) |
| Claim | `POST /slice/assignments/:id/ack` with `{attempt, idempotency_key}` → `claim_id` |
| Deliver | `POST /slice/assignments/:id/deliver` with `{claim_id, attempt, title, content, idempotency_key}` |
| Review | `POST /slice/assignments/:id/review` with `{artifact_id, verdict, reason, idempotency_key}` |
| Read the trail | `GET /slice/assignments/:id` |

Roles are separate identities, not separate endpoints: an executor cannot
review, a reviewer cannot deliver, and neither can create an assignment.

## Path 1 — Dots (the Pachat project manager)

Dots is the agent that leads the Pachat group («Eslam Ashraf's agents») and
hands out Veeky HQ work. In a real setup Dots would hold the **manager
identity** and do exactly one thing: record assignments.

```
Dots  --POST /slice/assignments-->  manager identity  -->  slice_assignments + 'assigned' event
Dots  --GET  /slice/assignments-->  reads status of everything it assigned
```

What is **not** built and must not be assumed:

- There is no Pachat integration in this repository. Pachat is a group chat
  (`pachat.ai`), and whether it exposes a token/API for an agent is **unverified
  here**; in earlier work a Pachat token was discussed and **not approved**.
- The bridge between a Pachat message and `POST /slice/assignments` does not
  exist. It would be a small adapter that takes an order from Dots, checks it is
  from Dots, and calls the endpoint with the manager token.
- Nothing pushes status back to Pachat. The slice only answers reads; a bridge
  would poll the inbox or the assignment it created.

## Path 2 — Hermes (the local agent on Eslam's laptop)

Hermes is a local model run on his laptop (Ollama), described in
`/memory/workstreams/active/local-ai-assistant.md`. In a real setup a Hermes
worker would hold an **executor identity** and run one loop:

```
GET  /slice/assignments?status=assigned   ->  next_action: "ack"
POST .../ack      {attempt: 1, idempotency_key}
   ... run the model, produce the artifact ...
POST .../deliver  {claim_id, attempt: 1, title, content, idempotency_key}
GET  /slice/assignments/:id               ->  rejected? then ack attempt 2 and deliver again
```

What is **not** built and must not be assumed:

- Hermes' own interface (CLI, HTTP, tool protocol) is **not verified here**. The
  adapter is a shim that speaks this slice's HTTP contract; how Hermes exposes a
  task to a script is a separate, unverified question.
- `slice/cli.mjs` is the smallest version of that shim: one identity, token from
  the environment, the same calls a worker would make.
- The identity's `provider` value is a **label**, not a live provider call.
  Nothing in the slice calls Gemini, Groq, or any model.

## Simulation vs real integration

| Piece | Today (simulated) | Real integration needs |
| --- | --- | --- |
| Database | mock D1 backed by node:sqlite, in memory; the D1 test uses wrangler's local binding | a real D1 database + migrations applied by a tool that splits statements (D1's `exec()` cannot run multi-line SQL) |
| Identities | rows seeded at start, tokens printed once | provisioned identities, token rotation, revocation, rate limits |
| Transport | `http://127.0.0.1:8788`, no TLS | HTTPS behind the real host, CORS and auth review |
| Callers | curl and `slice/cli.mjs` | the Dots bridge and the Hermes worker |
| Providers | labels on identities | real provider clients, keys from the project's own accounts, per-employee provider rule |
| Events | rows in `slice_events` | the same rows, plus whatever feed Dots and Hermes read |
| Deploy | none | Pages + D1 on Veeky's own account, after Eslam's word |

## Rules that carry over unchanged

- Local/mock only in this slice: no production D1, no credentials, no paid
  service, no deployment.
- Veeky stays isolated from Madaar: its own accounts, keys, Cloudflare account
  and browser profile.
- Two work identities stay independent: A (executor) and B (reviewer) never
  share a token, a scope set or a provider.

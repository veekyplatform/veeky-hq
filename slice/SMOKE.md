# Local smoke test — two separate clients

Two identities, two separate client processes, one assignment. Everything is
local: the mock D1 in memory, a server on `127.0.0.1`, and the CLI.

## Terminal 1 — the office (server + the three identities)

```bash
cd veeky-hq
npm run slice
# prints: manager token, identity A token, identity B token, and the curl steps
```

Keep those three tokens. Each one belongs to exactly one identity.

## Terminal 2 — the manager records the work

```bash
export SLICE_BASE=http://127.0.0.1:8788
export SLICE_TOKEN=<manager token>
node slice/cli.mjs assign --task demo-1 --title "سكريبت ريل" --brief "٣٠ ثانية" \
  --owner ida-executor --reviewer ida-reviewer
# -> { ok: true, assignment: { id: "asg-…", status: "assigned", owner_id: "ida-executor" } }
```

## Terminal 3 — A (executor) does the work

```bash
export SLICE_BASE=http://127.0.0.1:8788
export SLICE_TOKEN=<A token>

node slice/cli.mjs inbox
# -> next_action: "ack"

node slice/cli.mjs ack <id> --attempt 1
# -> { claim_id: "claim-…", attempt: 1 }

node slice/cli.mjs deliver <id> --attempt 1 --claim <claim-id> \
  --title "سكريبت" --content "نص المخرج"
# -> { artifact: { id: "art-…", attempt: 1 } }
```

## Terminal 4 — B (reviewer) reviews it

```bash
export SLICE_BASE=http://127.0.0.1:8788
export SLICE_TOKEN=<B token>

node slice/cli.mjs inbox
# -> next_action: "review"

node slice/cli.mjs review <id> --artifact <artifact-id> --attempt 1 \
  --verdict rejected --reason "ناقص"
# -> { status: "rejected", final: false }
```

## Rework

A sees `next_action: "ack"` again and repeats with `--attempt 2` and a new claim.
B reviews the attempt-2 artifact with `--attempt 2`. After the third rejection,
`final` is `true` and no further ACK is accepted (`max_attempts_reached`).

## What the smoke proves

- Two separate client processes, two tokens, one shared assignment.
- Each identity sees only its own work in the inbox.
- The claim, the artifact and the review are bound to the attempt.
- Retrying any command replays instead of writing twice.
- A stale review (an earlier attempt's artifact) is refused.

## What it does not prove

- Nothing about D1 in production, Cloudflare, HTTPS or rate limits.
- Nothing about real model calls: the provider names are labels.
- Nothing about the Pachat or Hermes transports (see `slice/INTEGRATION.md`).

# How this tree was recovered

The working copy of this project was lost with an agent sandbox. This tree was
rebuilt on 2026-12-13 from the two copies that could not lie:

1. `public/` — downloaded byte-for-byte from the live deployment
   (https://veeky-hq-57q.pages.dev). All five assets match the live bytes
   (sha256 compared over HTTP).
2. `functions/api/[[path]].js` — rebuilt by replaying the original session's
   file writes, edits and patch scripts in order.

## Verification done

- `node --check` passes.
- Ran locally against a seeded copy of the real D1 (same schema, same rows):
  `GET /api/state` returns JSON byte-identical to production (31,374 bytes),
  `GET /api/room` byte-identical (22,524 bytes), `GET /api/agents|tasks|settings|projects`
  return the same 404 as production, and unauthenticated `/api/state` returns
  `{"ok":false,"needLogin":true,"setupRequired":false}` exactly as production does.
- Deployed to a preview branch (`recover-20261213`): every static asset and the
  unknown-path fallback are byte-identical to production.

- Write path: `POST /api/room` on the local copy returns
  `{"ok":true,"id":"rm_...","replies":[],"errors":[],"capped":false}` and the row
  lands in D1; a wrong-password `POST /api/auth/login` returns the same
  `{"ok":false,"error":"bad_password"}` and 401 as production.

## Not verified

- Provider calls (the path that needs a real key) were not exercised, because
  preview deployments carry no secrets and the local copy has no keys.
  Everything up to the provider fetch runs the same code as production.
- `schema_current.sql` is a dump of the live schema, not the migration history.
- `schema_login_attempts.sql` adds the failed-login counter table. The Worker
  also creates it on first use, so a deploy without the migration still throttles;
  running the migration first is still the clean order.
- The login throttle stops one source. It is not a defence against a distributed
  attack: that costs more than the free D1 quota and the limiter then fails open.
  Fixed-size counters and a global ceiling are the recorded next step.

# Staging candidate: provisioning and free-plan protection

Nothing here has been provisioned or deployed. Review this plan before touching Cloudflare, issuing real credentials, or enabling a route.

## Provisioning review gates

1. Confirm authority for a Veeky-only, **staging-only** Cloudflare account and verify it remains on the Workers Free plan. Do not reuse production or Madaar credentials, bindings, data or tokens. Keep provisioning and deployment access limited to this account. If a separate account or access is unavailable, stop; a binding label alone cannot prevent cross-environment mistakes.
2. Create a new empty staging D1 and confirm its account and newly returned ID independently before authorizing database writes. Configure only `STAGING_DB`; neither an ordinary `DB` binding nor a production data-binding fallback is accepted. Start with synthetic data only.
3. In that verified staging database only, apply `slice/migrations/0001_slice.sql`. Separately provision the environment marker with the guard-table template below. Use a new unique environment marker beginning `veeky-staging:` with 24 to 80 letters, digits, underscores or hyphens after the colon. Do not reuse a marker across databases and never add this guard table or marker to production. This is a binding check, not a bearer credential.
4. Copy the reviewed template to a private, untracked deployment configuration. Set the verified staging D1 ID, the exact reviewed staging HTTPS origin and the matching marker. Disable workers.dev and preview URLs. Start with no route, and require a separately reviewed access gate before opening the named staging route. Keep these values out of the repository. Do not deploy as part of this review.
5. The staging Worker checks exact HTTPS origin, a dedicated binding alias, absence of `DB`, and the database marker before calling the assignment handler. Missing or wrong configuration returns `503`; there is no fallback. If someone misbinds the dedicated alias, the Worker can only attempt the marker lookup before it rejects the binding. Separate account permissions are the control that prevents even that lookup against production.
6. Once authorized, provision one role credential per client through approved operator tooling and secret delivery, not MCP. Do not repurpose the local fixture tool for remote credentials. Run manager → A → B with synthetic data, confirm denied access and limits, and record the deployed Worker version. Roll back code only to a compatible version, confirm that it still binds the same staging D1, and compare the event trail. No database reset or destructive migration belongs in the rollback.

Guard-table template for the approved staging database only. The operator sets the marker separately with a bound value; the tracked migration intentionally never writes it, and the request path never auto-initializes it.

```sql
CREATE TABLE slice_staging_guard (
  slot INTEGER PRIMARY KEY CHECK (slot = 1),
  marker TEXT NOT NULL
);
-- Operator uses a bound value with:
-- INSERT INTO slice_staging_guard (slot, marker) VALUES (1, ?);
```

## Protecting the free quota

- **The local limits are per isolate, not a global quota.** The Cloudflare Rate Limiting binding is also per Cloudflare location, and Cloudflare notes its approximate enforcement. Use it as another burst filter only if its availability and price are confirmed on the approved account. Do not expose a public route on the assumption that a rate-limit product or access gate is free.
- Keep access restricted to the three approved identity clients. Require a verified pre-Worker allowlist or equivalent admission gate before any broader exposure. Treat all Worker invocations, including rejected requests that reach it, as using the request allowance. A limiter inside the Worker can protect D1 but cannot recover Worker invocations already spent.
- If needed, add an explicitly reviewed centralized daily admission gate **before assignment queries and writes**, not another per-isolate counter. Measure real D1 rows read/written using D1 metrics on synthetic traffic, including failed and replayed requests. Budget conservatively across identity, marker and assignment queries, and leave headroom for other workloads. Keep polling bounded, add jitter, honor `Retry-After`, and don't automatically repeat `413` or auth failures.
- Before exposure, set an operator cutoff below the plan maxima, alert before the cutoff, and test a fail-closed pause/route-disable procedure. Keep the account on the Free plan and stop on quota pressure. If an approved zero-cost pre-Worker gate or monitoring cannot be verified, keep the candidate local. No paid fallback.
- Verified plan ceilings are not a budget: [Workers Free limits](https://developers.cloudflare.com/workers/platform/limits/) list 100,000 requests per account per day; [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) lists 5 million rows read and 100,000 rows written per account per day on Free; [Rate Limiting binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) documents per-location limits. Reconfirm plan and availability at provisioning.

# Veeky HQ

مقر شركة وكلاء ذكاء اصطناعي: مدير بيفهم الكلام العادي ويوزّع الشغل على موظفين،
وكل موظف على مزوّد مختلف، وكل مخرج بيتخزن في D1 مع الموديل اللي عمله.

An office of employee agents. A manager takes plain-language work, routes it to
an employee, and every output is stored with the model that produced it.

## Live

- Production: https://veeky-hq-57q.pages.dev
- Cloudflare account: own account `06da5674…` (project Google account veeky.platform@gmail.com)
- Pages project: `veeky-hq`
- D1 database: `veeky-hq` / `0a1b510c-b93b-47c8-8834-eb974621a33b`

## Stack

- Cloudflare Pages, static assets in `public/`
- Pages Functions in `functions/api/[[path]].js` (one router for the whole API)
- D1 for employees, tasks, artifacts, room messages, events, providers, settings
- Worker secrets for provider keys: `GEMINI_KEY`, `GROQ_KEY`, `COHERE_KEY`,
  `REQUESTY_KEY`, `OPENROUTER_KEY`. Keys live in the vault and in Pages secrets,
  never in this repository.

## Deploy

```bash
export CLOUDFLARE_API_TOKEN=...        # deploy token for the Veeky account
export CLOUDFLARE_ACCOUNT_ID=06da56747f6d5aec352fb8c262ef4e25
npx wrangler pages deploy public --project-name veeky-hq --branch main
```

Secrets (each one needs a fresh deploy to take effect on Pages):

```bash
printf '%s' "$KEY" | npx wrangler pages secret put GEMINI_KEY --project-name veeky-hq
npx wrangler pages deploy public --project-name veeky-hq --branch main
```

## Schema

`schema_current.sql` is a dump of the live D1 schema. `schema.sql` is the
original first version, kept for history.

## Local run

```bash
npx wrangler d1 execute veeky-hq --local --persist-to .wrangler/state --file=schema_current.sql
npx wrangler pages dev --persist-to .wrangler/state
```

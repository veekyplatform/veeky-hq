// No fallback to the production binding or to a local DB. Fail closed before
// the assignment router can run: reviewed origin, staging-only alias and a
// matching marker installed out of band on the newly provisioned database.
import { serve } from "./index.mjs";
import { enforceRate, jsonError } from "../limits.mjs";

export default {
  async fetch(request, env) {
    const limited = enforceRate(request);
    if (limited) return limited;
    const url = new URL(request.url);
    if (env.SLICE_MODE !== "staging" || url.protocol !== "https:" ||
        env.STAGING_ORIGIN !== url.origin || !env.STAGING_DB || env.DB ||
        !/^veeky-staging:[A-Za-z0-9_-]{24,80}$/.test(env.STAGING_DB_MARKER || "")) {
      return jsonError("staging_not_ready", 503);
    }
    try {
      const marker = await env.STAGING_DB.prepare("SELECT marker FROM slice_staging_guard WHERE slot=1").first();
      if (marker?.marker !== env.STAGING_DB_MARKER) return jsonError("staging_not_ready", 503);
    } catch {
      return jsonError("staging_not_ready", 503);
    }
    return serve(request, { DB: env.STAGING_DB }, { totalChecked: true });
  },
};

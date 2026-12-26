import { handleSliceRequest } from "../handler.mjs";
import { handleMcpRequest } from "../mcp.mjs";
import { authenticate, bearerToken } from "../identities.mjs";
import { boundedRequest, enforceRate, jsonError } from "../limits.mjs";

export default {
  fetch(request, env) {
    if (env.SLICE_MODE !== "local" || !env.DB) return jsonError("mode_not_allowed", 503);
    return serve(request, env);
  },
};

export async function serve(request, env, { totalChecked = false } = {}) {
    const { pathname } = new URL(request.url);
    if (pathname !== "/mcp" && pathname !== "/slice" && !pathname.startsWith("/slice/")) return jsonError("not_found", 404);
    try {
      const totalLimit = totalChecked ? null : enforceRate(request);
      if (totalLimit) return totalLimit;
      const token = bearerToken(request);
      if (env.MCP_MASTER_TOKEN && token === env.MCP_MASTER_TOKEN) return jsonError("master_token_not_allowed", 403);
      const identity = await authenticate(env.DB, request);
      if (!identity) return jsonError("unauthorized", 401, {}, { "www-authenticate": "Bearer" });
      const identityLimit = enforceRate(request, identity);
      if (identityLimit) return identityLimit;
      const bounded = await boundedRequest(request);
      if (bounded instanceof Response) return bounded;
      return pathname === "/mcp" ? await handleMcpRequest(env, bounded) : await handleSliceRequest(env, bounded);
    } catch {
      return jsonError("internal_error", 500);
    }
}

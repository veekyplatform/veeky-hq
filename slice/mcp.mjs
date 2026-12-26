// MCP over Streamable HTTP, on top of the same HTTP API the CLI uses.
//
//   POST /mcp   JSON-RPC 2.0   Authorization: Bearer <identity token>
//
// Six tools only: create, inbox, ack, deliver, review, status. Every call is
// forwarded to the slice's own HTTP handler, so the scopes, the state machine,
// the idempotency and the body/rate limits are the same code path — the MCP
// layer adds no power of its own.
//
// A master token never enters MCP: if one is configured it is refused outright,
// so a model can only ever hold one identity's token.

import { handleSliceRequest } from "./handler.mjs";

const PROTOCOL_VERSION = "2025-06-18";
const SUPPORTED_PROTOCOL_VERSIONS = new Set([PROTOCOL_VERSION]);
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const SERVER_INFO = { name: "veeky-slice", version: "0.1.0" };

const TOOLS = [
  {
    name: "create",
    description: "Record an assignment: which identity owns the work and which identity reviews it. Manager identity only.",
    inputSchema: {
      type: "object",
      required: ["task_id", "title", "owner_id", "reviewer_id"],
      properties: {
        task_id: { type: "string" },
        title: { type: "string" },
        brief: { type: "string" },
        owner_id: { type: "string" },
        reviewer_id: { type: "string" },
      },
    },
  },
  {
    name: "inbox",
    description: "List the assignments this identity can act on, with next_action (ack, deliver, review or none).",
    inputSchema: { type: "object", properties: { status: { type: "string" }, limit: { type: "number" } } },
  },
  {
    name: "ack",
    description: "Claim the assignment for the given attempt. Returns a claim_id that the delivery must present.",
    inputSchema: {
      type: "object",
      required: ["id", "attempt", "idempotency_key"],
      properties: { id: { type: "string" }, attempt: { type: "number" }, idempotency_key: { type: "string" } },
    },
  },
  {
    name: "deliver",
    description: "Deliver the artifact for the claim and attempt. A retry with the same idempotency_key replays instead of writing twice.",
    inputSchema: {
      type: "object",
      required: ["id", "claim_id", "attempt", "title", "content", "idempotency_key"],
      properties: {
        id: { type: "string" },
        claim_id: { type: "string" },
        attempt: { type: "number" },
        title: { type: "string" },
        content: { type: "string" },
        idempotency_key: { type: "string" },
      },
    },
  },
  {
    name: "review",
    description: "Review the artifact of the current attempt. Names the artifact and the attempt it belongs to.",
    inputSchema: {
      type: "object",
      required: ["id", "artifact_id", "attempt", "verdict", "idempotency_key"],
      properties: {
        id: { type: "string" },
        artifact_id: { type: "string" },
        attempt: { type: "number" },
        verdict: { type: "string", enum: ["approved", "rejected"] },
        reason: { type: "string" },
        idempotency_key: { type: "string" },
      },
    },
  },
  {
    name: "status",
    description: "Read one assignment with its artifact, review and full event trail.",
    inputSchema: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
  },
];

function rpcResult(id, result, headers = {}) {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

function rpcError(id, code, message, status = 200) {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

export async function handleMcpRequest(env, request, now) {
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== new URL(request.url).origin) return rpcError(null, -32003, "origin_not_allowed", 403);
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
  if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
    return rpcError(null, -32600, "json_content_type_required", 415);
  }
  const version = request.headers.get("mcp-protocol-version");
  if (version !== null && !SUPPORTED_PROTOCOL_VERSIONS.has(version)) return rpcError(null, -32600, "unsupported_protocol_version", 400);

  let body;
  try {
    body = await request.json();
  } catch {
    return rpcError(null, -32700, "parse_error", 400);
  }
  if (!object(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string" ||
      (body.id !== undefined && typeof body.id !== "string" && !Number.isInteger(body.id))) {
    return rpcError(null, -32600, "invalid_request", 400);
  }
  const { id, method } = body;
  // Stateless Streamable HTTP: JSON response on POST, no session ID or SSE.
  if (id === undefined) return new Response(null, { status: 202 });
  if (method === "initialize") {
    const params = body.params;
    if (!object(params) || typeof params.protocolVersion !== "string" || !params.protocolVersion ||
        !object(params.capabilities) || !object(params.clientInfo) ||
        typeof params.clientInfo.name !== "string" || typeof params.clientInfo.version !== "string") {
      return rpcError(id, -32602, "invalid_initialize_params", 400);
    }
    const negotiated = SUPPORTED_PROTOCOL_VERSIONS.has(params.protocolVersion) ? params.protocolVersion : PROTOCOL_VERSION;
    return rpcResult(id, { protocolVersion: negotiated, capabilities: { tools: {} }, serverInfo: SERVER_INFO });
  }
  if (method === "ping") return rpcResult(id, {});
  if (method === "tools/list") return rpcResult(id, { tools: TOOLS });
  if (method !== "tools/call") return rpcError(id, -32601, "unknown_method");

  const name = body.params && body.params.name;
  const args = body.params?.arguments === undefined ? {} : body.params.arguments;
  const schema = TOOLS.find((tool) => tool.name === name)?.inputSchema;
  const call = schema && validArgs(schema, args) ? mapTool(name, args) : null;
  if (!call) return rpcError(id, -32602, "unknown_tool_or_invalid_arguments");

  const internal = new Request(`https://slice.local${call.path}`, {
    method: call.method,
    headers: { authorization: request.headers.get("authorization") || "", "content-type": "application/json" },
    body: call.body === undefined ? undefined : JSON.stringify(call.body),
  });
  const response = await handleSliceRequest(env, internal, now);
  const text = await response.text();
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = { raw: text };
  }
  return rpcResult(id, {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    isError: response.status >= 400,
    _meta: { http_status: response.status },
  });
}

function validArgs(schema, args) {
  if (!object(args) || (schema.required || []).some((key) => !Object.hasOwn(args, key))) return false;
  return Object.entries(args).every(([key, value]) => {
    if (!Object.hasOwn(schema.properties, key)) return false;
    const rule = schema.properties[key];
    return typeof value === rule.type && (!rule.enum || rule.enum.includes(value)) &&
      (rule.type !== "number" || Number.isSafeInteger(value));
  });
}

// The whole tool surface: each tool is one call to one endpoint.
function mapTool(name, args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  const id = args.id;
  if (["ack", "deliver", "review", "status"].includes(name) &&
      (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(id))) return null;
  switch (name) {
    case "create":
      return {
        method: "POST",
        path: "/slice/assignments",
        body: { task_id: args.task_id, title: args.title, brief: args.brief, owner_id: args.owner_id, reviewer_id: args.reviewer_id },
      };
    case "inbox": {
      const query = [];
      if (args.status) query.push(`status=${encodeURIComponent(args.status)}`);
      if (args.limit) query.push(`limit=${encodeURIComponent(args.limit)}`);
      return { method: "GET", path: `/slice/assignments${query.length ? "?" + query.join("&") : ""}` };
    }
    case "ack":
      return { method: "POST", path: `/slice/assignments/${id}/ack`, body: { attempt: args.attempt, idempotency_key: args.idempotency_key } };
    case "deliver":
      return {
        method: "POST",
        path: `/slice/assignments/${id}/deliver`,
        body: {
          claim_id: args.claim_id,
          attempt: args.attempt,
          title: args.title,
          content: args.content,
          idempotency_key: args.idempotency_key,
        },
      };
    case "review":
      return {
        method: "POST",
        path: `/slice/assignments/${id}/review`,
        body: {
          artifact_id: args.artifact_id,
          attempt: args.attempt,
          verdict: args.verdict,
          reason: args.reason,
          idempotency_key: args.idempotency_key,
        },
      };
    case "status":
      return { method: "GET", path: `/slice/assignments/${id}` };
    default:
      return null;
  }
}

export { TOOLS };

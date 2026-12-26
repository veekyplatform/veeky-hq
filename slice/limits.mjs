// Fixed-window local guard. Counters are per isolate, not a distributed quota.
export const LIMITS = { bodyBytes: 64 * 1024, writePerMinute: 60, readPerMinute: 120, totalPerMinute: 300 };
const buckets = new Map();
let currentWindow;

function hit(key, limit, window) {
  if (currentWindow !== window) { buckets.clear(); currentWindow = window; }
  const used = buckets.get(key) || 0;
  if (used >= limit) return false;
  buckets.set(key, used + 1);
  return true;
}

export function resetLimits() { buckets.clear(); }

export function jsonError(error, status, extra = {}, headers = {}) {
  return new Response(JSON.stringify({ ok: false, error, ...extra }), {
    status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

export function enforceRate(request, identity = null) {
  const now = Date.now();
  const window = Math.floor(now / 60000);
  const read = request.method === "GET" || request.method === "HEAD";
  const retry = Math.ceil((60000 - now % 60000) / 1000);
  const allowed = identity
    ? hit(`${identity.id}:${read ? "read" : "post"}`, read ? LIMITS.readPerMinute : LIMITS.writePerMinute, window)
    : hit("total", LIMITS.totalPerMinute, window);
  return allowed ? null : jsonError("rate_limited", 429, { retry_after_seconds: retry }, { "retry-after": String(retry) });
}

// Read at most the allowed size. Do not trust Content-Length or buffer an
// unbounded copy of a chunked body. Downstream sees the bytes checked here.
export async function boundedRequest(request) {
  const tooLarge = () => jsonError("body_too_large", 413, { max_bytes: LIMITS.bodyBytes });
  if (!request.body) return request;
  const reader = request.body.getReader();
  if (Number(request.headers.get("content-length")) > LIMITS.bodyBytes) {
    void reader.cancel().catch(() => {});
    return tooLarge();
  }
  const bytes = new Uint8Array(LIMITS.bodyBytes);
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > bytes.length) {
        void reader.cancel().catch(() => {});
        return tooLarge();
      }
      bytes.set(value, size);
      size += value.byteLength;
    }
  } catch {
    return jsonError("invalid_body", 400);
  }
  return new Request(request.url, { method: request.method, headers: request.headers, body: bytes.subarray(0, size) });
}

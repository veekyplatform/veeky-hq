// Identities for the local isolated slice.
//
// Two independent identities: an executor (A) and a reviewer (B). Each one has
// its own bearer token, its own provider and its own scopes, so neither can act
// as the other. Tokens are only ever stored as sha256 hashes.

export const SCOPES = {
  // The two work identities.
  executor: ["assignment:read", "assignment:ack", "assignment:deliver"],
  reviewer: ["assignment:read", "assignment:review"],
  // The assigner. It records who owns the work; it cannot ack, deliver or review.
  manager: ["assignment:read", "assignment:create"],
};

export async function hashToken(token) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(token)));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function uid(prefix = "id") {
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  return prefix + "-" + [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function randomToken() {
  return [...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function createIdentity(db, { id, name, role, provider, token, scopes, createdAt }) {
  if (!SCOPES[role]) throw new Error(`unknown role: ${role}`);
  const hash = await hashToken(token);
  await db
    .prepare(
      "INSERT INTO slice_identities (id,name,role,provider,token_hash,scopes,active,created_at) VALUES (?,?,?,?,?,?,1,?)"
    )
    .bind(id, name, role, provider, hash, JSON.stringify(scopes || SCOPES[role]), createdAt || new Date().toISOString())
    .run();
  return { id, name, role, provider, scopes: scopes || SCOPES[role] };
}

export function bearerToken(request) {
  const raw = request.headers.get("authorization") || "";
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim());
  return match ? match[1].trim() : null;
}

export async function authenticate(db, request) {
  const token = bearerToken(request);
  if (!token) return null;
  const row = await db.prepare("SELECT * FROM slice_identities WHERE token_hash=? AND active=1").bind(await hashToken(token)).first();
  if (!row) return null;
  return { ...row, scopes: safeScopes(row.scopes) };
}

function safeScopes(raw) {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function hasScope(identity, scope) {
  return Boolean(identity) && identity.scopes.includes(scope);
}

export function publicIdentity(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    role: row.role,
    provider: row.provider,
    scopes: safeScopes(row.scopes),
    active: Boolean(row.active),
    created_at: row.created_at,
  };
}

// The manager is a recorded identity too (role 'manager'), so the creator of an
// assignment comes from the verified token, never from the request body.
export function isManager(identity) {
  return Boolean(identity) && identity.role === "manager";
}

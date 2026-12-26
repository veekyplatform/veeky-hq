// Seed for the local slice: two independent identities.
// A (executor) acknowledges and delivers. B (reviewer) reviews. The manager
// records the assignment and cannot ack, deliver or review. Different providers,
// different scopes, different tokens.

import { createIdentity, randomToken } from "./identities.mjs";

export async function seedIdentities(db, now = new Date().toISOString()) {
  const tokenManager = randomToken();
  const tokenA = randomToken();
  const tokenB = randomToken();
  const manager = await createIdentity(db, {
    id: "ida-manager",
    name: "manager — records the assignment",
    role: "manager",
    provider: "local",
    token: tokenManager,
    createdAt: now,
  });
  const a = await createIdentity(db, {
    id: "ida-executor",
    name: "A — executor",
    role: "executor",
    provider: "groq",
    token: tokenA,
    createdAt: now,
  });
  const b = await createIdentity(db, {
    id: "ida-reviewer",
    name: "B — reviewer",
    role: "reviewer",
    provider: "gemini",
    token: tokenB,
    createdAt: now,
  });
  return { manager, a, b, tokens: { manager: tokenManager, a: tokenA, b: tokenB } };
}

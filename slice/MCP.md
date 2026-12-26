# MCP surface — six tools, nothing wider

The slice exposes exactly six MCP tools. Each one maps to one endpoint and one
identity. There is no admin tool, no identity management tool, no raw SQL tool,
and no "run anything" tool. A model holding one identity's token can do only what
that identity's scopes allow — and the server enforces the scopes, not the tool.

| Tool | Maps to | Who | Input | Output |
| --- | --- | --- | --- | --- |
| `create` | `POST /slice/assignments` | manager | `task_id`, `title`, `brief?`, `owner_id`, `reviewer_id` | the recorded assignment |
| `inbox` | `GET /slice/assignments` | A, B, manager | `status?`, `limit?` | own assignments + `next_action` |
| `ack` | `POST /slice/assignments/:id/ack` | A | `id`, `attempt`, `idempotency_key` | `claim_id`, `attempt` |
| `deliver` | `POST /slice/assignments/:id/deliver` | A | `id`, `claim_id`, `attempt`, `title`, `content`, `idempotency_key` | the artifact |
| `review` | `POST /slice/assignments/:id/review` | B | `id`, `artifact_id`, `attempt`, `verdict`, `reason?`, `idempotency_key` | the review + `final` |
| `status` | `GET /slice/assignments/:id` | A, B, manager | `id` | assignment + artifact + review + event trail |

Rules the surface keeps:

- **Auth is per identity.** The MCP server holds one identity's token; it does not
  hold a master key, and it cannot act as another identity.
- **No tool widens the state machine.** There is no `set_status`, no `delete`, no
  `force`. The only way a state changes is ack → deliver → review.
- **Idempotency is required, not optional.** `ack`, `deliver` and `review` all
  need a key; a model retrying a tool call cannot double-write.
- **Errors are data.** The tools return the slice's error codes (`claim_mismatch`,
  `stale_attempt`, `artifact_mismatch`, `idempotency_conflict`, `max_attempts_reached`)
  so the model can correct itself instead of guessing.
- **Nothing else is reachable.** No filesystem, no shell, no provider call, no
  Cloudflare API.

Protocol handling: the server supports MCP `2025-06-18`. A client asking for a
newer version (the official SDK currently asks for `2025-11-25`) is answered
with `2025-06-18`, and the smoke test confirms the client sends that negotiated
value in `MCP-Protocol-Version` on later requests. A missing header is allowed,
an unsupported one is `400`. `Origin` may be absent for native clients; when it
is present it must exactly match the serving origin, otherwise `403`. Only JSON
bodies with an `application/json` content type are accepted, arguments are
checked against each tool's schema, and oversized bodies get `413`.

Implementation: `slice/mcp.mjs` exposes stateless Streamable HTTP on `/mcp`,
and `slice/mcp-stdio.mjs` forwards local stdio clients to the same endpoint.
See [Worker setup and verification](WORKER.md). The HTTP smoke test drives this
surface with the pinned official `@modelcontextprotocol/sdk` client, and no
remote host has been deployed.

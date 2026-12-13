# Unmounted MCP task gateway prototype

This module is an integration building block, not an enabled route or a supported family connection. It composes a trusted OAuth resource boundary with a trusted task backend through standard `Request` and `Response` objects. It does not start a listener, select an OAuth issuer, provision identities, configure credentials, create a tunnel or access production data. Its sourced-draft contract is exercised only with synthetic tasks and references.

The gateway exposes metadata and two tools: read an assigned task and submit a versioned proposal. It selects read/write scopes from its own tool table, obtains the member from the verified resource boundary for each call, rejects unknown arguments, and passes that member separately to the backend. Request bodies are capped at 8 KiB and backend exceptions return sanitized errors. A proposal is not approval to send, book, purchase or disclose data.

## Sourced draft envelope

`task_read` accepts only `taskId` and requires `tasks:read`. A backend that supplies only `read` advertises no proposal tool and rejects direct proposal calls. Both existing OAuth/granted-read hosts remain read-only.

`task_propose` requires `tasks:write` and these exact arguments:

```json
{
  "taskId": "synthetic-family",
  "requestId": "synthetic-plan-1",
  "expectedVersion": 1,
  "result": {
    "summary": "Consider the fictional public park.",
    "sourceReferences": [
      {"url": "https://public.example/park", "title": "Fictional public park"}
    ],
    "uncertainties": ["Opening times need confirmation."]
  }
}
```

IDs contain 1-64 ASCII letters, digits, hyphens or underscores; `expectedVersion` is a nonnegative safe integer. `result` requires a nonblank summary up to 1000 characters, 1-5 source references and 0-5 nonblank uncertainty notes up to 200 characters each. Each reference has exactly a credential-free HTTPS `url` up to 1000 characters and nonblank `title` up to 140 characters. The 8 KiB UTF-8 request limit still applies to the complete JSON-RPC envelope, including metadata; combinations of individually valid fields can exceed it. Unknown fields, including claimed author, audience, private content or approval, are rejected rather than ignored.

This replaces the unmounted prototype's fictional `option: "park-a"` / `"park-b"` payload; that payload now fails explicitly. The standalone loopback capability-spike scripts retain their separate fictional protocol and are not this gateway's implementation.

URL checks use WHATWG URL parsing, not an RFC 3986 `uri` schema-format constraint; accepted Unicode paths and percent text are preserved without canonicalization. Discovery patterns reject an empty authority, ordinary username/password authority forms, ASCII controls, spaces and backslashes. The URL schema's description also states the remaining server checks: the host and port must parse successfully and parsed username/password fields must be empty. For example, an invalid bracketed host or out-of-range port can match the patterns but still fail WHATWG validation; the patterns are not a complete URL parser. These checks establish syntax only, not public accessibility, trustworthy content or member permission. The gateway makes no source request. Before live use, a trusted backend must restrict the draft to independently established suitable public information or implement separately reviewed current source-permission checks. A caller's HTTPS URL or title is not proof of permission to disclose its contents.

## Transport and backend boundary

POST requests with an `Origin` header must match the configured resource's exact origin, including scheme and port. Foreign, opaque (`null`), malformed and multiple origins are rejected with a no-store 403 before body parsing or authorization. Native clients without an Origin header remain supported and still require authorization. Cross-origin browser clients are currently unsupported; supporting one requires a separately reviewed exact allowlist and CORS policy. Public GET metadata remains available for OAuth discovery. This check applies to the shared task gateway; the host must still protect its other endpoints and deployment.

The injected backend is a security boundary: it must enforce current member, task and room visibility for every call, check source permissions where applicable, and atomically handle idempotency keys and version conflicts. The gateway alone cannot establish any of those properties; it must not be mounted with a backend that lacks them. The host must also implement request timeouts, authentication discovery, protected error/log handling, and exact origin and deployment controls. This module does not implement an OAuth authorization server, consent UI, PKCE, real member registration, durable receipts, or a provider connector.

## Offline evidence and recovery

With the Node version from `.nvmrc` and installed dependencies, run:

```powershell
node --test test\mcp-task-gateway.test.js test\mcp-granted-read.test.js test\integrations\mcp-shared-task-pilot.test.js
```

The integration test drives the actual JWT resource boundary and gateway with ephemeral keys and fictional identities. Its **test-only** disposable file-backed SQLite store persists tasks, assignments, draft proposals and receipts. Member identities, client connections and current client/task consent remain in-memory fixtures; reopening SQLite reuses those fixtures and does not prove that consent or revocations survive a process restart. It is not a production schema or reusable Hub write backend. A second separately authenticated assigned client reads the saved sources, author, client, audience and version after the database is closed and reopened. Authorization and consent are checked before receipt replay as well as ordinary reads.

The fixture transaction stores a draft and immutable receipt together. Its key is scoped to member, operation and audience; canonical comparison includes task, expected version and the complete sourced result. Identical retries return the original receipt, altered retries conflict, and stale writes cannot replace a newer proposal. Separate SQLite worker connections exercise competing writes and same-key retries: the first pauses after its task update, and the second must observe `SQLITE_BUSY` before the first is released to commit. The second then retries against the committed state. This is local SQLite evidence, not proof of Workers/D1 consistency.

Clients must retain the draft and original request key until they have reconciled the response. Provider denial or a rolled-back storage failure leaves that draft available for review and same-key recovery. If a response is lost after commit, replay the identical request with the original key, then read the current authorized task; never generate a fresh key blindly. Refresh after a version conflict and review a revised draft before submitting it with a new key. Current revocation still denies a previously successful receipt. Real receipt retention, expiry, capacity and a consumer-client draft recovery experience remain host responsibilities; the tests do not deliver that UI.

The gateway sanitizes backend exceptions as `Task operation unavailable` and authorization exceptions as `Authorization unavailable`; it does not report a successful save on failure. Review the OAuth authorization-server integration, backend authorization, current provider behavior and exact costs before proposing a separately approved live synthetic trial. No real account compatibility or live family access is established by these tests.

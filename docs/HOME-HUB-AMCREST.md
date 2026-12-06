# AI Home Hub: Secure local Amcrest integration

**Issue:** [#88](https://github.com/Jamula/FamilyHub/issues/88) · **Status:** unmounted, default-off local adapter boundary with synthetic tests (**not** connected to live household cameras or activated in production) · **Cost:** $0 additional spending.

## Scope and boundaries

`src/home-hub/amcrest.js` defines a provider-neutral, privacy-preserving, default-off local integration boundary (`createAmcrestLocalHub`) for authorized Amcrest cameras accessed strictly over local household networks via Home Assistant, ONVIF, RTSP, or local HTTP adapters.

This module is **unmounted and disabled by default** (`enabled: false`). The production Worker does not import, route, or invoke it. No camera endpoint, stream, snapshot, recording, credential, public route, or AI media access is provisioned or activated by this code.

## Model and firmware compatibility notes (official/primary evidence)

| Observation | Official / primary source | Operational impact |
| --- | --- | --- |
| Home Assistant's Amcrest integration exposes camera, binary sensor, and sensor entities over local camera interfaces | [Home Assistant — Amcrest integration](https://www.home-assistant.io/integrations/amcrest/) (checked 2026-11-23 in #88) | Prefer a local Home Assistant bridge for unified status and motion/binary sensor events where supported by the exact device firmware |
| Newer Amcrest camera firmware no longer supports high-definition MJPEG streams; RTSP is the supported alternative | [Home Assistant — Amcrest integration](https://www.home-assistant.io/integrations/amcrest/) (checked 2026-11-23 in #88) | `mjpegSupported` defaults to `false`; `openLiveStream` defaults to `rtsp` (then `onvif`) and rejects `mjpeg` unless explicitly verified and enabled for that exact model/firmware |
| Home Assistant's ONVIF integration supports cameras that implement the required ONVIF profiles/traits locally | [Home Assistant — ONVIF integration](https://www.home-assistant.io/integrations/onvif/) (checked 2026-11-23 in #88) | Viable vendor-neutral fallback when exact model/firmware ONVIF profile support (e.g., Profile S/T and pull-point events) is verified on-device |

**Unverified live hardware notice:** Model/firmware compatibility **cannot be inferred from vendor branding**. Before connecting any physical camera, complete a non-invasive local inventory recording each camera's exact model number, current firmware build, supported local protocols (`home-assistant`, `onvif`, `rtsp`, `http-local`), and verified capabilities.

## Separate capabilities and authorization model

Every device operation is gated by **four separate capabilities** rather than an all-or-nothing camera permission:

1. `status` — device online/offline state, model/firmware metadata, and status freshness (`fresh` vs `stale`).
2. `events` — sanitized motion/alarm event metadata (`eventId`, `type`, `occurredAt`, `zone`, freshness) with stale-event filtering and per-member deduplication.
3. `snapshot` — local-only still image handle (`mediaId`, `contentType`, `byteLength`, `capturedAt`), with `localOnly: true` and `aiTransferPermitted: false`.
4. `live_stream` — local-only live stream session handle (`streamId`, `protocol`, `expiresAt`), preferring `rtsp`/`onvif` over deprecated `mjpeg`, with `localOnly: true` and `aiTransferPermitted: false`.

### Default-deny enforcement order

Every operation resolves and enforces, in order:

1. **Disabled-by-default check** — when `enabled !== true`, returns `integration_disabled` without calling any resolver, transport, or audit callback.
2. **Verified member resolution** — calls the host's `resolveMember(session)`. Unverified or unknown callers are denied before inspecting devices.
3. **Hard room isolation** (`allowCameraRoom`) — mirrors Family Hub room boundaries (`family`: owner/parent/child; `parents`: owner/parent; `owner`: owner only). Children can never access `parents` or `owner` cameras even if an external policy callback is misconfigured.
4. **Per-member & per-capability authorization** — calls `authorizeAccess({ member, deviceId, room, capability })` and denies unless it returns strict `true`.
5. **Owner-approved device access** — calls `verifyDeviceApproval({ deviceId, capability, memberId })` on every call; revoking owner approval immediately denies access and hides the device from `listDevices`.
6. **Declared capability & protocol check** — rejects unsupported capabilities (`unsupported_capability`) or unsupported stream protocols such as deprecated MJPEG (`unsupported_protocol`) before invoking the local transport.

## Local-only networking and AI media privacy

- **Local-only endpoint validation (`validateLocalEndpoint`):**
  - Accepts only RFC 1918 private IPv4 (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), loopback (`127.0.0.0/8`, `::1`, `localhost`), link-local (`169.254.0.0/16`, `fe80::/10`), IPv6 ULA (`fc00::/7`), or local DNS suffixes (`.local`, `.lan`, `.home.arpa`).
  - Rejects public IPs, CGNAT (`100.64.0.0/10`), multicast, `0.0.0.0/8`, public/cloud hostnames, IPv4-mapped IPv6 (`::ffff:...`), octal/leading-zero IPv4 tricks on `rtsp://`, embedded credentials (`user:pass@host`), query strings, fragments, and mismatched URI schemes.
  - Enforced both at device registration time and on any `localUrl`/`url` returned by snapshot or live-stream transports.
  - Raw camera URLs, IP addresses, ports, and credentials are **never** returned in caller responses or emitted to audit logs.
- **No automatic AI media access:**
  - `captureSnapshot` and `openLiveStream` always keep media local (`localOnly: true`, `aiTransferPermitted: false`) and immediately reject `exportToAi: true` with `ai_media_consent_required`.
  - `authorizeAiMediaExport` is disabled unless an explicit `verifyAiMediaConsent` host callback is configured. It forbids standing consent (`standing_consent_forbidden`), requires bounded short-lived per-use details (`consentId`, `mediaId`, `provider`, `purpose`, `expiresAt <= now + maxAiConsentTtlMs`), burns `consentId` atomically before verification to prevent sequential or concurrent replay (`consent_replayed`), retains unexpired spent IDs without eviction while failing closed (`consent_capacity_exceeded`) if replay storage is full, and rechecks `expiresAt` after verification (`consent_expired`) while keeping late-expiring IDs burned.

## Setup prerequisites (not yet executed)

Before any future live rollout (requiring separate explicit owner approval):

1. **Device inventory:** Record exact Amcrest model(s), firmware versions, room assignments (`family`, `parents`, or `owner`), and verified local protocols (confirming RTSP/ONVIF vs MJPEG support on each camera).
2. **Local-only network boundary:** Keep cameras on a local LAN/VLAN with no port forwarding, no public IP exposure, and no public Cloudflare Worker routes to camera endpoints. Store local bridge credentials solely in local host secret storage—never in URLs, source code, or client bundles.
3. **Host integration:** Wire a reviewed local host transport (preferring local Home Assistant or ONVIF), verified Cloudflare Access / Hub member resolution, explicit per-member capability policy, durable owner device-approval state, and privacy-safe audit sink.
4. **Live non-sensitive validation:** Run owner-approved local discovery/status checks on one non-sensitive camera first; keep live streams and snapshots disabled until status and event freshness are verified.

## Recovery and failure behavior

- **Camera offline (`device_offline`):** When a local bridge explicitly reports `online: false`, the adapter fails cleanly without hammering the bridge with retries and records an `offline` audit event.
- **Transient local network fault or timeout (`device_unavailable`, `device_timeout`):** Read operations (`status`, `events`, `snapshot`) perform bounded retries (`maxRetries`, capped at 3) with per-attempt `timeoutMs` and `AbortSignal` cancellation (`aborted`). Live stream session creation does not blindly retry.
- **Stale status and stale events:** Status responses older than `maxStatusAgeMs` are flagged `stale: true, freshness: 'stale'`. Events older than `maxEventAgeMs` are excluded from active `events` and reported via `staleCount` (or `staleEvents` only when `includeStale: true`). Malformed or future-skewed events are dropped (`droppedCount`).
- **Event and retry deduplication:** Duplicate events within a poll or across repeated polls by the same member within `dedupeWindowMs` are deduplicated (`deduplicatedCount`) without suppressing alerts for other authorized family members. Concurrent or retried calls sharing a `requestId` coalesce/deduplicate after re-verifying current authorization and owner approval.
- **Audit sink failure:** Audit callbacks are isolated and fail-safe; a throwing or rejecting audit sink never aborts, modifies, or repeats a camera operation.
- **Revocation / emergency stop:** Setting `enabled: false` (default) or returning `false` from `verifyDeviceApproval` immediately halts all camera access without modifying camera hardware.

## Explicit limits

- No live Amcrest camera, Home Assistant instance, ONVIF service, RTSP stream, or household account has been connected or tested.
- Automated tests in `test/home-hub-amcrest.test.js` use synthetic fixtures and mocked transports only; they prove authorization, local-only validation, stale-event handling, deduplication, retry/timeout/cancellation, and AI consent boundaries, not physical camera firmware behavior.
- In-memory deduplication (`seenEventsByDevice`, `requestCache`) and `usedConsentIds` replay protection are single-process and bounded; a multi-instance host must back replay protection and owner approvals with durable storage before activation.
- Do not close issue #88 as live-accepted until exact household camera models/firmware are inventoried and owner-approved local acceptance checks pass.

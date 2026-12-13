# AI Home Hub: Secure local Amcrest integration

**Issue:** [#88](https://github.com/Jamula/FamilyHub/issues/88) · **Status:** unmounted, default-off local adapter boundary with synthetic tests (**not** connected to live household cameras or activated in production) · **Cost:** $0 additional spending.

## Scope and boundaries

`src/home-hub/amcrest.js` defines a provider-neutral, privacy-preserving, default-off local integration boundary (`createAmcrestLocalHub`) for authorized Amcrest cameras accessed strictly over local household networks via Home Assistant, ONVIF, RTSP, or local HTTP adapters.

This module is **unmounted and disabled by default** (`enabled: false`). The production Worker does not import, route, or invoke it. No camera endpoint, stream, snapshot, recording, credential, public route, or AI media access is provisioned or activated by this code.

The boundary and its synthetic tests were merged in [PR #124](https://github.com/Jamula/FamilyHub/pull/124). It requires an injected local transport: it does **not** implement Home Assistant HTTP calls, ONVIF network discovery, RTSP playback, or a local host service. `listDevices` lists authorized configured devices, not discovered or reachable cameras.

The next readiness target is **read-only status and motion/event metadata**. Snapshots, live streams, controls, recordings, and AI media export are outside that target; existing optional methods are unchanged and are not enabled by this documentation.

## Model and firmware compatibility notes (official/primary evidence)

The following integration-level sources were checked on 2026-12-12. None verifies a household camera's compatibility.

| Observation | Official / primary source | Operational impact |
| --- | --- | --- |
| Home Assistant's Amcrest integration exposes camera, binary sensor, and sensor entities over local camera interfaces | [Home Assistant — Amcrest integration](https://www.home-assistant.io/integrations/amcrest/) | Prefer a future local Home Assistant bridge for status and motion/binary sensor events where supported by the exact device firmware. Streaming event sensors are preferred; polled alternatives exist for firmware that does not implement streaming correctly |
| Newer Amcrest camera firmware may not support high-definition MJPEG; lower-resolution MJPEG or snapshot-based streaming may still work, and RTSP is recommended when MJPEG is incompatible | [Home Assistant — Amcrest integration](https://www.home-assistant.io/integrations/amcrest/) | Do not infer that all MJPEG is unsupported. The boundary defaults `mjpegSupported` to `false` and requires explicit model/firmware verification before declaring MJPEG support. Media is outside the next readiness target |
| Home Assistant documents ONVIF Profile S devices and creates camera entities for compatible H.264 profiles; supported event topics depend on the device's PullPoint or webhook implementation | [Home Assistant — ONVIF integration](https://www.home-assistant.io/integrations/onvif/) | Compatibility-gated alternative to the Amcrest integration. Do not infer Profile T or event support from branding. ONVIF is a device protocol/profile boundary; RTSP is a stream transport, not proof of ONVIF discovery or motion-event support |
| Home Assistant requires 2026.12.2 or later for its current critical security update | [Home Assistant — critical security update](https://www.home-assistant.io/blog/2026/12/11/critical-security-update-in-home-assistant-2026-12-2/) | For trials that use Home Assistant, verify a patched installed version before the separately approved trial. This prerequisite does not apply to direct ONVIF, RTSP, or `http-local` trials that do not use Home Assistant, and does not authorize an upgrade, remote-access change, or connection |

**Unverified live hardware notice:** Model/firmware compatibility **cannot be inferred from vendor branding**. Before connecting any physical camera, complete a non-invasive local inventory recording each camera's exact model number, current firmware build, supported local protocols (`home-assistant`, `onvif`, `rtsp`, `http-local`), and verified capabilities.

### Non-sensitive inventory template

| Field | Current evidence / value needed |
| --- | --- |
| Synthetic camera alias | `camera-example`; replace only with a synthetic alias, not a serial number, device identifier, or household location |
| Exact model and firmware build | **Unknown**; obtain non-sensitive owner-supplied values, not assumptions from test fixture strings |
| Installed Home Assistant version (if used) | **Unknown**; confirm the current security prerequisite above for trials that use Home Assistant; otherwise record **Not applicable** |
| Verified local protocol and applicable profile | **Unknown**; distinguish Amcrest local HTTP, ONVIF Profile S, and RTSP |
| Read-only online/status capability | **Unverified** on household hardware |
| Motion/event capability and delivery mode | **Unverified**; record supported topics and streaming, polling, PullPoint, or webhook behavior |
| Evidence reference | **Missing**; official model manual or an owner-approved, sanitized device-specific observation |
| Verification state | **Not connected; no live acceptance performed** |

Keep camera URLs, IP addresses, serial numbers, account identifiers, credentials, media, and private diagnostic exports out of this public guide. Room assignments and per-member grants belong in separately approved private host configuration, not the public inventory. The models, firmware, and capabilities in `test/home-hub-amcrest.test.js` are synthetic contract fixtures, not a household inventory or compatibility certification.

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
  - URL syntax validation alone does not enforce DNS resolution, redirects, or socket egress. A future local transport must validate resolved addresses, reject redirects outside its reviewed destination policy, and restrict connections to approved local devices/bridge services. Local-looking DNS names are not proof of local routing.
- **No automatic AI media access:**
  - `captureSnapshot` and `openLiveStream` always keep media local (`localOnly: true`, `aiTransferPermitted: false`) and immediately reject `exportToAi: true` with `ai_media_consent_required`.
  - `authorizeAiMediaExport` is disabled unless an explicit `verifyAiMediaConsent` host callback is configured. It forbids standing consent (`standing_consent_forbidden`), requires bounded short-lived per-use details (`consentId`, `mediaId`, `provider`, `purpose`, `expiresAt <= now + maxAiConsentTtlMs`), burns `consentId` atomically before verification to prevent sequential or concurrent replay (`consent_replayed`), retains unexpired spent IDs without eviction while failing closed (`consent_capacity_exceeded`) if replay storage is full, and rechecks `expiresAt` after verification (`consent_expired`) while keeping late-expiring IDs burned.

## Setup prerequisites (not yet executed)

Before any future live rollout (requiring separate explicit owner approval):

1. **Device inventory:** Record exact Amcrest model(s), firmware versions, room assignments (`family`, `parents`, or `owner`), and verified local protocols (confirming RTSP/ONVIF vs MJPEG support on each camera).
2. **Local-only network boundary:** Keep cameras on a local LAN/VLAN with no port forwarding, no public IP exposure, and no public Cloudflare Worker routes to camera endpoints. Store local bridge credentials solely in local host secret storage—never in URLs, source code, or client bundles.
3. **Host integration:** In a separately approved implementation, provide a reviewed local host transport (preferring local Home Assistant or compatibility-gated ONVIF), trusted Hub member resolution, explicit per-member/room/capability policy, durable owner device-approval state, and a privacy-safe audit sink. Never trust caller-supplied roles or substitute an owner's identity for another member. Cloudflare Access alone does not authorize device operations or provide Worker-to-LAN connectivity.
4. **Readiness and live validation:** Verify model/firmware evidence and, if the trial uses Home Assistant, its patched installed version before a separately owner-approved local discovery/status trial on one non-sensitive camera. Direct ONVIF, RTSP, or `http-local` trials that do not use Home Assistant do not require a Home Assistant version check. Then verify motion/event freshness and unavailable-device behavior. Keep live streams, snapshots, controls, recordings, and AI media access outside this status/events trial.
5. **State and host lifecycle:** Before any multi-process or restart-sensitive activation, provide reviewed durable replay/approval handling. Reconstruct or replace the hub with `enabled: false` to disable it; the module exposes no mutable runtime kill-switch API. Do not treat in-memory caches as durable operational protection.

## Recovery and failure behavior

- **Camera offline (`device_offline`):** When a local bridge explicitly reports `online: false`, the adapter fails cleanly without hammering the bridge with retries and records an `offline` audit event.
- **Transient local network fault or timeout (`device_unavailable`, `device_timeout`):** Read operations (`status`, `events`, `snapshot`) perform bounded retries (`maxRetries`, capped at 3) with per-attempt `timeoutMs` and `AbortSignal` cancellation (`aborted`). Live stream session creation does not blindly retry.
- **Stale status and stale events:** Status responses older than `maxStatusAgeMs` are flagged `stale: true, freshness: 'stale'`. Events older than `maxEventAgeMs` are excluded from active `events` and reported via `staleCount` (or `staleEvents` only when `includeStale: true`). Malformed or future-skewed events are dropped (`droppedCount`).
- **Event and retry deduplication:** Duplicate events within a poll or across repeated polls by the same member within `dedupeWindowMs` are deduplicated (`deduplicatedCount`) without suppressing alerts for other authorized family members. Concurrent or retried calls sharing a `requestId` coalesce/deduplicate after re-verifying current authorization and owner approval.
- **Audit sink failure:** Audit callbacks are isolated and fail-safe; a throwing or rejecting audit sink never aborts, modifies, or repeats a camera operation.
- **Revocation / emergency stop:** Returning `false` from `verifyDeviceApproval` denies subsequent authorization checks, including retries and result delivery. To disable the hub, replace the configured instance with one constructed using `enabled: false` (default). The flag is not mutable, and neither revocation nor replacement retroactively cancels an already-started transport operation or closes a media session. A future host must own cancellation and session cleanup without changing camera hardware.

### Status/events-only recovery checklist (future approved trial)

| Condition | Required recovery and proof |
| --- | --- |
| Local bridge unavailable or timed out | Stop after bounded retries, retain the sanitized failure outcome, and have the owner inspect local bridge health. Do not add a cloud fallback or public endpoint; verify one read-only status call after recovery |
| Camera explicitly offline | Report offline rather than a successful fresh observation; avoid additional retries for an explicit offline response. Recheck only through the approved local host after the owner restores availability |
| Stale status or motion/event observations | Preserve observation timestamps and stale indicators; do not report stale events as current motion. Check local clock and event delivery health without collecting media or raw private logs |
| Unsupported motion/event delivery | Report the unsupported capability. Confirm device-specific official evidence before selecting a documented polled fallback; do not infer support or implement uncontrolled polling |
| Member grant or owner approval revoked | Deny device access and hide unapproved devices from configured-device listing. Verify denial using synthetic identities before any approved trial; reapproval remains a separate owner decision |
| Authentication or local secret setup required | Stop and let the owner use the local host's approved secret mechanism. Never request secrets through chat, issues, source files, or client bundles |

## Explicit limits

- No live Amcrest camera, Home Assistant instance, ONVIF service, RTSP stream, or household account has been connected or tested.
- Exact household model/firmware, status/event compatibility, local host implementation, and operational approval remain missing. This documentation update changes no runtime code, configuration, dependencies, versions, or deployment.
- Automated tests in `test/home-hub-amcrest.test.js` use synthetic fixtures and mocked transports only; they prove authorization, local-only validation, stale-event handling, deduplication, retry/timeout/cancellation, and AI consent boundaries, not physical camera firmware behavior.
- In-memory deduplication (`seenEventsByDevice`, `requestCache`) and `usedConsentIds` replay protection are single-process and bounded; a multi-instance host must back replay protection and owner approvals with durable storage before activation.
- Do not close issue #88 as live-accepted until exact household camera models/firmware are inventoried and owner-approved local acceptance checks pass.

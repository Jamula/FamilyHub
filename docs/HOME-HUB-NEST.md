# AI Home Hub: Google Nest, Google Home, and Optional Alexa Bridge

**Issue:** [#51](https://github.com/Jamula/FamilyHub/issues/51) · **Status:** unmounted, default-off adapter and feasibility specification (**no** live account linking, Device Access registration, payment, credential collection, public endpoint, or production activation performed) · **Primary sources rechecked:** 2026-12-12.

## Purpose and boundaries

This document records primary-source capability/limitation evidence, account and cost prerequisites, security/privacy boundaries, setup gates, and recovery steps for the Nest / Google Home slice of Family Hub and an optional Alexa bridge via Home Assistant. Smart-home work is optional and does **not** block core Family Hub AI coordination or software-factory goals.

The companion module [`src/home-hub/nest.js`](../src/home-hub/nest.js) is **unmounted and disabled by default** (`enabled: false`, `alexaBridgeEnabled: false`). It is verified only with synthetic fixtures in [`test/home-hub-nest.test.js`](../test/home-hub-nest.test.js). Automated tests do not establish live device compatibility, account eligibility, or real-device acceptance.

## Primary-source capability and limitation evidence

### Google Nest / Google Home (Device Access & Smart Device Management API)

| Requirement / Capability | Primary-source evidence | Verified limitation or open question |
| --- | --- | --- |
| Account eligibility & one-time fee | [Google Device Access Registration](https://developers.google.com/nest/device-access/registration) | Requires a **consumer (non-Workspace) Google account**, acceptance of API/Sandbox terms, and a **non-refundable US$5 one-time registration fee**. The Google account tied to a Device Access project **cannot be changed later**. No registration or payment has been performed. |
| OAuth & API setup | [Google SDM API Get Started](https://developers.google.com/nest/device-access/get-started) | Requires a Google Cloud project, OAuth 2.0 credentials, SDM API enablement, Partner Connections Manager user consent, and (for push events) a Google Cloud Pub/Sub subscription. |
| Supported Nest device classes & available traits | [SDM Supported Devices](https://developers.google.com/nest/device-access/supported-devices), [Thermostat guide](https://developers.google.com/nest/device-access/api/thermostat), [CameraLiveStream](https://developers.google.com/nest/device-access/traits/device/camera-live-stream) | Supported thermostats share API functionality; installed-system capabilities and actual returned traits/modes determine availability. Cameras depend on model **and app migration state**; check `supportedProtocols` dynamically, never infer transport from a model name. Exact owner models, firmware, migration state, and available traits remain **unverified**. |
| Home Assistant Nest integration | [Home Assistant Nest Integration](https://www.home-assistant.io/integrations/nest/) | Uses the same official Google Device Access / SDM API and therefore inherits the same consumer-account requirement, $5 fee, OAuth setup, and model-specific trait limits. |

#### Provider capability matrix (not an owner device inventory)

The [Google supported-device list](https://developers.google.com/nest/device-access/supported-devices) and linked device guides are the source of truth. This matrix does not assert that any of these devices is installed or accepted by the owner.

| Model / state | Documented capabilities and limitations |
| --- | --- |
| Supported Nest thermostats, including Learning Thermostat (3rd/4th gen), Thermostat E and Nest Thermostat (2020) | Ambient temperature/humidity, connectivity, thermostat mode/HVAC/Eco/setpoints and fan where returned. A missing trait is unavailable, not a feature to infer from the generation. Setpoints require the corresponding active mode and cannot be changed in manual Eco. |
| Learning Thermostat (1st/2nd gen); standalone temperature sensors | First/second-generation support ended October 25, 2025; temperature sensors are not supported by SDM. Do not equate any separate Home Assistant sensor path with SDM support. |
| Legacy Nest Cam Indoor/Outdoor/IQ, legacy Nest Doorbell, Nest Hub Max, still in Nest app | RTSP and event snapshots; motion/person/sound and doorbell chime as applicable to the exact device guide. |
| Those legacy cameras/displays/doorbells after migration to Google Home | WebRTC only; no `GenerateImage` event snapshots or `CameraSound` events. Google documents automatic migration when the Nest app retires January 25, 2027; recheck before setup. |
| Nest Cam (indoor, wired), Cam (outdoor or indoor, battery), Cam with floodlight | WebRTC; motion/person events. Do not infer `CameraEventImage` support. |
| Nest Doorbell (battery) and Nest Doorbell (wired) | WebRTC and documented clip previews; consult the exact guide for events. Clip previews are not `CameraEventImage` snapshots. This adapter does not implement a `CameraClipPreview` capability. |
| Dropcam/Dropcam Pro | Unsupported; support ended April 8, 2024. |

Synthetic fixtures deliberately exercise selected and adversarial trait combinations. The battery-camera fixture with `CameraEventImage` and the thermostat fixture lacking fan are contract-test data, **not** model compatibility evidence.

#### Supported provider-neutral traits and bounded controls in `src/home-hub/nest.js`

- **Read-only non-sensitive status traits**: `info` (`customName`), `connectivity` (`ONLINE` / `OFFLINE`), `temperature`, `humidity`, `thermostat_mode`, `thermostat_hvac`, `thermostat_eco`, `thermostat_setpoint`, and `fan`.
- **Bounded, approval-gated controls**:
  - `thermostat.set_mode` (`HEAT`, `COOL`, `HEATCOOL`, `OFF`)
  - `thermostat.set_heat` (10–30 °C)
  - `thermostat.set_cool` (15–32 °C)
  - `thermostat.set_range` (10–30 °C heat, 15–32 °C cool, minimum 1 °C deadband)
  - `thermostat.set_eco` (`OFF`, `MANUAL_ECO`)
  - `fan.set_timer` (`OFF`, or `ON` for 60–43,200 seconds)
- **Camera metadata traits** (`camera_live_stream`, `camera_event_image`, `camera_motion`, `camera_person`, `camera_sound`, `doorbell_chime`): status reads and event ingestion **redact** all stream URLs, RTSP/WebRTC endpoints, SDP offers, tokens, and image bytes.

#### Unsupported or excluded Nest / Google Home features

- **Nest Protect** (smoke/CO detectors) and **Nest x Yale Lock** are not exposed by the official SDM API.
- **Google Home Routines**, Nest Wifi, non-camera Nest speakers/displays, and arbitrary third-party "Works with Google" devices are not exposed via SDM API.
- **Unconsented camera access, recording export, credential inspection, and destructive device management** are explicitly excluded by Family Hub policy and blocked in code.

### Optional Alexa voice / routine bridge (feasibility-only)

Documented support is **not** a working account integration. No Home Assistant instance, Amazon Developer account, AWS Lambda function, or Nabu Casa subscription has been created.

| Path | Primary-source evidence | Prerequisites, limitations, and costs |
| --- | --- | --- |
| Home Assistant Cloud (Nabu Casa) | [Home Assistant Alexa Smart Home](https://www.home-assistant.io/integrations/alexa.smart_home/) | Simplest managed Alexa bridge, but requires an **ongoing paid Nabu Casa subscription**. Not authorized under the $0 budget without explicit owner approval. |
| Self-hosted Alexa Smart Home Skill | [Home Assistant Alexa Smart Home](https://www.home-assistant.io/integrations/alexa.smart_home/) | Requires an Amazon Developer account, an AWS account/Lambda function (subject to AWS free-tier limits or metered charges), and an externally reachable HTTPS endpoint with valid TLS. Exposing a home LAN endpoint increases attack surface and requires separate security review. |
| Routine triggers vs. speaker announcements | [Home Assistant Alexa Smart Home](https://www.home-assistant.io/integrations/alexa.smart_home/#binary-sensor) | Contact/motion binary sensors and supported button/input-button events can trigger routines with **proactive events enabled**. Voice activation of scripts/scenes is a different direction of control. Documented doorbell/presence notifications are not arbitrary text-to-speech. No general routine-ID invocation or arbitrary announcement service is implemented or verified here. |

`alexa.trigger_routine` and `alexa.announce` are existing provider-contract placeholders, not official Alexa API bindings or proven transports. Keep `alexaBridgeEnabled: false`; no Alexa implementation or live announcement test is part of this hardening pass. Unofficial cookie-scraping add-ons are excluded. Both Home Assistant integration pages currently carry a security notice requiring 2026.12.2 or later; verify the current supported, patched host before any separately approved setup.

#### Bridge decision remains deferred

| Candidate | Trade-off and prerequisite |
| --- | --- |
| Direct SDM through a private authenticated host | Fewer intermediary services, but the host must implement OAuth/token lifecycle, provider translation, authenticated Pub/Sub delivery, private device resolution, and durable storage. The existing adapter is only the policy/behavior contract, not that transport. |
| Nest through an existing Home Assistant host | Reuses HA's official SDM/Pub/Sub integration; still cloud-dependent for Nest, with the same registration/account restrictions. Requires a maintained private host, scoped authentication, explicit entity selection, and a reviewed mapping to this contract. No HA transport is implemented here. |
| Optional Alexa via either HA path above | Separate account linking, outward disclosure of selected entities, and managed subscription or AWS/public-HTTPS requirements. Exposing entities must not bypass Family Hub's per-action approval boundary; leave controls unexposed unless a separately reviewed bridge enforces it. |

## Security, privacy, and authorization design

`src/home-hub/nest.js` implements an unmounted, provider-neutral adapter factory (`createHomeHubNestAdapter`) with the following invariants:

1. **Default-off**: `enabled` defaults to `false` and `alexaBridgeEnabled` defaults to `false`. When disabled, all operations fail closed with `code: 'disabled'` without invoking authentication, authorization, provider calls, storage, or auditing.
2. **Host-verified authentication**: Every user-facing operation resolves the caller through host-supplied `authenticate(session)`. Caller-supplied roles, room names, or AI flags are never trusted.
3. **Default-deny per-member and room/device authorization**:
   - Baseline room isolation prevents `child` members from accessing `parents` or `private` rooms even if a host policy callback is misconfigured.
   - Every read, control, and media request additionally requires host-supplied `authorizeDevice(...)` to return strictly `true` (default-deny on false, non-boolean, or error).
4. **Explicit approval for every control**: `executeControl` validates parameters against strict allowlists, checks available `supportedTraits` and provider match, and requires host-supplied `verifyApproval(...)` to verify an explicit approval bound to the exact `{ member, device, command, params, requestId }`. After asynchronous approval/storage waits and before each provider dispatch (including safe pre-dispatch retries), it rechecks the same authenticated identity/role/AI flag, device policy, and approval; membership and policy are also checked again after approval verification. These verifiers must support repeated non-consuming checks; approval verification is not a one-shot approval-consumption API. Revocation or verifier failure denies dispatch and releases the unexecuted claim where storage permits.
5. **Camera privacy and AI per-use consent boundary**:
   - Normal device listings, status reads, event ingestion, error responses, and audit logs never include stream URLs, RTSP/WebRTC endpoints, SDP payloads, OAuth tokens, credentials, or image/video bytes.
   - `requestCameraMedia` blocks any AI actor (`member.isAi === true`) or `purpose: 'ai_analysis'` request unless an unexpired, device-and-media-bound, **single-use** consent token is verified by `verifyMediaConsent(...)` and atomically consumed before calling the provider. AI actors cannot bypass this gate by requesting `purpose: 'member_view'`.
6. **Idempotency, concurrency, retries, timeouts, and cancellation**:
   - Control calls require a `requestId`. Duplicate calls with identical parameters replay the stored or in-flight receipt without double-dispatching; reusing a `requestId` with different parameters fails with `idempotency_conflict`.
   - Read-only calls perform bounded retries on transient retryable errors (`429`, `503`, timeouts). Mutating controls retry **only** on explicit pre-dispatch retryable rejections (`executed: false`); timeouts or mid-flight failures record `uncertain_outcome` and never auto-resend.
   - All provider calls enforce bounded `timeoutMs` and honor caller `AbortSignal` cancellation.
7. **Stale and duplicate event rejection**: `ingestEvent` (to be called only after the host verifies Pub/Sub OIDC tokens or local HA auth) rejects unsupported traits, events older than `maxEventAgeMs`, future-skewed timestamps, duplicate `eventId`s, and out-of-order timestamps older than or equal to the per-`(deviceId, trait)` watermark.
8. **Auditable actions without secrets or media**: Optional `audit(record)` receives only allowlisted metadata (`timestamp`, `operation`, `outcome`, `code`, `memberId`, `role`, `isAi`, `provider`, `deviceId`, `room`, `command`, `requestId`, `replayed`) and is fail-safe so audit failures never alter or repeat a device operation.
9. **Confirmed connectivity only**: A returned `ONLINE` connectivity trait, or explicit host `online: true` when no connectivity trait is returned, is required. Explicit offline or an unknown connectivity trait overrides a positive host flag. Missing/unknown connectivity receives stale/offline recovery output and never permits control or media dispatch. A status observation is not a guarantee of later reachability.

These are adapter boundaries, not distributed transactions with a provider. Host authorization must consult current private membership/device policy; the adapter cannot atomically lock remote policy and a physical command. No command already sent can be recalled by a later revocation. Returned device snapshots must come from a trusted host mapping, not caller-supplied room/device claims.

#### Durable host requirements before activation

The default bounded store is **process-local synthetic/prototype storage**, not production durability. A live host must supply shared atomic `claimControl`, fingerprint-checked `releaseControl`, and persisted executed/uncertain receipts; atomic single-use consent consumption through its expiry; and atomic event-ID deduplication plus device/trait watermarks. Never discard an in-progress or uncertain claim just to free capacity. Reconcile uncertain outcomes read-only; do not turn storage failure or restart into automatic resend. A production audit sink and private, stable aliases also require host wiring; optional fail-safe auditing alone does not establish a durable audit trail.

`ingestEvent` has no authentication middleware or device-inventory resolver. Only a trusted host may call it after verifying Pub/Sub identity/audience/subscription or private HA authentication, resolving a known approved device, and checking that the device actually supports the trait. Its global trait allowlist, age checks and deduplication do not perform those host checks. Do not mount it as a public webhook.

## Costs summary ($0 spent to date)

| Item | Estimated cost | Status |
| --- | --- | --- |
| Code, documentation, and synthetic fixture tests | $0 | Completed in this scope |
| Google Device Access registration | US$5 one-time, non-refundable | **Not paid / not registered** — requires explicit owner approval |
| Google Cloud OAuth + Pub/Sub and host operation | Usage/free-tier eligibility must be checked for the selected account, region and traffic; no guaranteed $0 live operation. Billing alerts are not hard spending caps. | **Not created / not approved** |
| Home Assistant host (existing local machine/Pi) | $0 if reusing existing hardware; hardware cost otherwise | **Not provisioned** |
| Optional Alexa bridge via Nabu Casa | Paid recurring subscription | **Not subscribed / not approved** |
| Optional Alexa bridge via self-hosted AWS Lambda | Free tier / metered AWS usage + TLS domain/host | **Not provisioned / not approved** |

## Setup prerequisites (deferred until owner approval)

No setup step below has been executed. Complete in order only after explicit owner approval:

1. **Owner device inventory**: Record exact Nest device models, generations, firmware versions, assigned rooms (`family`, `parents`, `private`, `exterior`), and which read-only vs. controlled traits are actually wanted.
2. **Fee and account confirmation**: Confirm which consumer (non-Workspace) Google account will permanently own the Device Access project and confirm acceptance of the non-refundable US$5 registration fee.
3. **Bridge decision**: Decide whether to connect directly via a private, authenticated Worker/host backend to Google SDM API or route through a local Home Assistant host, and whether the optional Alexa bridge is needed (and which cost/security model is accepted).
4. **Private credential & storage setup**: Configure OAuth secrets and durable idempotency/event/consent storage outside this public repository; verify Cloudflare Access and per-member room policies.
5. **Owner-approved live synthetic/non-sensitive verification**: Demonstrate read-only status on one non-sensitive device (e.g., thermostat ambient temperature) and, if approved, one reversible non-sensitive control (e.g., temporary setpoint adjustment) before marking live acceptance complete.

#### Inventory checklist (private owner input still needed)

Record model/generation, firmware if available, Nest versus Google Home app and migration state, assigned room, requested status/events/controls, returned traits/modes/protocols, Home Assistant availability/host placement, and selected bridge. Use synthetic aliases in public evidence; keep actual inventory, accounts, identifiers and endpoints private. Do not collect camera media for this checklist. Unknown values stay unknown, never inferred from fixtures.

#### Acceptance state

The offline contract and regression suite do not satisfy exact-model compatibility or live demonstration acceptance. Those checks remain blocked on the inventory, bridge decision, and separate approval of fees/setup and each non-sensitive test. No Nest/HA transport, OAuth linking, event ingress, production storage, account integration, or physical-device outcome is established by this document.

#### Local hardening evidence

On pinned Node 26.12.1, the hardening working tree based on `3f717875642fbdba526cfa5ebe04116ed1fa6597` passed all 19 Nest tests and all 51 combined Nest/Amcrest/Blink-Ring tests. Both added defect regressions failed before the production-code changes. Nest measured coverage was **97.88% lines, 96.30% branches, 96.34% functions**, above the 95%/90% line/branch targets.

Full `npm run ci -- --coverage` was attempted: Windows cannot directly spawn this repository's `npm` subprocess, so a session-local launcher mapped that command to the installed npm CLI without changing repository scripts. With that compatibility launcher, syntax passed and the suite reported **558 passed, 40 failed, 2 skipped**; measured overall coverage was **98.22% lines, 92.18% branches, 96.17% functions**. The same 40 failures reproduced against unchanged committed files: CRLF-sensitive feedback fixtures, Windows npm subprocess fixtures, SQLite cleanup ordering, and unavailable symlink privileges. Coverage from this failing/skipped run is diagnostic, not a green CI result or complete behavioral proof. The two skipped Chromium consent-redirect checks remain unverified.

The separate `npm run build` asset-generation/Worker dry run passed after restoring the locked Windows workerd binary locally (npm had omitted it on ARM64). Generated source placeholders were restored afterward. No repository tooling, dependency manifest/lockfile, runtime bindings, deployment gates, or live services were changed. Full CI remains a merge blocker; no merge or deployment is proposed.

## Recovery runbook

- **Offline device (`code: 'device_offline'`)**:
  - `getDeviceStatus` returns a safe degraded response (`status: 'offline', online: false, stale: true`) with structured recovery steps; `executeControl` and `requestCameraMedia` fail closed without mutating state or burning single-use AI media consent.
  - Recovery: check device power and Wi-Fi in the Google Home app, verify bridge connectivity, run a read-only `getDeviceStatus` check to confirm `online: true`, then submit a fresh control request with explicit approval if still needed.
- **Revoked membership, policy or approval (`unauthenticated`, `forbidden`, `approval_required`)**:
  - No further control dispatch occurs after a failed pre-dispatch recheck, including during retry backoff. Restore access only through the ordinary owner-controlled process; obtain current approval before retrying. Do not automatically retry denials. If claim release fails, leave the claim blocked for host reconciliation rather than bypassing duplicate protection.
- **Uncertain control outcome (`code: 'uncertain_outcome'`)**:
  - Occurs if a provider times out or drops the connection after a control command was dispatched. The adapter persists the uncertain state for that `requestId` and refuses automatic retries.
  - Recovery: call `getDeviceStatus` first to inspect actual device state. Only if the change did not take effect, issue a **new** `requestId` with fresh explicit approval.
- **Stale, out-of-order, or duplicate events (`stale_event`, `duplicate_event`)**:
  - Expected during Pub/Sub redeliveries or after a brief device/bridge disconnect. Rejected safely without reverting newer state; run `getDeviceStatus` to resynchronize current state.
- **OAuth token expiry / revocation or provider outage (`provider_unavailable`, `timeout`)**:
  - Integration fails closed without leaking credentials. Re-authorize via Partner Connections Manager (for SDM) or inspect local Home Assistant health, then re-verify with a read-only status check.
- **Alexa bridge outage (`bridge_disabled` / `provider_unavailable`)**:
  - Nest SDM status and controls remain isolated from the Alexa bridge; disabling `alexaBridgeEnabled` cleanly isolates Alexa failures without affecting Nest devices.

## Not authorized by this change

- No Google account linking, Device Access registration, US$5 payment, Google Cloud OAuth/Pub/Sub provisioning, or credential collection.
- No Home Assistant deployment, Amazon Developer / AWS Lambda setup, Nabu Casa subscription, or public endpoint exposure.
- No mounting of routes in `src/worker.js`, no D1 migrations, no production deployment, and no disclosure of live family devices or camera media.

# AI Home Hub: Google Nest, Google Home, and Optional Alexa Bridge

**Issue:** [#51](https://github.com/Jamula/FamilyHub/issues/51) · **Status:** unmounted, default-off adapter and feasibility specification (**no** live account linking, Device Access registration, payment, credential collection, public endpoint, or production activation performed) · **Reviewed:** 2026-12-06.

## Purpose and boundaries

This document records primary-source capability/limitation evidence, account and cost prerequisites, security/privacy boundaries, setup gates, and recovery steps for the Nest / Google Home slice of Family Hub and an optional Alexa bridge via Home Assistant. Smart-home work is optional and does **not** block core Family Hub AI coordination or software-factory goals.

The companion module [`src/home-hub/nest.js`](../src/home-hub/nest.js) is **unmounted and disabled by default** (`enabled: false`, `alexaBridgeEnabled: false`). It is verified only with synthetic fixtures in [`test/home-hub-nest.test.js`](../test/home-hub-nest.test.js). Automated tests do not establish live device compatibility, account eligibility, or real-device acceptance.

## Primary-source capability and limitation evidence

### Google Nest / Google Home (Device Access & Smart Device Management API)

| Requirement / Capability | Primary-source evidence | Verified limitation or open question |
| --- | --- | --- |
| Account eligibility & one-time fee | [Google Device Access Registration](https://developers.google.com/nest/device-access/registration) | Requires a **consumer (non-Workspace) Google account**, acceptance of API/Sandbox terms, and a **non-refundable US$5 one-time registration fee**. The Google account tied to a Device Access project **cannot be changed later**. No registration or payment has been performed. |
| OAuth & API setup | [Google SDM API Get Started](https://developers.google.com/nest/device-access/get-started) | Requires a Google Cloud project, OAuth 2.0 credentials, SDM API enablement, Partner Connections Manager user consent, and (for push events) a Google Cloud Pub/Sub subscription. |
| Supported Nest device classes & model-specific traits | [SDM Supported Devices](https://developers.google.com/nest/device-access/supported-devices), [SDM Traits](https://developers.google.com/nest/device-access/traits) | Support is strictly **model- and generation-specific** (for example, Learning Thermostat / Thermostat E / Nest Thermostat 2020 expose different trait subsets; older wired Nest Cams use RTSP while newer battery/2nd-gen Nest Cams and Doorbells use WebRTC; `CameraEventImage` depends on model and event type). Exact family Nest models and firmware versions remain **unverified** until inventoried by the owner. |
| Home Assistant Nest integration | [Home Assistant Nest Integration](https://www.home-assistant.io/integrations/nest/) | Uses the same official Google Device Access / SDM API and therefore inherits the same consumer-account requirement, $5 fee, OAuth setup, and model-specific trait limits. |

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
| Routine triggers vs. speaker announcements | [Home Assistant Alexa Smart Home](https://www.home-assistant.io/integrations/alexa.smart_home/) | Exposing explicit Home Assistant helper/script entities to trigger Alexa Routines is officially supported. Unofficial cookie-scraping speaker-announcement add-ons are fragile and **not recommended**; `alexa.announce` in the adapter remains disabled by default (`alexaBridgeEnabled: false`) and only permits an officially supported, owner-approved bridge. |

## Security, privacy, and authorization design

`src/home-hub/nest.js` implements an unmounted, provider-neutral adapter factory (`createHomeHubNestAdapter`) with the following invariants:

1. **Default-off**: `enabled` defaults to `false` and `alexaBridgeEnabled` defaults to `false`. When disabled, all operations fail closed with `code: 'disabled'` without invoking authentication, authorization, provider calls, storage, or auditing.
2. **Host-verified authentication**: Every user-facing operation resolves the caller through host-supplied `authenticate(session)`. Caller-supplied roles, room names, or AI flags are never trusted.
3. **Default-deny per-member and room/device authorization**:
   - Baseline room isolation prevents `child` members from accessing `parents` or `private` rooms even if a host policy callback is misconfigured.
   - Every read, control, and media request additionally requires host-supplied `authorizeDevice(...)` to return strictly `true` (default-deny on false, non-boolean, or error).
4. **Explicit approval for every control**: `executeControl` validates parameters against strict allowlists, checks model-specific `supportedTraits` and provider match, and requires host-supplied `verifyApproval(...)` to verify an explicit approval bound to the exact `{ member, device, command, params, requestId }` before dispatching.
5. **Camera privacy and AI per-use consent boundary**:
   - Normal device listings, status reads, event ingestion, error responses, and audit logs never include stream URLs, RTSP/WebRTC endpoints, SDP payloads, OAuth tokens, credentials, or image/video bytes.
   - `requestCameraMedia` blocks any AI actor (`member.isAi === true`) or `purpose: 'ai_analysis'` request unless an unexpired, device-and-media-bound, **single-use** consent token is verified by `verifyMediaConsent(...)` and atomically consumed before calling the provider. AI actors cannot bypass this gate by requesting `purpose: 'member_view'`.
6. **Idempotency, concurrency, retries, timeouts, and cancellation**:
   - Control calls require a `requestId`. Duplicate calls with identical parameters replay the stored or in-flight receipt without double-dispatching; reusing a `requestId` with different parameters fails with `idempotency_conflict`.
   - Read-only calls perform bounded retries on transient retryable errors (`429`, `503`, timeouts). Mutating controls retry **only** on explicit pre-dispatch retryable rejections (`executed: false`); timeouts or mid-flight failures record `uncertain_outcome` and never auto-resend.
   - All provider calls enforce bounded `timeoutMs` and honor caller `AbortSignal` cancellation.
7. **Stale and duplicate event rejection**: `ingestEvent` (to be called only after the host verifies Pub/Sub OIDC tokens or local HA auth) rejects unsupported traits, events older than `maxEventAgeMs`, future-skewed timestamps, duplicate `eventId`s, and out-of-order timestamps older than or equal to the per-`(deviceId, trait)` watermark.
8. **Auditable actions without secrets or media**: Optional `audit(record)` receives only allowlisted metadata (`timestamp`, `operation`, `outcome`, `code`, `memberId`, `role`, `isAi`, `provider`, `deviceId`, `room`, `command`, `requestId`, `replayed`) and is fail-safe so audit failures never alter or repeat a device operation.

## Costs summary ($0 spent to date)

| Item | Estimated cost | Status |
| --- | --- | --- |
| Code, documentation, and synthetic fixture tests | $0 | Completed in this scope |
| Google Device Access registration | US$5 one-time, non-refundable | **Not paid / not registered** — requires explicit owner approval |
| Google Cloud OAuth + low-volume Pub/Sub | Typically within free tier for small family traffic; billing alerts required | **Not created** |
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

## Recovery runbook

- **Offline device (`code: 'device_offline'`)**:
  - `getDeviceStatus` returns a safe degraded response (`status: 'offline', online: false, stale: true`) with structured recovery steps; `executeControl` and `requestCameraMedia` fail closed without mutating state or burning single-use AI media consent.
  - Recovery: check device power and Wi-Fi in the Google Home app, verify bridge connectivity, run a read-only `getDeviceStatus` check to confirm `online: true`, then submit a fresh control request with explicit approval if still needed.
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

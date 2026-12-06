# AI Home Hub: Blink and Ring integration evaluation and limits

**Issue:** [#89](https://github.com/Jamula/FamilyHub/issues/89) · **Parent scope:** [#51](https://github.com/Jamula/FamilyHub/issues/51) · **Status:** evaluation and default-off unmounted module (`src/home-hub/blink-ring.js`) — **not** mounted, account-linked, registered, or activated in production · **Additional spending:** $0.

## Summary

Blink and Ring are both cloud-dependent camera ecosystems with materially different technical, subscription, and API eligibility limits. Family Hub treats them as optional, default-off, read-only-first integrations with strict per-member and per-room authorization, explicit approval for any device control, secret/media-free auditing, and an explicit per-use consent boundary before any camera media could ever reach an AI provider.

Nothing in this document or module performs vendor registration, paid subscriptions, account linking, credential collection, public camera endpoints, production activation, or AI access to camera media.

## Capability, cost, and eligibility matrix

Exact household device models, Blink Sync Module pairing, and installed Home Assistant version must still be recorded before any live trial. The matrix below documents verified platform constraints as of November 2026.

| Vendor & route | Cloud dependency | Read status & events | Still image / snapshot | Live camera view | Two-way audio | Recording playback | Device control | Cost & eligibility |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **Blink via Home Assistant (`blink`)** | **Yes** — Blink cloud API (`blinkpy`); not local-only even with a Sync Module | Supported (arm/disarm state, motion metadata, battery, temperature, Wi-Fi), **polled**; freshness lags camera updates and aggressive polling drains battery / triggers cloud rate limits | Supported (polled still/thumbnail refresh; subject to camera wake & rate limits) | **Unsupported** — Home Assistant Blink integration explicitly does **not** provide live camera viewing | **Unsupported** | **Not supported in read-only baseline**; cloud clips require Blink Subscription Plan; Sync Module USB storage still depends on Blink cloud for auth/state and depends on exact Blink Mini + Sync Module pairing | Arm/disarm system (`alarm_control_panel` / Sync Module group) only with explicit owner approval | **$0** for Home Assistant integration; optional paid Blink Subscription Plan (Basic/Plus) for cloud clips (**not authorized** by #89). Requires Blink account + 2FA PIN |
| **Blink official vendor API** | **Yes** (Blink cloud) | **Unavailable** — no public self-serve official Blink consumer/developer API | **Unavailable** | **Unavailable** | **Unavailable** | **Unavailable** | **Unavailable** | No self-serve registration or published household API terms; **blocked / ineligible** |
| **Ring via Home Assistant (`ring`, HA 2026.11+)** | **Yes** — Ring cloud API (not a local-only bridge) | Supported via **HA 2026.11 `event` entities** for doorbell ding and motion (deprecated ding/motion `binary_sensor` entities were **removed** in HA 2026.11); battery/Wi-Fi metadata supported | Supported (cloud snapshot; private/gated) | Supported (cloud live-view entity), **without** two-way audio | **Unsupported** in Home Assistant live view | **Subscription-gated** — `last_recording` playback requires an active paid Ring subscription; denied without an active subscription | HA 2026.11+ entities only: **`siren`** entity (replaces deprecated siren switch) and **`number`** entity for volume (replaces volume sensor); requires explicit owner approval | **$0** for HA integration metadata/events/live view where device supports it; **paid Ring subscription required** for recording playback (**not authorized** by #89). Requires Ring account + 2FA |
| **Ring official Partner / Developer API** | **Yes** (Ring cloud OAuth) | Partner-gated; scopes and device compatibility depend on Ring approval | Partner-gated | Partner-gated | Partner-gated | Partner-gated + customer subscription | Partner-gated | Commercial partner eligibility review, OAuth account linking, security review, and commercial terms required; **not self-serve / not authorized** by #89 |

### Pending household device inventory (required before live acceptance)

No live device or account data is stored in this public repository. Before any owner-authorized live trial, record privately (outside public issues/source):

1. Exact **Blink** camera models (for example Blink Mini generation, Outdoor/Indoor models) and exact **Sync Module** pairing (Sync Module 2/XR vs standalone Mini, local USB vs cloud plan).
2. Exact **Ring** device models (doorbell / stick-up / floodlight / chime) and whether each device has an active subscription (if any) or is $0 non-subscribed.
3. Installed **Home Assistant** version (confirming `>= 2026.11` entity schema: `event` for ding/motion, `number` for volume, `siren` for siren).
4. Exact owner-approved room assignment (`family` vs `parents`) and minimum approved capabilities per device (read-only metadata first).

## Cloud dependencies, limitations, and operational risks

- **No local-only guarantee:** Both Home Assistant's `blink` and `ring` integrations rely on vendor cloud services. Cloud outages, upstream API changes, or account 2FA expirations make providers unavailable.
- **Polling freshness and Blink battery impact:** Blink state and thumbnails are polled rather than streamed. Stale polled data must be labeled with observation age (`ageMs`, `freshness: 'stale'`) and never presented as real-time truth. Concurrent status checks coalesce and enforce a minimum poll interval to protect camera batteries and avoid Blink cloud rate-limit lockouts.
- **Home Assistant 2026.11 Ring entity migration:** Deprecated Ring ding/motion sensors, volume sensors, and siren switches were removed in HA 2026.11. The adapter rejects legacy entity domains (`binary_sensor` for ding/motion, `switch` for siren, `sensor` for volume) rather than silently reading dead entities.
- **Subscriptions:** Recording playback on Ring is strictly gated on verified subscription status (`subscriptionActive === true`). The $0 baseline covers only non-sensitive status/event metadata where supported without a paid plan.
- **No public endpoints:** All camera metadata, thumbnails, and future media handles remain behind private authenticated Hub boundaries. Never expose public camera URLs, relay proxies, or vendor tokens in client bundles, logs, or GitHub issues.

## Account recovery and credential hygiene

Credentials are **not** collected or stored by this issue. If an owner-authorized trial is approved later:

1. **Dedicated least-privilege storage:** Keep Home Assistant long-lived tokens and any vendor session tokens exclusively in encrypted runtime secrets outside this repository. Never log tokens, cookies, 2FA codes, or signed media URLs.
2. **2FA / session expiry recovery:** When Blink or Ring expires a cloud session or requires a 2FA PIN/OTP, the adapter fails closed (`provider_unavailable` / `auth_required`) without retry loops that could trigger vendor account lockout. The owner re-authenticates directly in Home Assistant or the official vendor app, never by pasting codes into chat or issues.
3. **Revocation and disconnect:** Revoking the Home Assistant token or disabling the Hub feature flag immediately stops all Hub reads and controls. Disconnecting the Hub does **not** erase recordings or history stored in Blink or Ring cloud accounts; manage retention and deletion directly in the vendor account.
4. **Rate-limit / lockout recovery:** On vendor throttling (`429`) or repeated auth failures, stop polling until the backoff window passes and verify account status in the official app before re-enabling.

## Authorization, control approval, auditing, and AI media boundary

Implemented in `src/home-hub/blink-ring.js` (default-off and unmounted):

1. **Default-off:** `createBlinkRingHub()` defaults to `enabled: false`. When disabled, every method returns `integration_disabled` and invokes zero resolvers, providers, or approval hooks.
2. **Default-deny per-member and per-room authorization:**
   - Verified member identity (`id`, `role`) must come from a trusted host resolver, never from caller-supplied claims.
   - Room access enforces Family Hub room rules (`family`: `owner`/`parent`/`child`; `parents`: `owner`/`parent`) AND verifies the target device belongs to the requested room.
   - An explicit policy resolver must return strict `true` for `(member, room, device, capability)`.
   - The capability must appear in the device's owner-approved `approvedCapabilities` list AND be supported by `CAPABILITY_MATRIX` for that provider/route/device state.
3. **Explicit owner approval for device control:**
   - Control capabilities (`control.arm`, `control.siren`, `control.volume`) require `member.role === 'owner'`, a unique `requestId`, a non-expired approval payload matching the exact target/capability/parameters, and a host `verifyControlApproval` check returning `true`.
   - Control actions never auto-retry on uncertain provider outcomes and deduplicate repeated `requestId` calls (rejecting conflicting payloads for the same `requestId`).
4. **Secret-free, media-free audit trail:**
   - Every allow/deny/failure event can be sent to a fail-safe `audit` sink.
   - Audit payloads strip credential keys (`token`, `secret`, `password`, `authorization`, `cookie`, `apiKey`), media bytes/URLs (`mediaBytes`, `imageBase64`, `streamUrl`, `signedUrl`, `recordingUrl`), and inline `Bearer ...` / `data:` URIs.
   - Audit sink errors never break or repeat an operation.
5. **AI camera media consent boundary:**
   - Private media responses are tagged `aiShareable: false`.
   - Sharing any camera media with an AI provider (`prepareMediaForAi`) is blocked by default (`aiMediaSharingEnabled: false`) and requires explicit per-use consent bound to `(consentId, deviceId, mediaId, purpose, aiProvider, expiresAt)`, verified by `verifyAiMediaConsent`, and enforced as strictly single-use (replayed `consentId` values are denied).

## Not authorized and rollout prerequisites

This branch delivers documentation, the unmounted default-off module, and synthetic fixture tests only. Before any live activation:

- [ ] Complete private household inventory of exact Blink/Ring models, Sync Module pairing, and HA version (`>= 2026.11`).
- [ ] Obtain explicit owner approval for acceptable cloud/subscription scope (defaulting to $0 read-only metadata first).
- [ ] Mount behind authenticated Family Hub routes in a separate reviewed PR with encrypted secret storage and live-device acceptance checks.
- [ ] Keep issue [#89](https://github.com/Jamula/FamilyHub/issues/89) open until live read-only verification succeeds with owner acceptance.

See also [permissions](PERMISSIONS.md), [Muse integration feasibility](MUSE-INTEGRATION.md), and [contributing](../CONTRIBUTING.md).

# AI Home Hub: Blink and Ring integration evaluation and limits

**Issue:** [#89](https://github.com/Jamula/FamilyHub/issues/89) · **Parent scope:** [#51](https://github.com/Jamula/FamilyHub/issues/51) · **Status:** evaluation and default-off unmounted module (`src/home-hub/blink-ring.js`) — **not** mounted, account-linked, registered, or activated in production · **Additional spending:** $0.

## Summary

Blink and Ring are both cloud-dependent camera ecosystems with materially different technical, subscription, and API eligibility limits. Family Hub treats them as optional, default-off, read-only-first integrations with strict per-member and per-room authorization, explicit approval for any device control, secret/media-free auditing, and an explicit per-use consent boundary before any camera media could ever reach an AI provider.

Nothing in this document or module performs vendor registration, paid subscriptions, account linking, credential collection, public camera endpoints, production activation, or AI access to camera media.

## Capability, cost, and eligibility matrix

Exact household device models, Blink Sync Module pairing, and installed Home Assistant version must still be recorded privately before any live trial. The matrix below separates public platform documentation reviewed on December 12, 2026 from Family Hub's implemented restrictions. It is not an exact-model compatibility certification, an approved route selection, or proof of account eligibility.

| Vendor & route | Cloud dependency | Read status & events | Still image / snapshot | Live camera view | Two-way audio | Recording playback | Device control | Cost & eligibility |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **Blink via Home Assistant (`blink`)** | **Yes** — Blink cloud API (`blinkpy`); not local-only even with a Sync Module | Model-dependent, **polled** metadata; HA explicitly excludes Blink Mini from sensors and battery-status binary sensors. Camera sensors update when an image is requested, not necessarily when polled | Supported where exposed; camera wake and rate limits apply | **Unsupported upstream and denied in Hub** | **Denied in Hub**; no supported HA Blink talk path established | **Denied in Hub**. HA documents clip-saving actions; availability, retention, storage and subscription requirements need exact-model verification | System/group arm/disarm only with owner approval; a paired Mini cannot be armed/disarmed individually through HA | HA integration has no integration fee; cloud/account, storage and model requirements remain. Blink login plus verification flow required. No subscription or trial authorized |
| **Blink official vendor API** | No local-only official route established | No public self-serve consumer API verified in this evaluation | Not verified | Not verified | Not verified | Not verified | Not verified | **Blocked in Hub**; no official route, eligibility or household terms established |
| **Ring via Home Assistant (`ring`)** | **Yes** — Ring cloud API (not a local-only bridge) | Model-dependent battery/Wi-Fi status and ding/motion **event entities**; cloud status polling is documented at 60 seconds, with a separate real-time event service | Hub has a private-handle boundary; exact-model still-image availability is unverified | Supported upstream through `live_view`; Hub only returns a private handle, not a stream | **Preview upstream**, subject to device/Labs/client prerequisites; **still denied in Hub** | **Subscription-gated** — HA requires a Ring plan for `last_recording`; Hub denies it without `subscriptionActive === true` | Supported devices expose `siren` and `number` entities; Hub requires owner approval | No HA integration fee does not establish zero total cost. Requires Ring account and 2FA; recording subscription and other live setup are not authorized |
| **Ring official Developer API: public or private app** | **Yes** (Ring cloud OAuth) | Documented discovery, status and events, subject to registration, scopes and device compatibility; **route remains denied in Hub** | Verify API/device support before any proposal | Documented upstream; denied via this Hub route | Not evaluated for this route; denied in Hub | Documented upstream; private app requires Ring Protect plan or trial | No control is approved or connected | Public and private app paths exist. Private apps skip certification, allow up to 10 Ring accounts, and require a plan/trial. Neither path is registered, linked, eligible by verification, or authorized here |

### Ring developer eligibility, scopes, and terms

[Getting started](https://developer.amazon.com/docs/ring/get-started.html), [configuration](https://developer.amazon.com/docs/ring/configure.html), and [private-use apps](https://developer.amazon.com/docs/ring/publish.html#private-use-apps) document developer registration, identity verification, app credentials, OAuth account linking, and agreement to the Ring Appstore Schedule. Public apps require certification; private apps skip certification and public listing, but not account linking, terms, or subscription prerequisites. Private apps are documented for accounts in any country; public distribution is currently documented as US-only. Actual owner/account eligibility and applicable commercial terms remain unverified. The public onboarding pages differ on when identity verification is required; confirm directly with Ring before any future owner-authorized registration. Do not collect identity documents in Family Hub.

The **Cameras and Doorbells** scope group bundles motion events, doorbell presses, livestream, and video download; individual capabilities cannot be selected separately. A metadata-only implementation would therefore not establish a metadata-only upstream grant. Any future proposal must explicitly review that broader media permission, minimize actual use, and preserve per-use consent before AI access. Documentation also describes always-available account/lifecycle events; these do not establish that the desired device checks need no additional scope.

Do not treat free publishing, an existing plan, or a trial as proof of a $0 operational route. Subscription, hosting, usage, commercial applicability, supported models and recovery terms must be verified before choosing a route. No new plan, trial, registration, terms acceptance, credential collection or provider call is authorized by this evaluation.

### Pending household device inventory (required before live acceptance)

No live device or account data is stored in this public repository. Before any owner-authorized live trial, record privately (outside public issues/source):

1. Exact **Blink** camera models (for example Blink Mini generation, Outdoor/Indoor models) and exact **Sync Module** pairing (Sync Module 2/XR vs standalone Mini, local USB vs cloud plan).
2. Exact **Ring** device models (doorbell / stick-up / floodlight / chime) and whether each device has an active subscription (if any) or is $0 non-subscribed.
3. Installed **Home Assistant** version and applicable security updates. Current HA guidance requires **2026.12.2 or later**; the older 2026.11 entity schema reference is not a sufficient security-readiness baseline. Use `event` for ding/motion, `number` for volume, and `siren` for siren.
4. Exact owner-approved room assignment (`family` vs `parents`) and minimum approved capabilities per device (read-only metadata first).

Use the following blank schema only in a private owner-controlled inventory. Do not commit household values, identifiers, room assignments or account details:

| Model/generation | Sync Module generation/pairing | Installed HA version | Desired capability | Candidate route | Model-specific evidence | Owner approval status | Subscription requirement | Unresolved blockers |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| | | | | | | | | |

The generic `CAPABILITY_MATRIX` is an upper-bound policy/evaluation table, not a model registry. `model` is descriptive metadata; `minHomeAssistantVersion` is informational, not an enforced version check. `approvedCapabilities`, current member/room policy and provider checks still apply. Synthetic tests using Mini or generic Ring model names demonstrate boundary behavior, not real device compatibility. The Hub normalizes status to online/armed/battery/Wi-Fi fields; it does not implement every upstream sensor in the table.

## Cloud dependencies, limitations, and operational risks

- **No local-only guarantee:** Both Home Assistant's `blink` and `ring` integrations rely on vendor cloud services. Cloud outages, upstream API changes, or account 2FA expirations make providers unavailable.
- **Polling freshness and Blink battery impact:** Blink state and thumbnails are polled rather than streamed. Stale polled data must be labeled with observation age (`ageMs`, `freshness: 'stale'`) and never presented as real-time truth. Concurrent status checks coalesce and enforce a minimum poll interval to protect camera batteries and avoid Blink cloud rate-limit lockouts.
- **Home Assistant Ring entity migration:** The boundary rejects explicitly configured legacy entity domains (`binary_sensor` for ding/motion, `switch` for siren, `sensor` for volume). Missing mappings are not rejected by that check, and no HA version or entity discovery occurs. Live readiness therefore still requires verification of installed version and actual entities.
- **Security readiness:** [HA's December 11 advisory](https://www.home-assistant.io/blog/2026/12/11/critical-security-update-in-home-assistant-2026-12-2/) recommends 2026.12.2 or later. No household installation was inspected or updated, and this work does not authorize remote-access changes or bypasses.
- **Ring two-way audio:** Current HA documentation supports it as a preview on compatible devices using `live_view`, the Labs feature, and HTTPS microphone access or the specified mobile app versions. Family Hub continues to deny it; the legacy `ring_two_way_audio_unsupported` reason means unsupported by this boundary, not universally unsupported upstream.
- **Official API policy denial:** The stable `ring_partner_api_ineligible` identifier means the Hub route remains blocked and unconfigured. It is not evidence that Ring offers no developer or private-app route.
- **Subscriptions:** Recording playback on Ring is strictly gated on verified subscription status (`subscriptionActive === true`). The $0 baseline covers only non-sensitive status/event metadata where supported without a paid plan.
- **No public endpoints:** All camera metadata, thumbnails, and future media handles remain behind private authenticated Hub boundaries. Never expose public camera URLs, relay proxies, or vendor tokens in client bundles, logs, or GitHub issues.

## Account recovery and credential hygiene

Credentials are **not** collected or stored by this issue. If an owner-authorized trial is approved later:

1. **Dedicated least-privilege storage:** Keep Home Assistant long-lived tokens and any vendor session tokens exclusively in encrypted runtime secrets outside this repository. Never log tokens, cookies, 2FA codes, or signed media URLs.
2. **2FA / session expiry recovery:** When Blink or Ring expires a cloud session or requires a 2FA PIN/OTP, the adapter fails closed (`provider_unavailable` / `auth_required`) without retry loops that could trigger vendor account lockout. The owner re-authenticates directly in Home Assistant or the official vendor app, never by pasting codes into chat or issues.
3. **Revocation and disconnect:** A future connected host must stop new requests and handle in-flight work, caches and credentials on disconnect. The current module's `enabled` option is fixed at construction, not a dynamic kill switch; token revocation cannot be claimed to purge cached results. Disconnecting a future Hub does **not** erase recordings or history stored in Blink or Ring cloud accounts; manage retention and deletion directly in the vendor account.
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

The existing implementation delivers an unmounted default-off boundary and synthetic fixture tests, not a connected adapter. This evidence refresh changes explanations only, not capability decisions. Before any live activation:

- [ ] Complete private household inventory of exact Blink/Ring models, Sync Module pairing, verified entity support, and a security-current HA version (currently `>= 2026.12.2`).
- [ ] Obtain explicit owner approval for acceptable cloud/subscription scope (defaulting to $0 read-only metadata first).
- [ ] Mount behind authenticated Family Hub routes in a separate reviewed PR with encrypted secret storage and live-device acceptance checks.
- [ ] Keep issue [#89](https://github.com/Jamula/FamilyHub/issues/89) open until live read-only verification succeeds with owner acceptance.

## Primary evidence

Reviewed December 12, 2026; these are public platform claims, not live household verification or accepted contractual terms:

- [Home Assistant Blink](https://www.home-assistant.io/integrations/blink/): Mini sensor exclusions, no live viewing, camera-triggered sensor updates, group arming and clip-saving actions.
- [Home Assistant Ring](https://www.home-assistant.io/integrations/ring/): supported device types, event entities, cloud polling, subscription-dependent recordings and preview two-way audio.
- [Home Assistant security update](https://www.home-assistant.io/blog/2026/12/11/critical-security-update-in-home-assistant-2026-12-2/): current operational update prerequisite.
- [Ring getting started](https://developer.amazon.com/docs/ring/get-started.html) and [development guide](https://developer.amazon.com/docs/ring/develop.html): developer lifecycle, OAuth and API overview.
- [Ring configuration/scopes](https://developer.amazon.com/docs/ring/configure.html): bundled camera/media scopes, credentials, security and terms prerequisites.
- [Ring private-use apps](https://developer.amazon.com/docs/ring/publish.html#private-use-apps): account cap, geographic availability, plan/trial requirement and certification distinction.

See also [permissions](PERMISSIONS.md), [Muse integration feasibility](MUSE-INTEGRATION.md), and [contributing](../CONTRIBUTING.md).

# iPhone outbound phone calls: feasibility study and synthetic safety boundary

**Issue:** [#105](https://github.com/Jamula/FamilyHub/issues/105) · **Status:** feasibility study + unmounted, default-off synthetic safety/handoff module (**no live calls, paid telephony provider, credentials, or deployment authorized**) · **Reviewed:** 2026-12-06.

## Executive summary

An iPhone **cannot** run an autonomous third-party two-way AI voice agent over a standard cellular phone call. iOS sandboxes cellular voice uplink and downlink audio away from third-party apps, web apps, and Shortcuts, and provides no supported public API to inject synthesized speech, read live cellular audio streams, or send programmatic DTMF tones during a carrier call.

At **$0 incremental cost**, iPhone-native paths support **dial-only / human-assisted handoff** (`tel:` links, Shortcuts with a redacted pre-call brief, and built-in iOS Phone helpers such as Hold Assist). Actual **two-way AI conversation, automated IVR navigation, and live human-agent handling** require an external VoIP/SIP/PSTN telephony backend plus real-time speech/LLM processing, which is **not** "calling through iPhone cellular", incurs recurring/per-minute paid charges, and carries additional caller-ID, disclosure, and call-recording compliance obligations.

This repository therefore implements only an **unmounted, default-off synthetic safety, approval, redaction, and handoff workflow** in `src/integrations/phone-calls.js` (verified by `test/phone-calls.test.js`) so the approval gates, privacy boundaries, business-hours checks, commitment blocks, and failure handling are proven before any future separately approved trial.

---

## Supported iOS calling, Shortcuts, and telephony paths

### Official platform boundaries

| Path | What it actually does | Two-way AI audio | IVR / DTMF automation | Human-agent handling | Recording / transcript API | Incremental cost | Verdict for #105 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **`tel:` URL scheme** ([Apple Phone Links](https://developer.apple.com/library/archive/featuredarticles/iPhoneURLScheme_Reference/PhoneLinks/PhoneLinks.html)) | Launches the iOS Phone app for a target number. Since iOS 10.3, iOS displays a mandatory system confirmation alert before dialing. | **No** (cellular audio is sandboxed) | **No** (no live in-call control) | Human speaks directly | None for third-party apps | **$0** (existing cellular plan) | **Supported as dial-only handoff** |
| **iOS Shortcuts (`Call` / `shortcuts://run-shortcut`)** ([Apple Shortcuts URL Scheme](https://support.apple.com/guide/shortcuts/run-a-shortcut-from-a-url-apd624386f42/ios)) | Runs an owner-installed Shortcut that can display a redacted call brief, copy notes, and hand off to Phone. | **No** (cannot tap or inject call audio) | **No** (cannot navigate IVR prompts dynamically) | Human speaks directly | None for live call streaming | **$0** | **Supported as human-assisted handoff** |
| **iPhone Hold Assist** (iOS 26, [Apple Support 127521](https://support.apple.com/en-us/127521)) | Waits on hold on-device, alerts the user when a live agent answers, and shows an ephemeral on-device transcript of missed speech (discarded when rejoining; call is not recorded). | **No** (cannot speak or answer questions) | **No** (does not navigate IVR menus) | Human rejoins once agent picks up | No API; ephemeral on-device only | **$0** (built into supported iPhone) | **Useful companion to human-assisted handoff** |
| **iPhone Call Recording & Transcription** (iOS 18.1+, [Apple Support 121583](https://support.apple.com/en-us/121583), [iPhone Guide](https://support.apple.com/en-euro/guide/iphone/iph57c6590e9/ios)) | User manually taps Call Recording during a 1:1 call; **iOS plays an audible disclosure announcement to both participants** and saves audio/transcript to Notes (`Call Recordings`). | **No** (post-call Notes artifact only) | **No** | Human speaks directly | No third-party real-time API; manual share only | **$0** | **Human-only, opt-in with built-in announcement** |
| **CallKit + `AVAudioSession` VoIP app** ([Apple CallKit](https://developer.apple.com/documentation/callkit/making-and-receiving-voip-calls), [Audio Session Support](https://developer.apple.com/documentation/audiotoolbox/audio-session-support)) | Manages VoIP calls owned by the app itself. Does **not** access the native Phone app or carrier cellular audio; incoming/active cellular calls interrupt app audio sessions. | Only for **app-owned VoIP/SIP**, not iPhone cellular | Only via **cloud SIP/PSTN provider** | Requires cloud voice AI pipeline | Owned by VoIP backend (legal consent still required) | **Paid** (SIP/PSTN per-minute + voice AI + Apple Developer account) | **Blocked under $0 & iPhone-cellular scope** |
| **Mac Continuity / Speakerphone acoustic bridging** | Continuity (`tel:` via FaceTime) still runs through system UI without audio APIs; acoustic speaker-to-mic bridging is fragile and unauthenticated. | Unsupported / unreliable | Unreliable DTMF and audio feedback | Poor quality; high miscommunication risk | No reliable consent enforcement | $0 hardware hack, high operational risk | **Not recommended / rejected** |

### Dial-only handoff vs. autonomous two-way AI conversation

- **Dial-only / human-assisted handoff (feasible on iPhone at $0):** Family Hub prepares an owner-approved, redacted call brief (purpose, questions to ask, confirmation thresholds, AI disclosure note if an assistant-prepared script is read), validates business hours, and hands off a `tel:` or `shortcuts://` link. The iPhone owner explicitly taps to dial, navigates any IVR (optionally using iOS Hold Assist while waiting), speaks with the human agent, and records the outcome/follow-up back in the Hub. No purchase or commitment occurs without explicit owner approval.
- **Autonomous two-way AI calling (NOT feasible through iPhone cellular):** Automated IVR traversal, speech-to-speech interaction with human agents, and programmatic call outcomes cannot run through the iPhone's cellular voice channel. Supporting that capability later would require a **separately approved, non-iPhone cloud telephony architecture** (programmable PSTN/SIP + real-time voice model), explicit budget authorization, verified caller ID/STIR-SHAKEN setup, AI identity disclosure compliance, and all-party recording consent controls.

---

## Use-case analysis, blockers, and $0 alternatives

### 1. PCC pickup pizza order

- **Target flow:** Call PCC store/deli, confirm pizza customization, exact price, and pickup time, and **obtain explicit owner approval before placing an order**.
- **Feasibility on iPhone ($0):**
  - *Dial-only / human-assisted handoff:* **Feasible.** Hub generates a redacted call brief listing desired toppings/dietary questions, checks store hours, and produces a `tel:` or Shortcuts handoff. After the inquiry, any actual order confirmation is gated behind a separate exact commitment approval with exact item terms and amount.
  - *Autonomous two-way AI call through iPhone:* **Blocked** by iOS cellular audio sandboxing.
- **Blockers:** Store phone lines vary by location, menu availability changes live, and verbal order confirmation creates a financial commitment that must never be inferred from an inquiry call approval.
- **Zero-cost alternatives:**
  1. Check PCC's online ordering / store menu page first ($0, exact pricing and pickup window without a phone call).
  2. Use human-assisted dial handoff from Family Hub when custom deli questions cannot be answered online, with separate owner approval before confirming any purchase.
- **Data & commitment guardrails:** Payment details are **hard-blocked** from outbound call disclosure; an inquiry scope (`pickup_order_inquiry`) can never place an order without a separate exact `purchase_order` commitment approval.

### 2. Dyson support (V11 warranty eligibility, troubleshooting, and covered repair)

- **Target flow:** Call Dyson support to check V11 warranty eligibility, step through troubleshooting, and arrange a covered repair **only if explicitly authorized**.
- **Feasibility on iPhone ($0):**
  - *Dial-only / human-assisted handoff + Hold Assist:* **Feasible.** Hub checks support hours, prepares a redacted brief with symptom summary, holds the serial number behind explicit per-call field approval (never written into URLs, logs, or outcomes), and hands off to iPhone Phone where iOS Hold Assist can wait on hold until an agent answers.
  - *Autonomous two-way AI call + IVR navigation through iPhone:* **Blocked** by iOS cellular audio/DTMF sandboxing.
- **Blockers:** Support calls typically involve multi-level IVR menus, physical troubleshooting steps (checking battery/filter/LEDs on the actual vacuum), serial number verification, and binding service/shipping terms (or out-of-warranty paid repair quotes).
- **Zero-cost alternatives:**
  1. Dyson online warranty lookup, self-service troubleshooting guide, or web support chat/email with owner-reviewed drafts ($0, preserves written record without phone recording issues).
  2. Human-assisted dial handoff paired with iOS Hold Assist.
- **Data & commitment guardrails:** Serial number is protected (`serial_number` requires explicit `allowedSensitiveFields` approval and is redacted from URLs, outcomes, and audit logs). Repair dispatch, shipping authorization, or any paid out-of-warranty quote requires a separate exact `repair_authorization` commitment approval.

### 3. Costco membership desk (original vacuum purchase date/receipt & return eligibility)

- **Target flow:** Retrieve the original vacuum purchase date/receipt and inquire about satisfaction guarantee / return eligibility.
- **Feasibility on iPhone ($0):**
  - *Dial-only / human-assisted handoff + Hold Assist:* **Feasible.** Hub checks warehouse/membership desk hours, prepares a redacted inquiry brief, protects the membership number behind explicit per-call scope approval, and hands off to Phone.
  - *Autonomous two-way AI call through iPhone:* **Blocked** by iOS cellular audio sandboxing.
- **Blockers:** Membership desk staff require membership number and identity verification, may transfer to a local warehouse desk, and often enforce verbal account-holder verification that an AI proxy cannot satisfy.
- **Zero-cost alternatives:**
  1. **Costco web/app self-service receipt lookup** (*Orders & Purchases → In-Warehouse Receipts*) — $0, no phone call or hold time, and immediately retrieves purchase dates/receipts within Costco's online history window.
  2. Human-assisted dial handoff only if the purchase predates online receipt history or requires a warehouse-specific return-eligibility check.
- **Data & commitment guardrails:** Membership number (`membership_id`) requires explicit scope approval and is redacted from handoff URLs, outcomes, and audit logs; payment card numbers are hard-blocked; any return, refund, or account modification requires a separate exact `return_or_account_change` commitment approval.

---

## Safety, privacy, and compliance design (`src/integrations/phone-calls.js`)

The unmounted synthetic module enforces all safety controls fail-closed:

1. **Default-off & unmounted:** `createOutboundCallWorkflow` defaults to `enabled: false`. When disabled, every call and commitment attempt fails closed (`feature_disabled`) without touching any provider. The module performs zero network requests and is not wired into `src/worker.js`.
2. **Owner-only verified authorization:** Every approval, call dispatch, commitment, revocation, and audit read verifies the caller through an injected trusted host `resolveOwner(session)` check (`role === 'owner'`), never trusting caller-supplied role fields.
3. **Explicit per-destination & per-scope approval:** Before dialing/handoff, the owner must confirm exact approval details (verified via `verifyApproval`) binding `approvalId`, `destinationName`, E.164 `destinationNumber`, `useCase`, `mode`, `scopeSummary`, `allowedSensitiveFields`, `recording` policy, and bounded `expiresAt` (<= 24 hours). Any mismatch at execution time fails closed.
4. **Honest iOS capability gate:** Requesting `autonomous_two_way_ai` is rejected with `ios_audio_access_unsupported` and structured alternatives, preventing any silent assumption that iPhone cellular audio is accessible.
5. **AI identity disclosure:** Outbound call scopes and execution requests require `discloseAiIdentity: true` and carry an explicit disclosure statement in the handoff brief so callees are never misled about AI assistance.
6. **Sensitive-data protection & redaction:**
   - `payment_details` is **hard-blocked** from outbound call disclosure.
   - `membership_id` and `serial_number` are rejected unless explicitly listed in the call approval's `allowedSensitiveFields`.
   - Even when explicitly approved for human/provider verification, raw values are **never placed into `tel:` or `shortcuts://` URLs**, and are automatically redacted (along with card-like digit sequences and labeled secret tokens) from briefs, structured outcomes, facts, and audit logs.
7. **Recording-consent gate (off by default):** Recording defaults to `false`. Enabling it requires explicit owner approval (`recording.enabled === true`), documented `allPartyConsentConfirmed: true` (accounting for all-party consent jurisdictions such as Washington and California), `announcementRequired: true`, and a non-empty `jurisdictionNote`. Missing any requirement fails closed (`recording_consent_required`).
8. **Hard block on purchases & commitments:** Ordinary call approvals cannot authorize purchases, orders, repairs, returns, or payments. Any attempt to bundle a commitment in a call approval, pass `requestedCommitments` during a call, or have a provider report an unapproved commitment is blocked/flagged. Actual commitments require a **separate exact commitment approval** (`approveCommitment` → `executeCommitment`) bound to the source call request ID, exact `commitmentType`, exact `amountCents`, exact `terms`, and single-use execution protection.
9. **Closed-hours & failed-call handling:** Business-hours windows are checked before provider dispatch; closed destinations return a structured `closed_hours` outcome with computed `nextOpenAt` and follow-up actions without dialing. Provider failures (`no_answer`, `busy`, `voicemail`, `failed`) and exceptions/timeouts (`uncertain`) never auto-retry and always return structured follow-up actions.
10. **Duplicate retry & concurrency protection:** Atomic `requestId` tracking blocks concurrent in-flight duplicates (`duplicate_in_flight`), returns a cached replay for identical retries (`idempotentReplay: true`) without re-invoking the provider, and rejects conflicting payloads under the same key (`idempotency_conflict`).

---

## Readiness gates and $0 policy

| Gate | Requirement | Status |
| --- | --- | --- |
| `CALL-0` | Feasibility study documents supported iOS paths, blockers, and $0 alternatives without assuming cellular audio access | Complete (this document) |
| `CALL-1` | Default-off synthetic approval, handoff, redaction, recording-consent, business-hours, failure, and commitment-gate module verified by synthetic regression tests | Complete (`src/integrations/phone-calls.js`, `test/phone-calls.test.js`) |
| `CALL-2` | Separate owner review of an on-device `tel:` / Shortcuts dial-handoff prototype (human-conducted call, $0) | Not started (requires separate approval) |
| `CALL-3` | Owner decision on whether self-service web alternatives (PCC online, Dyson web support, Costco In-Warehouse Receipts) eliminate the need for paid voice AI | Open |
| `CALL-4` | Only if autonomous two-way AI calling is later desired: separate architecture, budget (non-$0 PSTN + voice AI), caller-ID, legal/disclosure, and recording-consent review | Blocked by $0 constraint & unapproved |
| `CALL-5` | Real-device owner acceptance on a synthetic test destination before any real merchant/support call | Not started |

**No paid telephony provider, real phone call, live credential, public route, or production deployment is authorized by #105.**

See also [AI-native participation](AI-PARTICIPATION.md), [Muse feasibility](MUSE-INTEGRATION.md), and [MCP task gateway](MCP-TASK-GATEWAY.md).

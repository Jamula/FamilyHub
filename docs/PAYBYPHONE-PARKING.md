# PayByPhone Parking Payments & Expiration Reminders

**Issue:** [#113](https://github.com/Jamula/FamilyHub/issues/113) · **Status:** research complete; default-off unmounted integration module implemented (`src/integrations/paybyphone.js`) · **Spending impact:** $0 (no paid APIs, SMS fees, or live charges authorized).

## Outcome and scope

Enable FamilyHub to assist authorized family members with PayByPhone parking sessions—including optional voice-initiated workflows, Tesla parked-location zone suggestions, expiration reminders, and receipt reconciliation—while preserving:

- **Explicit user confirmation** of vehicle, parking zone code, duration, and total cost before any start or extend action.
- **Default-off, unmounted deployment boundary** until provider access and owner rollout approval exist.
- **Default-deny per-member authorization** (owner and explicitly permitted parent roles only; no child or anonymous access).
- **Zero stored payment card details or PayByPhone account secrets** (no PAN, CVV, PIN, passwords, or raw OAuth/payment tokens in storage or logs).
- **Zero additional spending** unless separately approved by the owner.

---

## Discovery findings

### 1. Official PayByPhone APIs, partner access, authentication, and coverage

| Area | Verified finding | Source / evidence | Operational implication for FamilyHub |
| --- | --- | --- | --- |
| **Official REST API & partner access** | PayByPhone maintains a documented REST API (Apigee developer portal) covering accounts, vehicles, zones, and starting/extending/querying sessions, alongside B2B mobility integrations (for example, SKIDATA Connect and municipal/operator integrations). **There is no self-serve consumer or personal developer signup**; credentials are issued only to municipal authorities, parking operators, and approved B2B integrators. | [PayByPhone and SKIDATA](https://www.paybyphone.com/press-articles/paybyphone-and-skidata); [The API Report Card: PayByPhone](https://supergood.ai/api-report-card/paybyphone) | Direct automated charging from FamilyHub is **unavailable without an approved B2B partner agreement**. FamilyHub must **not** reverse-engineer private consumer endpoints or automate credential logins. |
| **Authentication** | Consumer accounts authenticate via phone/email credentials, Sign in with Apple (iPhone / Apple Watch), or Guest Checkout (guest sessions are omitted from History & receipts). Partner APIs use OAuth 2.0 bearer tokens issued to approved integrators. | [PayByPhone Sign in with Apple](https://support.paybyphone.com/hc/en-001/articles/12690051539345-Sign-in-with-Apple); [PayByPhone iOS User Guide](https://support.paybyphone.com/hc/en-001/articles/12287007038353-iOS-User-Guide) | FamilyHub must never collect or store PayByPhone user passwords, PINs, or Sign-in-with-Apple session cookies. |
| **Permitted usage & payments** | Transactions are billed in the local currency of the parking facility and include operator tariff, any PayByPhone service fee, and applicable taxes. Extensions are location-dependent (some lots prohibit extensions or cap maximum stay) and **cannot be edited after submission**. | [PayByPhone Terms & Conditions (US)](https://www.paybyphone.com/legal/terms-and-conditions-en-us); [How do I extend my parking session?](https://support.paybyphone.com/hc/en-001/articles/12255525890833-How-do-I-extend-my-parking-session) | Every start/extend flow must fail closed on unverified zones, disallowed extensions, expired sessions, or ambiguous provider responses (never auto-retry a charge). |
| **Geographic coverage** | Official PayByPhone contracting entities operate across **Canada** (`PayByPhone Technologies Inc.`), **United States** (`PayByPhone US Inc.`), **United Kingdom** (`PayByPhone Limited`), **France & Monaco** (`PayByPhone SAS`), **Switzerland** (`PayByPhone Suisse AG`), **Germany** (`PayByPhone Deutschland GmbH`), and **Italy** (`PayByPhone Italia S.r.l.`). Regional mobile web entry points include `m.paybyphone.com`, `m.paybyphone.fr`, and `m.paybyphone.ch`. | [PayByPhone Terms & Conditions (US)](https://www.paybyphone.com/legal/terms-and-conditions-en-us); [PayByPhone Compatible Devices](https://support.paybyphone.com/hc/en-001/articles/12155553583505-Compatible-devices) | Support regional official handoff URLs while keeping zone rules explicitly configured per lot/municipality. |

### 2. Alternatives evaluated (verified vs. unverified capabilities)

| Alternative | Verified status | Limitations & recommendation |
| --- | --- | --- |
| **User-mediated Mobile Web / Official App handoff (`m.paybyphone.com`, `m.paybyphone.fr`, `m.paybyphone.ch`)** | **Verified supported** on Safari and Chrome with Visa, MasterCard, Amex, Discover, Apple Pay, PayPal, and Google Pay depending on location. | PayByPhone does **not** publish a stable, officially documented URL scheme or query-parameter contract to prefill zone/duration or trigger payment directly. **Recommended default path:** FamilyHub validates inputs, calculates an estimated quote, captures explicit confirmation, and opens the official regional Mobile Web / app handoff with copy-ready session details so payment happens exclusively inside PayByPhone. |
| **iOS Shortcuts / Siri / App Intents** | **Partially verified / unverified for direct payment.** PayByPhone documents Safari Home Screen web shortcuts and Apple Watch session tracking/extension (in eligible regions such as the UK), but does **not** document public iOS App Intents or Siri Shortcuts that start or pay for parking automatically. | Do **not** assume Siri can pay PayByPhone directly. A future owner-configured iOS Shortcut can invoke a voice prompt → call a separately authenticated FamilyHub endpoint to prepare a confirmed parking summary and schedule expiration reminders → open PayByPhone for manual checkout. |
| **Automated Phone (IVR) & SMS extension** | **Verified supported** by PayByPhone (North America `1-888-680-7275`, UK `0330 400 7275`, UK SMS), requiring account PIN and card CVV. | **Rejected for automation.** Storing or transmitting PINs/CVVs violates FamilyHub's zero-secret/no-PCI boundary, and PayByPhone SMS notifications may incur city/operator fees. |

### 3. Tesla parked-location integration & safe zone-code mapping

- **Provider cost constraint:** Tesla's official Fleet API uses pay-per-use billing with a $10/month account credit; polling `vehicle_data` costs roughly **$0.12/vehicle-hour** (at ~1 req/min) whereas Fleet Telemetry streaming costs roughly **$0.00667/vehicle-hour**, with wake/command requests billed separately ([Tesla Fleet API Billing and Limits](https://developer.tesla.com/docs/fleet-api/billing-and-limits?pubDate=20260328)). Under FamilyHub's $0 additional spend constraint, continuous polling or unapproved paid Tesla API usage is prohibited.
- **Safety hazard of automatic GPS-to-zone mapping:** PayByPhone zone codes routinely differ across opposite sides of the same street, adjacent lots, surface meters vs. garages, and time-of-day permit areas. Typical GPS drift (5–30 m, worse in urban canyons and parking structures) can easily match an adjacent zone, resulting in an invalid session and a parking citation.
- **Required architecture:**
  1. Accept parked location snapshots only when the vehicle is in Park (`shiftState === 'P'`), fresh (within `maxTeslaLocationAgeMs`), and sufficiently accurate (`accuracyMeters <= 250`, flagging a warning above `100 m`).
  2. Return only **ranked candidate zones** within a bounded radius (default `150 m`) from an explicitly maintained zone catalog—never an unbounded nearest-neighbor guess.
  3. Always return `requiresUserVerification: true` and `autoChargeAllowed: false`. Starting or extending a session **requires** explicit user confirmation of the posted sign zone code and vehicle (`zoneVerifiedByUser === true` and `vehicleVerifiedByUser === true`).

### 4. Email receipt ingestion, expense tracking, and expiration reminders

- **Email receipt ingestion:** PayByPhone automatically emails receipts after successful payments for opted-in accounts, and allows downloading PDF/CSV receipts (up to 10 sessions at once) from *History & receipts*; guest transactions are email-only ([Parking Receipts and Activity History](https://support.paybyphone.com/hc/en-001/articles/14010257480593--Parking-Receipts-and-Activity-History)). FamilyHub parses explicitly approved PayByPhone receipt emails only when both the sender domain matches an official PayByPhone domain **and** the trusted email ingestion layer attests aligned DKIM/DMARC verification (`emailVerification`), recording minimal expense metadata (`vendor`, `senderVerified`, `zoneCode`, `durationMinutes`, `amountCents`, `currency`, `receivedAt`) while stripping any card digits or tokens and never storing raw email bodies in logs.
- **Expiration reminders:** PayByPhone SMS reminders may incur city/operator fees ([SMS Notifications](https://support.paybyphone.com/hc/en-001/articles/14106009484945-SMS-Notifications)). FamilyHub instead generates **zero-cost internal reminders** (default `15` and `5` minutes before `expiresAt`) using expiration-revisioned stable IDs (`paybyphone:<sessionId>:<expiresAt>:<leadMinutes>m`) aligned with `src/reminders.js`, so repeated reminder ticks never duplicate notifications, extensions emit fresh non-colliding IDs alongside superseded `cancelledReminderIds`, and expired sessions do not schedule future alerts.

---

## Security, privacy, and cost controls

1. **Default-off & unmounted:** `src/integrations/paybyphone.js` defaults to `enabled: false` and is not mounted in `src/worker.js`.
2. **Default-deny member authorization:** Every operation resolves the caller through a trusted host-supplied `resolveMember(memberId)` callback and restricts access to configured adult roles (`owner`, `parent` by default; `child`, unknown, inactive, or revoked members are denied fail-closed).
3. **Hard two-phase confirmation:** `prepareConfirmation` computes a SHA-256 digest over the exact `{ operation, memberId, vehicleId, zoneCode, durationMinutes, totalCostCents, currency, sessionId }` payload with a short TTL (default 5 minutes). `executeParkingAction` fails closed unless the caller supplies the matching `confirmationId`, `confirmationDigest`, `confirmExactCharge: true`, and exact echoed `confirmedDetails`.
4. **Duplicate-payment prevention:** Every execution requires an `idempotencyKey`. Concurrent or repeated calls with the same key never invoke the provider twice. If a provider call fails ambiguously (timeout/network error), the key transitions to `payment_uncertain` and **blocks automatic retries** so the user verifies status in PayByPhone first.
5. **No card numbers or secrets in inputs or audit logs:** Any request containing card/credential keys (`cardNumber`, `pan`, `cvv`, `cvc`, `pin`, `password`, `secret`, `token`, `authorization`, `apiKey`, etc.) or 13–19 digit card-like sequences is rejected immediately. Audit events retain only minimal metadata (`timestamp`, `action`, `memberId`, `outcome`, `reason`, `zoneCode`, `vehicleId`, `sessionId`, `totalCostCents`, `currency`) with recursive redaction and fail-safe audit delivery.
6. **Costs:**
   - FamilyHub assistant module, Mobile Web handoff, and internal reminders: **$0**.
   - Parking tariffs and municipal PayByPhone service fees: paid directly by the driver inside PayByPhone.
   - PayByPhone partner API / Tesla Fleet API overages / PayByPhone SMS fees: **$0 (not enabled / not authorized)**.

---

## Recommended architecture & phased rollout

```text
Authorized family member (voice shortcut / FamilyHub UI)
  ├── [Optional] Tesla parked snapshot (Park state, fresh, bounded radius)
  │     └── Ranked candidate zones (requiresUserVerification: true, never auto-charged)
  ├── Step 1: prepareConfirmation (zone + vehicle verified → tariff quote + SHA-256 digest)
  ├── Step 2: executeParkingAction (exact confirmation + idempotencyKey)
  │     ├── No partner provider (default): official PayByPhone handoff URL + instructions
  │     │     └── recordManualSession → internal expiration reminders (15m / 5m)
  │     └── Approved partner provider (future): single idempotent start/extend → reminders
  └── [Optional] Opted-in PayByPhone email receipt → minimal expense metadata (redacted)
```

### Readiness gates before any live activation

| Gate | Requirement | Status |
| --- | --- | --- |
| `PBP-0` | Owner review of `docs/PAYBYPHONE-PARKING.md` and `src/integrations/paybyphone.js` | Pending review |
| `PBP-1` | Explicit owner approval before mounting any Worker route, adding D1 tables, or enabling `enabled: true` | Blocked (requires owner approval) |
| `PBP-2` | Confirm whether MVP uses **handoff + internal reminders only ($0)** or pursues a formal PayByPhone B2B partner agreement | Open decision (handoff recommended) |
| `PBP-3` | If Tesla parked-location suggestions are activated later, verify Fleet Telemetry stays strictly within the $10/month free credit with hard budget cap | Deferred / disabled |
| `PBP-4` | If email receipt parsing is activated later, reuse owner-scoped read-only Google authorization with explicit sender allowlist and redaction tests | Deferred / disabled |

# Lyft Benefits: Credit Balances, Expiry, and Ride History

Issue `#109` (Parent epic `#106`) · status: **default-off adapter implemented (`src/benefits/lyft.js`), unmounted from `src/worker.js`**.

## Supported Authorization Investigation

| Capability | Current Official Support for Personal Consumer Accounts | Decision |
| --- | --- | --- |
| Direct Lyft consumer OAuth (`api.lyft.com/v1`, `lyft-node-sdk`) | Legacy consumer Rides SDK (`lyft/lyft-node-sdk`) is deprecated and no longer officially supported by Lyft. Historical 3-legged consumer OAuth endpoints (`GET /v1/rides`, `GET /v1/rides/{id}`, `GET /v1/rides/{id}/receipt`) never exposed a supported promotional credit balance or credit-expiry endpoint. | **Unavailable** for self-serve personal accounts; adapter reports `unavailable` unless a future supported read-only provider is explicitly injected. |
| Lyft Business / Concierge API | Requires an approved Lyft Business Portal organization, an API client application, and a developer-approved program connection. Designed for enterprise-dispatched rides and corporate programs, not personal consumer wallets or card-linked monthly rider credits. | **Excluded** (inapplicable to personal consumer accounts; violates least privilege and zero-cost consumer scope). |
| Credential scraping / session cookies / undocumented mobile APIs | Unsupported and disallowed under `#106` / `#109` constraints. | **Strictly prohibited.** Never implement headless login, password storage, cookie extraction, or reverse-engineered mobile calls. |
| Manual balance confirmation (Lyft app **Payment** tab) | Owner can directly view Lyft Cash, promotional Lyft Credits, and per-credit expiration dates in the Lyft app Payment tab and record a timestamped confirmation. | **Supported primary fallback** (`manual_confirmation`) with explicit freshness tracking. |
| Authorized Lyft ride receipts (e.g., read-only email receipt import) | Ride receipts show ride timestamp, subtotal, in-app credit applied, Lyft Cash applied, and card-charged remainder. Treated as untrusted input and stripped of PII (driver names, addresses, emails, card numbers). | **Supported supplementary evidence** (`authorized_receipt`), deduplicated by `rideId` without double-counting. |
| Posted card-issuer transactions & statement credits | Tracks card-issuer statement reimbursements separately from Lyft in-app credits. | **Supported strictly for `issuer_statement_reimbursement`**; never merged with in-app credits and never used to infer unused from absent charges. |

## Distinguishing Credit Mechanisms (No Double-Counting)

Lyft benefits arrive through three distinct mechanisms that `src/benefits/lyft.js` keeps strictly separated:

1. **In-app promotional ride credits (`in_app_promo`)**
   - Example: card-partner monthly in-app Lyft ride credits (such as up to $10/month expiring at month end when the eligible card is linked in the Lyft app) or loyalty/promotional Lyft Credits (which always carry an explicit expiration date, e.g., 60 days or end of month).
   - Applied automatically to the ride subtotal **inside the Lyft app before the card is billed**. A ride costing less than or equal to the credit produces a **$0 card charge**.
   - Reconciled only from direct authorized Lyft evidence, authorized Lyft ride receipts showing `inAppCreditCents > 0`, or owner manual confirmations. Never reduced by card-issuer statement credits.
2. **Lyft Cash (`lyft_cash`)**
   - Purchased or gift-card Lyft Cash balance in the Lyft wallet. Per Lyft Cash terms, purchased/gift-card Lyft Cash **does not expire** (`expiresAt: null` → `no_expiry`), whereas promotional Lyft Credits displayed alongside it in the app carry explicit expiration dates.
   - Tracked in its own `lyftCash` bucket so non-expiring wallet cash is never mixed with expiring promotional credits or card-issuer statement credits.
3. **Card-issuer statement reimbursements (`issuer_statement_reimbursement`)**
   - Credit-card issuer statement credits that post to the card account after a qualifying Lyft charge settles.
   - Reconciled only from posted `statement_credit` issuer events or explicit manual confirmations. In-app Lyft promo credits do not satisfy or double-count an issuer statement reimbursement.

## Evidence & Confidence Labels

Every reconciled entitlement reports one of four canonical labels (`LYFT_EVIDENCE_STATUS`), an explicit expiry classification (`active`, `expiring_soon`, `expired`, `no_expiry`), and source freshness (`source`, `observedAt`, `ageMs`, `state`, `freshnessWindowMs`):

| Label | Meaning | When Assigned |
| --- | --- | --- |
| `verified_redeemed` | Direct proof of full or partial redemption | Direct provider record or authorized receipt showing credit/Lyft Cash applied; posted `statement_credit` for an issuer reimbursement; or manual confirmation of redemption (`redeemed` / `partial`). |
| `verified_unused` | Fresh direct proof that the benefit remains unused | Fresh (`ageMs <= freshnessWindowMs`) direct provider balance or fresh owner manual confirmation from the Lyft app Payment tab showing remaining unused credit. |
| `likely_unused` | Positive unused signal that is stale or indirect | A previously confirmed unused balance whose snapshot is now `stale` (`ageMs > freshnessWindowMs`) with no contradicting redemption, or fresh authorized rides in-window showing `inAppCreditCents === 0` (manual confirmation still flagged as recommended). |
| `unverified` | Insufficient proof to claim redeemed or unused | Direct API unavailable/failed with no manual confirmation or receipt proof; `unknown` confirmation; posted card charge awaiting statement credit; or **absent card charges**. |

### Critical Invariant: Never Infer Unused From Absent Card Charges

An absent card charge **never** produces `verified_unused` or `likely_unused` for any mechanism:
- For `in_app_promo` and `lyft_cash`, rides fully covered by in-app credit or wallet cash generate **$0 card charges**.
- For `issuer_statement_reimbursement`, pending charges, settlement lag, or incomplete statement feeds mean an absent charge cannot prove non-use.
- Whenever only absent card charges are observed, the adapter returns `unverified` with reason `absent_card_charges_not_proof_of_unused`, `remainingCents: null`, and `manualFallbackRequired: true`.

## Least-Privilege & Safety Boundaries

- **Default-off**: `createLyftBenefitsAdapter({ enabled = false })` fails closed when disabled (`adapter_disabled`) and makes zero calls to `authorize`, any external provider, or storage.
- **Explicit authorization gate**: When `enabled: true`, an `authorize({ actor, action, scope })` callback is mandatory. Every operation checks least-privilege read/local-record scopes (`lyft:benefits:read`, `lyft:manual:record`, `lyft:receipt:ingest`, `lyft:issuer:ingest`). No Lyft write scopes exist.
- **Duplicate, stale, and concurrent safety**:
  - Duplicate `confirmationId`, `rideId`, and `eventId` records are ignored idempotently (`duplicate: true, applied: false`).
  - Manual confirmations and direct provider balance snapshots with `observedAt` older than an existing snapshot are ignored as `stale: true` so out-of-order updates cannot overwrite fresher state.
  - Concurrent `syncDirectProvider` calls coalesce onto the single in-flight promise.
- **Resilient provider boundary**: Provider timeouts, rejections, auth denials, and malformed payloads never throw unhandled errors or erase previously verified records; they transition provider status to `failed` and preserve manual/receipt fallback.
- **Privacy & telemetry**: Ride/receipt normalization discards extraneous fields (driver names, pickup/dropoff locations, emails, payment card numbers). Optional `onTelemetry` emits only sanitized metadata and catches telemetry errors so telemetry failure never alters or retries an operation.

## Remaining Live & Manual Prerequisites

Before mounting `src/benefits/lyft.js` in `src/worker.js` or wiring it into the `#106` dashboard:

- [ ] Owner approval for mounting benefit routes and D1 persistence migrations for entitlements, manual confirmations, and deduplicated receipt/issuer summaries.
- [ ] Integration with authorized read-only email receipt intake (if enabled under separate owner consent) using privacy-preserving local parsing.
- [ ] Confirmation of whether any future official Lyft consumer read-only API becomes available at $0 additional cost; until then, keep direct provider access explicitly `unavailable` and rely on manual Payment-tab confirmation plus authorized receipts.
- [ ] End-to-end verification in a synthetic local environment and reviewed PR checks before any deployment.

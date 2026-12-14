# Lyft Benefits: Credit Balances, Expiry, and Ride History

Issue `#109` (Parent epic `#106`) · status: **default-off adapter implemented (`src/benefits/lyft.js`); no live provider mounted**. The [manual-first benefits integration](BENEFITS.md) reuses the pure receipt reconciliation helper, with separate durable manual confirmations and stricter unknown-remainder semantics. A library partial `verified_redeemed` result does not mean the integrated entitlement is exhausted.

## Supported Authorization Investigation

Public-source verification: **2026-12-12**. No account sign-in, credentials, or live financial data were used.

| Capability | Current Official Support for Personal Consumer Accounts | Decision |
| --- | --- | --- |
| Direct Lyft consumer OAuth (`api.lyft.com/v1`, `lyft-node-sdk`) | The [official SDK](https://github.com/lyft/lyft-node-sdk) is deprecated and archived. Its historical OAuth/ride endpoints are not evidence of current supported consumer access; a supported promotional balance/expiry API was not established. | **Unavailable in this project** unless a supported, authorized, zero-cost read-only provider is separately verified and injected. Deprecation does not establish that every historical endpoint is shut down. |
| Lyft Business / Concierge API | [Official Business documentation](https://help.lyft.com/business/hc/en-us/articles/8587470351891) requires a Business Portal program, API client, and developer-approved connection. This establishes organizational program access, not access to a personal consumer wallet. | **Excluded** from this personal consumer scope. No business enrollment, entitlement, or pricing was verified; do not infer that the API itself necessarily has a fee. |
| Credential scraping / session cookies / undocumented mobile APIs | Unsupported and disallowed under `#106` / `#109` constraints. | **Strictly prohibited.** Never implement headless login, password storage, cookie extraction, or reverse-engineered mobile calls. |
| Manual balance and promotion confirmation | [Payment](https://help.lyft.com/hc/en-us/rider/articles/360043362333-Lyft-Cash) shows wallet balances and credit expiration dates. [Rewards](https://help.lyft.com/hc/en-us/all/articles/115012922867-Promotions-ride-discounts-and-Lyft-credit) shows promotion value, expiration, ride limits, and terms. | **Supported primary fallback** (`manual_confirmation`) with explicit freshness tracking; neither screen is connected automatically. |
| Authorized Lyft ride receipts | [Ride history](https://help.lyft.com/hc/en-us/all/articles/115012925627-I-m-not-getting-Lyft-emails-or-receipts) lets the owner view/export receipts. The adapter accepts normalized ride/payment evidence and discards extraneous fields. Availability of every payment component on every receipt was not established; omitted amounts remain unknown. | **Supported supplementary evidence** (`authorized_receipt`), deduplicated by `rideId` without double-counting. No email connector, raw receipt parser, or ride-history UI is implemented. |
| Posted card-issuer transactions & statement credits | Tracks card-issuer statement reimbursements separately from Lyft in-app credits. | **Supported strictly for `issuer_statement_reimbursement`**; never merged with in-app credits and never used to infer unused from absent charges. |

The historical `developer.lyft.com` documentation could not be resolved during verification; the public developer registration URL redirected to sign-in. These limits prevent a current consumer OAuth capability claim, but do not prove universal API unavailability. Keep direct access unavailable rather than scrape credentials or rely on undocumented calls.

## Manual Workflow and Evidence Limits

1. In **Payment**, inspect Lyft Cash and promotional credit balances/expiry. Record the observed amount, currency, and observation time without copying account identifiers into GitHub.
2. In **Rewards**, inspect each promotion's actual terms, expiry, eligibility, and ride limits. Do not assume a universal monthly credit or a universal 60-day expiry; the 60-day rule in the Cash help page applies to the described Business Rewards program.
3. In **Ride history**, inspect the ride receipt and whether a promotion was applied. The owner can export selected receipts if desired; this project does not trigger that email or read the inbox. Only expressly authorized, normalized evidence may be ingested.
4. Record issuer reimbursements separately from in-app discounts and wallet payments. Unknown receipt amounts and absent card charges do not prove a credit was unused.

The current reconciliation model represents monetary entitlements, not arbitrary coupons. Lyft documents that single-ride discounts can lose their unused face value after one use. Do not register such a discount as a reusable monetary balance or claim its computed remainder is spendable; use manual verification of the actual offer instead. Generic coupon eligibility/forfeiture handling remains outside this adapter.

Adapter state is in-memory and instance-local, not durable storage or a multi-owner account store. Authorization is supplied by the caller; any future composition must isolate each authorized owner's account state. The summary is a benefits reconciliation view, not an end-user ride-history listing.

## Distinguishing Credit Mechanisms (No Double-Counting)

Lyft benefits arrive through three distinct mechanisms that `src/benefits/lyft.js` keeps strictly separated:

1. **In-app promotional ride credits (`in_app_promo`)**
   - Card-partner or loyalty/promotional monetary credits use their actual observed amounts and expiration dates. No particular card benefit amount or expiry schedule is assumed.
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
| `verified_unused` | Fresh direct proof that the benefit remains unused | Fresh (`ageMs <= freshnessWindowMs`) direct provider balance or fresh owner manual confirmation from the applicable Payment/Rewards view showing remaining unused credit. |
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
- **Event clock validation**: Receipt, direct-provider ride, and issuer-event timestamps more than five minutes ahead of the trusted clock are rejected before storage/deduplication. Exactly five minutes is allowed for clock skew. Ingestion returns `invalid_input`; standalone reconciliation throws `TypeError`; provider sync returns `provider_invalid_response` without publishing any staged balance/ride updates. Corrected records can retry with the same IDs.
- **Resilient provider boundary**: Provider timeouts, rejections, auth denials, and malformed payloads never throw unhandled errors or erase previously verified records; they transition provider status to `failed` and preserve manual/receipt fallback.
- **Privacy & telemetry**: Ride/receipt normalization discards extraneous fields (driver names, pickup/dropoff locations, emails, payment card numbers). Optional `onTelemetry` emits only sanitized metadata and catches telemetry errors so telemetry failure never alters or retries an operation.

## Remaining Live & Manual Prerequisites

Before live activation (the manual-first route, encrypted persistence and local workerd/D1 tests are now implemented):

- [ ] Owner approval for the concrete rollout and reviewed additive D1 migration.
- [ ] Integration with authorized read-only email receipt intake (if enabled under separate owner consent) using privacy-preserving local parsing.
- [ ] Confirmation of whether any future official Lyft consumer read-only API becomes available at $0 additional cost; until then, keep direct provider access explicitly `unavailable` and rely on manual Payment/Rewards confirmation plus authorized receipts.
- [ ] End-to-end verification in a synthetic local environment and reviewed PR checks before any deployment.

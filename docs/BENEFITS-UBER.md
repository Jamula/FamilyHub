# Uber & Uber Eats Benefits Reconciliation

Status: **Live adapter unmounted (`enabled: false` by default); manual-first funding helper integrated; live access unverified**
Parent epic: [#106](https://github.com/Jamula/FamilyHub/issues/106) · Issue: [#108](https://github.com/Jamula/FamilyHub/issues/108)

This document records the official Uber and Uber Eats authorization and API boundaries for personal credit card benefits tracking, and describes the unmounted `src/benefits/uber.js` adapter.

---

## 1. Official Uber / Uber Eats API Capability Investigation

Family Hub permits **only official, documented, user-consented APIs** with least-privilege scopes and **$0 additional spending**. Credential scraping, password/cookie replay, and reverse-engineered mobile/private endpoints are prohibited.

| Capability | Official Consumer API Status | Findings & Limitations |
|---|---|---|
| **Uber Cash wallet balance** | **Unsupported in this integration** | The investigated public consumer documentation does not establish an authorized personal Uber Cash balance or wallet-ledger read capability. Do not treat other payment or partner surfaces as consumer read access. |
| **Expiring card-linked credit grants** (e.g., monthly card Uber Cash) | **Unsupported in this integration** | The investigated public consumer documentation does not establish read access to credit grant amounts, card source slots, or expiration timestamps. |
| **Uber Eats personal order history** | **Unsupported in this integration** | Official Eats Marketplace APIs manage partner stores, menus and orders; access may require written approval. This does not establish personal consumer order-history access. |
| **Uber One membership credits & billing status** | **Unsupported in this integration** | The investigated public consumer documentation does not establish read access to Uber One subscription status, renewal dates, or card reimbursement eligibility. |
| **Uber Rides trip history** | **Limited documentation; live access unverified** (`history` scope, legacy v1.2) | Official scopes describe historical trip times, product type and city information, not wallet funding splits. The API overview references history, but its endpoint reference currently redirects to general ride-request documentation. `request_receipt` is privileged, restricted to app-originated rides, and explicitly prohibits aggregating receipt information. Receipt-reference URLs currently return 404; no receipt or history endpoint was called. |
| **Uber for Business Receipts API** | **Excluded** | `/business/trips/{trip_id}/receipt` and `/business/orders/{order_id}/receipt` cover organization/company profiles only; personal rides and personal Eats orders are excluded. |
| **Authorized email receipts** | **Supported adapter fallback; connector not activated** | Owner-authorized, normalized receipts supplied by an explicitly consented upstream connector can provide totals and funding evidence when present. Do not assume every receipt includes an Uber Cash/card split, a `$0.00` card-charge field, or membership evidence. Missing funding evidence must remain unverified. |
| **Posted financial transactions & statement credits** | **Supported fallback** | Supplied by the financial reconciliation layer ([#111](https://github.com/Jamula/FamilyHub/issues/111)). Matches card-issuer statement credits and posted card charges, but **cannot observe fully wallet-funded Uber Cash redemptions**. |
| **Manual balance confirmation** | **Supported fallback** | Explicit owner-confirmed snapshot of current Uber Cash balance, expiring credit balance, expiry timestamp, and optional per-entitlement confirmation, with bounded freshness decay. |

### Official evidence and availability limits

Public documentation checked on 2026-12-12:

- [Riders API overview](https://developer.uber.com/docs/riders/references/api) describes OAuth and references legacy history and receipt interfaces.
- [OAuth scopes and restrictions](https://developer.uber.com/docs/riders/guides/scopes) defines `history`, `history_lite`, and privileged `request_receipt`; receipt aggregation is explicitly disallowed.
- [Eats Marketplace introduction](https://developer.uber.com/docs/eats/introduction) describes partner store/menu/order management and possible written approval, not personal account history.
- The [v1.2 history reference](https://developer.uber.com/docs/riders/references/api/v1.2/history-get) redirected to the general ride-request introduction. The [v1 receipt reference](https://developer.uber.com/docs/riders/references/api/v1/requests-request_id-receipt-get) and [investigated v1.2 receipt reference](https://developer.uber.com/docs/riders/references/api/v1.2/requests-request_id-receipt-get) returned 404.

These findings do not prove universal API absence or endpoint retirement, and do not verify this application's entitlement, consumer coverage, or production access. Unsupported capabilities remain unsupported unless an official, permitted, least-privilege read path is separately established. Do not request ride-booking scopes to work around receipt restrictions.

The injected `accountClient` contract accepts `getWalletSnapshot`, `getOrderHistory`, and `getMembershipStatus` for isolated adapter tests or a future reviewed integration. `inspectCapabilities().directApiConfigured` means at least one of those methods is configured (including a membership-only client); inspection never invokes providers and is **not** evidence of API support. Static consumer capability classifications stay unchanged. `reconcile()` evaluates each injected response independently, including explicit unsupported responses and failures. Synthetic `supported: true` responses test reconciliation, not live Uber availability.

---

## 2. Benefit Mechanics & Funding Distinctions

The adapter separates three distinct benefit mechanics so they are never conflated or double-counted:

1. **`uber_cash_credit`**: Credit deposited directly into the shared Uber Cash wallet (such as monthly card-linked Uber Cash that expires at period end).
   - Redeemed by Uber Cash wallet debits on rides or Uber Eats orders.
   - **Critical edge case**: A ride or Uber Eats order funded 100% by Uber Cash (`fully_wallet_funded`) produces **zero credit card charge**.
   - When multiple cards deposit expiring credits into the same Uber wallet, pooled Uber Cash debits are allocated deterministically by earliest expiration first (`expiresAt ASC, id ASC`) without double-counting any cent.
2. **`statement_credit`**: Card-issuer statement credit offsetting a posted Uber or Uber Eats card charge.
   - Redeemed only by a verified posted statement credit (not by Uber Cash wallet debits).
   - When a qualifying card charge has posted without a statement credit yet, the entitlement remains `unverified` with `charge_posted_credit_pending` and surfaces `pendingChargeCents` so the owner is not prompted to spend again.
3. **`membership_credit`**: Uber One membership benefit (defaults to `settlementKind: 'statement_credit'`, or `'uber_cash_credit'` when voucher/wallet settled). Tracked separately from general Uber Cash wallet credits.

Each ride or order record is classified into one of five funding types:
- `fully_wallet_funded`: `uberCashCents > 0` and `cardChargedCents === 0` (`cardChargeExpected: false`)
- `partially_wallet_funded`: `uberCashCents > 0` and `cardChargedCents > 0` (`cardChargeExpected: true`)
- `card_funded`: `uberCashCents === 0` and `cardChargedCents > 0` (`cardChargeExpected: true`)
- `promo_or_zero`: `totalCents === 0` or `promoCents >= totalCents` (`cardChargeExpected: false`)
- `unverified_funding`: `totalCents > 0` with `uberCashCents === 0`, `cardChargedCents === 0`, and `promoCents < totalCents` (`cardChargeExpected: null`); prevents a receipt sync from asserting `likely_unused`.

Credit grants, pending statement entries, and future-dated records beyond clock-skew tolerance are excluded from redemption allocation. Terminal refund, cancellation, and reversal updates resolve against transaction identity across sources before allocation. Pooled Uber Cash debits ignore charged card slots, while card-specific statement evidence requires a matching card slot or explicit entitlement identity; post-expiry statement credits may still redeem an explicitly linked entitlement or a qualifying in-period charge.

---

## 3. Evidence, Confidence Labels & Non-Inference Rules

Every reconciled entitlement reports one of four labels aligned with [#106](https://github.com/Jamula/FamilyHub/issues/106):

- **`verified_redeemed`**: Direct authoritative proof that the full entitlement was redeemed within its active period (verified Uber/Uber Eats receipt showing Uber Cash applied—including fully wallet-funded `$0` card-charge orders—supported API wallet debit, verified posted statement credit, or explicit owner manual confirmation of redemption).
- **`verified_unused`**: Fresh, authoritative confirmation that remaining unspent balance exists for the entitlement's currency and active grant period (identified expiring grants from a supported direct API wallet snapshot, or fresh owner manual grant/entitlement confirmation not superseded by newer Uber Cash receipts). Total wallet balance (`uberCashBalanceCents`) is informational only and does not prove expiring card grants exist. Explicit per-entitlement confirmations reserve their share before allocating any residual expiring pool, and post-snapshot debits are capped by confirmed remaining balances with excess carried to the next eligible entitlement.
- **`likely_unused`**: Fresh, non-authoritative corroborating signal suggesting remaining balance (for `uber_cash_credit`: fresh, complete authorized email receipt sync covering the period without full consumption or unverified-funding orders; for `statement_credit`: both fresh complete statement sync and fresh complete authorized email receipt sync showing no qualifying charge, credit, or unverified-funding order).
- **`unverified`**: Default whenever direct API access is unsupported without fresh corroborating fallback, source data is stale or errored, authorization fails for a source, a qualifying charge is still awaiting issuer credit, or **only absent credit-card charges are observed**.

Multi-currency reconciliations report monetary totals grouped by currency under `summary.totalsByCurrency`; `summary.currency`, `summary.totalRemainingCents`, and `summary.totalRedeemedCents` are populated only for single-currency (or empty) reconciliations and `null` when multiple currencies are present.

### Non-Inference Invariant
**Absent credit-card charges alone NEVER produce `verified_unused` or `likely_unused`.** Because fully wallet-funded rides and Uber Eats orders create zero card activity, an empty card statement without fresh wallet/manual/receipt corroboration always evaluates to `unverified` with reason `absent_card_charge_not_proof_of_unused`.

### Source Freshness
Every reconciliation output includes `sourceFreshness` timestamps (`observedAt`, `ageMs`, and `state`: `fresh | stale | unavailable | unsupported | error`) for `directApi`, `emailReceipts`, `statementSync`, and `manualConfirmation`. Direct API capabilities (`wallet`, `orderHistory`, `membership`) isolate failures/timeouts and evaluate freshness independently (surfaced under `sourceFreshness.directApi.capabilities`), so an error or stale/missing timestamp on one capability never discards or masks another. Snapshots older than `freshnessWindowMs` (default 24 hours) or with invalid/future timestamps beyond clock-skew tolerance degrade to `stale` and cannot assert `verified_unused` or `likely_unused`. Missing/non-array receipt or statement payload fields fail as invalid payloads, and malformed records clear completeness so unreadable evidence cannot assert `likely_unused` (while legitimate exclusions such as credit grants, pending entries, refunded receipts, reversed entries, and non-Uber charges preserve completeness).

---

## 4. Security, Privacy & Rollout Prerequisites

The live adapter in `src/benefits/uber.js` remains **unmounted and disabled by default** (`enabled: false`). The [manual-first benefits route](BENEFITS.md) reuses only its pure funding classification helper for owner-imported evidence. The route requires exact per-entitlement allocation; it does not expose automatic pooled-wallet reconciliation or connect an Uber/email account.

Before any future activation:
- Keep all benefit reconciliation strictly **owner-only** behind verified Cloudflare Access / host authorization (`benefits:uber:read`, `benefits:uber:manual_confirm`).
- Never store Uber passwords, session cookies, card numbers, raw receipt bodies, or personal financial records in public source, logs, or telemetry.
- Require explicit owner consent (`confirmManualBalance: true`) for recording manual balance confirmations, with idempotency keys (`confirmationId`) to prevent duplicate writes on retry.
- The adapter's retry/conflict cache is in memory only. A future storage implementation must enforce owner-scoped idempotency durably across instances and restarts; mocked concurrency tests do not establish durable storage behavior.
- Apply the reviewed manual-first D1 migration and activate only under a separate owner-approved rollout. Any future upstream connector ([#111](https://github.com/Jamula/FamilyHub/issues/111), [#112](https://github.com/Jamula/FamilyHub/issues/112)) needs its own scoped consent, owner-only durable storage and live proof.

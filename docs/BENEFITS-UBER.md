# Uber & Uber Eats Benefits Reconciliation

Status: **Planned / Unmounted adapter (`enabled: false` by default)**  
Parent epic: [#106](https://github.com/Jamula/FamilyHub/issues/106) · Issue: [#108](https://github.com/Jamula/FamilyHub/issues/108)

This document records the official Uber and Uber Eats authorization and API boundaries for personal credit card benefits tracking, and describes the unmounted `src/benefits/uber.js` adapter.

---

## 1. Official Uber / Uber Eats API Capability Investigation

Family Hub permits **only official, documented, user-consented APIs** with least-privilege scopes and **$0 additional spending**. Credential scraping, password/cookie replay, and reverse-engineered mobile/private endpoints are prohibited.

| Capability | Official Consumer API Status | Findings & Limitations |
|---|---|---|
| **Uber Cash wallet balance** | **Unsupported** | No public consumer OAuth endpoint exposes a personal Uber Cash balance or wallet ledger. Uber Pay / Wallet APIs are partner payment-provider funding surfaces, not consumer read APIs. |
| **Expiring card-linked credit grants** (e.g., monthly card Uber Cash) | **Unsupported** | No public consumer endpoint exposes credit grant amounts, card source slots, or expiration timestamps. |
| **Uber Eats personal order history** | **Unsupported** | Uber Eats APIs (Marketplace, Orders, Menus, Stores) are strictly merchant/restaurant/retail partner surfaces requiring written partner approval. No consumer order-history API exists. |
| **Uber One membership credits & billing status** | **Unsupported** | No public consumer endpoint exposes Uber One subscription status, renewal dates, or card reimbursement eligibility. |
| **Uber Rides trip history** | **Limited** (`history` scope, legacy v1.2) | `GET /v1.2/history` returns basic trip metadata (timestamps, city, product ID) without payment-method splits or Uber Cash debits. `GET /v1.2/requests/{request_id}/receipt` is restricted to trips originated by the calling app; Uber explicitly prohibits aggregating receipts across all trips. |
| **Uber for Business Receipts API** | **Excluded** | `/business/trips/{trip_id}/receipt` and `/business/orders/{order_id}/receipt` cover organization/company profiles only; personal rides and personal Eats orders are excluded. |
| **Authorized email receipts** | **Supported fallback** | Owner-authorized email receipts (supplied by an explicitly consented upstream mail connector) contain Uber/Uber Eats totals, Uber Cash applied, card amount charged (including `$0.00` card charge on fully wallet-funded orders), and Uber One renewals. |
| **Posted financial transactions & statement credits** | **Supported fallback** | Supplied by the financial reconciliation layer ([#111](https://github.com/Jamula/FamilyHub/issues/111)). Matches card-issuer statement credits and posted card charges, but **cannot observe fully wallet-funded Uber Cash redemptions**. |
| **Manual balance confirmation** | **Supported fallback** | Explicit owner-confirmed snapshot of current Uber Cash balance, expiring credit balance, expiry timestamp, and optional per-entitlement confirmation, with bounded freshness decay. |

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

Each ride or order record is classified into one of four funding types:
- `fully_wallet_funded`: `uberCashCents > 0` and `cardChargedCents === 0` (`cardChargeExpected: false`)
- `partially_wallet_funded`: `uberCashCents > 0` and `cardChargedCents > 0` (`cardChargeExpected: true`)
- `card_funded`: `uberCashCents === 0` and `cardChargedCents > 0` (`cardChargeExpected: true`)
- `promo_or_zero`: `uberCashCents === 0` and `cardChargedCents === 0` (`cardChargeExpected: false`)

Refunded or cancelled receipts/orders and reversed statement credits are excluded from redemption totals.

---

## 3. Evidence, Confidence Labels & Non-Inference Rules

Every reconciled entitlement reports one of four labels aligned with [#106](https://github.com/Jamula/FamilyHub/issues/106):

- **`verified_redeemed`**: Direct authoritative proof that the full entitlement was redeemed within its active period (verified Uber/Uber Eats receipt showing Uber Cash applied—including fully wallet-funded `$0` card-charge orders—supported API wallet debit, verified posted statement credit, or explicit owner manual confirmation of redemption).
- **`verified_unused`**: Fresh, authoritative confirmation that remaining unspent balance exists (supported direct API wallet snapshot within freshness window, or fresh owner manual balance confirmation not superseded by newer Uber Cash receipts).
- **`likely_unused`**: Fresh, non-authoritative corroborating signal suggesting remaining balance (for `uber_cash_credit`: fresh, complete authorized email receipt sync covering the period without full consumption; for `statement_credit`: both fresh complete statement sync and fresh complete authorized email receipt sync showing no qualifying charge or credit).
- **`unverified`**: Default whenever direct API access is unsupported without fresh corroborating fallback, source data is stale or errored, authorization fails for a source, a qualifying charge is still awaiting issuer credit, or **only absent credit-card charges are observed**.

### Non-Inference Invariant
**Absent credit-card charges alone NEVER produce `verified_unused` or `likely_unused`.** Because fully wallet-funded rides and Uber Eats orders create zero card activity, an empty card statement without fresh wallet/manual/receipt corroboration always evaluates to `unverified` with reason `absent_card_charge_not_proof_of_unused`.

### Source Freshness
Every reconciliation output includes `sourceFreshness` timestamps (`observedAt`, `ageMs`, and `state`: `fresh | stale | unavailable | unsupported | error`) for `directApi`, `emailReceipts`, `statementSync`, and `manualConfirmation`. Snapshots older than `freshnessWindowMs` (default 24 hours) or with invalid/future timestamps beyond clock-skew tolerance degrade to `stale` and cannot assert `verified_unused` or `likely_unused`.

---

## 4. Security, Privacy & Rollout Prerequisites

`src/benefits/uber.js` is **unmounted and disabled by default** (`enabled: false`). The production Worker does not import, route, or execute it.

Before any future activation:
- Keep all benefit reconciliation strictly **owner-only** behind verified Cloudflare Access / host authorization (`benefits:uber:read`, `benefits:uber:manual_confirm`).
- Never store Uber passwords, session cookies, card numbers, raw receipt bodies, or personal financial records in public source, logs, or telemetry.
- Require explicit owner consent (`confirmManualBalance: true`) for recording manual balance confirmations, with idempotency keys (`confirmationId`) to prevent duplicate writes on retry.
- Provision reviewed owner-only D1 storage and wire approved upstream connectors ([#111](https://github.com/Jamula/FamilyHub/issues/111), [#112](https://github.com/Jamula/FamilyHub/issues/112)) under a separate, explicitly approved rollout.

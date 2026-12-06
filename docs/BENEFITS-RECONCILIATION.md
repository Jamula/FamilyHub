# Benefits Financial Reconciliation

`createBenefitsReconciliationEngine` (`src/benefits/reconciliation.js`) is a default-off, unmounted financial reconciliation module for [issue #111](https://github.com/Jamula/FamilyHub/issues/111) under [epic #106](https://github.com/Jamula/FamilyHub/issues/106). The production Worker does not import, mount, or execute it.

## Scope and Default-Off Posture

- `createBenefitsReconciliationEngine()` defaults to `enabled: false`. While disabled, `reconcile()` returns `{ ok: false, status: 'unavailable', reason: 'benefits_reconciliation_disabled', manualFallbackRequired: true }` without invoking any authorization or provider callbacks.
- Enabling the engine requires an explicit boolean `enabled: true` and an `authorize` function. Invalid configuration throws immediately.
- All outputs and exported constants are deeply frozen (`Object.freeze`) and stateless across concurrent `reconcile()` calls.

## Least-Privilege Authorization and Privacy Boundaries

- Every `reconcile()` call invokes `authorize(principal, { action: 'benefits:reconcile', accountIds })` before processing financial records. Denied decisions (`false` or `{ allowed: false }`) and thrown/rejected authorization errors fail closed with `status: 'unauthorized'`.
- Supplementary email receipts require a separate `authorize(principal, { action: 'email_receipts:read', accountIds })` check. If denied or throwing, email receipts are excluded from matching and the `emailReceipts` source freshness reports `unauthorized`.
- Raw 13–19 digit card numbers (PANs, with or without spaces/hyphens) are rejected in account identity normalization, benefit definitions, transactions, and receipts. Only stable opaque account IDs (`accountId`), explicit alias mappings (`accountAliases`), and optional 4-digit masks (`cardLast4`) are accepted.
- Tests use synthetic fixtures only. No real family financial accounts, statements, emails, credentials, or paid third-party APIs are used.

## Matching Model

- **Stable account identity**: `accountAliases` maps replaced or secondary physical card IDs onto a single canonical `accountId` while retaining distinct per-entitlement `benefitId` entries so separate benefits are not conflated or double-counted.
- **Monthly and annual windows**: Supports UTC calendar months (`monthly`), calendar years (`annual`), and cardmember anniversary years (`annual` with `anniversaryMonth`/`anniversaryDay`, clamping Feb 29 to Feb 28 in non-leap years). Window bounds are half-open (`[start, end)`). Callers may pass `windowDate` separately from `asOf` to reconcile a prior period using current freshness timestamps.
- **Pending-vs-posted deduplication**: Inactive records (`voided`, `reversed`, `cancelled`) are ignored; duplicate posted transaction IDs are deduplicated idempotently (with payload conflicts flagged as rejected records). Pending transactions are paired 1-to-1 with posted settlements via:
  1. explicit `pendingTransactionId`,
  2. matching `authorizationCode` (allowing tip/final-amount settlement differences), or
  3. heuristic match (same canonical account, type, exact `amountCents`, compatible merchant tokens, within `pendingSettlementDays`).
  Unmatched pending transactions never count as verified redemptions or unused benefits.
- **Charges, refunds, and statement credits**: All monetary math uses integer cents (`amountCents`). Posted refunds net against qualifying charges. Statement credits support full reimbursements, partial credits, multiple partial credits accumulating to the entitlement cap, over-cap charges (`outOfPocketCents`), and cross-boundary delayed credits within `creditGraceDays` without double-counting across adjacent windows.
- **Supplementary email receipts**: Authorized email receipts corroborate posted card charges (without double-counting) and surface wallet-funded purchases (`paymentMethod: 'wallet'` or `walletFundedCents > 0`) where no card charge exists.

## Reconciliation Status Taxonomy

The engine strictly distinguishes four canonical statuses and never infers `unused` merely from missing card transactions:

| Status | Confidence | Conditions |
|---|---|---|
| `verified_redeemed` | `high` | Posted statement credit(s) allocated to the benefit (full or partial, with no open unreimbursed charge or unmatched pending transaction), or a fresh authoritative provider status confirming redemption. |
| `verified_unused` | `high` | Fresh authoritative provider status explicitly attesting `unused` with zero conflicting posted charges, credits, pending transactions, or receipts. |
| `likely_unused` | `medium` | Card-statement-only benefit (`allowsWalletFunding: false`) where **both** the card transaction feed and authorized email receipt source are `fresh` and `complete` covering the window with zero activity. |
| `unverified` | `medium` / `low` / `none` | Missing card transactions alone, wallet-channel benefits without authoritative provider confirmation, wallet-funded purchases evidenced only by email receipts (`wallet_funded_receipt_only`), pending transactions, delayed or missing statement credits, stale/incomplete/unavailable sources, malformed records, or conflicting evidence. |

When `status` is `unverified`, `remainingCents` is `null` so downstream views do not misreport an unverified entitlement as confirmed unused balance.

## Synthetic Verification Limits and Live Prerequisites

Automated unit and concurrency tests validate pure reconciliation behavior, authorization enforcement, deduplication, window boundaries, and malformed/stale inputs using synthetic fixtures only. They do not verify any live bank aggregator, card issuer API, Gmail/email receipt connector, D1 persistence schema, or Worker HTTP route.

Before live activation (separate explicitly approved rollout, $0 additional spending):
1. Connect supported, least-privilege, user-consented transaction and email-receipt sources with explicit sync freshness and completeness metadata.
2. Add reviewed storage/schema for stable account alias mappings and benefit entitlement definitions without persisting raw PANs or raw receipt bodies.
3. Verify Cloudflare Access / per-member authorization wiring, manual fallback UI, and explicit owner approval before enabling outside tests.

# Benefits Financial Reconciliation

`createBenefitsReconciliationEngine` (`src/benefits/reconciliation.js`) is a default-off, unmounted financial reconciliation module for [issue #111](https://github.com/Jamula/FamilyHub/issues/111) under [epic #106](https://github.com/Jamula/FamilyHub/issues/106). The production Worker does not import, mount, or execute it.

## Scope and Default-Off Posture

- `createBenefitsReconciliationEngine()` defaults to `enabled: false`. While disabled, `reconcile()` returns `{ ok: false, status: 'unavailable', reason: 'benefits_reconciliation_disabled', manualFallbackRequired: true }` without invoking any authorization or provider callbacks.
- Enabling the engine requires an explicit boolean `enabled: true` and an `authorize` function. Invalid configuration throws immediately.
- All outputs and exported constants are deeply frozen (`Object.freeze`) and stateless across concurrent `reconcile()` calls.

## Least-Privilege Authorization and Privacy Boundaries

- Every `reconcile()` call deeply snapshots the input payload (benefits, transactions, receipts, provider statuses, aliases, and source metadata) and `context.principal` before awaiting authorization, ensuring concurrent caller mutations cannot alter the authorized account scope or processed records.
- Every `reconcile()` call invokes `authorize(principal, { action: 'benefits:reconcile', accountIds })` against the snapshotted principal and account scope before processing financial records. Denied decisions (`false` or `{ allowed: false }`) and thrown/rejected authorization errors fail closed with `status: 'unauthorized'`.
- Supplementary email receipts require a separate `authorize(principal, { action: 'email_receipts:read', accountIds })` check. If denied or throwing, email receipts are excluded from matching and the `emailReceipts` source freshness reports `unauthorized`.
- Raw 13–19 digit card numbers (PANs, with or without spaces/hyphens) are rejected in account identity normalization, benefit definitions, transactions, and receipts. Only stable opaque account IDs (`accountId`), explicit alias mappings (`accountAliases`), and optional 4-digit masks (`cardLast4`) are accepted.
- Tests use synthetic fixtures only. No real family financial accounts, statements, emails, credentials, or paid third-party APIs are used.

## Matching Model

- **Stable account identity**: `accountAliases` maps replaced or secondary physical card IDs onto a single canonical `accountId` while retaining distinct per-entitlement `benefitId` entries so separate benefits are not conflated or double-counted.
- **Monthly and annual windows**: Supports UTC calendar months (`monthly`), calendar years (`annual`), and cardmember anniversary years (`annual` with `anniversaryMonth`/`anniversaryDay`, clamping Feb 29 to Feb 28 in non-leap years). Window bounds are half-open (`[start, end)`). Callers may pass `windowDate` separately from `asOf` to reconcile a prior period using current freshness timestamps.
- **Timestamp validation and deduplication**: All timestamps are validated against ISO/UTC syntax and JavaScript's representable `Date` range. Transactions and receipts dated beyond `asOf + maxFutureSkewMs` are rejected rather than affecting balances, marking the corresponding source feed `incomplete`. Inactive records (`voided`, `reversed`, `cancelled`) are ignored; duplicate transaction IDs and duplicate receipt IDs are deduplicated idempotently only when all normalized matching fields match, while conflicting payloads for the same ID are flagged as rejected records (marking source freshness `incomplete`). A conflicting transaction ID is quarantined in its entirety before settlement matching or monetary allocation, regardless of input order; a later identical copy cannot restore it. Its account, entitlement, window, and linked-charge associations still identify affected benefits requiring manual review, without crediting the disputed amount. Pending transactions are paired 1-to-1 with posted settlements via:
  1. explicit `pendingTransactionId`,
  2. matching `authorizationCode` (allowing tip/final-amount settlement differences), or
  3. heuristic match (same canonical account, type, exact `amountCents`, compatible merchant tokens, within `pendingSettlementDays`).
  Unmatched pending transactions never count as verified redemptions or unused benefits.
- **Quarantine attribution**: A rejected malformed or future-dated same-ID copy also quarantines its otherwise valid counterpart; unsafe rejected payloads are not retained as evidence. Disputed charges remain non-allocatable candidates for refund and adjacent-window credit attribution. Account-scoped, same-type settlement links are indexed and their conflict scopes cached, including absorbed pending records and credit settlements; `linkedChargeId` targets remain restricted to charges. Resolved linked ownership and charge windows take precedence over merchant/date fallback, while contradictory explicit benefit IDs remain conflicts. Invalid refund ownership or chronology also preserves transaction-window conflict scope, and ambiguous unlinked refunds retain their candidate charges' benefit/window associations. Exact refund ties involving a quarantined charge remain unresolved even when benefit IDs agree. A settlement explicitly referencing a quarantined pending ID, or matching a disputed pending fallback candidate, cannot consume another pending transaction through fallback matching.
- **Charges, refunds, statement credits, and shared-merchant attribution**: All monetary math uses integer cents (`amountCents`). Posted refunds net against qualifying charges on the same canonical account (including explicit `linkedChargeId` references). Explicit `benefitId` and `linkedChargeId` associations take precedence over heuristic merchant matching so credits tied to one entitlement are not consumed by another via merchant fallback. Statement credits support full reimbursements, partial credits, multiple partial credits accumulating to the entitlement cap, over-cap charges (`outOfPocketCents`), and cross-boundary delayed credits within `creditGraceDays`. Cross-boundary credits are attributed consistently across adjacent windows—prior-window settlements are not double-counted in the next period, and ambiguous cross-boundary attribution remains `unverified`. Credit grace-window checks apply only to outstanding unreimbursed charge amounts. When multiple entitlements on the same account share a merchant, monetary amounts are allocated at most once while shared-merchant activity detection remains separate so unattributed entitlements stay `unverified` rather than falsely reporting `likely_unused`.
- **Window-scoped provider observations**: Provider status observations are retained per account, benefit, and window rather than letting a newer period overwrite prior-window evidence. An observation with an explicit `windowKey` applies only to that matching window; a window-less observation applies only to the window containing its `observedAt` timestamp, so retrospective attestations for prior periods require an explicit matching `windowKey`. Fresh authoritative provider redemption totals are reconciled alongside posted card credits without double-counting overlapping evidence.
- **Supplementary email receipts**: Authorized email receipts corroborate posted card charges (without double-counting) and surface wallet-funded purchases (`paymentMethod: 'wallet'` or `walletFundedCents > 0`) where no card charge exists.

## Reconciliation Status Taxonomy

The engine strictly distinguishes four canonical statuses and never infers `unused` merely from missing card transactions:

| Status | Confidence | Conditions |
|---|---|---|
| `verified_redeemed` | `high` | Posted statement credit(s) fully cover the entitlement, a fresh authoritative provider status confirms redemption (reconciled with posted credits without double-counting), or a posted partial credit has its remaining balance verified by fresh complete sources with no unresolved charges, pending transactions, wallet/receipt spend, or wallet-channel uncertainty. |
| `verified_unused` | `high` | Fresh authoritative provider status explicitly attesting `unused` for the requested window with zero conflicting posted charges, credits, pending transactions, or receipts. |
| `likely_unused` | `medium` | Card-statement-only benefit (`allowsWalletFunding: false`) where **both** the card transaction feed and authorized email receipt source are `fresh` and `complete` covering the window with zero activity (including shared-merchant activity). |
| `unverified` | `medium` / `low` / `none` | Missing card transactions alone, wallet-channel benefits without authoritative provider confirmation, wallet-funded purchases evidenced only by email receipts (`wallet_funded_receipt_only`), partial credits whose remaining balance cannot be verified (preserving `verifiedRedeemedCents` while reporting `remainingCents: null`), pending transactions, delayed or missing statement credits, ambiguous cross-boundary or shared-merchant attribution, stale/incomplete/unavailable sources, malformed or future-dated records, or conflicting evidence. |

When `status` is `unverified`, `remainingCents` is `null` (even if `verifiedRedeemedCents` records confirmed partial statement credits) so downstream views do not misreport an unverified remainder as confirmed unused balance.

Unresolved linked/refund conflicts also take precedence when independently valid credits reach the full entitlement cap. These results retain valid `verifiedRedeemedCents` and posted-credit evidence (with `redemptionProgress: 'full'` when appropriate), but report `unverified`, `reason: 'conflicting_evidence'`, `remainingCents: null`, and `manualFallbackRequired: true`. Quarantined transaction amounts never contribute verified value. Unrelated valid reimbursements remain verifiable; unrelated source incompleteness alone does not invalidate historical full-credit evidence.

Credit inspection continues after the reimbursement cap is filled, without allocating additional value, so a later linked credit on a refunded charge still requires manual review. Refunded links are inspected before shared-credit allocation exclusions, so overlapping benefits cannot hide the conflict.

## Synthetic Verification Limits and Live Prerequisites

Automated unit and concurrency tests validate pure reconciliation behavior, authorization enforcement, deduplication, window boundaries, and malformed/stale inputs using synthetic fixtures only. They do not verify any live bank aggregator, card issuer API, Gmail/email receipt connector, D1 persistence schema, or Worker HTTP route.

Before live activation (separate explicitly approved rollout, $0 additional spending):
1. Connect supported, least-privilege, user-consented transaction and email-receipt sources with explicit sync freshness and completeness metadata.
2. Add reviewed storage/schema for stable account alias mappings and benefit entitlement definitions without persisting raw PANs or raw receipt bodies.
3. Verify Cloudflare Access / per-member authorization wiring, manual fallback UI, and explicit owner approval before enabling outside tests.

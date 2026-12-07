# Benefits Dashboard: Relevance Filtering, Verification & Expiry Reminders

`src/benefits/dashboard.js` provides a default-off, unmounted aggregation, relevance-filtering, expiry-reminder, manual-confirmation, and explicit-consent write module for personal credit card benefits (#112 under epic #106).

The production Worker does not import, mount, or invoke this module. It makes zero external network calls, creates no credentials or database migrations, and incurs $0 additional spending.

## Provider-Neutral Composition (#107–#111)

`createBenefitsDashboard` accepts normalized records from any combination of upstream integrations once those modules are reviewed and integrated:

- **Benefit records (`benefits[]`)**: card/account identity (opaque synthetic IDs, never raw card numbers), merchant, category, `entitlementType` (`statement_credit`, `wallet_credit`, `promo_credit`, `membership_credit`), `promotionTermsKey`, integer cent value (`totalValueCents`), optional `perOrderCapCents` and `minimumSpendCents`, cycle window (`cycleStart`, `cycleEnd`, `expiresAt`), `writeCapability` (`supported`, `manual_only`, `unsupported`), and `evidence[]`.
- **Reconciliation records (`reconciliations[]`)**: matched by `dedupeKey` or `benefitId`, supplying posted `redemptionEvents[]` (deduplicated by `referenceId`), summary `redeemedCents`, separate `pendingCents`, `walletFundedCents` (for fully wallet-funded or fully discounted orders with no card charge), `missingCardCharge`, `status`, `authoritative`, and `evidence[]`.
- **Source freshness records (`sources[]`)**: per-source state (`available`, `stale`, `degraded`, `unavailable`, `manual_only`, `unsupported`), `lastSyncedAt`, optional `maxAgeMs` (default 24h), read/write capabilities, and safe explanatory reasons.
- **Spending profile (`profile`)**: active `subscriptions`, `habitMerchants` (with optional `typicalSpendCents`), `habitCategories`, and `mutedMerchants` / `mutedCategories`.

## Deduplication & Accounting Without Double-Counting

- Canonical deduplication uses `computeBenefitDedupeKey` over `(ownerId, accountIdentity, merchant, entitlementType, promotionTermsKey, cycleStart, cycleEnd)` (or an explicit `dedupeKey`).
- Duplicate sightings of the same card + promotion + cycle collapse into one entitlement without summing `totalValueCents`, while merging and deduplicating evidence provenance.
- Distinct physical cards (`accountIdentity`), distinct promotion terms (`promotionTermsKey`, e.g., restaurant vs. non-restaurant promos), and distinct entitlement types (`wallet_credit` vs. `statement_credit`) remain separate entitlements.
- Partial credits from distinct posted `redemptionEvents` (preferring settled over pending duplicates on the same `referenceId`) and explicit `referenceId` summaries sum without double-counting; cumulative non-reference summaries are reconciled per source and across providers without summing overlapping totals; pending charges are tracked separately and never counted as redeemed; wallet-funded redemptions do not double-count against `redeemedCents`.
- Dashboard totals separate `verifiedRemainingValueCents`, `likelyRemainingValueCents`, `actionableRemainingValueCents` (`verified + likely`, excluding expired entitlements), `unverifiedValueCents` (never added to actionable totals), `expiredUnusedValueCents`, `redeemedValueCents`, and `excludedIrrelevantValueCents`.

## Verification Statuses, Freshness & Manual Fallback

Every benefit resolves to one of four canonical statuses:

| Status | Meaning |
|---|---|
| `verified_redeemed` | Authoritative posted credit, verified wallet/promo redemption, or owner manual confirmation proves redemption (`remainingValueCents = 0`). |
| `verified_unused` | Fresh authoritative source or fresh owner manual confirmation verifies unused status. |
| `likely_unused` | Fresh source or pending transaction indicates no posted redemption yet, without authoritative balance certainty. |
| `unverified` | Source is stale, unavailable, unsupported, or `manual_only` without a fresh confirmation, or `missingCardCharge` is true without authoritative unused proof. |

Key safety guarantees:
- **Never infer unused from absent card charges** (for example, Uber Cash wallet orders or fully discounted DoorDash orders).
- **Tracker drift detection**: if a tracker (such as CardPointers) still reports `verified_unused` after posted evidence proves `verified_redeemed`, the dashboard reports `verified_redeemed` with `syncDrift: true` and never auto-writes back without explicit owner consent.
- **Stale/unavailable degradation**: stale or unavailable sources downgrade non-redeemed statuses to `unverified` and set `manualFallbackRequired: true`. Historical posted redemptions remain `verified_redeemed`.

## Relevance Filtering & No Unnecessary Purchases

- Benefits are scored and prioritized by existing spending habits: active `subscriptions` (100) > `habitMerchants` (80) > `habitCategories` (60).
- Non-habit offers (`non_habit_no_unnecessary_spend`), user-muted merchants/categories (`muted_by_user`), and offers whose `minimumSpendCents` exceeds `totalValueCents` and normal habit spend (`requires_extra_spend`) are excluded from `relevantBenefits` and never generate proactive reminders.
- Automatic purchase/order/checkout actions are categorically rejected (`403` `automatic_purchases_prohibited`).

## Configurable Month-End & Expiry Reminders

- `planExpiryReminders` and `dispatchExpiryReminders` support configurable `enabled`, `daysBeforeExpiry` (1–31, default 5), `monthEndLeadDays` (1–31, default 5), `minRemainingValueCents` (default 100), and `includeUnverified` (default `false`).
- Reminders are strictly limited to relevant, unexpired, non-redeemed benefits within the expiry or UTC month-end window. When `includeUnverified: true`, messages request manual verification rather than claiming a benefit is unused.
- Deterministic `reminderKey` (`benefit-expiry:<ownerId>:<dedupeKey>:<expiresAt>`) plus atomic reservation and in-flight deduplication guarantee at-most-once delivery across overlapping ticks and concurrent dispatches, while allowing retry after a sink failure without duplicating already-delivered reminders. Dispatching without a configured `reminderSink` returns `503` without reserving keys, and ledger-acknowledgment failures after a successful send keep the reservation non-retryable to prevent duplicate notifications.

## Authorization & Explicit Consent

- **Default-off**: `enabled` defaults to `false`; disabled instances return `503` without invoking resolvers, stores, or sinks.
- **Default-deny authorization**: all operations require a verified actor from `resolveActor` and enforce strict per-owner isolation (`ownerId` must match the authenticated actor). By default only `role === 'owner'` is permitted. Optional `authorizeRead` may grant verified non-child members read-only access to their own `ownerId` records only. Reminder dispatch, manual confirmations, and external write actions always require `role === 'owner'` matching `ownerId`.
- **Explicit consent**: `confirmBenefit` and `requestWriteAction` require `consent.approved === true`, exact scope match (`actorId`, `action`, `benefitDedupeKey`, `targetProvider`, `targetStatus`), non-expired `expiresAt`, unique `requestId`, and optional cryptographic/policy `verifyConsent`. Both enforce cross-instance idempotency via atomic store operations (`saveIfAbsent` for confirmations; `claim` / `complete` / `release` for writes).
- **Unsupported write fallback**: if a provider's `writeCapability` is `manual_only` or `unsupported` (or no `writeProvider` is configured), `requestWriteAction` refuses the write (`422` `write_unsupported_manual_required`) and returns explicit manual steps.
- **Privacy & telemetry**: raw 13–19 digit card numbers are rejected from identifiers and notes; optional `onEvent` telemetry is fail-safe and emits only aggregate/status metadata with no financial payloads or secrets.

## Remaining Integration & Live Prerequisites

Before mounting or activating this module in Family Hub:
1. Integrate reviewed upstream provider adapters and financial reconciliation (#107–#111) into a reviewed `loadSnapshot` composer.
2. Add reviewed D1 persistence migrations for manual confirmations, reminder delivery ledger, and write idempotency receipts.
3. Wire verified Cloudflare Access / `src/policy.js` actor resolution and explicit UI consent flows for manual confirmations and supported write actions.
4. Validate end-to-end behavior in local Wrangler/D1 with synthetic fixtures before any owner-approved production rollout.

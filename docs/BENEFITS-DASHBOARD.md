# Benefits Dashboard: Relevance Filtering, Verification & Expiry Reminders

`src/benefits/dashboard.js` provides default-off aggregation, relevance filtering, expiry-reminder planning, manual-confirmation, and explicit-consent write logic for personal credit card benefits (#112 under epic #106).

The Worker now mounts a **default-off read-only API adapter**, `src/benefits/api.js`. Production configuration does not enable it and no live snapshot loader is wired. The owner-only browser panel lives under **Advanced** and displays the explicit disabled/unavailable state. No provider writes, saved confirmations, notification delivery, credentials, or database migrations are introduced.

## Read-Only UI and API Increment

The separate [manual-first private page](BENEFITS.md) uses
`/api/benefits/private` and `public/private-benefits.js`, gated independently by
`BENEFITS_ENABLED`. It does not alter this panel's routes, read-only preview
contract, `BENEFITS_DASHBOARD_ENABLED` gate or missing-loader behavior.

- `GET /api/benefits` returns the existing domain dashboard view. `POST /api/benefits/preview` accepts only the five reminder settings below and returns `previewOnly: true` and `deliveryEnabled: false`. There is no write, confirmation, scheduling, or dispatch endpoint.
- The adapter requires an authenticated owner, derives the owner ID from the verified actor, rejects query parameters and client-supplied snapshots/owner IDs, bounds preview requests to 2,048 bytes, and requires same-origin JSON for previews. All responses use `Cache-Control: no-store`.
- `createBenefitsAPI({enabled, loadSnapshot, now})` accepts a trusted server-side loader for local tests and future reviewed integration. Missing, failed, or malformed loaders report unavailable rather than an empty verified portfolio. Setting `BENEFITS_DASHBOARD_ENABLED` alone is **not** sufficient for live use: the Worker deliberately has no loader.
- `public/benefits.js` renders financial values and source evidence as text, separates verified, likely, unverified nominal, and expired values, and explains excluded offers. It verifies identity before and after financial reads, discards superseded refreshes, clears data on backgrounding/errors/sign-in changes, and shares the Hub's session-lock boundary.
- Reminder settings are page-local: enabled, expiry lead days (1-31, default 5), UTC month-end lead days (1-31, default 5), minimum remaining cents (default 100), and inclusion of unverified manual-check previews (default false). Nothing is saved in browser storage. Previews never schedule or deliver reminders.
- Month-end previews include benefits whose exclusive expiry is exactly next-month midnight, not later next-month instants outside the expiry lead window. Successful previews preserve the displayed balances and evidence; errors, sign-in changes, and backgrounding still clear private content. Hidden startup/manual runs perform no reads, and obsolete responses cannot lock or overwrite newer sessions.
- Loading is on demand while Advanced is visible. Previews wait for a successful dashboard load, and edits invalidate displayed and in-flight preview results without discarding the dashboard load. Pending activity and reconciliation reasons explain that displayed remainders are before settlement, not confirmed spendable funds. Current authentication denials clear and lock immediately; body cleanup is best-effort.
- The benefits panel is excluded from automatic feedback-page captures, including retained/in-flight captures, using html2canvas's ignore marker. This does not inspect or redact screenshots the owner explicitly uploads. Expected disabled/not-connected API responses retain their explicit 503 errors and references but do not consume diagnostic storage; real loader/authentication failures remain observable.
- Manual guidance directs the owner to check the provider directly. This increment does **not** implement persisted manual confirmations, provider synchronization, or real reminder delivery; it does not by itself complete #112.

### Synthetic local verification

Use the Node version in `.nvmrc`:

```powershell
node --test test\benefits-api.test.js test\benefits-client.test.js test\benefits-dashboard.test.js test\benefits-preview.test.js
node scripts\preview-benefits.mjs
```

The preview prints a random loopback URL. It serves only synthetic fixtures and the benefits UI; it never imports the production Worker, uses Cloudflare bindings, or connects real accounts. Stop the process after checking the dashboard and preview controls. Do not use production-bound Wrangler configuration for this synthetic harness.

Run `npm run ci -- --coverage` before proposing merge and report actual line/branch coverage and deficits against the contributor standard. Local synthetic verification does not establish live provider or deployed behavior.

### Validation record for the read-only increment and review fixes

After merging the updated base and addressing both review batches, pinned Node `26.12.1` passed 72 focused API/client/domain/harness/capture/telemetry tests. A further 76 Uber, routing, identity, permission, client, and runtime tests passed for the merged integration. The final synthetic browser check verified that previewing and editing settings retain balances, edits clear obsolete previews, and the financial panel carries its capture-exclusion marker. The final asset-generation/Worker dry-run build passed. The generated fallback was verified to retain `/benefits.js`, `/parking.js`, and `/parking.html`; generated asset/version files were then restored to their committed placeholders.

After incorporating the subsequent main-branch documentation and canonical factory-repository fixes, the combined benefits and changed factory regression selection passed all 165 tests. These local results do not replace required checks or independent review of the final PR head.

| Measured component | Line coverage | Branch coverage |
|---|---:|---:|
| Read-only API | 100.00% | 100.00% |
| Benefits browser client | 100.00% | 95.52% |
| Existing dashboard domain | 98.84% | 96.09% |
| Shared telemetry | 100.00% | 86.67% |
| Existing feedback capture | 100.00% | 77.78% |

The targeted shared telemetry/capture branch measurements remain below the 90% component target; no production logic was excluded to hide those deficits. The post-merge full coverage command reported 810 tests, 768 passing, 40 failing, and 2 skipped; it is **not green**. Failures are outside the benefits increment: deployment subprocesses cannot spawn `npm` on Windows, unchanged feedback-client tests execute module imports as VM scripts, and other existing filesystem/concurrency tests fail. The full observed report was 98.36% lines and 92.95% branches, but unexecuted files and unnamed VM/subprocess sources are not all represented; this is not proof of complete repository-wide source coverage. The portable harness path is now resolved from its module URL; it was exercised locally on Windows, not on Ubuntu in this session.

`npm run ci -- --coverage` itself stops at its existing `spawnSync npm ENOENT` boundary. Its syntax/configuration phase completed, and coverage/build stages were run directly rather than claiming CI passed. On this Windows ARM64 host, missing x64 optional build binaries were restored with `npm ci --cpu=x64 --no-audit --no-fund`, and the successful dry run used the installed x64 `ESBUILD_BINARY_PATH`. Install-script approval controls were not changed. Full CI/current-head review remain prerequisites before merge; no live provider or production behavior was verified.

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

Before activating live benefits in Family Hub:
1. Integrate reviewed upstream provider adapters and financial reconciliation (#107–#111) into a reviewed `loadSnapshot` composer.
2. Add reviewed D1 persistence migrations for manual confirmations, reminder delivery ledger, and write idempotency receipts.
3. Preserve the API's verified Cloudflare Access / `src/policy.js` owner boundary and add exact UI consent flows for persisted manual confirmations and supported write actions.
4. Add an owner-private delivery path with durable duplicate-run protection; do not route financial reminders to shared family/parents rooms.
5. Validate end-to-end behavior in local Wrangler/D1 with synthetic fixtures before any separately owner-approved production rollout.

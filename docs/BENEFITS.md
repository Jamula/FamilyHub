# Private card benefits: manual-first integration

Epic [#106](https://github.com/Jamula/FamilyHub/issues/106). This candidate wires
owner-private HTTP APIs, a dashboard, encrypted D1 persistence, exact-review
consent and opt-in private reminders. **It is not deployed or activated.**
`BENEFITS_ENABLED` must equal the string `true`; it remains absent/off in the
committed runtime configuration. No live financial/provider connection exists.

## Owner workflow and evidence

After a separately approved activation, the owner can open **Advanced > Private
card benefits**, add a manual benefit or replace the dataset with normalized JSON,
review the exact change, and explicitly save it. A manual addition also uses a
complete dataset replacement: **all previous confirmations are cleared**. Keep
corrections/evidence in the reviewed import, then reconfirm current balances.
Preferences and reminder settings are preserved by imports.
The basic manual form does not capture conditional minimum-spend terms. Use the
reviewed JSON import with explicit `minimumSpendCents` for those offers; do not
enter a conditional offer as an unconditional grant.

The four statuses are `verified_redeemed` (exhausted, zero remaining),
`verified_unused` (fresh explicit owner confirmation of remaining value),
`likely_unused` (fresh positive tracker suggestion without conflicting activity),
and `unverified` (unknown remaining balance). Confirmation/unused tracker
freshness is 24 hours; historical completed redemptions remain recorded.
Confirmed partial redemption can coexist with an unknown remainder. Unknown,
expired, irrelevant and informational balances never inflate available totals.
Totals stay grouped by currency; there is no exchange-rate conversion.

**All imported evidence is owner-attested, not independently provider-verified.**
Selecting a provider label does not connect it, establish complete financial
coverage or grant authority. Posted charges without reimbursement, pending
charges and absent card activity do not prove unused benefits. A tracker still
showing unused after full redemption produces a drift warning, not a remote write.
Use only existing subscriptions/habits; the dashboard never purchases anything.

Statement/membership records reuse financial reconciliation. Lyft receipt
interpretation, Uber funding classification and DoorDash promo-unit accounting
reuse existing domain helpers. An explicit statement expiry before calendar
cycle end excludes later charges; later credits must have an eligible earlier
charge. Credit attribution is bounded by eligible reconciled net charges and
prior allocations. Explicitly linked credits reserve their charge capacity before
unlinked credits are distributed, and each credit can use only charges posted
at or before that credit. Rejected overclaims cannot consume the grant cap and
hide later valid credits. Early-expiry allocation uses one bounded shared
reconciliation pass: original credit amounts must fit remaining eligible net
charges before the grant cap applies, and unlinked allocations retain the
reconciler's 14-day credit-to-charge window. Linked credits retain their existing
explicit-link eligibility. The library's stricter capacity mode is used only
for early-expiring manual-first grants; ordinary reconciliation keeps its default
behavior. Next-cycle charges remain available for delayed-credit ambiguity checks,
but cannot consume the earlier grant. Full valid credits do not override the
reconciler's conflicting-evidence status; historical redeemed amounts remain
visible while the remaining balance stays unknown. An unsupported credit remains unverified. Historical redeemed
and forfeited promo value survives freshness expiry and an unknown manual remainder,
while uncertain remaining balances become unknown.
Manual promotion confirmations retain previously known forfeiture when the
remaining balance becomes unknown. A later explicit correction can replace that
amount; an uncertain observation cannot claim redeemed value that exceeds the
grant after known forfeiture, including forfeiture from imported evidence.
Preview and commit both validate this budget before any state is saved.
A newer redeemed tracker observation makes an older unused confirmation's
remaining balance unknown, without erasing recorded redemption or forfeiture;
the owner must reconfirm that balance. Tracker drift uses the latest tracker observation,
and warns only when it still says unused at or after the redemption observation.
For DoorDash, a smaller discounted order consumes
one unit and forfeits its unused cap: a $6.50 redemption of a $10 unit records
$6.50 redeemed and $3.50 forfeited, not $10 redeemed. Manual promo confirmations
require explicit remaining cents representing whole remaining units.

Non-expiring purchased/gift wallet cash is `wallet_cash`, with `expiresAt: null`.
It is informational, never an additional expiring grant or reminder candidate.
Do not import pooled wallet totals as additional expiring grants. Wallet/promo
evidence must identify its exact entitlement; automatic pooled-wallet allocation
and raw receipt/email ingestion are not exposed by this manual-first API.

## Normalized import contract

The envelope is `{benefits: [...], evidence: [...], accountAliases: {...}}`;
`evidence` and `accountAliases` default to empty. Maximum request size is
**256 KiB**, including JSON/review envelope, and **500 combined benefit,
evidence and alias records** before duplicate collapse. Entire malformed batches
are rejected, never truncated. Unknown fields, authority/owner overrides,
credentials and raw card-number patterns are rejected. Do not submit raw
statements, email bodies, addresses, screenshots or provider identifiers.

Identifiers are case-sensitive opaque strings of at most 80 ASCII letters,
digits, underscores or hyphens, beginning with a letter. Prototype-related names
are forbidden. Use fictional/local labels, not account numbers. Aliases map one
physical representation to one canonical account; chains/cycles are rejected.
Identical same-account/terms/type/currency/cycle sightings collapse without
summing grants. Conflicting definitions reject the import. Distinct card accounts,
promotion terms, currencies and entitlement mechanisms stay separate.
Generated compact keys use an encoding that cannot create card-number-like digit
runs; this does not relax validation of imported identifiers or raw card numbers.

| Benefit field | Contract |
| --- | --- |
| `id`, `accountIdentity`, `promotionTermsKey` | Required opaque identifiers |
| `cardLabel`, `title` | Required trimmed text, at most 160 characters |
| `merchant`, `category` | Trimmed text, at most 80 characters; case-folded; category defaults to `general` |
| `provider` | `manual` (default), `cardpointers`, `uber`, `lyft`, `doordash`; labels only |
| `entitlementType` | `statement_credit`, `membership_credit`, `wallet_credit`, `promo_credit`, `wallet_cash` |
| `totalValueCents`, `currency` | Integer 0-100000000 (positive for statement/membership credits) and an explicit uppercase three-letter string code; no coercion |
| `cycleStart`, `cycleEnd` | Strict UTC ISO instants with seconds, optional milliseconds; half-open window |
| `expiresAt` | Defaults to cycle end; must fall after start and at/before end; null only for cash |
| `cadence` | `monthly` (default) or `annual`; statement/membership windows must match |
| `minimumSpendCents` | Integer cents, default 0; extra-spend offers are excluded |
| `perOrderCapCents`, `maxRedemptions` | Optional cap; units default 1, maximum 100 |

Statement/membership windows currently require exact UTC calendar months/years.
Other grants may use explicit windows. DoorDash promos require `restaurant` or
`non_restaurant`, a positive cap, and total value equal to cap times unit count.
Other providers' promotions support amount-only terms: unit counts other than
one and per-order caps are rejected rather than inventing spendable remainders.
Explicit expiry instants are authoritative, not inferred from a selected timezone.

Evidence fields are `referenceId`, `benefitId`, `kind`, `amountCents` (default 0),
`occurredAt`, and optional `subtotalCents`, `cardChargedCents`, `linkedChargeId`.
Kinds are `posted_charge`, `posted_credit`, `pending_charge`, `refund`,
`wallet_redemption`, `promo_redemption`, `tracker_unused`, `tracker_redeemed`.
Timestamps cannot be future-dated; tracker observations cannot precede the target
cycle. Wallet/promo records require subtotal and card
amount, occur within the benefit's expiry window, and cannot target statement
mechanisms. Financial records cannot target wallet/promo mechanisms.
`wallet_redemption` applies only to wallet credit/cash; `promo_redemption`
applies only to promotion credit. Evidence kinds cannot be interchanged.
Inconsistent Uber funding splits are invalid input, not service outages.
The full 160-character title is preserved; DoorDash's internal label uses its
existing shorter limit without shortening the dashboard title.
Identical references collapse; conflicting reuse, including reassignment to a
different benefit, rejects the batch. Remove superseded same-reference entries
when correcting a complete snapshot.

Example (synthetic only; an import preview replaces the whole dataset):

```json
{
  "benefits": [{
    "id": "membership-dec",
    "accountIdentity": "card-a",
    "cardLabel": "Synthetic card",
    "title": "Monthly membership",
    "merchant": "streamco",
    "promotionTermsKey": "membership",
    "entitlementType": "membership_credit",
    "totalValueCents": 1500,
    "currency": "USD",
    "cycleStart": "2026-12-01T00:00:00Z",
    "cycleEnd": "2027-01-01T00:00:00Z"
  }],
  "evidence": [],
  "accountAliases": {}
}
```

## HTTP and durable consent

All routes require the Worker's verified Access identity and owner role before
benefit storage/body processing. Responses are `no-store`; mutations require
same-origin JSON and exact method allowlists.

| Route | Request / result |
| --- | --- |
| `GET /api/benefits/private` | Composed view, normalized dataset and current version |
| `GET /api/benefits/private/notices` | At most 100 generic private notices, unacknowledged first with stable ordering |
| `POST /api/benefits/private/preview` | `{action, payload, expectedVersion}`; no persistence; encrypted ten-minute review token |
| `POST /api/benefits/private/commit` | `{reviewToken, payload, requestId, confirmExactAction: true}` |
| `POST /api/benefits/private/notices/acknowledge` | `{noticeId}` scoped to the current owner |

Authenticated malformed URL escapes return `400` / `invalid_path` before identity
auditing or asset dispatch, not an unrelated external-action service warning.

The private page remains `/benefits.html`, using `public/private-benefits.js`
and `src/benefits/private-api.js`. Its existing `BENEFITS_ENABLED` gate is
independent of the read-only Advanced panel's `BENEFITS_DASHBOARD_ENABLED`.
The panel retains `/api/benefits` and `/api/benefits/preview`, its
`public/benefits.js` client and `src/benefits/api.js` adapter. Its preview remains
read-only and no snapshot loader is wired by this integration. Isolating the
manual namespace preserves both interfaces without changing either page's UX
or activating persisted actions through the read-only flag.

Preview actions are `import`, `confirm` and `settings`. Confirmation payloads
contain `benefitId`, `status` (`verified_unused`, `verified_redeemed`, `unverified`),
`redeemedCents`, `observedAt` and optional `remainingCents`. They bind the exact
entitlement/cycle and cannot overwrite a newer observation. A settings payload is
`{profile, reminders}`: profile lists are `subscriptions`, `habitMerchants`,
`habitCategories`, `mutedMerchants`, `mutedCategories`; reminder fields are
`enabled`, `timeZone`, `daysBeforeExpiry`, `monthEndLeadDays`,
`minRemainingValueCents`. Omitted settings/profile fields reset to their defaults.
The browser timestamps confirmations from the server view clock plus monotonic
elapsed time rather than the device wall clock; future-dated records remain
rejected by the API. A normal expired review discards only that review and keeps
the authenticated draft available for another preview.
Preview also checks the UTF-8 size of the compact commit envelope, including the
actual token, a full UUID and exact-consent flag. Reduce the import if that
envelope exceeds 256 KiB; a successful preview must be small enough to save.

Commit binds actor, action, exact payload digest, expiry and expected version.
Use one UUID request ID per reviewed action and retain it across ambiguous retries.
A durable matching receipt can replay after review expiry; changed contents/token
with a reused request ID conflict. A `409` version conflict requires reloading
and reviewing the current dataset, not force-saving. Re-preview after an expired
review that never committed. Storage/configuration failures return explicit `503`
errors; never assume a failed response proves no write occurred.

Migration `0011_benefits.sql` creates separate owner-scoped state, request receipts
and notices, with atomic version-conditional writes and durable deduplication.
Table creation is repeatable and can complete a partial additive application
without replacing existing state. This does not authorize applying it remotely.
State/preferences/confirmations and request receipts use existing AES-GCM vault
primitives (`GOOGLE_VAULT_KEY`) with distinct owner/version/request associated data.
This reuses encryption configuration, **not Google account access**. Owner IDs,
versions, request IDs, reminder opt-in, generic notice IDs/times and acknowledgment
metadata are not encrypted; benefit details are never shared-room records.
Notice identifiers use HMAC-SHA-256 with a domain-separated HKDF key derived
from the existing vault key, preventing offline guesses from public hashes.
Recognized benefit mutations reuse the existing restricted identity-attempt
audit, without copying financial payloads.

## Private reminders and browser privacy

Reminders default off. Explicit persisted opt-in plus a relevant, unexpired,
fresh confirmed/likely balance is required. Days/lead windows are 1-31
(default 5), minimum remaining value defaults to 100 cents, timezone to `UTC`.
An IANA timezone controls local month-end; expiry remains the explicit source
instant. Forfeited promo cents are unavailable and do not meet value thresholds.
Concurrent scheduler ticks insert at most one notice per owner/entitlement/expiry,
rechecking state version and opt-in atomically before insertion. Revocation or
dataset edits stop stale plans. Existing notices remain available for review.
Acknowledging the visible notices exposes older unacknowledged notices without
changing the page size or adding a pagination interaction.

Delivery is a fixed generic message in the dedicated owner-private page only.
There is no shared chat, push, email, calendar event, provider message or external
write. Scheduler failures emit fixed metadata without financial content.
A private benefits failure makes an otherwise successful scheduled job fail
with a fixed safe message so scheduled-error diagnostics can record it. If
shared scheduling also failed, its original error remains authoritative.
The browser verifies identity before and after financial requests, discards late
responses after identity changes, clears sensitive UI/inputs when hidden, and
uses text rendering rather than HTML injection. It uses no browser persistence,
financial URL parameters, diagnostic capture or feedback integration.
Hidden tabs cannot be re-opened by late commit/acknowledgment refreshes.
JSON parsing failures display a fixed message, never excerpts of the import.
Hiding clears errors and private inputs while restoring non-sensitive HTML form
defaults; locked pages ignore subsequent visibility events. Repeated confirmation
controls include the benefit title and card label in their accessible names
without changing visible labels or moving keyboard focus.
Amount-dependent confirmation actions reject a blank redeemed input rather than
coercing it to zero; an explicitly entered zero remains valid. A full non-promo
redemption uses the known grant value without requiring the partial-amount input.
Private notice planning also runs after a shared scheduling failure, while preserving
the original shared-job error rather than silently swallowing it.

## Verification and rollout boundary

Synthetic tests cover exact consent/replay, optimistic conflicts, cross-owner
denial, encrypted SQLite storage, separate-thread write races, reminder revocation
and deduplication, browser identity/visibility races, accounting, and actual local
workerd/D1 entry-to-reminder behavior. Automated results do not prove live
provider compatibility or real-user acceptance. See the change's validation
record for measured coverage and platform/baseline failures; full pinned CI
and independent current-head review remain required before merge.

### Implementation validation record

These are local, uncommitted candidate measurements on baseline
`3f717875642fbdba526cfa5ebe04116ed1fa6597`, using pinned Node 26.12.1.
The complete benefits selection passed **152 tests with zero skips**, including
actual local workerd/D1 HTTP behavior and independent-thread SQLite races.
`npm run build` passed asset generation and the Wrangler **dry-run only**.

Focused source coverage (line / branch / function):

| Component | Line | Branch | Function |
| --- | --- | --- | --- |
| `public/benefits.js` | 100% | 92.17% | 97.06% |
| `src/benefits/api.js` | 98.96% | 93.26% | 100% |
| `src/benefits/composition.js` | 100% | 94.44% | 98.04% |
| `src/benefits/storage.js` | 100% | 100% | 100% |
| `src/benefits/reminders.js` | 100% | 95% | 85.71% |
| `src/benefits/dashboard.js` | 98.85% | 96.12% | 98.61% |
| All selected benefits source | 98.78% | 93.42% | 97.66% |

Reproduce the focused report in PowerShell:

```powershell
$tests = (Get-ChildItem test -Filter 'benefits-*.test.js').FullName
node --test --experimental-test-coverage --test-coverage-include=src/benefits/*.js --test-coverage-include=public/*benefits.js $tests
```

**The recorded local Windows CI invocation did not pass.** `npm run ci -- --coverage` passes its
syntax phase but cannot launch bare `npm` through the existing Windows
`spawnSync(..., {shell: false})` runner (`ENOENT`). Running
`npm run test:coverage` directly produced **631 tests: 588 passed, 41 failed,
2 skipped**. Forty failures were also reproduced against unchanged HEAD:
deployment npm spawning, factory/MCP SQLite cleanup permissions, symlink
permissions, and feedback-client VM imports. The final parallel run additionally
had a synthetic loopback MCP authorization failure; its three-test file passed
when rerun alone on both candidate and unchanged HEAD. That intermittent failure
remains unexplained, not silently counted as passing. Two Chromium consent
checks were skipped; real-browser consent acceptance remains unverified locally.
No benefits tests failed in that initial implementation run.

The failed full run reported **98.38% lines, 92.82% branches, 96.34% functions**
for executed repository source. This is observational coverage, not a passing
suite or proof of the complete source inventory: never-loaded modules, VM/browser
instrumentation and child processes have limits described in [CI/CD](CICD.md).
The unchanged CardPointers library measured **88.75% branch coverage** in the
focused run, below the 90% critical-component target; that existing gap is not
remediated by this slice. No coverage target or deployment gate was weakened.

### Review corrections

Nine focused regressions reproduced defects in the original candidate and now
pass: hidden mutation completions, expired-review recovery, device clock skew,
concurrent receipt replay, early statement expiry, historical promo forfeiture
and observation freshness, secret-derived notice IDs, identity auditing and
independent private scheduling. The basic manual-form layout is unchanged;
conditional minimum-spend terms remain supported through reviewed JSON import.

The first corrected benefits selection passed **161 tests with no skips**, including
local workerd/D1 and independent-thread concurrency. Selected source measured
**98.98% lines, 93.79% branches and 97.68% functions**; the unchanged CardPointers
branch gap remains. The dry-run build passed. The local pinned CI invocation
still encounters the existing Windows bare-npm launch failure; these local
results do not override current-head required checks on GitHub.

The second review correction adds eleven regression tests for net-charge credit
allocation, repeatable additive migration, accessible control names, private JSON
errors, hidden-page defaults/locking, exact commit-envelope size, full-length
promo titles, invalid funding/definitions, evidence-derived forfeiture and
exclusive month-end boundaries. These reproduced failures before their fixes.
The approved form and keyboard-focus behavior are preserved.

The second corrected benefits selection passed **172 tests with zero skips**,
including local workerd/D1 and independent-thread concurrency. Selected source
measures **98.98% lines, 93.86% branches and 97.55% functions**.
The dry-run build passed; local canonical `npm run ci` passed syntax checks but
again failed at the existing Windows `spawnSync npm ENOENT` launcher.
The existing CardPointers branch-coverage limitation remains unchanged.

The linked-credit allocation correction adds the reported mixed linked/unlinked
case and a negative posting-time case. The reported case failed before the fix;
the focused composition suite now passes **14 tests**, and the complete benefits
selection passes **174 tests with zero skips**. Selected source measures
**98.98% lines, 93.87% branches and 97.55% functions**.

The remote branch concurrently incorporated newer `main` commits. After a
normal merge preserving that work, the complete benefits selection passed
**224 tests with zero skips**, including the allocation regressions.
Selected source measured **99.00% lines, 93.94% branches and 97.58% functions**.
CardPointers measured **89.53% branch coverage**, still below the existing
90% component target; that independent gap is not remediated by this correction.

A prior review correction rejects non-string currencies and mismatched
redemption mechanisms, preserves existing safe compact keys while encoding
unsafe digests, and retries capped reconciliation without rejected overclaims.
It also exposes older pending notices and propagates safe private scheduling
failures without replacing shared-job errors. The reported unequal-charge
linked/unlinked case was already correct and now has an exact regression.
The concurrent base integration retains both parking and benefits routes/assets
and the additive `0011_benefits.sql` migration.

On integrated baseline `4499df202c048b17830b072692e34c91c49ef045`, the combined
benefits, parking, push, reminder-delivery and reliability selection passed
**326 tests with zero skips**. Selected benefits source measured **99.00% lines,
94.06% branches and 97.60% functions**; composition and storage both reached
100% measured lines. CardPointers remains at **89.53% branches**, below its
component target. The dry-run build passed. Canonical pinned `npm run ci`
passed syntax but again failed to launch tests with `spawnSync npm ENOENT`;
the full local CI suite did not pass.

Three newly surfaced comments were also reproduced and corrected: blank
redemption input, lost manual forfeiture after an uncertain observation, and
tracker drift based on superseded or pre-redemption observations. The focused
client/composition/API selection passed **47 tests** after all three new
regressions failed before their fixes.

The final combined selection recorded **328 passed, zero failed assertions and
one cancelled workerd test**, not a passing full suite. The local workerd fixture
hit its unchanged 60-second limit in the combined run and isolated retries; a
synthetic request probe reached no fixture HTTP request before timing out.
No timeout or assertion was weakened. Executed selected source measured
**99.00% lines, 94.11% branches and 97.60% functions**; cancellation limits this
evidence. Final canonical CI passed syntax and again failed at the bare-npm
launcher before tests. The final dry-run build passed. Current-head required CI and independent review remain
mandatory before merge.

The subsequent allocation correction replaces repeated reconciliation with one
bounded pass in the shared engine, preserving original charge/refund/window
eligibility and rejecting original overclaims before capping. Its three reported
cases failed before the fix. The 500-record reproduction previously read the
owner identity 1,005 times; its regression now requires fewer than 20 reads.
The newer `main` integration preserves both manual-first and upstream-adapter
rollout restrictions when resolving the Uber documentation conflict.

The conflict-resolved combined selection passed **333 tests with zero skips or
cancellations**, including the local workerd fixture that had timed out earlier.
Selected source measured **98.98% lines, 94.11% branches and 97.60% functions**.
These passing results supersede the earlier cancelled selection without erasing
that limitation or weakening its timeout. The CardPointers component gap remains.
The integrated dry-run build passed. Canonical pinned CI again passed syntax
and failed to launch tests with the unchanged `spawnSync npm ENOENT` error.

The subsequent maintenance rebase preserves changes made only in earlier merge
commits, including migration `0011` and bounded shared credit allocation.
Integration with the newer read-only dashboard keeps its client, API and tests
unchanged, while moving the manual client/API/tests into distinct private names.
Earlier measurement tables refer to their original pre-isolation file names.

The next four-comment snapshot reproduced three missing behaviors: unsupported
non-DoorDash unit terms, manual redemption exceeding the evidence-adjusted budget,
and a newer redeemed tracker leaving an older unused confirmation verified.
Focused composition/private API verification passes **38 tests**, including
older review-token rejection without persistence and fresh owner reconfirmation.
The exact linked-overclaim displacement case already passed the bounded allocator;
its regression covers both evidence input orders without another engine change.

The final rebase onto the read-only dashboard and transaction-quarantine changes
preserves their behavior and restores the private early-expiry capacity option
without stopping credit-conflict inspection at the grant cap. The combined
benefits/parking/reminder/telemetry/capture/device selection passes **451 tests**, with
**zero failures, skips or cancellations**, including local workerd/D1 integration.
Selected benefits source measures **99.02% lines, 94.44% branches and 97.76%
functions**; both browser clients have 100% measured lines. CardPointers remains
at **89.53% branches**, below its component target. These are selected-source
measurements, not complete repository coverage. Node **26.12.1** and npm
**12.2.3** were used. `npm run ci` passes syntax, then still fails at the existing
Windows `spawnSync npm ENOENT` test-launch boundary; full pinned CI is not green.

The later review snapshot also fixes next-cycle charge filtering and malformed
authenticated paths. A coupled regression verifies that the private view preserves
the newer shared engine's conflict status even when valid credits fill the grant.
All three cases failed before correction; the final selection includes them.

No live provider discovery, credentials, subscription, deployment, remote
migration or additional spending is authorized by this implementation.
CardPointers MCP sync and all provider writes remain unavailable in this route.
The provider-specific documents describe library contracts and historical
capability research, not newly verified live integrations.

A separate owner-approved rollout must:

1. Recheck exact heads, unresolved review feedback, required checks and the
   existing deployment validation gate; never bypass a failed gate.
2. Inspect schema metadata and apply only the missing reviewed additive migration;
   verify vault configuration presence without revealing or replacing values.
3. Activate the flag only within the approved scope, preserving Access policy,
   existing aliases and credentials. Reminders still require the owner's review.
4. Verify deployed source/version and owner/non-owner behavior with harmless
   synthetic records. Report merge, deployment, configuration and live acceptance
   separately. Disabling the flag stops access/scheduling without deleting data.

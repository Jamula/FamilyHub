# CardPointers integration: capabilities, reconciliation, and safety boundaries

Issue: [#107](https://github.com/Jamula/FamilyHub/issues/107) (Parent epic: [#106](https://github.com/Jamula/FamilyHub/issues/106)).

`src/benefits/cardpointers.js` is an **unmounted, default-off**, provider-neutral
CardPointers synchronization, deduplication, reconciliation, and explicitly
authorized redemption-update module. The production Worker (`src/worker.js`)
does not import or invoke it, and this change creates no route, credential,
OAuth flow, D1 migration, or live network call.

The separate [manual-first benefits dashboard](BENEFITS.md) now accepts a strict
normalized dataset with optional tracker observations labeled owner-attested.
It does not invoke this service, accept arbitrary CLI exports, connect MCP or
mark anything redeemed in CardPointers. Its own unapplied migration and
default-off routes do not establish CardPointers entitlement or live acceptance.

## 1. Official capability investigation

### Supported read paths

1. **Official CardPointers MCP API (`https://mcp.cardpointers.com/mcp`)**
   - CardPointers publishes an official Model Context Protocol (MCP) server over
     HTTPS JSON-RPC 2.0 (`POST /mcp`) used by the official
     [`cardpointers/cli`](https://github.com/cardpointers/cli) (`@cardpointers/cli`).
   - Authentication uses a user-authorized Bearer token (obtained through
     CardPointers' official browser device-code OAuth flow or user login).
   - **Subscription constraint ($0 additional spend):** The MCP server requires
     an active **CardPointers+** subscription and returns JSON-RPC error
     `-32001` when entitlement is absent. Under Family Hub's **$0 additional
     spending** constraint, live MCP sync may only be enabled if the owner
     already holds CardPointers+; otherwise it remains unavailable and falls
     back to manual snapshots.
   - **Documented read-only MCP tools** (verified from `cardpointers/cli`):
     - `list_my_cards` — wallet cards (`status`, `bank`, `profile`, `added`)
     - `list_my_offers` — card offers (`status`, `card`, `category`,
       `expiring_days`, `type`, `bank`, `is_favorite`, `profile`, `added`)
     - `search_my_offers` — keyword search over offers
     - `recommend_card` — category/merchant card recommendations
     - `list_profiles` — linked profiles (for example P1/P2)
     - `ping` and `tools/list` — health and runtime capability discovery
2. **Manual JSON snapshot import (zero-spend offline fallback)**
   - Users can supply exported snapshots (for example `cardpointers cards --json`
     and `cardpointers offers --status all --json`, or manually entered wallet
     and benefit JSON records) with an explicit `exportedAt` timestamp via
     `createManualCardPointersAdapter`.
   - Source freshness is explicitly tagged `manual` (or `stale` once past
     `staleAfterSeconds`), with read-only capability and no external calls.

### Write (redemption update) capability status

- **No official public write or mark-redeemed API tool is currently documented**
  in the CardPointers MCP/CLI reference.
- `createCardPointersMcpAdapter` always checks runtime capability discovery via
  `tools/list` rather than assuming write support.
- Unless a verified official write tool is explicitly advertised by `tools/list`,
  configured with `allowWrites: true`, and paired with an explicit, non-expired,
  host-verified user consent record bound to the exact entitlement and target
  status, `updateRedemption` refuses to write and returns a structured
  `manual_required` fallback with user instructions.

### Explicitly prohibited paths

- No credential scraping, headless browser automation, bank-login scraping, or
  undocumented private CardPointers mobile/web endpoints.
- No automatic purchases or unconsented remote state changes.
- No full payment card numbers (13–19 digit PANs are rejected/never persisted),
  no production credentials, and no personal financial records in GitHub or logs.

## 2. Deduplication and entitlement preservation

- **Stable card account identity (`normalizeAccountIdentity`, `deduplicateCards`):**
  Duplicate sync records or physical/wallet representations of the same card
  account collapse into one `stableAccountId` (using an explicit `accountId`
  when available, or canonical `profileId + issuer + cardName + last4/openedDate`).
  Distinct card accounts—such as two cards of the same product with different
  `accountId`, `last4`, or `profileId`—always remain distinct.
- **Promotion deduplication without collapsing per-card entitlements
  (`normalizePromotionKey`, `deduplicateOffers`):**
  - Duplicate copies of the same promotion on the **same** `stableAccountId`
    collapse into a single per-card entitlement (preventing double-counting).
  - The same promotion across **different** `stableAccountId`s remains distinct
    per-card entitlements, while `promotionGroups` summarizes cross-card
    eligibility and total value without collapsing individual entitlements.
  - Explicit `capMode: 'per_use'`, `capMode: 'total'`, and unspecified cap
    semantics remain distinct promotion terms. A two-use $15 per-use offer must
    not collapse into a $15 total-cap offer. Unspecified multi-use caps remain
    unverified rather than being treated as fully reimbursed. Promotion and
    entitlement IDs change for explicitly cap-tagged offers; existing keys
    without explicit cap semantics remain unchanged.
  - Sightings of the same source offer ID on the same account and canonical
    validity window coalesce before promotion-term deduplication. Known amounts,
    spending minimums, use limits, and cap modes supply omitted terms on other
    sightings. Conflicting explicit terms collapse into one source-scoped flagged
    entitlement (`capConflict: true`), with an identity distinct from genuinely
    unspecified promotions and other conflicting source offers, reconciled as
    `unverified` with `drift: 'conflicting_cap_terms'` and no actionable remainder.
    Distinct accounts/windows and distinct source offers with different cap
    terms remain distinct. When duplicate sightings both lack freshness
    timestamps, known use counts merge by maximum rather than input order.

## 3. Reconciliation states, confidence, and evidence

`reconcileEntitlements` classifies every per-card entitlement into one of four
explicit states, accompanied by `confidence`, structured privacy-safe `evidence`,
`drift`, `sourceFreshness`, and integer-cent balances (`entitlementAmountCents`,
`redeemedAmountCents`, `remainingAmountCents`):

| State | Confidence | Meaning |
| --- | --- | --- |
| `verified_redeemed` | `high` | Authoritative posted financial reimbursement/statement credit confirms full redemption for this exact card account and period—even if CardPointers still marks the benefit active/unused (`drift: 'reimbursed_but_marked_unused'`). |
| `verified_unused` | `high` | Fresh CardPointers state shows unused/active **and** fresh authoritative financial coverage shows no matching reimbursement or pending/posted charge for the cycle (or partial credit leaves a verified remaining balance). |
| `likely_unused` | `medium` | CardPointers (or a fresh manual snapshot) reports active/unused and no matching reimbursement/charge/receipt was found, but authoritative financial coverage is absent, partial, or stale. |
| `unverified` | `low` / `none` | CardPointers is disabled/unavailable/stale, a charge or receipt exists without a posted credit yet, CardPointers claims `redeemed` with no posted financial credit (`drift: 'marked_redeemed_without_financial_evidence'`), or an expired benefit lacks authoritative coverage. |

### Drift case: reimbursed monthly membership still marked unused

When a monthly membership (for example a $15/month credit) has a posted charge
and a matching posted statement credit on the card account, but CardPointers
still reports `status: 'active'` (`totalUsed: 0`), reconciliation produces:
- `status: 'verified_redeemed'`, `confidence: 'high'`
- `remainingAmountCents: 0` (preventing double-counting in remaining balances)
- `drift: 'reimbursed_but_marked_unused'`
- `recommendedAction: 'mark_redeemed_in_cardpointers'`

Attempting to sync that update back to CardPointers via `updateRedemption` only
succeeds if `enabled: true`, `allowWrites: true`, an official write tool is
discovered, and host-verified user consent matches the exact entitlement.
Otherwise it returns `outcome: 'manual_required'` with manual steps.

## 4. Authorization, idempotency, and failure handling

- **Default-off:** `createCardPointersService()` defaults to `{ enabled: false, allowWrites: false }`
  and performs zero adapter or consent calls while disabled.
- **Least-privilege write consent:** `updateRedemption` requires `actor.id`,
  non-expired `consent` bound to `(consentId, actorId, entitlementId, stableAccountId, offerId, targetStatus, expiresAt)`,
  and `verifyConsent(actor, details, confirmation) === true`, with expiry
  rechecked after verification and immediately before provider dispatch.
- **Idempotency and concurrency:** Concurrent writes sharing an `idempotencyKey`
  and identical payload coalesce into a single adapter call; completed receipts
  replay without re-calling the provider; reusing an `idempotencyKey` with a
  different target returns `outcome: 'conflict'`. Definitively failed or
  undispatched writes remain retryable. A dispatched write with a timeout, abort,
  transport failure, HTTP 5xx response, or unreadable acknowledgement returns
  `outcome: 'failed'`,
  `outcomeUnknown: true`, and manual fallback instructions. Its receipt is
  retained for the service instance: the same payload replays uncertainty and a
  different target conflicts rather than dispatching again. Unknown receipts
  consume the same bounded receipt capacity as successes; no automatic recovery,
  eviction, or claim of cross-instance durability is introduced.
- **Bounded requests:** One `timeoutMs` deadline covers credential retrieval,
  fetch, and JSON response-body consumption for each MCP RPC. Caller cancellation
  also settles each stage even when an injected dependency ignores the abort
  signal. Timers and caller listeners are cleaned up; late dependency results
  cannot turn a timed-out/cancelled request into success. A monotonic elapsed-time
  check also enforces the deadline when synchronous stages delay the timer.
  Late fetch bodies and responses discarded by a post-fetch cancellation are
  cancelled. Streaming responses use an owned reader that is cancelled and
  unlocked on timeout, abort, or read failure, even if injected fetch ignores
  abort; `json()`-only test adapters remain supported. Cancellation failures
  produce only a fixed, privacy-safe warning. Local cancellation does not prove
  a remote operation stopped, and no automatic write retry is added.

## 5. Remaining live prerequisites (not performed by this change)

Before mounting or activating this module in the Family Hub runtime:
1. Verify the owner already holds a CardPointers+ entitlement (maintaining $0
   additional spend) or keep the integration in manual-snapshot mode.
2. Design and review least-privilege credential storage, per-member isolation,
   and an explicit owner consent UI/verification contract.
3. Run an explicitly authorized live `tools/list` capability check against
   `https://mcp.cardpointers.com/mcp` to confirm current tool schemas and
   whether any official write tool has been published.
4. Wire storage, financial/receipt ingestion adapters, and dashboard UI in
   separately reviewed scoped PRs and obtain real-user acceptance.

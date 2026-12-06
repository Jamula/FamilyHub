# DoorDash DashPass promotions and redemption history

Parent epic: [#106](https://github.com/Jamula/FamilyHub/issues/106) · Issue: [#110](https://github.com/Jamula/FamilyHub/issues/110)

This document records the investigation of supported DoorDash account access for
DashPass promotions and describes the unmounted, default-off adapter implemented
in `src/benefits/doordash.js`.

## 1. Investigation of supported DoorDash APIs

A review of the official DoorDash Developer Portal (`developer.doordash.com`)
confirms that DoorDash's supported public APIs are B2B partner/merchant APIs,
not consumer account APIs:

| Official DoorDash API | Audience / Purpose | Consumer DashPass promos & order history? |
|---|---|---|
| Drive API | Merchant-dispatched delivery fulfillment | No |
| Marketplace API | Approved POS / merchant store integrations | No (merchant-side orders only; requires partner application) |
| Promotion Management API | Merchants creating/updating in-store item promotions | No |
| Loyalty & Rewards Open API | Merchant/POS loyalty point preview and redemption | No |

**Conclusion:** DoorDash does **not** currently provide a public, supported
consumer OAuth API for personal accounts to list DashPass promotions, check
remaining monthly/quarterly promo counts, or fetch personal redemption history.

### Prohibited approaches

Per Family Hub security and operations constraints ($0 additional spending,
supported APIs only, least privilege, no automatic purchases):

- **No credential scraping** (never collect DoorDash passwords, session cookies,
  or MFA codes).
- **No undocumented/private mobile or web endpoints** (no reverse-engineered
  consumer GraphQL/REST calls).
- **No paid third-party screen-scraping aggregators**.
- **No automated cart/checkout actions or purchases**.

## 2. DashPass promotion rules & reconciliation edge cases

Card-linked DashPass programs (such as Chase Sapphire Reserve, Sapphire
Preferred, Sapphire Reserve for Business, Freedom, Slate, and eligible co-brand
cards) have specific rules that the adapter models explicitly:

1. **Restaurant vs. non-restaurant separation:** Restaurant promos (e.g., $5 or
   $15 monthly restaurant promo) and non-restaurant promos (e.g., one or two $10
   monthly or quarterly grocery/convenience/retail promos) live in distinct pools.
   A restaurant redemption never consumes a non-restaurant entitlement and vice
   versa.
2. **Per-order limit and single-promo-per-order cap:** Only one DashPass promo
   can be applied per order, up to `perOrderLimitCents` on the order subtotal
   (excluding taxes, fees, and tip). Unused cents from a smaller order (for
   example, a $6.50 pickup order applying a $10 promo) forfeit the remainder of
   that single redemption unit rather than rolling over. An order showing a
   higher promo discount than `perOrderLimitCents` or `subtotalCents` is capped
   at both the entitlement's per-order limit and the order subtotal (reporting
   `cappedByPerOrderLimit`, `cappedBySubtotal`, and any forfeited remainder in
   `unutilizedPerOrderCents`) and counts as one redemption unit, never two.
3. **Expiration boundaries:** Entitlements are active over `[startsAt, expiresAt)`
   and expire strictly at `now >= expiresAt` (calendar month or quarter end,
   no rollover). Redemptions occurring before `startsAt`, at/after `expiresAt`,
   or after the evaluation timestamp (`evaluatedAt`) do not count against that
   window.
4. **Fully discounted ($0 card charge) orders:** When a DashPass promo (or
   promo plus DoorDash gift/account credit) covers the entire order total (common
   on pickup orders under $10), **no credit card transaction is posted**.
   Therefore:
   - Card statements alone **cannot** distinguish a redeemed $0 order from an
     unused promo.
   - **Absence of a card charge must never be used to infer `verified_unused` or
     `likely_unused`.**
5. **Separate accounts for multiple memberships:** Multiple DashPass memberships
   (e.g., consumer vs. business card) require separate DoorDash accounts. The
   adapter keys entitlements and redemptions by synthetic `accountId` so
   entitlements are tracked independently without double-counting.

## 3. Supported workflows and evidence confidence model

Because direct consumer API access is unavailable today, `src/benefits/doordash.js`
supports three explicit pathways behind a default-off (`enabled: false`) adapter:

1. **Direct supported API slot (`directProvider`, optional):** Unconfigured by
   default (`capability: unavailable`). If DoorDash launches a supported consumer
   API in the future, an authorized provider can be injected without changing
   reconciliation semantics.
2. **Authorized receipt evidence (`receiptProvider`, optional):** Consumes
   already-sanitized, user-consented DoorDash order receipt metadata (order ID,
   category, timestamp, promo applied cents, subtotal cents, card charge cents).
   Raw email bodies, addresses, payment digits, and personal identifiers are not
   accepted or stored.
3. **Manual fallback (`recordManualFallback`):** Allows an authorized owner to
   record either a verified redemption (including `cardChargeCents: 0` for fully
   discounted orders) or a timestamped `confirm_unused` attestation (with an
   optional `remainingCount` validated against the entitlement limit and
   reconciled with subsequent redemptions), guarded by an atomic
   insert-if-absent store contract (`putManualEntryIfAbsent`) keyed by
   `idempotencyKey` so retries across instances or Worker isolates never
   duplicate records and conflicting payloads return `409`.

### Evidence & confidence labels

Every entitlement summary reports one of the four epic #106 labels plus source
freshness (`checkedAt`, `ageMs`, `isFresh`, `freshnessWindowMs`, `source`):

| Status | When assigned |
|---|---|
| `verified_redeemed` | All `maxRedemptions` units in the window are confirmed by direct API, authorized receipt, or owner manual redemption (including $0 card-charge orders). |
| `verified_unused` | Remaining units exist and a **fresh** supported direct API snapshot or **fresh** owner `confirm_unused` attestation with a timestamp in `[startsAt, now]` covers the current window (and covers `expiresAt` if expired). A fresh manual attestation supersedes a stale or pre-expiry direct snapshot, and the newer confirmation wins when both verify. |
| `likely_unused` | Remaining units exist and either a **fresh** authorized receipt sync in `[startsAt, now]` (covering `expiresAt` if expired) found no full redemption while direct API is unavailable, or a direct/manual unused confirmation in `[startsAt, now]` is stale. |
| `unverified` | No valid in-window direct API, fresh receipt sync, or manual confirmation exists — including absent/unmatched card transactions, provider failures/timeouts, pre-window or future-dated confirmations, or a manual `remainingCount` that conflicts with the entitlement limit or recorded redemptions. |

Every entitlement summary sets `absentCardChargeInferred: false`. Unmatched
card transactions are surfaced separately under `cardReconciliation.unmatchedTransactions`
with `status: unverified` and never alter promo counts.

## 4. Security, privacy, and operational boundaries

- **Default-off & unmounted:** `createDoorDashBenefitsAdapter()` defaults to
  `enabled: false`. When disabled, it returns `503` without invoking `authorize`,
  providers, or storage. `src/worker.js` does not import or mount it.
- **Fail-closed authorization:** Every enabled method calls `await authorize(actor, action)`
  and requires strict boolean `true`; any falsy value or exception returns `403`.
- **Resilient failure handling:** Direct or receipt provider errors, timeouts,
  and malformed batches are caught, bounded by `timeoutMs`, sanitized, and
  downgraded without publishing partial batch records. Store failures or
  malformed store responses return `503` rather than silently dropping manual
  redemptions.
- **Zero-dependency & `workerd`-compatible:** Uses only standard ECMAScript APIs.

## 5. Remaining live / manual prerequisites

No Worker route, D1 migration, OAuth client, email read scope, credential, or
production deployment is enabled by this change. Before any future live rollout:

1. Explicit owner approval for mounting routes and selecting a persistence schema
   (additive D1 migration for sanitized manual fallback entries and sync metadata).
2. Wiring owner-only Cloudflare Access / Family Hub policy authorization into
   the `authorize` callback.
3. Optional user-consented read-only receipt source integration (e.g., scoped
   Gmail receipt filter parser) if receipt automation is desired beyond manual
   fallback, reviewed separately under least-privilege scopes.
4. Privacy-safe OpenTelemetry metrics/logs once Worker OTel support is verified.
5. Independent review, `npm run ci`, deployment verification, and real user
   acceptance before closing #110.

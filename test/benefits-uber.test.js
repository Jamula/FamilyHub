import test from 'node:test';
import assert from 'node:assert/strict';
import {
 BENEFIT_KINDS,
 BENEFIT_STATUSES,
 FUNDING_TYPES,
 UBER_CAPABILITIES,
 classifyOrderFunding,
 createUberBenefitsAdapter
} from '../src/benefits/uber.js';

const NOW_ISO = '2026-12-15T18:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);
const FRESH_ISO = '2026-12-15T16:00:00.000Z';
const STALE_ISO = '2026-12-10T12:00:00.000Z';

const OWNER = Object.freeze({ id: 'owner-synthetic', role: 'owner' });
const OTHER = Object.freeze({ id: 'child-synthetic', role: 'child' });

const allowOwner = async (principal) =>
 principal?.id === OWNER.id && principal?.role === 'owner'
  ? { allowed: true, ownerId: OWNER.id }
  : { allowed: false };

function makeEntitlement(overrides = {}) {
 return {
  id: 'card-a-2026-12-uber-cash',
  kind: BENEFIT_KINDS.UBER_CASH_CREDIT,
  label: 'Synthetic Card A monthly Uber Cash',
  amountCents: 1500,
  currency: 'USD',
  periodStart: '2026-12-01T00:00:00.000Z',
  expiresAt: '2026-12-31T23:59:59.000Z',
  cardSlotId: 'card-slot-a',
  ...overrides
 };
}

test('default-off adapter is frozen and invokes no auth or providers', async () => {
 const adapter = createUberBenefitsAdapter({
  authorize() { throw Error('must not run'); },
  accountClient: { getWalletSnapshot() { throw Error('must not run'); } },
  receiptSource: { listReceipts() { throw Error('must not run'); } },
  statementSource: { listTransactions() { throw Error('must not run'); } },
  manualConfirmations: { getLatest() { throw Error('must not run'); }, record() { throw Error('must not run'); } }
 });
 assert.equal(adapter.enabled, false);
 assert.equal(Object.isFrozen(adapter), true);
 assert.equal(Object.isFrozen(UBER_CAPABILITIES), true);
 assert.equal(UBER_CAPABILITIES.directWalletBalance, 'unsupported');
 assert.equal(UBER_CAPABILITIES.directEatsOrderHistory, 'unsupported');
 assert.equal(UBER_CAPABILITIES.businessReceipts, 'excluded');

 for (const res of [
  await adapter.inspectCapabilities(OWNER),
  await adapter.reconcile(OWNER, { entitlements: [makeEntitlement()] }),
  await adapter.recordManualConfirmation(OWNER, { confirmManualBalance: true, confirmationId: 'c1', uberCashBalanceCents: 1500 })
 ]) {
  assert.equal(res.ok, false);
  assert.equal(res.status, 'disabled');
  assert.equal(res.code, 'adapter_disabled');
 }
});

test('configuration validation rejects invalid adapter options', () => {
 assert.throws(() => createUberBenefitsAdapter({ enabled: 'true' }), /Invalid Uber benefits configuration/);
 assert.throws(() => createUberBenefitsAdapter({ enabled: true }), /Invalid Uber benefits configuration/);
 assert.throws(() => createUberBenefitsAdapter({ enabled: true, authorize: allowOwner, now: 'bad' }), /Invalid Uber benefits configuration/);
 assert.throws(() => createUberBenefitsAdapter({ enabled: true, authorize: allowOwner, freshnessWindowMs: 0 }), /Invalid Uber benefits configuration/);
 assert.throws(() => createUberBenefitsAdapter({ enabled: true, authorize: allowOwner, timeoutMs: 60000 }), /Invalid Uber benefits configuration/);
 assert.throws(() => createUberBenefitsAdapter({ enabled: true, authorize: allowOwner, accountClient: 'invalid' }), /Invalid Uber benefits configuration/);
 assert.throws(() => createUberBenefitsAdapter({ enabled: true, authorize: allowOwner, receiptSource: {} }), /Invalid Uber benefits configuration/);
 assert.throws(() => createUberBenefitsAdapter({ enabled: true, authorize: allowOwner, statementSource: {} }), /Invalid Uber benefits configuration/);
 assert.throws(() => createUberBenefitsAdapter({ enabled: true, authorize: allowOwner, manualConfirmations: {} }), /Invalid Uber benefits configuration/);
});

test('authorization denials and throwing authorizers block all operations before provider calls', async () => {
 let providerCalls = 0;
 const adapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: async (principal) => {
   if (principal?.boom) throw Error('auth backend failed');
   if (principal?.badId) return { allowed: true, ownerId: 'bad id!' };
   return allowOwner(principal);
  },
  receiptSource: { async listReceipts() { providerCalls++; return { syncedAt: FRESH_ISO, receipts: [] }; } },
  manualConfirmations: {
   async getLatest() { providerCalls++; return null; },
   async record() { providerCalls++; return {}; }
  },
  now: () => NOW_MS
 });

 for (const badPrincipal of [OTHER, null, { boom: true }, { badId: true }]) {
  assert.equal((await adapter.inspectCapabilities(badPrincipal)).code, 'unauthorized');
  assert.equal((await adapter.reconcile(badPrincipal, { entitlements: [makeEntitlement()] })).code, 'unauthorized');
  assert.equal((await adapter.recordManualConfirmation(badPrincipal, {
   confirmManualBalance: true, confirmationId: 'c1', uberCashBalanceCents: 1500
  })).code, 'unauthorized');
 }
 assert.equal(providerCalls, 0);

 const caps = await adapter.inspectCapabilities(OWNER);
 assert.equal(caps.ok, true);
 assert.equal(caps.directApiConfigured, false);
 assert.deepEqual(caps.fallbacksConfigured, { emailReceipts: true, statementSync: false, manualConfirmation: true });
 assert.deepEqual(caps.prohibitedMethods, ['credential_scraping', 'session_cookie_replay', 'private_mobile_api']);
});

test('classifyOrderFunding distinguishes fully wallet-funded, split, card-funded, promo and rejects malformed inputs', () => {
 const walletOnly = classifyOrderFunding({ type: 'eats_order', totalCents: 1450, uberCashCents: 1450, cardChargedCents: 0 });
 assert.equal(walletOnly.product, 'uber_eats');
 assert.equal(walletOnly.fundingType, FUNDING_TYPES.FULLY_WALLET_FUNDED);
 assert.equal(walletOnly.cardChargeExpected, false);
 assert.equal(walletOnly.reconcilesUberCash, true);
 assert.equal(walletOnly.reconcilesStatementCredit, false);

 const split = classifyOrderFunding({ type: 'ride', totalCents: 2200, uberCashCents: 1500, cardChargedCents: 700 });
 assert.equal(split.product, 'uber_rides');
 assert.equal(split.fundingType, FUNDING_TYPES.PARTIALLY_WALLET_FUNDED);
 assert.equal(split.cardChargeExpected, true);
 assert.equal(split.reconcilesUberCash, true);
 assert.equal(split.reconcilesStatementCredit, true);

 const cardOnly = classifyOrderFunding({ type: 'membership_charge', totalCents: 999, uberCashCents: 0, cardChargedCents: 999 });
 assert.equal(cardOnly.product, 'uber_one');
 assert.equal(cardOnly.fundingType, FUNDING_TYPES.CARD_FUNDED);
 assert.equal(cardOnly.reconcilesUberCash, false);
 assert.equal(cardOnly.reconcilesStatementCredit, true);

 const promo = classifyOrderFunding({ product: 'uber_eats', totalCents: 0, promoCents: 1000 });
 assert.equal(promo.fundingType, FUNDING_TYPES.PROMO_OR_ZERO);
 assert.equal(promo.cardChargeExpected, false);

 assert.throws(() => classifyOrderFunding(null), /Invalid order record/);
 assert.throws(() => classifyOrderFunding({ product: 'lyft', totalCents: 100 }), /Invalid Uber product type/);
 assert.throws(() => classifyOrderFunding({ totalCents: -1 }), /Invalid monetary amount/);
 assert.throws(() => classifyOrderFunding({ totalCents: 100, currency: 'usd' }), /Invalid currency/);
 assert.throws(() => classifyOrderFunding({ totalCents: 1000, uberCashCents: 600, cardChargedCents: 500 }), /exceeds order total/);
});

test('never infers unused from absent credit-card charges alone for Uber Cash or statement credits', async () => {
 const adapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  now: () => NOW_MS
 });

 const res = await adapter.reconcile(OWNER, {
  entitlements: [
   makeEntitlement({ id: 'uber-cash-1', kind: BENEFIT_KINDS.UBER_CASH_CREDIT, amountCents: 1500 }),
   makeEntitlement({ id: 'stmt-credit-1', kind: BENEFIT_KINDS.STATEMENT_CREDIT, amountCents: 1000 }),
   makeEntitlement({ id: 'uber-one-1', kind: BENEFIT_KINDS.MEMBERSHIP_CREDIT, amountCents: 999 })
  ],
  statementSync: {
   syncedAt: FRESH_ISO,
   complete: true,
   charges: [],
   statementCredits: []
  }
 });

 assert.equal(res.ok, true);
 assert.equal(res.directApiStatus, 'unsupported');
 assert.equal(res.fallbackMode, 'receipts_and_manual');
 assert.equal(res.sourceFreshness.directApi.state, 'unsupported');
 assert.equal(res.sourceFreshness.statementSync.state, 'fresh');
 assert.equal(res.summary.unverified, 3);
 assert.equal(res.summary.verifiedUnused, 0);
 assert.equal(res.summary.likelyUnused, 0);

 for (const ent of res.entitlements) {
  assert.equal(ent.status, BENEFIT_STATUSES.UNVERIFIED);
  assert.ok(ent.reasons.includes('absent_card_charge_not_proof_of_unused'));
  assert.equal(ent.manualFallbackRecommended, true);
 }
});

test('distinguishes Uber Cash, statement credits, Uber One membership and fully wallet-funded orders without cross-contamination', async () => {
 const adapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  receiptSource: {
   async listReceipts() {
    return {
     syncedAt: FRESH_ISO,
     complete: true,
     receipts: [
      // Fully wallet-funded Eats order ($0 card charge) + exact duplicate retry
      { id: 'rcpt-eats-1', type: 'eats_order', occurredAt: '2026-12-05T19:00:00.000Z', totalCents: 1500, uberCashCents: 1500, cardChargedCents: 0 },
      { id: 'rcpt-eats-1', type: 'eats_order', occurredAt: '2026-12-05T19:00:00.000Z', totalCents: 1500, uberCashCents: 1500, cardChargedCents: 0 },
      // Refunded order must be excluded
      { id: 'rcpt-refund', type: 'eats_order', occurredAt: '2026-12-06T19:00:00.000Z', totalCents: 2000, uberCashCents: 2000, cardChargedCents: 0, refunded: true },
      // Split-funded ride: $5 Uber Cash + $12 card charge
      { id: 'rcpt-ride-2', type: 'ride', occurredAt: '2026-12-07T14:00:00.000Z', totalCents: 1700, uberCashCents: 500, cardChargedCents: 1200, cardSlotId: 'card-slot-b' },
      // Malformed receipt safely skipped
      { id: 'rcpt-bad', type: 'ride', occurredAt: 'not-a-date', totalCents: 100 }
     ]
    };
   }
  },
  statementSource: {
   async listTransactions() {
    return {
     syncedAt: FRESH_ISO,
     complete: true,
     charges: [
      { id: 'chg-one-1', merchant: 'UBER ONE MEMBERSHIP', postedAt: '2026-12-04T08:00:00.000Z', amountCents: 999, cardSlotId: 'card-slot-c' },
      { id: 'chg-non-uber', merchant: 'GROCERY MARKET', postedAt: '2026-12-04T09:00:00.000Z', amountCents: 5000 }
     ],
     statementCredits: [
      { id: 'crd-stmt-1', merchant: 'UBER TRIP CREDIT', postedAt: '2026-12-09T08:00:00.000Z', amountCents: 1000, cardSlotId: 'card-slot-b' },
      { id: 'crd-stmt-1', merchant: 'UBER TRIP CREDIT', postedAt: '2026-12-09T08:00:00.000Z', amountCents: 1000, cardSlotId: 'card-slot-b' },
      { id: 'crd-reversed', merchant: 'UBER ONE CREDIT', postedAt: '2026-12-09T08:00:00.000Z', amountCents: 999, cardSlotId: 'card-slot-c', reversed: true }
     ]
    };
   }
  },
  now: () => NOW_MS
 });

 const res = await adapter.reconcile(OWNER, {
  entitlements: [
   // Duplicate entitlement ID must be deduplicated; two distinct card slots preserved!
   makeEntitlement({ id: 'uc-card-a', amountCents: 1500, expiresAt: '2026-12-20T23:59:59.000Z', cardSlotId: 'card-slot-a' }),
   makeEntitlement({ id: 'uc-card-a', amountCents: 1500, expiresAt: '2026-12-20T23:59:59.000Z', cardSlotId: 'card-slot-a' }),
   makeEntitlement({ id: 'uc-card-b', amountCents: 1000, expiresAt: '2026-12-31T23:59:59.000Z', cardSlotId: 'card-slot-b' }),
   makeEntitlement({ id: 'stmt-card-b', kind: BENEFIT_KINDS.STATEMENT_CREDIT, amountCents: 1000, cardSlotId: 'card-slot-b' }),
   makeEntitlement({ id: 'mem-uber-one', kind: BENEFIT_KINDS.MEMBERSHIP_CREDIT, amountCents: 999, cardSlotId: 'card-slot-c' })
  ]
 });

 assert.equal(res.ok, true);
 const byId = Object.fromEntries(res.entitlements.map(e => [e.entitlementId, e]));

 // Card A Uber Cash: fully redeemed by the $15 fully wallet-funded Eats order (zero card charge)
 assert.equal(byId['uc-card-a'].status, BENEFIT_STATUSES.VERIFIED_REDEEMED);
 assert.equal(byId['uc-card-a'].redeemedCents, 1500);
 assert.equal(byId['uc-card-a'].remainingCents, 0);
 assert.equal(byId['uc-card-a'].fundingBreakdown.fullyWalletFundedOrders, 1);
 assert.ok(byId['uc-card-a'].reasons.includes('fully_wallet_funded_receipt'));

 // Card B Uber Cash: only $5 of $10 spent via split ride (no double-counting of Card A's $15!);
 // fresh complete receipt sync leaves remaining $5 as likely_unused
 assert.equal(byId['uc-card-b'].status, BENEFIT_STATUSES.LIKELY_UNUSED);
 assert.equal(byId['uc-card-b'].redeemedCents, 500);
 assert.equal(byId['uc-card-b'].remainingCents, 500);
 assert.equal(byId['uc-card-b'].partialRedemption, true);
 assert.equal(byId['uc-card-b'].fundingBreakdown.partiallyWalletFundedOrders, 1);

 // Card B statement credit: redeemed by posted $10 statement credit (not Uber Cash)
 assert.equal(byId['stmt-card-b'].status, BENEFIT_STATUSES.VERIFIED_REDEEMED);
 assert.equal(byId['stmt-card-b'].fundingBreakdown.statementCreditRedeemedCents, 1000);
 assert.ok(byId['stmt-card-b'].reasons.includes('statement_credit_posted'));

 // Uber One membership credit: charge posted, reversed credit ignored -> unverified with pendingChargeCents
 assert.equal(byId['mem-uber-one'].status, BENEFIT_STATUSES.UNVERIFIED);
 assert.equal(byId['mem-uber-one'].pendingChargeCents, 999);
 assert.ok(byId['mem-uber-one'].reasons.includes('charge_posted_credit_pending'));
});

test('manual balance confirmation supports verified_unused, post-confirmation receipt superseding, zero balance, and staleness decay', async () => {
 let latestManual = {
  confirmationId: 'manual-1',
  confirmedAt: '2026-12-15T12:00:00.000Z',
  uberCashBalanceCents: 2500,
  expiringCreditCents: 1500,
  entitlementBalances: { 'uc-partial': 1000, 'uc-zero': 0 },
  confirmedUnusedEntitlementIds: ['stmt-unused'],
  confirmedRedeemedEntitlementIds: ['uc-done', 'stmt-done']
 };
 const receipts = [
  // Spend AFTER manual confirmation reduces uc-partial from 1000 -> 400
  { id: 'rcpt-after-manual', type: 'eats_order', occurredAt: '2026-12-15T15:00:00.000Z', totalCents: 600, uberCashCents: 600, cardChargedCents: 0, entitlementId: 'uc-partial' }
 ];
 const adapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  receiptSource: { async listReceipts() { return { syncedAt: FRESH_ISO, complete: false, receipts }; } },
  manualConfirmations: { async getLatest() { return latestManual; } },
  now: () => NOW_MS
 });

 const res = await adapter.reconcile(OWNER, {
  entitlements: [
   makeEntitlement({ id: 'uc-done', amountCents: 1500 }),
   makeEntitlement({ id: 'uc-partial', amountCents: 1500 }),
   makeEntitlement({ id: 'uc-zero', amountCents: 1000 }),
   makeEntitlement({ id: 'uc-pooled', amountCents: 1500 }),
   makeEntitlement({ id: 'stmt-unused', kind: BENEFIT_KINDS.STATEMENT_CREDIT, amountCents: 1000 }),
   makeEntitlement({ id: 'stmt-done', kind: BENEFIT_KINDS.STATEMENT_CREDIT, amountCents: 1000 })
  ]
 });
 const byId = Object.fromEntries(res.entitlements.map(e => [e.entitlementId, e]));
 assert.equal(byId['uc-done'].status, BENEFIT_STATUSES.VERIFIED_REDEEMED);
 assert.equal(byId['uc-partial'].status, BENEFIT_STATUSES.VERIFIED_UNUSED);
 assert.equal(byId['uc-partial'].remainingCents, 400);
 assert.equal(byId['uc-partial'].redeemedCents, 1100);
 assert.equal(byId['uc-partial'].partialRedemption, true);
 assert.equal(byId['uc-zero'].status, BENEFIT_STATUSES.VERIFIED_REDEEMED);
 assert.equal(byId['uc-pooled'].status, BENEFIT_STATUSES.UNVERIFIED); // 1500 pool - 600 post-manual spend = 900 < 1500
 assert.equal(byId['stmt-unused'].status, BENEFIT_STATUSES.VERIFIED_UNUSED);
 assert.equal(byId['stmt-done'].status, BENEFIT_STATUSES.VERIFIED_REDEEMED);

 // Pooled manual balance >= remaining confirms verified_unused; manual zero when not expired confirms redeemed
 latestManual = {
  confirmationId: 'manual-2',
  confirmedAt: FRESH_ISO,
  uberCashBalanceCents: 1500,
  expiringCreditCents: 1500,
  confirmedUnusedEntitlementIds: ['uc-explicit-unused']
 };
 const resPooled = await adapter.reconcile(OWNER, {
  entitlements: [
   makeEntitlement({ id: 'uc-explicit-unused', amountCents: 1000 }),
   makeEntitlement({ id: 'uc-from-pool', amountCents: 1500 })
  ]
 });
 assert.equal(resPooled.entitlements[0].status, BENEFIT_STATUSES.VERIFIED_UNUSED);
 assert.equal(resPooled.entitlements[1].status, BENEFIT_STATUSES.VERIFIED_UNUSED);

 // Expired entitlement with zero manual balance stays unverified (expired_zero_balance_ambiguous)
 latestManual = {
  confirmationId: 'manual-3',
  confirmedAt: FRESH_ISO,
  uberCashBalanceCents: 0,
  expiringCreditCents: 0,
  entitlementBalances: { 'uc-expired': 0 }
 };
 const resExpired = await adapter.reconcile(OWNER, {
  entitlements: [
   makeEntitlement({ id: 'uc-expired', periodStart: '2026-11-01T00:00:00.000Z', expiresAt: '2026-11-30T23:59:59.000Z' }),
   makeEntitlement({ id: 'uc-active-zero', amountCents: 1500 })
  ]
 });
 const expById = Object.fromEntries(resExpired.entitlements.map(e => [e.entitlementId, e]));
 assert.equal(expById['uc-expired'].expired, true);
 assert.equal(expById['uc-expired'].status, BENEFIT_STATUSES.UNVERIFIED);
 assert.ok(expById['uc-expired'].reasons.includes('expired_zero_balance_ambiguous'));
 assert.equal(expById['uc-active-zero'].status, BENEFIT_STATUSES.VERIFIED_REDEEMED);

 // Stale manual confirmation degrades to unverified with stale_manual_confirmation
 latestManual = {
  confirmationId: 'manual-stale',
  confirmedAt: STALE_ISO,
  uberCashBalanceCents: 1500,
  expiringCreditCents: 1500
 };
 const resStale = await adapter.reconcile(OWNER, {
  entitlements: [makeEntitlement({ id: 'uc-stale' })]
 });
 assert.equal(resStale.sourceFreshness.manualConfirmation.state, 'stale');
 assert.equal(resStale.entitlements[0].status, BENEFIT_STATUSES.UNVERIFIED);
 assert.ok(resStale.entitlements[0].reasons.includes('stale_manual_confirmation'));
});

test('supported direct API paths reconcile wallet credits, order history dedupe, and membership status', async () => {
 const adapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  accountClient: {
   async getWalletSnapshot() {
    return {
     supported: true,
     fetchedAt: '2026-12-15T14:00:00.000Z',
     uberCashBalanceCents: 3000,
     expiringCredits: [
      { entitlementId: 'uc-direct-unused', amountCents: 1500 },
      { entitlementId: 'uc-direct-zero', amountCents: 0 },
      { entitlementId: 'uc-direct-expired', amountCents: 0 },
      { amountCents: 1000 }
     ]
    };
   },
   async getOrderHistory() {
    return {
     supported: true,
     fetchedAt: '2026-12-15T14:00:00.000Z',
     orders: [
      // Same semantic order as email receipt below (different IDs) -> must NOT double-count
      { id: 'api-order-1', product: 'uber_eats', occurredAt: '2026-12-10T18:00:00.000Z', totalCents: 1500, uberCashCents: 1500, cardChargedCents: 0, entitlementId: 'uc-api-redeemed' }
     ]
    };
   },
   async getMembershipStatus() {
    return {
     supported: true,
     fetchedAt: '2026-12-15T14:00:00.000Z',
     active: true,
     plan: 'uber_one_monthly',
     billedAmountCents: 999,
     fundedBy: 'statement_credit'
    };
   }
  },
  receiptSource: {
   async listReceipts() {
    return {
     syncedAt: FRESH_ISO,
     complete: true,
     receipts: [
      { id: 'email-dup-1', type: 'eats_order', occurredAt: '2026-12-10T18:00:00.000Z', totalCents: 1500, uberCashCents: 1500, cardChargedCents: 0, entitlementId: 'uc-api-redeemed' },
      // Post-direct-snapshot receipt reduces uc-direct-unused from 1500 -> 1000
      { id: 'email-post-snap', type: 'ride', occurredAt: '2026-12-15T16:00:00.000Z', totalCents: 500, uberCashCents: 500, cardChargedCents: 0, entitlementId: 'uc-direct-unused' }
     ]
    };
   }
  },
  now: () => NOW_MS
 });

 const caps = await adapter.inspectCapabilities(OWNER);
 assert.equal(caps.directApiConfigured, true);

 const res = await adapter.reconcile(OWNER, {
  entitlements: [
   makeEntitlement({ id: 'uc-api-redeemed', amountCents: 1500 }),
   makeEntitlement({ id: 'uc-direct-unused', amountCents: 1500 }),
   makeEntitlement({ id: 'uc-direct-zero', amountCents: 1000 }),
   makeEntitlement({ id: 'uc-direct-expired', periodStart: '2026-11-01T00:00:00.000Z', expiresAt: '2026-11-30T23:59:59.000Z' }),
   makeEntitlement({ id: 'uc-direct-pool-ok', amountCents: 500 }),
   makeEntitlement({ id: 'uc-direct-pool-short', amountCents: 1500 }),
   makeEntitlement({ id: 'mem-api', kind: BENEFIT_KINDS.MEMBERSHIP_CREDIT, amountCents: 999 }),
   makeEntitlement({ id: 'stmt-corroborated', kind: BENEFIT_KINDS.STATEMENT_CREDIT, amountCents: 1000 })
  ],
  statementSync: { syncedAt: FRESH_ISO, complete: true, charges: [], statementCredits: [] }
 });

 assert.equal(res.directApiStatus, 'supported');
 assert.equal(res.fallbackMode, 'supported_api_with_fallback');
 const byId = Object.fromEntries(res.entitlements.map(e => [e.entitlementId, e]));
 assert.equal(byId['uc-api-redeemed'].status, BENEFIT_STATUSES.VERIFIED_REDEEMED);
 assert.equal(byId['uc-api-redeemed'].evidence.length, 1); // deduplicated across API + email
 assert.equal(byId['uc-direct-unused'].status, BENEFIT_STATUSES.VERIFIED_UNUSED);
 assert.equal(byId['uc-direct-unused'].remainingCents, 1000);
 assert.equal(byId['uc-direct-zero'].status, BENEFIT_STATUSES.VERIFIED_REDEEMED);
 assert.equal(byId['uc-direct-expired'].status, BENEFIT_STATUSES.UNVERIFIED);
 assert.equal(byId['uc-direct-pool-ok'].status, BENEFIT_STATUSES.VERIFIED_UNUSED);
 assert.equal(byId['uc-direct-pool-short'].status, BENEFIT_STATUSES.UNVERIFIED);
 assert.ok(byId['uc-direct-pool-short'].reasons.includes('direct_wallet_pool_insufficient_to_confirm_unused'));
 assert.equal(byId['mem-api'].status, BENEFIT_STATUSES.UNVERIFIED);
 assert.equal(byId['mem-api'].pendingChargeCents, 999);
 assert.ok(byId['mem-api'].reasons.includes('membership_billed_credit_pending'));
 // Statement credit corroborated by BOTH fresh complete statement sync AND fresh complete email receipts -> likely_unused
 assert.equal(byId['stmt-corroborated'].status, BENEFIT_STATUSES.LIKELY_UNUSED);
});

test('direct API reporting unsupported and provider failures/timeouts degrade safely to fallbacks', async () => {
 const unsupportedAdapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  accountClient: {
   async getWalletSnapshot() { return { supported: false, reason: 'consumer_wallet_api_unavailable' }; }
  },
  now: () => NOW_MS
 });
 const unsupRes = await unsupportedAdapter.reconcile(OWNER, { entitlements: [makeEntitlement()] });
 assert.equal(unsupRes.directApiStatus, 'unsupported');
 assert.equal(unsupRes.entitlements[0].status, BENEFIT_STATUSES.UNVERIFIED);

 // Timeout + unauthorized + invalid payload + error isolation
 const failingAdapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  timeoutMs: 25,
  accountClient: {
   getWalletSnapshot({ signal }) {
    return new Promise((_resolve, reject) => {
     signal.addEventListener('abort', () => reject(Error('aborted')));
    });
   }
  },
  receiptSource: {
   async listReceipts() {
    const err = new Error('secret-token-should-not-leak');
    err.status = 401;
    throw err;
   }
  },
  statementSource: {
   async listTransactions() { return null; }
  },
  manualConfirmations: {
   async getLatest() { throw Error('db offline'); }
  },
  now: () => NOW_MS
 });

 const failRes = await failingAdapter.reconcile(OWNER, { entitlements: [makeEntitlement(), makeEntitlement({ id: 'stmt-fail', kind: BENEFIT_KINDS.STATEMENT_CREDIT })] });
 assert.equal(failRes.ok, true);
 assert.equal(failRes.directApiStatus, 'error');
 assert.equal(failRes.sourceFreshness.directApi.state, 'error');
 assert.equal(failRes.sourceFreshness.emailReceipts.state, 'error');
 assert.equal(failRes.sourceFreshness.statementSync.state, 'error');
 assert.equal(failRes.sourceFreshness.manualConfirmation.state, 'error');
 assert.ok(failRes.entitlements[0].reasons.includes('direct_api_provider_timeout'));
 assert.ok(failRes.entitlements[0].reasons.includes('receipt_source_provider_unauthorized'));
 assert.ok(failRes.entitlements[0].reasons.includes('statement_source_invalid_statement_payload'));
 assert.ok(failRes.entitlements[0].reasons.includes('manual_source_provider_error'));
 assert.equal(JSON.stringify(failRes).includes('secret-token-should-not-leak'), false);
});

test('handles stale timestamps, future clock skew, invalid inputs, and invalid clock safely', async () => {
 const badClockAdapter = createUberBenefitsAdapter({ enabled: true, authorize: allowOwner, now: () => NaN });
 assert.equal((await badClockAdapter.reconcile(OWNER, { entitlements: [] })).code, 'invalid_clock');

 const adapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  accountClient: {
   async getWalletSnapshot() { return { supported: true, fetchedAt: '2026-12-20T00:00:00.000Z', uberCashBalanceCents: 1500 }; }
  },
  receiptSource: {
   async listReceipts() { return { syncedAt: 'not-iso', complete: true, receipts: [] }; }
  },
  statementSource: {
   async listTransactions() { return { syncedAt: STALE_ISO, complete: true, charges: [], statementCredits: [] }; }
  },
  now: () => NOW_MS
 });

 assert.equal((await adapter.reconcile(OWNER, { entitlements: 'bad' })).code, 'invalid_input');
 assert.equal((await adapter.reconcile(OWNER, { entitlements: [{ id: 'bad id', kind: BENEFIT_KINDS.UBER_CASH_CREDIT, amountCents: 100, periodStart: '2026-12-01T00:00:00Z', expiresAt: '2026-12-31T00:00:00Z' }] })).code, 'invalid_input');
 assert.equal((await adapter.reconcile(OWNER, { entitlements: [makeEntitlement({ expiresAt: '2026-11-01T00:00:00Z' })] })).code, 'invalid_input');

 const staleRes = await adapter.reconcile(OWNER, {
  entitlements: [
   makeEntitlement({ id: 'uc-1' }),
   makeEntitlement({ id: 'stmt-1', kind: BENEFIT_KINDS.STATEMENT_CREDIT })
  ]
 });
 const staleById = Object.fromEntries(staleRes.entitlements.map(e => [e.entitlementId, e]));
 assert.equal(staleRes.sourceFreshness.directApi.state, 'stale');
 assert.equal(staleRes.sourceFreshness.emailReceipts.state, 'stale');
 assert.equal(staleRes.sourceFreshness.statementSync.state, 'stale');
 assert.ok(staleById['uc-1'].reasons.includes('stale_direct_api'));
 assert.ok(staleById['uc-1'].reasons.includes('stale_receipt_sync'));
 assert.ok(staleById['stmt-1'].reasons.includes('stale_statement_sync'));
});

test('recordManualConfirmation enforces explicit consent, validation, idempotency, conflict detection and concurrency', async () => {
 let writes = 0;
 let releaseWrite;
 const adapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  manualConfirmations: {
   async getLatest() { return null; },
   async record({ confirmation }) {
    writes++;
    await new Promise(resolve => { releaseWrite = resolve; });
    return { ...confirmation, persisted: true };
   }
  },
  now: () => NOW_MS
 });

 // Input validation cases
 for (const bad of [
  null,
  { confirmationId: 'c1', uberCashBalanceCents: 1500 },
  { confirmManualBalance: true, confirmationId: 'bad id', uberCashBalanceCents: 1500 },
  { confirmManualBalance: true, confirmationId: 'c1', uberCashBalanceCents: -5 },
  { confirmManualBalance: true, confirmationId: 'c1', uberCashBalanceCents: 1000, expiringCreditCents: 1500 },
  { confirmManualBalance: true, confirmationId: 'c1', uberCashBalanceCents: 1000, currency: 'bad' },
  { confirmManualBalance: true, confirmationId: 'c1', uberCashBalanceCents: 1000, expiresAt: 'nope' },
  { confirmManualBalance: true, confirmationId: 'c1', uberCashBalanceCents: 1000, confirmedAt: '2026-12-20T00:00:00Z' },
  { confirmManualBalance: true, confirmationId: 'c1', uberCashBalanceCents: 1000, entitlementBalances: [] },
  { confirmManualBalance: true, confirmationId: 'c1', uberCashBalanceCents: 1000, entitlementBalances: { 'e1': -1 } },
  { confirmManualBalance: true, confirmationId: 'c1', uberCashBalanceCents: 1000, confirmedUnusedEntitlementIds: 'e1' },
  { confirmManualBalance: true, confirmationId: 'c1', uberCashBalanceCents: 1000, confirmedUnusedEntitlementIds: ['e1'], confirmedRedeemedEntitlementIds: ['e1'] }
 ]) {
  const r = await adapter.recordManualConfirmation(OWNER, bad);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'invalid_input');
 }

 // Concurrent identical requests coalesce to a single write; concurrent conflicting payload is rejected
 const payload = {
  confirmManualBalance: true,
  confirmationId: 'confirm-dec-15',
  uberCashBalanceCents: 1500,
  expiringCreditCents: 1500,
  expiresAt: '2026-12-31T23:59:59.000Z',
  entitlementBalances: { 'card-a-2026-12-uber-cash': 1500 }
 };
 const p1 = adapter.recordManualConfirmation(OWNER, payload);
 const p2 = adapter.recordManualConfirmation(OWNER, { ...payload });
 const conflictInFlight = await adapter.recordManualConfirmation(OWNER, { ...payload, uberCashBalanceCents: 500, expiringCreditCents: 500 });
 assert.equal(conflictInFlight.ok, false);
 assert.equal(conflictInFlight.code, 'idempotency_conflict');

 releaseWrite();
 const [r1, r2] = await Promise.all([p1, p2]);
 assert.equal(writes, 1);
 assert.equal(r1.ok, true);
 assert.equal(r2.ok, true);
 assert.equal(r1.confirmation.persisted, true);

 // Post-commit replay is idempotent; post-commit conflicting payload is rejected
 const replay = await adapter.recordManualConfirmation(OWNER, payload);
 assert.equal(replay.ok, true);
 assert.equal(replay.idempotentReplay, true);
 assert.equal(writes, 1);

 const conflictAfter = await adapter.recordManualConfirmation(OWNER, { ...payload, expiringCreditCents: 0 });
 assert.equal(conflictAfter.ok, false);
 assert.equal(conflictAfter.code, 'idempotency_conflict');

 // Missing store and failing store error handling
 const noStore = createUberBenefitsAdapter({ enabled: true, authorize: allowOwner, now: () => NOW_MS });
 assert.equal((await noStore.recordManualConfirmation(OWNER, payload)).code, 'manual_store_unavailable');

 const errStore = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  manualConfirmations: { async getLatest() { return null; }, async record() { throw Error('write failed'); } },
  now: () => NOW_MS
 });
 assert.equal((await errStore.recordManualConfirmation(OWNER, payload)).code, 'provider_error');
});

test('concurrent reconcile calls remain isolated and deterministic', async () => {
 const adapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  receiptSource: {
   async listReceipts() {
    return {
     syncedAt: FRESH_ISO,
     complete: true,
     receipts: [
      { sourceReceiptId: 'r1', type: 'eats_order', occurredAt: '2026-12-12T12:00:00.000Z', totalCents: 1500, uberCashCents: 1500, cardChargedCents: 0 },
      // Malformed split caught and ignored safely
      { id: 'r-bad-split', type: 'ride', occurredAt: '2026-12-12T13:00:00.000Z', totalCents: 500, uberCashCents: 900, cardChargedCents: 0 }
     ]
    };
   }
  },
  now: () => NOW_MS
 });
 const results = await Promise.all(
  Array.from({ length: 6 }, () => adapter.reconcile(OWNER, { entitlements: [makeEntitlement()] }))
 );
 for (const res of results) {
  assert.equal(res.ok, true);
  assert.equal(Object.isFrozen(res), true);
  assert.equal(res.entitlements[0].status, BENEFIT_STATUSES.VERIFIED_REDEEMED);
  assert.equal(res.summary.totalRedeemedCents, 1500);
 }
});

test('covers direct wallet partial/pooled fallback, null timestamps, empty entitlements, and source error branches', async () => {
 // Empty entitlements + null syncedAt + wallet balance without expiringCredits array + explicit partial direct balance
 const directAdapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  accountClient: {
   async getWalletSnapshot() {
    return { supported: true, fetchedAt: FRESH_ISO, uberCashBalanceCents: 1500 };
   }
  },
  receiptSource: { async listReceipts() { return null; } },
  statementSource: { async listTransactions() { throw Error('statement service unavailable'); } },
  now: () => NOW_MS
 });

 const emptyRes = await directAdapter.reconcile(OWNER, { entitlements: [] });
 assert.equal(emptyRes.ok, true);
 assert.equal(emptyRes.summary.totalEntitlements, 0);
 assert.equal(emptyRes.sourceFreshness.emailReceipts.state, 'error');
 assert.equal(emptyRes.sourceFreshness.statementSync.state, 'error');

 const poolRes = await directAdapter.reconcile(OWNER, {
  entitlements: [
   makeEntitlement({ id: 'uc-pool-balance', amountCents: 1500, expiresAt: '2026-12-20T23:59:59.000Z' }),
   makeEntitlement({ id: 'mem-wallet', kind: BENEFIT_KINDS.MEMBERSHIP_CREDIT, settlementKind: 'uber_cash_credit', amountCents: 500, expiresAt: '2026-12-31T23:59:59.000Z' })
  ]
 });
 const poolById = Object.fromEntries(poolRes.entitlements.map(e => [e.entitlementId, e]));
 assert.equal(poolById['uc-pool-balance'].status, BENEFIT_STATUSES.VERIFIED_UNUSED);
 assert.equal(poolById['mem-wallet'].settlementKind, 'uber_cash_credit');
 assert.equal(poolById['mem-wallet'].status, BENEFIT_STATUSES.UNVERIFIED);

 // Explicit direct balance lower than entitlement adjusts redeemedCents/remainingCents + null timestamp -> unavailable
 const partialDirectAdapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  accountClient: {
   async getWalletSnapshot() {
    return {
     supported: true,
     fetchedAt: FRESH_ISO,
     expiringCredits: [null, { entitlementId: 'uc-explicit-partial', amountCents: 600 }]
    };
   }
  },
  receiptSource: { async listReceipts() { return { syncedAt: null, complete: false, receipts: [null, { type: 'unknown', occurredAt: FRESH_ISO, totalCents: 100 }] }; } },
  now: () => NOW_MS
 });
 const partRes = await partialDirectAdapter.reconcile(OWNER, {
  entitlements: [makeEntitlement({ id: 'uc-explicit-partial', amountCents: 1500 })]
 });
 assert.equal(partRes.sourceFreshness.emailReceipts.state, 'unavailable');
 assert.equal(partRes.entitlements[0].status, BENEFIT_STATUSES.VERIFIED_UNUSED);
 assert.equal(partRes.entitlements[0].remainingCents, 600);
 assert.equal(partRes.entitlements[0].redeemedCents, 900);
 assert.equal(partRes.entitlements[0].partialRedemption, true);

 // Invalid clock on recordManualConfirmation
 const badClockManual = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  manualConfirmations: { async getLatest() { return null; }, async record() { return {}; } },
  now: () => NaN
 });
 assert.equal((await badClockManual.recordManualConfirmation(OWNER, {
  confirmManualBalance: true, confirmationId: 'c1', uberCashBalanceCents: 100
 })).code, 'invalid_clock');
});

test('enforces entitlement validation, currency/period/card-slot scoping, and statement-credit edge cases', async () => {
 const adapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  manualConfirmations: {
   async getLatest() {
    return {
     confirmedAt: STALE_ISO,
     uberCashBalanceCents: 1000,
     expiringCreditCents: 1000
    };
   }
  },
  now: () => NOW_MS
 });

 // Invalid entitlement shapes
 for (const badEnt of [
  null,
  makeEntitlement({ kind: 'bogus_kind' }),
  makeEntitlement({ amountCents: 0 }),
  makeEntitlement({ currency: 'usd' }),
  makeEntitlement({ kind: BENEFIT_KINDS.MEMBERSHIP_CREDIT, settlementKind: 'cash' }),
  makeEntitlement({ cardSlotId: 'bad slot!' })
 ]) {
  const r = await adapter.reconcile(OWNER, { entitlements: [badEnt] });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'invalid_input');
 }

 // Currency mismatch, out-of-period entries, Uber Eats merchant inference, composite dedupe key, and partial credit + pending charge
 const res = await adapter.reconcile(OWNER, {
  entitlements: [
   makeEntitlement({ id: 'stmt-eats', kind: BENEFIT_KINDS.STATEMENT_CREDIT, label: '', amountCents: 1000, cardSlotId: 'slot-1' }),
   makeEntitlement({ id: 'stmt-cad', kind: BENEFIT_KINDS.STATEMENT_CREDIT, amountCents: 1000, currency: 'CAD', cardSlotId: 'slot-2' })
  ],
  statementSync: {
   syncedAt: FRESH_ISO,
   complete: false,
   charges: [
    null,
    { merchant: 'UBER EATS ORDER', postedAt: '2026-12-08T12:00:00.000Z', amountCents: 1200, cardSlotId: 'slot-1' },
    { merchant: 'UBER EATS ORDER', postedAt: '2026-12-08T12:00:00.000Z', amountCents: 1200, cardSlotId: 'slot-1' },
    { product: 'uber_rides', postedAt: '2026-11-15T12:00:00.000Z', amountCents: 1000, cardSlotId: 'slot-1' }, // out of period
    { merchant: 'UBER EATS', postedAt: '2026-12-09T12:00:00.000Z', amountCents: -5 }, // invalid amount
    { merchant: 'UBER EATS', postedAt: '2026-12-09T12:00:00.000Z', amountCents: 500, currency: 'usd' } // invalid currency
   ],
   statementCredits: [
    { merchant: 'UBER EATS CREDIT', postedAt: '2026-12-10T12:00:00.000Z', amountCents: 400, cardSlotId: 'slot-1', entitlementId: 'stmt-eats' },
    { merchant: 'UBER EATS CREDIT', postedAt: '2026-12-10T12:00:00.000Z', amountCents: 1000, cardSlotId: 'slot-1', currency: 'USD' } // wrong slot/currency for stmt-cad
   ]
  }
 });

 const byId = Object.fromEntries(res.entitlements.map(e => [e.entitlementId, e]));
 // stmt-eats gets $4 explicit + $6 from second $10 credit = $10 verified_redeemed, label defaults to kind
 assert.equal(byId['stmt-eats'].label, BENEFIT_KINDS.STATEMENT_CREDIT);
 assert.equal(byId['stmt-eats'].status, BENEFIT_STATUSES.VERIFIED_REDEEMED);
 assert.equal(byId['stmt-eats'].redeemedCents, 1000);
 // stmt-cad sees no matching CAD credit/charge and stale manual confirmation -> unverified with stale_manual_confirmation
 assert.equal(byId['stmt-cad'].status, BENEFIT_STATUSES.UNVERIFIED);
 assert.ok(byId['stmt-cad'].reasons.includes('stale_manual_confirmation'));
 assert.ok(byId['stmt-cad'].reasons.includes('absent_card_charge_not_proof_of_unused'));
});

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

test('membership-only client is configured without implying support or bypassing authorization', async () => {
 let providerCalls = 0;
 const adapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  accountClient: {
   async getMembershipStatus({ ownerId }) {
    providerCalls++;
    assert.equal(ownerId, OWNER.id);
    return { supported: false, reason: 'consumer_membership_api_unavailable' };
   }
  },
  now: () => NOW_MS
 });

 const caps = await adapter.inspectCapabilities(OWNER);
 assert.equal(caps.ok, true);
 assert.equal(caps.directApiConfigured, true);
 assert.equal(caps.capabilities.directMembershipCredits, 'unsupported');
 assert.equal(providerCalls, 0);

 assert.equal((await adapter.inspectCapabilities(OTHER)).code, 'unauthorized');
 assert.equal((await adapter.reconcile(OTHER)).code, 'unauthorized');
 assert.equal(providerCalls, 0);

 const result = await adapter.reconcile(OWNER, {
  entitlements: [makeEntitlement({ kind: BENEFIT_KINDS.MEMBERSHIP_CREDIT })]
 });
 assert.equal(providerCalls, 1);
 assert.equal(result.ok, true);
 assert.equal(result.directApiStatus, 'unsupported');
 assert.equal(result.sourceFreshness.directApi.capabilities.membership.state, 'unsupported');
 assert.equal(result.entitlements[0].status, BENEFIT_STATUSES.UNVERIFIED);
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
      { id: 'rcpt-ride-2', type: 'ride', occurredAt: '2026-12-07T14:00:00.000Z', totalCents: 1700, uberCashCents: 500, cardChargedCents: 1200, cardSlotId: 'card-slot-b' }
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

 // Explicit confirmed-unused reserves its share from the manual pool before residual allocation
 latestManual = {
  confirmationId: 'manual-2',
  confirmedAt: FRESH_ISO,
  uberCashBalanceCents: 1500,
  expiringCreditCents: 1500,
  confirmedUnusedEntitlementIds: ['uc-explicit-unused']
 };
 const resReserved = await adapter.reconcile(OWNER, {
  entitlements: [
   makeEntitlement({ id: 'uc-explicit-unused', amountCents: 1000 }),
   makeEntitlement({ id: 'uc-from-pool', amountCents: 1500 })
  ]
 });
 const reservedById = Object.fromEntries(resReserved.entitlements.map(e => [e.entitlementId, e]));
 assert.equal(reservedById['uc-explicit-unused'].status, BENEFIT_STATUSES.VERIFIED_UNUSED);
 assert.equal(reservedById['uc-from-pool'].status, BENEFIT_STATUSES.UNVERIFIED);
 assert.ok(reservedById['uc-from-pool'].reasons.includes('manual_balance_ambiguous'));

 latestManual = {
  confirmationId: 'manual-2b',
  confirmedAt: FRESH_ISO,
  uberCashBalanceCents: 2500,
  expiringCreditCents: 2500,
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
     billingCycleStart: '2026-12-01T00:00:00.000Z',
     cardSlotId: 'card-slot-a',
     currency: 'USD',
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
 // Total wallet balance without expiringCredits is informational only and cannot verify unused
 assert.equal(poolById['uc-pool-balance'].status, BENEFIT_STATUSES.UNVERIFIED);
 assert.ok(poolById['uc-pool-balance'].reasons.includes('direct_wallet_expiring_grants_unavailable'));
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
 // Multi-currency summary groups totals per currency instead of summing across currencies
 assert.equal(res.summary.currency, null);
 assert.equal(res.summary.totalRemainingCents, null);
 assert.equal(res.summary.totalRedeemedCents, null);
 assert.deepEqual(res.summary.totalsByCurrency, {
  CAD: { remainingCents: 1000, redeemedCents: 0 },
  USD: { remainingCents: 0, redeemedCents: 1000 }
 });
});

test('excludes credit grants, marks unexplained totals as unverified_funding, and blocks likely_unused', async () => {
 assert.throws(
  () => classifyOrderFunding({ type: 'credit_grant', totalCents: 1500, uberCashCents: 1500 }),
  /Credit grants are not spending orders/
 );
 const unknownSplit = classifyOrderFunding({ type: 'ride', totalCents: 1500 });
 assert.equal(unknownSplit.fundingType, FUNDING_TYPES.UNVERIFIED_FUNDING);
 assert.equal(unknownSplit.cardChargeExpected, null);
 assert.equal(unknownSplit.reconcilesUberCash, false);
 assert.equal(unknownSplit.reconcilesStatementCredit, false);

 const fullPromo = classifyOrderFunding({ product: 'uber_eats', totalCents: 1000, promoCents: 1000 });
 assert.equal(fullPromo.fundingType, FUNDING_TYPES.PROMO_OR_ZERO);
 assert.equal(fullPromo.cardChargeExpected, false);

 const grantAdapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  receiptSource: {
   async listReceipts() {
    return {
     syncedAt: FRESH_ISO,
     complete: true,
     receipts: [
      { id: 'grant-1', type: 'credit_grant', occurredAt: '2026-12-01T08:00:00.000Z', totalCents: 1500, uberCashCents: 1500, cardChargedCents: 0 }
     ]
    };
   }
  },
  now: () => NOW_MS
 });
 const grantRes = await grantAdapter.reconcile(OWNER, { entitlements: [makeEntitlement({ id: 'uc-grant', amountCents: 1500 })] });
 assert.equal(grantRes.entitlements[0].status, BENEFIT_STATUSES.LIKELY_UNUSED);
 assert.equal(grantRes.entitlements[0].redeemedCents, 0);

 const unknownAdapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  receiptSource: {
   async listReceipts() {
    return {
     syncedAt: FRESH_ISO,
     complete: true,
     receipts: [
      { id: 'rcpt-unknown', type: 'ride', occurredAt: '2026-12-05T10:00:00.000Z', totalCents: 1500 }
     ]
    };
   }
  },
  now: () => NOW_MS
 });
 const unknownRes = await unknownAdapter.reconcile(OWNER, {
  entitlements: [
   makeEntitlement({ id: 'uc-unk', amountCents: 1500 }),
   makeEntitlement({ id: 'stmt-unk', kind: BENEFIT_KINDS.STATEMENT_CREDIT, amountCents: 1000 })
  ],
  statementSync: { syncedAt: FRESH_ISO, complete: true, charges: [], statementCredits: [] }
 });
 for (const ent of unknownRes.entitlements) {
  assert.equal(ent.status, BENEFIT_STATUSES.UNVERIFIED);
  assert.ok(ent.reasons.includes('unverified_order_funding'));
 }
});

test('resolves terminal refunds/reversals across sources, preserves distinct IDs, filters pending/non-Uber merchants and future dates', async () => {
 const adapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  accountClient: {
   async getOrderHistory() {
    return {
     supported: true,
     fetchedAt: FRESH_ISO,
     orders: [
      // Active API order cancelled by cross-source email refund
      { id: 'api-ref-1', type: 'eats_order', occurredAt: '2026-12-05T12:00:00.000Z', totalCents: 1500, uberCashCents: 1500, cardChargedCents: 0 },
      // Two distinct orders at same timestamp matched 1-to-1 with email receipts
      { id: 'api-pair-1', type: 'ride', occurredAt: '2026-12-06T12:00:00.000Z', totalCents: 500, uberCashCents: 500, cardChargedCents: 0 },
      { id: 'api-pair-2', type: 'ride', occurredAt: '2026-12-06T12:00:00.000Z', totalCents: 500, uberCashCents: 500, cardChargedCents: 0 },
      // Cross-source conflicting accountId must NOT collapse
      { id: 'api-acct-1', accountId: 'acct-1', type: 'ride', occurredAt: '2026-12-07T12:00:00.000Z', totalCents: 500, uberCashCents: 500, cardChargedCents: 0 }
     ]
    };
   }
  },
  receiptSource: {
   async listReceipts() {
    return {
     syncedAt: FRESH_ISO,
     complete: true,
     receipts: [
      // Cross-source semantic refund for api-ref-1
      { id: 'email-ref-1', type: 'eats_order', occurredAt: '2026-12-05T12:00:00.000Z', totalCents: 1500, uberCashCents: 1500, cardChargedCents: 0, refunded: true },
      // Same-source active receipt + ID-only cancellation tombstone
      { id: 'rcpt-cancel', type: 'eats_order', occurredAt: '2026-12-05T13:00:00.000Z', totalCents: 1500, uberCashCents: 1500, cardChargedCents: 0 },
      { id: 'rcpt-cancel', status: 'cancelled' },
      // 1-to-1 cross-source match for api-pair-1 & api-pair-2
      { id: 'email-pair-1', type: 'ride', occurredAt: '2026-12-06T12:00:00.000Z', totalCents: 500, uberCashCents: 500, cardChargedCents: 0 },
      { id: 'email-pair-2', type: 'ride', occurredAt: '2026-12-06T12:00:00.000Z', totalCents: 500, uberCashCents: 500, cardChargedCents: 0 },
      // Different accountId -> must NOT collapse with api-acct-1
      { id: 'email-acct-2', accountId: 'acct-2', type: 'ride', occurredAt: '2026-12-07T12:00:00.000Z', totalCents: 500, uberCashCents: 500, cardChargedCents: 0 },
      // Same-source distinct IDs at identical timestamp/amount -> both preserved
      { id: 'rcpt-same-1', type: 'ride', occurredAt: '2026-12-08T12:00:00.000Z', totalCents: 500, uberCashCents: 500, cardChargedCents: 0 },
      { id: 'rcpt-same-2', type: 'ride', occurredAt: '2026-12-08T12:00:00.000Z', totalCents: 500, uberCashCents: 500, cardChargedCents: 0 },
      // Within clock skew (+3m) accepted; future-dated (+5d) rejected
      { id: 'rcpt-skew-ok', type: 'ride', occurredAt: '2026-12-15T18:03:00.000Z', totalCents: 200, uberCashCents: 200, cardChargedCents: 0 },
      { id: 'rcpt-future', type: 'eats_order', occurredAt: '2026-12-20T12:00:00.000Z', totalCents: 1500, uberCashCents: 1500, cardChargedCents: 0 }
     ]
    };
   }
  },
  now: () => NOW_MS
 });

 // Active spend: 2*500 (pairs) + 2*500 (acct-1 & acct-2) + 2*500 (same-1 & same-2) + 200 (skew-ok) = 3200
 const res = await adapter.reconcile(OWNER, {
  entitlements: [
   makeEntitlement({ id: 'uc-total', amountCents: 5000 }),
   makeEntitlement({ id: 'stmt-b', kind: BENEFIT_KINDS.STATEMENT_CREDIT, amountCents: 1000, cardSlotId: 'slot-b' })
  ],
  statementSync: {
   syncedAt: FRESH_ISO,
   complete: true,
   charges: [
    { id: 'chg-future', merchant: 'UBER TRIP', postedAt: '2026-12-20T12:00:00.000Z', amountCents: 1000, cardSlotId: 'slot-b' }
   ],
   statementCredits: [
    // Reversed by ID-only tombstone
    { id: 'crd-rev-id', merchant: 'UBER TRIP CREDIT', postedAt: '2026-12-09T08:00:00.000Z', amountCents: 1000, cardSlotId: 'slot-b' },
    { id: 'crd-rev-id', status: 'reversed' },
    // Reversed by ID-less semantic match
    { merchant: 'UBEREATS *ORDER', postedAt: '2026-12-09T09:00:00.000Z', amountCents: 1000, cardSlotId: 'slot-b' },
    { merchant: 'UBEREATS *ORDER', postedAt: '2026-12-09T09:00:00.000Z', amountCents: 1000, cardSlotId: 'slot-b', status: 'reversed' },
    // Pending entries excluded
    { id: 'crd-pend-1', merchant: 'UBER TRIP CREDIT', status: 'pending', occurredAt: '2026-12-10T08:00:00.000Z', amountCents: 1000, cardSlotId: 'slot-b' },
    { id: 'crd-pend-2', merchant: 'UBER EATS CREDIT', pending: true, postedAt: '2026-12-10T09:00:00.000Z', amountCents: 1000, cardSlotId: 'slot-b' },
    // Non-Uber merchant containing 'eats' excluded
    { id: 'crd-beats', merchant: 'BEATS ELECTRONICS', postedAt: '2026-12-10T10:00:00.000Z', amountCents: 1000, cardSlotId: 'slot-b' },
    // Future-dated credit rejected
    { id: 'crd-future', merchant: 'UBER TRIP CREDIT', postedAt: '2026-12-20T12:00:00.000Z', amountCents: 1000, cardSlotId: 'slot-b' }
   ]
  }
 });

 const byId = Object.fromEntries(res.entitlements.map(e => [e.entitlementId, e]));
 assert.equal(byId['uc-total'].redeemedCents, 3200);
 assert.equal(byId['uc-total'].remainingCents, 1800);
 assert.equal(byId['stmt-b'].redeemedCents, 0);
 assert.equal(byId['stmt-b'].pendingChargeCents, 0);
 assert.equal(byId['stmt-b'].status, BENEFIT_STATUSES.UNVERIFIED);
});

test('scopes cards by settlement kind and matches post-expiry statement credits to qualifying charges', async () => {
 // Cross-card split ride billed to card B consumes card A's earlier-expiring pooled Uber Cash;
 // unattributed statement credit cannot redeem card-specific statement credit unless entitlementId matches.
 const scopeAdapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  receiptSource: {
   async listReceipts() {
    return {
     syncedAt: FRESH_ISO,
     complete: true,
     receipts: [
      { id: 'split-card-b', type: 'ride', occurredAt: '2026-12-07T10:00:00.000Z', totalCents: 2000, uberCashCents: 1500, cardChargedCents: 500, cardSlotId: 'card-slot-b' }
     ]
    };
   }
  },
  now: () => NOW_MS
 });
 const scopeRes = await scopeAdapter.reconcile(OWNER, {
  entitlements: [
   makeEntitlement({ id: 'uc-a', amountCents: 1500, expiresAt: '2026-12-20T23:59:59.000Z', cardSlotId: 'card-slot-a' }),
   makeEntitlement({ id: 'uc-b', amountCents: 1500, expiresAt: '2026-12-31T23:59:59.000Z', cardSlotId: 'card-slot-b' }),
   makeEntitlement({ id: 'stmt-unattr', kind: BENEFIT_KINDS.STATEMENT_CREDIT, amountCents: 1000, cardSlotId: 'card-slot-b' }),
   makeEntitlement({ id: 'stmt-explicit', kind: BENEFIT_KINDS.STATEMENT_CREDIT, amountCents: 1000, cardSlotId: 'card-slot-c' })
  ],
  statementSync: {
   syncedAt: FRESH_ISO,
   complete: false,
   charges: [],
   statementCredits: [
    { id: 'crd-no-card', merchant: 'UBER TRIP CREDIT', postedAt: '2026-12-08T10:00:00.000Z', amountCents: 1000 },
    { id: 'crd-explicit-ent', merchant: 'UBER TRIP CREDIT', postedAt: '2026-12-08T11:00:00.000Z', amountCents: 1000, entitlementId: 'stmt-explicit' }
   ]
  }
 });
 const scopeById = Object.fromEntries(scopeRes.entitlements.map(e => [e.entitlementId, e]));
 assert.equal(scopeById['uc-a'].status, BENEFIT_STATUSES.VERIFIED_REDEEMED);
 assert.equal(scopeById['uc-b'].redeemedCents, 0);
 assert.equal(scopeById['stmt-unattr'].redeemedCents, 0);
 assert.equal(scopeById['stmt-unattr'].status, BENEFIT_STATUSES.UNVERIFIED);
 assert.equal(scopeById['stmt-explicit'].status, BENEFIT_STATUSES.VERIFIED_REDEEMED);

 // Post-expiry January credits reimbursing December charges vs unrelated January credit
 const janNowMs = Date.parse('2027-01-05T18:00:00.000Z');
 const janFreshIso = '2027-01-05T17:00:00.000Z';
 const janAdapter = createUberBenefitsAdapter({ enabled: true, authorize: allowOwner, now: () => janNowMs });

 const decEnt = makeEntitlement({ id: 'stmt-dec', kind: BENEFIT_KINDS.STATEMENT_CREDIT, amountCents: 1000, cardSlotId: 'slot-b', periodStart: '2026-12-01T00:00:00.000Z', expiresAt: '2026-12-31T23:59:59.000Z' });
 const janEnt = makeEntitlement({ id: 'stmt-jan', kind: BENEFIT_KINDS.STATEMENT_CREDIT, amountCents: 1000, cardSlotId: 'slot-b', periodStart: '2027-01-01T00:00:00.000Z', expiresAt: '2027-01-31T23:59:59.000Z' });

 const rChargeLag = await janAdapter.reconcile(OWNER, {
  entitlements: [decEnt, janEnt],
  statementSync: {
   syncedAt: janFreshIso,
   complete: false,
   charges: [{ id: 'chg-dec-29', merchant: 'UBER TRIP', postedAt: '2026-12-29T18:00:00.000Z', amountCents: 1000, cardSlotId: 'slot-b' }],
   statementCredits: [{ id: 'crd-jan-03', merchant: 'UBER TRIP CREDIT', postedAt: '2027-01-03T12:00:00.000Z', amountCents: 1000, cardSlotId: 'slot-b' }]
  }
 });
 const lagById = Object.fromEntries(rChargeLag.entitlements.map(e => [e.entitlementId, e]));
 assert.equal(lagById['stmt-dec'].status, BENEFIT_STATUSES.VERIFIED_REDEEMED);
 assert.equal(lagById['stmt-jan'].redeemedCents, 0);

 const rExplicit = await janAdapter.reconcile(OWNER, {
  entitlements: [decEnt, janEnt],
  statementSync: {
   syncedAt: janFreshIso,
   complete: false,
   charges: [],
   statementCredits: [{ id: 'crd-jan-exp', merchant: 'UBER TRIP CREDIT', postedAt: '2027-01-03T12:00:00.000Z', amountCents: 1000, cardSlotId: 'slot-b', entitlementId: 'stmt-dec' }]
  }
 });
 assert.equal(rExplicit.entitlements.find(e => e.entitlementId === 'stmt-dec').status, BENEFIT_STATUSES.VERIFIED_REDEEMED);

 const rQualDate = await janAdapter.reconcile(OWNER, {
  entitlements: [decEnt, janEnt],
  statementSync: {
   syncedAt: janFreshIso,
   complete: false,
   charges: [],
   statementCredits: [{ id: 'crd-jan-qual', merchant: 'UBER TRIP CREDIT', postedAt: '2027-01-03T12:00:00.000Z', qualifyingChargeAt: '2026-12-29T18:00:00.000Z', amountCents: 1000, cardSlotId: 'slot-b' }]
  }
 });
 assert.equal(rQualDate.entitlements.find(e => e.entitlementId === 'stmt-dec').status, BENEFIT_STATUSES.VERIFIED_REDEEMED);
 assert.equal(rQualDate.entitlements.find(e => e.entitlementId === 'stmt-jan').redeemedCents, 0);

 const rJanOnly = await janAdapter.reconcile(OWNER, {
  entitlements: [decEnt, janEnt],
  statementSync: {
   syncedAt: janFreshIso,
   complete: false,
   charges: [],
   statementCredits: [{ id: 'crd-jan-only', merchant: 'UBER TRIP CREDIT', postedAt: '2027-01-03T12:00:00.000Z', amountCents: 1000, cardSlotId: 'slot-b' }]
  }
 });
 assert.equal(rJanOnly.entitlements.find(e => e.entitlementId === 'stmt-dec').redeemedCents, 0);
 assert.equal(rJanOnly.entitlements.find(e => e.entitlementId === 'stmt-jan').status, BENEFIT_STATUSES.VERIFIED_REDEEMED);
});

test('isolates colon-containing ownerId/confirmationId tuples in manual confirmation idempotency cache', async () => {
 let writes = 0;
 const adapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: async (principal) => ({ allowed: true, ownerId: principal.id }),
  manualConfirmations: {
   async getLatest() { return null; },
   async record({ ownerId, confirmation }) {
    writes++;
    return { ...confirmation, recordedFor: ownerId };
   }
  },
  now: () => NOW_MS
 });
 const [r1, r2] = await Promise.all([
  adapter.recordManualConfirmation({ id: 'a:b' }, { confirmManualBalance: true, confirmationId: 'c', uberCashBalanceCents: 1500, expiringCreditCents: 1500 }),
  adapter.recordManualConfirmation({ id: 'a' }, { confirmManualBalance: true, confirmationId: 'b:c', uberCashBalanceCents: 500, expiringCreditCents: 500 })
 ]);
 assert.equal(writes, 2);
 assert.equal(r1.ok, true);
 assert.equal(r2.ok, true);
 assert.equal(r1.idempotentReplay, false);
 assert.equal(r2.idempotentReplay, false);
 assert.equal(r1.confirmation.uberCashBalanceCents, 1500);
 assert.equal(r2.confirmation.uberCashBalanceCents, 500);
});

test('isolates direct API capability errors/timeouts and evaluates direct capability freshness independently', async () => {
 // Order history times out, but fresh wallet snapshot is retained
 const partialTimeoutAdapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  timeoutMs: 25,
  accountClient: {
   async getWalletSnapshot() {
    return { supported: true, fetchedAt: '2026-12-15T17:00:00.000Z', expiringCredits: [{ entitlementId: 'uc-1', amountCents: 1500 }] };
   },
   getOrderHistory({ signal }) {
    return new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(Error('aborted'))); });
   },
   async getMembershipStatus() {
    return { supported: false, reason: 'no_public_consumer_api' };
   }
  },
  now: () => NOW_MS
 });
 const rPartial = await partialTimeoutAdapter.reconcile(OWNER, { entitlements: [makeEntitlement({ id: 'uc-1', amountCents: 1500 })] });
 assert.equal(rPartial.directApiStatus, 'supported');
 assert.equal(rPartial.sourceFreshness.directApi.capabilities.wallet.state, 'fresh');
 assert.equal(rPartial.sourceFreshness.directApi.capabilities.orderHistory.state, 'error');
 assert.equal(rPartial.entitlements[0].status, BENEFIT_STATUSES.VERIFIED_UNUSED);
 assert.ok(rPartial.entitlements[0].reasons.includes('direct_api_provider_timeout'));

 // Undated wallet must NOT inherit fresh order history timestamp
 const undatedWalletAdapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  accountClient: {
   async getWalletSnapshot() {
    return { supported: true, expiringCredits: [{ entitlementId: 'uc-1', amountCents: 1500 }] };
   },
   async getOrderHistory() {
    return { supported: true, fetchedAt: FRESH_ISO, orders: [] };
   }
  },
  now: () => NOW_MS
 });
 const rUndated = await undatedWalletAdapter.reconcile(OWNER, { entitlements: [makeEntitlement({ id: 'uc-1', amountCents: 1500 })] });
 assert.equal(rUndated.sourceFreshness.directApi.capabilities.wallet.state, 'unavailable');
 assert.equal(rUndated.sourceFreshness.directApi.capabilities.orderHistory.state, 'fresh');
 assert.equal(rUndated.sourceFreshness.directApi.state, 'unavailable');
 assert.equal(rUndated.entitlements[0].status, BENEFIT_STATUSES.UNVERIFIED);

 // Fresh wallet must NOT mask stale membership; distinct fresh timestamps preserved per capability
 const mixedFreshAdapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  accountClient: {
   async getWalletSnapshot() {
    return { supported: true, fetchedAt: '2026-12-15T17:00:00.000Z', expiringCredits: [{ entitlementId: 'uc-1', amountCents: 1500 }] };
   },
   async getOrderHistory() {
    return { supported: true, fetchedAt: FRESH_ISO, orders: 'not-an-array' };
   },
   async getMembershipStatus() {
    return { supported: true, fetchedAt: STALE_ISO, active: true, fundedBy: 'statement_credit', billedAmountCents: 999 };
   }
  },
  now: () => NOW_MS
 });
 const rMixed = await mixedFreshAdapter.reconcile(OWNER, {
  entitlements: [
   makeEntitlement({ id: 'uc-1', amountCents: 1500 }),
   makeEntitlement({ id: 'mem-1', kind: BENEFIT_KINDS.MEMBERSHIP_CREDIT, amountCents: 999 })
  ]
 });
 const mixedById = Object.fromEntries(rMixed.entitlements.map(e => [e.entitlementId, e]));
 assert.equal(rMixed.sourceFreshness.directApi.capabilities.orderHistory.state, 'error');
 assert.equal(mixedById['uc-1'].status, BENEFIT_STATUSES.VERIFIED_UNUSED);
 assert.equal(mixedById['uc-1'].evidence[0].occurredAt, '2026-12-15T17:00:00.000Z');
 assert.equal(mixedById['mem-1'].status, BENEFIT_STATUSES.UNVERIFIED);
 assert.equal(mixedById['mem-1'].pendingChargeCents, 0);
 assert.ok(mixedById['mem-1'].reasons.includes('stale_direct_api'));

 // Invalid direct wallet payload still retains valid order history & membership
 const badWalletAdapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  accountClient: {
   async getWalletSnapshot() { return null; },
   async getOrderHistory() {
    return { supported: true, fetchedAt: FRESH_ISO, orders: [{ id: 'o1', type: 'eats_order', occurredAt: '2026-12-10T12:00:00.000Z', totalCents: 1500, uberCashCents: 1500, cardChargedCents: 0 }] };
   },
   async getMembershipStatus() {
    return {
     supported: true,
     fetchedAt: '2026-12-15T15:00:00.000Z',
     active: true,
     billingCycleStart: '2026-12-01T00:00:00.000Z',
     cardSlotId: 'card-slot-a',
     currency: 'USD',
     fundedBy: 'statement_credit',
     billedAmountCents: 999
    };
   }
  },
  now: () => NOW_MS
 });
 const rBadWallet = await badWalletAdapter.reconcile(OWNER, {
  entitlements: [
   makeEntitlement({ id: 'uc-1', amountCents: 1500 }),
   makeEntitlement({ id: 'mem-1', kind: BENEFIT_KINDS.MEMBERSHIP_CREDIT, amountCents: 999 })
  ]
 });
 const bwById = Object.fromEntries(rBadWallet.entitlements.map(e => [e.entitlementId, e]));
 assert.equal(bwById['uc-1'].status, BENEFIT_STATUSES.VERIFIED_REDEEMED);
 assert.ok(bwById['uc-1'].reasons.includes('direct_api_invalid_direct_payload'));
 assert.equal(bwById['mem-1'].pendingChargeCents, 999);
 assert.equal(bwById['mem-1'].evidence[0].occurredAt, '2026-12-15T15:00:00.000Z');
});

test('validates receipt/statement array shapes and clears completeness on malformed records while preserving legitimate exclusions', async () => {
 // Missing/non-array receipts fails as invalid_receipt_payload
 const badReceiptShape = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  receiptSource: { async listReceipts() { return { syncedAt: FRESH_ISO, complete: true, receipts: 'bad' }; } },
  now: () => NOW_MS
 });
 const rBadRcpt = await badReceiptShape.reconcile(OWNER, { entitlements: [makeEntitlement()] });
 assert.equal(rBadRcpt.sourceFreshness.emailReceipts.state, 'error');
 assert.equal(rBadRcpt.entitlements[0].status, BENEFIT_STATUSES.UNVERIFIED);
 assert.ok(rBadRcpt.entitlements[0].reasons.includes('receipt_source_invalid_receipt_payload'));

 // Missing/non-array statement fields fail on both inline statementSync and statementSource
 const cleanReceipts = { async listReceipts() { return { syncedAt: FRESH_ISO, complete: true, receipts: [] }; } };
 const stmtShapeAdapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  receiptSource: cleanReceipts,
  statementSource: { async listTransactions() { return { syncedAt: FRESH_ISO, complete: true, charges: [] }; } },
  now: () => NOW_MS
 });
 const rBadStmtSource = await stmtShapeAdapter.reconcile(OWNER, {
  entitlements: [makeEntitlement({ id: 's1', kind: BENEFIT_KINDS.STATEMENT_CREDIT })]
 });
 assert.equal(rBadStmtSource.sourceFreshness.statementSync.state, 'error');
 assert.equal(rBadStmtSource.entitlements[0].status, BENEFIT_STATUSES.UNVERIFIED);
 assert.ok(rBadStmtSource.entitlements[0].reasons.includes('statement_source_invalid_statement_payload'));

 const rBadStmtInline = await stmtShapeAdapter.reconcile(OWNER, {
  entitlements: [makeEntitlement({ id: 's1', kind: BENEFIT_KINDS.STATEMENT_CREDIT })],
  statementSync: { syncedAt: FRESH_ISO, complete: true, charges: 'bad', statementCredits: [] }
 });
 assert.equal(rBadStmtInline.sourceFreshness.statementSync.state, 'error');
 assert.equal(rBadStmtInline.entitlements[0].status, BENEFIT_STATUSES.UNVERIFIED);

 // Malformed receipt record clears complete -> UNVERIFIED (not LIKELY_UNUSED)
 const malformedReceiptAdapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  receiptSource: {
   async listReceipts() {
    return { syncedAt: FRESH_ISO, complete: true, receipts: [{ id: 'bad', type: 'ride', occurredAt: 'not-a-date', totalCents: 100 }] };
   }
  },
  now: () => NOW_MS
 });
 const rMalRcpt = await malformedReceiptAdapter.reconcile(OWNER, { entitlements: [makeEntitlement()] });
 assert.equal(rMalRcpt.entitlements[0].status, BENEFIT_STATUSES.UNVERIFIED);
 assert.ok(rMalRcpt.entitlements[0].reasons.includes('receipt_source_malformed_records'));

 // Malformed statement record clears complete -> UNVERIFIED (not LIKELY_UNUSED)
 const rMalStmt = await stmtShapeAdapter.reconcile(OWNER, {
  entitlements: [makeEntitlement({ id: 's1', kind: BENEFIT_KINDS.STATEMENT_CREDIT })],
  statementSync: {
   syncedAt: FRESH_ISO,
   complete: true,
   charges: [{ product: 'lyft', postedAt: '2026-12-08T12:00:00.000Z', amountCents: 1000 }],
   statementCredits: []
  }
 });
 assert.equal(rMalStmt.entitlements[0].status, BENEFIT_STATUSES.UNVERIFIED);
 assert.ok(rMalStmt.entitlements[0].reasons.includes('statement_source_malformed_records'));
});

test('reserves explicit manual shares independent of ordering and carries post-snapshot debit overflow across entitlements', async () => {
 // Explicit balance on later-expiring a must reserve from pool before earlier-expiring b
 const reserveAdapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  manualConfirmations: {
   async getLatest() {
    return {
     confirmationId: 'm-res',
     confirmedAt: FRESH_ISO,
     uberCashBalanceCents: 1500,
     expiringCreditCents: 1500,
     entitlementBalances: { a: 1500 }
    };
   }
  },
  now: () => NOW_MS
 });
 const rOrder = await reserveAdapter.reconcile(OWNER, {
  entitlements: [
   makeEntitlement({ id: 'b', amountCents: 1500, expiresAt: '2026-12-20T23:59:59.000Z' }),
   makeEntitlement({ id: 'a', amountCents: 1500, expiresAt: '2026-12-31T23:59:59.000Z' })
  ]
 });
 const orderById = Object.fromEntries(rOrder.entitlements.map(e => [e.entitlementId, e]));
 assert.equal(orderById['a'].status, BENEFIT_STATUSES.VERIFIED_UNUSED);
 assert.equal(orderById['b'].status, BENEFIT_STATUSES.UNVERIFIED);
 assert.ok(orderById['b'].reasons.includes('manual_balance_ambiguous'));

 // Post-manual receipt on reserved a must not double-deduct from b's residual pool
 const conserveAdapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  receiptSource: {
   async listReceipts() {
    return {
     syncedAt: FRESH_ISO,
     complete: false,
     receipts: [
      { id: 'r-post-a', type: 'eats_order', occurredAt: '2026-12-15T17:00:00.000Z', totalCents: 600, uberCashCents: 600, cardChargedCents: 0, entitlementId: 'a' }
     ]
    };
   }
  },
  manualConfirmations: {
   async getLatest() {
    return {
     confirmationId: 'm-cons',
     confirmedAt: '2026-12-15T12:00:00.000Z',
     uberCashBalanceCents: 1500,
     expiringCreditCents: 1500,
     entitlementBalances: { a: 1000, 'other-unlisted': 0 }
    };
   }
  },
  now: () => NOW_MS
 });
 const rCons = await conserveAdapter.reconcile(OWNER, {
  entitlements: [
   makeEntitlement({ id: 'a', amountCents: 1500 }),
   makeEntitlement({ id: 'b', amountCents: 500 })
  ]
 });
 const consById = Object.fromEntries(rCons.entitlements.map(e => [e.entitlementId, e]));
 assert.equal(consById['a'].status, BENEFIT_STATUSES.VERIFIED_UNUSED);
 assert.equal(consById['a'].remainingCents, 400);
 assert.equal(consById['b'].status, BENEFIT_STATUSES.VERIFIED_UNUSED);
 assert.equal(consById['b'].remainingCents, 500);

 // Post-snapshot untagged 600-cent debit carries 100-cent overflow from a (500 left) to pooled b (1500 left)
 const overflowAdapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  receiptSource: {
   async listReceipts() {
    return {
     syncedAt: FRESH_ISO,
     complete: false,
     receipts: [
      { id: 'r-overflow', type: 'ride', occurredAt: '2026-12-15T17:00:00.000Z', totalCents: 600, uberCashCents: 600, cardChargedCents: 0 }
     ]
    };
   }
  },
  manualConfirmations: {
   async getLatest() {
    return {
     confirmationId: 'm-ovf',
     confirmedAt: '2026-12-15T12:00:00.000Z',
     uberCashBalanceCents: 2000,
     expiringCreditCents: 2000,
     entitlementBalances: { a: 500 }
    };
   }
  },
  now: () => NOW_MS
 });
 const rOvf = await overflowAdapter.reconcile(OWNER, {
  entitlements: [
   makeEntitlement({ id: 'a', amountCents: 1500, expiresAt: '2026-12-20T23:59:59.000Z' }),
   makeEntitlement({ id: 'b', amountCents: 1500, expiresAt: '2026-12-31T23:59:59.000Z' })
  ]
 });
 const ovfById = Object.fromEntries(rOvf.entitlements.map(e => [e.entitlementId, e]));
 assert.equal(ovfById['a'].status, BENEFIT_STATUSES.VERIFIED_REDEEMED);
 assert.equal(ovfById['a'].remainingCents, 0);
 assert.equal(ovfById['b'].status, BENEFIT_STATUSES.VERIFIED_UNUSED);
 assert.equal(ovfById['b'].remainingCents, 1400);
 assert.equal(ovfById['b'].redeemedCents, 100);
});

test('enforces currency and grant-period provenance on direct wallet and manual snapshots', async () => {
 const directProvAdapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  accountClient: {
   async getWalletSnapshot() {
    return {
     supported: true,
     fetchedAt: '2026-12-15T12:00:00.000Z',
     currency: 'USD',
     expiringCredits: [
      { amountCents: 1500, currency: 'USD', periodStart: '2026-12-01T00:00:00.000Z', expiresAt: '2026-12-31T23:59:59.000Z' },
      { entitlementId: 'uc-jan', amountCents: 0, currency: 'USD' },
      { entitlementId: 'uc-nov', amountCents: 1500, currency: 'USD' },
      { amountCents: 500, currency: 'USD', expiresAt: 'not-a-date' }
     ]
    };
   }
  },
  receiptSource: {
   async listReceipts() {
    return {
     syncedAt: FRESH_ISO,
     complete: false,
     receipts: [
      // Post-snapshot CAD debit must NOT reduce USD direct pool
      { id: 'r-cad', type: 'ride', occurredAt: '2026-12-15T16:00:00.000Z', totalCents: 1500, uberCashCents: 1500, cardChargedCents: 0, currency: 'CAD', entitlementId: 'other-cad' }
     ]
    };
   }
  },
  now: () => NOW_MS
 });
 const rDirect = await directProvAdapter.reconcile(OWNER, {
  entitlements: [
   makeEntitlement({ id: 'uc-dec-usd', amountCents: 1500, currency: 'USD' }),
   makeEntitlement({ id: 'uc-dec-cad', amountCents: 1500, currency: 'CAD' }),
   makeEntitlement({ id: 'uc-nov', amountCents: 1500, periodStart: '2026-11-01T00:00:00.000Z', expiresAt: '2026-11-30T23:59:59.000Z' }),
   makeEntitlement({ id: 'uc-jan', amountCents: 1500, periodStart: '2027-01-01T00:00:00.000Z', expiresAt: '2027-01-31T23:59:59.000Z' })
  ]
 });
 const dById = Object.fromEntries(rDirect.entitlements.map(e => [e.entitlementId, e]));
 assert.equal(dById['uc-dec-usd'].status, BENEFIT_STATUSES.VERIFIED_UNUSED);
 assert.equal(dById['uc-dec-cad'].status, BENEFIT_STATUSES.UNVERIFIED);
 assert.ok(dById['uc-dec-cad'].reasons.includes('direct_wallet_currency_mismatch'));
 assert.equal(dById['uc-nov'].status, BENEFIT_STATUSES.UNVERIFIED);
 assert.ok(dById['uc-nov'].reasons.includes('direct_wallet_period_mismatch'));
 assert.equal(dById['uc-jan'].status, BENEFIT_STATUSES.UNVERIFIED);
 assert.ok(dById['uc-jan'].reasons.includes('direct_wallet_snapshot_before_period'));

 // Manual pre-period zero snapshot must NOT mark upcoming January entitlement redeemed
 let manualSnap = {
  confirmationId: 'm-zero',
  confirmedAt: FRESH_ISO,
  currency: 'USD',
  uberCashBalanceCents: 0,
  expiringCreditCents: 0
 };
 const manualProvAdapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  manualConfirmations: { async getLatest() { return manualSnap; } },
  now: () => NOW_MS
 });
 const rJanZero = await manualProvAdapter.reconcile(OWNER, {
  entitlements: [makeEntitlement({ id: 'uc-jan', periodStart: '2027-01-01T00:00:00.000Z', expiresAt: '2027-01-31T23:59:59.000Z' })]
 });
 assert.equal(rJanZero.entitlements[0].status, BENEFIT_STATUSES.UNVERIFIED);
 assert.ok(rJanZero.entitlements[0].reasons.includes('manual_snapshot_before_period'));

 // Manual currency mismatch, expired period mismatch, and mismatched expiresAt
 manualSnap = {
  confirmationId: 'm-cur',
  confirmedAt: FRESH_ISO,
  currency: 'USD',
  expiresAt: '2027-01-31T23:59:59.000Z',
  uberCashBalanceCents: 1500,
  expiringCreditCents: 1500,
  confirmedRedeemedEntitlementIds: ['stmt-cad'],
  confirmedUnusedEntitlementIds: ['uc-cad', 'uc-nov-unused'],
  entitlementBalances: { 'uc-nov-exp': 500 }
 };
 const rManualScope = await manualProvAdapter.reconcile(OWNER, {
  entitlements: [
   makeEntitlement({ id: 'uc-cad', currency: 'CAD' }),
   makeEntitlement({ id: 'stmt-cad', kind: BENEFIT_KINDS.STATEMENT_CREDIT, currency: 'CAD' }),
   makeEntitlement({ id: 'uc-nov-exp', periodStart: '2026-11-01T00:00:00.000Z', expiresAt: '2026-11-30T23:59:59.000Z' }),
   makeEntitlement({ id: 'uc-nov-unused', periodStart: '2026-11-01T00:00:00.000Z', expiresAt: '2026-11-30T23:59:59.000Z' }),
   makeEntitlement({ id: 'uc-dec-exp-mismatch', amountCents: 1500 })
  ]
 });
 const mById = Object.fromEntries(rManualScope.entitlements.map(e => [e.entitlementId, e]));
 assert.equal(mById['uc-cad'].status, BENEFIT_STATUSES.UNVERIFIED);
 assert.ok(mById['uc-cad'].reasons.includes('manual_currency_mismatch'));
 assert.equal(mById['stmt-cad'].status, BENEFIT_STATUSES.UNVERIFIED);
 assert.ok(mById['stmt-cad'].reasons.includes('manual_currency_mismatch'));
 assert.equal(mById['uc-nov-exp'].status, BENEFIT_STATUSES.UNVERIFIED);
 assert.ok(mById['uc-nov-exp'].reasons.includes('manual_period_mismatch'));
 assert.equal(mById['uc-nov-unused'].status, BENEFIT_STATUSES.UNVERIFIED);
 assert.ok(mById['uc-nov-unused'].reasons.includes('manual_period_mismatch'));
 assert.equal(mById['uc-dec-exp-mismatch'].status, BENEFIT_STATUSES.UNVERIFIED);
 assert.ok(mById['uc-dec-exp-mismatch'].reasons.includes('manual_period_mismatch'));
});

test('honors manual redemption precedence and numeric manual balances on statement and membership credits', async () => {
 let snap = {
  confirmationId: 'm-stmt-1',
  confirmedAt: '2026-12-15T12:00:00.000Z',
  currency: 'USD',
  uberCashBalanceCents: 0,
  expiringCreditCents: 0,
  confirmedRedeemedEntitlementIds: ['stmt-override', 'mem-override'],
  entitlementBalances: { 'stmt-num': 400, 'stmt-zero': 0 }
 };
 const adapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  accountClient: {
   async getMembershipStatus() {
    return { supported: true, fetchedAt: FRESH_ISO, active: true, fundedBy: 'statement_credit', billedAmountCents: 999 };
   }
  },
  manualConfirmations: { async getLatest() { return snap; } },
  now: () => NOW_MS
 });

 const r1 = await adapter.reconcile(OWNER, {
  entitlements: [
   makeEntitlement({ id: 'stmt-override', kind: BENEFIT_KINDS.STATEMENT_CREDIT, amountCents: 1000, cardSlotId: 'slot-1' }),
   makeEntitlement({ id: 'mem-override', kind: BENEFIT_KINDS.MEMBERSHIP_CREDIT, amountCents: 999, cardSlotId: 'slot-2' }),
   makeEntitlement({ id: 'stmt-num', kind: BENEFIT_KINDS.STATEMENT_CREDIT, amountCents: 1000, cardSlotId: 'slot-3' }),
   makeEntitlement({ id: 'stmt-zero', kind: BENEFIT_KINDS.STATEMENT_CREDIT, amountCents: 1000, cardSlotId: 'slot-4' })
  ],
  statementSync: {
   syncedAt: FRESH_ISO,
   complete: false,
   charges: [
    { id: 'chg-ovr', merchant: 'UBER EATS', postedAt: '2026-12-10T10:00:00.000Z', amountCents: 1000, cardSlotId: 'slot-1' }
   ],
   statementCredits: [
    // Post-manual 150-cent statement credit lowers stmt-num remaining from 400 -> 250
    { id: 'crd-post-manual', merchant: 'UBER EATS CREDIT', postedAt: '2026-12-15T16:00:00.000Z', amountCents: 150, cardSlotId: 'slot-3' }
   ]
  }
 });
 const b1 = Object.fromEntries(r1.entitlements.map(e => [e.entitlementId, e]));
 assert.equal(b1['stmt-override'].status, BENEFIT_STATUSES.VERIFIED_REDEEMED);
 assert.equal(b1['stmt-override'].pendingChargeCents, 0);
 assert.equal(b1['stmt-override'].redeemedCents, 1000);
 assert.equal(b1['mem-override'].status, BENEFIT_STATUSES.VERIFIED_REDEEMED);
 assert.equal(b1['mem-override'].pendingChargeCents, 0);
 assert.equal(b1['stmt-num'].status, BENEFIT_STATUSES.VERIFIED_UNUSED);
 assert.equal(b1['stmt-num'].remainingCents, 250);
 assert.equal(b1['stmt-num'].redeemedCents, 750);
 assert.equal(b1['stmt-num'].partialRedemption, true);
 assert.equal(b1['stmt-num'].fundingBreakdown.statementCreditRedeemedCents, 750);
 assert.equal(b1['stmt-zero'].status, BENEFIT_STATUSES.VERIFIED_REDEEMED);
 assert.equal(b1['stmt-zero'].remainingCents, 0);

 // Post-manual 400-cent credit exhausts stmt-num -> VERIFIED_REDEEMED
 const r2 = await adapter.reconcile(OWNER, {
  entitlements: [makeEntitlement({ id: 'stmt-num', kind: BENEFIT_KINDS.STATEMENT_CREDIT, amountCents: 1000, cardSlotId: 'slot-3' })],
  statementSync: {
   syncedAt: FRESH_ISO,
   complete: false,
   charges: [],
   statementCredits: [
    { id: 'crd-post-full', merchant: 'UBER EATS CREDIT', postedAt: '2026-12-15T16:00:00.000Z', amountCents: 400, cardSlotId: 'slot-3' }
   ]
  }
 });
 assert.equal(r2.entitlements[0].status, BENEFIT_STATUSES.VERIFIED_REDEEMED);
 assert.equal(r2.entitlements[0].remainingCents, 0);
 assert.equal(r2.entitlements[0].redeemedCents, 1000);
 assert.equal(r2.summary.currency, 'USD');
 assert.equal(r2.summary.totalRedeemedCents, 1000);
 assert.deepEqual(r2.summary.totalsByCurrency, { USD: { remainingCents: 0, redeemedCents: 1000 } });
});

test('marks unexplained partial funding as unverified_funding, scopes IDs per source/account, matches 1-to-1 refunds, and merges duplicate identities', async () => {
 // $15 order with only $5 Uber Cash documented ($10 unexplained) -> unverified_funding, blocks likely_unused
 const partialUnknown = classifyOrderFunding({ type: 'ride', totalCents: 1500, uberCashCents: 500 });
 assert.equal(partialUnknown.fundingType, FUNDING_TYPES.UNVERIFIED_FUNDING);
 assert.equal(partialUnknown.cardChargeExpected, null);
 assert.equal(partialUnknown.reconcilesUberCash, true);
 assert.equal(partialUnknown.reconcilesStatementCredit, false);

 const partialCardUnknown = classifyOrderFunding({ type: 'ride', totalCents: 1500, cardChargedCents: 500 });
 assert.equal(partialCardUnknown.fundingType, FUNDING_TYPES.UNVERIFIED_FUNDING);
 assert.equal(partialCardUnknown.cardChargeExpected, true);

 const partialAdapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  receiptSource: {
   async listReceipts() {
    return {
     syncedAt: FRESH_ISO,
     complete: true,
     receipts: [{ id: 'p-1', type: 'ride', occurredAt: '2026-12-05T10:00:00.000Z', totalCents: 1500, uberCashCents: 500 }]
    };
   }
  },
  now: () => NOW_MS
 });
 const rPartial = await partialAdapter.reconcile(OWNER, { entitlements: [makeEntitlement({ id: 'uc-p', amountCents: 1500 })] });
 assert.equal(rPartial.entitlements[0].status, BENEFIT_STATUSES.UNVERIFIED);
 assert.equal(rPartial.entitlements[0].redeemedCents, 500);
 assert.ok(rPartial.entitlements[0].reasons.includes('unverified_order_funding'));

 // Source/account-scoped IDs + 1-to-1 cross-source refund + cross-source identity merge
 const dedupeAdapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  accountClient: {
   async getOrderHistory() {
    return {
     supported: true,
     fetchedAt: FRESH_ISO,
     orders: [
      // Same rawId 'shared-1' as email receipt below, but different amount (different order!)
      { id: 'shared-1', accountId: 'acct-1', type: 'ride', occurredAt: '2026-12-04T10:00:00.000Z', totalCents: 500, uberCashCents: 500, cardChargedCents: 0, entitlementId: 'uc-acct1' },
      // Two identical-timestamp API orders + ONE email refund -> ONE must survive!
      { id: 'dup-ord-1', type: 'ride', occurredAt: '2026-12-06T12:00:00.000Z', totalCents: 600, uberCashCents: 600, cardChargedCents: 0, entitlementId: 'uc-survive' },
      { id: 'dup-ord-2', type: 'ride', occurredAt: '2026-12-06T12:00:00.000Z', totalCents: 600, uberCashCents: 600, cardChargedCents: 0, entitlementId: 'uc-survive' },
      // Unlinked API order merged with email receipt linked to card B -> must preserve entitlementId 'uc-card-b'
      { id: 'api-unlinked', type: 'eats_order', occurredAt: '2026-12-08T12:00:00.000Z', totalCents: 1000, uberCashCents: 1000, cardChargedCents: 0 }
     ]
    };
   }
  },
  receiptSource: {
   async listReceipts() {
    return {
     syncedAt: FRESH_ISO,
     complete: true,
     receipts: [
      // Different source reusing id 'shared-1' with different amount + account-2 tombstone must not cancel acct-1
      { id: 'shared-1', accountId: 'acct-2', type: 'eats_order', occurredAt: '2026-12-04T11:00:00.000Z', totalCents: 700, uberCashCents: 700, cardChargedCents: 0, entitlementId: 'uc-acct2' },
      { id: 'shared-1', accountId: 'acct-2', status: 'cancelled' },
      // Second acct-2 order reusing 'shared-1' after different source? No, acct-2 shared-1 cancelled, acct-1 shared-1 survives!
      // Single cross-source refund cancels only ONE of dup-ord-1 / dup-ord-2
      { id: 'email-ref-one', type: 'ride', occurredAt: '2026-12-06T12:00:00.000Z', totalCents: 600, uberCashCents: 600, cardChargedCents: 0, refunded: true },
      // Email receipt carrying entitlementId 'uc-card-b' merges into api-unlinked
      { id: 'email-linked-b', type: 'eats_order', occurredAt: '2026-12-08T12:00:00.000Z', totalCents: 1000, uberCashCents: 1000, cardChargedCents: 0, entitlementId: 'uc-card-b' }
     ]
    };
   }
  },
  now: () => NOW_MS
 });
 const rDedupe = await dedupeAdapter.reconcile(OWNER, {
  entitlements: [
   makeEntitlement({ id: 'uc-acct1', amountCents: 500 }),
   makeEntitlement({ id: 'uc-acct2', amountCents: 700 }),
   makeEntitlement({ id: 'uc-survive', amountCents: 600 }),
   makeEntitlement({ id: 'uc-card-a', amountCents: 1000, expiresAt: '2026-12-20T23:59:59.000Z' }),
   makeEntitlement({ id: 'uc-card-b', amountCents: 1000, expiresAt: '2026-12-31T23:59:59.000Z' })
  ]
 });
 const dById = Object.fromEntries(rDedupe.entitlements.map(e => [e.entitlementId, e]));
 assert.equal(dById['uc-acct1'].status, BENEFIT_STATUSES.VERIFIED_REDEEMED);
 assert.equal(dById['uc-acct2'].redeemedCents, 0);
 assert.equal(dById['uc-survive'].status, BENEFIT_STATUSES.VERIFIED_REDEEMED);
 assert.equal(dById['uc-card-a'].redeemedCents, 0);
 assert.equal(dById['uc-card-b'].status, BENEFIT_STATUSES.VERIFIED_REDEEMED);
});

test('selects newer snapshot over older direct snapshot, detects same-time conflicts, and caps pre-snapshot allocation by confirmed balance', async () => {
 // Noon direct balance $15 vs 5pm owner-confirmed balance $5 -> newer 5pm manual confirmation wins!
 const newerManualAdapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  accountClient: {
   async getWalletSnapshot() {
    return {
     supported: true,
     fetchedAt: '2026-12-15T12:00:00.000Z',
     currency: 'USD',
     expiringCredits: [{ entitlementId: 'uc-a', amountCents: 1500 }]
    };
   }
  },
  manualConfirmations: {
   async getLatest() {
    return {
     confirmationId: 'm-5pm',
     confirmedAt: '2026-12-15T17:00:00.000Z',
     currency: 'USD',
     uberCashBalanceCents: 500,
     expiringCreditCents: 500,
     entitlementBalances: { 'uc-a': 500 }
    };
   }
  },
  now: () => NOW_MS
 });
 const rNewer = await newerManualAdapter.reconcile(OWNER, { entitlements: [makeEntitlement({ id: 'uc-a', amountCents: 1500 })] });
 assert.equal(rNewer.entitlements[0].status, BENEFIT_STATUSES.VERIFIED_UNUSED);
 assert.equal(rNewer.entitlements[0].remainingCents, 500);
 assert.equal(rNewer.entitlements[0].redeemedCents, 1000);

 // Identical timestamp contradicting direct ($15) vs manual ($5) -> UNVERIFIED (conflicting_wallet_snapshots)
 const conflictAdapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  accountClient: {
   async getWalletSnapshot() {
    return { supported: true, fetchedAt: FRESH_ISO, currency: 'USD', expiringCredits: [{ entitlementId: 'uc-a', amountCents: 1500 }] };
   }
  },
  manualConfirmations: {
   async getLatest() {
    return { confirmationId: 'm-same', confirmedAt: FRESH_ISO, currency: 'USD', uberCashBalanceCents: 500, expiringCreditCents: 500, entitlementBalances: { 'uc-a': 500 } };
   }
  },
  now: () => NOW_MS
 });
 const rConflict = await conflictAdapter.reconcile(OWNER, { entitlements: [makeEntitlement({ id: 'uc-a', amountCents: 1500 })] });
 assert.equal(rConflict.entitlements[0].status, BENEFIT_STATUSES.UNVERIFIED);
 assert.ok(rConflict.entitlements[0].reasons.includes('conflicting_wallet_snapshots'));

 // Pre-snapshot untagged $15 receipt must NOT exhaust card A confirmed still at $15; flows to card B instead!
 const preCapAdapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  receiptSource: {
   async listReceipts() {
    return {
     syncedAt: FRESH_ISO,
     complete: false,
     receipts: [
      { id: 'r-old', type: 'eats_order', occurredAt: '2026-12-10T12:00:00.000Z', totalCents: 1500, uberCashCents: 1500, cardChargedCents: 0 }
     ]
    };
   }
  },
  manualConfirmations: {
   async getLatest() {
    return {
     confirmationId: 'm-precap',
     confirmedAt: '2026-12-15T12:00:00.000Z',
     currency: 'USD',
     uberCashBalanceCents: 1500,
     expiringCreditCents: 1500,
     entitlementBalances: { 'uc-a': 1500 }
    };
   }
  },
  now: () => NOW_MS
 });
 const rPreCap = await preCapAdapter.reconcile(OWNER, {
  entitlements: [
   makeEntitlement({ id: 'uc-a', amountCents: 1500, expiresAt: '2026-12-20T23:59:59.000Z' }),
   makeEntitlement({ id: 'uc-b', amountCents: 1500, expiresAt: '2026-12-31T23:59:59.000Z' })
  ]
 });
 const pcById = Object.fromEntries(rPreCap.entitlements.map(e => [e.entitlementId, e]));
 assert.equal(pcById['uc-a'].status, BENEFIT_STATUSES.VERIFIED_UNUSED);
 assert.equal(pcById['uc-a'].remainingCents, 1500);
 assert.equal(pcById['uc-b'].status, BENEFIT_STATUSES.VERIFIED_REDEEMED);
 assert.equal(pcById['uc-b'].redeemedCents, 1500);
});

test('caps late statement credits by unreimbursed charges, carries post-manual statement credits, deduplicates qualifying charges, and scopes membership bills', async () => {
 // 1. Dec ($10 ent, $5 charge + $5 credit) + Jan ($10 ent, $10 charge + $10 credit): Dec must NOT steal Jan's credit
 const janNowMs = Date.parse('2027-01-06T18:00:00.000Z');
 const janFreshIso = '2027-01-06T17:00:00.000Z';
 const janAdapter = createUberBenefitsAdapter({ enabled: true, authorize: allowOwner, now: () => janNowMs });
 const decEnt = makeEntitlement({ id: 'stmt-dec', kind: BENEFIT_KINDS.STATEMENT_CREDIT, amountCents: 1000, cardSlotId: 'slot-b', periodStart: '2026-12-01T00:00:00.000Z', expiresAt: '2026-12-31T23:59:59.000Z' });
 const janEnt = makeEntitlement({ id: 'stmt-jan', kind: BENEFIT_KINDS.STATEMENT_CREDIT, amountCents: 1000, cardSlotId: 'slot-b', periodStart: '2027-01-01T00:00:00.000Z', expiresAt: '2027-01-31T23:59:59.000Z' });

 const rNoSteal = await janAdapter.reconcile(OWNER, {
  entitlements: [decEnt, janEnt],
  statementSync: {
   syncedAt: janFreshIso,
   complete: false,
   charges: [
    { id: 'c-dec', merchant: 'UBER TRIP', postedAt: '2026-12-10T10:00:00.000Z', amountCents: 500, cardSlotId: 'slot-b' },
    { id: 'c-jan', merchant: 'UBER TRIP', postedAt: '2027-01-02T10:00:00.000Z', amountCents: 1000, cardSlotId: 'slot-b' }
   ],
   statementCredits: [
    { id: 'cr-dec', merchant: 'UBER TRIP CREDIT', postedAt: '2026-12-12T10:00:00.000Z', amountCents: 500, cardSlotId: 'slot-b' },
    { id: 'cr-jan', merchant: 'UBER TRIP CREDIT', postedAt: '2027-01-04T10:00:00.000Z', amountCents: 1000, cardSlotId: 'slot-b' }
   ]
  }
 });
 const nsById = Object.fromEntries(rNoSteal.entitlements.map(e => [e.entitlementId, e]));
 assert.equal(nsById['stmt-dec'].status, BENEFIT_STATUSES.UNVERIFIED);
 assert.equal(nsById['stmt-dec'].redeemedCents, 500);
 assert.equal(nsById['stmt-jan'].status, BENEFIT_STATUSES.VERIFIED_REDEEMED);
 assert.equal(nsById['stmt-jan'].redeemedCents, 1000);

 // Ambiguous late unlinked credit when BOTH Dec and Jan have unreimbursed qualifying charges
 const rAmbig = await janAdapter.reconcile(OWNER, {
  entitlements: [decEnt, janEnt],
  statementSync: {
   syncedAt: janFreshIso,
   complete: false,
   charges: [
    { id: 'c-dec2', merchant: 'UBER TRIP', postedAt: '2026-12-28T10:00:00.000Z', amountCents: 500, cardSlotId: 'slot-b' },
    { id: 'c-jan2', merchant: 'UBER TRIP', postedAt: '2027-01-02T10:00:00.000Z', amountCents: 500, cardSlotId: 'slot-b' }
   ],
   statementCredits: [
    { id: 'cr-ambig', merchant: 'UBER TRIP CREDIT', postedAt: '2027-01-04T10:00:00.000Z', amountCents: 500, cardSlotId: 'slot-b' }
   ]
  }
 });
 const ambDec = rAmbig.entitlements.find(e => e.entitlementId === 'stmt-dec');
 assert.equal(ambDec.redeemedCents, 0);
 assert.ok(ambDec.reasons.includes('ambiguous_late_statement_credit'));

 // 2. Two same-card $10 entitlements with manual balances a:0, b:1000 + later untagged $10 credit -> b gets the credit
 const carryStmtAdapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  manualConfirmations: {
   async getLatest() {
    return {
     confirmationId: 'm-carry',
     confirmedAt: '2026-12-15T12:00:00.000Z',
     currency: 'USD',
     uberCashBalanceCents: 0,
     expiringCreditCents: 0,
     entitlementBalances: { 'stmt-a': 0, 'stmt-b': 1000 }
    };
   }
  },
  now: () => NOW_MS
 });
 const rCarry = await carryStmtAdapter.reconcile(OWNER, {
  entitlements: [
   makeEntitlement({ id: 'stmt-a', kind: BENEFIT_KINDS.STATEMENT_CREDIT, amountCents: 1000, cardSlotId: 'slot-x', expiresAt: '2026-12-20T23:59:59.000Z' }),
   makeEntitlement({ id: 'stmt-b', kind: BENEFIT_KINDS.STATEMENT_CREDIT, amountCents: 1000, cardSlotId: 'slot-x', expiresAt: '2026-12-31T23:59:59.000Z' })
  ],
  statementSync: {
   syncedAt: FRESH_ISO,
   complete: false,
   charges: [],
   statementCredits: [
    { id: 'cr-post-10', merchant: 'UBER TRIP CREDIT', postedAt: '2026-12-15T16:00:00.000Z', amountCents: 1000, cardSlotId: 'slot-x' }
   ]
  }
 });
 const cById = Object.fromEntries(rCarry.entitlements.map(e => [e.entitlementId, e]));
 assert.equal(cById['stmt-a'].status, BENEFIT_STATUSES.VERIFIED_REDEEMED);
 assert.equal(cById['stmt-b'].status, BENEFIT_STATUSES.VERIFIED_REDEEMED);
 assert.equal(cById['stmt-b'].remainingCents, 0);

 // 3. Union of distinct charges across statement ($6) + receipt ($7) + overlapping ($5) = $18 total, 3 orders (not 4)
 const unionAdapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  receiptSource: {
   async listReceipts() {
    return {
     syncedAt: FRESH_ISO,
     complete: false,
     receipts: [
      { id: 'r-only-7', type: 'ride', occurredAt: '2026-12-05T10:00:00.000Z', totalCents: 700, uberCashCents: 0, cardChargedCents: 700, cardSlotId: 'slot-u' },
      { id: 'r-ovlp-5', type: 'ride', occurredAt: '2026-12-06T10:00:00.000Z', totalCents: 500, uberCashCents: 0, cardChargedCents: 500, cardSlotId: 'slot-u' }
     ]
    };
   }
  },
  now: () => NOW_MS
 });
 const rUnion = await unionAdapter.reconcile(OWNER, {
  entitlements: [makeEntitlement({ id: 'stmt-u', kind: BENEFIT_KINDS.STATEMENT_CREDIT, amountCents: 2000, cardSlotId: 'slot-u' })],
  statementSync: {
   syncedAt: FRESH_ISO,
   complete: false,
   charges: [
    { id: 's-only-6', merchant: 'UBER TRIP', postedAt: '2026-12-04T10:00:00.000Z', amountCents: 600, cardSlotId: 'slot-u' },
    { id: 's-ovlp-5', merchant: 'UBER TRIP', postedAt: '2026-12-07T10:00:00.000Z', amountCents: 500, cardSlotId: 'slot-u' }
   ],
   statementCredits: []
  }
 });
 assert.equal(rUnion.entitlements[0].pendingChargeCents, 1800);
 assert.equal(rUnion.entitlements[0].fundingBreakdown.cardFundedOrders, 3);

 // 4. Scoped single-use membership bill: applies ONLY to matching Dec USD card-slot-a, not Nov, Jan, CAD, or card-slot-b
 const memScopeAdapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  accountClient: {
   async getMembershipStatus() {
    return {
     supported: true,
     fetchedAt: FRESH_ISO,
     active: true,
     fundedBy: 'statement_credit',
     billedAmountCents: 999,
     currency: 'USD',
     billingCycleStart: '2026-12-05T00:00:00.000Z',
     cardSlotId: 'slot-a'
    };
   }
  },
  now: () => NOW_MS
 });
 const rMemScope = await memScopeAdapter.reconcile(OWNER, {
  entitlements: [
   makeEntitlement({ id: 'mem-nov', kind: BENEFIT_KINDS.MEMBERSHIP_CREDIT, amountCents: 999, cardSlotId: 'slot-a', periodStart: '2026-11-01T00:00:00.000Z', expiresAt: '2026-11-30T23:59:59.000Z' }),
   makeEntitlement({ id: 'mem-dec-a', kind: BENEFIT_KINDS.MEMBERSHIP_CREDIT, amountCents: 999, cardSlotId: 'slot-a' }),
   makeEntitlement({ id: 'mem-dec-a2', kind: BENEFIT_KINDS.MEMBERSHIP_CREDIT, amountCents: 999, cardSlotId: 'slot-a' }),
   makeEntitlement({ id: 'mem-dec-b', kind: BENEFIT_KINDS.MEMBERSHIP_CREDIT, amountCents: 999, cardSlotId: 'slot-b' }),
   makeEntitlement({ id: 'mem-dec-cad', kind: BENEFIT_KINDS.MEMBERSHIP_CREDIT, amountCents: 999, cardSlotId: 'slot-a', currency: 'CAD' }),
   makeEntitlement({ id: 'mem-jan', kind: BENEFIT_KINDS.MEMBERSHIP_CREDIT, amountCents: 999, cardSlotId: 'slot-a', periodStart: '2027-01-01T00:00:00.000Z', expiresAt: '2027-01-31T23:59:59.000Z' })
  ]
 });
 const msById = Object.fromEntries(rMemScope.entitlements.map(e => [e.entitlementId, e]));
 assert.equal(msById['mem-dec-a'].pendingChargeCents, 999);
 assert.ok(msById['mem-dec-a'].reasons.includes('membership_billed_credit_pending'));
 assert.equal(msById['mem-dec-a2'].pendingChargeCents, 0); // single-use, not repeated
 assert.equal(msById['mem-nov'].pendingChargeCents, 0);
 assert.equal(msById['mem-dec-b'].pendingChargeCents, 0);
 assert.equal(msById['mem-dec-cad'].pendingChargeCents, 0);
 assert.equal(msById['mem-jan'].pendingChargeCents, 0);
});

test('scopes statement IDs per card, enforces charge date bounds, excludes expired explicit grants, resolves simultaneous explicit/pooled snapshots, blocks ambiguous credits for both windows, reserves settled membership bills, reconciles manual balance with historical charges, and guards unstarted likely_unused', async () => {
 // 1. Provider-local statement IDs on different cards are preserved; reversal on slot-b does not cancel slot-a
 const stmtIdAdapter = createUberBenefitsAdapter({ enabled: true, authorize: allowOwner, now: () => NOW_MS });
 const rStmtIds = await stmtIdAdapter.reconcile(OWNER, {
  entitlements: [
   makeEntitlement({ id: 's-a', kind: BENEFIT_KINDS.STATEMENT_CREDIT, amountCents: 1000, cardSlotId: 'slot-a' }),
   makeEntitlement({ id: 's-b', kind: BENEFIT_KINDS.STATEMENT_CREDIT, amountCents: 1000, cardSlotId: 'slot-b' })
  ],
  statementSync: {
   syncedAt: FRESH_ISO,
   complete: false,
   charges: [],
   statementCredits: [
    { id: 'prov-1', merchant: 'UBER TRIP CREDIT', postedAt: '2026-12-08T10:00:00.000Z', amountCents: 1000, cardSlotId: 'slot-a' },
    { id: 'prov-1', merchant: 'UBER TRIP CREDIT', postedAt: '2026-12-08T10:00:00.000Z', amountCents: 1000, cardSlotId: 'slot-b' },
    { id: 'prov-1', cardSlotId: 'slot-b', status: 'reversed' }
   ]
  }
 });
 const siById = Object.fromEntries(rStmtIds.entitlements.map(e => [e.entitlementId, e]));
 assert.equal(siById['s-a'].status, BENEFIT_STATUSES.VERIFIED_REDEEMED);
 assert.equal(siById['s-b'].redeemedCents, 0);
 assert.equal(siById['s-b'].status, BENEFIT_STATUSES.UNVERIFIED);

 // 2. Coinciding raw IDs across receipt (Dec 1) and bank charge (Dec 14, >7 days later) must NOT collapse
 const dateBoundAdapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  receiptSource: {
   async listReceipts() {
    return {
     syncedAt: FRESH_ISO,
     complete: false,
     receipts: [{ id: '1', type: 'ride', occurredAt: '2026-12-01T10:00:00.000Z', totalCents: 500, uberCashCents: 0, cardChargedCents: 500, cardSlotId: 'slot-d' }]
    };
   }
  },
  now: () => NOW_MS
 });
 const rDateBound = await dateBoundAdapter.reconcile(OWNER, {
  entitlements: [makeEntitlement({ id: 's-d', kind: BENEFIT_KINDS.STATEMENT_CREDIT, amountCents: 1500, cardSlotId: 'slot-d' })],
  statementSync: {
   syncedAt: FRESH_ISO,
   complete: false,
   charges: [{ id: '1', merchant: 'UBER TRIP', postedAt: '2026-12-14T10:00:00.000Z', amountCents: 500, cardSlotId: 'slot-d' }],
   statementCredits: []
  }
 });
 assert.equal(rDateBound.entitlements[0].pendingChargeCents, 1000);
 assert.equal(rDateBound.entitlements[0].fundingBreakdown.cardFundedOrders, 2);

 // 3. Explicit direct grant that expired before nowMs (13:00 vs 18:00) must NOT assert verified_unused
 const expGrantAdapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  accountClient: {
   async getWalletSnapshot() {
    return {
     supported: true,
     fetchedAt: '2026-12-15T12:00:00.000Z',
     currency: 'USD',
     expiringCredits: [
      { entitlementId: 'uc-exp-grant', amountCents: 1500, currency: 'USD', expiresAt: '2026-12-15T13:00:00.000Z' }
     ]
    };
   }
  },
  now: () => NOW_MS
 });
 const rExpGrant = await expGrantAdapter.reconcile(OWNER, {
  entitlements: [makeEntitlement({ id: 'uc-exp-grant', amountCents: 1500 })]
 });
 assert.equal(rExpGrant.entitlements[0].status, BENEFIT_STATUSES.UNVERIFIED);
 assert.ok(rExpGrant.entitlements[0].reasons.includes('direct_wallet_grant_expired'));

 // 4. Equal-timestamp direct untagged pool (1500) + manual explicit { a: 0, b: 1500 } preserves explicit manual & reserves pool from c
 const simAdapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  accountClient: {
   async getWalletSnapshot() {
    return {
     supported: true,
     fetchedAt: FRESH_ISO,
     currency: 'USD',
     expiringCredits: [{ amountCents: 1500, currency: 'USD' }]
    };
   }
  },
  manualConfirmations: {
   async getLatest() {
    return {
     confirmationId: 'm-sim',
     confirmedAt: FRESH_ISO,
     currency: 'USD',
     uberCashBalanceCents: 1500,
     expiringCreditCents: 1500,
     entitlementBalances: { 'sim-a': 0, 'sim-b': 1500 }
    };
   }
  },
  now: () => NOW_MS
 });
 const rSim = await simAdapter.reconcile(OWNER, {
  entitlements: [
   makeEntitlement({ id: 'sim-a', amountCents: 1500, expiresAt: '2026-12-20T23:59:59.000Z' }),
   makeEntitlement({ id: 'sim-b', amountCents: 1500, expiresAt: '2026-12-25T23:59:59.000Z' }),
   makeEntitlement({ id: 'sim-c', amountCents: 1500, expiresAt: '2026-12-31T23:59:59.000Z' })
  ]
 });
 const simById = Object.fromEntries(rSim.entitlements.map(e => [e.entitlementId, e]));
 assert.equal(simById['sim-a'].status, BENEFIT_STATUSES.VERIFIED_REDEEMED);
 assert.equal(simById['sim-b'].status, BENEFIT_STATUSES.VERIFIED_UNUSED);
 assert.equal(simById['sim-c'].status, BENEFIT_STATUSES.UNVERIFIED);

 // 5. Ambiguous late credit stays unallocated for BOTH December AND January
 const janNowMs = Date.parse('2027-01-06T18:00:00.000Z');
 const janAdapter = createUberBenefitsAdapter({ enabled: true, authorize: allowOwner, now: () => janNowMs });
 const rBothAmbig = await janAdapter.reconcile(OWNER, {
  entitlements: [
   makeEntitlement({ id: 'amb-dec', kind: BENEFIT_KINDS.STATEMENT_CREDIT, amountCents: 500, cardSlotId: 'slot-z', periodStart: '2026-12-01T00:00:00.000Z', expiresAt: '2026-12-31T23:59:59.000Z' }),
   makeEntitlement({ id: 'amb-jan', kind: BENEFIT_KINDS.STATEMENT_CREDIT, amountCents: 500, cardSlotId: 'slot-z', periodStart: '2027-01-01T00:00:00.000Z', expiresAt: '2027-01-31T23:59:59.000Z' })
  ],
  statementSync: {
   syncedAt: '2027-01-06T17:00:00.000Z',
   complete: false,
   charges: [
    { id: 'c-d', merchant: 'UBER TRIP', postedAt: '2026-12-28T10:00:00.000Z', amountCents: 500, cardSlotId: 'slot-z' },
    { id: 'c-j', merchant: 'UBER TRIP', postedAt: '2027-01-02T10:00:00.000Z', amountCents: 500, cardSlotId: 'slot-z' }
   ],
   statementCredits: [
    { id: 'cr-j', merchant: 'UBER TRIP CREDIT', postedAt: '2027-01-04T10:00:00.000Z', amountCents: 500, cardSlotId: 'slot-z' }
   ]
  }
 });
 for (const e of rBothAmbig.entitlements) {
  assert.equal(e.redeemedCents, 0);
  assert.equal(e.status, BENEFIT_STATUSES.UNVERIFIED);
  assert.ok(e.reasons.includes('ambiguous_late_statement_credit'));
 }

 // 6. Settled first membership entitlement still consumes the single-use direct membership bill
 const memSettledAdapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  accountClient: {
   async getMembershipStatus() {
    return {
     supported: true,
     fetchedAt: FRESH_ISO,
     active: true,
     fundedBy: 'statement_credit',
     billedAmountCents: 999,
     currency: 'USD',
     billingCycleStart: '2026-12-05T00:00:00.000Z',
     cardSlotId: 'slot-m'
    };
   }
  },
  now: () => NOW_MS
 });
 const rMemSettled = await memSettledAdapter.reconcile(OWNER, {
  entitlements: [
   makeEntitlement({ id: 'mem-1', kind: BENEFIT_KINDS.MEMBERSHIP_CREDIT, amountCents: 999, cardSlotId: 'slot-m' }),
   makeEntitlement({ id: 'mem-2', kind: BENEFIT_KINDS.MEMBERSHIP_CREDIT, amountCents: 999, cardSlotId: 'slot-m' })
  ],
  statementSync: {
   syncedAt: FRESH_ISO,
   complete: false,
   charges: [],
   statementCredits: [{ id: 'cr-mem-1', merchant: 'UBER ONE CREDIT', postedAt: '2026-12-06T10:00:00.000Z', amountCents: 999, cardSlotId: 'slot-m', entitlementId: 'mem-1' }]
  }
 });
 const msSettled = Object.fromEntries(rMemSettled.entitlements.map(e => [e.entitlementId, e]));
 assert.equal(msSettled['mem-1'].status, BENEFIT_STATUSES.VERIFIED_REDEEMED);
 assert.equal(msSettled['mem-2'].pendingChargeCents, 0);

 // 7. Historical 1000-cent charge + fresh manual balance 400 + post-manual 150-cent credit -> 750 redeemed, 250 remaining, 250 pending
 const histManualAdapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  manualConfirmations: {
   async getLatest() {
    return {
     confirmationId: 'm-hist',
     confirmedAt: '2026-12-15T12:00:00.000Z',
     currency: 'USD',
     uberCashBalanceCents: 0,
     expiringCreditCents: 0,
     entitlementBalances: { 'stmt-h': 400 }
    };
   }
  },
  now: () => NOW_MS
 });
 const rHist = await histManualAdapter.reconcile(OWNER, {
  entitlements: [makeEntitlement({ id: 'stmt-h', kind: BENEFIT_KINDS.STATEMENT_CREDIT, amountCents: 1000, cardSlotId: 'slot-h' })],
  statementSync: {
   syncedAt: FRESH_ISO,
   complete: false,
   charges: [{ id: 'chg-hist', merchant: 'UBER TRIP', postedAt: '2026-12-05T10:00:00.000Z', amountCents: 1000, cardSlotId: 'slot-h' }],
   statementCredits: [{ id: 'crd-after', merchant: 'UBER TRIP CREDIT', postedAt: '2026-12-15T16:00:00.000Z', amountCents: 150, cardSlotId: 'slot-h' }]
  }
 });
 assert.equal(rHist.entitlements[0].redeemedCents, 750);
 assert.equal(rHist.entitlements[0].remainingCents, 250);
 assert.equal(rHist.entitlements[0].pendingChargeCents, 250);
 assert.equal(rHist.entitlements[0].status, BENEFIT_STATUSES.UNVERIFIED);

 // 8. Fresh, complete empty sources must NOT mark unstarted future entitlements likely_unused
 const unstartedAdapter = createUberBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  receiptSource: { async listReceipts() { return { syncedAt: FRESH_ISO, complete: true, receipts: [] }; } },
  now: () => NOW_MS
 });
 const rUnstarted = await unstartedAdapter.reconcile(OWNER, {
  entitlements: [
   makeEntitlement({ id: 'uc-future', periodStart: '2027-01-01T00:00:00.000Z', expiresAt: '2027-01-31T23:59:59.000Z' }),
   makeEntitlement({ id: 'stmt-future', kind: BENEFIT_KINDS.STATEMENT_CREDIT, periodStart: '2027-01-01T00:00:00.000Z', expiresAt: '2027-01-31T23:59:59.000Z' })
  ],
  statementSync: { syncedAt: FRESH_ISO, complete: true, charges: [], statementCredits: [] }
 });
 for (const e of rUnstarted.entitlements) {
  assert.equal(e.status, BENEFIT_STATUSES.UNVERIFIED);
  assert.ok(e.reasons.includes('entitlement_not_started'));
 }
});

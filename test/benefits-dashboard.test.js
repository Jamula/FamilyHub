import test from 'node:test';
import assert from 'node:assert/strict';
import {
 BENEFIT_STATUSES,
 CAPABILITY_STATES,
 CONFIDENCE_LEVELS,
 ENTITLEMENT_TYPES,
 FRESHNESS_STATES,
 RELEVANCE_REASONS,
 SOURCE_STATES,
 WRITE_ACTIONS,
 computeBenefitDedupeKey,
 createBenefitsDashboard,
 createInMemoryBenefitStores
} from '../src/benefits/dashboard.js';

const NOW_ISO = '2026-03-28T12:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);
const CYCLE_START = '2026-03-01T00:00:00.000Z';
const CYCLE_END = '2026-03-31T23:59:59.000Z';

const ACTORS = Object.freeze({
 'session-owner': { id: 'owner-1', role: 'owner', active: true },
 'session-parent': { id: 'parent-1', role: 'parent', active: true },
 'session-child': { id: 'child-1', role: 'child', active: true },
 'session-inactive': { id: 'owner-1', role: 'owner', active: false }
});

function makeConsent(overrides = {}) {
 return {
  approved: true,
  requestId: 'req-1',
  actorId: 'owner-1',
  action: WRITE_ACTIONS.MANUAL_CONFIRMATION,
  benefitDedupeKey: 'custom-key',
  targetProvider: 'manual',
  targetStatus: BENEFIT_STATUSES.VERIFIED_REDEEMED,
  expiresAt: '2026-03-28T13:00:00.000Z',
  ...overrides
 };
}

function makeBenefit(overrides = {}) {
 return {
  id: 'ben-1',
  ownerId: 'owner-1',
  accountIdentity: 'acct-alpha',
  cardId: 'card-alpha',
  cardLabel: 'Synthetic Sapphire',
  provider: 'cardpointers',
  sourceId: 'cardpointers',
  merchant: 'uber',
  category: 'rideshare',
  entitlementType: ENTITLEMENT_TYPES.WALLET_CREDIT,
  title: 'Monthly Uber Cash',
  promotionTermsKey: 'monthly-uber-15',
  totalValueCents: 1500,
  cycleStart: CYCLE_START,
  cycleEnd: CYCLE_END,
  expiresAt: CYCLE_END,
  reportedStatus: BENEFIT_STATUSES.VERIFIED_UNUSED,
  writeCapability: CAPABILITY_STATES.MANUAL_ONLY,
  evidence: [{ source: 'cardpointers', kind: 'offer_catalog', recordedAt: '2026-03-28T10:00:00.000Z', summary: 'Catalog synced' }],
  ...overrides
 };
}

function makeFreshSource(sourceId, overrides = {}) {
 return {
  sourceId,
  provider: sourceId,
  state: SOURCE_STATES.AVAILABLE,
  lastSyncedAt: '2026-03-28T11:00:00.000Z',
  capabilities: { read: CAPABILITY_STATES.SUPPORTED, write: CAPABILITY_STATES.MANUAL_ONLY },
  ...overrides
 };
}

function makeDashboard(overrides = {}) {
 let clock = NOW_MS;
 const stores = createInMemoryBenefitStores();
 const dashboard = createBenefitsDashboard({
  enabled: true,
  resolveActor: async session => ACTORS[session] ?? null,
  confirmationStore: stores.confirmationStore,
  reminderStore: stores.reminderStore,
  writeStore: stores.writeStore,
  now: () => clock,
  ...overrides
 });
 return {
  dashboard,
  stores,
  setNow(iso) { clock = Date.parse(iso); },
  advanceMs(ms) { clock += ms; }
 };
}

test('default-disabled dashboard rejects all calls without touching resolvers, sinks or providers', async () => {
 const disabled = createBenefitsDashboard({
  resolveActor() { throw Error('must not execute'); },
  loadSnapshot() { throw Error('must not execute'); },
  reminderSink() { throw Error('must not execute'); },
  writeProvider() { throw Error('must not execute'); }
 });
 assert.equal(disabled.enabled, false);
 for (const fn of [
  () => disabled.getDashboard('session-owner', { benefits: [] }),
  () => disabled.planExpiryReminders('session-owner', { benefits: [] }),
  () => disabled.dispatchExpiryReminders('session-owner', { benefits: [] }),
  () => disabled.confirmBenefit('session-owner', {}),
  () => disabled.requestWriteAction('session-owner', {})
 ]) {
  const res = await fn();
  assert.equal(res.ok, false);
  assert.equal(res.status, 503);
  assert.equal(res.code, 'benefits_dashboard_disabled');
 }

 assert.throws(() => createBenefitsDashboard(null), /Invalid/);
 assert.throws(() => createBenefitsDashboard({ enabled: 'true' }), /enabled must be boolean/);
 assert.throws(() => createBenefitsDashboard({ enabled: true }), /resolveActor required/);
 assert.throws(() => createBenefitsDashboard({ enabled: true, resolveActor: () => null, authorizeRead: 'yes' }), /authorizeRead/);
 assert.throws(() => createBenefitsDashboard({ enabled: true, resolveActor: () => null, loadSnapshot: 1 }), /loadSnapshot/);
 assert.throws(() => createBenefitsDashboard({ enabled: true, resolveActor: () => null, reminderSink: 1 }), /reminderSink/);
 assert.throws(() => createBenefitsDashboard({ enabled: true, resolveActor: () => null, writeProvider: 1 }), /writeProvider/);
 assert.throws(() => createBenefitsDashboard({ enabled: true, resolveActor: () => null, verifyConsent: 1 }), /verifyConsent/);
 assert.throws(() => createBenefitsDashboard({ enabled: true, resolveActor: () => null, now: 1 }), /now clock/);
 assert.throws(() => createBenefitsDashboard({ enabled: true, resolveActor: () => null, defaultFreshnessMaxAgeMs: -1 }), /cent amount/);
});

test('default-deny authorization enforces owner boundaries, member opt-in read scope and fail-closed errors', async () => {
 const { dashboard } = makeDashboard();
 const snapshot = {
  benefits: [makeBenefit(), makeBenefit({ id: 'ben-p', ownerId: 'parent-1', accountIdentity: 'acct-parent' })],
  sources: [makeFreshSource('cardpointers')],
  profile: { habitMerchants: ['uber'] }
 };

 assert.equal((await dashboard.getDashboard('unknown-session', snapshot)).status, 403);
 assert.equal((await dashboard.getDashboard('session-inactive', snapshot)).status, 403);
 assert.equal((await dashboard.getDashboard('session-parent', snapshot)).status, 403);
 assert.equal((await dashboard.getDashboard('session-child', snapshot)).status, 403);
 assert.equal((await dashboard.planExpiryReminders('session-parent', snapshot)).status, 403);
 assert.equal((await dashboard.dispatchExpiryReminders('session-parent', snapshot)).status, 403);
 assert.equal((await dashboard.confirmBenefit('session-parent', { benefitDedupeKey: 'k', status: BENEFIT_STATUSES.VERIFIED_REDEEMED })).status, 403);
 assert.equal((await dashboard.requestWriteAction('session-parent', { action: WRITE_ACTIONS.MARK_REDEEMED })).status, 403);

 // Owner cannot read, plan, confirm or dispatch for another ownerId.
 assert.equal((await dashboard.getDashboard('session-owner', { ...snapshot, ownerId: 'parent-1' })).status, 403);
 assert.equal((await dashboard.planExpiryReminders('session-owner', { ...snapshot, ownerId: 'parent-1' })).status, 403);
 assert.equal((await dashboard.dispatchExpiryReminders('session-owner', { ...snapshot, ownerId: 'parent-1' })).status, 403);

 // Owner sees only own benefits (cross-owner records filtered out).
 const ownerView = await dashboard.getDashboard('session-owner', snapshot);
 assert.equal(ownerView.ok, true);
 assert.equal(ownerView.relevantBenefits.length, 1);
 assert.equal(ownerView.relevantBenefits[0].ownerId, 'owner-1');

 // Explicit authorizeRead grants parent read-only view of own records only; child stays denied.
 const memberDash = createBenefitsDashboard({
  enabled: true,
  resolveActor: async s => ACTORS[s] ?? null,
  authorizeRead: async (actor, scope) => actor.role === 'parent' && scope.ownerId === actor.id,
  now: () => NOW_MS
 });
 const parentView = await memberDash.getDashboard('session-parent', snapshot);
 assert.equal(parentView.ok, true);
 assert.equal(parentView.relevantBenefits.length, 1);
 assert.equal(parentView.relevantBenefits[0].ownerId, 'parent-1');
 assert.equal((await memberDash.getDashboard('session-parent', { ...snapshot, ownerId: 'owner-1' })).status, 403);
 assert.equal((await memberDash.getDashboard('session-child', snapshot)).status, 403);

 // Throwing resolveActor or authorizeRead fails closed.
 const throwingAuth = createBenefitsDashboard({
  enabled: true,
  resolveActor: async () => { throw Error('boom'); },
  now: () => NOW_MS
 });
 assert.equal((await throwingAuth.getDashboard('session-owner', snapshot)).status, 403);

 const throwingPolicy = createBenefitsDashboard({
  enabled: true,
  resolveActor: async s => ACTORS[s] ?? null,
  authorizeRead: async () => { throw Error('policy failure'); },
  now: () => NOW_MS
 });
 assert.equal((await throwingPolicy.getDashboard('session-parent', snapshot)).status, 403);
});

test('deduplicates same card and promotion without double-counting while preserving distinct entitlements and partial credits', async () => {
 const { dashboard } = makeDashboard();
 const dupA = makeBenefit({
  id: 'cp-uber-1',
  sourceId: 'cardpointers',
  provider: 'cardpointers',
  totalValueCents: 1500,
  expiresAt: '2026-03-31T23:59:59.000Z',
  writeCapability: CAPABILITY_STATES.SUPPORTED,
  evidence: [{ source: 'cardpointers', kind: 'offer', recordedAt: '2026-03-28T09:00:00.000Z', summary: 'Uber Cash offer', referenceId: 'ev-1' }]
 });
 const dupB = makeBenefit({
  id: 'uber-api-1',
  sourceId: 'uber',
  provider: 'uber',
  cardId: 'card-alpha-alias',
  totalValueCents: 1500,
  expiresAt: '2026-03-30T23:59:59.000Z',
  reportedRedeemedCents: 500,
  evidence: [
   { source: 'cardpointers', kind: 'offer', recordedAt: '2026-03-28T09:00:00.000Z', summary: 'Uber Cash offer', referenceId: 'ev-1' },
   { source: 'uber', kind: 'wallet_ledger', recordedAt: '2026-03-28T10:30:00.000Z', summary: 'Wallet balance checked', referenceId: 'ev-2' }
  ]
 });
 // Distinct second card with same merchant must NOT collapse.
 const secondCard = makeBenefit({
  id: 'cp-uber-card2',
  accountIdentity: 'acct-beta',
  cardId: 'card-beta',
  cardLabel: 'Synthetic Gold',
  totalValueCents: 1000
 });
 // Same card, distinct promotion terms (DoorDash restaurant vs non-restaurant).
 const ddRest = makeBenefit({
  id: 'dd-rest',
  accountIdentity: 'acct-alpha',
  merchant: 'doordash',
  category: 'delivery',
  entitlementType: ENTITLEMENT_TYPES.PROMO_CREDIT,
  title: 'DoorDash Restaurant Promo',
  promotionTermsKey: 'dashpass-restaurant-5',
  totalValueCents: 500,
  perOrderCapCents: 500
 });
 const ddNonRest = makeBenefit({
  id: 'dd-nonrest',
  accountIdentity: 'acct-alpha',
  merchant: 'doordash',
  category: 'delivery',
  entitlementType: ENTITLEMENT_TYPES.PROMO_CREDIT,
  title: 'DoorDash Non-Restaurant Promo',
  promotionTermsKey: 'dashpass-non-restaurant-10',
  totalValueCents: 1000,
  perOrderCapCents: 1000
 });

 // Partial credits with duplicate redemptionEvent referenceId and a pending event (must not count pending as redeemed).
 const reconciliations = [
  {
   id: 'rec-1',
   benefitId: 'cp-uber-1',
   sourceId: 'transactions',
   status: BENEFIT_STATUSES.LIKELY_UNUSED,
   reconciledAt: '2026-03-28T11:15:00.000Z',
   redemptionEvents: [
    { referenceId: 'tx-101', amountCents: 600, kind: 'wallet_redemption', postedAt: '2026-03-10T10:00:00.000Z' },
    { referenceId: 'tx-101', amountCents: 600, kind: 'wallet_redemption', postedAt: '2026-03-10T10:00:00.000Z' },
    { referenceId: 'tx-pending', amountCents: 400, pending: true, kind: 'pending_charge' }
   ],
   evidence: [{ source: 'transactions', kind: 'wallet_redemption', recordedAt: '2026-03-10T10:00:00.000Z', summary: 'Partial Uber Cash ride', amountCents: 600, referenceId: 'tx-101', authoritative: true }]
  },
  // Duplicate summary reconciliation batch from same sourceId must not double-count.
  {
   benefitId: 'dd-nonrest',
   sourceId: 'doordash',
   status: BENEFIT_STATUSES.LIKELY_UNUSED,
   redeemedCents: 300,
   walletFundedCents: 300,
   reconciledAt: '2026-03-28T10:00:00.000Z'
  },
  {
   benefitId: 'dd-nonrest',
   sourceId: 'doordash',
   status: BENEFIT_STATUSES.LIKELY_UNUSED,
   redeemedCents: 0,
   walletFundedCents: 400,
   reconciledAt: '2026-03-28T11:00:00.000Z'
  }
 ];

 const res = await dashboard.getDashboard('session-owner', {
  benefits: [dupA, dupB, secondCard, ddRest, ddNonRest],
  reconciliations,
  sources: [
   makeFreshSource('cardpointers'),
   makeFreshSource('uber'),
   makeFreshSource('transactions'),
   makeFreshSource('doordash')
  ],
  profile: {
   subscriptions: ['doordash'],
   habitMerchants: ['uber']
  }
 });

 assert.equal(res.ok, true);
 assert.equal(res.summary.duplicateRecordsCollapsed, 1);
 assert.equal(res.summary.totalRelevantCount, 4);

 const uberAlpha = res.relevantBenefits.find(b => b.accountIdentity === 'acct-alpha' && b.merchant === 'uber');
 assert.deepEqual(uberAlpha.mergedRecordIds, ['cp-uber-1', 'uber-api-1']);
 assert.equal(uberAlpha.totalValueCents, 1500);
 assert.equal(uberAlpha.redeemedValueCents, 600);
 assert.equal(uberAlpha.remainingValueCents, 900);
 assert.equal(uberAlpha.pendingValueCents, 400);
 assert.equal(uberAlpha.walletFundedValueCents, 600);
 assert.equal(uberAlpha.status, BENEFIT_STATUSES.LIKELY_UNUSED);
 assert.equal(uberAlpha.expiresAt, '2026-03-30T23:59:59.000Z');
 assert.equal(uberAlpha.evidence.length, 3);

 const ddNonRestView = res.relevantBenefits.find(b => b.promotionTermsKey === 'dashpass-non-restaurant-10');
 assert.equal(ddNonRestView.redeemedValueCents, 400);
 assert.equal(ddNonRestView.remainingValueCents, 600);

 // Verified unused = secondCard (1000) + ddRest (500) = 1500; likely unused = uberAlpha (900) + ddNonRest (600) = 1500.
 assert.equal(res.summary.verifiedRemainingValueCents, 1500);
 assert.equal(res.summary.likelyRemainingValueCents, 1500);
 assert.equal(res.summary.actionableRemainingValueCents, 3000);
 assert.equal(res.summary.redeemedValueCents, 1000);

 // Duplicate records with disagreeing value, reportedRedeemedCents fallback, and upgraded writeCapability.
 const discrepantRes = await dashboard.getDashboard('session-owner', {
  benefits: [
   makeBenefit({ id: 'd-1', totalValueCents: 1000, reportedRedeemedCents: 200, writeCapability: CAPABILITY_STATES.UNSUPPORTED }),
   makeBenefit({ id: 'd-2', sourceId: 'uber', totalValueCents: 1200, reportedRedeemedCents: 400, writeCapability: CAPABILITY_STATES.SUPPORTED }),
   makeBenefit({ id: 'no-status', accountIdentity: 'acct-gamma', merchant: 'lyft', reportedStatus: null, totalValueCents: 500 })
  ],
  sources: [
   makeFreshSource('cardpointers', { capabilities: { read: CAPABILITY_STATES.SUPPORTED, write: CAPABILITY_STATES.SUPPORTED } }),
   makeFreshSource('uber')
  ],
  profile: { habitMerchants: ['uber', 'lyft'] }
 });
 assert.equal(discrepantRes.ok, true);
 const merged = discrepantRes.relevantBenefits.find(b => b.merchant === 'uber');
 assert.equal(merged.valueDiscrepancy, true);
 assert.equal(merged.totalValueCents, 1200);
 assert.equal(merged.redeemedValueCents, 400);
 assert.equal(merged.remainingValueCents, 800);
 assert.equal(merged.writeCapability, CAPABILITY_STATES.SUPPORTED);

 const noStatus = discrepantRes.relevantBenefits.find(b => b.merchant === 'lyft');
 assert.equal(noStatus.status, BENEFIT_STATUSES.UNVERIFIED);
 assert.match(noStatus.statusReason, /Insufficient evidence/);
});

test('distinguishes statuses, detects reimbursed-but-marked-unused drift, handles stale/unavailable sources and missing card charges', async () => {
 const { dashboard } = makeDashboard();
 const streaming = makeBenefit({
  id: 'cp-stream',
  merchant: 'streaming_plus',
  category: 'streaming',
  entitlementType: ENTITLEMENT_TYPES.MEMBERSHIP_CREDIT,
  title: 'Monthly Streaming Credit',
  promotionTermsKey: 'monthly-streaming-20',
  totalValueCents: 2000,
  reportedStatus: BENEFIT_STATUSES.VERIFIED_UNUSED
 });
 const lyftStale = makeBenefit({
  id: 'lyft-1',
  sourceId: 'lyft',
  provider: 'lyft',
  merchant: 'lyft',
  category: 'rideshare',
  entitlementType: ENTITLEMENT_TYPES.PROMO_CREDIT,
  title: 'Lyft In-App Credit',
  promotionTermsKey: 'monthly-lyft-10',
  totalValueCents: 1000,
  reportedStatus: BENEFIT_STATUSES.VERIFIED_UNUSED
 });
 const uberMissingCharge = makeBenefit({
  id: 'uber-missing',
  sourceId: 'uber',
  provider: 'uber',
  merchant: 'uber',
  category: 'rideshare',
  entitlementType: ENTITLEMENT_TYPES.WALLET_CREDIT,
  title: 'Uber Wallet Credit',
  promotionTermsKey: 'uber-wallet-15',
  totalValueCents: 1500,
  reportedStatus: BENEFIT_STATUSES.LIKELY_UNUSED
 });
 const doordashUnavailable = makeBenefit({
  id: 'dd-unavail',
  sourceId: 'doordash',
  provider: 'doordash',
  merchant: 'doordash',
  category: 'delivery',
  entitlementType: ENTITLEMENT_TYPES.PROMO_CREDIT,
  title: 'DoorDash Monthly Promo',
  promotionTermsKey: 'dd-promo-10',
  totalValueCents: 1000,
  reportedStatus: BENEFIT_STATUSES.VERIFIED_UNUSED
 });

 const res = await dashboard.getDashboard('session-owner', {
  benefits: [streaming, lyftStale, uberMissingCharge, doordashUnavailable],
  reconciliations: [
   {
    id: 'rec-stream',
    benefitId: 'cp-stream',
    sourceId: 'transactions',
    status: BENEFIT_STATUSES.VERIFIED_REDEEMED,
    redeemedCents: 2000,
    reconciledAt: '2026-03-15T08:00:00.000Z',
    evidence: [{ source: 'transactions', kind: 'posted_credit', recordedAt: '2026-03-15T08:00:00.000Z', summary: 'Posted $20 streaming reimbursement', amountCents: 2000, referenceId: 'stmt-1', authoritative: true }]
   },
   {
    id: 'rec-uber-missing',
    benefitId: 'uber-missing',
    sourceId: 'transactions',
    status: BENEFIT_STATUSES.UNVERIFIED,
    missingCardCharge: true,
    reconciledAt: '2026-03-28T11:00:00.000Z',
    evidence: [{ source: 'transactions', kind: 'absent_charge', recordedAt: '2026-03-28T11:00:00.000Z', summary: 'No card charge observed; wallet-funded order possible' }]
   }
  ],
  sources: [
   makeFreshSource('cardpointers', { state: SOURCE_STATES.STALE, lastSyncedAt: '2026-03-20T00:00:00.000Z' }),
   makeFreshSource('transactions'),
   makeFreshSource('lyft', { lastSyncedAt: '2026-03-25T00:00:00.000Z', maxAgeMs: 24 * 60 * 60 * 1000 }),
   makeFreshSource('uber'),
   { sourceId: 'doordash', provider: 'doordash', state: SOURCE_STATES.UNAVAILABLE, lastSyncedAt: null, reason: 'Official API unavailable' }
  ],
  profile: {
   subscriptions: [{ merchant: 'streaming_plus', active: true, monthlySpendCents: 2000 }],
   habitMerchants: ['lyft', 'uber', 'doordash']
  }
 });

 assert.equal(res.ok, true);
 const streamView = res.relevantBenefits.find(b => b.merchant === 'streaming_plus');
 assert.equal(streamView.status, BENEFIT_STATUSES.VERIFIED_REDEEMED);
 assert.equal(streamView.remainingValueCents, 0);
 assert.equal(streamView.confidence, CONFIDENCE_LEVELS.HIGH);
 assert.equal(streamView.syncDrift, true);

 const lyftView = res.relevantBenefits.find(b => b.merchant === 'lyft');
 assert.equal(lyftView.status, BENEFIT_STATUSES.UNVERIFIED);
 assert.equal(lyftView.freshness.state, FRESHNESS_STATES.STALE);
 assert.equal(lyftView.confidence, CONFIDENCE_LEVELS.LOW);
 assert.equal(lyftView.manualFallbackRequired, true);

 const uberView = res.relevantBenefits.find(b => b.merchant === 'uber');
 assert.equal(uberView.status, BENEFIT_STATUSES.UNVERIFIED);
 assert.equal(uberView.manualFallbackRequired, true);
 assert.match(uberView.statusReason, /Absent card charge/);

 const ddView = res.relevantBenefits.find(b => b.merchant === 'doordash');
 assert.equal(ddView.status, BENEFIT_STATUSES.UNVERIFIED);
 assert.equal(ddView.freshness.state, FRESHNESS_STATES.UNAVAILABLE);
 assert.equal(ddView.confidence, CONFIDENCE_LEVELS.NONE);
 assert.equal(ddView.manualFallbackRequired, true);

 // Unverified values are never counted in actionableRemainingValueCents.
 assert.equal(res.summary.actionableRemainingValueCents, 0);
 assert.equal(res.summary.unverifiedValueCents, 3500);
 assert.equal(res.summary.redeemedValueCents, 2000);
 assert.equal(res.summary.staleSourceCount, 2);
 assert.equal(res.summary.unavailableSourceCount, 1);
 assert.equal(res.summary.syncDriftCount, 1);
 assert.equal(res.summary.manualActionRequiredCount, 3);

 // Source missing from sources[] or available-without-lastSyncedAt degrades cleanly to unavailable/unverified.
 const unreportedRes = await dashboard.getDashboard('session-owner', {
  benefits: [
   makeBenefit({ id: 'unrep-1', sourceId: 'missing-feed', merchant: 'uber' }),
   makeBenefit({ id: 'nullsync-1', sourceId: 'nullsync', accountIdentity: 'acct-ns', merchant: 'lyft' })
  ],
  sources: [
   { sourceId: 'nullsync', provider: 'nullsync', state: SOURCE_STATES.AVAILABLE, lastSyncedAt: null }
  ],
  profile: { habitMerchants: ['uber', 'lyft'] }
 });
 assert.equal(unreportedRes.ok, true);
 assert.ok(unreportedRes.relevantBenefits.every(b => b.status === BENEFIT_STATUSES.UNVERIFIED && b.freshness.state === FRESHNESS_STATES.UNAVAILABLE));

 // Wallet-funded full redemption, authoritative verified_unused reconciliation, and unsupported source state.
 const edgeRes = await dashboard.getDashboard('session-owner', {
  benefits: [
   {
    id: 'minimal-wallet',
    accountIdentity: 'acct-min',
    merchant: 'uber',
    title: 'Minimal Wallet Credit',
    totalValueCents: 1500,
    cycleStart: CYCLE_START,
    cycleEnd: CYCLE_END
   },
   makeBenefit({ id: 'auth-unused', accountIdentity: 'acct-u', merchant: 'lyft', reportedStatus: null, totalValueCents: 1000 }),
   makeBenefit({ id: 'unsup-1', accountIdentity: 'acct-x', sourceId: 'unsup-src', merchant: 'doordash', totalValueCents: 500 })
  ],
  reconciliations: [
   {
    id: 'rec-wallet-full',
    benefitId: 'minimal-wallet',
    sourceId: 'uber',
    status: BENEFIT_STATUSES.VERIFIED_REDEEMED,
    walletFundedCents: 1500,
    reconciledAt: '2026-03-28T11:30:00.000Z'
   },
   {
    id: 'rec-auth-unused',
    benefitId: 'auth-unused',
    sourceId: 'lyft',
    status: BENEFIT_STATUSES.VERIFIED_UNUSED,
    reconciledAt: '2026-03-28T11:30:00.000Z'
   },
   {
    id: 'rec-dup-ref',
    benefitId: 'auth-unused',
    sourceId: 'lyft',
    referenceId: 'ref-same',
    status: BENEFIT_STATUSES.VERIFIED_UNUSED,
    reconciledAt: '2026-03-28T11:30:00.000Z'
   },
   {
    id: 'rec-dup-ref-2',
    benefitId: 'auth-unused',
    sourceId: 'lyft',
    referenceId: 'ref-same',
    status: BENEFIT_STATUSES.VERIFIED_UNUSED,
    reconciledAt: '2026-03-28T11:30:00.000Z'
   }
  ],
  sources: [
   makeFreshSource('uber'),
   makeFreshSource('lyft'),
   makeFreshSource('cardpointers'),
   { sourceId: 'unsup-src', provider: 'unsup-src', state: SOURCE_STATES.UNSUPPORTED, lastSyncedAt: null }
  ],
  profile: { habitMerchants: ['uber', 'lyft', 'doordash'] }
 });
 assert.equal(edgeRes.ok, true);
 const wFull = edgeRes.relevantBenefits.find(b => b.merchant === 'uber');
 assert.equal(wFull.status, BENEFIT_STATUSES.VERIFIED_REDEEMED);
 assert.match(wFull.statusReason, /wallet\/promotional/);
 const aUnused = edgeRes.relevantBenefits.find(b => b.merchant === 'lyft');
 assert.equal(aUnused.status, BENEFIT_STATUSES.VERIFIED_UNUSED);
 const uSrc = edgeRes.sources.find(s => s.sourceId === 'unsup-src');
 assert.equal(uSrc.capabilities.read, CAPABILITY_STATES.UNSUPPORTED);
});

test('relevance filtering prioritizes subscriptions and normal habits while excluding irrelevant, muted and extra-spend offers', async () => {
 const { dashboard } = makeDashboard();
 const subCredit = makeBenefit({ id: 'b-sub', merchant: 'streaming_plus', category: 'streaming', title: 'Streaming', totalValueCents: 1500 });
 const habitMerchant = makeBenefit({ id: 'b-habit', merchant: 'uber', category: 'rideshare', title: 'Uber', totalValueCents: 1500 });
 const habitCategory = makeBenefit({ id: 'b-cat', merchant: 'local_transit', category: 'transit', title: 'Transit', totalValueCents: 500 });
 const irrelevantLuxury = makeBenefit({ id: 'b-lux', merchant: 'luxury_watch_co', category: 'luxury_retail', title: 'Luxury Retail $50', totalValueCents: 5000 });
 const mutedOffer = makeBenefit({ id: 'b-muted', merchant: 'uber_muted', category: 'rideshare', title: 'Muted Rideshare', totalValueCents: 1000 });
 const extraSpendHabit = makeBenefit({ id: 'b-extra', merchant: 'uber', category: 'rideshare', promotionTermsKey: 'spend-100-get-10', title: 'Spend $100 Get $10', totalValueCents: 1000, minimumSpendCents: 10000 });
 const extraSpendCat = makeBenefit({ id: 'b-extra-cat', merchant: 'metro_pass', category: 'transit', promotionTermsKey: 'spend-50-get-5', title: 'Spend $50 Get $5', totalValueCents: 500, minimumSpendCents: 5000 });
 const inactiveSub = makeBenefit({ id: 'b-inact', merchant: 'cancelled_tv', category: 'entertainment', title: 'Cancelled TV', totalValueCents: 1000 });

 const res = await dashboard.getDashboard('session-owner', {
  benefits: [habitCategory, irrelevantLuxury, habitMerchant, subCredit, mutedOffer, extraSpendHabit, extraSpendCat, inactiveSub],
  sources: [makeFreshSource('cardpointers')],
  profile: {
   subscriptions: [
    { merchant: 'streaming_plus', active: true },
    { merchant: 'cancelled_tv', active: false }
   ],
   habitMerchants: [{ merchant: 'uber', typicalSpendCents: 3000 }],
   habitCategories: ['transit'],
   mutedMerchants: ['uber_muted']
  }
 });

 assert.equal(res.ok, true);
 assert.deepEqual(res.relevantBenefits.map(b => b.merchant), ['streaming_plus', 'uber', 'local_transit']);
 assert.deepEqual(res.relevantBenefits.map(b => b.relevance.reason), [
  RELEVANCE_REASONS.MATCHED_SUBSCRIPTION,
  RELEVANCE_REASONS.MATCHED_HABIT_MERCHANT,
  RELEVANCE_REASONS.MATCHED_HABIT_CATEGORY
 ]);
 assert.equal(res.excludedBenefits.length, 5);
 const byId = Object.fromEntries(res.excludedBenefits.map(b => [b.mergedRecordIds[0], b.relevance]));
 assert.equal(byId['b-lux'].reason, RELEVANCE_REASONS.NON_HABIT_NO_UNNECESSARY_SPEND);
 assert.equal(byId['b-muted'].reason, RELEVANCE_REASONS.MUTED_BY_USER);
 assert.equal(byId['b-extra'].reason, RELEVANCE_REASONS.REQUIRES_EXTRA_SPEND);
 assert.equal(byId['b-extra-cat'].reason, RELEVANCE_REASONS.REQUIRES_EXTRA_SPEND);
 assert.equal(byId['b-inact'].reason, RELEVANCE_REASONS.NON_HABIT_NO_UNNECESSARY_SPEND);
 for (const excluded of res.excludedBenefits) {
  assert.equal(excluded.relevance.recommendedAction, 'skip_do_not_spend');
 }
 assert.equal(res.summary.actionableRemainingValueCents, 3500);
 assert.equal(res.summary.excludedIrrelevantValueCents, 8500);
});

test('month-end reminders include the exclusive next-month boundary with and without timezone configuration', async () => {
 const {dashboard, setNow} = makeDashboard();
 setNow('2026-03-27T12:00:00Z');
 for (const timeZone of [undefined, 'UTC']) {
  const result = await dashboard.planExpiryReminders('session-owner', {
   benefits: [makeBenefit({cycleEnd: '2026-04-01T00:00:00Z', expiresAt: '2026-04-01T00:00:00Z'})],
   sources: [makeFreshSource('cardpointers')], profile: {habitMerchants: ['uber']},
   reminderConfig: {daysBeforeExpiry: 1, monthEndLeadDays: 5, ...(timeZone ? {timeZone} : {})}
  });
  assert.equal(result.reminders.length, 1, timeZone ?? 'UTC fallback');
  assert.equal(result.reminders[0].trigger, 'month_end');
 }
});
test('month-end and expiry reminders enforce configuration, deduplication, concurrency and retry after sink failure', async () => {
 let sinkAttempts = 0;
 let failFirst = true;
 const deliveredMessages = [];
 const { dashboard, setNow } = makeDashboard({
  reminderSink: async reminder => {
   sinkAttempts++;
   await new Promise(resolve => setTimeout(resolve, 10));
   if (failFirst) {
    failFirst = false;
    const preSendErr = Error('transient sink outage');
    preSendErr.definitelyNotSent = true;
    throw preSendErr;
   }
   deliveredMessages.push(reminder);
  }
 });

 // On March 27 (4 days before March 31 month-end), month-end lead=5 triggers current-month expiring benefits.
 setNow('2026-03-27T12:00:00.000Z');
 const snapshot = {
  benefits: [
   makeBenefit({ id: 'b-exp', merchant: 'uber', title: 'Uber Credit', totalValueCents: 1500, expiresAt: '2026-03-31T23:59:59.000Z' }),
   makeBenefit({ id: 'b-month-only', merchant: 'lyft', title: 'Lyft Credit', totalValueCents: 1000, expiresAt: '2026-03-31T20:00:00.000Z' }),
   makeBenefit({ id: 'b-far', merchant: 'streaming_plus', title: 'Annual Credit', totalValueCents: 5000, cycleEnd: '2026-06-30T23:59:59.000Z', expiresAt: '2026-06-30T23:59:59.000Z' }),
   makeBenefit({ id: 'b-small', merchant: 'doordash', title: 'Tiny Credit', totalValueCents: 50, expiresAt: '2026-03-31T23:59:59.000Z' }),
   makeBenefit({ id: 'b-redeemed', merchant: 'transit_pass', category: 'transit', title: 'Redeemed Transit', totalValueCents: 500, reportedStatus: BENEFIT_STATUSES.VERIFIED_REDEEMED }),
   makeBenefit({ id: 'b-expired', merchant: 'uber', promotionTermsKey: 'old-promo', title: 'Expired Promo', totalValueCents: 1000, expiresAt: '2026-03-20T00:00:00.000Z' }),
   makeBenefit({ id: 'b-unverified', sourceId: 'manual-src', merchant: 'uber', promotionTermsKey: 'unver-promo', title: 'Manual Uber Check', totalValueCents: 1000 }),
   makeBenefit({ id: 'b-irrelevant', merchant: 'luxury_spa', category: 'luxury', title: 'Luxury Spa', totalValueCents: 10000 })
  ],
  sources: [
   makeFreshSource('cardpointers'),
   { sourceId: 'manual-src', provider: 'manual-src', state: SOURCE_STATES.MANUAL_ONLY, lastSyncedAt: null }
  ],
  profile: {
   subscriptions: ['streaming_plus'],
   habitMerchants: ['uber', 'lyft', 'doordash'],
   habitCategories: ['transit']
  }
 };

 // Plan with daysBeforeExpiry=2 and monthEndLeadDays=5 -> triggers via month_end for b-exp & b-month-only only.
 const plan = await dashboard.planExpiryReminders('session-owner', {
  ...snapshot,
  reminderConfig: { daysBeforeExpiry: 2, monthEndLeadDays: 5, minRemainingValueCents: 100, includeUnverified: false }
 });
 assert.equal(plan.ok, true);
 assert.equal(plan.reminders.length, 2);
 assert.ok(plan.reminders.every(r => r.trigger === 'month_end' && !r.manualCheckOnly));
 assert.ok(plan.skipped.some(s => s.reason === 'already_redeemed'));
 assert.ok(plan.skipped.some(s => s.reason === 'already_expired'));
 assert.ok(plan.skipped.some(s => s.reason === 'below_min_value_threshold'));
 assert.ok(plan.skipped.some(s => s.reason === 'outside_reminder_window'));
 assert.ok(plan.skipped.some(s => s.reason === 'unverified_excluded_by_policy'));
 assert.ok(plan.skipped.some(s => s.reason === RELEVANCE_REASONS.NON_HABIT_NO_UNNECESSARY_SPEND));

 // Include unverified emits manualCheckOnly guidance without claiming unused.
 const planWithUnverified = await dashboard.planExpiryReminders('session-owner', {
  ...snapshot,
  reminderConfig: { daysBeforeExpiry: 5, includeUnverified: true }
 });
 const unvRem = planWithUnverified.reminders.find(r => r.title === 'Manual Uber Check');
 assert.equal(unvRem.manualCheckOnly, true);
 assert.match(unvRem.message, /status unverified/);

 // Disabled reminder config emits nothing.
 const disabledDispatch = await dashboard.dispatchExpiryReminders('session-owner', { ...snapshot, reminderConfig: { enabled: false } });
 assert.equal(disabledDispatch.ok, true);
 assert.equal(disabledDispatch.totalPlanned, 0);

 // Reminder dispatch without consent is rejected before reserving or invoking sink.
 const noConsentDispatch = await dashboard.dispatchExpiryReminders('session-owner', { ...snapshot, reminderConfig: { daysBeforeExpiry: 2, monthEndLeadDays: 5, minRemainingValueCents: 100 } });
 assert.equal(noConsentDispatch.ok, false);
 assert.equal(noConsentDispatch.status, 403);
 assert.equal(noConsentDispatch.code, 'explicit_consent_required');

 const remConsent = (reqId = 'rem-consent-1') => makeConsent({
  requestId: reqId,
  action: WRITE_ACTIONS.DISPATCH_REMINDERS,
  benefitDedupeKey: 'expiry_reminders',
  targetProvider: 'reminder_sink',
  targetStatus: 'dispatch',
  expiresAt: '2026-03-28T00:00:00.000Z'
 });

 // First dispatch: first reminder fails transiently (definitelyNotSent), second succeeds.
 const cfg = { daysBeforeExpiry: 2, monthEndLeadDays: 5, minRemainingValueCents: 100 };
 const first = await dashboard.dispatchExpiryReminders('session-owner', { ...snapshot, reminderConfig: cfg, consent: remConsent('rem-1') });
 assert.equal(first.ok, false);
 assert.equal(first.status, 207);
 assert.equal(first.failed.length, 1);
 assert.equal(first.delivered.length, 1);

 // Retry concurrently: the previously failed reminder succeeds ONCE, the already-delivered one is deduplicated!
 const [retryA, retryB] = await Promise.all([
  dashboard.dispatchExpiryReminders('session-owner', { ...snapshot, reminderConfig: cfg, consent: remConsent('rem-2a') }),
  dashboard.dispatchExpiryReminders('session-owner', { ...snapshot, reminderConfig: cfg, consent: remConsent('rem-2b') })
 ]);
 assert.equal(retryA.ok, true);
 assert.equal(retryB.ok, true);
 assert.equal(retryA.delivered.length + retryB.delivered.length, 1);
 assert.equal(deliveredMessages.length, 2);
 assert.equal(sinkAttempts, 3); // 1 failed + 2 successful deliveries, never duplicated.

 // Subsequent run delivers zero new reminders.
 const repeat = await dashboard.dispatchExpiryReminders('session-owner', { ...snapshot, reminderConfig: cfg, consent: remConsent('rem-3') });
 assert.equal(repeat.ok, true);
 assert.equal(repeat.delivered.length, 0);
 assert.equal(repeat.deduplicated.length, 2);

 // Concurrent dispatch when sink fails pre-send reports failure to all waiters rather than false deduplication.
 const failDash = makeDashboard({
  reminderSink: async () => {
   await new Promise(resolve => setTimeout(resolve, 10));
   const err = Error('sink down');
   err.definitelyNotSent = true;
   throw err;
  }
 });
 failDash.setNow('2026-03-27T12:00:00.000Z');
 const [f1, f2] = await Promise.all([
  failDash.dashboard.dispatchExpiryReminders('session-owner', {
   benefits: [makeBenefit({ id: 'b-fail', merchant: 'uber', expiresAt: '2026-03-31T23:59:59.000Z' })],
   sources: [makeFreshSource('cardpointers')],
   profile: { habitMerchants: ['uber'] },
   consent: remConsent('rem-fail-1')
  }),
  failDash.dashboard.dispatchExpiryReminders('session-owner', {
   benefits: [makeBenefit({ id: 'b-fail', merchant: 'uber', expiresAt: '2026-03-31T23:59:59.000Z' })],
   sources: [makeFreshSource('cardpointers')],
   profile: { habitMerchants: ['uber'] },
   consent: remConsent('rem-fail-2')
  })
 ]);
 assert.equal(f1.ok, false);
 assert.equal(f2.ok, false);
 assert.equal(f1.failed.length, 1);
 assert.equal(f2.failed.length, 1);
 const storedFailed = await failDash.stores.reminderStore.get(f1.failed[0].reminderKey);
 assert.equal(storedFailed.state, 'failed');
 assert.equal(await failDash.stores.reminderStore.get('nonexistent-key'), null);

 // Invalid dispatch input returns 400.
 const badDispatch = await dashboard.dispatchExpiryReminders('session-owner', { benefits: 'not-array' });
 assert.equal(badDispatch.ok, false);
 assert.equal(badDispatch.status, 400);
});

test('manual confirmation resolves unavailable/stale benefits, enforces explicit consent, idempotency and staleness', async () => {
 const { dashboard, setNow, advanceMs } = makeDashboard();
 const benefit = makeBenefit({
  id: 'lyft-manual',
  sourceId: 'lyft',
  provider: 'lyft',
  merchant: 'lyft',
  title: 'Lyft Manual Credit',
  totalValueCents: 1000
 });
 const dedupeKey = computeBenefitDedupeKey(benefit);
 const snapshot = {
  benefits: [benefit],
  sources: [{ sourceId: 'lyft', provider: 'lyft', state: SOURCE_STATES.MANUAL_ONLY, lastSyncedAt: null }],
  profile: { habitMerchants: ['lyft'] }
 };

 // Initially unverified with manual fallback required.
 const before = await dashboard.getDashboard('session-owner', snapshot);
 assert.equal(before.relevantBenefits[0].status, BENEFIT_STATUSES.UNVERIFIED);
 assert.equal(before.relevantBenefits[0].manualFallbackRequired, true);

 // Missing or invalid consent is rejected.
 assert.equal((await dashboard.confirmBenefit('session-owner', { benefitDedupeKey: dedupeKey, status: BENEFIT_STATUSES.VERIFIED_UNUSED })).code, 'explicit_consent_required');
 assert.equal((await dashboard.confirmBenefit('session-owner', {
  benefitDedupeKey: dedupeKey,
  status: BENEFIT_STATUSES.VERIFIED_UNUSED,
  consent: makeConsent({ benefitDedupeKey: dedupeKey, targetStatus: BENEFIT_STATUSES.VERIFIED_UNUSED, expiresAt: '2026-03-28T11:00:00.000Z' })
 })).code, 'consent_expired');
 assert.equal((await dashboard.confirmBenefit('session-owner', {
  benefitDedupeKey: dedupeKey,
  status: BENEFIT_STATUSES.VERIFIED_UNUSED,
  consent: makeConsent({ benefitDedupeKey: 'wrong-key', targetStatus: BENEFIT_STATUSES.VERIFIED_UNUSED })
 })).code, 'consent_scope_mismatch');

 // Valid manual confirmation of partial unused balance ($3 used, $7 left) with concurrent idempotent replay.
 const consent = makeConsent({
  requestId: 'conf-1',
  benefitDedupeKey: dedupeKey,
  targetStatus: BENEFIT_STATUSES.VERIFIED_UNUSED
 });
 const req = {
  benefitDedupeKey: dedupeKey,
  status: BENEFIT_STATUSES.VERIFIED_UNUSED,
  redeemedValueCents: 300,
  note: 'Checked Lyft app wallet balance',
  consent
 };
 const [c1, c2] = await Promise.all([
  dashboard.confirmBenefit('session-owner', req),
  dashboard.confirmBenefit('session-owner', req)
 ]);
 assert.equal(c1.ok, true);
 assert.equal(c2.ok, true);
 assert.equal(c1.idempotentReplay || c2.idempotentReplay, true);

 // Conflicting reuse of same confirmationId returns 409.
 const conflict = await dashboard.confirmBenefit('session-owner', {
  ...req,
  note: 'Different note'
 });
 assert.equal(conflict.ok, false);
 assert.equal(conflict.status, 409);

 // Sequential identical replay returns 200 idempotentReplay: true.
 const replay = await dashboard.confirmBenefit('session-owner', req);
 assert.equal(replay.ok, true);
 assert.equal(replay.status, 200);
 assert.equal(replay.idempotentReplay, true);

 // Invalid non-object confirmation and invalid consent payload return 400.
 assert.equal((await dashboard.confirmBenefit('session-owner', null)).status, 400);
 assert.equal((await dashboard.confirmBenefit('session-owner', {
  benefitDedupeKey: dedupeKey,
  status: BENEFIT_STATUSES.VERIFIED_UNUSED,
  consent: makeConsent({ requestId: '', benefitDedupeKey: dedupeKey, targetStatus: BENEFIT_STATUSES.VERIFIED_UNUSED })
 })).status, 400);

 // Dashboard reflects verified_unused with manual_confirmation evidence provenance.
 const afterUnused = await dashboard.getDashboard('session-owner', snapshot);
 assert.equal(afterUnused.relevantBenefits[0].status, BENEFIT_STATUSES.VERIFIED_UNUSED);
 assert.equal(afterUnused.relevantBenefits[0].remainingValueCents, 700);
 assert.equal(afterUnused.relevantBenefits[0].freshness.state, FRESHNESS_STATES.MANUAL);
 assert.ok(afterUnused.relevantBenefits[0].evidence.some(e => e.kind === 'manual_confirmation'));

 // Newer authoritative posted redemption overrides older manual verified_unused.
 setNow('2026-03-28T14:00:00.000Z');
 const afterPosted = await dashboard.getDashboard('session-owner', {
  ...snapshot,
  reconciliations: [{
   id: 'rec-later',
   dedupeKey,
   sourceId: 'transactions',
   status: BENEFIT_STATUSES.VERIFIED_REDEEMED,
   redeemedCents: 1000,
   reconciledAt: '2026-03-28T13:30:00.000Z'
  }],
  sources: [...snapshot.sources, makeFreshSource('transactions', { lastSyncedAt: '2026-03-28T13:30:00.000Z' })]
 });
 assert.equal(afterPosted.relevantBenefits[0].status, BENEFIT_STATUSES.VERIFIED_REDEEMED);

 // Stale manual verified_unused confirmation degrades back to unverified after 24h.
 advanceMs(25 * 60 * 60 * 1000);
 const staleManual = await dashboard.getDashboard('session-owner', snapshot);
 assert.equal(staleManual.relevantBenefits[0].status, BENEFIT_STATUSES.UNVERIFIED);
 assert.match(staleManual.relevantBenefits[0].statusReason, /Manual confirmation is stale/);

 // Confirming redeemed with empty note and default redeemedValueCents persists verified_redeemed with 0 remaining.
 const redeemRes = await dashboard.confirmBenefit('session-owner', {
  benefitDedupeKey: dedupeKey,
  status: BENEFIT_STATUSES.VERIFIED_REDEEMED,
  consent: makeConsent({
   requestId: 'conf-2',
   benefitDedupeKey: dedupeKey,
   targetStatus: BENEFIT_STATUSES.VERIFIED_REDEEMED,
   expiresAt: '2026-03-30T12:00:00.000Z'
  })
 });
 assert.equal(redeemRes.ok, true);
 const afterRedeem = await dashboard.getDashboard('session-owner', snapshot);
 assert.equal(afterRedeem.relevantBenefits[0].status, BENEFIT_STATUSES.VERIFIED_REDEEMED);
 assert.equal(afterRedeem.relevantBenefits[0].remainingValueCents, 0);
 assert.ok(afterRedeem.relevantBenefits[0].evidence.some(e => e.summary.includes('Manual confirmation: verified_redeemed')));
});

test('write actions enforce explicit consent, prohibit automatic purchases, handle unsupported manual fallback, concurrency and provider failures', async () => {
 let providerCalls = 0;
 let providerMode = 'ok';
 const { dashboard } = makeDashboard({
  providerWriteCapabilities: { cardpointers: CAPABILITY_STATES.SUPPORTED },
  verifyConsent: async (_actor, _action, _details, consent) => consent.signature === 'valid-sig',
  writeProvider: async cmd => {
   providerCalls++;
   await new Promise(resolve => setTimeout(resolve, 10));
   if (providerMode === 'throw') throw Error('upstream 500 token=secret');
   if (providerMode === 'fail') return { ok: false };
   return { ok: true, externalReferenceId: `ext-${cmd.requestId}` };
  }
 });

 const dedupeKey = 'owner-1|acct-alpha|streaming_plus|membership_credit|monthly-streaming|2026-03-01t00:00:00.000z|2026-03-31t23:59:59.000z';

 // Automatic purchases categorically prohibited.
 const purchaseAttempt = await dashboard.requestWriteAction('session-owner', {
  action: 'purchase',
  benefitDedupeKey: dedupeKey,
  targetProvider: 'uber',
  targetStatus: BENEFIT_STATUSES.VERIFIED_REDEEMED
 });
 assert.equal(purchaseAttempt.ok, false);
 assert.equal(purchaseAttempt.status, 403);
 assert.equal(purchaseAttempt.code, 'automatic_purchases_prohibited');

 // Unsupported action rejected.
 assert.equal((await dashboard.requestWriteAction('session-owner', { action: 'delete_account' })).status, 400);

 // Consent verification failure blocks provider call.
 const badSig = await dashboard.requestWriteAction('session-owner', {
  action: WRITE_ACTIONS.SYNC_REDEMPTION_STATUS,
  benefitDedupeKey: dedupeKey,
  targetProvider: 'cardpointers',
  targetStatus: BENEFIT_STATUSES.VERIFIED_REDEEMED,
  writeCapability: CAPABILITY_STATES.SUPPORTED,
  consent: makeConsent({
   requestId: 'w-bad',
   action: WRITE_ACTIONS.SYNC_REDEMPTION_STATUS,
   benefitDedupeKey: dedupeKey,
   targetProvider: 'cardpointers',
   targetStatus: BENEFIT_STATUSES.VERIFIED_REDEEMED,
   signature: 'bad-sig'
  })
 });
 assert.equal(badSig.ok, false);
 assert.equal(badSig.code, 'consent_verification_failed');
 assert.equal(providerCalls, 0);

 // Manual-only or unsupported capability returns clear manual steps without calling writeProvider.
 const manualOnly = await dashboard.requestWriteAction('session-owner', {
  action: WRITE_ACTIONS.MARK_REDEEMED,
  benefitDedupeKey: dedupeKey,
  targetProvider: 'lyft',
  targetStatus: BENEFIT_STATUSES.VERIFIED_REDEEMED,
  writeCapability: CAPABILITY_STATES.MANUAL_ONLY,
  benefitTitle: 'Lyft Credit',
  cardLabel: 'Synthetic Sapphire',
  cycleEnd: CYCLE_END,
  consent: makeConsent({
   requestId: 'w-manual',
   action: WRITE_ACTIONS.MARK_REDEEMED,
   benefitDedupeKey: dedupeKey,
   targetProvider: 'lyft',
   targetStatus: BENEFIT_STATUSES.VERIFIED_REDEEMED,
   signature: 'valid-sig'
  })
 });
 assert.equal(manualOnly.ok, false);
 assert.equal(manualOnly.status, 422);
 assert.equal(manualOnly.code, 'write_unsupported_manual_required');
 assert.equal(manualOnly.manualSteps.length, 3);
 assert.equal(providerCalls, 0);

 // Supported provider write succeeds once even under concurrent identical calls.
 const validReq = {
  action: WRITE_ACTIONS.SYNC_REDEMPTION_STATUS,
  benefitDedupeKey: dedupeKey,
  targetProvider: 'cardpointers',
  targetStatus: BENEFIT_STATUSES.VERIFIED_REDEEMED,
  writeCapability: CAPABILITY_STATES.SUPPORTED,
  consent: makeConsent({
   requestId: 'w-sync-1',
   action: WRITE_ACTIONS.SYNC_REDEMPTION_STATUS,
   benefitDedupeKey: dedupeKey,
   targetProvider: 'cardpointers',
   targetStatus: BENEFIT_STATUSES.VERIFIED_REDEEMED,
   signature: 'valid-sig'
  })
 };
 const [w1, w2] = await Promise.all([
  dashboard.requestWriteAction('session-owner', validReq),
  dashboard.requestWriteAction('session-owner', validReq)
 ]);
 assert.equal(w1.ok, true);
 assert.equal(w2.ok, true);
 assert.equal(providerCalls, 1);
 assert.equal(w1.write.externalReferenceId, 'ext-w-sync-1');

 // Replay with conflicting parameters returns 409 without invoking provider.
 const wConflict = await dashboard.requestWriteAction('session-owner', {
  ...validReq,
  targetStatus: BENEFIT_STATUSES.VERIFIED_UNUSED,
  consent: { ...validReq.consent, targetStatus: BENEFIT_STATUSES.VERIFIED_UNUSED }
 });
 assert.equal(wConflict.ok, false);
 assert.equal(wConflict.status, 409);
 assert.equal(providerCalls, 1);

 // Sequential identical replay returns 200 idempotentReplay without invoking provider.
 const wReplay = await dashboard.requestWriteAction('session-owner', validReq);
 assert.equal(wReplay.ok, true);
 assert.equal(wReplay.idempotentReplay, true);
 assert.equal(providerCalls, 1);

 // Concurrent conflicting write with same requestId returns 409 for the conflicting caller.
 const concBase = {
  ...validReq,
  consent: { ...validReq.consent, requestId: 'w-conc-conflict' }
 };
 const [cw1, cw2] = await Promise.all([
  dashboard.requestWriteAction('session-owner', concBase),
  dashboard.requestWriteAction('session-owner', {
   ...concBase,
   targetStatus: BENEFIT_STATUSES.VERIFIED_UNUSED,
   consent: { ...concBase.consent, targetStatus: BENEFIT_STATUSES.VERIFIED_UNUSED }
  })
 ]);
 assert.equal(cw1.ok, true);
 assert.equal(cw2.ok, false);
 assert.equal(cw2.status, 409);

 // Invalid write requests and throwing verifyConsent fail closed without invoking provider.
 assert.equal((await dashboard.requestWriteAction('session-owner', null)).status, 400);
 assert.equal((await dashboard.requestWriteAction('session-owner', { ...validReq, targetStatus: 'bogus' })).status, 400);
 assert.equal((await dashboard.requestWriteAction('session-owner', { ...validReq, writeCapability: 'bogus' })).status, 400);
 const throwingVerifier = makeDashboard({
  verifyConsent: async () => { throw Error('verifier outage'); },
  writeProvider: async () => { throw Error('must not run'); }
 }).dashboard;
 assert.equal((await throwingVerifier.requestWriteAction('session-owner', validReq)).code, 'consent_verification_failed');

 // Provider exception and non-ok return safe 502 without leaking upstream secrets.
 providerMode = 'throw';
 const wThrow = await dashboard.requestWriteAction('session-owner', {
  ...validReq,
  consent: { ...validReq.consent, requestId: 'w-throw' }
 });
 assert.equal(wThrow.ok, false);
 assert.equal(wThrow.status, 502);
 assert.doesNotMatch(wThrow.error, /secret/);

 providerMode = 'fail';
 const wFail = await dashboard.requestWriteAction('session-owner', {
  ...validReq,
  consent: { ...validReq.consent, requestId: 'w-fail' }
 });
 assert.equal(wFail.ok, false);
 assert.equal(wFail.status, 502);
});

test('validates inputs, blocks raw card numbers, supports loadSnapshot and keeps telemetry fail-safe', async () => {
 let telemetryCalls = 0;
 const { dashboard } = makeDashboard({
  loadSnapshot: async () => ({
   benefits: [makeBenefit()],
   sources: [makeFreshSource('cardpointers')],
   profile: { habitMerchants: ['uber'] }
  }),
  onEvent: () => {
   telemetryCalls++;
   throw Error('telemetry sink broken');
  }
 });

 // loadSnapshot works and throwing onEvent never breaks operations.
 const loaded = await dashboard.getDashboard('session-owner');
 assert.equal(loaded.ok, true);
 assert.equal(loaded.relevantBenefits.length, 1);
 assert.ok(telemetryCalls >= 1);

 // Raw card numbers rejected in benefit labels and manual confirmation notes.
 const panBenefit = await dashboard.getDashboard('session-owner', {
  benefits: [makeBenefit({ cardLabel: 'Card 4111-1111-1111-1111' })],
  sources: [makeFreshSource('cardpointers')]
 });
 assert.equal(panBenefit.ok, false);
 assert.equal(panBenefit.status, 400);
 assert.match(panBenefit.error, /Sensitive card number/);

 const panNote = await dashboard.confirmBenefit('session-owner', {
  benefitDedupeKey: 'owner-1|k',
  status: BENEFIT_STATUSES.VERIFIED_REDEEMED,
  note: 'Used card 4111 2222 3333 4444',
  consent: makeConsent({ benefitDedupeKey: 'owner-1|k' })
 });
 assert.equal(panNote.ok, false);
 assert.equal(panNote.status, 400);

 // Table-driven malformed snapshot, reconciliation, source, profile, evidence and reminderConfig rejections.
 const badSnapshots = [
  null,
  { benefits: [null] },
  { benefits: [makeBenefit({ id: '__proto__' })] },
  { benefits: [makeBenefit({ entitlementType: 'bogus' })] },
  { benefits: [makeBenefit({ reportedStatus: 'bogus' })] },
  { benefits: [makeBenefit({ writeCapability: 'bogus' })] },
  { benefits: [makeBenefit({ evidence: 'not-array' })] },
  { benefits: [makeBenefit({ evidence: [null] })] },
  { benefits: [makeBenefit({ cycleStart: CYCLE_END, cycleEnd: CYCLE_START })] },
  { benefits: [makeBenefit({ expiresAt: 'not-a-timestamp' })] },
  { benefits: [makeBenefit({ expiresAt: '2026-02-01T00:00:00.000Z' })] },
  { benefits: [makeBenefit()], reconciliations: 'bad' },
  { benefits: [makeBenefit()], reconciliations: [null] },
  { benefits: [makeBenefit()], reconciliations: [{ status: BENEFIT_STATUSES.UNVERIFIED }] },
  { benefits: [makeBenefit()], reconciliations: [{ benefitId: 'ben-1', status: 'bogus' }] },
  { benefits: [makeBenefit()], reconciliations: [{ benefitId: 'ben-1', redemptionEvents: 'bad' }] },
  { benefits: [makeBenefit()], reconciliations: [{ benefitId: 'ben-1', redemptionEvents: [null] }] },
  { benefits: [makeBenefit()], sources: 'bad' },
  { benefits: [makeBenefit()], sources: [null] },
  { benefits: [makeBenefit()], sources: [{ sourceId: 's1', state: 'bogus' }] },
  { benefits: [makeBenefit()], sources: [{ sourceId: 'bad-cap', state: SOURCE_STATES.AVAILABLE, lastSyncedAt: NOW_ISO, capabilities: { read: 'magic' } }] },
  { benefits: [makeBenefit()], profile: 'bad' },
  { benefits: [makeBenefit()], profile: { subscriptions: 'bad' } },
  { benefits: [makeBenefit()], profile: { subscriptions: [123] } },
  { benefits: [makeBenefit()], profile: { habitMerchants: 'bad' } },
  { benefits: [makeBenefit()], profile: { habitMerchants: [123] } },
  { benefits: [makeBenefit()], profile: { habitCategories: 'rideshare' } }
 ];
 for (const invalid of badSnapshots) {
  const r = await dashboard.getDashboard('session-owner', invalid);
  assert.equal(r.ok, false);
  assert.equal(r.status, 400);
 }
 for (const badCfg of ['bad', { daysBeforeExpiry: 0 }, { monthEndLeadDays: 40 }, { enabled: 'yes' }]) {
  const r = await dashboard.planExpiryReminders('session-owner', { benefits: [], reminderConfig: badCfg });
  assert.equal(r.ok, false);
  assert.equal(r.status, 400);
 }
 assert.throws(() => computeBenefitDedupeKey(null), /Invalid benefit record/);
 assert.throws(() => computeBenefitDedupeKey({ ...makeBenefit(), entitlementType: 'bogus' }), /entitlementType/);
 assert.equal(computeBenefitDedupeKey({ dedupeKey: 'Custom-Key-1' }), 'custom-key-1');
 assert.match(computeBenefitDedupeKey({ accountIdentity: 'a', merchant: 'm', title: 't', cycleStart: CYCLE_START, cycleEnd: CYCLE_END }), /^owner\|/);
});

test('review regressions: reconciliation precedence, source-scoped freshness, expired totals, async telemetry and loader sanitization', async () => {
 const { dashboard } = makeDashboard();

 // 1. Pending event followed by settled event with same referenceId prefers posted over pending.
 // 2. Overlapping cumulative summaries across providers and distinct rec.ids do not double-count;
 //    event + summary sharing referenceId or cumulative overlap do not double-count.
 // 3. Non-authoritative verified_redeemed reconciliation cannot mark benefit redeemed.
 // 4. Stale tracker verified_unused is NOT validated by an unrelated fresh unverified reconciliation.
 // 5. Evidence with omitted recordedAt normalizes idempotently.
 // 6. Subscription with monthlySpendCents < minimumSpendCents is excluded as requires_extra_spend.
 // 7. Expired benefit balance is excluded from actionableRemainingValueCents and tracked in expiredUnusedValueCents.
 const res = await dashboard.getDashboard('session-owner', {
  benefits: [
   makeBenefit({
    id: 'b-pending-to-posted',
    accountIdentity: 'acct-p2p',
    merchant: 'uber',
    totalValueCents: 1500,
    evidence: [{ source: 'cardpointers', kind: 'offer_catalog', summary: 'No timestamp evidence' }]
   }),
   makeBenefit({
    id: 'b-overlap-providers',
    accountIdentity: 'acct-ovp',
    merchant: 'lyft',
    totalValueCents: 1500
   }),
   makeBenefit({
    id: 'b-same-source-ids',
    accountIdentity: 'acct-ssid',
    merchant: 'doordash',
    totalValueCents: 1000
   }),
   makeBenefit({
    id: 'b-non-auth-redeemed',
    accountIdentity: 'acct-nar',
    merchant: 'uber',
    promotionTermsKey: 'non-auth-check',
    totalValueCents: 1000
   }),
   makeBenefit({
    id: 'b-stale-tracker',
    accountIdentity: 'acct-stale',
    sourceId: 'stale-tracker',
    provider: 'stale-tracker',
    merchant: 'uber',
    promotionTermsKey: 'stale-tracker-check',
    totalValueCents: 1200,
    reportedStatus: BENEFIT_STATUSES.VERIFIED_UNUSED
   }),
   makeBenefit({
    id: 'b-sub-extra-spend',
    accountIdentity: 'acct-sub-extra',
    merchant: 'streaming_plus',
    category: 'streaming',
    promotionTermsKey: 'spend-100-get-10',
    totalValueCents: 1000,
    minimumSpendCents: 10000
   }),
   makeBenefit({
    id: 'b-expired-unused',
    accountIdentity: 'acct-exp',
    merchant: 'uber',
    promotionTermsKey: 'expired-promo',
    totalValueCents: 1000,
    expiresAt: '2026-03-20T00:00:00.000Z',
    reportedStatus: BENEFIT_STATUSES.VERIFIED_UNUSED
   })
  ],
  reconciliations: [
   {
    id: 'rec-p2p-1',
    benefitId: 'b-pending-to-posted',
    sourceId: 'transactions',
    status: BENEFIT_STATUSES.LIKELY_UNUSED,
    reconciledAt: '2026-03-28T10:00:00.000Z',
    redemptionEvents: [
     { referenceId: 'tx-settle', amountCents: 600, pending: true, kind: 'pending_charge', postedAt: '2026-03-27T10:00:00.000Z' },
     { referenceId: 'tx-settle', amountCents: 600, pending: false, kind: 'posted_credit', postedAt: '2026-03-28T09:00:00.000Z' }
    ]
   },
   // Summary repeating the exact same referenceId plus a cumulative summary must not double-count.
   {
    id: 'rec-p2p-dup-ref',
    benefitId: 'b-pending-to-posted',
    sourceId: 'transactions',
    referenceId: 'tx-settle',
    status: BENEFIT_STATUSES.LIKELY_UNUSED,
    redeemedCents: 600,
    reconciledAt: '2026-03-28T10:30:00.000Z'
   },
   {
    id: 'rec-p2p-cum',
    benefitId: 'b-pending-to-posted',
    sourceId: 'uber',
    status: BENEFIT_STATUSES.LIKELY_UNUSED,
    redeemedCents: 600,
    reconciledAt: '2026-03-28T11:00:00.000Z'
   },
   // Two providers reporting cumulative 800 cents each (no referenceId) must reconcile to 800, not 1500.
   {
    id: 'rec-ovp-1',
    benefitId: 'b-overlap-providers',
    sourceId: 'lyft',
    status: BENEFIT_STATUSES.LIKELY_UNUSED,
    redeemedCents: 800,
    reconciledAt: '2026-03-28T10:00:00.000Z'
   },
   {
    id: 'rec-ovp-2',
    benefitId: 'b-overlap-providers',
    sourceId: 'transactions',
    status: BENEFIT_STATUSES.LIKELY_UNUSED,
    redeemedCents: 800,
    reconciledAt: '2026-03-28T10:30:00.000Z'
   },
   // Two same-source cumulative summaries with different rec.ids (300 then 400) must yield 400, not 700.
   {
    id: 'rec-ssid-1',
    benefitId: 'b-same-source-ids',
    sourceId: 'doordash',
    status: BENEFIT_STATUSES.LIKELY_UNUSED,
    redeemedCents: 300,
    reconciledAt: '2026-03-28T09:00:00.000Z'
   },
   {
    id: 'rec-ssid-2',
    benefitId: 'b-same-source-ids',
    sourceId: 'doordash',
    status: BENEFIT_STATUSES.LIKELY_UNUSED,
    redeemedCents: 400,
    reconciledAt: '2026-03-28T10:00:00.000Z'
   },
   // Non-authoritative verified_redeemed with 0 redeemedCents must NOT mark benefit redeemed.
   {
    id: 'rec-nar',
    benefitId: 'b-non-auth-redeemed',
    sourceId: 'transactions',
    authoritative: false,
    status: BENEFIT_STATUSES.VERIFIED_REDEEMED,
    redeemedCents: 0,
    reconciledAt: '2026-03-28T10:00:00.000Z'
   },
   // Fresh unverified reconciliation must NOT validate stale tracker verified_unused.
   {
    id: 'rec-stale-fresh-unv',
    benefitId: 'b-stale-tracker',
    sourceId: 'transactions',
    authoritative: false,
    status: BENEFIT_STATUSES.UNVERIFIED,
    reconciledAt: '2026-03-28T11:00:00.000Z'
   }
  ],
  sources: [
   makeFreshSource('cardpointers'),
   makeFreshSource('transactions'),
   makeFreshSource('uber'),
   makeFreshSource('lyft'),
   makeFreshSource('doordash'),
   { sourceId: 'stale-tracker', provider: 'stale-tracker', state: SOURCE_STATES.STALE, lastSyncedAt: '2026-03-20T00:00:00.000Z' }
  ],
  profile: {
   subscriptions: [{ merchant: 'streaming_plus', active: true, monthlySpendCents: 1000 }],
   habitMerchants: ['uber', 'lyft', 'doordash']
  }
 });

 assert.equal(res.ok, true);
 const byRecordId = id => [...res.relevantBenefits, ...res.excludedBenefits].find(b => b.mergedRecordIds.includes(id));

 const p2p = byRecordId('b-pending-to-posted');
 assert.equal(p2p.redeemedValueCents, 600);
 assert.equal(p2p.pendingValueCents, 0);
 assert.equal(p2p.remainingValueCents, 900);

 const ovp = byRecordId('b-overlap-providers');
 assert.equal(ovp.redeemedValueCents, 800);
 assert.equal(ovp.remainingValueCents, 700);
 assert.equal(ovp.status, BENEFIT_STATUSES.LIKELY_UNUSED);

 const ssid = byRecordId('b-same-source-ids');
 assert.equal(ssid.redeemedValueCents, 400);
 assert.equal(ssid.remainingValueCents, 600);

 const nar = byRecordId('b-non-auth-redeemed');
 assert.notEqual(nar.status, BENEFIT_STATUSES.VERIFIED_REDEEMED);
 assert.equal(nar.remainingValueCents, 1000);

 const staleTracker = byRecordId('b-stale-tracker');
 assert.equal(staleTracker.status, BENEFIT_STATUSES.UNVERIFIED);
 assert.equal(staleTracker.manualFallbackRequired, true);

 const subExtra = byRecordId('b-sub-extra-spend');
 assert.equal(subExtra.relevance.relevant, false);
 assert.equal(subExtra.relevance.reason, RELEVANCE_REASONS.REQUIRES_EXTRA_SPEND);

 const expired = byRecordId('b-expired-unused');
 assert.equal(expired.expired, true);
 assert.equal(res.summary.expiredUnusedValueCents, 1000);
 // Actionable = p2p (900) + ovp (700) + ssid (600) + nar (1000) = 3200 (expired 1000 & staleTracker 1200 excluded).
 assert.equal(res.summary.actionableRemainingValueCents, 3200);

 // Async rejecting telemetry callback does not cause unhandled rejection, and loadSnapshot errors are sanitized.
 let unhandled = 0;
 const onUnhandled = () => { unhandled++; };
 process.on('unhandledRejection', onUnhandled);
 try {
  const errDash = makeDashboard({
   loadSnapshot: async () => { throw Error('upstream failure token=super-secret-123'); },
   onEvent: async () => { throw Error('async telemetry down'); }
  }).dashboard;
  const g = await errDash.getDashboard('session-owner');
  const p = await errDash.planExpiryReminders('session-owner');
  const d = await errDash.dispatchExpiryReminders('session-owner');
  for (const r of [g, p, d]) {
   assert.equal(r.ok, false);
   assert.equal(r.status, 503);
   assert.equal(r.code, 'snapshot_unavailable');
   assert.doesNotMatch(r.error, /super-secret-123/);
  }
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(unhandled, 0);
 } finally {
  process.off('unhandledRejection', onUnhandled);
 }
});

test('review regressions: newer partial redemption over manual confirmation, cross-instance atomic stores, missing sink and ack failure', async () => {
 // 1. Newer partial authoritative redemption updates older fresh manual verified_unused confirmation.
 const { dashboard, setNow } = makeDashboard();
 const b = makeBenefit({ id: 'b-partial-manual', accountIdentity: 'acct-pm', merchant: 'lyft', totalValueCents: 1000 });
 const key = computeBenefitDedupeKey(b);
 const confRes = await dashboard.confirmBenefit('session-owner', {
  benefitDedupeKey: key,
  status: BENEFIT_STATUSES.VERIFIED_UNUSED,
  redeemedValueCents: 300,
  note: 'Manual check at noon',
  consent: makeConsent({ requestId: 'pm-1', benefitDedupeKey: key, targetStatus: BENEFIT_STATUSES.VERIFIED_UNUSED })
 });
 assert.equal(confRes.ok, true);

 setNow('2026-03-28T15:00:00.000Z');
 const updated = await dashboard.getDashboard('session-owner', {
  benefits: [b],
  reconciliations: [{
   id: 'rec-pm-newer',
   dedupeKey: key,
   sourceId: 'transactions',
   status: BENEFIT_STATUSES.LIKELY_UNUSED,
   redeemedCents: 600,
   reconciledAt: '2026-03-28T14:00:00.000Z'
  }],
  sources: [makeFreshSource('cardpointers', { lastSyncedAt: '2026-03-28T14:00:00.000Z' }), makeFreshSource('transactions', { lastSyncedAt: '2026-03-28T14:00:00.000Z' })],
  profile: { habitMerchants: ['lyft'] }
 });
 assert.equal(updated.relevantBenefits[0].redeemedValueCents, 600);
 assert.equal(updated.relevantBenefits[0].remainingValueCents, 400);

 // 2. Cross-instance atomic confirmationStore prevents conflicting overwrite across two instances.
 const sharedStores = createInMemoryBenefitStores();
 let writeCalls = 0;
 const mkInstance = (overrides = {}) => createBenefitsDashboard({
  enabled: true,
  resolveActor: async s => ACTORS[s] ?? null,
  providerWriteCapabilities: { cardpointers: CAPABILITY_STATES.SUPPORTED },
  confirmationStore: sharedStores.confirmationStore,
  reminderStore: sharedStores.reminderStore,
  writeStore: sharedStores.writeStore,
  writeProvider: async cmd => {
   writeCalls++;
   await new Promise(resolve => setTimeout(resolve, 15));
   return { ok: true, externalReferenceId: `ext-${cmd.requestId}` };
  },
  now: () => NOW_MS,
  ...overrides
 });
 const instA = mkInstance();
 const instB = mkInstance();
 const [ic1, ic2] = await Promise.all([
  instA.confirmBenefit('session-owner', {
   benefitDedupeKey: key,
   status: BENEFIT_STATUSES.VERIFIED_UNUSED,
   note: 'Instance A',
   consent: makeConsent({ requestId: 'cross-conf-1', benefitDedupeKey: key, targetStatus: BENEFIT_STATUSES.VERIFIED_UNUSED })
  }),
  instB.confirmBenefit('session-owner', {
   benefitDedupeKey: key,
   status: BENEFIT_STATUSES.VERIFIED_UNUSED,
   note: 'Instance B conflict',
   consent: makeConsent({ requestId: 'cross-conf-1', benefitDedupeKey: key, targetStatus: BENEFIT_STATUSES.VERIFIED_UNUSED })
  })
 ]);
 assert.equal([ic1.status, ic2.status].sort().join(','), '201,409');
 const savedConfs = await sharedStores.confirmationStore.list('owner-1');
 assert.equal(savedConfs.length, 1);
 assert.equal(savedConfs[0].note, 'Instance A');

 // 3. Cross-instance atomic writeStore prevents double-invoking writeProvider across two instances.
 const writeReq = {
  action: WRITE_ACTIONS.SYNC_REDEMPTION_STATUS,
  benefitDedupeKey: key,
  targetProvider: 'cardpointers',
  targetStatus: BENEFIT_STATUSES.VERIFIED_REDEEMED,
  writeCapability: CAPABILITY_STATES.SUPPORTED,
  consent: makeConsent({
   requestId: 'cross-write-1',
   action: WRITE_ACTIONS.SYNC_REDEMPTION_STATUS,
   benefitDedupeKey: key,
   targetProvider: 'cardpointers',
   targetStatus: BENEFIT_STATUSES.VERIFIED_REDEEMED
  })
 };
 const [iw1, iw2] = await Promise.all([
  instA.requestWriteAction('session-owner', writeReq),
  instB.requestWriteAction('session-owner', writeReq)
 ]);
 assert.equal(writeCalls, 1);
 assert.equal(iw1.ok, true);
 assert.equal(iw2.ok, false);
 assert.equal(iw2.code, 'write_in_progress');
 // After completion, instance B replays idempotently without re-invoking writeProvider.
 const iwReplay = await instB.requestWriteAction('session-owner', writeReq);
 assert.equal(iwReplay.ok, true);
 assert.equal(iwReplay.idempotentReplay, true);
 assert.equal(writeCalls, 1);

 // 4. Missing reminderSink returns 503 without reserving or marking delivered; later sink delivers cleanly.
 const remConsent2 = makeConsent({
  requestId: 'cross-rem-1',
  action: WRITE_ACTIONS.DISPATCH_REMINDERS,
  benefitDedupeKey: 'expiry_reminders',
  targetProvider: 'reminder_sink',
  targetStatus: 'dispatch'
 });
 const remSnap = {
  benefits: [makeBenefit({ id: 'b-nosink', merchant: 'uber', expiresAt: '2026-03-31T23:59:59.000Z' })],
  sources: [makeFreshSource('cardpointers')],
  profile: { habitMerchants: ['uber'] },
  consent: remConsent2
 };
 const noSinkRes = await instA.dispatchExpiryReminders('session-owner', remSnap);
 assert.equal(noSinkRes.ok, false);
 assert.equal(noSinkRes.status, 503);
 assert.equal(noSinkRes.code, 'reminder_sink_unavailable');
 assert.equal(noSinkRes.delivered.length, 0);

 let deliveredCount = 0;
 const withSink = mkInstance({ reminderSink: async () => { deliveredCount++; } });
 const afterSinkRes = await withSink.dispatchExpiryReminders('session-owner', remSnap);
 assert.equal(afterSinkRes.ok, true);
 assert.equal(afterSinkRes.delivered.length, 1);
 assert.equal(deliveredCount, 1);

 // 5. markDelivered failure after reminderSink succeeded keeps reservation non-retryable (no duplicate send).
 let ackSinkCalls = 0;
 const ackStoreBase = createInMemoryBenefitStores().reminderStore;
 const failingAckStore = {
  ...ackStoreBase,
  async markDelivered() { throw Error('db write timeout'); }
 };
 const ackDash = createBenefitsDashboard({
  enabled: true,
  resolveActor: async s => ACTORS[s] ?? null,
  reminderStore: failingAckStore,
  reminderSink: async () => { ackSinkCalls++; },
  now: () => NOW_MS
 });
 const ackFirst = await ackDash.dispatchExpiryReminders('session-owner', remSnap);
 assert.equal(ackFirst.ok, false);
 assert.equal(ackFirst.status, 207);
 assert.equal(ackFirst.failed[0].code, 'delivery_acknowledgment_failed');
 assert.equal(ackSinkCalls, 1);

 // Second tick must NOT re-send the already-sent reminder.
 const ackSecond = await ackDash.dispatchExpiryReminders('session-owner', remSnap);
 assert.equal(ackSecond.ok, true);
 assert.equal(ackSecond.delivered.length, 0);
 assert.equal(ackSecond.deduplicated.length, 1);
 assert.equal(ackSinkCalls, 1);
});

test('review regressions round 3: digit-boundary PAN, compact dedupeKey, ref summary upgrade, tracker max merge, authoritative proof, stale manual fallthrough, stale pending, provider-scoped write caps, stricter minSpend, sanitized confirmation store, uncertain sink at-most-once, and request snapshotting', async () => {
 // 1. Prefixed card number (card_4111111111111111) is rejected; long dedupeKey stays <= 240 chars and round-trips through confirmBenefit.
 const { dashboard, setNow } = makeDashboard();
 const badPrefix = await dashboard.confirmBenefit('session-owner', {
  benefitDedupeKey: 'owner-1|acct|m|statement_credit|t|2026-03-01t00:00:00.000z|2026-03-31t23:59:59.000z',
  status: BENEFIT_STATUSES.VERIFIED_UNUSED,
  note: 'card_4111111111111111',
  consent: makeConsent({ requestId: 'pan-prefix', benefitDedupeKey: 'owner-1|acct|m|statement_credit|t|2026-03-01t00:00:00.000z|2026-03-31t23:59:59.000z', targetStatus: BENEFIT_STATUSES.VERIFIED_UNUSED })
 });
 assert.equal(badPrefix.ok, false);
 assert.equal(badPrefix.status, 400);

 const longKey = computeBenefitDedupeKey({
  ownerId: 'o'.repeat(120),
  accountIdentity: 'a'.repeat(120),
  merchant: 'm'.repeat(120),
  promotionTermsKey: 't'.repeat(120),
  cycleStart: CYCLE_START,
  cycleEnd: CYCLE_END
 });
 assert.ok(longKey.length <= 240);
 assert.equal(computeBenefitDedupeKey({ dedupeKey: longKey }), longKey);

 // 2. Pending event superseded by posted ref summary + fresh tracker cumulative 1000c reconciled with 600c posted event -> 1000c redeemed / 500c remaining.
 const b1 = makeBenefit({ id: 'b-ref', merchant: 'uber', totalValueCents: 1500, reportedRedeemedCents: 1000 });
 const refAndTracker = await dashboard.getDashboard('session-owner', {
  benefits: [b1],
  reconciliations: [
   {
    benefitId: 'b-ref',
    sourceId: 'transactions',
    authoritative: true,
    reconciledAt: '2026-03-27T10:00:00.000Z',
    redemptionEvents: [{ referenceId: 'ref-600', amountCents: 600, pending: true, kind: 'statement_credit', postedAt: '2026-03-26T10:00:00.000Z' }]
   },
   {
    benefitId: 'b-ref',
    sourceId: 'transactions',
    authoritative: true,
    referenceId: 'ref-600',
    redeemedCents: 600,
    reconciledAt: '2026-03-27T11:00:00.000Z'
   }
  ],
  sources: [makeFreshSource('cardpointers'), makeFreshSource('transactions')],
  profile: { habitMerchants: ['uber'] }
 });
 assert.equal(refAndTracker.relevantBenefits[0].pendingValueCents, 0);
 assert.equal(refAndTracker.relevantBenefits[0].redeemedValueCents, 1000);
 assert.equal(refAndTracker.relevantBenefits[0].remainingValueCents, 500);

 // 3. Non-authoritative unverified reconciliation with redeemedCents === total does NOT produce verified_redeemed or zero remaining.
 const nonAuth = await dashboard.getDashboard('session-owner', {
  benefits: [makeBenefit({ id: 'b-na', sourceId: 'unavail', provider: 'unavail', merchant: 'lyft', totalValueCents: 1500, reportedStatus: null })],
  reconciliations: [
   { benefitId: 'b-na', sourceId: 'unavail', status: BENEFIT_STATUSES.UNVERIFIED, authoritative: false, redeemedCents: 1500, reconciledAt: '2026-03-27T10:00:00.000Z' }
  ],
  sources: [{ sourceId: 'unavail', provider: 'unavail', state: SOURCE_STATES.UNAVAILABLE, lastSyncedAt: null }],
  profile: { habitMerchants: ['lyft'] }
 });
 assert.equal(nonAuth.relevantBenefits[0].status, BENEFIT_STATUSES.UNVERIFIED);
 assert.equal(nonAuth.relevantBenefits[0].remainingValueCents, 1500);

 // 4. Stale manual verified_unused falls through to fresh authoritative unused proof.
 setNow('2026-03-20T12:00:00.000Z');
 const staleManualBenefit = makeBenefit({ id: 'b-sm', merchant: 'uber', totalValueCents: 1500 });
 const smKey = computeBenefitDedupeKey({ ...staleManualBenefit, ownerId: 'owner-1' });
 await dashboard.confirmBenefit('session-owner', {
  benefitDedupeKey: smKey,
  status: BENEFIT_STATUSES.VERIFIED_UNUSED,
  consent: makeConsent({ requestId: 'sm-conf', benefitDedupeKey: smKey, targetStatus: BENEFIT_STATUSES.VERIFIED_UNUSED, expiresAt: '2026-03-25T00:00:00.000Z' })
 });
 setNow('2026-03-27T12:00:00.000Z');
 const recovered = await dashboard.getDashboard('session-owner', {
  benefits: [staleManualBenefit],
  reconciliations: [
   { benefitId: 'b-sm', sourceId: 'transactions', status: BENEFIT_STATUSES.VERIFIED_UNUSED, authoritative: true, reconciledAt: '2026-03-27T11:30:00.000Z' }
  ],
  sources: [makeFreshSource('cardpointers'), makeFreshSource('transactions')],
  profile: { habitMerchants: ['uber'] }
 });
 assert.equal(recovered.relevantBenefits[0].status, BENEFIT_STATUSES.VERIFIED_UNUSED);

 // 5. Stale pending event keeps pendingValueCents visible but stays UNVERIFIED (not LIKELY_UNUSED).
 const stalePend = await dashboard.getDashboard('session-owner', {
  benefits: [makeBenefit({ id: 'b-sp', merchant: 'lyft', totalValueCents: 1000, reportedStatus: null })],
  reconciliations: [
   {
    benefitId: 'b-sp',
    sourceId: 'stale-tx',
    authoritative: false,
    reconciledAt: '2026-03-20T10:00:00.000Z',
    redemptionEvents: [{ referenceId: 'p-old', amountCents: 500, pending: true, kind: 'statement_credit', postedAt: '2026-03-20T10:00:00.000Z' }]
   }
  ],
  sources: [
   makeFreshSource('cardpointers'),
   { sourceId: 'stale-tx', provider: 'stale-tx', state: SOURCE_STATES.AVAILABLE, lastSyncedAt: '2026-03-20T10:00:00.000Z' }
  ],
  profile: { habitMerchants: ['lyft'] }
 });
 assert.equal(stalePend.relevantBenefits[0].pendingValueCents, 500);
 assert.equal(stalePend.relevantBenefits[0].status, BENEFIT_STATUSES.UNVERIFIED);
 assert.equal(stalePend.relevantBenefits[0].manualFallbackRequired, true);

 // 6. Provider-scoped writeCapability + stricter minimumSpendCents merged regardless of order.
 const mergedCrossProv = await dashboard.getDashboard('session-owner', {
  benefits: [
   makeBenefit({ id: 'm-cp', sourceId: 'cardpointers', provider: 'cardpointers', merchant: 'uber', totalValueCents: 1000, minimumSpendCents: 0, writeCapability: CAPABILITY_STATES.MANUAL_ONLY }),
   makeBenefit({ id: 'm-ub', sourceId: 'uber', provider: 'uber', merchant: 'uber', totalValueCents: 1000, minimumSpendCents: 10000, writeCapability: CAPABILITY_STATES.SUPPORTED })
  ],
  sources: [
   makeFreshSource('cardpointers', { capabilities: { read: CAPABILITY_STATES.SUPPORTED, write: CAPABILITY_STATES.MANUAL_ONLY } }),
   makeFreshSource('uber', { capabilities: { read: CAPABILITY_STATES.SUPPORTED, write: CAPABILITY_STATES.SUPPORTED } })
  ],
  profile: { habitMerchants: ['uber'], typicalSpendByMerchantCents: { uber: 3000 } }
 });
 assert.equal(mergedCrossProv.relevantBenefits.length, 0);
 assert.equal(mergedCrossProv.excludedBenefits.length, 1);
 const ex = mergedCrossProv.excludedBenefits[0];
 assert.equal(ex.minimumSpendCents, 10000);
 assert.equal(ex.writeCapability, CAPABILITY_STATES.MANUAL_ONLY);
 assert.equal(ex.providerWriteCapabilities.uber, CAPABILITY_STATES.SUPPORTED);

 // 7. Confirmation store failure returns sanitized 503 without leaking datastore details.
 const brokenConfDash = makeDashboard({
  confirmationStore: {
   async list() { throw Error('SQLITE_BUSY secret_dsn=postgres://internal'); },
   async saveIfAbsent() { throw Error('down'); }
  }
 }).dashboard;
 const confErr = await brokenConfDash.getDashboard('session-owner', { benefits: [], sources: [] });
 assert.equal(confErr.ok, false);
 assert.equal(confErr.status, 503);
 assert.equal(confErr.code, 'confirmation_store_unavailable');
 assert.doesNotMatch(confErr.error, /SQLITE|postgres|secret/);

 // 8. Ambiguous sink throw (without definitelyNotSent) keeps reservation non-retryable (at-most-once).
 let ambigSinkCalls = 0;
 const ambigSinkDash = makeDashboard({
  reminderSink: async () => {
   ambigSinkCalls++;
   throw Error('socket hang up after send');
  }
 });
 ambigSinkDash.setNow('2026-03-27T12:00:00.000Z');
 const ambigSnap = {
  benefits: [makeBenefit({ id: 'b-amb-sink', merchant: 'uber', expiresAt: '2026-03-31T23:59:59.000Z' })],
  sources: [makeFreshSource('cardpointers')],
  profile: { habitMerchants: ['uber'] },
  consent: makeConsent({ requestId: 'amb-rem-1', action: WRITE_ACTIONS.DISPATCH_REMINDERS, benefitDedupeKey: 'expiry_reminders', targetProvider: 'reminder_sink', targetStatus: 'dispatch', expiresAt: '2026-03-28T00:00:00.000Z' })
 };
 const amb1 = await ambigSinkDash.dashboard.dispatchExpiryReminders('session-owner', ambigSnap);
 assert.equal(amb1.ok, false);
 assert.equal(amb1.failed[0].code, 'delivery_outcome_uncertain');
 const amb2 = await ambigSinkDash.dashboard.dispatchExpiryReminders('session-owner', ambigSnap);
 assert.equal(amb2.deduplicated.length, 1);
 assert.equal(ambigSinkCalls, 1);

 // 9. Caller cannot spoof request.writeCapability:'supported' for manual-only provider; request mutation during verifyConsent cannot switch action to 'purchase'; PAN in manual fallback labels is rejected.
 let writeSpies = 0;
 const mutableReq = {
  action: WRITE_ACTIONS.MARK_REDEEMED,
  benefitDedupeKey: smKey,
  targetProvider: 'cardpointers',
  targetStatus: BENEFIT_STATUSES.VERIFIED_REDEEMED,
  writeCapability: CAPABILITY_STATES.SUPPORTED,
  consent: makeConsent({
   requestId: 'mut-w-1',
   action: WRITE_ACTIONS.MARK_REDEEMED,
   benefitDedupeKey: smKey,
   targetProvider: 'cardpointers',
   targetStatus: BENEFIT_STATUSES.VERIFIED_REDEEMED,
   expiresAt: '2026-03-28T00:00:00.000Z'
  })
 };
 const strictWriteDash = makeDashboard({
  providerWriteCapabilities: { cardpointers: CAPABILITY_STATES.SUPPORTED, lyft: CAPABILITY_STATES.MANUAL_ONLY },
  verifyConsent: async () => {
   mutableReq.action = 'purchase';
   return true;
  },
  writeProvider: async cmd => {
   writeSpies++;
   assert.equal(cmd.action, WRITE_ACTIONS.MARK_REDEEMED);
   return { ok: true, externalReferenceId: 'ok-1' };
  }
 });
 strictWriteDash.setNow('2026-03-27T12:00:00.000Z');
 const mutRes = await strictWriteDash.dashboard.requestWriteAction('session-owner', mutableReq);
 assert.equal(mutRes.ok, true);
 assert.equal(mutRes.write.action, WRITE_ACTIONS.MARK_REDEEMED);
 assert.equal(writeSpies, 1);

 const spoofed = await strictWriteDash.dashboard.requestWriteAction('session-owner', {
  action: WRITE_ACTIONS.MARK_REDEEMED,
  benefitDedupeKey: smKey,
  targetProvider: 'lyft',
  targetStatus: BENEFIT_STATUSES.VERIFIED_REDEEMED,
  writeCapability: CAPABILITY_STATES.SUPPORTED,
  consent: makeConsent({ requestId: 'spoof-cap', action: WRITE_ACTIONS.MARK_REDEEMED, benefitDedupeKey: smKey, targetProvider: 'lyft', targetStatus: BENEFIT_STATUSES.VERIFIED_REDEEMED, expiresAt: '2026-03-28T00:00:00.000Z' })
 });
 assert.equal(spoofed.ok, false);
 assert.equal(spoofed.code, 'write_unsupported_manual_required');
 assert.equal(writeSpies, 1);

 const panFallbackLabel = await strictWriteDash.dashboard.requestWriteAction('session-owner', {
  action: WRITE_ACTIONS.MARK_REDEEMED,
  benefitDedupeKey: smKey,
  targetProvider: 'lyft',
  targetStatus: BENEFIT_STATUSES.VERIFIED_REDEEMED,
  cardLabel: 'Card 4111-1111-1111-1111',
  consent: makeConsent({ requestId: 'pan-lbl', action: WRITE_ACTIONS.MARK_REDEEMED, benefitDedupeKey: smKey, targetProvider: 'lyft', targetStatus: BENEFIT_STATUSES.VERIFIED_REDEEMED, expiresAt: '2026-03-28T00:00:00.000Z' })
 });
 assert.equal(panFallbackLabel.ok, false);
 assert.equal(panFallbackLabel.status, 400);
 assert.equal(JSON.stringify(panFallbackLabel).includes('4111'), false);

 // 10. Round-4 regressions: pipe escaping in dedupeKey, non-string ownerId, post-cumulative event summation, reminder reserve/markFailed isolation, confirmation save failure, and write complete ack failure.
 const kPipe1 = computeBenefitDedupeKey({ accountIdentity: 'a|b', merchant: 'c', promotionTermsKey: 't', cycleStart: CYCLE_START, cycleEnd: CYCLE_END });
 const kPipe2 = computeBenefitDedupeKey({ accountIdentity: 'a', merchant: 'b|c', promotionTermsKey: 't', cycleStart: CYCLE_START, cycleEnd: CYCLE_END });
 assert.notEqual(kPipe1, kPipe2);

 assert.equal((await dashboard.confirmBenefit('session-owner', { ownerId: 123, benefitDedupeKey: smKey, status: BENEFIT_STATUSES.VERIFIED_UNUSED })).status, 400);
 assert.equal((await dashboard.requestWriteAction('session-owner', { ownerId: 123, action: WRITE_ACTIONS.MARK_REDEEMED })).status, 400);

 // 500c cumulative snapshot on Mar 10 + distinct 300c event on Mar 20 -> 800c redeemed (not 500c).
 const postCum = await dashboard.getDashboard('session-owner', {
  benefits: [makeBenefit({ id: 'b-cum', merchant: 'uber', totalValueCents: 1500, reportedRedeemedCents: null })],
  reconciliations: [
   { benefitId: 'b-cum', sourceId: 'transactions', authoritative: true, redeemedCents: 500, reconciledAt: '2026-03-10T10:00:00.000Z' },
   {
    benefitId: 'b-cum',
    sourceId: 'receipts',
    authoritative: true,
    reconciledAt: '2026-03-21T10:00:00.000Z',
    redemptionEvents: [{ referenceId: 'ev-mar20', amountCents: 300, pending: false, kind: 'statement_credit', postedAt: '2026-03-20T10:00:00.000Z' }]
   }
  ],
  sources: [makeFreshSource('cardpointers'), makeFreshSource('transactions'), makeFreshSource('receipts')],
  profile: { habitMerchants: ['uber'] }
 });
 assert.equal(postCum.relevantBenefits[0].redeemedValueCents, 800);
 assert.equal(postCum.relevantBenefits[0].remainingValueCents, 700);

 // Reminder reserve rejection skips only that reminder without aborting the batch or calling sink.
 let partialReserveCount = 0;
 let partialSinkCalls = 0;
 const partialReserveDash = makeDashboard({
  reminderStore: {
   async reserve() {
    partialReserveCount++;
    if (partialReserveCount === 1) throw Error('ledger busy');
    return { reserved: true };
   },
   async markDelivered() {},
   async markFailed() { throw Error('ledger down'); },
   async get() { return null; }
  },
  reminderSink: async () => { partialSinkCalls++; }
 });
 partialReserveDash.setNow('2026-03-27T12:00:00.000Z');
 const partRemRes = await partialReserveDash.dashboard.dispatchExpiryReminders('session-owner', {
  benefits: [
   makeBenefit({ id: 'pr-1', merchant: 'uber', expiresAt: '2026-03-31T23:59:59.000Z' }),
   makeBenefit({ id: 'pr-2', merchant: 'lyft', expiresAt: '2026-03-31T23:59:59.000Z' })
  ],
  sources: [makeFreshSource('cardpointers')],
  profile: { habitMerchants: ['uber', 'lyft'] },
  consent: makeConsent({ requestId: 'pr-rem-1', action: WRITE_ACTIONS.DISPATCH_REMINDERS, benefitDedupeKey: 'expiry_reminders', targetProvider: 'reminder_sink', targetStatus: 'dispatch', expiresAt: '2026-03-28T00:00:00.000Z' })
 });
 assert.equal(partRemRes.ok, false);
 assert.equal(partRemRes.failed.length, 1);
 assert.equal(partRemRes.failed[0].code, 'reminder_ledger_unavailable');
 assert.equal(partRemRes.delivered.length, 1);
 assert.equal(partialSinkCalls, 1);

 // confirmBenefit catches saveIfAbsent failure and returns sanitized 503.
 const failingSaveDash = makeDashboard({
  confirmationStore: {
   async list() { return []; },
   async saveIfAbsent() { throw Error('db_secret_err'); }
  }
 }).dashboard;
 const saveFail = await failingSaveDash.confirmBenefit('session-owner', {
  benefitDedupeKey: smKey,
  status: BENEFIT_STATUSES.VERIFIED_UNUSED,
  consent: makeConsent({ requestId: 'save-fail-1', benefitDedupeKey: smKey, targetStatus: BENEFIT_STATUSES.VERIFIED_UNUSED, expiresAt: '2026-03-29T00:00:00.000Z' })
 });
 assert.equal(saveFail.ok, false);
 assert.equal(saveFail.status, 503);
 assert.equal(saveFail.code, 'confirmation_persistence_failed');
 assert.doesNotMatch(saveFail.error, /db_secret_err/);

 // requestWriteAction catches writes.complete failure, returns 503 write_acknowledgment_failed, and blocks duplicate provider calls on retry.
 let ackWriteCalls = 0;
 const baseWriteStore = createInMemoryBenefitStores().writeStore;
 const ackFailWriteDash = makeDashboard({
  providerWriteCapabilities: { cardpointers: CAPABILITY_STATES.SUPPORTED },
  writeStore: {
   ...baseWriteStore,
   async complete() { throw Error('write ack db timeout'); }
  },
  writeProvider: async cmd => {
   ackWriteCalls++;
   return { ok: true, externalReferenceId: `ext-${cmd.requestId}` };
  }
 });
 ackFailWriteDash.setNow('2026-03-27T12:00:00.000Z');
 const ackWriteReq = {
  action: WRITE_ACTIONS.MARK_REDEEMED,
  benefitDedupeKey: smKey,
  targetProvider: 'cardpointers',
  targetStatus: BENEFIT_STATUSES.VERIFIED_REDEEMED,
  consent: makeConsent({ requestId: 'ack-w-1', action: WRITE_ACTIONS.MARK_REDEEMED, benefitDedupeKey: smKey, targetProvider: 'cardpointers', targetStatus: BENEFIT_STATUSES.VERIFIED_REDEEMED, expiresAt: '2026-03-28T00:00:00.000Z' })
 };
 const aw1 = await ackFailWriteDash.dashboard.requestWriteAction('session-owner', ackWriteReq);
 assert.equal(aw1.ok, false);
 assert.equal(aw1.status, 503);
 assert.equal(aw1.code, 'write_acknowledgment_failed');
 const aw2 = await ackFailWriteDash.dashboard.requestWriteAction('session-owner', ackWriteReq);
 assert.equal(aw2.ok, false);
 assert.equal(aw2.code, 'write_acknowledgment_failed');
 assert.equal(ackWriteCalls, 1);
});

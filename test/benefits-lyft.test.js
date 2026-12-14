import test from 'node:test';
import assert from 'node:assert/strict';
import {
 LYFT_CAPABILITY_STATE,
 LYFT_CREDIT_MECHANISM,
 LYFT_DEFAULT_CONFIG,
 LYFT_EVIDENCE_STATUS,
 LYFT_EXPIRY_STATE,
 LYFT_SCOPES,
 LYFT_SOURCE_KIND,
 classifyExpiry,
 classifyFreshness,
 createLyftBenefitsAdapter,
 describeLyftCapabilities,
 reconcileLyftEntitlement
} from '../src/benefits/lyft.js';

const NOW = Date.parse('2026-12-15T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const OWNER = Object.freeze({ id: 'member-owner-synth', role: 'owner' });
const OTHER = Object.freeze({ id: 'member-child-synth', role: 'child' });

function allowOwner({ actor }) {
 return { allowed: actor.id === OWNER.id && actor.role === 'owner' };
}

function promoEntitlement(overrides = {}) {
 return {
  id: 'ent-promo-2026-12',
  label: 'Card Partner Monthly Lyft In-App Credit',
  mechanism: LYFT_CREDIT_MECHANISM.IN_APP_PROMO,
  amountCents: 1000,
  currency: 'USD',
  periodStart: '2026-12-01T00:00:00.000Z',
  expiresAt: '2026-12-31T23:59:59.000Z',
  cardRef: 'card-synth-1',
  ...overrides
 };
}

function lyftCashEntitlement(overrides = {}) {
 return {
  id: 'ent-lyft-cash-wallet',
  label: 'Personal Lyft Cash Wallet',
  mechanism: LYFT_CREDIT_MECHANISM.LYFT_CASH,
  amountCents: 2500,
  currency: 'USD',
  expiresAt: null,
  ...overrides
 };
}

function issuerEntitlement(overrides = {}) {
 return {
  id: 'ent-issuer-2026-12',
  label: 'Card Issuer Lyft Statement Reimbursement',
  mechanism: LYFT_CREDIT_MECHANISM.ISSUER_STATEMENT_REIMBURSEMENT,
  amountCents: 1500,
  currency: 'USD',
  periodStart: '2026-12-01T00:00:00.000Z',
  expiresAt: '2026-12-31T23:59:59.000Z',
  cardRef: 'card-synth-2',
  ...overrides
 };
}

test('future receipt and issuer timestamps are rejected before reserving their IDs', async () => {
 for (const offsetMs of [5 * 60 * 1000 - 1, 5 * 60 * 1000, 5 * 60 * 1000 + 1]) {
  const adapter = createLyftBenefitsAdapter({ enabled: true, authorize: allowOwner, now: () => NOW });
  await adapter.registerEntitlement(OWNER, promoEntitlement());
  await adapter.registerEntitlement(OWNER, issuerEntitlement());
  const receipt = {
   rideId: 'ride-clock-boundary',
   entitlementId: 'ent-promo-2026-12',
   occurredAt: NOW + offsetMs,
   inAppCreditCents: 400
  };
  const event = {
   eventId: 'event-clock-boundary',
   entitlementId: 'ent-issuer-2026-12',
   occurredAt: NOW + offsetMs,
   kind: 'statement_credit',
   amountCents: 600
  };
  const receiptResult = await adapter.ingestReceipt(OWNER, receipt);
  const eventResult = await adapter.ingestIssuerEvent(OWNER, event);
  if (offsetMs > 5 * 60 * 1000) {
   assert.equal(receiptResult.code, 'invalid_input');
   assert.equal(eventResult.code, 'invalid_input');
   const rejectedSummary = await adapter.getSummary(OWNER);
   assert.equal(rejectedSummary.inAppPromotionalCredits[0].redeemedCents, null);
   assert.equal(rejectedSummary.issuerReimbursements[0].redeemedCents, null);
   assert.equal((await adapter.ingestReceipt(OWNER, { ...receipt, occurredAt: NOW })).applied, true);
   assert.equal((await adapter.ingestIssuerEvent(OWNER, { ...event, occurredAt: NOW })).applied, true);
  } else {
   assert.equal(receiptResult.applied, true);
   assert.equal(eventResult.applied, true);
  }
  const summary = await adapter.getSummary(OWNER);
  assert.equal(summary.inAppPromotionalCredits[0].redeemedCents, 400);
  assert.equal(summary.issuerReimbursements[0].redeemedCents, 600);
 }
});

test('standalone reconciliation rejects future ride and issuer evidence', () => {
 const futureRide = { rideId: 'ride-future', occurredAt: NOW + DAY, inAppCreditCents: 400 };
 for (const input of [{ receipts: [futureRide] }, { directRides: [futureRide] }]) {
  assert.throws(() => reconcileLyftEntitlement({
   entitlement: promoEntitlement(),
   nowMs: NOW,
   ...input
  }), { name: 'TypeError', message: 'Ride timestamp cannot be in the future' });
 }
 assert.throws(() => reconcileLyftEntitlement({
  entitlement: issuerEntitlement(),
  issuerEvents: [{
   eventId: 'event-future', entitlementId: 'ent-issuer-2026-12',
   occurredAt: NOW + DAY, kind: 'statement_credit', amountCents: 600
  }],
  nowMs: NOW
 }), { name: 'TypeError', message: 'Issuer event timestamp cannot be in the future' });
});

test('future provider rides roll back staged balances and allow corrected retries', async () => {
 let rideTime = NOW + DAY;
 const adapter = createLyftBenefitsAdapter({
  enabled: true, authorize: allowOwner, now: () => NOW,
  provider: {
   supportsPromotionalBalance: true,
   supportsRideHistory: true,
   async fetchBalances() {
    return [{ entitlementId: 'ent-promo-2026-12', observedAt: NOW - HOUR, remainingCents: 1000 }];
   },
   async fetchRides() {
    return [{ rideId: 'ride-provider-clock', occurredAt: rideTime, inAppCreditCents: 400 }];
   }
  }
 });
 await adapter.registerEntitlement(OWNER, promoEntitlement());
 const failed = await adapter.syncDirectProvider(OWNER);
 assert.equal(failed.code, 'provider_invalid_response');
 const beforeRetry = await adapter.getSummary(OWNER);
 assert.equal(beforeRetry.providerStatus.status, 'failed');
 assert.equal(beforeRetry.inAppPromotionalCredits[0].remainingCents, null);
 assert.equal(beforeRetry.inAppPromotionalCredits[0].redeemedCents, null);
 assert.equal(beforeRetry.inAppPromotionalCredits[0].manualFallbackRequired, true);
 rideTime = NOW;
 const retried = await adapter.syncDirectProvider(OWNER);
 assert.equal(retried.ok, true);
 assert.equal(retried.appliedRides, 1);
 const afterRetry = await adapter.getSummary(OWNER);
 assert.equal(afterRetry.inAppPromotionalCredits[0].redeemedCents, 400);
 assert.equal(afterRetry.inAppPromotionalCredits[0].remainingCents, 600);
});

test('default-off adapter makes zero authorize or provider calls and rejects invalid config', async () => {
 let authCalls = 0;
 let providerCalls = 0;
 const adapter = createLyftBenefitsAdapter({
  authorize() { authCalls++; return { allowed: true }; },
  provider: {
   supportsPromotionalBalance: true,
   supportsCreditExpiry: true,
   supportsRideHistory: true,
   fetchBalances() { providerCalls++; return []; },
   fetchRides() { providerCalls++; return []; }
  }
 });

 const caps = adapter.capabilities();
 assert.equal(caps.enabled, false);
 assert.equal(caps.directPromotionalBalance, LYFT_CAPABILITY_STATE.DISABLED);
 assert.equal(caps.manualBalanceConfirmation, LYFT_CAPABILITY_STATE.DISABLED);
 assert.equal(caps.writeActions, LYFT_CAPABILITY_STATE.DISABLED);
 assert.equal(Object.isFrozen(caps), true);

 for (const res of [
  await adapter.registerEntitlement(OWNER, promoEntitlement()),
  await adapter.recordManualConfirmation(OWNER, { confirmationId: 'c1', entitlementId: 'e1', observedAt: NOW, status: 'unused' }),
  await adapter.ingestReceipt(OWNER, { rideId: 'r1', occurredAt: NOW }),
  await adapter.ingestIssuerEvent(OWNER, { eventId: 'i1', occurredAt: NOW, kind: 'no_charge_observed' }),
  await adapter.syncDirectProvider(OWNER),
  await adapter.getSummary(OWNER)
 ]) {
  assert.equal(res.ok, false);
  assert.equal(res.code, 'adapter_disabled');
  assert.equal(res.evidenceStatus, LYFT_EVIDENCE_STATUS.UNVERIFIED);
 }
 assert.equal(authCalls, 0);
 assert.equal(providerCalls, 0);

 assert.throws(() => createLyftBenefitsAdapter({ enabled: 'true' }), TypeError);
 assert.throws(() => createLyftBenefitsAdapter({ enabled: true }), TypeError);
 assert.throws(() => createLyftBenefitsAdapter({ enabled: true, authorize: allowOwner, now: 'bad' }), TypeError);
 assert.throws(() => createLyftBenefitsAdapter({ enabled: true, authorize: allowOwner, freshnessWindowMs: 0 }), TypeError);
 assert.throws(() => describeLyftCapabilities({ enabled: 1 }), TypeError);
});

test('capability description distinguishes unavailable direct consumer API from active fallbacks', () => {
 const noProvider = describeLyftCapabilities({ enabled: true });
 assert.equal(noProvider.directPromotionalBalance, LYFT_CAPABILITY_STATE.UNAVAILABLE);
 assert.equal(noProvider.directCreditExpiry, LYFT_CAPABILITY_STATE.UNAVAILABLE);
 assert.equal(noProvider.directRideHistory, LYFT_CAPABILITY_STATE.UNAVAILABLE);
 assert.equal(noProvider.manualBalanceConfirmation, LYFT_CAPABILITY_STATE.AVAILABLE);
 assert.equal(noProvider.authorizedReceiptFallback, LYFT_CAPABILITY_STATE.AVAILABLE);
 assert.equal(noProvider.issuerReimbursementTracking, LYFT_CAPABILITY_STATE.AVAILABLE);
 assert.equal(noProvider.writeActions, LYFT_CAPABILITY_STATE.UNAVAILABLE);

 const withProvider = describeLyftCapabilities({
  enabled: true,
  provider: {
   supportsPromotionalBalance: true,
   supportsCreditExpiry: true,
   supportsRideHistory: true,
   fetchBalances: async () => [],
   fetchRides: async () => []
  }
 });
 assert.equal(withProvider.directPromotionalBalance, LYFT_CAPABILITY_STATE.AVAILABLE);
 assert.equal(withProvider.directCreditExpiry, LYFT_CAPABILITY_STATE.AVAILABLE);
 assert.equal(withProvider.directRideHistory, LYFT_CAPABILITY_STATE.AVAILABLE);
 assert.equal(withProvider.writeActions, LYFT_CAPABILITY_STATE.UNAVAILABLE);
});

test('authorization denial, missing actor, and throwing gate block all operations with zero provider calls', async () => {
 let providerCalls = 0;
 const seenScopes = [];
 const adapter = createLyftBenefitsAdapter({
  enabled: true,
  now: () => NOW,
  authorize({ actor, scope }) {
   seenScopes.push(scope);
   if (actor.id === 'throw-actor') throw new Error('auth backend down');
   return allowOwner({ actor });
  },
  provider: {
   supportsPromotionalBalance: true,
   supportsRideHistory: true,
   fetchBalances: async () => { providerCalls++; return []; },
   fetchRides: async () => { providerCalls++; return []; }
  }
 });

 assert.equal((await adapter.getSummary(null)).code, 'authorization_denied');
 assert.equal((await adapter.getSummary({ id: '   ' })).code, 'authorization_denied');
 assert.equal((await adapter.registerEntitlement(OTHER, promoEntitlement())).code, 'authorization_denied');
 assert.equal((await adapter.recordManualConfirmation(OTHER, { confirmationId: 'c1', entitlementId: 'e1', observedAt: NOW, status: 'unused' })).code, 'authorization_denied');
 assert.equal((await adapter.ingestReceipt(OTHER, { rideId: 'r1', occurredAt: NOW })).code, 'authorization_denied');
 assert.equal((await adapter.ingestIssuerEvent(OTHER, { eventId: 'i1', occurredAt: NOW, kind: 'no_charge_observed' })).code, 'authorization_denied');
 assert.equal((await adapter.syncDirectProvider(OTHER)).code, 'authorization_denied');
 assert.equal((await adapter.syncDirectProvider({ id: 'throw-actor' })).code, 'authorization_error');
 assert.equal(providerCalls, 0);
 assert.deepEqual(seenScopes, [
  LYFT_SCOPES.MANUAL_RECORD,
  LYFT_SCOPES.MANUAL_RECORD,
  LYFT_SCOPES.RECEIPT_INGEST,
  LYFT_SCOPES.ISSUER_INGEST,
  LYFT_SCOPES.READ,
  LYFT_SCOPES.READ
 ]);
});

test('absent card charges NEVER infer unused for in-app promo, Lyft Cash, or issuer reimbursements', async () => {
 const adapter = createLyftBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  now: () => NOW
 });

 await adapter.registerEntitlement(OWNER, promoEntitlement());
 await adapter.registerEntitlement(OWNER, lyftCashEntitlement());
 await adapter.registerEntitlement(OWNER, issuerEntitlement());

 // Explicit absence of card charges on both cards.
 await adapter.ingestIssuerEvent(OWNER, {
  eventId: 'iss-no-charge-1',
  entitlementId: 'ent-promo-2026-12',
  occurredAt: NOW - HOUR,
  kind: 'no_charge_observed',
  cardRef: 'card-synth-1'
 });
 await adapter.ingestIssuerEvent(OWNER, {
  eventId: 'iss-no-charge-2',
  entitlementId: 'ent-issuer-2026-12',
  occurredAt: NOW - HOUR,
  kind: 'no_charge_observed',
  cardRef: 'card-synth-2'
 });

 const syncRes = await adapter.syncDirectProvider(OWNER);
 assert.equal(syncRes.ok, false);
 assert.equal(syncRes.code, 'provider_unavailable');
 assert.equal(syncRes.fallback, 'manual_or_receipt');

 const summary = await adapter.getSummary(OWNER);
 assert.equal(summary.ok, true);
 assert.equal(summary.providerStatus.status, 'unavailable');

 const [promo] = summary.inAppPromotionalCredits;
 assert.equal(promo.evidenceStatus, LYFT_EVIDENCE_STATUS.UNVERIFIED);
 assert.equal(promo.remainingCents, null);
 assert.equal(promo.redeemedCents, null);
 assert.equal(promo.unverifiedCents, 1000);
 assert.equal(promo.manualFallbackRequired, true);
 assert.ok(promo.reasons.includes('absent_card_charges_not_proof_of_unused'));

 const [cash] = summary.lyftCash;
 assert.equal(cash.evidenceStatus, LYFT_EVIDENCE_STATUS.UNVERIFIED);
 assert.equal(cash.remainingCents, null);
 assert.equal(cash.expiry.state, LYFT_EXPIRY_STATE.NO_EXPIRY);
 assert.ok(cash.reasons.includes('absent_card_charges_not_proof_of_unused'));

 const [issuer] = summary.issuerReimbursements;
 assert.equal(issuer.evidenceStatus, LYFT_EVIDENCE_STATUS.UNVERIFIED);
 assert.equal(issuer.remainingCents, null);
 assert.equal(issuer.manualFallbackRequired, true);
 assert.ok(issuer.reasons.includes('absent_card_charges_not_proof_of_unused'));

 // Posted card charge without statement credit still stays unverified.
 await adapter.ingestIssuerEvent(OWNER, {
  eventId: 'iss-charge-1',
  entitlementId: 'ent-issuer-2026-12',
  occurredAt: NOW - 30 * 60 * 1000,
  kind: 'charge',
  amountCents: 1500,
  cardRef: 'card-synth-2'
 });
 const afterCharge = await adapter.getSummary(OWNER);
 assert.equal(afterCharge.issuerReimbursements[0].evidenceStatus, LYFT_EVIDENCE_STATUS.UNVERIFIED);
 assert.ok(afterCharge.issuerReimbursements[0].reasons.includes('posted_charge_awaiting_issuer_statement_credit'));
});

test('in-app promo credits, Lyft Cash, and card-issuer reimbursements stay strictly separated without double-counting', async () => {
 const adapter = createLyftBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  now: () => NOW
 });

 await adapter.registerEntitlement(OWNER, promoEntitlement());
 await adapter.registerEntitlement(OWNER, lyftCashEntitlement());
 await adapter.registerEntitlement(OWNER, issuerEntitlement());

 // Confirm $25 Lyft Cash wallet balance.
 await adapter.recordManualConfirmation(OWNER, {
  confirmationId: 'man-cash-1',
  entitlementId: 'ent-lyft-cash-wallet',
  observedAt: NOW - 4 * HOUR,
  status: 'unused',
  balanceCents: 2500
 });

 // Ride fully covered by $10 in-app promo credit ($0 card charge).
 await adapter.ingestReceipt(OWNER, {
  receiptId: 'rcpt-1',
  rideId: 'ride-synth-1',
  occurredAt: NOW - 2 * HOUR,
  subtotalCents: 950,
  inAppCreditCents: 950,
  lyftCashCents: 0,
  cardChargedCents: 0,
  driverName: 'Synthetic Driver PII',
  pickupAddress: '123 Fake St'
 });

 // Posted card-issuer statement credit for the separate issuer-reimbursement card.
 await adapter.ingestIssuerEvent(OWNER, {
  eventId: 'iss-credit-1',
  entitlementId: 'ent-issuer-2026-12',
  occurredAt: NOW - HOUR,
  kind: 'statement_credit',
  amountCents: 1500,
  cardRef: 'card-synth-2'
 });

 // Also record an issuer statement credit on card-synth-1 to prove it does NOT alter in-app promo.
 await adapter.ingestIssuerEvent(OWNER, {
  eventId: 'iss-credit-other',
  occurredAt: NOW - HOUR,
  kind: 'statement_credit',
  amountCents: 500,
  cardRef: 'card-synth-1'
 });

 const summary = await adapter.getSummary(OWNER);
 assert.equal(summary.ok, true);

 // In-app promo: $9.50 redeemed via receipt, $0.50 remaining, issuer credit separated.
 const [promo] = summary.inAppPromotionalCredits;
 assert.equal(promo.evidenceStatus, LYFT_EVIDENCE_STATUS.VERIFIED_REDEEMED);
 assert.equal(promo.redemptionState, 'partial');
 assert.equal(promo.redeemedCents, 950);
 assert.equal(promo.remainingCents, 50);
 assert.equal(promo.freshness.source, LYFT_SOURCE_KIND.AUTHORIZED_RECEIPT);
 assert.ok(promo.reasons.includes('issuer_statement_credit_separated_from_in_app_promo'));
 assert.equal('driverName' in promo, false);
 assert.equal('pickupAddress' in promo, false);

 // Lyft Cash: untouched at $25.00 fresh verified_unused.
 const [cash] = summary.lyftCash;
 assert.equal(cash.evidenceStatus, LYFT_EVIDENCE_STATUS.VERIFIED_UNUSED);
 assert.equal(cash.remainingCents, 2500);
 assert.equal(cash.freshness.state, 'fresh');

 // Issuer reimbursement: $15.00 verified_redeemed by statement credit, in-app credit separated.
 const [issuer] = summary.issuerReimbursements;
 assert.equal(issuer.evidenceStatus, LYFT_EVIDENCE_STATUS.VERIFIED_REDEEMED);
 assert.equal(issuer.redemptionState, 'full');
 assert.equal(issuer.redeemedCents, 1500);
 assert.equal(issuer.remainingCents, 0);
 assert.equal(issuer.freshness.source, LYFT_SOURCE_KIND.ISSUER_STATEMENT);
 assert.ok(issuer.reasons.includes('in_app_credit_separated_from_issuer_reimbursement'));

 // Totals keep buckets distinct without double-counting.
 assert.equal(summary.totals.inAppPromotionalCredits.redeemedCents, 950);
 assert.equal(summary.totals.inAppPromotionalCredits.verifiedRemainingCents, 50);
 assert.equal(summary.totals.lyftCash.verifiedRemainingCents, 2500);
 assert.equal(summary.totals.issuerReimbursements.redeemedCents, 1500);
});

test('manual confirmation freshness transitions from verified_unused to likely_unused and handles rides without credit', async () => {
 let clock = NOW;
 const adapter = createLyftBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  now: () => clock,
  freshnessWindowMs: 24 * HOUR
 });

 await adapter.registerEntitlement(OWNER, promoEntitlement());
 await adapter.registerEntitlement(OWNER, promoEntitlement({
  id: 'ent-promo-rides-only',
  label: 'Second Promo'
 }));
 await adapter.registerEntitlement(OWNER, issuerEntitlement());

 // Fresh unused confirmation for promo 1 and issuer benefit.
 await adapter.recordManualConfirmation(OWNER, {
  confirmationId: 'm-fresh-1',
  entitlementId: 'ent-promo-2026-12',
  observedAt: NOW - 2 * HOUR,
  status: 'unused',
  remainingCents: 1000
 });
 await adapter.recordManualConfirmation(OWNER, {
  confirmationId: 'm-issuer-unused',
  entitlementId: 'ent-issuer-2026-12',
  observedAt: NOW - 2 * HOUR,
  status: 'unused',
  remainingCents: 1500
 });

 // Fresh authorized ride on promo 2 with $0 in-app credit applied.
 await adapter.ingestReceipt(OWNER, {
  receiptId: 'rcpt-no-credit',
  rideId: 'ride-no-credit',
  entitlementId: 'ent-promo-rides-only',
  occurredAt: NOW - HOUR,
  subtotalCents: 1400,
  inAppCreditCents: 0,
  cardChargedCents: 1400
 });

 let summary = await adapter.getSummary(OWNER);
 const p1 = summary.inAppPromotionalCredits.find(x => x.entitlementId === 'ent-promo-2026-12');
 const p2 = summary.inAppPromotionalCredits.find(x => x.entitlementId === 'ent-promo-rides-only');
 assert.equal(p1.evidenceStatus, LYFT_EVIDENCE_STATUS.VERIFIED_UNUSED);
 assert.equal(p1.freshness.state, 'fresh');
 assert.equal(p1.manualFallbackRequired, false);
 assert.equal(p2.evidenceStatus, LYFT_EVIDENCE_STATUS.LIKELY_UNUSED);
 assert.equal(p2.manualFallbackRequired, true);
 assert.ok(p2.reasons.includes('rides_observed_without_in_app_credit'));
 assert.equal(summary.issuerReimbursements[0].evidenceStatus, LYFT_EVIDENCE_STATUS.VERIFIED_UNUSED);

 // Advance clock past freshnessWindowMs (24h).
 clock = NOW + 30 * HOUR;
 summary = await adapter.getSummary(OWNER);
 const p1Stale = summary.inAppPromotionalCredits.find(x => x.entitlementId === 'ent-promo-2026-12');
 const p2Stale = summary.inAppPromotionalCredits.find(x => x.entitlementId === 'ent-promo-rides-only');
 assert.equal(p1Stale.evidenceStatus, LYFT_EVIDENCE_STATUS.LIKELY_UNUSED);
 assert.equal(p1Stale.freshness.state, 'stale');
 assert.equal(p1Stale.manualFallbackRequired, true);
 assert.equal(summary.totals.inAppPromotionalCredits.likelyRemainingCents, 1000);
 // Stale ride without credit falls back to unverified.
 assert.equal(p2Stale.evidenceStatus, LYFT_EVIDENCE_STATUS.UNVERIFIED);
 // Stale issuer manual confirmation transitions to likely_unused.
 assert.equal(summary.issuerReimbursements[0].evidenceStatus, LYFT_EVIDENCE_STATUS.LIKELY_UNUSED);

 // Manual confirmation with status 'unknown' stays unverified.
 await adapter.recordManualConfirmation(OWNER, {
  confirmationId: 'm-unknown',
  entitlementId: 'ent-promo-2026-12',
  observedAt: clock,
  status: 'unknown'
 });
 summary = await adapter.getSummary(OWNER);
 assert.equal(summary.inAppPromotionalCredits.find(x => x.entitlementId === 'ent-promo-2026-12').evidenceStatus, LYFT_EVIDENCE_STATUS.UNVERIFIED);

 // Manual confirmation of issuer reimbursement redeemed works without statement feed.
 await adapter.recordManualConfirmation(OWNER, {
  confirmationId: 'm-issuer-redeemed',
  entitlementId: 'ent-issuer-2026-12',
  observedAt: clock,
  status: 'redeemed'
 });
 summary = await adapter.getSummary(OWNER);
 assert.equal(summary.issuerReimbursements[0].evidenceStatus, LYFT_EVIDENCE_STATUS.VERIFIED_REDEEMED);
 assert.equal(summary.issuerReimbursements[0].redeemedCents, 1500);
});

test('Lyft Cash tracks post-snapshot spend, stale snapshots, and spend without baseline snapshot', async () => {
 let clock = NOW;
 const adapter = createLyftBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  now: () => clock,
  freshnessWindowMs: 24 * HOUR
 });

 await adapter.registerEntitlement(OWNER, lyftCashEntitlement({ id: 'cash-with-snap' }));
 await adapter.registerEntitlement(OWNER, lyftCashEntitlement({ id: 'cash-no-snap' }));
 await adapter.registerEntitlement(OWNER, lyftCashEntitlement({ id: 'cash-depleted' }));

 // Spend receipt without any prior balance snapshot.
 await adapter.ingestReceipt(OWNER, {
  receiptId: 'rcpt-cash-no-snap',
  rideId: 'ride-cash-no-snap',
  entitlementId: 'cash-no-snap',
  occurredAt: NOW - HOUR,
  subtotalCents: 1200,
  lyftCashCents: 1200
 });

 // Fresh snapshot then stale, then post-snapshot spend.
 await adapter.recordManualConfirmation(OWNER, {
  confirmationId: 'mc-cash-1',
  entitlementId: 'cash-with-snap',
  observedAt: NOW - 30 * HOUR,
  status: 'unused',
  balanceCents: 2500
 });
 await adapter.recordManualConfirmation(OWNER, {
  confirmationId: 'mc-cash-dep',
  entitlementId: 'cash-depleted',
  observedAt: NOW - HOUR,
  status: 'redeemed',
  balanceCents: 0
 });

 let summary = await adapter.getSummary(OWNER);
 const staleCash = summary.lyftCash.find(x => x.entitlementId === 'cash-with-snap');
 assert.equal(staleCash.evidenceStatus, LYFT_EVIDENCE_STATUS.LIKELY_UNUSED);
 assert.equal(staleCash.remainingCents, 2500);

 const noSnapCash = summary.lyftCash.find(x => x.entitlementId === 'cash-no-snap');
 assert.equal(noSnapCash.evidenceStatus, LYFT_EVIDENCE_STATUS.VERIFIED_REDEEMED);
 assert.equal(noSnapCash.redeemedCents, 1200);
 assert.equal(noSnapCash.remainingCents, null);
 assert.equal(noSnapCash.manualFallbackRequired, true);

 const depletedCash = summary.lyftCash.find(x => x.entitlementId === 'cash-depleted');
 assert.equal(depletedCash.evidenceStatus, LYFT_EVIDENCE_STATUS.VERIFIED_REDEEMED);
 assert.equal(depletedCash.redemptionState, 'full');
 assert.equal(depletedCash.redeemedCents, 2500);
 assert.equal(depletedCash.remainingCents, 0);

 // Post-snapshot Lyft Cash ride deducts from snapshot balance.
 await adapter.ingestReceipt(OWNER, {
  receiptId: 'rcpt-cash-post',
  rideId: 'ride-cash-post',
  entitlementId: 'cash-with-snap',
  occurredAt: NOW - 2 * HOUR,
  subtotalCents: 900,
  lyftCashCents: 900
 });
 summary = await adapter.getSummary(OWNER);
 const spentCash = summary.lyftCash.find(x => x.entitlementId === 'cash-with-snap');
 assert.equal(spentCash.evidenceStatus, LYFT_EVIDENCE_STATUS.VERIFIED_REDEEMED);
 assert.equal(spentCash.redemptionState, 'partial');
 assert.equal(spentCash.redeemedCents, 900);
 assert.equal(spentCash.remainingCents, 1600);
});

test('expiry tracking classifies active, expiring_soon, expired, and no_expiry and isolates expiredCents', () => {
 assert.equal(classifyExpiry(null, NOW).state, LYFT_EXPIRY_STATE.NO_EXPIRY);
 assert.equal(classifyExpiry(NOW + 20 * DAY, NOW, 7 * DAY).state, LYFT_EXPIRY_STATE.ACTIVE);
 assert.equal(classifyExpiry(NOW + 3 * DAY, NOW, 7 * DAY).state, LYFT_EXPIRY_STATE.EXPIRING_SOON);
 assert.equal(classifyExpiry(NOW, NOW, 7 * DAY).state, LYFT_EXPIRY_STATE.EXPIRED);

 assert.equal(classifyFreshness(null, NOW).state, 'unknown');
 assert.equal(classifyFreshness(NOW - HOUR, NOW, 2 * HOUR, LYFT_SOURCE_KIND.MANUAL_CONFIRMATION).state, 'fresh');
 assert.equal(classifyFreshness(NOW - 3 * HOUR, NOW, 2 * HOUR, LYFT_SOURCE_KIND.MANUAL_CONFIRMATION).state, 'stale');

 // Partially redeemed promo that later expired: unused remainder moves to expiredCents, not remainingCents.
 const expiredPartial = reconcileLyftEntitlement({
  entitlement: promoEntitlement({ expiresAt: '2026-12-10T23:59:59.000Z' }),
  receipts: [{
   receiptId: 'r-partial',
   rideId: 'ride-partial',
   occurredAt: '2026-12-05T10:00:00.000Z',
   subtotalCents: 600,
   inAppCreditCents: 600
  }],
  nowMs: NOW
 });
 assert.equal(expiredPartial.expiry.state, LYFT_EXPIRY_STATE.EXPIRED);
 assert.equal(expiredPartial.evidenceStatus, LYFT_EVIDENCE_STATUS.VERIFIED_REDEEMED);
 assert.equal(expiredPartial.redeemedCents, 600);
 assert.equal(expiredPartial.remainingCents, 0);
 assert.equal(expiredPartial.expiredCents, 400);

 // Unused promo that expired: full balance is in expiredCents.
 const expiredUnused = reconcileLyftEntitlement({
  entitlement: promoEntitlement({ expiresAt: '2026-12-10T23:59:59.000Z' }),
  manualConfirmations: [{
   confirmationId: 'c-exp-unused',
   entitlementId: 'ent-promo-2026-12',
   observedAt: NOW - HOUR,
   status: 'unused',
   remainingCents: 1000
  }],
  nowMs: NOW
 });
 assert.equal(expiredUnused.remainingCents, 0);
 assert.equal(expiredUnused.expiredCents, 1000);
});

test('direct provider sync deduplicates rides with receipts, rejects stale snapshots, and coalesces concurrent calls', async () => {
 let fetchBalanceCalls = 0;
 let fetchRideCalls = 0;
 let releaseFirstSync;
 const firstSyncGate = new Promise(resolve => { releaseFirstSync = resolve; });

 let balancePayload = [{
  entitlementId: 'ent-promo-2026-12',
  observedAt: NOW - HOUR,
  remainingCents: 1000,
  redeemedCents: 0,
  expiresAt: '2026-12-31T23:59:59.000Z'
 }];
 let ridePayload = [{
  rideId: 'ride-dedup-1',
  occurredAt: NOW - 30 * 60 * 1000,
  subtotalCents: 700,
  inAppCreditCents: 700,
  cardChargedCents: 0
 }];

 const adapter = createLyftBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  now: () => NOW,
  provider: {
   supportsPromotionalBalance: true,
   supportsCreditExpiry: true,
   supportsRideHistory: true,
   async fetchBalances() {
    fetchBalanceCalls++;
    if (fetchBalanceCalls === 1) await firstSyncGate;
    return balancePayload;
   },
   async fetchRides() {
    fetchRideCalls++;
    return ridePayload;
   }
  }
 });

 await adapter.registerEntitlement(OWNER, promoEntitlement());

 // Before syncing, providerStatus reports never_synced.
 assert.equal((await adapter.getSummary(OWNER)).providerStatus.status, 'never_synced');

 // Ingest the same ride via authorized receipt first.
 await adapter.ingestReceipt(OWNER, {
  receiptId: 'rcpt-dedup-1',
  rideId: 'ride-dedup-1',
  occurredAt: NOW - 30 * 60 * 1000,
  subtotalCents: 700,
  inAppCreditCents: 700
 });

 // Launch two concurrent syncs; they must coalesce into one provider call.
 const syncA = adapter.syncDirectProvider(OWNER, { accountRef: 'acct-synth-1' });
 const syncB = adapter.syncDirectProvider(OWNER, { accountRef: 'acct-synth-1' });
 releaseFirstSync();
 const [resA, resB] = await Promise.all([syncA, syncB]);
 assert.equal(resA.ok, true);
 assert.equal(resB.ok, true);
 assert.equal(fetchBalanceCalls, 1);
 assert.equal(fetchRideCalls, 1);
 assert.equal(resA.appliedBalances, 1);
 assert.equal(resA.appliedRides, 1);

 // Ride was NOT double-counted across direct API and authorized receipt.
 const summary = await adapter.getSummary(OWNER);
 const [promo] = summary.inAppPromotionalCredits;
 assert.equal(promo.evidenceStatus, LYFT_EVIDENCE_STATUS.VERIFIED_REDEEMED);
 assert.equal(promo.redeemedCents, 700);
 assert.equal(promo.remainingCents, 300);
 assert.ok(promo.evidenceIds.includes('rcpt-dedup-1'));
 assert.ok(promo.evidenceIds.includes('ride-dedup-1'));

 // Stale balance snapshot and duplicate ride on subsequent sync are ignored.
 balancePayload = [{
  entitlementId: 'ent-promo-2026-12',
  observedAt: NOW - 5 * HOUR,
  remainingCents: 0,
  redeemedCents: 1000
 }];
 const resC = await adapter.syncDirectProvider(OWNER);
 assert.equal(resC.ok, true);
 assert.equal(resC.appliedBalances, 0);
 assert.equal(resC.staleBalances, 1);
 assert.equal(resC.appliedRides, 0);
 assert.equal(resC.duplicateRides, 1);
 assert.equal((await adapter.getSummary(OWNER)).inAppPromotionalCredits[0].redeemedCents, 700);
});

test('provider failure, timeout, auth denial, and malformed payloads preserve existing verified state', async () => {
 const cases = [
  {
   name: 'generic_error',
   expectedCode: 'provider_error',
   fetchBalances: async () => { throw new Error('upstream 502 with secret=abc'); }
  },
  {
   name: 'auth_denied',
   expectedCode: 'provider_auth_denied',
   fetchBalances: async () => { const e = new Error('revoked'); e.code = 'provider_auth_denied'; throw e; }
  },
  {
   name: 'timeout',
   expectedCode: 'provider_timeout',
   fetchBalances: () => new Promise(() => {})
  },
  {
   name: 'malformed_balances',
   expectedCode: 'provider_invalid_response',
   fetchBalances: async () => ({ notAnArray: true })
  },
  {
   name: 'malformed_rides',
   expectedCode: 'provider_invalid_response',
   fetchBalances: async () => [],
   fetchRides: async () => 'invalid'
  }
 ];

 for (const tc of cases) {
  const adapter = createLyftBenefitsAdapter({
   enabled: true,
   authorize: allowOwner,
   now: () => NOW,
   providerTimeoutMs: 25,
   provider: {
    supportsPromotionalBalance: true,
    supportsRideHistory: Boolean(tc.fetchRides),
    fetchBalances: tc.fetchBalances,
    fetchRides: tc.fetchRides
   }
  });
  await adapter.registerEntitlement(OWNER, promoEntitlement());
  await adapter.recordManualConfirmation(OWNER, {
   confirmationId: 'man-keep',
   entitlementId: 'ent-promo-2026-12',
   observedAt: NOW - HOUR,
   status: 'unused',
   remainingCents: 1000
  });

  const syncRes = await adapter.syncDirectProvider(OWNER);
  assert.equal(syncRes.ok, false, tc.name);
  assert.equal(syncRes.code, tc.expectedCode, tc.name);
  assert.equal(syncRes.fallback, 'manual_or_receipt', tc.name);
  assert.equal(syncRes.error.includes('secret=abc'), false, tc.name);

  // Existing verified manual confirmation is preserved.
  const summary = await adapter.getSummary(OWNER);
  assert.equal(summary.providerStatus.status, 'failed', tc.name);
  assert.equal(summary.providerStatus.code, tc.expectedCode, tc.name);
  assert.equal(summary.inAppPromotionalCredits[0].evidenceStatus, LYFT_EVIDENCE_STATUS.VERIFIED_UNUSED, tc.name);
 }
});

test('duplicate and stale manual confirmations, receipts, and issuer events are handled idempotently', async () => {
 const adapter = createLyftBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  now: () => NOW
 });
 await adapter.registerEntitlement(OWNER, promoEntitlement());
 await adapter.registerEntitlement(OWNER, issuerEntitlement());

 // First manual confirmation at T - 1h.
 const m1 = await adapter.recordManualConfirmation(OWNER, {
  confirmationId: 'conf-1',
  entitlementId: 'ent-promo-2026-12',
  observedAt: NOW - HOUR,
  status: 'partial',
  redeemedCents: 400,
  remainingCents: 600
 });
 assert.deepEqual({ ok: m1.ok, applied: m1.applied, duplicate: m1.duplicate, stale: m1.stale }, { ok: true, applied: true, duplicate: false, stale: false });

 // Duplicate confirmationId is ignored.
 const mDup = await adapter.recordManualConfirmation(OWNER, {
  confirmationId: 'conf-1',
  entitlementId: 'ent-promo-2026-12',
  observedAt: NOW,
  status: 'redeemed'
 });
 assert.equal(mDup.duplicate, true);
 assert.equal(mDup.applied, false);

 // Older confirmation (stale) is ignored and does not roll back partial redemption.
 const mStale = await adapter.recordManualConfirmation(OWNER, {
  confirmationId: 'conf-old',
  entitlementId: 'ent-promo-2026-12',
  observedAt: NOW - 5 * HOUR,
  status: 'unused',
  remainingCents: 1000
 });
 assert.equal(mStale.stale, true);
 assert.equal(mStale.applied, false);
 assert.equal((await adapter.getSummary(OWNER)).inAppPromotionalCredits[0].redeemedCents, 400);

 // Duplicate receipt is ignored.
 const r1 = await adapter.ingestReceipt(OWNER, { receiptId: 'rc1', rideId: 'ride-1', occurredAt: NOW - HOUR, inAppCreditCents: 400 });
 const r2 = await adapter.ingestReceipt(OWNER, { receiptId: 'rc1-dup', rideId: 'ride-1', occurredAt: NOW - HOUR, inAppCreditCents: 400 });
 assert.equal(r1.applied, true);
 assert.equal(r2.duplicate, true);
 assert.equal(r2.applied, false);

 // Duplicate issuer event is ignored.
 const i1 = await adapter.ingestIssuerEvent(OWNER, { eventId: 'ev-1', entitlementId: 'ent-issuer-2026-12', occurredAt: NOW - HOUR, kind: 'statement_credit', amountCents: 750 });
 const i2 = await adapter.ingestIssuerEvent(OWNER, { eventId: 'ev-1', entitlementId: 'ent-issuer-2026-12', occurredAt: NOW - HOUR, kind: 'statement_credit', amountCents: 750 });
 assert.equal(i1.applied, true);
 assert.equal(i2.duplicate, true);
 assert.equal((await adapter.getSummary(OWNER)).issuerReimbursements[0].redeemedCents, 750);
});

test('input validation rejects malformed payloads and throwing telemetry never alters outcomes', async () => {
 let telemetryCalls = 0;
 const adapter = createLyftBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  now: () => NOW,
  onTelemetry() {
   telemetryCalls++;
   throw new Error('telemetry sink failure');
  }
 });

 // Invalid entitlements
 assert.equal((await adapter.registerEntitlement(OWNER, null)).code, 'invalid_input');
 assert.equal((await adapter.registerEntitlement(OWNER, promoEntitlement({ mechanism: 'scraped_cookie' }))).code, 'invalid_input');
 assert.equal((await adapter.registerEntitlement(OWNER, promoEntitlement({ amountCents: -5 }))).code, 'invalid_input');
 assert.equal((await adapter.registerEntitlement(OWNER, promoEntitlement({ amountCents: 10.5 }))).code, 'invalid_input');
 assert.equal((await adapter.registerEntitlement(OWNER, promoEntitlement({ currency: 'usd' }))).code, 'invalid_input');
 assert.equal((await adapter.registerEntitlement(OWNER, promoEntitlement({ expiresAt: null }))).code, 'invalid_input');
 assert.equal((await adapter.registerEntitlement(OWNER, promoEntitlement({ periodStart: '2026-12-31T00:00:00Z', expiresAt: '2026-12-01T00:00:00Z' }))).code, 'invalid_input');
 assert.equal((await adapter.registerEntitlement(OWNER, promoEntitlement({ id: '   ' }))).code, 'invalid_input');

 // Valid registration succeeds despite throwing telemetry.
 assert.equal((await adapter.registerEntitlement(OWNER, promoEntitlement())).ok, true);
 assert.ok(telemetryCalls >= 1);

 // Unknown entitlement and invalid manual/receipt/issuer payloads.
 assert.equal((await adapter.recordManualConfirmation(OWNER, {
  confirmationId: 'c-x',
  entitlementId: 'missing-ent',
  observedAt: NOW,
  status: 'unused'
 })).code, 'unknown_entitlement');
 assert.equal((await adapter.recordManualConfirmation(OWNER, {
  confirmationId: 'c-bad',
  entitlementId: 'ent-promo-2026-12',
  observedAt: 'not-a-date',
  status: 'unused'
 })).code, 'invalid_input');
 assert.equal((await adapter.recordManualConfirmation(OWNER, {
  confirmationId: 'c-bad-status',
  entitlementId: 'ent-promo-2026-12',
  observedAt: NOW,
  status: 'guessed'
 })).code, 'invalid_input');
 assert.equal((await adapter.ingestReceipt(OWNER, { rideId: '', occurredAt: NOW })).code, 'invalid_input');
 assert.equal((await adapter.ingestIssuerEvent(OWNER, { eventId: 'e-bad', occurredAt: NOW, kind: 'unknown_kind', amountCents: 100 })).code, 'invalid_input');
 assert.equal((await adapter.ingestIssuerEvent(OWNER, { eventId: 'e-bad2', occurredAt: -1, kind: 'charge', amountCents: 100 })).code, 'invalid_input');

 assert.equal(LYFT_DEFAULT_CONFIG.freshnessWindowMs > 0, true);
});

test('snapshot precedence prefers fresher source and scopes untagged rides and issuer events by window, card, and currency', () => {
 // Direct balance fresher than older manual confirmation takes precedence (and wins timestamp ties).
 const directWins = reconcileLyftEntitlement({
  entitlement: promoEntitlement(),
  directBalance: {
   entitlementId: 'ent-promo-2026-12',
   observedAt: NOW - HOUR,
   remainingCents: 1000,
   redeemedCents: 0
  },
  manualConfirmations: [{
   confirmationId: 'm-older',
   entitlementId: 'ent-promo-2026-12',
   observedAt: NOW - 3 * HOUR,
   status: 'redeemed'
  }],
  nowMs: NOW
 });
 assert.equal(directWins.evidenceStatus, LYFT_EVIDENCE_STATUS.VERIFIED_UNUSED);
 assert.equal(directWins.freshness.source, LYFT_SOURCE_KIND.DIRECT_API);

 // Newer manual confirmation supersedes older direct balance.
 const manualWins = reconcileLyftEntitlement({
  entitlement: promoEntitlement(),
  directBalance: {
   entitlementId: 'ent-promo-2026-12',
   observedAt: NOW - 4 * HOUR,
   remainingCents: 1000,
   redeemedCents: 0
  },
  manualConfirmations: [{
   confirmationId: 'm-newer',
   entitlementId: 'ent-promo-2026-12',
   observedAt: NOW - HOUR,
   status: 'partial',
   remainingCents: 400
  }],
  nowMs: NOW
 });
 assert.equal(manualWins.evidenceStatus, LYFT_EVIDENCE_STATUS.VERIFIED_REDEEMED);
 assert.equal(manualWins.redeemedCents, 600);
 assert.equal(manualWins.remainingCents, 400);
 assert.equal(manualWins.freshness.source, LYFT_SOURCE_KIND.MANUAL_CONFIRMATION);

 // Out-of-window, wrong-currency, and wrong-card untagged events never match an issuer entitlement.
 const issuerScoped = reconcileLyftEntitlement({
  entitlement: issuerEntitlement(),
  issuerEvents: [
   { eventId: 'wrong-curr', occurredAt: NOW - HOUR, kind: 'statement_credit', amountCents: 1500, currency: 'CAD', cardRef: 'card-synth-2' },
   { eventId: 'wrong-card', occurredAt: NOW - HOUR, kind: 'statement_credit', amountCents: 1500, currency: 'USD', cardRef: 'card-other' },
   { eventId: 'too-early', occurredAt: '2026-11-30T23:59:59.000Z', kind: 'statement_credit', amountCents: 1500, currency: 'USD', cardRef: 'card-synth-2' },
   { eventId: 'too-late', occurredAt: '2027-01-01T00:00:00.000Z', kind: 'statement_credit', amountCents: 1500, currency: 'USD', cardRef: 'card-synth-2' }
  ],
  nowMs: Date.parse('2027-01-02T00:00:00.000Z')
 });
 assert.equal(issuerScoped.evidenceStatus, LYFT_EVIDENCE_STATUS.UNVERIFIED);

 // Matching untagged issuer statement credit within window and cardRef reconciles cleanly.
 const issuerMatched = reconcileLyftEntitlement({
  entitlement: issuerEntitlement(),
  issuerEvents: [
   { eventId: 'matched-untagged', occurredAt: NOW - HOUR, kind: 'statement_credit', amountCents: 1000, currency: 'USD', cardRef: 'card-synth-2' }
  ],
  nowMs: NOW
 });
 assert.equal(issuerMatched.evidenceStatus, LYFT_EVIDENCE_STATUS.VERIFIED_REDEEMED);
 assert.equal(issuerMatched.redemptionState, 'partial');
 assert.equal(issuerMatched.redeemedCents, 1000);
 assert.equal(issuerMatched.remainingCents, 500);
});

test('incremental post-snapshot spending adds to confirmed baseline without double-counting prior rides across all mechanisms', () => {
 // In-app promo: manual snapshot at T-3h confirms $6 remaining ($4 redeemed), then receipt at T-1h applies $3 -> $7 redeemed, $3 remaining.
 const promoIncremental = reconcileLyftEntitlement({
  entitlement: promoEntitlement(),
  manualConfirmations: [{
   confirmationId: 'm-promo-part',
   entitlementId: 'ent-promo-2026-12',
   observedAt: NOW - 3 * HOUR,
   status: 'partial',
   remainingCents: 600
  }],
  receipts: [{
   receiptId: 'r-post-snap',
   rideId: 'ride-post-snap',
   entitlementId: 'ent-promo-2026-12',
   occurredAt: NOW - HOUR,
   inAppCreditCents: 300
  }],
  nowMs: NOW
 });
 assert.equal(promoIncremental.evidenceStatus, LYFT_EVIDENCE_STATUS.VERIFIED_REDEEMED);
 assert.equal(promoIncremental.redeemedCents, 700);
 assert.equal(promoIncremental.remainingCents, 300);

 // In-app promo: ride BEFORE snapshot is NOT double-counted with snapshot baseline.
 const promoNoDouble = reconcileLyftEntitlement({
  entitlement: promoEntitlement(),
  manualConfirmations: [{
   confirmationId: 'm-promo-after',
   entitlementId: 'ent-promo-2026-12',
   observedAt: NOW - HOUR,
   status: 'partial',
   remainingCents: 600
  }],
  receipts: [{
   receiptId: 'r-pre-snap',
   rideId: 'ride-pre-snap',
   entitlementId: 'ent-promo-2026-12',
   occurredAt: NOW - 3 * HOUR,
   inAppCreditCents: 400
  }],
  nowMs: NOW
 });
 assert.equal(promoNoDouble.redeemedCents, 400);
 assert.equal(promoNoDouble.remainingCents, 600);

 // Lyft Cash: partial snapshot carries baseline redeemed forward and adds post-snapshot ride spend.
 const cashIncremental = reconcileLyftEntitlement({
  entitlement: lyftCashEntitlement(),
  manualConfirmations: [{
   confirmationId: 'm-cash-part',
   entitlementId: 'ent-lyft-cash-wallet',
   observedAt: NOW - 3 * HOUR,
   status: 'partial',
   balanceCents: 1600,
   redeemedCents: 900
  }],
  receipts: [{
   receiptId: 'r-cash-after',
   rideId: 'ride-cash-after',
   entitlementId: 'ent-lyft-cash-wallet',
   occurredAt: NOW - HOUR,
   lyftCashCents: 400
  }],
  nowMs: NOW
 });
 assert.equal(cashIncremental.evidenceStatus, LYFT_EVIDENCE_STATUS.VERIFIED_REDEEMED);
 assert.equal(cashIncremental.redeemedCents, 1300);
 assert.equal(cashIncremental.remainingCents, 1200);
 assert.equal(cashIncremental.redemptionState, 'partial');

 // Lyft Cash: expired wallet with partial spending keeps redemptionState 'partial' (not 'full') while zeroing spendable remainingCents.
 const expiredCashPartial = reconcileLyftEntitlement({
  entitlement: lyftCashEntitlement({ expiresAt: '2026-12-10T23:59:59.000Z' }),
  manualConfirmations: [{
   confirmationId: 'm-cash-exp-part',
   entitlementId: 'ent-lyft-cash-wallet',
   observedAt: NOW - 2 * HOUR,
   status: 'partial',
   balanceCents: 1600,
   redeemedCents: 900
  }],
  nowMs: NOW
 });
 assert.equal(expiredCashPartial.redemptionState, 'partial');
 assert.equal(expiredCashPartial.remainingCents, 0);
 assert.equal(expiredCashPartial.expiredCents, 1600);

 // Issuer reimbursement: manual baseline $6 redeemed + later $3 statement credit -> $9 redeemed, $6 remaining.
 const issuerIncremental = reconcileLyftEntitlement({
  entitlement: issuerEntitlement(),
  manualConfirmations: [{
   confirmationId: 'm-iss-part',
   entitlementId: 'ent-issuer-2026-12',
   observedAt: NOW - 3 * HOUR,
   status: 'partial',
   redeemedCents: 600
  }],
  issuerEvents: [{
   eventId: 'iss-post-snap',
   entitlementId: 'ent-issuer-2026-12',
   occurredAt: NOW - HOUR,
   kind: 'statement_credit',
   amountCents: 300
  }],
  nowMs: NOW
 });
 assert.equal(issuerIncremental.evidenceStatus, LYFT_EVIDENCE_STATUS.VERIFIED_REDEEMED);
 assert.equal(issuerIncremental.redeemedCents, 900);
 assert.equal(issuerIncremental.remainingCents, 600);
});

test('incomplete snapshots, omitted receipt credit amounts, and direct-ride field merges never fabricate verified status', async () => {
 // Partial confirmation with no amounts is rejected.
 const adapter = createLyftBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  now: () => NOW
 });
 await adapter.registerEntitlement(OWNER, promoEntitlement());
 assert.equal((await adapter.recordManualConfirmation(OWNER, {
  confirmationId: 'c-partial-empty',
  entitlementId: 'ent-promo-2026-12',
  observedAt: NOW,
  status: 'partial'
 })).code, 'invalid_input');
 assert.equal((await adapter.recordManualConfirmation(OWNER, {
  confirmationId: 'c-partial-balance-only',
  entitlementId: 'ent-promo-2026-12',
  observedAt: NOW,
  status: 'partial',
  balanceCents: 500
 })).code, 'invalid_input');

 // Direct balance without any monetary measurement is rejected.
 assert.throws(() => reconcileLyftEntitlement({
  entitlement: promoEntitlement(),
  directBalance: { entitlementId: 'ent-promo-2026-12', observedAt: NOW - HOUR },
  nowMs: NOW
 }), TypeError);

 // Direct balance containing only balanceCents does NOT fabricate full promo unused.
 const cashOnlyDirect = reconcileLyftEntitlement({
  entitlement: promoEntitlement(),
  directBalance: { entitlementId: 'ent-promo-2026-12', observedAt: NOW - HOUR, balanceCents: 2500 },
  nowMs: NOW
 });
 assert.equal(cashOnlyDirect.evidenceStatus, LYFT_EVIDENCE_STATUS.UNVERIFIED);

 // Receipt omitting inAppCreditCents stays unverified instead of inferring likely_unused.
 await adapter.ingestReceipt(OWNER, {
  receiptId: 'r-no-breakdown',
  rideId: 'ride-no-breakdown',
  entitlementId: 'ent-promo-2026-12',
  occurredAt: NOW - HOUR,
  cardChargedCents: 0
 });
 assert.equal((await adapter.getSummary(OWNER)).inAppPromotionalCredits[0].evidenceStatus, LYFT_EVIDENCE_STATUS.UNVERIFIED);

 // Merging a direct ride that omits inAppCreditCents and entitlementId preserves known receipt values.
 const merged = reconcileLyftEntitlement({
  entitlement: promoEntitlement(),
  receipts: [{
   receiptId: 'r-known',
   rideId: 'ride-merge-1',
   entitlementId: 'ent-promo-2026-12',
   occurredAt: NOW - HOUR,
   subtotalCents: 1200,
   inAppCreditCents: 700
  }],
  directRides: [{
   rideId: 'ride-merge-1',
   occurredAt: NOW - HOUR,
   subtotalCents: 1200
  }],
  nowMs: NOW
 });
 assert.equal(merged.evidenceStatus, LYFT_EVIDENCE_STATUS.VERIFIED_REDEEMED);
 assert.equal(merged.redeemedCents, 700);
 assert.equal(merged.remainingCents, 300);
});

test('ambiguous untagged rides and issuer events without unique matching entitlement or cardRef never double-count', async () => {
 const adapter = createLyftBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  now: () => NOW
 });
 await adapter.registerEntitlement(OWNER, promoEntitlement({ id: 'promo-a', cardRef: 'card-a' }));
 await adapter.registerEntitlement(OWNER, promoEntitlement({ id: 'promo-b', cardRef: 'card-b' }));
 await adapter.registerEntitlement(OWNER, issuerEntitlement({ id: 'iss-a', cardRef: 'card-shared' }));
 await adapter.registerEntitlement(OWNER, issuerEntitlement({ id: 'iss-b', cardRef: 'card-shared' }));
 await adapter.registerEntitlement(OWNER, issuerEntitlement({ id: 'iss-c', cardRef: 'card-unique' }));

 // Untagged ride overlapping promo-a and promo-b must NOT redeem both.
 await adapter.ingestReceipt(OWNER, {
  receiptId: 'r-ambig',
  rideId: 'ride-ambig',
  occurredAt: NOW - HOUR,
  inAppCreditCents: 600
 });
 // Untagged issuer credit with NO cardRef must NOT match any card-scoped entitlement.
 await adapter.ingestIssuerEvent(OWNER, {
  eventId: 'iss-no-card',
  occurredAt: NOW - HOUR,
  kind: 'statement_credit',
  amountCents: 1500
 });
 // Untagged issuer credit matching TWO overlapping entitlements on card-shared must NOT double-count.
 await adapter.ingestIssuerEvent(OWNER, {
  eventId: 'iss-ambig-card',
  occurredAt: NOW - HOUR,
  kind: 'statement_credit',
  amountCents: 1500,
  cardRef: 'card-shared'
 });
 // Untagged issuer credit matching unique card-unique reconciles cleanly.
 await adapter.ingestIssuerEvent(OWNER, {
  eventId: 'iss-unique-card',
  occurredAt: NOW - HOUR,
  kind: 'statement_credit',
  amountCents: 800,
  cardRef: 'card-unique'
 });

 const summary = await adapter.getSummary(OWNER);
 assert.equal(summary.totals.inAppPromotionalCredits.redeemedCents, 0);
 assert.equal(summary.inAppPromotionalCredits.every(p => p.evidenceStatus === LYFT_EVIDENCE_STATUS.UNVERIFIED), true);
 assert.equal(summary.issuerReimbursements.find(i => i.entitlementId === 'iss-a').evidenceStatus, LYFT_EVIDENCE_STATUS.UNVERIFIED);
 assert.equal(summary.issuerReimbursements.find(i => i.entitlementId === 'iss-b').evidenceStatus, LYFT_EVIDENCE_STATUS.UNVERIFIED);
 assert.equal(summary.issuerReimbursements.find(i => i.entitlementId === 'iss-c').redeemedCents, 800);
 assert.equal(summary.totals.issuerReimbursements.redeemedCents, 800);
});

test('currency mismatches are rejected, multi-currency totals are kept per currency, and stale partial remainders are not counted as verified', async () => {
 let clock = NOW;
 const adapter = createLyftBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  now: () => clock,
  freshnessWindowMs: 24 * HOUR
 });

 await adapter.registerEntitlement(OWNER, promoEntitlement({ id: 'promo-usd', currency: 'USD', amountCents: 1000 }));
 await adapter.registerEntitlement(OWNER, promoEntitlement({ id: 'promo-cad', currency: 'CAD', amountCents: 1000 }));

 // Reject mismatched currency manual confirmation before storing.
 assert.equal((await adapter.recordManualConfirmation(OWNER, {
  confirmationId: 'm-bad-curr',
  entitlementId: 'promo-usd',
  observedAt: NOW - HOUR,
  status: 'unused',
  remainingCents: 1000,
  currency: 'CAD'
 })).code, 'currency_mismatch');

 // Standalone reconciliation also ignores mismatched currency snapshots.
 const mismatchDirect = reconcileLyftEntitlement({
  entitlement: promoEntitlement({ id: 'promo-usd', currency: 'USD' }),
  directBalance: { entitlementId: 'promo-usd', observedAt: NOW - HOUR, remainingCents: 1000, currency: 'CAD' },
  nowMs: NOW
 });
 assert.equal(mismatchDirect.evidenceStatus, LYFT_EVIDENCE_STATUS.UNVERIFIED);

 // Confirm partial USD and unused CAD balances.
 await adapter.recordManualConfirmation(OWNER, {
  confirmationId: 'm-usd',
  entitlementId: 'promo-usd',
  observedAt: NOW - HOUR,
  status: 'partial',
  remainingCents: 600,
  currency: 'USD'
 });
 await adapter.recordManualConfirmation(OWNER, {
  confirmationId: 'm-cad',
  entitlementId: 'promo-cad',
  observedAt: NOW - HOUR,
  status: 'unused',
  remainingCents: 1000,
  currency: 'CAD'
 });

 let summary = await adapter.getSummary(OWNER);
 assert.equal(summary.totals.inAppPromotionalCredits.currency, null);
 assert.deepEqual(summary.totals.inAppPromotionalCredits.currencies, ['CAD', 'USD']);
 assert.equal(summary.totals.inAppPromotionalCredits.verifiedRemainingCents, null);
 assert.equal(summary.totals.inAppPromotionalCredits.byCurrency.USD.verifiedRemainingCents, 600);
 assert.equal(summary.totals.inAppPromotionalCredits.byCurrency.USD.redeemedCents, 400);
 assert.equal(summary.totals.inAppPromotionalCredits.byCurrency.CAD.verifiedRemainingCents, 1000);

 // Advance clock past freshnessWindowMs: stale partial USD remainder moves out of verifiedRemainingCents into likelyRemainingCents.
 clock = NOW + 30 * HOUR;
 summary = await adapter.getSummary(OWNER);
 const usdPromo = summary.inAppPromotionalCredits.find(x => x.entitlementId === 'promo-usd');
 assert.equal(usdPromo.evidenceStatus, LYFT_EVIDENCE_STATUS.VERIFIED_REDEEMED);
 assert.equal(usdPromo.freshness.state, 'stale');
 assert.equal(summary.totals.inAppPromotionalCredits.byCurrency.USD.verifiedRemainingCents, 0);
 assert.equal(summary.totals.inAppPromotionalCredits.byCurrency.USD.likelyRemainingCents, 600);
});

test('sync stages updates atomically, validates options before caching, coalesces per actor/account, and swallows async telemetry rejections', async () => {
 const fetchCalls = [];
 let releaseAcctA;
 const acctAGate = new Promise(resolve => { releaseAcctA = resolve; });
 let failSecondRecord = false;
 let mismatchCurrency = false;
 let asyncTelemetryCalls = 0;

 const adapter = createLyftBenefitsAdapter({
  enabled: true,
  authorize: () => ({ allowed: true }),
  now: () => NOW,
  onTelemetry() {
   asyncTelemetryCalls++;
   return Promise.reject(new Error('async telemetry sink failed'));
  },
  provider: {
   supportsPromotionalBalance: true,
   supportsRideHistory: true,
   async fetchBalances({ actorId, accountRef }) {
    fetchCalls.push({ kind: 'balances', actorId, accountRef });
    if (accountRef === 'acct-a' && fetchCalls.length === 1) await acctAGate;
    if (mismatchCurrency) {
     return [{ entitlementId: 'ent-promo-2026-12', observedAt: NOW, remainingCents: 0, currency: 'CAD' }];
    }
    if (failSecondRecord) {
     return [
      { entitlementId: 'ent-promo-2026-12', observedAt: NOW, remainingCents: 0, redeemedCents: 1000 },
      { entitlementId: 'ent-bad', observedAt: 'not-a-timestamp', remainingCents: 500 }
     ];
    }
    return [{ entitlementId: 'ent-promo-2026-12', observedAt: NOW - HOUR, remainingCents: 1000, redeemedCents: 0 }];
   },
   async fetchRides({ actorId, accountRef }) {
    fetchCalls.push({ kind: 'rides', actorId, accountRef });
    return [];
   }
  }
 });

 await adapter.registerEntitlement(OWNER, promoEntitlement());

 // Invalid options / accountRef returns invalid_input and does NOT poison later valid syncs.
 assert.equal((await adapter.syncDirectProvider(OWNER, null)).code, 'invalid_input');
 assert.equal((await adapter.syncDirectProvider(OWNER, { accountRef: '   ' })).code, 'invalid_input');

 // Concurrent syncs for different accountRefs must NOT coalesce into each other.
 const syncA1 = adapter.syncDirectProvider(OWNER, { accountRef: 'acct-a' });
 const syncA2 = adapter.syncDirectProvider(OWNER, { accountRef: 'acct-a' });
 const syncB = adapter.syncDirectProvider(OWNER, { accountRef: 'acct-b' });
 releaseAcctA();
 const [rA1, rA2, rB] = await Promise.all([syncA1, syncA2, syncB]);
 assert.equal(rA1.ok, true);
 assert.equal(rA2.ok, true);
 assert.equal(rB.ok, true);
 const balanceAccountRefs = fetchCalls.filter(c => c.kind === 'balances').map(c => c.accountRef).sort();
 assert.deepEqual(balanceAccountRefs, ['acct-a', 'acct-b']);

 // Partially valid provider batch (valid update followed by malformed record) must NOT mutate existing $10 unused balance.
 failSecondRecord = true;
 const failedSync = await adapter.syncDirectProvider(OWNER, { accountRef: 'acct-a' });
 assert.equal(failedSync.ok, false);
 assert.equal(failedSync.code, 'provider_invalid_response');
 failSecondRecord = false;

 // Provider batch with currency mismatch against registered entitlement is rejected without mutating state.
 mismatchCurrency = true;
 const currencyFail = await adapter.syncDirectProvider(OWNER, { accountRef: 'acct-a' });
 assert.equal(currencyFail.ok, false);
 assert.equal(currencyFail.code, 'provider_invalid_response');
 mismatchCurrency = false;

 const summary = await adapter.getSummary(OWNER);
 assert.equal(summary.inAppPromotionalCredits[0].evidenceStatus, LYFT_EVIDENCE_STATUS.VERIFIED_UNUSED);
 assert.equal(summary.inAppPromotionalCredits[0].remainingCents, 1000);
 assert.ok(asyncTelemetryCalls > 0);
});

test('review regressions: Date-range timestamps, unknown/post-expiry snapshots, standalone issuer dedupe, separate balanceFreshness, concurrent sync rollback, and mixed-payment rides', async () => {
 // 1. Out-of-Date-range safe integer timestamp is rejected before entering adapter state.
 const rangeAdapter = createLyftBenefitsAdapter({ enabled: true, authorize: allowOwner, now: () => NOW });
 assert.equal(
  (await rangeAdapter.registerEntitlement(OWNER, promoEntitlement({ expiresAt: 8_640_000_000_000_001 }))).code,
  'invalid_input'
 );
 assert.throws(() => reconcileLyftEntitlement({
  entitlement: promoEntitlement(),
  directBalance: { entitlementId: 'ent-promo-2026-12', observedAt: 8_640_000_000_000_001, remainingCents: 500 },
  nowMs: NOW
 }), TypeError);

 // 2. Manual confirmation with status: 'unknown' and remainingCents: 600 does NOT infer 400c redemption (retains independent rides).
 const unknownNoRide = reconcileLyftEntitlement({
  entitlement: promoEntitlement({ amountCents: 1000 }),
  manualConfirmations: [{
   confirmationId: 'm-unknown',
   entitlementId: 'ent-promo-2026-12',
   observedAt: NOW - HOUR,
   status: 'unknown',
   remainingCents: 600
  }],
  nowMs: NOW
 });
 assert.equal(unknownNoRide.evidenceStatus, LYFT_EVIDENCE_STATUS.UNVERIFIED);
 assert.equal(unknownNoRide.redeemedCents, null);

 const unknownWithRide = reconcileLyftEntitlement({
  entitlement: promoEntitlement({ amountCents: 1000 }),
  manualConfirmations: [{
   confirmationId: 'm-unknown-2',
   entitlementId: 'ent-promo-2026-12',
   observedAt: NOW - 2 * HOUR,
   status: 'unknown',
   remainingCents: 600
  }],
  receipts: [{
   receiptId: 'r-indep',
   rideId: 'ride-indep',
   entitlementId: 'ent-promo-2026-12',
   occurredAt: NOW - HOUR,
   inAppCreditCents: 300
  }],
  nowMs: NOW
 });
 assert.equal(unknownWithRide.evidenceStatus, LYFT_EVIDENCE_STATUS.VERIFIED_REDEEMED);
 assert.equal(unknownWithRide.redeemedCents, 300);

 // 3. Post-expiry provider snapshot with remainingCents: 0 and no redeemedCents stays UNVERIFIED (not VERIFIED_REDEEMED).
 const postExpiryZero = reconcileLyftEntitlement({
  entitlement: promoEntitlement({ amountCents: 1000, expiresAt: NOW - 2 * HOUR }),
  directBalance: {
   entitlementId: 'ent-promo-2026-12',
   observedAt: NOW - HOUR,
   remainingCents: 0
  },
  nowMs: NOW
 });
 assert.equal(postExpiryZero.evidenceStatus, LYFT_EVIDENCE_STATUS.UNVERIFIED);
 assert.equal(postExpiryZero.redeemedCents, null);

 // 4. Standalone reconciler deduplicates issuer events by eventId.
 const dupIssuer = reconcileLyftEntitlement({
  entitlement: issuerEntitlement({ amountCents: 1500 }),
  issuerEvents: [
   { eventId: 'ev-dup', entitlementId: 'ent-issuer-2026-12', occurredAt: NOW - HOUR, kind: 'statement_credit', amountCents: 750 },
   { eventId: 'ev-dup', entitlementId: 'ent-issuer-2026-12', occurredAt: NOW - HOUR, kind: 'statement_credit', amountCents: 750 }
  ],
  nowMs: NOW
 });
 assert.equal(dupIssuer.redeemedCents, 750);
 assert.equal(dupIssuer.remainingCents, 750);

 // 5. Stale balance baseline + fresh recent redemption keeps remainder out of verifiedRemainingCents across promo, cash, and issuer.
 const staleBaselineAdapter = createLyftBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  now: () => NOW,
  freshnessWindowMs: 24 * HOUR
 });
 await staleBaselineAdapter.registerEntitlement(OWNER, promoEntitlement({ id: 'p-stale', amountCents: 1000 }));
 await staleBaselineAdapter.registerEntitlement(OWNER, lyftCashEntitlement({ id: 'c-stale', amountCents: 2000 }));
 await staleBaselineAdapter.registerEntitlement(OWNER, issuerEntitlement({ id: 'i-stale', amountCents: 1500 }));
 await staleBaselineAdapter.recordManualConfirmation(OWNER, {
  confirmationId: 'm-p-old', entitlementId: 'p-stale', observedAt: NOW - 48 * HOUR, status: 'partial', remainingCents: 600
 });
 await staleBaselineAdapter.recordManualConfirmation(OWNER, {
  confirmationId: 'm-c-old', entitlementId: 'c-stale', observedAt: NOW - 48 * HOUR, status: 'unused', balanceCents: 1800
 });
 await staleBaselineAdapter.recordManualConfirmation(OWNER, {
  confirmationId: 'm-i-old', entitlementId: 'i-stale', observedAt: NOW - 48 * HOUR, status: 'partial', redeemedCents: 500
 });
 await staleBaselineAdapter.ingestReceipt(OWNER, {
  receiptId: 'r-p-fresh', rideId: 'ride-p-fresh', entitlementId: 'p-stale', occurredAt: NOW - HOUR, inAppCreditCents: 200
 });
 await staleBaselineAdapter.ingestReceipt(OWNER, {
  receiptId: 'r-c-fresh', rideId: 'ride-c-fresh', entitlementId: 'c-stale', occurredAt: NOW - HOUR, lyftCashCents: 300
 });
 await staleBaselineAdapter.ingestIssuerEvent(OWNER, {
  eventId: 'ev-i-fresh', entitlementId: 'i-stale', occurredAt: NOW - HOUR, kind: 'statement_credit', amountCents: 200
 });
 const staleSum = await staleBaselineAdapter.getSummary(OWNER);
 assert.equal(staleSum.totals.inAppPromotionalCredits.verifiedRemainingCents, 0);
 assert.equal(staleSum.totals.inAppPromotionalCredits.likelyRemainingCents, 400);
 assert.equal(staleSum.inAppPromotionalCredits[0].balanceFreshness.state, 'stale');
 assert.equal(staleSum.inAppPromotionalCredits[0].manualFallbackRequired, true);
 assert.equal(staleSum.totals.lyftCash.verifiedRemainingCents, 0);
 assert.equal(staleSum.totals.lyftCash.likelyRemainingCents, 1500);
 assert.equal(staleSum.lyftCash[0].balanceFreshness.state, 'stale');
 assert.equal(staleSum.lyftCash[0].manualFallbackRequired, true);
 assert.equal(staleSum.totals.issuerReimbursements.verifiedRemainingCents, 0);
 assert.equal(staleSum.totals.issuerReimbursements.likelyRemainingCents, 800);
 assert.equal(staleSum.issuerReimbursements[0].balanceFreshness.state, 'stale');
 assert.equal(staleSum.issuerReimbursements[0].manualFallbackRequired, true);

 // 6. Concurrent syncs across different accounts cannot roll back a newer committed balance.
 let releaseSlowRides;
 const slowRidesGate = new Promise(resolve => { releaseSlowRides = resolve; });
 const raceAdapter = createLyftBenefitsAdapter({
  enabled: true,
  authorize: allowOwner,
  now: () => NOW,
  provider: {
   supportsPromotionalBalance: true,
   supportsRideHistory: true,
   async fetchBalances({ accountRef }) {
    if (accountRef === 'acct-slow') {
     return [{ entitlementId: 'ent-promo-2026-12', observedAt: NOW - 5 * HOUR, remainingCents: 1000, redeemedCents: 0 }];
    }
    return [{ entitlementId: 'ent-promo-2026-12', observedAt: NOW - HOUR, remainingCents: 400, redeemedCents: 600 }];
   },
   async fetchRides({ accountRef }) {
    if (accountRef === 'acct-slow') await slowRidesGate;
    return [];
   }
  }
 });
 await raceAdapter.registerEntitlement(OWNER, promoEntitlement());
 const pSlow = raceAdapter.syncDirectProvider(OWNER, { accountRef: 'acct-slow' });
 const pFast = await raceAdapter.syncDirectProvider(OWNER, { accountRef: 'acct-fast' });
 assert.equal(pFast.ok, true);
 releaseSlowRides();
 const rSlow = await pSlow;
 assert.equal(rSlow.ok, true);
 assert.equal(rSlow.staleBalances, 1);
 const raceSum = await raceAdapter.getSummary(OWNER);
 assert.equal(raceSum.inAppPromotionalCredits[0].remainingCents, 400);
 assert.equal(raceSum.inAppPromotionalCredits[0].redeemedCents, 600);

 // 7. Mixed-payment ride tagged to promo ALSO updates unique Lyft Cash wallet (and vice versa).
 const mixedAdapter = createLyftBenefitsAdapter({ enabled: true, authorize: allowOwner, now: () => NOW });
 await mixedAdapter.registerEntitlement(OWNER, promoEntitlement({ id: 'mix-promo', amountCents: 1000 }));
 await mixedAdapter.registerEntitlement(OWNER, lyftCashEntitlement({ id: 'mix-cash', amountCents: 2000 }));
 await mixedAdapter.recordManualConfirmation(OWNER, {
  confirmationId: 'm-mix-cash', entitlementId: 'mix-cash', observedAt: NOW - 2 * HOUR, status: 'unused', balanceCents: 2000
 });
 await mixedAdapter.ingestReceipt(OWNER, {
  receiptId: 'r-mixed-1',
  rideId: 'ride-mixed-1',
  entitlementId: 'mix-promo',
  occurredAt: NOW - HOUR,
  inAppCreditCents: 400,
  lyftCashCents: 700
 });
 await mixedAdapter.ingestReceipt(OWNER, {
  receiptId: 'r-mixed-2',
  rideId: 'ride-mixed-2',
  entitlementId: 'mix-cash',
  occurredAt: NOW - 30 * 60 * 1000,
  inAppCreditCents: 200,
  lyftCashCents: 300
 });
 const mixSum = await mixedAdapter.getSummary(OWNER);
 assert.equal(mixSum.inAppPromotionalCredits[0].redeemedCents, 600);
 assert.equal(mixSum.lyftCash[0].redeemedCents, 1000);
 assert.equal(mixSum.lyftCash[0].remainingCents, 1000);

 // 8. Round-3 regressions: actor snapshotting in sync, future observation rejection, cross-currency ride merge prevention, Cash status:'redeemed', tagged out-of-window ride exclusion, and historical Lyft Cash floor.
 const mutableActor = { id: 'owner-orig', role: 'owner' };
 const seenSyncActors = [];
 const snapActorAdapter = createLyftBenefitsAdapter({
  enabled: true,
  authorize: async ({ actor }) => {
   mutableActor.id = 'owner-mutated';
   return { allowed: actor.id === 'owner-orig' };
  },
  now: () => NOW,
  provider: {
   supportsPromotionalBalance: true,
   supportsRideHistory: true,
   async fetchBalances({ actorId }) {
    seenSyncActors.push(actorId);
    mutableActor.id = 'owner-mutated-2';
    return [];
   },
   async fetchRides({ actorId }) {
    seenSyncActors.push(actorId);
    return [];
   }
  }
 });
 assert.equal((await snapActorAdapter.syncDirectProvider(mutableActor)).ok, true);
 assert.deepEqual(seenSyncActors, ['owner-orig', 'owner-orig']);

 // Future observations rejected in recordManualConfirmation and classifyFreshness (never 'fresh').
 const futureAdapter = createLyftBenefitsAdapter({ enabled: true, authorize: allowOwner, now: () => NOW });
 await futureAdapter.registerEntitlement(OWNER, promoEntitlement());
 assert.equal((await futureAdapter.recordManualConfirmation(OWNER, {
  confirmationId: 'm-2099',
  entitlementId: 'ent-promo-2026-12',
  observedAt: Date.parse('2099-01-01T00:00:00.000Z'),
  status: 'unused',
  remainingCents: 1000
 })).code, 'invalid_input');
 const futureFreshRec = reconcileLyftEntitlement({
  entitlement: promoEntitlement(),
  directBalance: { entitlementId: 'ent-promo-2026-12', observedAt: NOW + 24 * HOUR, remainingCents: 1000 },
  nowMs: NOW
 });
 assert.equal(futureFreshRec.freshness.state, 'future');
 assert.notEqual(futureFreshRec.evidenceStatus, LYFT_EVIDENCE_STATUS.VERIFIED_UNUSED);

 // Cross-currency ride merge (CAD receipt + USD direct ride omitting inAppCreditCents) must NOT transfer CAD cents to USD.
 const crossCurrMerge = reconcileLyftEntitlement({
  entitlement: promoEntitlement({ currency: 'USD', amountCents: 1000 }),
  receipts: [{ receiptId: 'r-cad', rideId: 'ride-xcurr', occurredAt: NOW - HOUR, currency: 'CAD', inAppCreditCents: 700 }],
  directRides: [{ rideId: 'ride-xcurr', occurredAt: NOW - HOUR, currency: 'USD', subtotalCents: 1000 }],
  nowMs: NOW
 });
 assert.equal(crossCurrMerge.evidenceStatus, LYFT_EVIDENCE_STATUS.UNVERIFIED);

 // Cash confirmation with status: 'redeemed' and no monetary fields reconciles as VERIFIED_REDEEMED.
 const cashEntForRed = lyftCashEntitlement({ id: 'ent-cash-2026-12', amountCents: 2000 });
 const cashRedeemedOnly = reconcileLyftEntitlement({
  entitlement: cashEntForRed,
  manualConfirmations: [{
   confirmationId: 'm-cash-red',
   entitlementId: 'ent-cash-2026-12',
   observedAt: NOW - HOUR,
   status: 'redeemed'
  }],
  nowMs: NOW
 });
 assert.equal(cashRedeemedOnly.evidenceStatus, LYFT_EVIDENCE_STATUS.VERIFIED_REDEEMED);
 assert.equal(cashRedeemedOnly.redeemedCents, 2000);
 assert.equal(cashRedeemedOnly.remainingCents, 0);

 // Tagged out-of-window ride (November ride tagged to December promo) does NOT redeem December promo.
 const outOfWinTagged = reconcileLyftEntitlement({
  entitlement: promoEntitlement({ periodStart: Date.parse('2026-12-01T00:00:00.000Z'), expiresAt: Date.parse('2026-12-31T23:59:59.000Z') }),
  receipts: [{
   receiptId: 'r-nov',
   rideId: 'ride-nov',
   entitlementId: 'ent-promo-2026-12',
   occurredAt: Date.parse('2026-11-15T12:00:00.000Z'),
   inAppCreditCents: 1000
  }],
  nowMs: NOW
 });
 assert.equal(outOfWinTagged.evidenceStatus, LYFT_EVIDENCE_STATUS.UNVERIFIED);

 // Newer balance-only Lyft Cash snapshot (1600c) preserves earlier 900c receipt spend as redemption floor without double-subtracting from 1600c balance.
 const cashFloor = reconcileLyftEntitlement({
  entitlement: lyftCashEntitlement({ id: 'ent-cash-2026-12', amountCents: 2500 }),
  receipts: [{
   receiptId: 'r-cash-hist',
   rideId: 'ride-cash-hist',
   entitlementId: 'ent-cash-2026-12',
   occurredAt: NOW - 3 * HOUR,
   lyftCashCents: 900
  }],
  directBalance: {
   entitlementId: 'ent-cash-2026-12',
   observedAt: NOW - HOUR,
   balanceCents: 1600
  },
  nowMs: NOW
 });
 assert.equal(cashFloor.evidenceStatus, LYFT_EVIDENCE_STATUS.VERIFIED_REDEEMED);
 assert.equal(cashFloor.redeemedCents, 900);
 assert.equal(cashFloor.remainingCents, 1600);
});

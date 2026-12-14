import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RECONCILIATION_STATUS,
  CONFIDENCE_LEVEL,
  SOURCE_FRESHNESS,
  DEFAULT_OPTIONS,
  looksLikeRawCardNumber,
  normalizeAccountIdentity,
  normalizeMerchantTokens,
  matchesMerchant,
  resolveBenefitWindow,
  deduplicateTransactions,
  createBenefitsReconciliationEngine
} from '../src/benefits/reconciliation.js';

const FRESH_SOURCES = Object.freeze({
  transactions: Object.freeze({
    available: true,
    syncedAt: '2026-01-20T12:00:00.000Z',
    coverageStart: '2026-01-01T00:00:00.000Z',
    complete: true
  }),
  emailReceipts: Object.freeze({
    available: true,
    syncedAt: '2026-01-20T12:00:00.000Z',
    coverageStart: '2026-01-01T00:00:00.000Z',
    complete: true
  })
});

const ALLOW_ALL = async () => true;
const OWNER_CTX = Object.freeze({ principal: Object.freeze({ id: 'member-owner', role: 'owner' }) });

function createEngine(overrides = {}) {
  return createBenefitsReconciliationEngine({
    enabled: true,
    authorize: ALLOW_ALL,
    now: () => Date.parse('2026-01-20T12:00:00.000Z'),
    ...overrides
  });
}

test('default-off engine refuses execution without calling authorize and validates config strictly', async () => {
  let called = false;
  const disabled = createBenefitsReconciliationEngine({
    authorize() {
      called = true;
      return true;
    }
  });
  assert.equal(disabled.enabled, false);
  const res = await disabled.reconcile({ benefits: [] }, OWNER_CTX);
  assert.equal(called, false);
  assert.equal(res.ok, false);
  assert.equal(res.status, 'unavailable');
  assert.equal(res.reason, 'benefits_reconciliation_disabled');
  assert.equal(res.manualFallbackRequired, true);
  assert.ok(Object.isFrozen(res));
  assert.ok(Object.isFrozen(RECONCILIATION_STATUS));
  assert.ok(Object.isFrozen(DEFAULT_OPTIONS));

  assert.throws(() => createBenefitsReconciliationEngine(null), /Invalid benefits reconciliation configuration/);
  assert.throws(() => createBenefitsReconciliationEngine({ enabled: 'true' }), /enabled must be boolean/);
  assert.throws(() => createBenefitsReconciliationEngine({ enabled: true }), /authorize function required/);
  assert.throws(() => createBenefitsReconciliationEngine({ enabled: false, now: 'bad' }), /now must be a function/);
  assert.throws(() => createBenefitsReconciliationEngine({ enabled: false, staleAfterMs: 0 }), /invalid timing thresholds/);
  assert.throws(() => createBenefitsReconciliationEngine({ enabled: false, creditGraceDays: -1 }), /invalid timing thresholds/);
});

test('authorization denial, thrown errors, and receipt-only scope denial enforce least privilege', async () => {
  const calls = [];
  const deniedEngine = createEngine({
    authorize: async (principal, scope) => {
      calls.push({ principal, scope });
      return { allowed: false };
    }
  });
  const benefit = {
    id: 'streaming-monthly',
    accountId: 'acct-card-1',
    cadence: 'monthly',
    entitlementCents: 2000,
    merchants: ['streamco']
  };
  const denied = await deniedEngine.reconcile(
    { asOf: '2026-01-20T12:00:00.000Z', benefits: [benefit], sources: FRESH_SOURCES },
    OWNER_CTX
  );
  assert.equal(denied.ok, false);
  assert.equal(denied.status, 'unauthorized');
  assert.equal(denied.reason, 'authorization_denied');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].scope.action, 'benefits:reconcile');
  assert.deepEqual(calls[0].scope.accountIds, ['acct-card-1']);

  // Authorizer throwing fails closed without leaking internal error details.
  const errorEngine = createEngine({
    authorize: async () => {
      throw new Error('sensitive-internal-policy-token');
    }
  });
  const errored = await errorEngine.reconcile({ benefits: [benefit] }, OWNER_CTX);
  assert.equal(errored.ok, false);
  assert.equal(errored.status, 'unauthorized');
  assert.equal(errored.reason, 'authorization_error');
  assert.equal(JSON.stringify(errored).includes('sensitive-internal-policy-token'), false);

  // Primary allowed, email receipt read denied or throws -> receipts ignored and marked unauthorized.
  for (const receiptMode of ['deny', 'throw']) {
    const partialEngine = createEngine({
      authorize: async (_principal, scope) => {
        if (scope.action === 'benefits:reconcile') return { allowed: true };
        if (receiptMode === 'throw') throw new Error('mail-scope-failure');
        return false;
      }
    });
    const out = await partialEngine.reconcile(
      {
        asOf: '2026-01-20T12:00:00.000Z',
        benefits: [{ ...benefit, allowsWalletFunding: true }],
        transactions: [],
        receipts: [
          {
            id: 'rcpt-unauth-1',
            merchant: 'StreamCo',
            amountCents: 2000,
            paymentMethod: 'wallet',
            receivedAt: '2026-01-10T10:00:00.000Z'
          }
        ],
        sources: FRESH_SOURCES
      },
      OWNER_CTX
    );
    assert.equal(out.ok, true);
    assert.equal(out.diagnostics.emailReceiptsAuthorized, false);
    assert.equal(out.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
    assert.equal(out.results[0].reason, 'wallet_channel_unverified');
    assert.equal(out.results[0].evidence.walletReceipts.length, 0);
    assert.equal(out.results[0].freshness.emailReceipts.status, SOURCE_FRESHNESS.UNAUTHORIZED);
  }
});

test('full membership reimbursement matches posted charge, statement credit, and corroborating receipt', async () => {
  const engine = createEngine();
  const res = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      accountAliases: { 'card-replaced-2025': 'acct-plat-1' },
      benefits: [
        {
          id: 'annual-membership-clear',
          name: 'Annual Membership Credit',
          accountId: 'acct-plat-1',
          cardLast4: '4321',
          cadence: 'annual',
          entitlementCents: 19900,
          merchants: ['clear', 'clearme'],
          creditDescriptors: ['clear statement credit']
        }
      ],
      transactions: [
        {
          id: 'tx-charge-1',
          type: 'charge',
          status: 'posted',
          accountId: 'card-replaced-2025',
          amountCents: 19900,
          merchant: 'CLEARME.COM MEMBERSHIP',
          postedAt: '2026-01-05T09:00:00.000Z'
        },
        {
          id: 'tx-credit-1',
          type: 'credit',
          status: 'posted',
          accountId: 'acct-plat-1',
          amountCents: 19900,
          merchant: 'Issuer Credit',
          descriptor: 'AMEX CLEAR STATEMENT CREDIT',
          postedAt: '2026-01-09T09:00:00.000Z'
        }
      ],
      receipts: [
        {
          id: 'rcpt-1',
          merchant: 'ClearMe',
          amountCents: 19900,
          paymentMethod: 'card',
          cardLast4: '4321',
          receivedAt: '2026-01-05T09:05:00.000Z'
        }
      ],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );

  assert.equal(res.ok, true);
  const [item] = res.results;
  assert.equal(item.status, RECONCILIATION_STATUS.VERIFIED_REDEEMED);
  assert.equal(item.confidence, CONFIDENCE_LEVEL.HIGH);
  assert.equal(item.reason, 'posted_credit_reimbursed');
  assert.equal(item.redemptionProgress, 'full');
  assert.equal(item.verifiedRedeemedCents, 19900);
  assert.equal(item.remainingCents, 0);
  assert.equal(item.outOfPocketCents, 0);
  assert.equal(item.manualFallbackRequired, false);
  assert.deepEqual(item.evidenceSources, ['card_transactions', 'email_receipts']);
  assert.equal(item.evidence.postedCharges.length, 1);
  assert.equal(item.evidence.postedCredits.length, 1);
  assert.equal(item.evidence.corroboratingReceipts.length, 1);
  assert.equal(item.evidence.corroboratingReceipts[0].linkedChargeId, 'tx-charge-1');
  assert.equal(item.evidence.walletReceipts.length, 0);
});

test('missing and delayed statement credits stay unverified and distinguish grace period vs overdue', async () => {
  const engine = createEngine({ creditGraceDays: 10 });
  const benefit = {
    id: 'digital-ent-monthly',
    accountId: 'acct-plat-1',
    cadence: 'monthly',
    entitlementCents: 2000,
    merchants: ['newsplus']
  };

  // Within 10-day grace window (charge 4 days ago).
  const delayed = await engine.reconcile(
    {
      asOf: '2026-01-14T12:00:00.000Z',
      benefits: [benefit],
      transactions: [
        {
          id: 'tx-c1',
          type: 'charge',
          status: 'posted',
          accountId: 'acct-plat-1',
          amountCents: 2000,
          merchant: 'NEWSPLUS DIGITAL',
          postedAt: '2026-01-10T12:00:00.000Z'
        }
      ],
      sources: {
        transactions: { available: true, syncedAt: '2026-01-14T11:00:00.000Z', complete: true }
      }
    },
    OWNER_CTX
  );
  assert.equal(delayed.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
  assert.equal(delayed.results[0].reason, 'credit_pending_window');
  assert.equal(delayed.results[0].unreimbursedChargeCents, 2000);
  assert.equal(delayed.results[0].remainingCents, null);
  assert.equal(delayed.results[0].manualFallbackRequired, false);

  // Past 10-day grace window (charge 15 days ago).
  const missing = await engine.reconcile(
    {
      asOf: '2026-01-25T12:00:00.000Z',
      benefits: [benefit],
      transactions: [
        {
          id: 'tx-c1',
          type: 'charge',
          status: 'posted',
          accountId: 'acct-plat-1',
          amountCents: 2000,
          merchant: 'NEWSPLUS DIGITAL',
          postedAt: '2026-01-10T12:00:00.000Z'
        }
      ],
      sources: {
        transactions: { available: true, syncedAt: '2026-01-25T11:00:00.000Z', complete: true }
      }
    },
    OWNER_CTX
  );
  assert.equal(missing.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
  assert.equal(missing.results[0].reason, 'missing_statement_credit');
  assert.equal(missing.results[0].manualFallbackRequired, true);
  assert.equal(missing.results[0].remainingCents, null);
});

test('partial statement credits track remaining balance, accumulate multiple credits, handle over-cap and partial-plus-missing', async () => {
  const engine = createEngine({ creditGraceDays: 7 });
  const baseBenefit = {
    id: 'dining-monthly',
    accountId: 'acct-gold-1',
    cadence: 'monthly',
    entitlementCents: 2000,
    merchants: ['bistrobox']
  };

  // Single partial credit ($12 of $20).
  const singlePartial = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [baseBenefit],
      transactions: [
        { id: 'c1', type: 'charge', status: 'posted', accountId: 'acct-gold-1', amountCents: 1200, merchant: 'BistroBox', postedAt: '2026-01-04T10:00:00.000Z' },
        { id: 'cr1', type: 'credit', status: 'posted', accountId: 'acct-gold-1', amountCents: 1200, merchant: 'BistroBox', descriptor: 'Dining Credit', linkedChargeId: 'c1', postedAt: '2026-01-06T10:00:00.000Z' }
      ],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(singlePartial.results[0].status, RECONCILIATION_STATUS.VERIFIED_REDEEMED);
  assert.equal(singlePartial.results[0].reason, 'posted_partial_credit');
  assert.equal(singlePartial.results[0].redemptionProgress, 'partial');
  assert.equal(singlePartial.results[0].verifiedRedeemedCents, 1200);
  assert.equal(singlePartial.results[0].remainingCents, 800);

  // Two partial credits summing to full cap ($12 + $8 = $20) with over-cap second charge ($15).
  const combinedFull = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [baseBenefit],
      transactions: [
        { id: 'c1', type: 'charge', status: 'posted', accountId: 'acct-gold-1', amountCents: 1200, merchant: 'BistroBox', postedAt: '2026-01-04T10:00:00.000Z' },
        { id: 'cr1', type: 'credit', status: 'posted', accountId: 'acct-gold-1', amountCents: 1200, merchant: 'BistroBox', postedAt: '2026-01-06T10:00:00.000Z' },
        { id: 'c2', type: 'charge', status: 'posted', accountId: 'acct-gold-1', amountCents: 1500, merchant: 'BistroBox', postedAt: '2026-01-12T10:00:00.000Z' },
        { id: 'cr2', type: 'credit', status: 'posted', accountId: 'acct-gold-1', amountCents: 800, merchant: 'BistroBox', postedAt: '2026-01-14T10:00:00.000Z' }
      ],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(combinedFull.results[0].status, RECONCILIATION_STATUS.VERIFIED_REDEEMED);
  assert.equal(combinedFull.results[0].redemptionProgress, 'full');
  assert.equal(combinedFull.results[0].verifiedRedeemedCents, 2000);
  assert.equal(combinedFull.results[0].remainingCents, 0);
  assert.equal(combinedFull.results[0].outOfPocketCents, 700);

  // Partial credit + second unreimbursed charge past grace window -> unverified, preserving verifiedRedeemedCents.
  const partialPlusMissing = await engine.reconcile(
    {
      asOf: '2026-01-25T12:00:00.000Z',
      benefits: [baseBenefit],
      transactions: [
        { id: 'c1', type: 'charge', status: 'posted', accountId: 'acct-gold-1', amountCents: 1000, merchant: 'BistroBox', postedAt: '2026-01-04T10:00:00.000Z' },
        { id: 'cr1', type: 'credit', status: 'posted', accountId: 'acct-gold-1', amountCents: 1000, merchant: 'BistroBox', postedAt: '2026-01-06T10:00:00.000Z' },
        { id: 'c2', type: 'charge', status: 'posted', accountId: 'acct-gold-1', amountCents: 1000, merchant: 'BistroBox', postedAt: '2026-01-10T10:00:00.000Z' }
      ],
      sources: { transactions: { available: true, syncedAt: '2026-01-25T10:00:00.000Z', complete: true } }
    },
    OWNER_CTX
  );
  assert.equal(partialPlusMissing.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
  assert.equal(partialPlusMissing.results[0].reason, 'partial_credit_with_missing_credit');
  assert.equal(partialPlusMissing.results[0].verifiedRedeemedCents, 1000);
  assert.equal(partialPlusMissing.results[0].unreimbursedChargeCents, 1000);
  assert.equal(partialPlusMissing.results[0].remainingCents, null);

  // Partial credit + pending charge -> unverified.
  const partialPlusPending = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [baseBenefit],
      transactions: [
        { id: 'c1', type: 'charge', status: 'posted', accountId: 'acct-gold-1', amountCents: 1000, merchant: 'BistroBox', postedAt: '2026-01-04T10:00:00.000Z' },
        { id: 'cr1', type: 'credit', status: 'posted', accountId: 'acct-gold-1', amountCents: 1000, merchant: 'BistroBox', postedAt: '2026-01-06T10:00:00.000Z' },
        { id: 'p2', type: 'charge', status: 'pending', accountId: 'acct-gold-1', amountCents: 1000, merchant: 'BistroBox', authorizedAt: '2026-01-19T10:00:00.000Z' }
      ],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(partialPlusPending.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
  assert.equal(partialPlusPending.results[0].reason, 'partial_credit_with_pending_transaction');
});

test('pending-vs-posted deduplication supports explicit id, auth code with tip change, 1-to-1 heuristic, and idempotent duplicates', async () => {
  const deduped = deduplicateTransactions([
    // Explicit pendingTransactionId link
    { id: 'pend-1', type: 'charge', status: 'pending', accountId: 'acct-1', amountCents: 1500, merchant: 'UBER *TRIP', authorizedAt: '2026-01-05T10:00:00.000Z' },
    { id: 'post-1', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'Uber', postedAt: '2026-01-07T10:00:00.000Z', pendingTransactionId: 'pend-1' },
    // Authorization code match with tip adjustment ($20 pending -> $24 posted)
    { id: 'pend-2', type: 'charge', status: 'pending', accountId: 'acct-1', amountCents: 2000, merchant: 'UBER EATS', authorizationCode: 'AUTH99', authorizedAt: '2026-01-08T10:00:00.000Z' },
    { id: 'post-2', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 2400, merchant: 'Uber Eats', authorizationCode: 'AUTH99', postedAt: '2026-01-10T10:00:00.000Z' },
    // Two identical pending charges but only ONE posted -> 1-to-1 leaves second pending visible
    { id: 'pend-3a', type: 'charge', status: 'pending', accountId: 'acct-1', amountCents: 900, merchant: 'Lyft Ride', authorizedAt: '2026-01-11T10:00:00.000Z' },
    { id: 'pend-3b', type: 'charge', status: 'pending', accountId: 'acct-1', amountCents: 900, merchant: 'Lyft Ride', authorizedAt: '2026-01-11T11:00:00.000Z' },
    { id: 'post-3', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 900, merchant: 'LYFT *RIDE', postedAt: '2026-01-12T10:00:00.000Z' },
    // Exact duplicate posted record (idempotent) + conflicting duplicate ID
    { id: 'post-1', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'Uber', postedAt: '2026-01-07T10:00:00.000Z', pendingTransactionId: 'pend-1' },
    { id: 'post-conflict', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 500, merchant: 'Other Shop', postedAt: '2026-01-10T10:00:00.000Z' },
    { id: 'post-conflict', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 9999, merchant: 'Other Shop', postedAt: '2026-01-10T10:00:00.000Z' },
    // Voided record ignored
    { id: 'void-1', type: 'charge', status: 'voided', accountId: 'acct-1', amountCents: 1500, merchant: 'Uber', authorizedAt: '2026-01-04T10:00:00.000Z' }
  ]);

  assert.equal(deduped.posted.length, 3);
  assert.equal(deduped.pending.length, 1);
  assert.equal(deduped.pending[0].id, 'pend-3b');
  assert.equal(deduped.dedupedPendingLinks.length, 3);
  assert.deepEqual(deduped.dedupedPendingLinks.map(l => l.method), ['pending_transaction_id', 'authorization_code', 'heuristic']);
  assert.deepEqual(deduped.duplicateIds, ['post-1']);
  assert.equal(deduped.ignoredInactive.length, 1);
  assert.equal(deduped.rejected.length, 1);
  assert.equal(deduped.rejected[0].reason, 'duplicate_id_conflict');

  // Unmatched pending transaction yields unverified (never redeemed or unused).
  const engine = createEngine();
  const out = await engine.reconcile(
    {
      asOf: '2026-01-15T12:00:00.000Z',
      benefits: [{ id: 'lyft-monthly', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1000, merchants: ['lyft'] }],
      transactions: [{ id: 'pend-only', type: 'credit', status: 'pending', accountId: 'acct-1', amountCents: 1000, merchant: 'Lyft Credit', authorizedAt: '2026-01-14T10:00:00.000Z' }],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(out.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
  assert.equal(out.results[0].reason, 'pending_transaction_present');
  assert.equal(out.results[0].verifiedRedeemedCents, 0);
});

test('wallet-funded purchases with no card charge use authorized email receipts and never report unused', async () => {
  const engine = createEngine();
  const uberBenefit = {
    id: 'uber-cash-monthly',
    accountId: 'acct-plat-1',
    cadence: 'monthly',
    entitlementCents: 1500,
    merchants: ['uber', 'uber eats'],
    allowsWalletFunding: true
  };

  // Wallet-funded purchase with authorized email receipt and zero card charges.
  const withReceipt = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [uberBenefit],
      transactions: [],
      receipts: [
        {
          id: 'rcpt-uber-wallet',
          merchant: 'Uber Eats',
          amountCents: 1500,
          paymentMethod: 'wallet',
          receivedAt: '2026-01-12T19:30:00.000Z'
        }
      ],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  const item = withReceipt.results[0];
  assert.equal(item.status, RECONCILIATION_STATUS.UNVERIFIED);
  assert.equal(item.confidence, CONFIDENCE_LEVEL.MEDIUM);
  assert.equal(item.reason, 'wallet_funded_receipt_only');
  assert.equal(item.verifiedRedeemedCents, 0);
  assert.equal(item.supplementaryRedeemedCents, 1500);
  assert.equal(item.remainingCents, null);
  assert.equal(item.manualFallbackRequired, true);
  assert.deepEqual(item.evidenceSources, ['email_receipts']);
  assert.equal(item.evidence.walletReceipts.length, 1);

  // Wallet-capable benefit with zero card charges AND zero receipts -> still unverified (never unused!).
  const noActivity = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [uberBenefit],
      transactions: [],
      receipts: [],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(noActivity.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
  assert.equal(noActivity.results[0].reason, 'wallet_channel_unverified');
  assert.equal(noActivity.results[0].remainingCents, null);

  // Split payment receipt ($10 wallet + $8 card charge) corroborates card charge AND captures wallet cents.
  const split = await engine.reconcile(
    {
      asOf: '2026-01-15T12:00:00.000Z',
      benefits: [uberBenefit],
      transactions: [
        { id: 'c-split', type: 'charge', status: 'posted', accountId: 'acct-plat-1', amountCents: 800, merchant: 'UBER EATS', postedAt: '2026-01-12T19:30:00.000Z' }
      ],
      receipts: [
        { id: 'rcpt-split', merchant: 'Uber Eats', amountCents: 1800, walletFundedCents: 1000, paymentMethod: 'split', receivedAt: '2026-01-12T19:30:00.000Z' }
      ],
      sources: { transactions: { available: true, syncedAt: '2026-01-15T10:00:00.000Z', complete: true }, emailReceipts: { available: true, syncedAt: '2026-01-15T10:00:00.000Z', complete: true } }
    },
    OWNER_CTX
  );
  assert.equal(split.results[0].evidence.corroboratingReceipts.length, 1);
  assert.equal(split.results[0].evidence.walletReceipts.length, 1);
  assert.equal(split.results[0].supplementaryRedeemedCents, 1000);
});

test('status taxonomy distinguishes verified_unused, likely_unused, unverified from missing tx alone, provider redeemed, and conflicts', async () => {
  const engine = createEngine();
  const cardOnlyBenefit = {
    id: 'airline-credit',
    accountId: 'acct-plat-1',
    cadence: 'annual',
    entitlementCents: 20000,
    merchants: ['airwayco']
  };

  // 1. Missing card transactions alone (no receipt source, no provider attestation) -> NEVER unused.
  const missingOnly = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [cardOnlyBenefit],
      transactions: [],
      sources: { transactions: FRESH_SOURCES.transactions }
    },
    OWNER_CTX
  );
  assert.equal(missingOnly.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
  assert.equal(missingOnly.results[0].reason, 'missing_transactions_insufficient_for_unused');
  assert.equal(missingOnly.results[0].remainingCents, null);

  // 2. Both fresh/complete card feed AND fresh/complete authorized email receipts empty (card-only) -> likely_unused.
  const likelyUnused = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [cardOnlyBenefit],
      transactions: [],
      receipts: [],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(likelyUnused.results[0].status, RECONCILIATION_STATUS.LIKELY_UNUSED);
  assert.equal(likelyUnused.results[0].confidence, CONFIDENCE_LEVEL.MEDIUM);
  assert.equal(likelyUnused.results[0].remainingCents, 20000);

  // 3. Authoritative fresh provider status = unused with zero conflicting activity -> verified_unused.
  const verifiedUnused = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [cardOnlyBenefit],
      transactions: [],
      providerStatuses: [
        { benefitId: 'airline-credit', accountId: 'acct-plat-1', state: 'unused', authoritative: true, observedAt: '2026-01-20T11:00:00.000Z', windowKey: '2026' }
      ],
      sources: { transactions: FRESH_SOURCES.transactions }
    },
    OWNER_CTX
  );
  assert.equal(verifiedUnused.results[0].status, RECONCILIATION_STATUS.VERIFIED_UNUSED);
  assert.equal(verifiedUnused.results[0].confidence, CONFIDENCE_LEVEL.HIGH);
  assert.equal(verifiedUnused.results[0].remainingCents, 20000);

  // 4. Authoritative fresh provider says unused BUT posted charge/receipt exists -> conflict -> unverified.
  const conflict = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [cardOnlyBenefit],
      transactions: [],
      receipts: [{ id: 'rcpt-air', merchant: 'AirwayCo', amountCents: 5000, paymentMethod: 'card', receivedAt: '2026-01-10T10:00:00.000Z' }],
      providerStatuses: [
        { benefitId: 'airline-credit', accountId: 'acct-plat-1', state: 'unused', authoritative: true, observedAt: '2026-01-20T11:00:00.000Z' }
      ],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(conflict.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
  assert.equal(conflict.results[0].reason, 'conflicting_evidence');
  assert.equal(conflict.results[0].remainingCents, null);

  // 5. Authoritative fresh provider confirms redeemed (e.g., wallet provider ledger).
  const providerRedeemed = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [{ ...cardOnlyBenefit, allowsWalletFunding: true }],
      transactions: [],
      providerStatuses: [
        { benefitId: 'airline-credit', accountId: 'acct-plat-1', state: 'redeemed', authoritative: true, redeemedCents: 0, observedAt: '2026-01-20T11:00:00.000Z' }
      ],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(providerRedeemed.results[0].status, RECONCILIATION_STATUS.VERIFIED_REDEEMED);
  assert.equal(providerRedeemed.results[0].reason, 'authoritative_provider_redeemed');
  assert.equal(providerRedeemed.results[0].verifiedRedeemedCents, 20000);
  assert.equal(providerRedeemed.results[0].remainingCents, 0);

  // 6. Card receipt without matching posted transaction yet -> unverified (receipt_without_posted_transaction).
  const receiptOnly = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [cardOnlyBenefit],
      transactions: [],
      receipts: [{ id: 'rcpt-card-only', merchant: 'AirwayCo', amountCents: 5000, paymentMethod: 'card', receivedAt: '2026-01-19T10:00:00.000Z' }],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(receiptOnly.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
  assert.equal(receiptOnly.results[0].reason, 'receipt_without_posted_transaction');
});

test('monthly and annual window boundaries, anniversary leap years, and cross-boundary delayed credits avoid double-counting', async () => {
  // Monthly leap-year boundary.
  const febLeap = resolveBenefitWindow({ cadence: 'monthly' }, Date.parse('2024-02-29T23:59:59.999Z'));
  assert.equal(febLeap.key, '2024-02');
  assert.equal(febLeap.start, '2024-02-01T00:00:00.000Z');
  assert.equal(febLeap.end, '2024-03-01T00:00:00.000Z');

  // Annual anniversary Feb 29 clamps to Feb 28 in non-leap year 2025.
  const annBefore = resolveBenefitWindow({ cadence: 'annual', anniversaryMonth: 2, anniversaryDay: 29 }, Date.parse('2025-02-27T23:59:59.000Z'));
  assert.equal(annBefore.start, '2024-02-29T00:00:00.000Z');
  assert.equal(annBefore.end, '2025-02-28T00:00:00.000Z');

  const annAfter = resolveBenefitWindow({ cadence: 'annual', anniversaryMonth: 2, anniversaryDay: 29 }, Date.parse('2025-02-28T00:00:00.000Z'));
  assert.equal(annAfter.start, '2025-02-28T00:00:00.000Z');
  assert.equal(annAfter.end, '2026-02-28T00:00:00.000Z');

  assert.equal(resolveBenefitWindow({ cadence: 'weekly' }, Date.now()), null);
  assert.equal(resolveBenefitWindow({ cadence: 'annual', anniversaryMonth: 13, anniversaryDay: 1 }, Date.now()), null);

  // Charge posted Jan 30, delayed statement credit posted Feb 2 -> counted in Jan, NOT double-counted in Feb!
  const engine = createEngine({ creditGraceDays: 14 });
  const benefit = { id: 'monthly-stream', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500, merchants: ['streamco'] };
  const txs = [
    { id: 'c-jan30', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'StreamCo', postedAt: '2026-01-30T15:00:00.000Z' },
    { id: 'cr-feb02', type: 'credit', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'StreamCo', postedAt: '2026-02-02T09:00:00.000Z' }
  ];
  const febSources = {
    transactions: { available: true, syncedAt: '2026-02-05T12:00:00.000Z', coverageStart: '2026-01-01T00:00:00.000Z', complete: true },
    emailReceipts: { available: true, syncedAt: '2026-02-05T12:00:00.000Z', coverageStart: '2026-01-01T00:00:00.000Z', complete: true }
  };

  const janView = await engine.reconcile(
    { asOf: '2026-02-05T12:00:00.000Z', windowDate: '2026-01-31T00:00:00.000Z', benefits: [benefit], transactions: txs, sources: febSources },
    OWNER_CTX
  );
  assert.equal(janView.results[0].status, RECONCILIATION_STATUS.VERIFIED_REDEEMED);
  assert.equal(janView.results[0].reason, 'posted_credit_reimbursed_cross_boundary');
  assert.equal(janView.results[0].evidence.postedCredits[0].crossBoundary, true);

  const febView = await engine.reconcile(
    { asOf: '2026-02-05T12:00:00.000Z', benefits: [benefit], transactions: txs, sources: febSources },
    OWNER_CTX
  );
  assert.equal(febView.results[0].status, RECONCILIATION_STATUS.LIKELY_UNUSED);
  assert.equal(febView.results[0].verifiedRedeemedCents, 0);

  // Same check with explicit linkedChargeId on the Feb 2 credit.
  const febLinked = await engine.reconcile(
    {
      asOf: '2026-02-05T12:00:00.000Z',
      benefits: [benefit],
      transactions: [txs[0], { ...txs[1], linkedChargeId: 'c-jan30' }],
      sources: febSources
    },
    OWNER_CTX
  );
  assert.equal(febLinked.results[0].status, RECONCILIATION_STATUS.LIKELY_UNUSED);
});

test('account isolation, merchant word boundaries, refund netting, and non-double-counting across benefits', async () => {
  assert.equal(matchesMerchant('SCHUBERT BAKERY', ['uber']), false);
  assert.equal(matchesMerchant('UBER *EATS NYC', ['uber']), true);
  assert.deepEqual(normalizeMerchantTokens('  Uber.Com *Eats!  '), ['uber', 'com', 'eats']);
  assert.equal(looksLikeRawCardNumber('4111-1111-1111-1111'), true);
  assert.equal(looksLikeRawCardNumber('acct-plat-1'), false);
  assert.equal(normalizeAccountIdentity('4111111111111111'), null);
  assert.equal(normalizeAccountIdentity('loop-a', { 'loop-a': 'loop-b', 'loop-b': 'loop-a' }), null);

  const engine = createEngine();
  const res = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [
        { id: 'b-card-a', accountId: 'acct-a', cardLast4: '1111', cadence: 'monthly', entitlementCents: 1500, merchants: ['uber'] },
        { id: 'b-card-b', accountId: 'acct-b', cardLast4: '2222', cadence: 'monthly', entitlementCents: 1500, merchants: ['uber'] },
        { id: 'b-refunded', accountId: 'acct-c', cadence: 'monthly', entitlementCents: 2000, merchants: ['hotelco'] }
      ],
      transactions: [
        // Charge & credit strictly on acct-a must never match acct-b.
        { id: 'ca', type: 'charge', status: 'posted', accountId: 'acct-a', amountCents: 1500, merchant: 'Uber', postedAt: '2026-01-05T10:00:00.000Z' },
        { id: 'cra', type: 'credit', status: 'posted', accountId: 'acct-a', amountCents: 1500, merchant: 'Uber', postedAt: '2026-01-06T10:00:00.000Z' },
        // Refunded charge on acct-c does not falsely trigger missing_statement_credit.
        { id: 'cc', type: 'charge', status: 'posted', accountId: 'acct-c', amountCents: 2000, merchant: 'HotelCo', postedAt: '2026-01-02T10:00:00.000Z' },
        { id: 'rc', type: 'refund', status: 'posted', accountId: 'acct-c', amountCents: 2000, merchant: 'HotelCo', postedAt: '2026-01-04T10:00:00.000Z' }
      ],
      receipts: [
        // Receipt with mismatched cardLast4 does not attach to b-card-b.
        { id: 'rcpt-mismatch', merchant: 'Uber', amountCents: 1500, paymentMethod: 'wallet', cardLast4: '9999', receivedAt: '2026-01-08T10:00:00.000Z' }
      ],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );

  assert.equal(res.results[0].status, RECONCILIATION_STATUS.VERIFIED_REDEEMED);
  assert.equal(res.results[1].status, RECONCILIATION_STATUS.LIKELY_UNUSED);
  assert.equal(res.results[2].status, RECONCILIATION_STATUS.LIKELY_UNUSED);
});

test('malformed, stale, future-dated, incomplete, and raw-PAN inputs fail safely without false unused claims', async () => {
  const engine = createEngine({ staleAfterMs: 3600_000 });

  // Top-level malformed inputs.
  assert.equal((await engine.reconcile(null, OWNER_CTX)).status, 'invalid_input');
  assert.equal((await engine.reconcile({ asOf: '2026-02-30', benefits: [] }, OWNER_CTX)).status, 'invalid_input');
  assert.equal((await engine.reconcile({ asOf: '2026-01-20T12:00:00.000Z', windowDate: 'bad', benefits: [] }, OWNER_CTX)).status, 'invalid_input');
  assert.equal((await engine.reconcile({ asOf: '2026-01-20T12:00:00.000Z', benefits: 'not-array' }, OWNER_CTX)).status, 'invalid_input');
  assert.equal((await engine.reconcile({ asOf: '2026-01-20T12:00:00.000Z', benefits: [], transactions: 'bad' }, OWNER_CTX)).status, 'invalid_input');

  // Stale transaction feed -> unverified (stale_source_data).
  const stale = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [{ id: 'b1', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1000, merchants: ['shop'] }],
      sources: {
        transactions: { available: true, syncedAt: '2026-01-18T12:00:00.000Z', complete: true },
        emailReceipts: { available: true, syncedAt: '2026-01-20T11:30:00.000Z', complete: true }
      }
    },
    OWNER_CTX
  );
  assert.equal(stale.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
  assert.equal(stale.results[0].reason, 'stale_source_data');
  assert.equal(stale.results[0].freshness.transactions.status, SOURCE_FRESHNESS.STALE);
  assert.equal(stale.results[0].freshness.isFresh, false);

  // Unavailable source, future-dated syncedAt, invalid coverageStart, malformed benefit/tx/receipt/provider, and duplicate benefit ID.
  const messy = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [
        { id: 'b-valid', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1000, merchants: ['shop'] },
        { id: 'b-valid', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1000, merchants: ['shop'] },
        { id: 'b-pan', accountId: '4111 1111 1111 1111', cadence: 'monthly', entitlementCents: 1000, merchants: ['shop'] },
        { id: 'b-bad-window', accountId: 'acct-1', cadence: 'daily', entitlementCents: 1000, merchants: ['shop'] },
        { id: 'b-no-merchants', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1000, merchants: [] },
        null
      ],
      transactions: [
        null,
        { id: 'bad-pan', type: 'charge', status: 'posted', accountId: '5105105105105100', amountCents: 1000, merchant: 'Shop', postedAt: '2026-01-10T00:00:00.000Z' },
        { id: 'bad-amt', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 12.5, merchant: 'Shop', postedAt: '2026-01-10T00:00:00.000Z' }
      ],
      receipts: [
        null,
        { id: 'r-pan', merchant: 'Shop', amountCents: 1000, accountId: '4111111111111111', receivedAt: '2026-01-10T00:00:00.000Z' },
        { id: 'r-bad-last4', merchant: 'Shop', amountCents: 1000, cardLast4: '12', receivedAt: '2026-01-10T00:00:00.000Z' },
        { id: 'r-bad-wallet', merchant: 'Shop', amountCents: 1000, walletFundedCents: 2000, receivedAt: '2026-01-10T00:00:00.000Z' },
        { id: 'r-cancelled', merchant: 'Shop', amountCents: 1000, status: 'cancelled', receivedAt: '2026-01-10T00:00:00.000Z' }
      ],
      providerStatuses: [
        null,
        { benefitId: 'b-valid', accountId: 'acct-1', state: 'invalid', observedAt: '2026-01-20T11:30:00.000Z' }
      ],
      sources: {
        transactions: { available: true, syncedAt: '2026-01-20T11:45:00.000Z', complete: true },
        emailReceipts: { available: true, syncedAt: '2026-01-20T18:00:00.000Z', complete: true }
      }
    },
    OWNER_CTX
  );
  assert.equal(messy.ok, true);
  // Malformed transaction marks transaction source incomplete -> cannot be likely_unused.
  assert.equal(messy.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
  assert.equal(messy.results[0].freshness.transactions.status, SOURCE_FRESHNESS.INCOMPLETE);
  assert.equal(messy.results[0].freshness.emailReceipts.status, SOURCE_FRESHNESS.INVALID);
  assert.equal(messy.results[1].reason, 'duplicate_benefit_entitlement');
  assert.equal(messy.results[2].reason, 'prohibited_raw_card_number');
  assert.equal(messy.results[3].reason, 'invalid_benefit_window');
  assert.equal(messy.results[4].reason, 'invalid_benefit_definition');
  assert.equal(messy.results[5].reason, 'invalid_benefit_definition');
  assert.equal(messy.diagnostics.rejectedTransactionCount, 3);
  assert.equal(messy.diagnostics.rejectedReceiptCount, 4);
  assert.equal(messy.diagnostics.rejectedProviderStatusCount, 2);
});

test('explicit benefitId routing, linked refunds, stale/non-authoritative provider status, and freshness edge cases', async () => {
  const engine = createEngine({ staleAfterMs: 3600_000, creditGraceDays: 10 });

  // Unavailable transactions source + invalid benefit fields (bad entitlement, grace days, cardLast4, missing account).
  const unavailable = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [
        { id: 'b-unavail', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1000, merchants: ['shop'] },
        { id: 'b-bad-amt', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 0, merchants: ['shop'] },
        { id: 'b-bad-grace', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1000, creditGraceDays: 120, merchants: ['shop'] },
        { id: 'b-bad-last4', accountId: 'acct-1', cardLast4: 'abcd', cadence: 'monthly', entitlementCents: 1000, merchants: ['shop'] },
        { id: 'b-no-acct', cadence: 'monthly', entitlementCents: 1000, merchants: ['shop'] }
      ],
      sources: { transactions: { available: false } }
    },
    OWNER_CTX
  );
  assert.equal(unavailable.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
  assert.equal(unavailable.results[0].reason, 'source_unavailable');
  assert.equal(unavailable.results[1].reason, 'invalid_benefit_definition');
  assert.equal(unavailable.results[2].reason, 'invalid_benefit_definition');
  assert.equal(unavailable.results[3].reason, 'invalid_benefit_definition');
  assert.equal(unavailable.results[4].reason, 'missing_account_identity');

  // Invalid syncedAt, invalid coverageStart, and partial window coverage.
  const badMeta = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [{ id: 'b-meta', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1000, merchants: ['shop'] }],
      sources: {
        transactions: { available: true, syncedAt: 'not-a-date', complete: true },
        emailReceipts: { available: true, syncedAt: '2026-01-20T11:30:00.000Z', coverageStart: 'bad-date', complete: true }
      }
    },
    OWNER_CTX
  );
  assert.equal(badMeta.results[0].freshness.transactions.status, SOURCE_FRESHNESS.INVALID);
  assert.equal(badMeta.results[0].freshness.emailReceipts.status, SOURCE_FRESHNESS.INVALID);

  const lateCoverage = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [{ id: 'b-cov', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1000, merchants: ['shop'] }],
      sources: {
        transactions: { available: true, syncedAt: '2026-01-20T11:30:00.000Z', coverageStart: '2026-01-10T00:00:00.000Z', complete: true }
      }
    },
    OWNER_CTX
  );
  assert.equal(lateCoverage.results[0].freshness.transactions.status, SOURCE_FRESHNESS.INCOMPLETE);
  assert.equal(lateCoverage.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);

  // Explicit benefitId routing, same-timestamp deterministic sort, linkedChargeId refund, duplicate receipt,
  // partial credit within grace window, provider partial redemption, and stale/non-authoritative provider status.
  const complex = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [
        { id: 'b-explicit', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500, merchants: ['sharedmart'], creditDescriptors: ['special-promo'] },
        { id: 'b-partial-grace', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 2000, merchants: ['coffeeshop'] },
        { id: 'b-provider-partial', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500, merchants: ['rideshare'], allowsWalletFunding: true },
        { id: 'b-provider-stale', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500, merchants: ['stalevendor'] }
      ],
      transactions: [
        // Same timestamp ties sorted by id; explicit benefitId routes to b-explicit; credit matches via merchants fallback.
        { id: 'tx-b', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'SharedMart', benefitId: 'b-explicit', postedAt: '2026-01-15T10:00:00.000Z' },
        { id: 'tx-a', type: 'credit', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'SharedMart', descriptor: 'Statement Adjustment', postedAt: '2026-01-15T10:00:00.000Z' },
        // Linked refund cancels extra charge on b-explicit.
        { id: 'tx-extra', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 500, merchant: 'SharedMart', benefitId: 'b-explicit', postedAt: '2026-01-16T10:00:00.000Z' },
        { id: 'tx-refund', type: 'refund', status: 'posted', accountId: 'acct-1', amountCents: 500, merchant: 'SharedMart', linkedChargeId: 'tx-extra', postedAt: '2026-01-17T10:00:00.000Z' },
        // Partial credit + recent charge within grace window.
        { id: 'tx-cof-1', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 1000, merchant: 'CoffeeShop', postedAt: '2026-01-12T10:00:00.000Z' },
        { id: 'tx-cof-cr1', type: 'credit', status: 'posted', accountId: 'acct-1', amountCents: 1000, merchant: 'CoffeeShop', postedAt: '2026-01-13T10:00:00.000Z' },
        { id: 'tx-cof-2', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 1000, merchant: 'CoffeeShop', postedAt: '2026-01-18T10:00:00.000Z' }
      ],
      receipts: [
        { id: 'rcpt-dup', merchant: 'SharedMart', amountCents: 1500, paymentMethod: 'card', benefitId: 'b-explicit', receivedAt: '2026-01-15T10:05:00.000Z' },
        { id: 'rcpt-dup', merchant: 'SharedMart', amountCents: 1500, paymentMethod: 'card', benefitId: 'b-explicit', receivedAt: '2026-01-15T10:05:00.000Z' }
      ],
      providerStatuses: [
        { benefitId: 'b-provider-partial', accountId: 'acct-1', state: 'partial', authoritative: true, redeemedCents: 600, observedAt: '2026-01-20T11:30:00.000Z' },
        // Older observation ignored when newer arrives; stale/future observation never treated as authoritative fresh.
        { benefitId: 'b-provider-stale', accountId: 'acct-1', state: 'unused', authoritative: true, observedAt: '2026-01-10T10:00:00.000Z' },
        { benefitId: 'b-provider-stale', accountId: 'acct-1', state: 'unused', authoritative: true, observedAt: '2026-01-15T10:00:00.000Z' }
      ],
      sources: {
        transactions: { available: true, syncedAt: '2026-01-20T11:45:00.000Z', complete: true },
        emailReceipts: { available: true, syncedAt: '2026-01-20T11:45:00.000Z', complete: true }
      }
    },
    OWNER_CTX
  );

  assert.equal(complex.results[0].status, RECONCILIATION_STATUS.VERIFIED_REDEEMED);
  assert.equal(complex.results[0].evidence.corroboratingReceipts.length, 1);
  assert.equal(complex.results[0].outOfPocketCents, 0);
  assert.equal(complex.results[1].status, RECONCILIATION_STATUS.UNVERIFIED);
  assert.equal(complex.results[1].reason, 'partial_credit_pending_window');
  assert.equal(complex.results[1].verifiedRedeemedCents, 1000);
  assert.equal(complex.results[2].status, RECONCILIATION_STATUS.VERIFIED_REDEEMED);
  assert.equal(complex.results[2].redemptionProgress, 'partial');
  assert.equal(complex.results[2].verifiedRedeemedCents, 600);
  assert.equal(complex.results[2].remainingCents, 900);
  // Stale provider status does not grant verified_unused (falls back to likely_unused since both card & receipt feeds are fresh/empty).
  assert.equal(complex.results[3].status, RECONCILIATION_STATUS.LIKELY_UNUSED);
  assert.equal(complex.results[3].freshness.providerStatus.status, SOURCE_FRESHNESS.STALE);
});

test('concurrent reconciliations remain isolated, deterministic, and deeply frozen', async () => {
  const engine = createEngine({
    authorize: async (principal, scope) => {
      await Promise.resolve();
      return principal?.id === 'owner-a' || (principal?.id === 'owner-b' && scope.action === 'benefits:reconcile');
    }
  });

  const [resA, resB, resDenied] = await Promise.all([
    engine.reconcile(
      {
        asOf: '2026-01-20T12:00:00.000Z',
        benefits: [{ id: 'b-a', accountId: 'acct-a', cadence: 'monthly', entitlementCents: 1000, merchants: ['alpha'] }],
        transactions: [{ id: 'cr-a', type: 'credit', status: 'posted', accountId: 'acct-a', amountCents: 1000, merchant: 'Alpha', postedAt: '2026-01-10T00:00:00.000Z' }],
        sources: FRESH_SOURCES
      },
      { principal: { id: 'owner-a' } }
    ),
    engine.reconcile(
      {
        asOf: '2026-01-20T12:00:00.000Z',
        benefits: [{ id: 'b-b', accountId: 'acct-b', cadence: 'monthly', entitlementCents: 1000, merchants: ['beta'] }],
        transactions: [],
        receipts: [{ id: 'r-b', merchant: 'Beta', amountCents: 1000, paymentMethod: 'wallet', receivedAt: '2026-01-10T00:00:00.000Z' }],
        sources: FRESH_SOURCES
      },
      { principal: { id: 'owner-b' } }
    ),
    engine.reconcile(
      {
        asOf: '2026-01-20T12:00:00.000Z',
        benefits: [{ id: 'b-c', accountId: 'acct-c', cadence: 'monthly', entitlementCents: 1000, merchants: ['gamma'] }],
        sources: FRESH_SOURCES
      },
      { principal: { id: 'unauthorized-member' } }
    )
  ]);

  assert.equal(resA.ok, true);
  assert.equal(resA.results[0].status, RECONCILIATION_STATUS.VERIFIED_REDEEMED);
  assert.equal(resB.ok, true);
  assert.equal(resB.diagnostics.emailReceiptsAuthorized, false);
  assert.equal(resB.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
  assert.equal(resDenied.ok, false);
  assert.equal(resDenied.status, 'unauthorized');
  assert.throws(() => {
    resA.results[0].status = 'tampered';
  }, TypeError);
});

function freshSources(syncedAt, coverageStart = '2026-01-01T00:00:00.000Z') {
  return {
    transactions: { available: true, syncedAt, coverageStart, complete: true },
    emailReceipts: { available: true, syncedAt, coverageStart, complete: true }
  };
}

test('out-of-range numeric timestamps fail cleanly without throwing RangeError', async () => {
  const engine = createEngine();
  const benefit = {
    id: 'b-ts',
    accountId: 'acct-1',
    cadence: 'monthly',
    entitlementCents: 1500,
    merchants: ['streamco']
  };

  for (const badTs of [1e100, -1e100, 8_640_000_000_000_001, -8_640_000_000_000_001]) {
    const asOfRes = await engine.reconcile({ asOf: badTs, benefits: [benefit] }, OWNER_CTX);
    assert.equal(asOfRes.ok, false);
    assert.equal(asOfRes.status, 'invalid_input');

    const winRes = await engine.reconcile(
      { asOf: '2026-01-20T12:00:00.000Z', windowDate: badTs, benefits: [benefit] },
      OWNER_CTX
    );
    assert.equal(winRes.ok, false);
    assert.equal(winRes.status, 'invalid_input');
  }

  const deduped = deduplicateTransactions([
    { id: 'tx-huge', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'StreamCo', postedAt: 1e100 }
  ]);
  assert.equal(deduped.posted.length, 0);
  assert.equal(deduped.rejected.length, 1);
  assert.equal(deduped.rejected[0].reason, 'malformed_transaction');

  const recRes = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [benefit],
      transactions: [
        { id: 'tx-huge', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'StreamCo', postedAt: 1e100 }
      ],
      receipts: [
        { id: 'r-huge', merchant: 'StreamCo', amountCents: 1500, receivedAt: 1e100 }
      ],
      providerStatuses: [
        { benefitId: 'b-ts', accountId: 'acct-1', state: 'unused', authoritative: true, observedAt: 1e100 }
      ],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(recRes.ok, true);
  assert.equal(recRes.diagnostics.rejectedTransactionCount, 1);
  assert.equal(recRes.diagnostics.rejectedReceiptCount, 1);
  assert.equal(recRes.diagnostics.rejectedProviderStatusCount, 1);

  assert.equal(resolveBenefitWindow({ cadence: 'monthly' }, 8_640_000_000_000_001), null);
  assert.equal(resolveBenefitWindow({ cadence: 'monthly' }, 8_640_000_000_000_000), null);
});

test('duplicate transaction and receipt IDs with differing matching fields are rejected as conflicts', async () => {
  const base = {
    id: 'tx-dup-1',
    type: 'charge',
    status: 'posted',
    accountId: 'acct-1',
    amountCents: 1500,
    merchant: 'StreamCo',
    descriptor: 'STREAMCO MONTHLY',
    benefitId: 'b-1',
    pendingTransactionId: 'p-1',
    authorizationCode: 'AUTH1',
    linkedChargeId: null,
    postedAt: '2026-01-10T10:00:00.000Z'
  };

  const identical = deduplicateTransactions([base, { ...base }]);
  assert.equal(identical.posted.length, 1);
  assert.deepEqual(identical.duplicateIds, ['tx-dup-1']);
  assert.equal(identical.rejected.length, 0);

  for (const override of [
    { merchant: 'OtherMerchant' },
    { descriptor: 'OTHER DESC' },
    { benefitId: 'b-2' },
    { pendingTransactionId: 'p-2' },
    { authorizationCode: 'AUTH2' },
    { linkedChargeId: 'c-99' }
  ]) {
    const out = deduplicateTransactions([base, { ...base, ...override }]);
    assert.equal(out.posted.length, 0);
    assert.equal(out.duplicateIds.length, 0);
    assert.equal(out.rejected.length, 1);
    assert.equal(out.rejected[0].id, 'tx-dup-1');
    assert.equal(out.rejected[0].reason, 'duplicate_id_conflict');
  }

  const engine = createEngine();
  const benefit = { id: 'b-rcpt', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 2000, merchants: ['rideapp'] };

  const txConflict = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [{ id: 'b-1', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500, merchants: ['streamco'] }],
      transactions: [
        { id: 'tx-c', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'Unrelated', postedAt: '2026-01-10T10:00:00.000Z' },
        { id: 'tx-c', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'StreamCo', postedAt: '2026-01-10T10:00:00.000Z' }
      ],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(txConflict.diagnostics.rejectedTransactionCount, 1);
  assert.equal(txConflict.results[0].freshness.transactions.status, SOURCE_FRESHNESS.INCOMPLETE);
  assert.equal(txConflict.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);

  const exactReceipt = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [benefit],
      transactions: [],
      receipts: [
        { id: 'r-1', merchant: 'OtherShop', amountCents: 2000, paymentMethod: 'card', receivedAt: '2026-01-10T10:00:00.000Z' },
        { id: 'r-1', merchant: 'OtherShop', amountCents: 2000, paymentMethod: 'card', receivedAt: '2026-01-10T10:00:00.000Z' }
      ],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(exactReceipt.diagnostics.rejectedReceiptCount, 0);
  assert.equal(exactReceipt.results[0].freshness.emailReceipts.status, SOURCE_FRESHNESS.FRESH);
  assert.equal(exactReceipt.results[0].status, RECONCILIATION_STATUS.LIKELY_UNUSED);

  const conflictReceipt = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [benefit],
      transactions: [],
      receipts: [
        { id: 'r-1', merchant: 'OtherShop', amountCents: 2000, paymentMethod: 'card', receivedAt: '2026-01-10T10:00:00.000Z' },
        { id: 'r-1', merchant: 'RideApp', amountCents: 2000, paymentMethod: 'wallet', receivedAt: '2026-01-10T10:00:00.000Z' }
      ],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(conflictReceipt.diagnostics.rejectedReceiptCount, 1);
  assert.equal(conflictReceipt.results[0].freshness.emailReceipts.status, SOURCE_FRESHNESS.INCOMPLETE);
  assert.equal(conflictReceipt.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
});

test('conflicting transaction IDs are quarantined before settlement matching regardless of input order', () => {
  const pending = {
    id: 'pending-conflict', type: 'charge', status: 'pending', accountId: 'acct-1',
    amountCents: 1500, merchant: 'StreamCo', authorizedAt: '2026-01-05T10:00:00.000Z'
  };
  const posted = {
    ...pending, id: 'posted-conflict', status: 'posted',
    pendingTransactionId: pending.id, postedAt: '2026-01-06T10:00:00.000Z'
  };
  for (const conflicted of [pending, posted]) {
    const other = conflicted === pending ? posted : pending;
    const changed = { ...conflicted, amountCents: 500 };
    for (const copies of [
      [conflicted, changed, { ...conflicted }],
      [changed, conflicted, { ...changed }]
    ]) {
      const result = deduplicateTransactions([other, ...copies]);
      assert.deepEqual(result.dedupedPendingLinks, []);
      assert.deepEqual(result.duplicateIds, []);
      assert.equal(result.rejected.length, 1);
      assert.equal(result.rejected[0].reason, 'duplicate_id_conflict');
      assert.deepEqual(result.posted.map(tx => tx.id), conflicted === pending ? [posted.id] : []);
      assert.deepEqual(result.pending.map(tx => tx.id), conflicted === pending ? [] : [pending.id]);
    }
  }
  const statusConflict = deduplicateTransactions([pending, { ...posted, id: pending.id }]);
  assert.deepEqual(statusConflict.posted, []);
  assert.deepEqual(statusConflict.pending, []);
});

test('conflicting credits contribute no verified value and require scoped manual review in either order', async () => {
  const engine = createEngine();
  const benefit = {
    id: 'b-conflict', accountId: 'acct-1', cadence: 'monthly',
    entitlementCents: 1500, merchants: ['StreamCo']
  };
  const credit = {
    id: 'credit-conflict', type: 'credit', status: 'posted', accountId: 'acct-1',
    amountCents: 1500, merchant: 'StreamCo', benefitId: benefit.id,
    postedAt: '2026-01-06T10:00:00.000Z'
  };
  const independentBenefit = { ...benefit, id: 'b-independent', accountId: 'acct-2' };
  const independentCredit = { ...credit, id: 'credit-independent', accountId: 'acct-2', benefitId: independentBenefit.id };
  const otherBenefit = { ...benefit, id: 'b-other', merchants: ['Other Shop'] };
  const otherCredit = { ...credit, id: 'credit-other', merchant: 'Other Shop', benefitId: otherBenefit.id };
  for (const changed of [
    { ...credit, amountCents: 500 },
    { ...credit, accountId: 'acct-2', benefitId: independentBenefit.id }
  ]) {
    const affectedBenefits = [benefit.id, changed.benefitId];
    let previous;
    for (const copies of [
      [credit, changed, { ...credit }],
      [changed, credit, { ...changed }]
    ]) {
      const output = await engine.reconcile({
        benefits: [benefit, independentBenefit, otherBenefit],
        transactions: [...copies, independentCredit, otherCredit],
        providerStatuses: [{
          benefitId: benefit.id, accountId: benefit.accountId, state: 'unused',
          authoritative: true, observedAt: '2026-01-20T11:00:00.000Z'
        }],
        sources: FRESH_SOURCES
      }, OWNER_CTX);
      assert.equal(output.diagnostics.rejectedTransactionCount, 1);
      for (const result of output.results) {
        assert.equal(result.evidence.postedCredits.some(c => c.id === credit.id), false);
        if (affectedBenefits.includes(result.benefitId)) {
          assert.equal(result.status, RECONCILIATION_STATUS.UNVERIFIED);
          assert.equal(result.reason, 'conflicting_evidence');
          assert.equal(result.remainingCents, null);
          assert.equal(result.manualFallbackRequired, true);
        } else {
          assert.equal(result.status, RECONCILIATION_STATUS.VERIFIED_REDEEMED);
          assert.equal(result.remainingCents, 0);
          assert.equal(result.manualFallbackRequired, false);
        }
        assert.equal(result.verifiedRedeemedCents, result.benefitId === benefit.id ? 0 : 1500);
      }
      if (previous) assert.deepEqual(output.results, previous);
      previous = output.results;
    }
  }
});

test('unresolved linked refunds require manual review at full and partial reimbursement caps', async () => {
  const engine = createEngine();
  const benefit = {
    id: 'b-refund', accountId: 'acct-1', cadence: 'monthly',
    entitlementCents: 1500, merchants: ['StreamCo']
  };
  const charge = {
    id: 'charge-refund', type: 'charge', status: 'posted', accountId: 'acct-1',
    amountCents: 1500, merchant: 'StreamCo', postedAt: '2026-01-05T10:00:00.000Z'
  };
  const credit = {
    ...charge, id: 'credit-refund', type: 'credit', linkedChargeId: charge.id,
    postedAt: '2026-01-06T10:00:00.000Z'
  };
  const refund = {
    ...charge, id: 'refund-unresolved', type: 'refund', amountCents: 2000,
    linkedChargeId: charge.id, postedAt: '2026-01-07T10:00:00.000Z'
  };
  for (const amountCents of [500, 1500]) {
    const output = await engine.reconcile({
      benefits: [benefit],
      transactions: [charge, { ...credit, amountCents }, refund],
      sources: FRESH_SOURCES
    }, OWNER_CTX);
    const result = output.results[0];
    assert.equal(result.status, RECONCILIATION_STATUS.UNVERIFIED);
    assert.equal(result.reason, 'conflicting_evidence');
    assert.equal(result.verifiedRedeemedCents, amountCents);
    assert.equal(result.remainingCents, null);
    assert.equal(result.manualFallbackRequired, true);
    assert.equal(result.redemptionProgress, amountCents === 1500 ? 'full' : 'partial');
    assert.deepEqual(result.evidence.postedCredits.map(c => [c.id, c.allocatedCents]), [[credit.id, amountCents]]);
  }
  const clean = await engine.reconcile({
    benefits: [benefit], transactions: [charge, credit], sources: FRESH_SOURCES
  }, OWNER_CTX);
  assert.equal(clean.results[0].status, RECONCILIATION_STATUS.VERIFIED_REDEEMED);
  assert.equal(clean.results[0].verifiedRedeemedCents, 1500);
  assert.equal(clean.results[0].remainingCents, 0);
  assert.equal(clean.results[0].manualFallbackRequired, false);
});

test('quarantined charges and linked credits or refunds cannot validate a full reimbursement', async () => {
  const engine = createEngine();
  const benefit = {
    id: 'b-linked-conflict', accountId: 'acct-1', cadence: 'monthly',
    entitlementCents: 1500, merchants: ['StreamCo']
  };
  const charge = {
    id: 'charge-linked-conflict', type: 'charge', status: 'posted', accountId: benefit.accountId,
    amountCents: 1500, merchant: 'StreamCo', postedAt: '2026-01-05T10:00:00.000Z'
  };
  const cleanCredit = {
    ...charge, id: 'credit-clean', type: 'credit', benefitId: benefit.id,
    postedAt: '2026-01-06T10:00:00.000Z'
  };
  for (const type of ['charge', 'credit', 'refund']) {
    const conflicted = type === 'charge' ? charge : {
      ...charge, id: 'linked-conflict', type, merchant: 'Other Shop', linkedChargeId: charge.id,
      postedAt: '2026-01-07T10:00:00.000Z'
    };
    const output = await engine.reconcile({
      benefits: [benefit],
      transactions: [
        ...(type === 'charge' ? [] : [charge]),
        cleanCredit, conflicted, { ...conflicted, amountCents: 500 }
      ],
      sources: FRESH_SOURCES
    }, OWNER_CTX);
    const result = output.results[0];
    assert.equal(result.status, RECONCILIATION_STATUS.UNVERIFIED);
    assert.equal(result.reason, 'conflicting_evidence');
    assert.equal(result.remainingCents, null);
    assert.equal(result.manualFallbackRequired, true);
    assert.equal(result.verifiedRedeemedCents, 1500);
    assert.deepEqual(result.evidence.postedCredits.map(c => c.id), [cleanCredit.id]);
    assert.deepEqual(result.evidence.postedCharges.map(c => [c.id, c.netAmountCents]),
      type === 'charge' ? [] : [[charge.id, 1500]]);
  }
});

test('rejected same-ID variants quarantine otherwise valid credits in either order', async () => {
  const benefit = { id: 'b-review', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500, merchants: ['StreamCo'] };
  const credit = { id: 'credit-review', accountId: benefit.accountId, type: 'credit', status: 'posted', amountCents: 1500, merchant: 'StreamCo', postedAt: '2026-01-06T10:00:00Z' };
  for (const invalid of [{ ...credit, postedAt: '2026-02-01T10:00:00Z' }, { ...credit, amountCents: -1 }]) {
    for (const transactions of [[credit, invalid], [invalid, credit]]) {
      const output = await createEngine().reconcile({ benefits: [benefit], transactions, sources: FRESH_SOURCES }, OWNER_CTX);
      assert.equal(output.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
      assert.equal(output.results[0].reason, 'conflicting_evidence');
      assert.equal(output.results[0].verifiedRedeemedCents, 0);
      assert.equal(output.results[0].remainingCents, null);
      assert.equal(output.results[0].manualFallbackRequired, true);
      assert.deepEqual(output.results[0].evidence.postedCredits, []);
      assert.equal(output.diagnostics.rejectedTransactionCount, 1);
    }
  }
});

test('resolved linked ownership and windows isolate disputed credits and refunds', async () => {
  const benefits = [
    { id: 'a-review', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500, merchants: ['Other Shop'] },
    { id: 'b-review', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500, merchants: ['StreamCo'] }
  ];
  const charge = { id: 'charge-review', accountId: 'acct-1', type: 'charge', status: 'posted', amountCents: 1500, merchant: 'StreamCo', postedAt: '2026-01-05T10:00:00Z' };
  const credit = { ...charge, id: 'credit-review', type: 'credit', benefitId: benefits[0].id, linkedChargeId: charge.id, postedAt: '2026-01-06T10:00:00Z' };
  const otherCredit = { ...credit, id: 'credit-other', benefitId: benefits[1].id, linkedChargeId: undefined };
  for (const type of ['credit', 'refund']) {
    const disputed = { ...credit, id: 'disputed-review', type, benefitId: undefined, merchant: 'StreamCo', postedAt: '2026-01-07T10:00:00Z' };
    const output = await createEngine().reconcile({
      benefits, transactions: [charge, credit, otherCredit, disputed, { ...disputed, amountCents: 500 }], sources: FRESH_SOURCES
    }, OWNER_CTX);
    assert.equal(output.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
    assert.equal(output.results[0].reason, 'conflicting_evidence');
    assert.equal(output.results[0].verifiedRedeemedCents, 1500);
    assert.equal(output.results[1].status, RECONCILIATION_STATUS.VERIFIED_REDEEMED);
    assert.equal(output.results[1].manualFallbackRequired, false);

    const contradictory = { ...disputed, benefitId: benefits[1].id };
    const conflict = await createEngine().reconcile({
      benefits, transactions: [charge, credit, otherCredit, contradictory, { ...contradictory, amountCents: 500 }]
    }, OWNER_CTX);
    assert.ok(conflict.results.every(r => r.status === RECONCILIATION_STATUS.UNVERIFIED && r.reason === 'conflicting_evidence'));

    const nextCharge = { ...charge, id: 'charge-next', postedAt: '2026-02-02T10:00:00Z' };
    const nextCredit = { ...disputed, linkedChargeId: nextCharge.id, benefitId: benefits[0].id, postedAt: '2026-02-03T10:00:00Z' };
    const historical = await createEngine().reconcile({
      asOf: '2026-02-10T12:00:00Z', windowDate: '2026-01-15T00:00:00Z',
      benefits: [benefits[0]], transactions: [charge, credit, nextCharge, nextCredit, { ...nextCredit, amountCents: 500 }]
    }, OWNER_CTX);
    assert.equal(historical.results[0].status, RECONCILIATION_STATUS.VERIFIED_REDEEMED);
    assert.equal(historical.results[0].verifiedRedeemedCents, 1500);
    assert.equal(historical.results[0].manualFallbackRequired, false);
    const disputedNextCharge = await createEngine().reconcile({
      asOf: '2026-02-10T12:00:00Z', windowDate: '2026-01-15T00:00:00Z',
      benefits: [benefits[0]], transactions: [charge, credit, nextCharge, { ...nextCharge, amountCents: 500 }, nextCredit]
    }, OWNER_CTX);
    assert.equal(disputedNextCharge.results[0].status, RECONCILIATION_STATUS.VERIFIED_REDEEMED);
    assert.equal(disputedNextCharge.results[0].manualFallbackRequired, false);
  }
});

test('quarantined charges preserve ambiguity for unlinked refunds and adjacent-window credits', async () => {
  const benefits = ['a-review', 'b-review'].map(id => ({
    id, accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500, merchants: ['StreamCo']
  }));
  const charge = { id: 'charge-review', accountId: 'acct-1', type: 'charge', status: 'posted', amountCents: 1500, merchant: 'StreamCo', benefitId: benefits[0].id, postedAt: '2026-01-05T10:00:00Z' };
  const other = { ...charge, id: 'charge-other', benefitId: benefits[1].id };
  const refund = { ...charge, id: 'refund-review', type: 'refund', benefitId: undefined, postedAt: '2026-01-07T10:00:00Z' };
  const output = await createEngine().reconcile({
    benefits, transactions: [charge, { ...charge, amountCents: 500 }, other, refund], sources: FRESH_SOURCES,
    providerStatuses: [{ benefitId: benefits[1].id, accountId: 'acct-1', state: 'unused', authoritative: true, observedAt: '2026-01-20T11:00:00Z' }]
  }, OWNER_CTX);
  assert.equal(output.results[1].status, RECONCILIATION_STATUS.UNVERIFIED);
  assert.equal(output.results[1].reason, 'conflicting_evidence');
  assert.deepEqual(output.results[1].evidence.postedCharges.map(c => c.netAmountCents), [1500]);

  for (const windowDate of ['2026-01-15T00:00:00Z', '2026-02-15T00:00:00Z']) {
    const prior = { ...charge, benefitId: undefined, postedAt: '2026-01-30T10:00:00Z' };
    const credit = { ...refund, id: 'credit-review', type: 'credit', postedAt: '2026-02-02T10:00:00Z' };
    const result = await createEngine().reconcile({
      asOf: '2026-02-15T12:00:00Z', windowDate, benefits: [benefits[0]],
      transactions: [prior, { ...prior, amountCents: 500 }, credit]
    }, OWNER_CTX);
    assert.equal(result.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
    assert.equal(result.results[0].verifiedRedeemedCents, 0);
    assert.equal(result.results[0].remainingCents, null);
    assert.equal(result.results[0].manualFallbackRequired, true);
  }
});

test('quarantine preserves pending associations without consuming a different pending charge', async () => {
  const benefit = { id: 'b-review', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500, merchants: ['StreamCo'] };
  const pending = { id: 'pending-review', type: 'charge', status: 'pending', accountId: 'acct-1', amountCents: 1500, merchant: 'StreamCo', authorizedAt: '2026-01-05T10:00:00Z' };
  const posted = { ...pending, id: 'posted-review', status: 'posted', merchant: 'Other Shop', pendingTransactionId: pending.id, postedAt: '2026-01-06T10:00:00Z' };
  const credit = { ...posted, id: 'credit-review', type: 'credit', benefitId: benefit.id, pendingTransactionId: undefined };
  for (const conflicted of [pending, posted]) {
    const other = conflicted === pending ? posted : pending;
    const result = await createEngine().reconcile({
      benefits: [benefit], transactions: [other, conflicted, { ...conflicted, amountCents: 500 }, credit], sources: FRESH_SOURCES
    }, OWNER_CTX);
    assert.equal(result.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
    assert.equal(result.results[0].reason, 'conflicting_evidence');
    assert.equal(result.results[0].manualFallbackRequired, true);
    assert.equal(result.results[0].verifiedRedeemedCents, 1500);
  }
  for (const authorizationCode of [undefined, 'AUTH-REVIEW']) {
    const linked = { ...posted, merchant: 'StreamCo', authorizationCode };
    const deduped = deduplicateTransactions([
      pending, { ...pending, amountCents: 500 }, linked,
      { ...pending, id: 'pending-other', authorizationCode }
    ]);
    assert.deepEqual(deduped.dedupedPendingLinks, []);
    assert.deepEqual(deduped.pending.map(p => p.id), ['pending-other']);
  }
});

test('linked conflict indexing handles collection limits and ignores non-charge link targets', { timeout: 10000 }, async () => {
  const benefits = Array.from({ length: DEFAULT_OPTIONS.maxBenefits }, (_, i) => ({
    id: `benefit-${i}`, accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500,
    merchants: [i === 0 ? 'StreamCo' : `Other Shop ${i}`]
  }));
  const transactions = Array.from({ length: DEFAULT_OPTIONS.maxTransactions }, (_, i) => ({
    id: i < 2500 ? 'disputed-charge' : 'disputed-credit',
    type: i < 2500 ? 'charge' : 'credit', status: 'posted', accountId: 'acct-1',
    amountCents: i + 1, merchant: i < 2500 ? 'StreamCo' : 'Unrelated',
    linkedChargeId: i < 2500 ? undefined : 'disputed-charge', postedAt: '2026-01-05T10:00:00Z'
  }));
  const result = await createEngine().reconcile({ benefits, transactions }, OWNER_CTX);
  assert.equal(result.results.length, DEFAULT_OPTIONS.maxBenefits);
  assert.equal(result.results[0].reason, 'conflicting_evidence');
  assert.ok(result.results.every(r => r.status === RECONCILIATION_STATUS.UNVERIFIED && r.verifiedRedeemedCents === 0));
  assert.ok(result.results.slice(1).every(r => r.reason !== 'conflicting_evidence'));

  for (const type of ['credit', 'refund']) {
    const parent = { ...transactions[0], id: 'noncharge-parent', merchant: 'Unrelated', benefitId: 'unrelated-benefit' };
    const target = {
      ...transactions[0], id: 'not-a-charge', type,
      benefitId: type === 'credit' ? benefits[0].id : undefined,
      linkedChargeId: type === 'refund' ? parent.id : undefined
    };
    const invalidLink = {
      ...transactions[2500], id: 'invalid-link', merchant: 'Unrelated', linkedChargeId: target.id
    };
    const output = await createEngine().reconcile({
      benefits: [benefits[0]], transactions: [parent, target, invalidLink, { ...invalidLink, amountCents: 500 }],
      providerStatuses: [{ benefitId: benefits[0].id, accountId: 'acct-1', state: 'redeemed', authoritative: true, observedAt: '2026-01-20T11:00:00Z' }]
    }, OWNER_CTX);
    assert.equal(output.results[0].status, RECONCILIATION_STATUS.VERIFIED_REDEEMED);
    assert.equal(output.results[0].manualFallbackRequired, false);
  }
});

test('credit allocation inspects later refunded-charge conflicts after the cap is filled', async () => {
  const benefit = { id: 'b-review', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500, merchants: ['StreamCo'] };
  const charge = { id: 'charge-review', accountId: 'acct-1', type: 'charge', status: 'posted', amountCents: 1500, merchant: 'StreamCo', postedAt: '2026-01-01T10:00:00Z' };
  const credit = { ...charge, id: 'credit-review', type: 'credit', linkedChargeId: charge.id, postedAt: '2026-01-02T10:00:00Z' };
  const refunded = { ...charge, id: 'charge-refunded' };
  const refund = { ...charge, id: 'refund-review', type: 'refund', linkedChargeId: refunded.id, postedAt: '2026-01-03T10:00:00Z' };
  const stray = { ...credit, id: 'credit-refunded', linkedChargeId: refunded.id, postedAt: '2026-01-05T10:00:00Z' };
  const extra = { ...credit, id: 'credit-extra', linkedChargeId: undefined, postedAt: '2026-01-04T10:00:00Z' };
  for (const extras of [[], [extra]]) {
    const output = await createEngine().reconcile({
      benefits: [benefit], transactions: [charge, credit, refunded, refund, ...extras, stray], sources: FRESH_SOURCES
    }, OWNER_CTX);
    assert.equal(output.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
    assert.equal(output.results[0].reason, 'conflicting_evidence');
    assert.equal(output.results[0].verifiedRedeemedCents, 1500);
    assert.equal(output.results[0].remainingCents, null);
    assert.equal(output.results[0].manualFallbackRequired, true);
  }
});

test('review follow-up: disputed pending candidates block both fallback settlement methods', async () => {
  const benefit = { id: 'clean-benefit', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500, merchants: ['StreamCo'] };
  for (const authorizationCode of [undefined, 'AUTH-AMBIGUOUS']) {
    const pending = { id: 'pending-disputed', type: 'charge', status: 'pending', accountId: 'acct-1', amountCents: 1500, merchant: 'StreamCo', authorizedAt: '2026-01-05T10:00:00Z', authorizationCode, benefitId: 'other-benefit' };
    const clean = { ...pending, id: 'pending-clean', benefitId: benefit.id };
    const posted = { ...pending, id: 'settlement', status: 'posted', postedAt: '2026-01-06T10:00:00Z' };
    const transactions = [pending, { ...pending, amountCents: 500 }, clean, posted];
    const deduped = deduplicateTransactions(transactions);
    assert.deepEqual(deduped.pending.map(p => p.id), [clean.id]);
    assert.deepEqual(deduped.dedupedPendingLinks, []);
    const output = await createEngine().reconcile({
      benefits: [benefit], transactions, sources: FRESH_SOURCES,
      providerStatuses: [{ benefitId: benefit.id, accountId: 'acct-1', state: 'unused', authoritative: true, observedAt: '2026-01-20T11:00:00Z' }]
    }, OWNER_CTX);
    assert.equal(output.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
    assert.deepEqual(output.results[0].evidence.pendingTransactions.map(p => p.id), [clean.id]);
  }
});

test('review follow-up: quarantined exact refund ties cannot net across months', async () => {
  const benefit = { id: 'monthly', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500, merchants: ['StreamCo'] };
  const charge = { id: 'current-charge', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'StreamCo', benefitId: benefit.id, postedAt: '2026-01-05T10:00:00Z' };
  const prior = { ...charge, id: 'prior-disputed', postedAt: '2025-12-30T10:00:00Z' };
  const output = await createEngine().reconcile({
    benefits: [benefit], transactions: [prior, { ...prior, amountCents: 500 }, charge, { ...charge, id: 'refund', type: 'refund', postedAt: '2026-01-07T10:00:00Z' }],
    sources: FRESH_SOURCES,
    providerStatuses: [{ benefitId: benefit.id, accountId: 'acct-1', state: 'unused', authoritative: true, observedAt: '2026-01-20T11:00:00Z' }]
  }, OWNER_CTX);
  assert.equal(output.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
  assert.equal(output.results[0].reason, 'conflicting_evidence');
  assert.deepEqual(output.results[0].evidence.postedCharges.map(c => c.netAmountCents), [1500]);
});

test('review follow-up: absorbed pending records retain disputed settlement associations', async () => {
  const benefit = { id: 'monthly', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500, merchants: ['StreamCo'] };
  for (const explicit of [true, false]) {
    const pending = { id: 'pending-original', type: 'charge', status: 'pending', accountId: 'acct-1', amountCents: 1500, merchant: 'StreamCo', authorizedAt: '2026-01-05T10:00:00Z', authorizationCode: 'AUTH-ORIGINAL' };
    const settled = { ...pending, id: 'clean-settlement', status: 'posted', merchant: 'Other Shop', pendingTransactionId: explicit ? pending.id : undefined, postedAt: '2026-01-06T10:00:00Z' };
    const disputed = { ...settled, id: 'disputed-settlement', authorizationCode: undefined, pendingTransactionId: pending.id };
    const credit = { ...settled, id: 'full-credit', type: 'credit', pendingTransactionId: undefined, benefitId: benefit.id };
    const output = await createEngine().reconcile({
      benefits: [benefit], transactions: [pending, settled, disputed, { ...disputed, amountCents: 500 }, credit]
    }, OWNER_CTX);
    assert.equal(output.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
    assert.equal(output.results[0].reason, 'conflicting_evidence');
    assert.equal(output.results[0].verifiedRedeemedCents, 1500);
    assert.deepEqual(output.results[0].evidence.pendingTransactions, []);
  }
});

test('review follow-up: credit settlement associations preserve both sides of disputes', async () => {
  const benefit = { id: 'monthly', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500, merchants: ['StreamCo'] };
  const pending = { id: 'pending-credit', type: 'credit', status: 'pending', accountId: 'acct-1', amountCents: 1500, merchant: 'Other Shop', authorizedAt: '2026-01-05T10:00:00Z' };
  const posted = { ...pending, id: 'posted-credit', status: 'posted', merchant: 'StreamCo', pendingTransactionId: pending.id, postedAt: '2026-01-06T10:00:00Z' };
  const independent = { ...posted, id: 'independent-credit', pendingTransactionId: undefined, benefitId: benefit.id };
  for (const transactions of [
    [pending, { ...pending, amountCents: 500 }, posted],
    [{ ...pending, merchant: 'StreamCo' }, { ...posted, merchant: 'Other Shop' }, { ...posted, merchant: 'Other Shop', amountCents: 500 }, independent]
  ]) {
    const output = await createEngine().reconcile({ benefits: [benefit], transactions }, OWNER_CTX);
    assert.equal(output.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
    assert.equal(output.results[0].reason, 'conflicting_evidence');
    assert.equal(output.results[0].verifiedRedeemedCents, 1500);
  }
});

test('review follow-up: invalid linked refunds retain their own window and ownership scope', async () => {
  const benefit = { id: 'monthly', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500, merchants: ['StreamCo'] };
  for (const contradictory of [false, true]) {
    const charge = { id: 'linked-charge', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'Other Shop', benefitId: contradictory ? 'other-benefit' : benefit.id, postedAt: contradictory ? '2025-12-30T10:00:00Z' : '2026-02-02T10:00:00Z' };
    const refund = { ...charge, id: 'invalid-refund', type: 'refund', merchant: 'StreamCo', benefitId: benefit.id, linkedChargeId: charge.id, postedAt: '2026-01-10T10:00:00Z' };
    const output = await createEngine().reconcile({
      asOf: '2026-02-20T12:00:00Z', windowDate: '2026-01-15T00:00:00Z', benefits: [benefit], transactions: [charge, refund],
      providerStatuses: [{ benefitId: benefit.id, accountId: 'acct-1', state: 'unused', authoritative: true, windowKey: '2026-01', observedAt: '2026-02-20T11:00:00Z' }]
    }, OWNER_CTX);
    assert.equal(output.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
    assert.equal(output.results[0].reason, 'conflicting_evidence');
    assert.equal(output.results[0].remainingCents, null);
  }
});

test('review follow-up: ambiguous refund candidates retain narrower merchant benefit scopes', async () => {
  const benefits = ['Plus', 'Ride'].map(name => ({ id: name, accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500, merchants: [`StreamCo ${name}`] }));
  const charge = { id: 'plus-disputed', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'StreamCo Plus', postedAt: '2026-01-05T10:00:00Z' };
  const ride = { ...charge, id: 'ride-charge', merchant: 'StreamCo Ride' };
  const output = await createEngine().reconcile({
    benefits, transactions: [charge, { ...charge, amountCents: 500 }, ride,
      { ...ride, id: 'ride-credit', type: 'credit', linkedChargeId: ride.id, postedAt: '2026-01-06T10:00:00Z' },
      { ...charge, id: 'ambiguous-refund', type: 'refund', merchant: 'StreamCo', postedAt: '2026-01-07T10:00:00Z' }]
  }, OWNER_CTX);
  assert.ok(output.results.every(r => r.status === RECONCILIATION_STATUS.UNVERIFIED && r.reason === 'conflicting_evidence'));
  assert.equal(output.results[1].verifiedRedeemedCents, 1500);
});

test('review follow-up: shared credits still expose their fully refunded links', async () => {
  const benefits = ['a-monthly', 'b-monthly'].map(id => ({ id, accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500, merchants: ['StreamCo'] }));
  const charge = { id: 'refunded-shared', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'StreamCo', postedAt: '2026-01-05T10:00:00Z' };
  const output = await createEngine().reconcile({
    benefits, transactions: [charge,
      { ...charge, id: 'refund', type: 'refund', linkedChargeId: charge.id, postedAt: '2026-01-06T10:00:00Z' },
      { ...charge, id: 'shared-credit', type: 'credit', linkedChargeId: charge.id, postedAt: '2026-01-07T10:00:00Z' },
      ...benefits.map(b => ({ ...charge, id: `credit-${b.id}`, type: 'credit', benefitId: b.id, postedAt: '2026-01-08T10:00:00Z' }))]
  }, OWNER_CTX);
  assert.ok(output.results.every(r => r.status === RECONCILIATION_STATUS.UNVERIFIED && r.reason === 'conflicting_evidence'));
  assert.ok(output.results.every(r => r.verifiedRedeemedCents === 1500 && r.remainingCents === null && r.manualFallbackRequired));
});

test('mutating input payload or principal during pending authorize cannot bypass authorization scope', async () => {
  const authCalls = [];
  const mutableBenefit = {
    id: 'b-toctou',
    accountId: 'acct-a',
    cadence: 'monthly',
    entitlementCents: 1500,
    merchants: ['streamco']
  };
  const mutableTx = {
    id: 'tx-toctou',
    type: 'credit',
    status: 'posted',
    accountId: 'acct-a',
    amountCents: 1500,
    merchant: 'StreamCo',
    postedAt: '2026-01-10T10:00:00.000Z'
  };
  const mutableAliases = { 'old-a': 'acct-a' };
  const mutableSources = freshSources('2026-01-20T12:00:00.000Z');
  const mutableInput = {
    asOf: '2026-01-20T12:00:00.000Z',
    benefits: [mutableBenefit],
    transactions: [mutableTx],
    receipts: [],
    accountAliases: mutableAliases,
    sources: mutableSources
  };
  const mutableContext = { principal: { id: 'member-a', role: 'member' } };

  const engine = createEngine({
    authorize: async (principal, scope) => {
      authCalls.push({ principal, scope });
      await Promise.resolve();
      mutableBenefit.accountId = 'acct-b';
      mutableTx.accountId = 'acct-b';
      mutableAliases['old-a'] = 'acct-b';
      mutableSources.transactions.complete = false;
      mutableInput.benefits.push({
        id: 'b-injected',
        accountId: 'acct-b',
        cadence: 'monthly',
        entitlementCents: 5000,
        merchants: ['evil']
      });
      mutableContext.principal.id = 'member-escalated';
      mutableContext.principal.role = 'admin';
      return scope.accountIds.every(id => id === 'acct-a') && principal?.id === 'member-a';
    }
  });

  const res = await engine.reconcile(mutableInput, mutableContext);
  assert.equal(res.ok, true);
  assert.equal(res.results.length, 1);
  assert.equal(res.results[0].accountId, 'acct-a');
  assert.equal(res.results[0].status, RECONCILIATION_STATUS.VERIFIED_REDEEMED);
  assert.equal(res.results[0].freshness.transactions.status, SOURCE_FRESHNESS.FRESH);
  assert.equal(authCalls.length, 2);
  assert.equal(authCalls[0].principal.id, 'member-a');
  assert.equal(authCalls[1].principal.id, 'member-a');
  assert.deepEqual(authCalls[0].scope.accountIds, ['acct-a']);
  assert.deepEqual(authCalls[1].scope.accountIds, ['acct-a']);
  assert.equal(Object.isFrozen(mutableBenefit), false);
  assert.equal(Object.isFrozen(mutableContext.principal), false);
});

test('future-dated transactions and receipts beyond maxFutureSkewMs are rejected and mark source incomplete', async () => {
  const engine = createEngine();
  const benefit = { id: 'b-future', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500, merchants: ['streamco'] };

  const futureCreditRes = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [benefit],
      transactions: [
        { id: 'cr-future', type: 'credit', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'StreamCo', postedAt: '2026-01-25T10:00:00.000Z' }
      ],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(futureCreditRes.diagnostics.rejectedTransactionCount, 1);
  assert.equal(futureCreditRes.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
  assert.equal(futureCreditRes.results[0].verifiedRedeemedCents, 0);
  assert.equal(futureCreditRes.results[0].freshness.transactions.status, SOURCE_FRESHNESS.INCOMPLETE);

  const futureRefundRes = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [benefit],
      transactions: [
        { id: 'c-jan10', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'StreamCo', postedAt: '2026-01-10T10:00:00.000Z' },
        { id: 'rf-jan25', type: 'refund', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'StreamCo', linkedChargeId: 'c-jan10', postedAt: '2026-01-25T10:00:00.000Z' }
      ],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(futureRefundRes.diagnostics.rejectedTransactionCount, 1);
  assert.equal(futureRefundRes.results[0].reason, 'credit_pending_window');
  assert.equal(futureRefundRes.results[0].unreimbursedChargeCents, 1500);

  const futureReceiptRes = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [benefit],
      transactions: [],
      receipts: [
        { id: 'rcpt-future', merchant: 'StreamCo', amountCents: 1500, paymentMethod: 'wallet', receivedAt: '2026-01-25T10:00:00.000Z' }
      ],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(futureReceiptRes.diagnostics.rejectedReceiptCount, 1);
  assert.equal(futureReceiptRes.results[0].evidence.walletReceipts.length, 0);
  assert.equal(futureReceiptRes.results[0].freshness.emailReceipts.status, SOURCE_FRESHNESS.INCOMPLETE);
  assert.equal(futureReceiptRes.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);

  const withinSkewRes = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [benefit],
      transactions: [
        { id: 'cr-skew', type: 'credit', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'StreamCo', postedAt: '2026-01-20T12:04:00.000Z' }
      ],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(withinSkewRes.diagnostics.rejectedTransactionCount, 0);
  assert.equal(withinSkewRes.results[0].status, RECONCILIATION_STATUS.VERIFIED_REDEEMED);
});

test('linked refunds require matching canonical account and non-preceding timestamp without heuristic fallback', async () => {
  const engine = createEngine();
  const benefitA = { id: 'b-acct-a', accountId: 'acct-a', cadence: 'monthly', entitlementCents: 2000, merchants: ['hotelco'] };

  const crossAcctRes = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [benefitA],
      transactions: [
        { id: 'c-a', type: 'charge', status: 'posted', accountId: 'acct-a', amountCents: 2000, merchant: 'HotelCo', postedAt: '2026-01-10T10:00:00.000Z' },
        { id: 'r-other', type: 'refund', status: 'posted', accountId: 'acct-other', amountCents: 2000, merchant: 'HotelCo', linkedChargeId: 'c-a', postedAt: '2026-01-12T10:00:00.000Z' }
      ],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(crossAcctRes.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
  assert.equal(crossAcctRes.results[0].reason, 'credit_pending_window');
  assert.equal(crossAcctRes.results[0].unreimbursedChargeCents, 2000);

  const preDateRes = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [benefitA],
      transactions: [
        { id: 'c-a', type: 'charge', status: 'posted', accountId: 'acct-a', amountCents: 2000, merchant: 'HotelCo', postedAt: '2026-01-10T10:00:00.000Z' },
        { id: 'r-early', type: 'refund', status: 'posted', accountId: 'acct-a', amountCents: 2000, merchant: 'HotelCo', linkedChargeId: 'c-a', postedAt: '2026-01-09T10:00:00.000Z' }
      ],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(preDateRes.results[0].unreimbursedChargeCents, 2000);

  const aliasMatchRes = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      accountAliases: { 'acct-a-old': 'acct-a' },
      benefits: [benefitA],
      transactions: [
        { id: 'c-a', type: 'charge', status: 'posted', accountId: 'acct-a', amountCents: 2000, merchant: 'HotelCo', postedAt: '2026-01-10T10:00:00.000Z' },
        { id: 'r-alias', type: 'refund', status: 'posted', accountId: 'acct-a-old', amountCents: 2000, merchant: 'HotelCo', linkedChargeId: 'c-a', postedAt: '2026-01-12T10:00:00.000Z' }
      ],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(aliasMatchRes.results[0].unreimbursedChargeCents, 0);
  assert.equal(aliasMatchRes.results[0].status, RECONCILIATION_STATUS.LIKELY_UNUSED);
});

test('multi-window provider statuses retain earlier windows and restrict window-less observations to observedAt window', async () => {
  const engine = createEngine({ now: () => Date.parse('2026-02-05T12:00:00.000Z') });
  const benefit = { id: 'dining-monthly', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500, merchants: ['bistro'] };

  // Earlier-window observation is preserved alongside a newer-window observation.
  const multiWin = await engine.reconcile(
    {
      asOf: '2026-02-05T12:00:00.000Z',
      windowDate: '2026-01-15T00:00:00.000Z',
      benefits: [benefit],
      transactions: [],
      providerStatuses: [
        { benefitId: 'dining-monthly', accountId: 'acct-1', state: 'redeemed', redeemedCents: 1500, authoritative: true, windowKey: '2026-01', observedAt: '2026-02-05T10:00:00.000Z' },
        { benefitId: 'dining-monthly', accountId: 'acct-1', state: 'unused', redeemedCents: 0, authoritative: true, windowKey: '2026-02', observedAt: '2026-02-05T11:00:00.000Z' }
      ],
      sources: { transactions: { available: true, syncedAt: '2026-02-05T11:30:00.000Z', coverageStart: '2026-01-01T00:00:00.000Z', complete: true } }
    },
    OWNER_CTX
  );
  assert.equal(multiWin.results[0].status, RECONCILIATION_STATUS.VERIFIED_REDEEMED);
  assert.equal(multiWin.results[0].reason, 'authoritative_provider_redeemed');

  // Fresh Feb unused observation without windowKey must NOT mark January verified_unused.
  const janNoKey = await engine.reconcile(
    {
      asOf: '2026-02-05T12:00:00.000Z',
      windowDate: '2026-01-15T00:00:00.000Z',
      benefits: [benefit],
      transactions: [],
      providerStatuses: [
        { benefitId: 'dining-monthly', accountId: 'acct-1', state: 'unused', authoritative: true, observedAt: '2026-02-05T11:00:00.000Z' }
      ],
      sources: { transactions: { available: true, syncedAt: '2026-02-05T11:30:00.000Z', coverageStart: '2026-01-01T00:00:00.000Z', complete: true } }
    },
    OWNER_CTX
  );
  assert.equal(janNoKey.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
  assert.equal(janNoKey.results[0].evidence.providerStatus, null);

  // Explicit windowKey: '2026-01' IS accepted retrospectively alongside a newer window-less Feb record.
  const janWithKey = await engine.reconcile(
    {
      asOf: '2026-02-05T12:00:00.000Z',
      windowDate: '2026-01-15T00:00:00.000Z',
      benefits: [benefit],
      transactions: [],
      providerStatuses: [
        { benefitId: 'dining-monthly', accountId: 'acct-1', state: 'redeemed', authoritative: true, observedAt: '2026-02-05T11:30:00.000Z' },
        { benefitId: 'dining-monthly', accountId: 'acct-1', state: 'unused', authoritative: true, observedAt: '2026-02-05T11:00:00.000Z', windowKey: '2026-01' }
      ],
      sources: { transactions: { available: true, syncedAt: '2026-02-05T11:30:00.000Z', coverageStart: '2026-01-01T00:00:00.000Z', complete: true } }
    },
    OWNER_CTX
  );
  assert.equal(janWithKey.results[0].status, RECONCILIATION_STATUS.VERIFIED_UNUSED);
});

test('explicit charge/credit ownership prevents merchant fallback theft and blocks contradictory or unresolved links', async () => {
  const engine = createEngine();
  const benefitA = { id: 'a-generic', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500, merchants: ['sharedmart'] };
  const benefitZ = { id: 'z-targeted', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500, merchants: ['sharedmart'] };

  const linkedToTargetedCharge = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [benefitA, benefitZ],
      transactions: [
        { id: 'c-z', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'SharedMart', benefitId: 'z-targeted', postedAt: '2026-01-05T10:00:00.000Z' },
        { id: 'cr-z', type: 'credit', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'SharedMart', linkedChargeId: 'c-z', postedAt: '2026-01-07T10:00:00.000Z' }
      ],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(linkedToTargetedCharge.results[0].status, RECONCILIATION_STATUS.LIKELY_UNUSED);
  assert.equal(linkedToTargetedCharge.results[0].verifiedRedeemedCents, 0);
  assert.equal(linkedToTargetedCharge.results[1].status, RECONCILIATION_STATUS.VERIFIED_REDEEMED);
  assert.equal(linkedToTargetedCharge.results[1].verifiedRedeemedCents, 1500);

  const creditTargetsCharge = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [benefitA, benefitZ],
      transactions: [
        { id: 'c-unattr', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'SharedMart', postedAt: '2026-01-05T10:00:00.000Z' },
        { id: 'cr-z2', type: 'credit', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'SharedMart', benefitId: 'z-targeted', linkedChargeId: 'c-unattr', postedAt: '2026-01-07T10:00:00.000Z' }
      ],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(creditTargetsCharge.results[0].status, RECONCILIATION_STATUS.LIKELY_UNUSED);
  assert.equal(creditTargetsCharge.results[1].status, RECONCILIATION_STATUS.VERIFIED_REDEEMED);
  assert.equal(creditTargetsCharge.results[1].evidence.postedCharges[0].id, 'c-unattr');

  const contradictory = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [benefitA, benefitZ],
      transactions: [
        { id: 'c-contra', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'SharedMart', benefitId: 'a-generic', postedAt: '2026-01-05T10:00:00.000Z' },
        { id: 'cr-contra', type: 'credit', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'SharedMart', benefitId: 'z-targeted', linkedChargeId: 'c-contra', postedAt: '2026-01-07T10:00:00.000Z' }
      ],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  for (const r of contradictory.results) {
    assert.equal(r.status, RECONCILIATION_STATUS.UNVERIFIED);
    assert.equal(r.reason, 'conflicting_evidence');
    assert.equal(r.verifiedRedeemedCents, 0);
    assert.equal(r.remainingCents, null);
  }

  const unresolvedAndCrossAcct = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [benefitA],
      transactions: [
        { id: 'c-other-acct', type: 'charge', status: 'posted', accountId: 'acct-2', amountCents: 1500, merchant: 'SharedMart', postedAt: '2026-01-05T10:00:00.000Z' },
        { id: 'cr-missing', type: 'credit', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'SharedMart', linkedChargeId: 'does-not-exist', postedAt: '2026-01-07T10:00:00.000Z' },
        { id: 'cr-cross', type: 'credit', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'SharedMart', linkedChargeId: 'c-other-acct', postedAt: '2026-01-08T10:00:00.000Z' }
      ],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(unresolvedAndCrossAcct.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
  assert.equal(unresolvedAndCrossAcct.results[0].verifiedRedeemedCents, 0);
  assert.equal(unresolvedAndCrossAcct.results[0].remainingCents, null);
});

test('overlapping same-account entitlements keep all plausibly affected benefits unverified without double-counting', async () => {
  const engine = createEngine();
  const b1 = { id: 'uber-benefit-1', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500, merchants: ['uber'] };
  const b2 = { id: 'uber-benefit-2', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500, merchants: ['uber'] };

  const sharedCharge = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [b1, b2],
      transactions: [
        { id: 'c-uber-1', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'Uber', postedAt: '2026-01-12T10:00:00.000Z' }
      ],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(sharedCharge.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
  assert.equal(sharedCharge.results[0].unreimbursedChargeCents, 1500);
  assert.equal(sharedCharge.results[1].status, RECONCILIATION_STATUS.UNVERIFIED);
  assert.equal(sharedCharge.results[1].reason, 'ambiguous_shared_merchant_activity');
  assert.equal(sharedCharge.results[1].unreimbursedChargeCents, 0);
  assert.equal(sharedCharge.results[1].remainingCents, null);

  const sharedReceipt = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [b1, b2],
      transactions: [],
      receipts: [
        { id: 'rcpt-uber-shared', merchant: 'Uber', amountCents: 1500, paymentMethod: 'wallet', receivedAt: '2026-01-12T10:00:00.000Z' }
      ],
      providerStatuses: [
        { benefitId: 'uber-benefit-2', accountId: 'acct-1', state: 'unused', authoritative: true, observedAt: '2026-01-20T11:00:00.000Z' }
      ],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(sharedReceipt.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
  assert.equal(sharedReceipt.results[0].supplementaryRedeemedCents, 1500);
  assert.equal(sharedReceipt.results[1].status, RECONCILIATION_STATUS.UNVERIFIED);
  assert.equal(sharedReceipt.results[1].supplementaryRedeemedCents, 0);
  assert.equal(sharedReceipt.results[1].remainingCents, null);
});

test('cross-boundary delayed credits handle post-credit charges and ambiguous adjacent windows consistently', async () => {
  const engine = createEngine({ creditGraceDays: 14 });
  const benefit = { id: 'monthly-stream', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500, merchants: ['streamco'] };
  const sources = freshSources('2026-02-05T12:00:00.000Z');

  // Jan 30 charge + Feb 2 credit + Feb 3 charge (after credit) -> belongs ONLY to January.
  const txsAfterCredit = [
    { id: 'c-jan30', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'StreamCo', postedAt: '2026-01-30T15:00:00.000Z' },
    { id: 'cr-feb02', type: 'credit', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'StreamCo', postedAt: '2026-02-02T09:00:00.000Z' },
    { id: 'c-feb03', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'StreamCo', postedAt: '2026-02-03T15:00:00.000Z' }
  ];
  const janA = await engine.reconcile(
    { asOf: '2026-02-05T12:00:00.000Z', windowDate: '2026-01-31T00:00:00.000Z', benefits: [benefit], transactions: txsAfterCredit, sources },
    OWNER_CTX
  );
  const febA = await engine.reconcile(
    { asOf: '2026-02-05T12:00:00.000Z', benefits: [benefit], transactions: txsAfterCredit, sources },
    OWNER_CTX
  );
  assert.equal(janA.results[0].status, RECONCILIATION_STATUS.VERIFIED_REDEEMED);
  assert.equal(janA.results[0].reason, 'posted_credit_reimbursed_cross_boundary');
  assert.equal(febA.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
  assert.equal(febA.results[0].reason, 'credit_pending_window');
  assert.equal(febA.results[0].verifiedRedeemedCents, 0);

  // Jan 30 charge + Feb 1 charge + Feb 2 unlinked credit -> ambiguous across both windows -> both unverified.
  const txsAmbiguous = [
    { id: 'c-jan30', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'StreamCo', postedAt: '2026-01-30T15:00:00.000Z' },
    { id: 'c-feb01', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'StreamCo', postedAt: '2026-02-01T15:00:00.000Z' },
    { id: 'cr-feb02', type: 'credit', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'StreamCo', postedAt: '2026-02-02T09:00:00.000Z' }
  ];
  const janB = await engine.reconcile(
    { asOf: '2026-02-05T12:00:00.000Z', windowDate: '2026-01-31T00:00:00.000Z', benefits: [benefit], transactions: txsAmbiguous, sources },
    OWNER_CTX
  );
  const febB = await engine.reconcile(
    { asOf: '2026-02-05T12:00:00.000Z', benefits: [benefit], transactions: txsAmbiguous, sources },
    OWNER_CTX
  );
  for (const view of [janB, febB]) {
    assert.equal(view.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
    assert.equal(view.results[0].reason, 'ambiguous_cross_boundary_credit');
    assert.equal(view.results[0].verifiedRedeemedCents, 0);
    assert.equal(view.results[0].remainingCents, null);
  }
});

test('per-charge grace tracking, authoritative provider reconciliation, and partial-credit remainder verification', async () => {
  const engine = createEngine({ creditGraceDays: 10 });
  const dining = { id: 'dining-monthly', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 2000, merchants: ['bistro'] };

  // Reimbursed old charge (Jan 2) + recent uncovered charge (Jan 18) -> within 10-day grace on Jan 20.
  const coveredOld = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [dining],
      transactions: [
        { id: 'c1', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 1000, merchant: 'Bistro', postedAt: '2026-01-02T10:00:00.000Z' },
        { id: 'cr1', type: 'credit', status: 'posted', accountId: 'acct-1', amountCents: 1000, merchant: 'Bistro', postedAt: '2026-01-03T10:00:00.000Z' },
        { id: 'c2', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 1000, merchant: 'Bistro', postedAt: '2026-01-18T10:00:00.000Z' }
      ],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(coveredOld.results[0].reason, 'partial_credit_pending_window');

  // Linked credit covers newer Jan 18 charge while older Jan 2 charge stays uncovered -> overdue.
  const uncoveredOld = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [dining],
      transactions: [
        { id: 'c1', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 1000, merchant: 'Bistro', postedAt: '2026-01-02T10:00:00.000Z' },
        { id: 'c2', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 1000, merchant: 'Bistro', postedAt: '2026-01-18T10:00:00.000Z' },
        { id: 'cr2', type: 'credit', status: 'posted', accountId: 'acct-1', amountCents: 1000, merchant: 'Bistro', linkedChargeId: 'c2', postedAt: '2026-01-19T10:00:00.000Z' }
      ],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(uncoveredOld.results[0].reason, 'partial_credit_with_missing_credit');

  // Authoritative provider totals reconcile with partial posted credits without double-counting.
  const uber = { id: 'uber-monthly', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500, merchants: ['uber'] };
  const fullProvider = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [uber],
      transactions: [
        { id: 'c1', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 500, merchant: 'Uber', postedAt: '2026-01-05T10:00:00.000Z' },
        { id: 'cr1', type: 'credit', status: 'posted', accountId: 'acct-1', amountCents: 500, merchant: 'Uber', postedAt: '2026-01-06T10:00:00.000Z' },
        { id: 'c2', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 1000, merchant: 'Uber', postedAt: '2026-01-15T10:00:00.000Z' }
      ],
      providerStatuses: [
        { benefitId: 'uber-monthly', accountId: 'acct-1', state: 'redeemed', authoritative: true, redeemedCents: 1500, observedAt: '2026-01-20T11:00:00.000Z' }
      ],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(fullProvider.results[0].status, RECONCILIATION_STATUS.VERIFIED_REDEEMED);
  assert.equal(fullProvider.results[0].verifiedRedeemedCents, 1500);
  assert.equal(fullProvider.results[0].remainingCents, 0);

  const partialProvider = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [uber],
      transactions: [
        { id: 'c1', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 500, merchant: 'Uber', postedAt: '2026-01-05T10:00:00.000Z' },
        { id: 'cr1', type: 'credit', status: 'posted', accountId: 'acct-1', amountCents: 500, merchant: 'Uber', postedAt: '2026-01-06T10:00:00.000Z' }
      ],
      providerStatuses: [
        { benefitId: 'uber-monthly', accountId: 'acct-1', state: 'partial', authoritative: true, redeemedCents: 1000, observedAt: '2026-01-20T11:00:00.000Z' }
      ],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(partialProvider.results[0].status, RECONCILIATION_STATUS.VERIFIED_REDEEMED);
  assert.equal(partialProvider.results[0].verifiedRedeemedCents, 1000);
  assert.equal(partialProvider.results[0].remainingCents, 500);

  // Partial credit stays unverified with null remainingCents when wallet/unmatched receipts, stale feed, or wallet channel remain unresolved.
  const cardBenefit = { id: 'dining-card', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500, merchants: ['bistro'] };
  const walletBenefit = { ...cardBenefit, id: 'dining-wallet', allowsWalletFunding: true };
  const partialTxs = [
    { id: 'c1', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 500, merchant: 'Bistro', postedAt: '2026-01-05T10:00:00.000Z' },
    { id: 'cr1', type: 'credit', status: 'posted', accountId: 'acct-1', amountCents: 500, merchant: 'Bistro', postedAt: '2026-01-06T10:00:00.000Z' }
  ];

  const withWalletReceipt = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [cardBenefit],
      transactions: partialTxs,
      receipts: [{ id: 'r-wallet', merchant: 'Bistro', amountCents: 800, paymentMethod: 'wallet', receivedAt: '2026-01-12T10:00:00.000Z' }],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(withWalletReceipt.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
  assert.equal(withWalletReceipt.results[0].reason, 'partial_credit_with_wallet_receipt');
  assert.equal(withWalletReceipt.results[0].verifiedRedeemedCents, 500);
  assert.equal(withWalletReceipt.results[0].remainingCents, null);

  const withStaleFeed = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [cardBenefit],
      transactions: partialTxs,
      sources: { transactions: { available: true, syncedAt: '2026-01-15T12:00:00.000Z', complete: true } }
    },
    OWNER_CTX
  );
  assert.equal(withStaleFeed.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
  assert.equal(withStaleFeed.results[0].reason, 'partial_credit_stale_source_data');
  assert.equal(withStaleFeed.results[0].verifiedRedeemedCents, 500);
  assert.equal(withStaleFeed.results[0].remainingCents, null);

  const withUnmatchedReceipt = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [cardBenefit],
      transactions: partialTxs,
      receipts: [{ id: 'r-unmatched', merchant: 'Bistro', amountCents: 1000, paymentMethod: 'card', receivedAt: '2026-01-19T10:00:00.000Z' }],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(withUnmatchedReceipt.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
  assert.equal(withUnmatchedReceipt.results[0].reason, 'partial_credit_with_unmatched_receipt');
  assert.equal(withUnmatchedReceipt.results[0].remainingCents, null);

  const walletChannelUnverified = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [walletBenefit],
      transactions: partialTxs,
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(walletChannelUnverified.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
  assert.equal(walletChannelUnverified.results[0].reason, 'partial_credit_wallet_channel_unverified');
  assert.equal(walletChannelUnverified.results[0].remainingCents, null);

  // Partial credit + supplied receipt source degraded by rejected malformed receipt -> remainder unverified.
  const incompleteReceipts = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [cardBenefit],
      transactions: partialTxs,
      receipts: [{ id: 'r-bad', merchant: 'Bistro', amountCents: -50, paymentMethod: 'wallet', receivedAt: '2026-01-12T10:00:00.000Z' }],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(incompleteReceipts.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
  assert.equal(incompleteReceipts.results[0].reason, 'partial_credit_receipt_source_unverified');
  assert.equal(incompleteReceipts.results[0].verifiedRedeemedCents, 500);
  assert.equal(incompleteReceipts.results[0].remainingCents, null);

  // Two distinct 500c receipts against a single reimbursed 500c charge pair 1-to-1, leaving the second unmatched.
  const twoReceiptsOneCharge = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [cardBenefit],
      transactions: partialTxs,
      receipts: [
        { id: 'r-one', merchant: 'Bistro', amountCents: 500, paymentMethod: 'card', receivedAt: '2026-01-05T10:05:00.000Z' },
        { id: 'r-two', merchant: 'Bistro', amountCents: 500, paymentMethod: 'card', receivedAt: '2026-01-07T10:05:00.000Z' }
      ],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(twoReceiptsOneCharge.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
  assert.equal(twoReceiptsOneCharge.results[0].reason, 'partial_credit_with_unmatched_receipt');
  assert.equal(twoReceiptsOneCharge.results[0].evidence.corroboratingReceipts.filter(r => r.linkedChargeId !== null).length, 1);
  assert.equal(twoReceiptsOneCharge.results[0].evidence.corroboratingReceipts.filter(r => r.linkedChargeId === null).length, 1);
});

test('PAN-like IDs are rejected without echoing, future windows mark coverage incomplete, refunds honor amount and ownership, aggregate cross-boundary credits match, and shared credits stay unverified', async () => {
  const engine = createEngine({ creditGraceDays: 14 });
  const pan = '4111-1111-1111-1111';

  // 1. PAN-like IDs in benefit, transaction, receipt, and providerStatus are rejected without echoing the PAN.
  const panRes = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [
        { id: pan, accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500, merchants: ['shop'] },
        { id: 'b-ok', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500, merchants: ['shop'] }
      ],
      transactions: [
        { id: pan, type: 'credit', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'Shop', postedAt: '2026-01-10T10:00:00.000Z' }
      ],
      receipts: [
        { id: pan, merchant: 'Shop', amountCents: 1500, paymentMethod: 'wallet', receivedAt: '2026-01-10T10:00:00.000Z' }
      ],
      providerStatuses: [
        { benefitId: pan, accountId: 'acct-1', state: 'unused', authoritative: true, observedAt: '2026-01-20T11:00:00.000Z' }
      ],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(panRes.results[0].benefitId, null);
  assert.equal(panRes.results[0].reason, 'prohibited_raw_card_number');
  assert.equal(panRes.diagnostics.rejectedTransactionCount, 1);
  assert.equal(panRes.diagnostics.rejectedReceiptCount, 1);
  assert.equal(panRes.diagnostics.rejectedProviderStatusCount, 1);
  assert.equal(JSON.stringify(panRes).includes('4111'), false);

  // 2. Sync preceding requested window start marks coverage incomplete (never likely_unused for a future window).
  const futureWindow = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      windowDate: '2026-02-10T00:00:00.000Z',
      benefits: [{ id: 'b-feb', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500, merchants: ['shop'] }],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(futureWindow.results[0].freshness.transactions.status, SOURCE_FRESHNESS.INCOMPLETE);
  assert.equal(futureWindow.results[0].freshness.emailReceipts.status, SOURCE_FRESHNESS.INCOMPLETE);
  assert.equal(futureWindow.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);

  // 3. Refund heuristic picks exact amount match (1500c over 500c) and preserves unresolved excess refunds.
  const exactRefund = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [{ id: 'b-ref', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 2000, merchants: ['shop'] }],
      transactions: [
        { id: 'c-500', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 500, merchant: 'Shop', postedAt: '2026-01-05T10:00:00.000Z' },
        { id: 'c-1500', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'Shop', postedAt: '2026-01-06T10:00:00.000Z' },
        { id: 'r-1500', type: 'refund', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'Shop', postedAt: '2026-01-08T10:00:00.000Z' }
      ],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(exactRefund.results[0].unreimbursedChargeCents, 500);
  assert.deepEqual(exactRefund.results[0].evidence.postedCharges.map(c => c.id), ['c-500']);

  const excessRefund = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [{ id: 'b-excess', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 2000, merchants: ['shop'] }],
      transactions: [
        { id: 'c-500', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 500, merchant: 'Shop', postedAt: '2026-01-05T10:00:00.000Z' },
        { id: 'r-1500', type: 'refund', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'Shop', postedAt: '2026-01-08T10:00:00.000Z' }
      ],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(excessRefund.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
  assert.equal(excessRefund.results[0].reason, 'conflicting_evidence');
  assert.equal(excessRefund.results[0].unreimbursedChargeCents, 500);

  // 4. Refund explicitly naming benefit b2 nets b2's charge, never b1's older charge.
  const ownedRefund = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [
        { id: 'b1', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500, merchants: ['sharedmart'] },
        { id: 'b2', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500, merchants: ['sharedmart'] }
      ],
      transactions: [
        { id: 'c-b1', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'SharedMart', benefitId: 'b1', postedAt: '2026-01-05T10:00:00.000Z' },
        { id: 'c-b2', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'SharedMart', benefitId: 'b2', postedAt: '2026-01-06T10:00:00.000Z' },
        { id: 'r-b2', type: 'refund', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'SharedMart', benefitId: 'b2', postedAt: '2026-01-08T10:00:00.000Z' }
      ],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(ownedRefund.results[0].unreimbursedChargeCents, 1500);
  assert.equal(ownedRefund.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
  assert.equal(ownedRefund.results[1].unreimbursedChargeCents, 0);
  assert.equal(ownedRefund.results[1].status, RECONCILIATION_STATUS.LIKELY_UNUSED);

  // 5. Aggregate cross-boundary credit: two 750c Jan 30/31 charges + one 1500c Feb 2 credit -> Jan redeemed, Feb excluded.
  const aggTxs = [
    { id: 'c-j30', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 750, merchant: 'StreamCo', postedAt: '2026-01-30T10:00:00.000Z' },
    { id: 'c-j31', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 750, merchant: 'StreamCo', postedAt: '2026-01-31T10:00:00.000Z' },
    { id: 'cr-f02', type: 'credit', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'StreamCo', postedAt: '2026-02-02T10:00:00.000Z' }
  ];
  const aggBenefit = { id: 'b-stream', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500, merchants: ['streamco'] };
  const febSources = freshSources('2026-02-05T12:00:00.000Z');
  const aggJan = await engine.reconcile(
    { asOf: '2026-02-05T12:00:00.000Z', windowDate: '2026-01-31T00:00:00.000Z', benefits: [aggBenefit], transactions: aggTxs, sources: febSources },
    OWNER_CTX
  );
  const aggFeb = await engine.reconcile(
    { asOf: '2026-02-05T12:00:00.000Z', benefits: [aggBenefit], transactions: aggTxs, sources: febSources },
    OWNER_CTX
  );
  assert.equal(aggJan.results[0].status, RECONCILIATION_STATUS.VERIFIED_REDEEMED);
  assert.equal(aggJan.results[0].reason, 'posted_credit_reimbursed_cross_boundary');
  assert.equal(aggFeb.results[0].status, RECONCILIATION_STATUS.LIKELY_UNUSED);
  assert.equal(aggFeb.results[0].verifiedRedeemedCents, 0);

  // 6. Unlinked credit matching two same-account shared-merchant benefits is excluded from verified totals for both.
  const sharedCredit = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [
        { id: 'a-shared', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500, merchants: ['sharedmart'] },
        { id: 'b-shared', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500, merchants: ['sharedmart'] }
      ],
      transactions: [
        { id: 'cr-ambig', type: 'credit', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'SharedMart', postedAt: '2026-01-10T10:00:00.000Z' }
      ],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  for (const r of sharedCredit.results) {
    assert.equal(r.status, RECONCILIATION_STATUS.UNVERIFIED);
    assert.equal(r.reason, 'ambiguous_shared_merchant_activity');
    assert.equal(r.verifiedRedeemedCents, 0);
    assert.equal(r.remainingCents, null);
  }
});

test('review regressions round 3: auxiliary PAN rejection, auth-code heuristic exclusion, linked refund/credit conflicts, receipt merchant matching, and contradictory unused provider', async () => {
  const engine = createEngine({ creditGraceDays: 14 });
  const pan = '4111-1111-1111-1111';

  // 1. PAN-like auxiliary transaction fields rejected without echoing PAN.
  const dedupedAux = deduplicateTransactions([
    { id: 't1', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 500, merchant: 'Bistro', postedAt: '2026-01-05T10:00:00.000Z', benefitId: pan },
    { id: 't2', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 500, merchant: 'Bistro', postedAt: '2026-01-05T10:00:00.000Z', pendingTransactionId: pan },
    { id: 't3', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 500, merchant: 'Bistro', postedAt: '2026-01-05T10:00:00.000Z', authorizationCode: pan },
    { id: 't4', type: 'credit', status: 'posted', accountId: 'acct-1', amountCents: 500, merchant: 'Bistro', postedAt: '2026-01-05T10:00:00.000Z', linkedChargeId: pan }
  ]);
  assert.equal(dedupedAux.posted.length, 0);
  assert.equal(dedupedAux.rejected.length, 4);
  assert.ok(dedupedAux.rejected.every(r => r.reason === 'prohibited_raw_card_number'));
  assert.equal(JSON.stringify(dedupedAux).includes('4111'), false);

  // 2. PAN-like benefit.name rejected without echoing PAN.
  const panNameRes = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [{ id: 'safe-id', name: `Card ${pan} Dining`, accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500, merchants: ['bistro'] }],
      transactions: [],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(panNameRes.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
  assert.equal(panNameRes.results[0].reason, 'prohibited_raw_card_number');
  assert.equal(JSON.stringify(panNameRes).includes('4111'), false);

  // 3. Heuristic pending-to-posted dedup excludes pairs with distinct supplied authorization codes.
  const distinctAuth = deduplicateTransactions([
    { id: 'p-a', type: 'charge', status: 'pending', accountId: 'acct-1', amountCents: 500, merchant: 'Bistro', authorizationCode: 'AUTH_A', authorizedAt: '2026-01-05T10:00:00.000Z' },
    { id: 'c-b', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 500, merchant: 'Bistro', authorizationCode: 'AUTH_B', postedAt: '2026-01-06T10:00:00.000Z' }
  ]);
  assert.equal(distinctAuth.dedupedPendingLinks.length, 0);
  assert.equal(distinctAuth.pending.length, 1);
  assert.equal(distinctAuth.pending[0].id, 'p-a');

  // 4. Receipt with PAN-like benefitId is rejected, degrading receipt source freshness so missing tx cannot claim likely_unused.
  const panReceiptRes = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [{ id: 'b-dining', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500, merchants: ['bistro'] }],
      transactions: [],
      receipts: [{ id: 'r-pan', merchant: 'Bistro', amountCents: 500, paymentMethod: 'card', benefitId: pan, receivedAt: '2026-01-10T10:00:00.000Z' }],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(panReceiptRes.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
  assert.equal(JSON.stringify(panReceiptRes).includes('4111'), false);

  // 5. Unmatched linked refund (1500c refund linked to 500c charge) is retained as conflicting evidence.
  const unmatchedLinkedRefund = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [{ id: 'b-dining', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 2000, merchants: ['bistro'] }],
      transactions: [
        { id: 'c-500', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 500, merchant: 'Bistro', postedAt: '2026-01-05T10:00:00.000Z' },
        { id: 'cr-500', type: 'credit', status: 'posted', accountId: 'acct-1', amountCents: 500, merchant: 'Bistro', linkedChargeId: 'c-500', postedAt: '2026-01-06T10:00:00.000Z' },
        { id: 'ref-1500', type: 'refund', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'Bistro', linkedChargeId: 'c-500', postedAt: '2026-01-08T10:00:00.000Z' }
      ],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(unmatchedLinkedRefund.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
  assert.equal(unmatchedLinkedRefund.results[0].reason, 'conflicting_evidence');
  assert.equal(unmatchedLinkedRefund.results[0].remainingCents, null);

  // 6. Linked credit on an untagged charge matching two same-account shared-merchant benefits is flagged ambiguous for both.
  const sharedLinkedCredit = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [
        { id: 'a-shared', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500, merchants: ['sharedmart'] },
        { id: 'b-shared', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500, merchants: ['sharedmart'] }
      ],
      transactions: [
        { id: 'c-untagged', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'SharedMart', postedAt: '2026-01-05T10:00:00.000Z' },
        { id: 'cr-linked', type: 'credit', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'SharedMart', linkedChargeId: 'c-untagged', postedAt: '2026-01-06T10:00:00.000Z' }
      ],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  for (const r of sharedLinkedCredit.results) {
    assert.equal(r.status, RECONCILIATION_STATUS.UNVERIFIED);
    assert.equal(r.verifiedRedeemedCents, 0);
    assert.equal(r.remainingCents, null);
  }

  // 7. Fully refunded charge with a still-posted linked credit cannot restore likely_unused.
  const refundedWithPostedCredit = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [{ id: 'b-dining', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500, merchants: ['bistro'] }],
      transactions: [
        { id: 'c-1500', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'Bistro', postedAt: '2026-01-05T10:00:00.000Z' },
        { id: 'cr-1500', type: 'credit', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'Bistro', linkedChargeId: 'c-1500', postedAt: '2026-01-06T10:00:00.000Z' },
        { id: 'ref-1500', type: 'refund', status: 'posted', accountId: 'acct-1', amountCents: 1500, merchant: 'Bistro', linkedChargeId: 'c-1500', postedAt: '2026-01-08T10:00:00.000Z' }
      ],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(refundedWithPostedCredit.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
  assert.equal(refundedWithPostedCredit.results[0].reason, 'conflicting_evidence');
  assert.equal(refundedWithPostedCredit.results[0].remainingCents, null);

  // 8. Multi-merchant benefit does not pair a Bistro charge with a separate same-amount Cafe receipt.
  const multiMerchantReceipt = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [{ id: 'b-multi', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500, merchants: ['bistro', 'cafe'] }],
      transactions: [
        { id: 'c-bistro', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 500, merchant: 'Bistro', postedAt: '2026-01-05T10:00:00.000Z' },
        { id: 'cr-bistro', type: 'credit', status: 'posted', accountId: 'acct-1', amountCents: 500, merchant: 'Bistro', postedAt: '2026-01-06T10:00:00.000Z' }
      ],
      receipts: [
        { id: 'r-cafe', merchant: 'Cafe', amountCents: 500, paymentMethod: 'card', receivedAt: '2026-01-06T10:00:00.000Z' }
      ],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(multiMerchantReceipt.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
  assert.equal(multiMerchantReceipt.results[0].reason, 'partial_credit_with_unmatched_receipt');
  assert.equal(multiMerchantReceipt.results[0].remainingCents, null);

  // 9. Fresh authoritative provider claiming state: 'unused' with positive redeemedCents is rejected as conflicting_evidence.
  const contradictoryProvider = await engine.reconcile(
    {
      asOf: '2026-01-20T12:00:00.000Z',
      benefits: [{ id: 'b-dining', accountId: 'acct-1', cadence: 'monthly', entitlementCents: 1500, merchants: ['bistro'] }],
      transactions: [],
      providerStatuses: [
        { benefitId: 'b-dining', accountId: 'acct-1', state: 'unused', authoritative: true, redeemedCents: 500, observedAt: '2026-01-20T11:00:00.000Z' }
      ],
      sources: FRESH_SOURCES
    },
    OWNER_CTX
  );
  assert.equal(contradictoryProvider.results[0].status, RECONCILIATION_STATUS.UNVERIFIED);
  assert.equal(contradictoryProvider.results[0].reason, 'conflicting_evidence');
  assert.equal(contradictoryProvider.results[0].remainingCents, null);
});

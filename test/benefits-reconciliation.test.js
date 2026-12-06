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
      asOf: '2026-01-15T12:00:00.000Z',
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
    { id: 'post-2', type: 'charge', status: 'posted', accountId: 'acct-1', amountCents: 9999, merchant: 'Uber Eats', postedAt: '2026-01-10T10:00:00.000Z' },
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

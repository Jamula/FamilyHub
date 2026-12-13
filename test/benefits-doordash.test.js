import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BENEFIT_EVIDENCE_STATUS,
  CAPABILITY_STATE,
  DOORDASH_PROMO_CATEGORIES,
  EVIDENCE_SOURCES,
  createDoorDashBenefitsAdapter,
  normalizeEntitlement
} from '../src/benefits/doordash.js';

const OWNER = Object.freeze({ id: 'synthetic-owner', role: 'owner' });
const CHILD = Object.freeze({ id: 'synthetic-child', role: 'child' });
const allowOwner = async (actor) => actor?.role === 'owner';

const OCT_START = Date.parse('2026-10-01T00:00:00.000Z');
const OCT_MID = Date.parse('2026-10-15T12:00:00.000Z');
const OCT_END = Date.parse('2026-11-01T00:00:00.000Z');

function sampleEntitlements() {
  return [
    {
      id: 'dashpass-2026-10-restaurant',
      accountId: 'acct-consumer',
      category: DOORDASH_PROMO_CATEGORIES.RESTAURANT,
      perOrderLimitCents: 1500,
      maxRedemptions: 1,
      startsAt: OCT_START,
      expiresAt: OCT_END,
      label: 'Monthly $15 restaurant promo'
    },
    {
      id: 'dashpass-2026-10-non-restaurant',
      accountId: 'acct-consumer',
      category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
      perOrderLimitCents: 1000,
      maxRedemptions: 2,
      startsAt: OCT_START,
      expiresAt: OCT_END,
      label: 'Monthly two $10 non-restaurant promos'
    }
  ];
}

test('out-of-scope provider records and coverage accounts discard the entire affected batch', async () => {
  const validOrder = {
    orderId: 'scoped-order',
    accountId: 'acct-consumer',
    category: DOORDASH_PROMO_CATEGORIES.RESTAURANT,
    redeemedAt: OCT_MID - 1000,
    promoAppliedCents: 500,
    cardChargeCents: 700
  };
  const outsideOrder = { ...validOrder, orderId: 'outside-order', accountId: 'acct-outside' };
  for (const source of ['direct', 'receipt']) {
    for (const variant of ['outside-only', 'outside-first', 'outside-last', 'coverage']) {
      const orders = variant === 'outside-only' ? [outsideOrder]
        : variant === 'outside-first' ? [outsideOrder, validOrder]
          : variant === 'outside-last' ? [validOrder, outsideOrder] : [validOrder];
      const coverage = variant === 'coverage' ? ['acct-consumer', 'acct-outside'] : ['acct-consumer'];
      const adapter = createDoorDashBenefitsAdapter({
        enabled: true,
        authorize: allowOwner,
        now: () => OCT_MID,
        ...(source === 'direct' ? {
          directProvider: {
            async fetchAccountSnapshot() {
              return { fetchedAt: OCT_MID, redemptions: orders, confirmedAccountIds: coverage };
            }
          }
        } : {
          receiptProvider: {
            async fetchReceipts() {
              return { syncedAt: OCT_MID, receipts: orders, syncedAccountIds: coverage };
            }
          }
        })
      });
      const result = await adapter.syncAndReconcile(OWNER, {
        entitlements: sampleEntitlements(),
        cardTransactions: [{ id: 'generic-charge', amountCents: 700, postedAt: OCT_MID }]
      });
      const context = `${source}: ${variant}`;
      const capability = source === 'direct' ? result.capabilities.directAccountApi : result.capabilities.receiptEvidence;
      assert.equal(result.ok, true, context);
      assert.deepEqual(capability, {
        state: 'error',
        error: source === 'direct' ? 'Direct provider unavailable' : 'Receipt provider unavailable'
      }, context);
      assert.equal(result.cardReconciliation.matchedCount, 0, context);
      assert.deepEqual(result.cardReconciliation.unmatchedTransactions.map(tx => tx.id), ['generic-charge'], context);
      assert.equal(result.totals.redeemedValueCents, 0, context);
      for (const summary of result.entitlements) {
        assert.equal(summary.status, BENEFIT_EVIDENCE_STATUS.UNVERIFIED, context);
        assert.equal(summary.freshness.checkedAt, null, context);
        assert.deepEqual(summary.redemptions, [], context);
      }
    }
  }
});

test('a failed account-scoped provider batch preserves independent provider and manual evidence', async () => {
  const order = {
    orderId: 'valid-provider-order',
    accountId: 'acct-consumer',
    category: DOORDASH_PROMO_CATEGORIES.RESTAURANT,
    redeemedAt: OCT_MID - 1000,
    promoAppliedCents: 500,
    cardChargeCents: 700
  };
  for (const failingSource of ['direct', 'receipt']) {
    const adapter = createDoorDashBenefitsAdapter({
      enabled: true,
      authorize: allowOwner,
      now: () => OCT_MID,
      directProvider: {
        async fetchAccountSnapshot() {
          return {
            fetchedAt: OCT_MID,
            redemptions: [{ ...order, accountId: failingSource === 'direct' ? 'acct-outside' : order.accountId }]
          };
        }
      },
      receiptProvider: {
        async fetchReceipts() {
          return {
            syncedAt: OCT_MID,
            receipts: [{ ...order, accountId: failingSource === 'receipt' ? 'acct-outside' : order.accountId }]
          };
        }
      }
    });
    const manual = await adapter.recordManualFallback(OWNER, {
      kind: 'redemption',
      idempotencyKey: 'manual-scoped-key',
      entitlementId: sampleEntitlements()[1].id,
      accountId: 'acct-consumer',
      category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
      orderId: 'manual-scoped-order',
      redeemedAt: OCT_MID - 2000,
      promoAppliedCents: 1000,
      cardChargeCents: 0
    });
    assert.equal(manual.ok, true);
    const result = await adapter.syncAndReconcile(OWNER, {
      entitlements: sampleEntitlements(),
      cardTransactions: [{ id: 'valid-generic-charge', amountCents: 700, postedAt: OCT_MID }]
    });
    assert.equal(result.ok, true);
    assert.equal(result.capabilities.directAccountApi.state, failingSource === 'direct' ? 'error' : 'supported');
    assert.equal(result.capabilities.receiptEvidence.state, failingSource === 'receipt' ? 'error' : 'supported');
    assert.equal(result.cardReconciliation.matchedCount, 1);
    assert.deepEqual(result.entitlements[0].redemptions.map(item => item.orderId), ['valid-provider-order']);
    assert.deepEqual(result.entitlements[1].redemptions.map(item => item.orderId), ['manual-scoped-order']);
    assert.equal(result.totals.redeemedValueCents, 1500);
    assert.equal(result.totals.fullyDiscountedOrderCount, 1);
  }
});

test('out-of-scope manual store results fail closed before invoking providers', async () => {
  for (const kind of ['redemption', 'confirm_unused']) {
    let providerCalls = 0;
    const adapter = createDoorDashBenefitsAdapter({
      enabled: true,
      authorize: allowOwner,
      now: () => OCT_MID,
      directProvider: {
        async fetchAccountSnapshot() { providerCalls++; return { redemptions: [] }; }
      },
      store: {
        async putManualEntryIfAbsent() { throw new Error('unexpected write'); },
        async listManualEntries(accountIds) {
          assert.deepEqual(accountIds, ['acct-consumer']);
          return [{
            kind,
            idempotencyKey: 'outside-manual-key',
            entitlementId: sampleEntitlements()[0].id,
            accountId: 'acct-outside',
            category: DOORDASH_PROMO_CATEGORIES.RESTAURANT,
            attestedAt: OCT_MID,
            remainingCount: 1,
            orderId: 'outside-manual-order',
            redeemedAt: OCT_MID - 1000,
            promoAppliedCents: 500,
            cardChargeCents: 700
          }];
        }
      }
    });
    assert.deepEqual(await adapter.syncAndReconcile(OWNER, { entitlements: sampleEntitlements() }), {
      ok: false, status: 503, error: 'Benefits store unavailable'
    });
    assert.equal(providerCalls, 0);
  }
});

test('out-of-scope card input is rejected before I/O while multiple requested accounts retain generic matching', async () => {
  let storeCalls = 0;
  let providerCalls = 0;
  const adapter = createDoorDashBenefitsAdapter({
    enabled: true,
    authorize: allowOwner,
    now: () => OCT_MID,
    store: {
      async putManualEntryIfAbsent() { throw new Error('unexpected write'); },
      async listManualEntries() { storeCalls++; return []; }
    },
    directProvider: {
      async fetchAccountSnapshot({ accountIds }) {
        providerCalls++;
        return {
          fetchedAt: OCT_MID,
          confirmedAccountIds: accountIds,
          redemptions: accountIds.map((accountId, index) => ({
            accountId,
            orderId: `multi-order-${index}`,
            category: DOORDASH_PROMO_CATEGORIES.RESTAURANT,
            redeemedAt: OCT_MID - 1000,
            promoAppliedCents: 500,
            cardChargeCents: 700 + index
          }))
        };
      }
    }
  });
  assert.deepEqual(await adapter.syncAndReconcile(OWNER, {
    entitlements: sampleEntitlements(),
    cardTransactions: [{ id: 'outside-charge', accountId: 'acct-outside', amountCents: 700, postedAt: OCT_MID }]
  }), { ok: false, status: 400, error: 'Account outside requested scope' });
  assert.equal(storeCalls, 0);
  assert.equal(providerCalls, 0);

  const entitlement = sampleEntitlements()[0];
  const result = await adapter.syncAndReconcile(OWNER, {
    entitlements: [entitlement, { ...entitlement, id: 'second-account-promo', accountId: 'acct-second' }],
    cardTransactions: [
      { id: 'generic-first', amountCents: 700, postedAt: OCT_MID },
      { id: 'scoped-second', accountId: 'acct-second', amountCents: 701, postedAt: OCT_MID }
    ]
  });
  assert.equal(result.ok, true);
  assert.equal(storeCalls, 1);
  assert.equal(providerCalls, 1);
  assert.equal(result.cardReconciliation.matchedCount, 2);
  assert.deepEqual(result.cardReconciliation.unmatchedTransactions, []);
  assert.deepEqual(result.entitlements.map(summary => summary.redemptionsUsed), [1, 1]);
  assert.deepEqual(result.entitlements.map(summary => summary.redemptions[0].cardTransactionId),
    ['generic-first', 'scoped-second']);
});

test('default-disabled adapter never invokes authorization, providers, or store', async () => {
  const adapter = createDoorDashBenefitsAdapter({
    authorize() { throw new Error('authorize must not run'); },
    directProvider: { fetchAccountSnapshot() { throw new Error('direct must not run'); } },
    receiptProvider: { fetchReceipts() { throw new Error('receipt must not run'); } },
    store: {
      putManualEntryIfAbsent() { throw new Error('store must not run'); },
      listManualEntries() { throw new Error('store must not run'); }
    }
  });

  assert.equal(adapter.enabled, false);
  for (const res of [
    await adapter.getCapabilities(OWNER),
    await adapter.recordManualFallback(OWNER, {}),
    await adapter.syncAndReconcile(OWNER, { entitlements: sampleEntitlements() })
  ]) {
    assert.equal(res.ok, false);
    assert.equal(res.disabled, true);
    assert.equal(res.status, 503);
    assert.equal(res.capability, CAPABILITY_STATE.UNAVAILABLE);
  }
});

test('configuration validation rejects invalid adapter options', () => {
  assert.throws(() => createDoorDashBenefitsAdapter({ enabled: 'true' }), /Invalid DoorDash/);
  assert.throws(() => createDoorDashBenefitsAdapter({ enabled: false, now: 'clock' }), /Invalid DoorDash/);
  assert.throws(() => createDoorDashBenefitsAdapter({ enabled: false, freshnessWindowMs: 0 }), /Invalid DoorDash/);
  assert.throws(() => createDoorDashBenefitsAdapter({ enabled: false, timeoutMs: -1 }), /Invalid DoorDash/);
  assert.throws(() => createDoorDashBenefitsAdapter({ enabled: true }), /Invalid DoorDash/);
  assert.throws(() => createDoorDashBenefitsAdapter({ enabled: true, authorize: allowOwner, directProvider: {} }), /Invalid DoorDash/);
  assert.throws(() => createDoorDashBenefitsAdapter({ enabled: true, authorize: allowOwner, receiptProvider: {} }), /Invalid DoorDash/);
  assert.throws(() => createDoorDashBenefitsAdapter({ enabled: true, authorize: allowOwner, store: {} }), /Invalid DoorDash/);
  assert.throws(() => createDoorDashBenefitsAdapter({
    enabled: true,
    authorize: allowOwner,
    store: { getManualEntry() {}, saveManualEntry() {}, listManualEntries() {} }
  }), /Invalid DoorDash/);
});

test('authorization is fail-closed across all adapter operations', async () => {
  let providerCalled = false;
  const modes = [
    async (actor) => actor?.role === 'owner',
    async () => 'true', // truthy non-boolean must still be denied
    async () => { throw new Error('auth service failed'); }
  ];

  for (const authorize of modes) {
    const adapter = createDoorDashBenefitsAdapter({
      enabled: true,
      authorize,
      directProvider: { async fetchAccountSnapshot() { providerCalled = true; return { redemptions: [] }; } }
    });
    const actor = authorize === modes[0] ? CHILD : OWNER;
    assert.equal((await adapter.getCapabilities(actor)).status, 403);
    assert.equal((await adapter.recordManualFallback(actor, {})).status, 403);
    assert.equal((await adapter.syncAndReconcile(actor, { entitlements: sampleEntitlements() })).status, 403);
  }
  assert.equal(providerCalled, false);
});

test('capabilities explicitly report unavailable direct API and manual fallback requirement', async () => {
  const unavailableAdapter = createDoorDashBenefitsAdapter({
    enabled: true,
    authorize: allowOwner
  });
  const caps = await unavailableAdapter.getCapabilities(OWNER);
  assert.equal(caps.ok, true);
  assert.equal(caps.costModel, '$0');
  assert.equal(caps.directAccountApi, CAPABILITY_STATE.UNAVAILABLE);
  assert.equal(caps.receiptEvidence, CAPABILITY_STATE.UNAVAILABLE);
  assert.equal(caps.manualFallback, CAPABILITY_STATE.SUPPORTED);
  assert.equal(caps.manualFallbackRequired, true);
  assert.equal(caps.absentCardChargeInferenceAllowed, false);

  const configuredAdapter = createDoorDashBenefitsAdapter({
    enabled: true,
    authorize: allowOwner,
    directProvider: { async fetchAccountSnapshot() { return { redemptions: [] }; } },
    receiptProvider: { async fetchReceipts() { return { receipts: [] }; } }
  });
  const capsConfigured = await configuredAdapter.getCapabilities(OWNER);
  assert.equal(capsConfigured.directAccountApi, CAPABILITY_STATE.SUPPORTED);
  assert.equal(capsConfigured.receiptEvidence, CAPABILITY_STATE.SUPPORTED);
  assert.equal(capsConfigured.manualFallbackRequired, false);
});

test('absent card charges and card-only transactions never infer unused entitlements', async () => {
  const adapter = createDoorDashBenefitsAdapter({
    enabled: true,
    authorize: allowOwner,
    now: () => OCT_MID
  });

  // Case 1: Zero card transactions and no direct/receipt/manual evidence -> unverified.
  const emptyCardRes = await adapter.syncAndReconcile(OWNER, {
    entitlements: sampleEntitlements(),
    cardTransactions: []
  });
  assert.equal(emptyCardRes.ok, true);
  assert.equal(emptyCardRes.capabilities.directAccountApi.state, CAPABILITY_STATE.UNAVAILABLE);
  assert.equal(emptyCardRes.capabilities.receiptEvidence.state, CAPABILITY_STATE.UNAVAILABLE);
  for (const item of emptyCardRes.entitlements) {
    assert.equal(item.status, BENEFIT_EVIDENCE_STATUS.UNVERIFIED);
    assert.equal(item.evidenceSource, EVIDENCE_SOURCES.NONE);
    assert.equal(item.absentCardChargeInferred, false);
    assert.equal(item.freshness.checkedAt, null);
    assert.equal(item.freshness.isFresh, false);
  }

  // Case 2: Card transactions exist without promo receipts -> still unverified & unmatched.
  const cardOnlyRes = await adapter.syncAndReconcile(OWNER, {
    entitlements: sampleEntitlements(),
    cardTransactions: [
      { id: 'card-tx-1', accountId: 'acct-consumer', amountCents: 2495, postedAt: OCT_MID }
    ]
  });
  assert.equal(cardOnlyRes.cardReconciliation.matchedCount, 0);
  assert.equal(cardOnlyRes.cardReconciliation.unmatchedTransactions.length, 1);
  assert.equal(cardOnlyRes.cardReconciliation.unmatchedTransactions[0].status, BENEFIT_EVIDENCE_STATUS.UNVERIFIED);
  for (const item of cardOnlyRes.entitlements) {
    assert.equal(item.status, BENEFIT_EVIDENCE_STATUS.UNVERIFIED);
    assert.equal(item.redemptionsUsed, 0);
  }
});

test('distinguishes restaurant vs non-restaurant limits, partial utilization, over-limit caps, and $0 fully discounted orders', async () => {
  const adapter = createDoorDashBenefitsAdapter({
    enabled: true,
    authorize: allowOwner,
    now: () => OCT_MID,
    receiptProvider: {
      async fetchReceipts() {
        return {
          syncedAt: OCT_MID - 60_000,
          receipts: [
            // Fully discounted ($0 card charge) non-restaurant pickup order under $10 limit:
            // consumes 1 full redemption unit and forfeits $3.50 unutilized remainder.
            {
              orderId: 'dd-order-nonrest-1',
              accountId: 'acct-consumer',
              category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
              redeemedAt: Date.parse('2026-10-05T18:00:00.000Z'),
              promoAppliedCents: 650,
              cardChargeCents: 0,
              subtotalCents: 650
            },
            // Restaurant order showing $18 promo discount on $15 per-order limit:
            // capped at $15 (1500 cents) and counts as 1 redemption, not 2.
            {
              orderId: 'dd-order-rest-1',
              accountId: 'acct-consumer',
              category: DOORDASH_PROMO_CATEGORIES.RESTAURANT,
              redeemedAt: Date.parse('2026-10-08T19:30:00.000Z'),
              promoAppliedCents: 1800,
              cardChargeCents: 1240
            },
            // Separate business account non-restaurant order must not affect consumer account.
            {
              orderId: 'dd-order-biz-1',
              accountId: 'acct-business',
              category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
              redeemedAt: Date.parse('2026-10-09T12:00:00.000Z'),
              promoAppliedCents: 1000,
              cardChargeCents: 0
            }
          ]
        };
      }
    }
  });

  const entitlements = [
    ...sampleEntitlements(),
    {
      id: 'dashpass-2026-10-biz-non-restaurant',
      accountId: 'acct-business',
      category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
      perOrderLimitCents: 1000,
      maxRedemptions: 1,
      startsAt: OCT_START,
      expiresAt: OCT_END
    }
  ];

  const res = await adapter.syncAndReconcile(OWNER, {
    entitlements,
    cardTransactions: [
      // Matches restaurant order's $12.40 card charge within posting lag window.
      { id: 'card-tx-rest', accountId: 'acct-consumer', amountCents: 1240, postedAt: Date.parse('2026-10-10T10:00:00.000Z') }
    ]
  });

  assert.equal(res.ok, true);
  assert.equal(res.cardReconciliation.matchedCount, 1);
  assert.equal(res.cardReconciliation.unmatchedTransactions.length, 0);

  const rest = res.entitlements.find(e => e.entitlementId === 'dashpass-2026-10-restaurant');
  assert.equal(rest.status, BENEFIT_EVIDENCE_STATUS.VERIFIED_REDEEMED);
  assert.equal(rest.redemptionsUsed, 1);
  assert.equal(rest.redemptionsRemaining, 0);
  assert.equal(rest.redeemedValueCents, 1500);
  assert.equal(rest.remainingValueCents, 0);
  assert.equal(rest.redemptions[0].cappedByPerOrderLimit, true);
  assert.equal(rest.redemptions[0].reconciliationState, 'matched_card_charge');
  assert.equal(rest.redemptions[0].cardTransactionId, 'card-tx-rest');

  const nonRest = res.entitlements.find(e => e.entitlementId === 'dashpass-2026-10-non-restaurant');
  assert.equal(nonRest.status, BENEFIT_EVIDENCE_STATUS.LIKELY_UNUSED);
  assert.equal(nonRest.evidenceSource, EVIDENCE_SOURCES.RECEIPT);
  assert.equal(nonRest.freshness.isFresh, true);
  assert.equal(nonRest.redemptionsUsed, 1);
  assert.equal(nonRest.redemptionsRemaining, 1);
  assert.equal(nonRest.partiallyRedeemed, true);
  assert.equal(nonRest.redeemedValueCents, 650);
  assert.equal(nonRest.remainingValueCents, 1000);
  assert.equal(nonRest.fullyDiscountedOrderCount, 1);
  assert.equal(nonRest.redemptions[0].isFullyDiscounted, true);
  assert.equal(nonRest.redemptions[0].unutilizedPerOrderCents, 350);
  assert.equal(nonRest.redemptions[0].reconciliationState, 'fully_discounted_no_card_charge');

  const biz = res.entitlements.find(e => e.entitlementId === 'dashpass-2026-10-biz-non-restaurant');
  assert.equal(biz.status, BENEFIT_EVIDENCE_STATUS.VERIFIED_REDEEMED);
  assert.equal(biz.fullyDiscountedOrderCount, 1);
  assert.equal(res.totals.fullyDiscountedOrderCount, 2);
  assert.equal(res.totals.remainingValueCents, 1000);
  assert.equal(res.totals.redeemedValueCents, 3150);
});

test('supported direct API deduplicates overlapping sources and distinguishes fresh vs stale unused', async () => {
  let currentTime = OCT_MID;
  const directFetchedAt = OCT_MID - 1000;
  const adapter = createDoorDashBenefitsAdapter({
    enabled: true,
    authorize: allowOwner,
    now: () => currentTime,
    freshnessWindowMs: 3_600_000,
    directProvider: {
      async fetchAccountSnapshot() {
        return {
          fetchedAt: directFetchedAt,
          confirmedAccountIds: ['acct-consumer'],
          redemptions: [
            {
              orderId: 'shared-order-1',
              accountId: 'acct-consumer',
              category: DOORDASH_PROMO_CATEGORIES.RESTAURANT,
              redeemedAt: OCT_START + 10_000,
              promoAppliedCents: 1500,
              cardChargeCents: 500
            }
          ]
        };
      }
    },
    receiptProvider: {
      async fetchReceipts() {
        return {
          syncedAt: OCT_MID - 1000,
          syncedAccountIds: ['acct-consumer'],
          receipts: [
            // Duplicate of direct redemption + an extra restaurant order exceeding maxRedemptions=1
            {
              orderId: 'shared-order-1',
              accountId: 'acct-consumer',
              category: DOORDASH_PROMO_CATEGORIES.RESTAURANT,
              redeemedAt: OCT_START + 10_000,
              promoAppliedCents: 1500,
              cardChargeCents: 500
            },
            {
              orderId: 'extra-order-2',
              accountId: 'acct-consumer',
              category: DOORDASH_PROMO_CATEGORIES.RESTAURANT,
              redeemedAt: OCT_START + 20_000,
              promoAppliedCents: 500,
              cardChargeCents: 1000
            }
          ]
        };
      }
    }
  });

  // Also add manual duplicate of shared-order-1: direct_api must win priority and count once.
  const manualDup = await adapter.recordManualFallback(OWNER, {
    kind: 'redemption',
    idempotencyKey: 'manual-dup-1',
    entitlementId: 'dashpass-2026-10-restaurant',
    accountId: 'acct-consumer',
    category: DOORDASH_PROMO_CATEGORIES.RESTAURANT,
    orderId: 'shared-order-1',
    redeemedAt: OCT_START + 10_000,
    promoAppliedCents: 1500,
    cardChargeCents: 500
  });
  assert.equal(manualDup.ok, true);

  const freshRes = await adapter.syncAndReconcile(OWNER, { entitlements: sampleEntitlements() });
  const rest = freshRes.entitlements.find(e => e.entitlementId === 'dashpass-2026-10-restaurant');
  assert.equal(rest.status, BENEFIT_EVIDENCE_STATUS.VERIFIED_REDEEMED);
  assert.equal(rest.evidenceSource, EVIDENCE_SOURCES.DIRECT_API);
  assert.equal(rest.redemptionsUsed, 1);
  assert.equal(rest.excessRedemptions, 1);
  assert.equal(rest.redemptions[0].reconciliationState, 'awaiting_card_settlement');

  const nonRestFresh = freshRes.entitlements.find(e => e.entitlementId === 'dashpass-2026-10-non-restaurant');
  assert.equal(nonRestFresh.status, BENEFIT_EVIDENCE_STATUS.VERIFIED_UNUSED);
  assert.equal(nonRestFresh.evidenceSource, EVIDENCE_SOURCES.DIRECT_API);
  assert.equal(nonRestFresh.freshness.isFresh, true);

  // Advance clock beyond freshness window -> direct API unused degrades to likely_unused.
  currentTime = directFetchedAt + 3_600_001;
  const staleRes = await adapter.syncAndReconcile(OWNER, { entitlements: sampleEntitlements() });
  const nonRestStale = staleRes.entitlements.find(e => e.entitlementId === 'dashpass-2026-10-non-restaurant');
  assert.equal(nonRestStale.status, BENEFIT_EVIDENCE_STATUS.LIKELY_UNUSED);
  assert.equal(nonRestStale.freshness.isFresh, false);
});

test('expiration boundaries enforce [startsAt, expiresAt) strictly and handle upcoming/expired windows', async () => {
  let currentTime = OCT_START - 1;
  let receiptSyncedAt = OCT_START - 1;
  const receipts = [
    // 1ms before startsAt -> excluded
    {
      orderId: 'order-before',
      accountId: 'acct-consumer',
      category: DOORDASH_PROMO_CATEGORIES.RESTAURANT,
      redeemedAt: OCT_START - 1,
      promoAppliedCents: 1500,
      cardChargeCents: 0
    },
    // Exact expiresAt -> excluded
    {
      orderId: 'order-at-expiry',
      accountId: 'acct-consumer',
      category: DOORDASH_PROMO_CATEGORIES.RESTAURANT,
      redeemedAt: OCT_END,
      promoAppliedCents: 1500,
      cardChargeCents: 0
    },
    // Exact expiresAt - 1 -> included for non-restaurant
    {
      orderId: 'order-last-ms',
      accountId: 'acct-consumer',
      category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
      redeemedAt: OCT_END - 1,
      promoAppliedCents: 1000,
      cardChargeCents: 0
    }
  ];

  const adapter = createDoorDashBenefitsAdapter({
    enabled: true,
    authorize: allowOwner,
    now: () => currentTime,
    freshnessWindowMs: 86_400_000,
    receiptProvider: {
      async fetchReceipts() {
        return { syncedAt: receiptSyncedAt, receipts };
      }
    }
  });

  const singleEntitlements = [
    {
      id: 'ent-rest',
      accountId: 'acct-consumer',
      category: DOORDASH_PROMO_CATEGORIES.RESTAURANT,
      perOrderLimitCents: 1500,
      maxRedemptions: 1,
      startsAt: OCT_START,
      expiresAt: OCT_END
    },
    {
      id: 'ent-nonrest',
      accountId: 'acct-consumer',
      category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
      perOrderLimitCents: 1000,
      maxRedemptions: 1,
      startsAt: OCT_START,
      expiresAt: OCT_END
    }
  ];

  // Before window starts -> upcoming (future order-last-ms must not redeem it)
  const upcoming = await adapter.syncAndReconcile(OWNER, { entitlements: singleEntitlements });
  assert.equal(upcoming.entitlements[0].windowState, 'upcoming');
  assert.equal(upcoming.entitlements[0].redemptionsUsed, 0);
  assert.equal(upcoming.entitlements[1].windowState, 'upcoming');
  assert.equal(upcoming.entitlements[1].redemptionsUsed, 0);
  assert.notEqual(upcoming.entitlements[1].status, BENEFIT_EVIDENCE_STATUS.VERIFIED_REDEEMED);

  // At exact expiresAt, with receipt sync BEFORE expiresAt -> expired, receipt does NOT cover expiry -> unverified
  currentTime = OCT_END;
  receiptSyncedAt = OCT_END - 10_000;
  const expiredMidSync = await adapter.syncAndReconcile(OWNER, { entitlements: singleEntitlements });
  const restExp1 = expiredMidSync.entitlements[0];
  assert.equal(restExp1.windowState, 'expired');
  assert.equal(restExp1.redemptionsUsed, 0);
  assert.equal(restExp1.remainingValueCents, 0);
  assert.equal(restExp1.expiredUnusedValueCents, 1500);
  assert.equal(restExp1.status, BENEFIT_EVIDENCE_STATUS.UNVERIFIED);

  const nonRestExp = expiredMidSync.entitlements[1];
  assert.equal(nonRestExp.windowState, 'expired');
  assert.equal(nonRestExp.redemptionsUsed, 1);
  assert.equal(nonRestExp.status, BENEFIT_EVIDENCE_STATUS.VERIFIED_REDEEMED);
  assert.equal(nonRestExp.expiredUnusedValueCents, 0);

  // When receipt sync covers >= expiresAt and is fresh -> expired unused is likely_unused
  receiptSyncedAt = OCT_END;
  const expiredFullSync = await adapter.syncAndReconcile(OWNER, { entitlements: singleEntitlements });
  assert.equal(expiredFullSync.entitlements[0].status, BENEFIT_EVIDENCE_STATUS.LIKELY_UNUSED);
});

test('manual fallback supports confirm_unused, freshness decay, idempotent retries, conflict rejection, and concurrent deduplication', async () => {
  let currentTime = OCT_MID;
  let saveCalls = 0;
  const backing = new Map();
  const asyncStore = {
    async putManualEntryIfAbsent(entry) {
      await new Promise(r => setTimeout(r, 5));
      const existing = backing.get(entry.idempotencyKey);
      if (existing) {
        return { created: false, existing };
      }
      saveCalls++;
      backing.set(entry.idempotencyKey, entry);
      await new Promise(r => setTimeout(r, 5));
      return { created: true, entry };
    },
    async listManualEntries(accountIds) {
      const allowed = new Set(accountIds);
      return [...backing.values()].filter(e => allowed.has(e.accountId));
    }
  };

  const adapter = createDoorDashBenefitsAdapter({
    enabled: true,
    authorize: allowOwner,
    store: asyncStore,
    now: () => currentTime,
    freshnessWindowMs: 3_600_000
  });

  const confirmUnusedPayload = {
    kind: 'confirm_unused',
    idempotencyKey: 'unused-attest-1',
    entitlementId: 'dashpass-2026-10-restaurant',
    accountId: 'acct-consumer',
    category: DOORDASH_PROMO_CATEGORIES.RESTAURANT,
    attestedAt: OCT_MID,
    remainingCount: 1
  };

  // Fire 4 concurrent identical retries -> serialized, saved exactly once.
  const concurrentResults = await Promise.all([
    adapter.recordManualFallback(OWNER, confirmUnusedPayload),
    adapter.recordManualFallback(OWNER, confirmUnusedPayload),
    adapter.recordManualFallback(OWNER, confirmUnusedPayload),
    adapter.recordManualFallback(OWNER, confirmUnusedPayload)
  ]);
  assert.equal(saveCalls, 1);
  assert.equal(concurrentResults.filter(r => r.ok && !r.deduplicated).length, 1);
  assert.equal(concurrentResults.filter(r => r.ok && r.deduplicated).length, 3);

  // Conflicting payload under same idempotencyKey -> 409 Conflict.
  const conflict = await adapter.recordManualFallback(OWNER, {
    ...confirmUnusedPayload,
    attestedAt: OCT_MID + 5000
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.status, 409);

  // Fresh manual confirmation -> verified_unused
  const freshSync = await adapter.syncAndReconcile(OWNER, { entitlements: sampleEntitlements() });
  const restFresh = freshSync.entitlements.find(e => e.entitlementId === 'dashpass-2026-10-restaurant');
  assert.equal(restFresh.status, BENEFIT_EVIDENCE_STATUS.VERIFIED_UNUSED);
  assert.equal(restFresh.evidenceSource, EVIDENCE_SOURCES.MANUAL);

  // Stale manual confirmation -> likely_unused
  currentTime = OCT_MID + 3_600_001;
  const staleSync = await adapter.syncAndReconcile(OWNER, { entitlements: sampleEntitlements() });
  const restStale = staleSync.entitlements.find(e => e.entitlementId === 'dashpass-2026-10-restaurant');
  assert.equal(restStale.status, BENEFIT_EVIDENCE_STATUS.LIKELY_UNUSED);
  assert.equal(restStale.freshness.isFresh, false);

  // Subsequent manual $0 redemption transitions the entitlement to verified_redeemed.
  const manualRedeem = await adapter.recordManualFallback(OWNER, {
    kind: 'redemption',
    idempotencyKey: 'manual-redeem-1',
    entitlementId: 'dashpass-2026-10-restaurant',
    accountId: 'acct-consumer',
    category: DOORDASH_PROMO_CATEGORIES.RESTAURANT,
    orderId: 'manual-order-0',
    redeemedAt: OCT_MID + 1000,
    promoAppliedCents: 1500,
    cardChargeCents: 0
  });
  assert.equal(manualRedeem.ok, true);
  assert.equal(manualRedeem.entry.isFullyDiscounted, true);

  const afterRedeem = await adapter.syncAndReconcile(OWNER, { entitlements: sampleEntitlements() });
  const restRedeemed = afterRedeem.entitlements.find(e => e.entitlementId === 'dashpass-2026-10-restaurant');
  assert.equal(restRedeemed.status, BENEFIT_EVIDENCE_STATUS.VERIFIED_REDEEMED);
  assert.equal(restRedeemed.fullyDiscountedOrderCount, 1);
});

test('provider failures, timeouts, malformed responses, and store failures degrade safely', async () => {
  // 1. Direct provider throws & receipt provider times out -> sanitized error statuses, manual fallback still works.
  const faultAdapter = createDoorDashBenefitsAdapter({
    enabled: true,
    authorize: allowOwner,
    now: () => OCT_MID,
    timeoutMs: 25,
    directProvider: {
      async fetchAccountSnapshot() {
        throw new Error('secret-upstream-token-leak');
      }
    },
    receiptProvider: {
      async fetchReceipts() {
        return new Promise(() => {}); // never resolves -> triggers timeout
      }
    }
  });

  await faultAdapter.recordManualFallback(OWNER, {
    kind: 'confirm_unused',
    idempotencyKey: 'fallback-key-1',
    entitlementId: 'dashpass-2026-10-restaurant',
    accountId: 'acct-consumer',
    category: DOORDASH_PROMO_CATEGORIES.RESTAURANT,
    attestedAt: OCT_MID
  });

  const faultRes = await faultAdapter.syncAndReconcile(OWNER, { entitlements: sampleEntitlements() });
  assert.equal(faultRes.ok, true);
  assert.equal(faultRes.capabilities.directAccountApi.state, 'error');
  assert.equal(faultRes.capabilities.directAccountApi.error, 'Direct provider unavailable');
  assert.equal(faultRes.capabilities.receiptEvidence.state, 'timeout');
  assert.equal(faultRes.capabilities.receiptEvidence.error, 'Provider request timed out');
  const rest = faultRes.entitlements.find(e => e.entitlementId === 'dashpass-2026-10-restaurant');
  const nonRest = faultRes.entitlements.find(e => e.entitlementId === 'dashpass-2026-10-non-restaurant');
  assert.equal(rest.status, BENEFIT_EVIDENCE_STATUS.VERIFIED_UNUSED);
  assert.equal(nonRest.status, BENEFIT_EVIDENCE_STATUS.UNVERIFIED);

  // 2. Malformed provider payloads & direct timeout
  const malformedAdapter = createDoorDashBenefitsAdapter({
    enabled: true,
    authorize: allowOwner,
    now: () => OCT_MID,
    timeoutMs: 25,
    directProvider: {
      async fetchAccountSnapshot() {
        return new Promise(() => {}); // timeout
      }
    },
    receiptProvider: {
      async fetchReceipts() {
        return { receipts: 'not-an-array' };
      }
    }
  });
  const malRes = await malformedAdapter.syncAndReconcile(OWNER, { entitlements: sampleEntitlements() });
  assert.equal(malRes.ok, true);
  assert.equal(malRes.capabilities.directAccountApi.state, 'timeout');
  assert.equal(malRes.capabilities.receiptEvidence.state, 'error');

  // 3. Direct malformed payload
  const badDirectAdapter = createDoorDashBenefitsAdapter({
    enabled: true,
    authorize: allowOwner,
    now: () => OCT_MID,
    directProvider: { async fetchAccountSnapshot() { return null; } }
  });
  const badDirectRes = await badDirectAdapter.syncAndReconcile(OWNER, { entitlements: sampleEntitlements() });
  assert.equal(badDirectRes.capabilities.directAccountApi.state, 'error');

  // 4. Store failure returns sanitized 503 and never silently drops manual entries.
  const failingStoreAdapter = createDoorDashBenefitsAdapter({
    enabled: true,
    authorize: allowOwner,
    now: () => OCT_MID,
    store: {
      async putManualEntryIfAbsent() { throw new Error('d1 offline'); },
      async listManualEntries() { throw new Error('d1 offline'); }
    }
  });
  const writeFail = await failingStoreAdapter.recordManualFallback(OWNER, {
    kind: 'confirm_unused',
    idempotencyKey: 'k1',
    entitlementId: 'dashpass-2026-10-restaurant',
    accountId: 'acct-consumer',
    category: DOORDASH_PROMO_CATEGORIES.RESTAURANT,
    attestedAt: OCT_MID
  });
  assert.equal(writeFail.ok, false);
  assert.equal(writeFail.status, 503);
  assert.equal(writeFail.error, 'Benefits store unavailable');

  const readFail = await failingStoreAdapter.syncAndReconcile(OWNER, { entitlements: sampleEntitlements() });
  assert.equal(readFail.ok, false);
  assert.equal(readFail.status, 503);
  assert.equal(readFail.error, 'Benefits store unavailable');
});

test('input validation rejects malformed entitlements, card transactions, and manual entries', async () => {
  const adapter = createDoorDashBenefitsAdapter({
    enabled: true,
    authorize: allowOwner,
    now: () => OCT_MID
  });

  // normalizeEntitlement edge errors
  assert.throws(() => normalizeEntitlement(null), /Invalid entitlement/);
  assert.throws(() => normalizeEntitlement({ ...sampleEntitlements()[0], id: 'bad id!' }), /Invalid entitlement id/);
  assert.throws(() => normalizeEntitlement({ ...sampleEntitlements()[0], category: 'travel' }), /Invalid promotion category/);
  assert.throws(() => normalizeEntitlement({ ...sampleEntitlements()[0], perOrderLimitCents: 0 }), /Invalid perOrderLimitCents/);
  assert.throws(() => normalizeEntitlement({ ...sampleEntitlements()[0], startsAt: 'not-a-date' }), /Invalid startsAt/);
  assert.throws(() => normalizeEntitlement({ ...sampleEntitlements()[0], startsAt: null }), /Invalid startsAt/);
  assert.throws(() => normalizeEntitlement({ ...sampleEntitlements()[0], expiresAt: OCT_START }), /must be after startsAt/);
  assert.throws(() => normalizeEntitlement({ ...sampleEntitlements()[0], label: 'x'.repeat(121) }), /Invalid label/);

  // syncAndReconcile validation errors
  assert.equal((await adapter.syncAndReconcile(OWNER, {})).status, 400);
  assert.equal((await adapter.syncAndReconcile(OWNER, { entitlements: [] })).status, 400);
  assert.equal((await adapter.syncAndReconcile(OWNER, { entitlements: sampleEntitlements(), cardTransactions: 'bad' })).status, 400);
  assert.equal((await adapter.syncAndReconcile(OWNER, {
    entitlements: [sampleEntitlements()[0], sampleEntitlements()[0]]
  })).status, 400);
  assert.equal((await adapter.syncAndReconcile(OWNER, {
    entitlements: sampleEntitlements(),
    cardTransactions: [{ id: 'tx1', amountCents: -10, postedAt: OCT_MID }]
  })).status, 400);
  assert.equal((await adapter.syncAndReconcile(OWNER, {
    entitlements: sampleEntitlements(),
    cardTransactions: [null]
  })).status, 400);

  // recordManualFallback validation errors
  assert.equal((await adapter.recordManualFallback(OWNER, null)).status, 400);
  assert.equal((await adapter.recordManualFallback(OWNER, {
    kind: 'unknown',
    idempotencyKey: 'k-bad',
    entitlementId: 'dashpass-2026-10-restaurant',
    accountId: 'acct-consumer',
    category: DOORDASH_PROMO_CATEGORIES.RESTAURANT
  })).status, 400);
  assert.equal((await adapter.recordManualFallback(OWNER, {
    kind: 'redemption',
    idempotencyKey: 'k-bad-redeem',
    entitlementId: 'dashpass-2026-10-restaurant',
    accountId: 'acct-consumer',
    category: DOORDASH_PROMO_CATEGORIES.RESTAURANT,
    orderId: 'ord-1',
    redeemedAt: OCT_MID,
    promoAppliedCents: 1000,
    cardChargeCents: -1
  })).status, 400);
  // Also test ISO string timestamps in entitlement & manual entry
  const isoRes = await adapter.syncAndReconcile(OWNER, {
    entitlements: [{
      id: 'iso-ent',
      accountId: 'acct-consumer',
      category: DOORDASH_PROMO_CATEGORIES.RESTAURANT,
      perOrderLimitCents: 500,
      maxRedemptions: 1,
      startsAt: '2026-10-01T00:00:00.000Z',
      expiresAt: '2026-11-01T00:00:00.000Z'
    }]
  });
  assert.equal(isoRes.ok, true);
  assert.equal(isoRes.entitlements[0].startsAt, OCT_START);
});

test('prevents double-counting across overlapping entitlements and merges multi-source redemptions', async () => {
  const adapter = createDoorDashBenefitsAdapter({
    enabled: true,
    authorize: allowOwner,
    now: () => OCT_MID,
    receiptProvider: {
      async fetchReceipts() {
        return {
          syncedAt: OCT_MID - 1000,
          receipts: [
            // Untagged order should only be allocated once (to earliest-expiring eligible promo).
            {
              orderId: 'untagged-nonrest-1',
              accountId: 'acct-consumer',
              category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
              redeemedAt: Date.parse('2026-10-06T12:00:00.000Z'),
              promoAppliedCents: 1000,
              cardChargeCents: 0
            },
            // Same orderId as manual entry below (without entitlementId): receipt priority wins while keeping explicit attribution.
            {
              orderId: 'tagged-nonrest-2',
              accountId: 'acct-consumer',
              category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
              redeemedAt: Date.parse('2026-10-12T12:00:00.000Z'),
              promoAppliedCents: 1000,
              cardChargeCents: 200
            }
          ]
        };
      }
    }
  });

  // Manual entry explicitly tags tagged-nonrest-2 to the later-expiring promo and adds a 2nd manual order for it.
  await adapter.recordManualFallback(OWNER, {
    kind: 'redemption',
    idempotencyKey: 'tag-key-1',
    entitlementId: 'promo-later',
    accountId: 'acct-consumer',
    category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
    orderId: 'tagged-nonrest-2',
    redeemedAt: Date.parse('2026-10-12T12:00:00.000Z'),
    promoAppliedCents: 1000,
    cardChargeCents: 200
  });
  await adapter.recordManualFallback(OWNER, {
    kind: 'redemption',
    idempotencyKey: 'tag-key-2',
    entitlementId: 'promo-later',
    accountId: 'acct-consumer',
    category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
    orderId: 'manual-only-nonrest-3',
    redeemedAt: Date.parse('2026-10-14T12:00:00.000Z'),
    promoAppliedCents: 1000,
    cardChargeCents: 0
  });

  const res = await adapter.syncAndReconcile(OWNER, {
    entitlements: [
      {
        id: 'promo-later',
        accountId: 'acct-consumer',
        category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
        perOrderLimitCents: 1000,
        maxRedemptions: 2,
        startsAt: OCT_START,
        expiresAt: OCT_END
      },
      {
        id: 'promo-earlier',
        accountId: 'acct-consumer',
        category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
        perOrderLimitCents: 1000,
        maxRedemptions: 1,
        startsAt: OCT_START,
        expiresAt: Date.parse('2026-10-20T00:00:00.000Z')
      },
      {
        id: 'promo-unclaimed',
        accountId: 'acct-consumer',
        category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
        perOrderLimitCents: 1000,
        maxRedemptions: 1,
        startsAt: OCT_START,
        expiresAt: Date.parse('2026-11-15T00:00:00.000Z')
      }
    ]
  });

  assert.equal(res.ok, true);
  const earlier = res.entitlements.find(e => e.entitlementId === 'promo-earlier');
  const later = res.entitlements.find(e => e.entitlementId === 'promo-later');
  const unclaimed = res.entitlements.find(e => e.entitlementId === 'promo-unclaimed');

  // Earlier-expiring promo claims the single untagged order.
  assert.equal(earlier.status, BENEFIT_EVIDENCE_STATUS.VERIFIED_REDEEMED);
  assert.equal(earlier.redemptionsUsed, 1);
  assert.equal(earlier.redemptions[0].orderId, 'untagged-nonrest-1');

  // Later promo gets its two explicitly tagged orders (receipt + manual) with receipt winning authoritative source.
  assert.equal(later.status, BENEFIT_EVIDENCE_STATUS.VERIFIED_REDEEMED);
  assert.equal(later.redemptionsUsed, 2);
  assert.equal(later.evidenceSource, EVIDENCE_SOURCES.RECEIPT);
  assert.equal(later.redemptions[0].source, EVIDENCE_SOURCES.RECEIPT);
  assert.equal(later.redemptions[1].source, EVIDENCE_SOURCES.MANUAL);

  // Third overlapping promo must NOT double-count any of the above orders.
  assert.equal(unclaimed.redemptionsUsed, 0);
  assert.equal(unclaimed.redemptionsRemaining, 1);
  assert.equal(unclaimed.status, BENEFIT_EVIDENCE_STATUS.LIKELY_UNUSED);
});

test('composite order keys with colons never collide across separate accounts', async () => {
  const sameTime = Date.parse('2026-10-07T12:00:00.000Z');
  const adapter = createDoorDashBenefitsAdapter({
    enabled: true,
    authorize: allowOwner,
    now: () => OCT_MID,
    receiptProvider: {
      async fetchReceipts() {
        return {
          syncedAt: OCT_MID - 1000,
          receipts: [
            {
              orderId: 'c',
              accountId: 'a::b',
              category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
              redeemedAt: sameTime,
              promoAppliedCents: 1000,
              cardChargeCents: 200
            },
            {
              orderId: 'b::c',
              accountId: 'a',
              category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
              redeemedAt: sameTime,
              promoAppliedCents: 800,
              cardChargeCents: 450
            }
          ]
        };
      }
    }
  });

  const res = await adapter.syncAndReconcile(OWNER, {
    entitlements: [
      {
        id: 'ent-ab',
        accountId: 'a::b',
        category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
        perOrderLimitCents: 1000,
        maxRedemptions: 1,
        startsAt: OCT_START,
        expiresAt: OCT_END
      },
      {
        id: 'ent-a',
        accountId: 'a',
        category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
        perOrderLimitCents: 1000,
        maxRedemptions: 1,
        startsAt: OCT_START,
        expiresAt: OCT_END
      }
    ],
    cardTransactions: [
      { id: 'tx-ab', accountId: 'a::b', amountCents: 200, postedAt: sameTime + 3_600_000 },
      { id: 'tx-a', accountId: 'a', amountCents: 450, postedAt: sameTime + 3_600_000 }
    ]
  });

  assert.equal(res.ok, true);
  assert.equal(res.cardReconciliation.matchedCount, 2);
  const entAb = res.entitlements.find(e => e.entitlementId === 'ent-ab');
  const entA = res.entitlements.find(e => e.entitlementId === 'ent-a');
  assert.equal(entAb.status, BENEFIT_EVIDENCE_STATUS.VERIFIED_REDEEMED);
  assert.equal(entAb.redemptions[0].orderId, 'c');
  assert.equal(entAb.redemptions[0].cardTransactionId, 'tx-ab');
  assert.equal(entA.status, BENEFIT_EVIDENCE_STATUS.VERIFIED_REDEEMED);
  assert.equal(entA.redemptions[0].orderId, 'b::c');
  assert.equal(entA.redemptions[0].cardTransactionId, 'tx-a');
});

test('card reconciliation is input-order independent and preserves maximum one-to-one matches', async () => {
  // Case 1: Equal-charge orders on Oct 5 and Oct 10 with reversed transactions [Oct 11, Oct 6].
  const adapter1 = createDoorDashBenefitsAdapter({
    enabled: true,
    authorize: allowOwner,
    now: () => OCT_MID,
    receiptProvider: {
      async fetchReceipts() {
        return {
          syncedAt: OCT_MID - 1000,
          receipts: [
            {
              orderId: 'order-oct-5',
              accountId: 'acct-consumer',
              category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
              redeemedAt: Date.parse('2026-10-05T12:00:00.000Z'),
              promoAppliedCents: 1000,
              cardChargeCents: 1240
            },
            {
              orderId: 'order-oct-10',
              accountId: 'acct-consumer',
              category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
              redeemedAt: Date.parse('2026-10-10T12:00:00.000Z'),
              promoAppliedCents: 1000,
              cardChargeCents: 1240
            }
          ]
        };
      }
    }
  });

  const txOct6 = { id: 'tx-oct-6', accountId: 'acct-consumer', amountCents: 1240, postedAt: Date.parse('2026-10-06T12:00:00.000Z') };
  const txOct11 = { id: 'tx-oct-11', accountId: 'acct-consumer', amountCents: 1240, postedAt: Date.parse('2026-10-11T12:00:00.000Z') };
  const nonRestOnly = [sampleEntitlements()[1]];

  const reversedRes = await adapter1.syncAndReconcile(OWNER, {
    entitlements: nonRestOnly,
    cardTransactions: [txOct11, txOct6]
  });
  const forwardRes = await adapter1.syncAndReconcile(OWNER, {
    entitlements: nonRestOnly,
    cardTransactions: [txOct6, txOct11]
  });

  for (const res of [reversedRes, forwardRes]) {
    assert.equal(res.cardReconciliation.matchedCount, 2);
    assert.equal(res.cardReconciliation.unmatchedTransactions.length, 0);
    assert.equal(res.entitlements[0].redemptions[0].cardTransactionId, 'tx-oct-6');
    assert.equal(res.entitlements[0].redemptions[1].cardTransactionId, 'tx-oct-11');
  }

  // Case 2: Mixed generic (accountId: null) and account-specific charges at identical timestamps
  // require augmenting-path reassignment; an extra competing order remains awaiting_card_settlement.
  const oct5 = Date.parse('2026-10-05T12:00:00.000Z');
  const oct6 = Date.parse('2026-10-06T10:00:00.000Z');
  const adapter2 = createDoorDashBenefitsAdapter({
    enabled: true,
    authorize: allowOwner,
    now: () => OCT_MID,
    receiptProvider: {
      async fetchReceipts() {
        return {
          syncedAt: OCT_MID - 1000,
          receipts: [
            {
              orderId: 'order-a-1',
              accountId: 'acct-a',
              category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
              redeemedAt: oct5,
              promoAppliedCents: 1000,
              cardChargeCents: 1240
            },
            {
              orderId: 'order-b-1',
              accountId: 'acct-b',
              category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
              redeemedAt: oct5,
              promoAppliedCents: 1000,
              cardChargeCents: 1240
            },
            {
              orderId: 'order-b-2',
              accountId: 'acct-b',
              category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
              redeemedAt: oct5,
              promoAppliedCents: 1000,
              cardChargeCents: 1240
            }
          ]
        };
      }
    }
  });

  const multiRes = await adapter2.syncAndReconcile(OWNER, {
    entitlements: [
      {
        id: 'ent-acct-a',
        accountId: 'acct-a',
        category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
        perOrderLimitCents: 1000,
        maxRedemptions: 1,
        startsAt: OCT_START,
        expiresAt: OCT_END
      },
      {
        id: 'ent-acct-b',
        accountId: 'acct-b',
        category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
        perOrderLimitCents: 1000,
        maxRedemptions: 2,
        startsAt: OCT_START,
        expiresAt: OCT_END
      }
    ],
    cardTransactions: [
      { id: 'tx-b-acct-a', accountId: 'acct-a', amountCents: 1240, postedAt: oct6 },
      { id: 'tx-a-generic', amountCents: 1240, postedAt: oct6 },
      { id: 'tx-c-unmatched', accountId: 'acct-b', amountCents: 9999, postedAt: oct6 }
    ]
  });

  assert.equal(multiRes.cardReconciliation.matchedCount, 2);
  assert.equal(multiRes.cardReconciliation.unmatchedTransactions.length, 1);
  assert.equal(multiRes.cardReconciliation.unmatchedTransactions[0].id, 'tx-c-unmatched');
  const entA = multiRes.entitlements.find(e => e.entitlementId === 'ent-acct-a');
  const entB = multiRes.entitlements.find(e => e.entitlementId === 'ent-acct-b');
  assert.equal(entA.redemptions[0].cardTransactionId, 'tx-b-acct-a');
  assert.equal(entB.redemptions[0].cardTransactionId, 'tx-a-generic');
  assert.equal(entB.redemptions[1].reconciliationState, 'awaiting_card_settlement');
  assert.equal(entB.redemptions[1].cardTransactionId, null);
});

test('caps applied promo value by order subtotal as well as per-order limit and tracks forfeited remainder', async () => {
  const adapter = createDoorDashBenefitsAdapter({
    enabled: true,
    authorize: allowOwner,
    now: () => OCT_MID,
    receiptProvider: {
      async fetchReceipts() {
        return {
          syncedAt: OCT_MID - 1000,
          receipts: [
            {
              orderId: 'subtotal-cap-1',
              accountId: 'acct-consumer',
              category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
              redeemedAt: Date.parse('2026-10-05T12:00:00.000Z'),
              promoAppliedCents: 1000,
              subtotalCents: 650,
              cardChargeCents: 0
            },
            {
              orderId: 'subtotal-and-limit-cap-2',
              accountId: 'acct-consumer',
              category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
              redeemedAt: Date.parse('2026-10-08T12:00:00.000Z'),
              promoAppliedCents: 1500,
              subtotalCents: 650,
              cardChargeCents: 175
            }
          ]
        };
      }
    }
  });

  const res = await adapter.syncAndReconcile(OWNER, {
    entitlements: [sampleEntitlements()[1]],
    cardTransactions: [
      { id: 'tx-tax-tip', accountId: 'acct-consumer', amountCents: 175, postedAt: Date.parse('2026-10-09T10:00:00.000Z') }
    ]
  });

  assert.equal(res.ok, true);
  const nonRest = res.entitlements[0];
  assert.equal(nonRest.status, BENEFIT_EVIDENCE_STATUS.VERIFIED_REDEEMED);
  assert.equal(nonRest.redemptionsUsed, 2);
  assert.equal(nonRest.redeemedValueCents, 1300);

  const first = nonRest.redemptions[0];
  assert.equal(first.subtotalCents, 650);
  assert.equal(first.appliedValueCents, 650);
  assert.equal(first.cappedByPerOrderLimit, false);
  assert.equal(first.cappedBySubtotal, true);
  assert.equal(first.unutilizedPerOrderCents, 350);

  const second = nonRest.redemptions[1];
  assert.equal(second.subtotalCents, 650);
  assert.equal(second.appliedValueCents, 650);
  assert.equal(second.cappedByPerOrderLimit, true);
  assert.equal(second.cappedBySubtotal, true);
  assert.equal(second.unutilizedPerOrderCents, 350);
  assert.equal(second.cardTransactionId, 'tx-tax-tip');
});

test('atomic store contract enforces cross-instance idempotency, conflict rejection, and malformed response fail-closed', async () => {
  const backing = new Map();
  let insertCount = 0;
  const sharedStore = {
    async putManualEntryIfAbsent(entry) {
      await new Promise(r => setTimeout(r, 5));
      const existing = backing.get(entry.idempotencyKey);
      if (existing) return { created: false, existing };
      insertCount++;
      backing.set(entry.idempotencyKey, entry);
      await new Promise(r => setTimeout(r, 5));
      return { created: true, entry };
    },
    async listManualEntries(accountIds) {
      const allowed = new Set(accountIds);
      return [...backing.values()].filter(e => allowed.has(e.accountId));
    }
  };

  const adapterA = createDoorDashBenefitsAdapter({ enabled: true, authorize: allowOwner, store: sharedStore, now: () => OCT_MID });
  const adapterB = createDoorDashBenefitsAdapter({ enabled: true, authorize: allowOwner, store: sharedStore, now: () => OCT_MID });

  const basePayload = {
    kind: 'confirm_unused',
    idempotencyKey: 'cross-instance-dup',
    entitlementId: 'dashpass-2026-10-restaurant',
    accountId: 'acct-consumer',
    category: DOORDASH_PROMO_CATEGORIES.RESTAURANT,
    attestedAt: OCT_MID
  };

  const [dupA, dupB] = await Promise.all([
    adapterA.recordManualFallback(OWNER, basePayload),
    adapterB.recordManualFallback(OWNER, basePayload)
  ]);
  assert.equal(insertCount, 1);
  assert.equal([dupA, dupB].filter(r => r.ok && !r.deduplicated).length, 1);
  assert.equal([dupA, dupB].filter(r => r.ok && r.deduplicated).length, 1);

  const [conflictA, conflictB] = await Promise.all([
    adapterA.recordManualFallback(OWNER, { ...basePayload, idempotencyKey: 'cross-instance-conflict', attestedAt: OCT_MID }),
    adapterB.recordManualFallback(OWNER, { ...basePayload, idempotencyKey: 'cross-instance-conflict', attestedAt: OCT_MID + 1000 })
  ]);
  assert.equal(insertCount, 2);
  assert.equal([conflictA, conflictB].filter(r => r.ok && !r.deduplicated).length, 1);
  assert.equal([conflictA, conflictB].filter(r => !r.ok && r.status === 409).length, 1);

  const defaultStoreAdapter = createDoorDashBenefitsAdapter({ enabled: true, authorize: allowOwner, now: () => OCT_MID });
  const firstDefault = await defaultStoreAdapter.recordManualFallback(OWNER, basePayload);
  const secondDefault = await defaultStoreAdapter.recordManualFallback(OWNER, basePayload);
  assert.equal(firstDefault.ok && !firstDefault.deduplicated, true);
  assert.equal(secondDefault.ok && secondDefault.deduplicated, true);

  const malformedResponses = [
    null,
    { created: 'yes', entry: basePayload },
    { created: true, entry: null },
    { created: false, existing: { ...basePayload, idempotencyKey: 'wrong-key' } }
  ];
  for (const response of malformedResponses) {
    const badStoreAdapter = createDoorDashBenefitsAdapter({
      enabled: true,
      authorize: allowOwner,
      now: () => OCT_MID,
      store: {
        async putManualEntryIfAbsent() { return response; },
        async listManualEntries() { return []; }
      }
    });
    const res = await badStoreAdapter.recordManualFallback(OWNER, basePayload);
    assert.equal(res.ok, false);
    assert.equal(res.status, 503);
    assert.equal(res.error, 'Benefits store unavailable');
  }
});

test('malformed provider batch discards all records regardless of item order', async () => {
  const validDirect = {
    orderId: 'valid-direct-1',
    accountId: 'acct-consumer',
    category: DOORDASH_PROMO_CATEGORIES.RESTAURANT,
    redeemedAt: OCT_START + 1000,
    promoAppliedCents: 1500,
    cardChargeCents: 0
  };
  const validReceipt = {
    orderId: 'valid-receipt-1',
    accountId: 'acct-consumer',
    category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
    redeemedAt: OCT_START + 2000,
    promoAppliedCents: 1000,
    cardChargeCents: 0
  };
  const malformed = { orderId: 'bad order!', accountId: 'acct-consumer' };

  for (const [directBatch, receiptBatch] of [
    [[validDirect, malformed], [validReceipt, malformed]],
    [[malformed, validDirect], [malformed, validReceipt]]
  ]) {
    const adapter = createDoorDashBenefitsAdapter({
      enabled: true,
      authorize: allowOwner,
      now: () => OCT_MID,
      directProvider: {
        async fetchAccountSnapshot() {
          return { fetchedAt: OCT_MID, redemptions: directBatch };
        }
      },
      receiptProvider: {
        async fetchReceipts() {
          return { syncedAt: OCT_MID, receipts: receiptBatch };
        }
      }
    });

    const res = await adapter.syncAndReconcile(OWNER, { entitlements: sampleEntitlements() });
    assert.equal(res.ok, true);
    assert.equal(res.capabilities.directAccountApi.state, 'error');
    assert.equal(res.capabilities.receiptEvidence.state, 'error');
    for (const item of res.entitlements) {
      assert.equal(item.redemptionsUsed, 0);
      assert.equal(item.status, BENEFIT_EVIDENCE_STATUS.UNVERIFIED);
    }
  }
});

test('future-dated redemptions after evaluatedAt are excluded from allocation and card reconciliation', async () => {
  let currentTime = OCT_MID;
  const adapter = createDoorDashBenefitsAdapter({
    enabled: true,
    authorize: allowOwner,
    now: () => currentTime,
    directProvider: {
      async fetchAccountSnapshot() {
        return {
          fetchedAt: currentTime,
          redemptions: [
            {
              orderId: 'future-direct-order',
              accountId: 'acct-consumer',
              category: DOORDASH_PROMO_CATEGORIES.RESTAURANT,
              redeemedAt: OCT_MID + 1,
              promoAppliedCents: 1500,
              cardChargeCents: 500
            }
          ]
        };
      }
    },
    receiptProvider: {
      async fetchReceipts() {
        return {
          syncedAt: currentTime,
          receipts: [
            {
              orderId: 'exact-now-receipt',
              accountId: 'acct-consumer',
              category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
              redeemedAt: OCT_MID,
              promoAppliedCents: 1000,
              cardChargeCents: 0
            }
          ]
        };
      }
    }
  });

  await adapter.recordManualFallback(OWNER, {
    kind: 'redemption',
    idempotencyKey: 'future-manual-key',
    entitlementId: 'dashpass-2026-10-non-restaurant',
    accountId: 'acct-consumer',
    category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
    orderId: 'future-manual-order',
    redeemedAt: OCT_MID + 60_000,
    promoAppliedCents: 1000,
    cardChargeCents: 0
  });

  const atMid = await adapter.syncAndReconcile(OWNER, {
    entitlements: sampleEntitlements(),
    cardTransactions: [
      { id: 'card-tx-future-match', accountId: 'acct-consumer', amountCents: 500, postedAt: OCT_MID }
    ]
  });
  const restAtMid = atMid.entitlements.find(e => e.entitlementId === 'dashpass-2026-10-restaurant');
  const nonRestAtMid = atMid.entitlements.find(e => e.entitlementId === 'dashpass-2026-10-non-restaurant');
  assert.equal(restAtMid.redemptionsUsed, 0);
  assert.equal(restAtMid.status, BENEFIT_EVIDENCE_STATUS.VERIFIED_UNUSED);
  assert.equal(atMid.cardReconciliation.matchedCount, 0);
  assert.equal(atMid.cardReconciliation.unmatchedTransactions.length, 1);
  assert.equal(nonRestAtMid.redemptionsUsed, 1);
  assert.equal(nonRestAtMid.redemptionsRemaining, 1);

  currentTime = OCT_MID + 60_000;
  const later = await adapter.syncAndReconcile(OWNER, {
    entitlements: sampleEntitlements(),
    cardTransactions: [
      { id: 'card-tx-future-match', accountId: 'acct-consumer', amountCents: 500, postedAt: OCT_MID }
    ]
  });
  const restLater = later.entitlements.find(e => e.entitlementId === 'dashpass-2026-10-restaurant');
  const nonRestLater = later.entitlements.find(e => e.entitlementId === 'dashpass-2026-10-non-restaurant');
  assert.equal(restLater.status, BENEFIT_EVIDENCE_STATUS.VERIFIED_REDEEMED);
  assert.equal(later.cardReconciliation.matchedCount, 1);
  assert.equal(nonRestLater.status, BENEFIT_EVIDENCE_STATUS.VERIFIED_REDEEMED);
  assert.equal(nonRestLater.redemptionsUsed, 2);
});

test('manual confirm_unused honors remainingCount, reconciles subsequent redemptions, and flags conflicting counts', async () => {
  let currentTime = OCT_MID;
  let receipts = [];
  let receiptSyncedAt = OCT_MID;

  const adapter = createDoorDashBenefitsAdapter({
    enabled: true,
    authorize: allowOwner,
    now: () => currentTime,
    freshnessWindowMs: 3_600_000,
    receiptProvider: {
      async fetchReceipts() {
        return { syncedAt: receiptSyncedAt, receipts };
      }
    }
  });

  const twoUseEntitlement = [sampleEntitlements()[1]];

  await adapter.recordManualFallback(OWNER, {
    kind: 'confirm_unused',
    idempotencyKey: 'attested-count-1',
    entitlementId: 'dashpass-2026-10-non-restaurant',
    accountId: 'acct-consumer',
    category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
    attestedAt: OCT_MID - 20_000,
    remainingCount: 1
  });

  const attestedRes = await adapter.syncAndReconcile(OWNER, { entitlements: twoUseEntitlement });
  const item1 = attestedRes.entitlements[0];
  assert.equal(item1.status, BENEFIT_EVIDENCE_STATUS.VERIFIED_UNUSED);
  assert.equal(item1.evidenceSource, EVIDENCE_SOURCES.MANUAL);
  assert.equal(item1.redemptionsRemaining, 1);
  assert.equal(item1.redemptionsUsed, 1);
  assert.equal(item1.partiallyRedeemed, true);
  assert.equal(item1.remainingValueCents, 1000);
  assert.equal(item1.redeemedValueCents, 0);
  assert.equal(attestedRes.totals.remainingValueCents, 1000);

  receipts = [
    {
      orderId: 'after-attest-order-1',
      accountId: 'acct-consumer',
      category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
      redeemedAt: OCT_MID - 5_000,
      promoAppliedCents: 1000,
      cardChargeCents: 0
    }
  ];
  const exhaustedRes = await adapter.syncAndReconcile(OWNER, { entitlements: twoUseEntitlement });
  const exhausted = exhaustedRes.entitlements[0];
  assert.equal(exhausted.status, BENEFIT_EVIDENCE_STATUS.VERIFIED_REDEEMED);
  assert.equal(exhausted.redemptionsRemaining, 0);
  assert.equal(exhausted.redemptionsUsed, 2);
  assert.equal(exhausted.remainingValueCents, 0);
  assert.equal(exhausted.redeemedValueCents, 1000);

  const threeUseAdapter = createDoorDashBenefitsAdapter({
    enabled: true,
    authorize: allowOwner,
    now: () => currentTime,
    freshnessWindowMs: 3_600_000,
    receiptProvider: {
      async fetchReceipts() {
        return {
          syncedAt: OCT_MID,
          receipts: [
            {
              orderId: 'three-use-order-1',
              accountId: 'acct-consumer',
              category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
              redeemedAt: OCT_MID - 5_000,
              promoAppliedCents: 1000,
              cardChargeCents: 200
            }
          ]
        };
      }
    }
  });
  await threeUseAdapter.recordManualFallback(OWNER, {
    kind: 'confirm_unused',
    idempotencyKey: 'three-use-attest',
    entitlementId: 'promo-three-use',
    accountId: 'acct-consumer',
    category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
    attestedAt: OCT_MID - 20_000,
    remainingCount: 2
  });
  const threeUseRes = await threeUseAdapter.syncAndReconcile(OWNER, {
    entitlements: [{
      id: 'promo-three-use',
      accountId: 'acct-consumer',
      category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
      perOrderLimitCents: 1000,
      maxRedemptions: 3,
      startsAt: OCT_START,
      expiresAt: OCT_END
    }]
  });
  assert.equal(threeUseRes.entitlements[0].redemptionsRemaining, 1);
  assert.equal(threeUseRes.entitlements[0].redemptionsUsed, 2);
  assert.equal(threeUseRes.entitlements[0].remainingValueCents, 1000);
  assert.equal(threeUseRes.entitlements[0].status, BENEFIT_EVIDENCE_STATUS.LIKELY_UNUSED);
  assert.equal(threeUseRes.entitlements[0].evidenceSource, EVIDENCE_SOURCES.RECEIPT);

  const conflictAdapter = createDoorDashBenefitsAdapter({
    enabled: true,
    authorize: allowOwner,
    now: () => currentTime,
    freshnessWindowMs: 3_600_000,
    receiptProvider: {
      async fetchReceipts() {
        return { syncedAt: receiptSyncedAt, receipts };
      }
    }
  });
  receipts = [];
  await conflictAdapter.recordManualFallback(OWNER, {
    kind: 'confirm_unused',
    idempotencyKey: 'conflict-over-limit',
    entitlementId: 'dashpass-2026-10-non-restaurant',
    accountId: 'acct-consumer',
    category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
    attestedAt: OCT_MID - 10_000,
    remainingCount: 3
  });
  const overLimitRes = await conflictAdapter.syncAndReconcile(OWNER, { entitlements: twoUseEntitlement });
  assert.equal(overLimitRes.entitlements[0].status, BENEFIT_EVIDENCE_STATUS.UNVERIFIED);
  assert.equal(overLimitRes.entitlements[0].evidenceSource, EVIDENCE_SOURCES.MANUAL);
  assert.equal(overLimitRes.entitlements[0].redemptionsRemaining, 2);
  assert.match(overLimitRes.entitlements[0].reason, /conflicts/);

  receipts = [
    {
      orderId: 'prior-order-1',
      accountId: 'acct-consumer',
      category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
      redeemedAt: OCT_MID - 15_000,
      promoAppliedCents: 1000,
      cardChargeCents: 0
    }
  ];
  await conflictAdapter.recordManualFallback(OWNER, {
    kind: 'confirm_unused',
    idempotencyKey: 'conflict-with-recorded',
    entitlementId: 'dashpass-2026-10-non-restaurant',
    accountId: 'acct-consumer',
    category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
    attestedAt: OCT_MID - 5_000,
    remainingCount: 2
  });
  const recordedConflictRes = await conflictAdapter.syncAndReconcile(OWNER, { entitlements: twoUseEntitlement });
  assert.equal(recordedConflictRes.entitlements[0].status, BENEFIT_EVIDENCE_STATUS.UNVERIFIED);
  assert.equal(recordedConflictRes.entitlements[0].redemptionsRemaining, 1);

  await conflictAdapter.recordManualFallback(OWNER, {
    kind: 'confirm_unused',
    idempotencyKey: 'conflict-resolved',
    entitlementId: 'dashpass-2026-10-non-restaurant',
    accountId: 'acct-consumer',
    category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
    attestedAt: OCT_MID,
    remainingCount: 1
  });
  const resolvedRes = await conflictAdapter.syncAndReconcile(OWNER, { entitlements: twoUseEntitlement });
  assert.equal(resolvedRes.entitlements[0].status, BENEFIT_EVIDENCE_STATUS.VERIFIED_UNUSED);
  assert.equal(resolvedRes.entitlements[0].redemptionsRemaining, 1);
  assert.equal(resolvedRes.entitlements[0].remainingValueCents, 1000);
});

test('fresh or newer manual confirmation supersedes stale direct snapshot while newer fresh direct retains precedence', async () => {
  let currentTime = OCT_MID;
  let directFetchedAt = OCT_MID - 3 * 86_400_000;

  const adapter = createDoorDashBenefitsAdapter({
    enabled: true,
    authorize: allowOwner,
    now: () => currentTime,
    freshnessWindowMs: 3_600_000,
    directProvider: {
      async fetchAccountSnapshot() {
        return {
          fetchedAt: directFetchedAt,
          confirmedAccountIds: ['acct-consumer'],
          redemptions: []
        };
      }
    }
  });

  const twoUseEntitlement = [sampleEntitlements()[1]];

  await adapter.recordManualFallback(OWNER, {
    kind: 'confirm_unused',
    idempotencyKey: 'fresh-manual-1',
    entitlementId: 'dashpass-2026-10-non-restaurant',
    accountId: 'acct-consumer',
    category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
    attestedAt: OCT_MID - 1_000,
    remainingCount: 1
  });
  const supersededRes = await adapter.syncAndReconcile(OWNER, { entitlements: twoUseEntitlement });
  assert.equal(supersededRes.entitlements[0].status, BENEFIT_EVIDENCE_STATUS.VERIFIED_UNUSED);
  assert.equal(supersededRes.entitlements[0].evidenceSource, EVIDENCE_SOURCES.MANUAL);
  assert.equal(supersededRes.entitlements[0].freshness.isFresh, true);
  assert.equal(supersededRes.entitlements[0].redemptionsRemaining, 1);
  assert.equal(supersededRes.entitlements[0].remainingValueCents, 1000);

  directFetchedAt = OCT_MID - 60_000;
  const newerManualRes = await adapter.syncAndReconcile(OWNER, { entitlements: twoUseEntitlement });
  assert.equal(newerManualRes.entitlements[0].status, BENEFIT_EVIDENCE_STATUS.VERIFIED_UNUSED);
  assert.equal(newerManualRes.entitlements[0].evidenceSource, EVIDENCE_SOURCES.MANUAL);
  assert.equal(newerManualRes.entitlements[0].redemptionsRemaining, 1);

  directFetchedAt = OCT_MID;
  const newerDirectRes = await adapter.syncAndReconcile(OWNER, { entitlements: twoUseEntitlement });
  assert.equal(newerDirectRes.entitlements[0].status, BENEFIT_EVIDENCE_STATUS.VERIFIED_UNUSED);
  assert.equal(newerDirectRes.entitlements[0].evidenceSource, EVIDENCE_SOURCES.DIRECT_API);
  assert.equal(newerDirectRes.entitlements[0].redemptionsRemaining, 2);

  currentTime = OCT_MID + 3_600_000;
  directFetchedAt = currentTime - 1_000;
  const freshDirectStaleManual = await adapter.syncAndReconcile(OWNER, { entitlements: twoUseEntitlement });
  assert.equal(freshDirectStaleManual.entitlements[0].status, BENEFIT_EVIDENCE_STATUS.VERIFIED_UNUSED);
  assert.equal(freshDirectStaleManual.entitlements[0].evidenceSource, EVIDENCE_SOURCES.DIRECT_API);

  currentTime = OCT_MID + 10_000_000;
  directFetchedAt = OCT_MID - 500_000;
  const bothStaleRes = await adapter.syncAndReconcile(OWNER, { entitlements: twoUseEntitlement });
  assert.equal(bothStaleRes.entitlements[0].status, BENEFIT_EVIDENCE_STATUS.LIKELY_UNUSED);
  assert.equal(bothStaleRes.entitlements[0].evidenceSource, EVIDENCE_SOURCES.MANUAL);

  currentTime = OCT_END + 2_000;
  directFetchedAt = OCT_END - 1_000;
  await adapter.recordManualFallback(OWNER, {
    kind: 'confirm_unused',
    idempotencyKey: 'post-expiry-manual',
    entitlementId: 'dashpass-2026-10-non-restaurant',
    accountId: 'acct-consumer',
    category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
    attestedAt: OCT_END + 1_000,
    remainingCount: 1
  });
  const expiredRes = await adapter.syncAndReconcile(OWNER, { entitlements: twoUseEntitlement });
  assert.equal(expiredRes.entitlements[0].status, BENEFIT_EVIDENCE_STATUS.VERIFIED_UNUSED);
  assert.equal(expiredRes.entitlements[0].evidenceSource, EVIDENCE_SOURCES.MANUAL);
  assert.equal(expiredRes.entitlements[0].expiredUnusedValueCents, 1000);
});

test('out-of-window and future-dated confirmations are ignored for unused status and never marked fresh', async () => {
  let currentTime = OCT_START + 1_000;
  let directFetchedAt = OCT_START - 1_000;
  let receiptSyncedAt = OCT_START - 1_000;

  const adapter = createDoorDashBenefitsAdapter({
    enabled: true,
    authorize: allowOwner,
    now: () => currentTime,
    freshnessWindowMs: 3_600_000,
    directProvider: {
      async fetchAccountSnapshot() {
        return {
          fetchedAt: directFetchedAt,
          confirmedAccountIds: ['acct-consumer'],
          redemptions: []
        };
      }
    },
    receiptProvider: {
      async fetchReceipts() {
        return {
          syncedAt: receiptSyncedAt,
          syncedAccountIds: ['acct-consumer'],
          receipts: []
        };
      }
    }
  });

  const twoUseEntitlement = [sampleEntitlements()[1]];

  const preWindowRes = await adapter.syncAndReconcile(OWNER, { entitlements: twoUseEntitlement });
  assert.equal(preWindowRes.entitlements[0].status, BENEFIT_EVIDENCE_STATUS.UNVERIFIED);
  assert.equal(preWindowRes.entitlements[0].evidenceSource, EVIDENCE_SOURCES.NONE);

  currentTime = OCT_MID;
  directFetchedAt = OCT_MID + 60_000;
  receiptSyncedAt = OCT_MID + 60_000;
  await adapter.recordManualFallback(OWNER, {
    kind: 'confirm_unused',
    idempotencyKey: 'future-manual-1',
    entitlementId: 'dashpass-2026-10-non-restaurant',
    accountId: 'acct-consumer',
    category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
    attestedAt: OCT_MID + 60_000,
    remainingCount: 1
  });

  const futureRes = await adapter.syncAndReconcile(OWNER, { entitlements: twoUseEntitlement });
  assert.equal(futureRes.capabilities.directAccountApi.isFresh, false);
  assert.equal(futureRes.capabilities.receiptEvidence.isFresh, false);
  assert.equal(futureRes.entitlements[0].status, BENEFIT_EVIDENCE_STATUS.UNVERIFIED);
  assert.equal(futureRes.entitlements[0].evidenceSource, EVIDENCE_SOURCES.NONE);
  assert.equal(futureRes.entitlements[0].redemptionsRemaining, 2);
  assert.equal(futureRes.entitlements[0].freshness.isFresh, false);

  directFetchedAt = OCT_START - 1_000;
  await adapter.recordManualFallback(OWNER, {
    kind: 'confirm_unused',
    idempotencyKey: 'in-window-manual-1',
    entitlementId: 'dashpass-2026-10-non-restaurant',
    accountId: 'acct-consumer',
    category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
    attestedAt: OCT_MID - 1_000,
    remainingCount: 1
  });
  const recoveredRes = await adapter.syncAndReconcile(OWNER, { entitlements: twoUseEntitlement });
  assert.equal(recoveredRes.entitlements[0].status, BENEFIT_EVIDENCE_STATUS.VERIFIED_UNUSED);
  assert.equal(recoveredRes.entitlements[0].evidenceSource, EVIDENCE_SOURCES.MANUAL);
  assert.equal(recoveredRes.entitlements[0].redemptionsRemaining, 1);
});

test('allocation honors attested remainingCount capacity across overlapping promos and respects direct precedence', async () => {
  const oct5 = Date.parse('2026-10-05T12:00:00.000Z');
  const oct6 = Date.parse('2026-10-06T12:00:00.000Z');
  const oct7 = Date.parse('2026-10-07T12:00:00.000Z');
  let directSnapshot = null;

  const adapter = createDoorDashBenefitsAdapter({
    enabled: true,
    authorize: allowOwner,
    now: () => OCT_MID,
    freshnessWindowMs: 86_400_000,
    directProvider: {
      async fetchAccountSnapshot() {
        return directSnapshot || { fetchedAt: OCT_START - 1000, redemptions: [] };
      }
    },
    receiptProvider: {
      async fetchReceipts() {
        return {
          syncedAt: OCT_MID,
          receipts: [
            {
              orderId: 'untagged-after-1',
              accountId: 'acct-consumer',
              category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
              redeemedAt: oct6,
              promoAppliedCents: 1000,
              cardChargeCents: 0
            },
            {
              orderId: 'untagged-after-2',
              accountId: 'acct-consumer',
              category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
              redeemedAt: oct7,
              promoAppliedCents: 1000,
              cardChargeCents: 0
            }
          ]
        };
      }
    }
  });

  await adapter.recordManualFallback(OWNER, {
    kind: 'confirm_unused',
    idempotencyKey: 'cap-attest-1',
    entitlementId: 'promo-early-two-use',
    accountId: 'acct-consumer',
    category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
    attestedAt: oct5,
    remainingCount: 1
  });

  const entitlements = [
    {
      id: 'promo-early-two-use',
      accountId: 'acct-consumer',
      category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
      perOrderLimitCents: 1000,
      maxRedemptions: 2,
      startsAt: OCT_START,
      expiresAt: Date.parse('2026-10-20T00:00:00.000Z')
    },
    {
      id: 'promo-later-one-use',
      accountId: 'acct-consumer',
      category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
      perOrderLimitCents: 1000,
      maxRedemptions: 1,
      startsAt: OCT_START,
      expiresAt: OCT_END
    }
  ];

  // With 1 attested remaining use on early promo, first order exhausts early promo and second spills to later promo.
  const res = await adapter.syncAndReconcile(OWNER, { entitlements });
  const early = res.entitlements.find(e => e.entitlementId === 'promo-early-two-use');
  const later = res.entitlements.find(e => e.entitlementId === 'promo-later-one-use');
  assert.equal(early.status, BENEFIT_EVIDENCE_STATUS.VERIFIED_REDEEMED);
  assert.equal(early.redemptionsRemaining, 0);
  assert.equal(early.redemptions.length, 1);
  assert.equal(later.status, BENEFIT_EVIDENCE_STATUS.VERIFIED_REDEEMED);
  assert.equal(later.redemptionsRemaining, 0);
  assert.equal(later.redemptions.length, 1);
  assert.equal(res.totals.remainingValueCents, 0);

  // When a newer fresh direct snapshot supersedes the manual attestation, early promo takes both orders.
  directSnapshot = { fetchedAt: OCT_MID, confirmedAccountIds: ['acct-consumer'], redemptions: [] };
  const directRes = await adapter.syncAndReconcile(OWNER, { entitlements });
  const earlyDirect = directRes.entitlements.find(e => e.entitlementId === 'promo-early-two-use');
  const laterDirect = directRes.entitlements.find(e => e.entitlementId === 'promo-later-one-use');
  assert.equal(earlyDirect.redemptions.length, 2);
  assert.equal(laterDirect.redemptions.length, 0);
  assert.equal(laterDirect.status, BENEFIT_EVIDENCE_STATUS.VERIFIED_UNUSED);

  // Pre-attestation orders also respect maxRedemptions - remainingCount capacity so later promos receive spillovers.
  const preAdapter = createDoorDashBenefitsAdapter({
    enabled: true,
    authorize: allowOwner,
    now: () => OCT_MID,
    receiptProvider: {
      async fetchReceipts() {
        return {
          syncedAt: OCT_MID,
          receipts: [
            {
              orderId: 'pre-order-1',
              accountId: 'acct-consumer',
              category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
              redeemedAt: Date.parse('2026-10-03T12:00:00.000Z'),
              promoAppliedCents: 1000,
              cardChargeCents: 0
            },
            {
              orderId: 'pre-order-2',
              accountId: 'acct-consumer',
              category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
              redeemedAt: Date.parse('2026-10-04T12:00:00.000Z'),
              promoAppliedCents: 1000,
              cardChargeCents: 0
            }
          ]
        };
      }
    }
  });
  await preAdapter.recordManualFallback(OWNER, {
    kind: 'confirm_unused',
    idempotencyKey: 'pre-cap-attest',
    entitlementId: 'promo-early-two-use',
    accountId: 'acct-consumer',
    category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
    attestedAt: oct5,
    remainingCount: 1
  });
  const preRes = await preAdapter.syncAndReconcile(OWNER, { entitlements });
  assert.equal(preRes.entitlements.find(e => e.entitlementId === 'promo-early-two-use').redemptions.length, 1);
  assert.equal(preRes.entitlements.find(e => e.entitlementId === 'promo-later-one-use').redemptions.length, 1);
});

test('mixed tagged and untagged redemptions sort chronologically and conflict overrides exhausted redemption status', async () => {
  const oct4 = Date.parse('2026-10-04T12:00:00.000Z');
  const oct6 = Date.parse('2026-10-06T12:00:00.000Z');
  const oct8 = Date.parse('2026-10-08T12:00:00.000Z');

  // 1. Tagged order at Oct 8 + earlier untagged order at Oct 4 + attestation at Oct 6 (between them):
  //    latestRedemptionAt must be Oct 8, so the Oct 6 attestation must NOT verify the 3rd unit as verified_unused.
  const chronoAdapter = createDoorDashBenefitsAdapter({
    enabled: true,
    authorize: allowOwner,
    now: () => OCT_MID,
    freshnessWindowMs: 30 * 86_400_000,
    receiptProvider: {
      async fetchReceipts() {
        return {
          syncedAt: OCT_MID,
          receipts: [
            {
              orderId: 'untagged-early',
              accountId: 'acct-consumer',
              category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
              redeemedAt: oct4,
              promoAppliedCents: 1000,
              cardChargeCents: 0
            }
          ]
        };
      }
    }
  });
  await chronoAdapter.recordManualFallback(OWNER, {
    kind: 'redemption',
    idempotencyKey: 'tagged-late-key',
    entitlementId: 'three-use-chrono',
    accountId: 'acct-consumer',
    category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
    orderId: 'tagged-late',
    redeemedAt: oct8,
    promoAppliedCents: 1000,
    cardChargeCents: 0
  });
  await chronoAdapter.recordManualFallback(OWNER, {
    kind: 'confirm_unused',
    idempotencyKey: 'intervening-attest',
    entitlementId: 'three-use-chrono',
    accountId: 'acct-consumer',
    category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
    attestedAt: oct6
  });

  const chronoRes = await chronoAdapter.syncAndReconcile(OWNER, {
    entitlements: [{
      id: 'three-use-chrono',
      accountId: 'acct-consumer',
      category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
      perOrderLimitCents: 1000,
      maxRedemptions: 3,
      startsAt: OCT_START,
      expiresAt: OCT_END
    }]
  });
  const chronoItem = chronoRes.entitlements[0];
  assert.deepEqual(chronoItem.redemptions.map(r => r.orderId), ['untagged-early', 'tagged-late']);
  assert.equal(chronoItem.status, BENEFIT_EVIDENCE_STATUS.LIKELY_UNUSED);
  assert.equal(chronoItem.evidenceSource, EVIDENCE_SOURCES.RECEIPT);

  // 2. Exhausted 1-use entitlement + later conflicting attestation claiming remainingCount: 1 -> unverified.
  const conflictExhaustedAdapter = createDoorDashBenefitsAdapter({
    enabled: true,
    authorize: allowOwner,
    now: () => OCT_MID,
    receiptProvider: {
      async fetchReceipts() {
        return {
          syncedAt: OCT_MID,
          receipts: [
            {
              orderId: 'exhaust-order-1',
              accountId: 'acct-consumer',
              category: DOORDASH_PROMO_CATEGORIES.RESTAURANT,
              redeemedAt: oct4,
              promoAppliedCents: 1500,
              cardChargeCents: 0
            }
          ]
        };
      }
    }
  });
  await conflictExhaustedAdapter.recordManualFallback(OWNER, {
    kind: 'confirm_unused',
    idempotencyKey: 'exhausted-conflict-attest',
    entitlementId: 'dashpass-2026-10-restaurant',
    accountId: 'acct-consumer',
    category: DOORDASH_PROMO_CATEGORIES.RESTAURANT,
    attestedAt: oct8,
    remainingCount: 1
  });
  const conflictRes = await conflictExhaustedAdapter.syncAndReconcile(OWNER, {
    entitlements: [sampleEntitlements()[0]]
  });
  assert.equal(conflictRes.entitlements[0].status, BENEFIT_EVIDENCE_STATUS.UNVERIFIED);
  assert.equal(conflictRes.entitlements[0].evidenceSource, EVIDENCE_SOURCES.MANUAL);
  assert.match(conflictRes.entitlements[0].reason, /conflicts/);
});

test('rejects duplicate card transaction IDs and fails closed on malformed listManualEntries store responses', async () => {
  const adapter = createDoorDashBenefitsAdapter({
    enabled: true,
    authorize: allowOwner,
    now: () => OCT_MID
  });
  const dupTxRes = await adapter.syncAndReconcile(OWNER, {
    entitlements: [sampleEntitlements()[0]],
    cardTransactions: [
      { id: 'dup-tx-1', accountId: 'acct-consumer', amountCents: 1200, postedAt: OCT_MID },
      { id: 'dup-tx-1', accountId: 'acct-consumer', amountCents: 1200, postedAt: OCT_MID }
    ]
  });
  assert.equal(dupTxRes.ok, false);
  assert.equal(dupTxRes.status, 400);
  assert.match(dupTxRes.error, /Duplicate card transaction id/);

  for (const malformedList of [null, 'not-an-array', [{ kind: 'redemption', orderId: 'bad!' }]]) {
    const badListAdapter = createDoorDashBenefitsAdapter({
      enabled: true,
      authorize: allowOwner,
      now: () => OCT_MID,
      store: {
        async putManualEntryIfAbsent(entry) { return { created: true, entry }; },
        async listManualEntries() { return malformedList; }
      }
    });
    const res = await badListAdapter.syncAndReconcile(OWNER, { entitlements: [sampleEntitlements()[0]] });
    assert.equal(res.ok, false);
    assert.equal(res.status, 503);
    assert.equal(res.error, 'Benefits store unavailable');
  }
});

test('review regressions: store created payload mismatch, malformed coverage metadata, and tagged order precedence over excess', async () => {
  // 1. Store returning created: true with altered normalized payload fails closed with 503.
  const tamperedStoreAdapter = createDoorDashBenefitsAdapter({
    enabled: true,
    authorize: allowOwner,
    now: () => OCT_MID,
    store: {
      async putManualEntryIfAbsent(entry) {
        return { created: true, entry: { ...entry, remainingCount: 2 } };
      },
      async listManualEntries() { return []; }
    }
  });
  const tamperedRes = await tamperedStoreAdapter.recordManualFallback(OWNER, {
    kind: 'confirm_unused',
    idempotencyKey: 'tamper-create-key',
    entitlementId: 'dashpass-2026-10-non-restaurant',
    accountId: 'acct-consumer',
    category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
    attestedAt: OCT_MID,
    remainingCount: 1
  });
  assert.equal(tamperedRes.ok, false);
  assert.equal(tamperedRes.status, 503);
  assert.equal(tamperedRes.error, 'Benefits store unavailable');

  // 2. Non-array confirmedAccountIds / syncedAccountIds fail closed without marking accounts confirmed/synced.
  const badCoverageAdapter = createDoorDashBenefitsAdapter({
    enabled: true,
    authorize: allowOwner,
    now: () => OCT_MID,
    directProvider: {
      async fetchAccountSnapshot() {
        return { fetchedAt: OCT_MID, confirmedAccountIds: 'acct-consumer', redemptions: [] };
      }
    },
    receiptProvider: {
      async fetchReceipts() {
        return { syncedAt: OCT_MID, syncedAccountIds: 'acct-consumer', receipts: [] };
      }
    }
  });
  const badCovRes = await badCoverageAdapter.syncAndReconcile(OWNER, { entitlements: sampleEntitlements() });
  assert.equal(badCovRes.ok, true);
  assert.equal(badCovRes.capabilities.directAccountApi.state, 'error');
  assert.equal(badCovRes.capabilities.receiptEvidence.state, 'error');
  for (const item of badCovRes.entitlements) {
    assert.equal(item.status, BENEFIT_EVIDENCE_STATUS.UNVERIFIED);
  }

  // 3. Earlier untagged excess order cannot displace a later explicitly tagged redemption.
  const oct4 = Date.parse('2026-10-04T12:00:00.000Z');
  const oct8 = Date.parse('2026-10-08T12:00:00.000Z');
  const excessAdapter = createDoorDashBenefitsAdapter({
    enabled: true,
    authorize: allowOwner,
    now: () => OCT_MID,
    receiptProvider: {
      async fetchReceipts() {
        return {
          syncedAt: OCT_MID,
          receipts: [
            {
              orderId: 'untagged-excess-oct4',
              accountId: 'acct-consumer',
              category: DOORDASH_PROMO_CATEGORIES.RESTAURANT,
              redeemedAt: oct4,
              promoAppliedCents: 650,
              cardChargeCents: 500
            }
          ]
        };
      }
    }
  });
  await excessAdapter.recordManualFallback(OWNER, {
    kind: 'redemption',
    idempotencyKey: 'tagged-oct8-key',
    entitlementId: 'dashpass-2026-10-restaurant',
    accountId: 'acct-consumer',
    category: DOORDASH_PROMO_CATEGORIES.RESTAURANT,
    orderId: 'tagged-oct8',
    redeemedAt: oct8,
    promoAppliedCents: 1500,
    cardChargeCents: 0
  });
  const excessRes = await excessAdapter.syncAndReconcile(OWNER, {
    entitlements: [sampleEntitlements()[0]]
  });
  const restItem = excessRes.entitlements[0];
  assert.equal(restItem.status, BENEFIT_EVIDENCE_STATUS.VERIFIED_REDEEMED);
  assert.equal(restItem.redeemedValueCents, 1500);
  assert.equal(restItem.excessRedemptions, 1);
  assert.deepEqual(restItem.redemptions.map(r => r.orderId), ['tagged-oct8']);

  // 4. Higher-priority non_restaurant receipt must NOT inherit an incompatible restaurant manual entitlementId.
  const catMismatchAdapter = createDoorDashBenefitsAdapter({
    enabled: true,
    authorize: allowOwner,
    now: () => OCT_MID,
    receiptProvider: {
      async fetchReceipts() {
        return {
          syncedAt: OCT_MID,
          receipts: [
            {
              orderId: 'ord-cat-mismatch',
              accountId: 'acct-consumer',
              category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
              redeemedAt: oct8,
              promoAppliedCents: 1000,
              cardChargeCents: 0
            }
          ]
        };
      }
    }
  });
  await catMismatchAdapter.recordManualFallback(OWNER, {
    kind: 'redemption',
    idempotencyKey: 'cat-mismatch-key',
    entitlementId: 'dashpass-2026-10-restaurant',
    accountId: 'acct-consumer',
    category: DOORDASH_PROMO_CATEGORIES.RESTAURANT,
    orderId: 'ord-cat-mismatch',
    redeemedAt: oct8,
    promoAppliedCents: 1000,
    cardChargeCents: 0
  });
  const catRes = await catMismatchAdapter.syncAndReconcile(OWNER, { entitlements: sampleEntitlements() });
  const nonRestCat = catRes.entitlements.find(e => e.entitlementId === 'dashpass-2026-10-non-restaurant');
  assert.equal(nonRestCat.redemptionsUsed, 1);
  assert.equal(nonRestCat.redemptions[0].orderId, 'ord-cat-mismatch');

  // 5. Two subsequent redemptions after remainingCount: 1 attestation flag conflict -> UNVERIFIED.
  const postExceedAdapter = createDoorDashBenefitsAdapter({
    enabled: true,
    authorize: allowOwner,
    now: () => OCT_MID,
    receiptProvider: {
      async fetchReceipts() {
        return {
          syncedAt: OCT_MID,
          receipts: [
            {
              orderId: 'post-exceed-1',
              accountId: 'acct-consumer',
              category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
              entitlementId: 'dashpass-2026-10-non-restaurant',
              redeemedAt: oct8,
              promoAppliedCents: 1000,
              cardChargeCents: 0
            },
            {
              orderId: 'post-exceed-2',
              accountId: 'acct-consumer',
              category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
              entitlementId: 'dashpass-2026-10-non-restaurant',
              redeemedAt: oct8 + 3_600_000,
              promoAppliedCents: 1000,
              cardChargeCents: 0
            }
          ]
        };
      }
    }
  });
  await postExceedAdapter.recordManualFallback(OWNER, {
    kind: 'confirm_unused',
    idempotencyKey: 'post-exceed-attest',
    entitlementId: 'dashpass-2026-10-non-restaurant',
    accountId: 'acct-consumer',
    category: DOORDASH_PROMO_CATEGORIES.NON_RESTAURANT,
    attestedAt: oct4,
    remainingCount: 1
  });
  const postExceedRes = await postExceedAdapter.syncAndReconcile(OWNER, {
    entitlements: [sampleEntitlements()[1]]
  });
  assert.equal(postExceedRes.entitlements[0].status, BENEFIT_EVIDENCE_STATUS.UNVERIFIED);
  assert.match(postExceedRes.entitlements[0].reason, /conflicts/);
});

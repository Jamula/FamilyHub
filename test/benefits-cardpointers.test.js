import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { getEventListeners } from 'node:events';
import {
 OFFICIAL_MCP_ENDPOINT,
 OFFICIAL_READ_TOOLS,
 RECONCILIATION_STATUS,
 CONFIDENCE_LEVEL,
 SOURCE_STATE,
 WRITE_OUTCOME,
 evaluateSourceFreshness,
 normalizeAccountIdentity,
 normalizePromotionKey,
 deduplicateCards,
 deduplicateOffers,
 reconcileEntitlements,
 createCardPointersMcpAdapter,
 createManualCardPointersAdapter,
 createCardPointersService
} from '../src/benefits/cardpointers.js';

const NOW_EPOCH = Math.floor(Date.parse('2026-12-06T22:00:00Z') / 1000);
const fixedNow = () => NOW_EPOCH;

function mcpJsonResponse(body, status = 200) {
 return new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' }
 });
}

function makeMockMcpFetch({
 tools = OFFICIAL_READ_TOOLS.map(name => ({ name })),
 cards = [],
 offers = [],
 writeHandler = null,
 useStructuredContent = false
} = {}) {
 const calls = [];
 const fetchImpl = async (url, init) => {
  const payload = JSON.parse(init.body);
  calls.push({ url, method: payload.method, params: payload.params, auth: init.headers.authorization });
  if (payload.method === 'tools/list') {
   return mcpJsonResponse({ jsonrpc: '2.0', id: payload.id, result: { tools } });
  }
  if (payload.method === 'tools/call') {
   const { name, arguments: args } = payload.params;
   if (name === 'list_my_cards') {
    const data = { count: cards.length, cards };
    return mcpJsonResponse({
     jsonrpc: '2.0',
     id: payload.id,
     result: useStructuredContent ? { structuredContent: data } : { content: [{ type: 'text', text: JSON.stringify(data) }] }
    });
   }
   if (name === 'list_my_offers') {
    const data = { count: offers.length, offers };
    return mcpJsonResponse({
     jsonrpc: '2.0',
     id: payload.id,
     result: useStructuredContent ? { structuredContent: data } : { content: [{ type: 'text', text: JSON.stringify(data) }] }
    });
   }
   if (writeHandler) {
    return writeHandler(args, payload);
   }
  }
  return mcpJsonResponse({ jsonrpc: '2.0', id: payload.id, error: { code: -32601, message: 'Method not found' } });
 };
 return { fetchImpl, calls };
}

test('cap terms preserve balances and card eligibility in either order', () => {
 const cards = deduplicateCards([
  { id: 'card-a', accountId: 'account-a', bank: 'Synthetic Bank', card: 'Synthetic Card' },
  { id: 'card-b', accountId: 'account-b', bank: 'Synthetic Bank', card: 'Synthetic Card' }
 ]).cards;
 const base = {
  cardId: 'card-a', merchant: 'Synthetic Membership', title: 'Membership Credit',
  cadence: 'monthly', periodKey: '2026-12', valueCents: 1500, maxTimes: 2,
  status: 'active'
 };
 const offers = [
  { ...base, id: 'offer-per-use', capMode: 'per_use' },
  { ...base, id: 'offer-total', capMode: 'total' },
  { ...base, id: 'offer-unknown' },
  { ...base, id: 'offer-sibling', cardId: 'card-b', capMode: 'per_use' }
 ];
 let firstResult;
 for (const ordered of [offers, [...offers].reverse()]) {
  const deduped = deduplicateOffers([...ordered, ...ordered], cards);
  assert.equal(deduped.entitlements.length, 4);
  assert.equal(deduped.duplicateCount, 4);
  assert.equal(deduped.droppedInvalidCount, 0);
  assert.equal(deduped.promotionGroups.length, 3);
  const sharedGroup = deduped.promotionGroups.find(group => group.eligibleAccountCount === 2);
  assert.equal(sharedGroup.entitlementIds.length, 2);

  const primary = deduped.entitlements.filter(ent => ent.stableAccountId === 'acct:account-a');
  const result = reconcileEntitlements({
   cards, entitlements: deduped.entitlements, now: fixedNow,
   cardPointersFreshness: evaluateSourceFreshness({ fetchedAt: NOW_EPOCH, now: fixedNow }),
   financialFreshness: evaluateSourceFreshness({ fetchedAt: NOW_EPOCH, now: fixedNow, authoritative: true }),
   financialEvidence: primary.map((ent, index) => ({
    id: `credit-${index}`, entitlementId: ent.entitlementId, accountId: 'account-a',
    type: 'statement_credit', status: 'posted', amountCents: 1500,
    postedAt: '2026-12-03T10:00:00Z'
   }))
  });
  const perUse = result.entitlements.find(ent => ent.entitlementId === primary.find(ent => ent.capMode === 'per_use').entitlementId);
  const total = result.entitlements.find(ent => ent.entitlementId === primary.find(ent => ent.capMode === 'total').entitlementId);
  const unspecified = result.entitlements.find(ent => ent.entitlementId === primary.find(ent => ent.capMode === 'unspecified').entitlementId);
  const sibling = result.entitlements.find(ent => ent.stableAccountId === 'acct:account-b');
  assert.equal(perUse.entitlementAmountCents, 3000);
  assert.equal(perUse.redeemedAmountCents, 1500);
  assert.equal(perUse.remainingAmountCents, 1500);
  assert.equal(perUse.status, RECONCILIATION_STATUS.VERIFIED_UNUSED);
  assert.equal(total.entitlementAmountCents, 1500);
  assert.equal(total.status, RECONCILIATION_STATUS.VERIFIED_REDEEMED);
  assert.equal(total.remainingAmountCents, 0);
  assert.equal(unspecified.status, RECONCILIATION_STATUS.UNVERIFIED);
  assert.equal(unspecified.drift, 'multi_use_cap_unverified');
  assert.equal(unspecified.remainingAmountCents, 0);
  assert.equal(sibling.redeemedAmountCents, 0);
  assert.equal(sibling.remainingAmountCents, 3000);
  if (firstResult) assert.deepEqual(result, firstResult);
  firstResult = result;
 }
});

test('MCP deadlines and aborts settle stalled fetch and body reads', async t => {
 for (const stage of ['fetch', 'body']) {
  for (const interruption of ['timeout', 'abort']) {
   for (const lateOutcome of ['resolve', 'reject']) {
    await t.test(`${stage} ${interruption} late ${lateOutcome}`, async t => {
     t.mock.timers.enable({ apis: ['setTimeout'] });
     t.mock.method(performance, 'now', () => 0);
     const cleanup = t.mock.method(globalThis, 'clearTimeout');
     const caller = new AbortController();
     const reached = Promise.withResolvers();
     const stalled = Promise.withResolvers();
     let providerSignal;
     let bodyCalls = 0;
     const response = {
      ok: true, status: 200,
      json() {
       bodyCalls++;
       if (stage === 'body') {
        reached.resolve();
        return stalled.promise;
       }
       return { result: { tools: [] } };
      }
     };
     const adapter = createCardPointersMcpAdapter({
      getAccessToken: () => 'synthetic-token', timeoutMs: 20,
      fetchImpl: (_url, init) => {
       providerSignal = init.signal;
       if (stage === 'fetch') {
        reached.resolve();
        return stalled.promise;
       }
       return response;
      }
     });
     const pending = adapter.discoverCapabilities({ signal: caller.signal });
     await reached.promise;
     assert.equal(getEventListeners(caller.signal, 'abort').length, 1);
     if (interruption === 'timeout') t.mock.timers.tick(20);
     else caller.abort();
     const result = await pending;
     assert.equal(result.available, false);
     assert.equal(result.reason, interruption === 'timeout' ? 'timeout' : 'aborted');
     assert.equal(providerSignal.aborted, true);
     assert.equal(getEventListeners(caller.signal, 'abort').length, 0);
     assert.equal(cleanup.mock.callCount(), 1);

     if (lateOutcome === 'reject') stalled.reject(Error('synthetic late failure'));
     else stalled.resolve(stage === 'fetch' ? response : { result: { tools: [] } });
     await new Promise(setImmediate);
     assert.equal(bodyCalls, stage === 'body' ? 1 : 0);
     assert.equal(result.available, false);
    });
   }
  }
 }
});

test('MCP stages share one deadline and successful requests clean up', async t => {
 await t.test('credential and fetch time count toward body timeout', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(performance, 'now', () => 0);
  const token = Promise.withResolvers();
  const response = Promise.withResolvers();
  const body = Promise.withResolvers();
  const fetchReached = Promise.withResolvers();
  const bodyReached = Promise.withResolvers();
  const adapter = createCardPointersMcpAdapter({
   getAccessToken: () => token.promise, timeoutMs: 20,
   fetchImpl() {
    fetchReached.resolve();
    return response.promise;
   }
  });
  const pending = adapter.discoverCapabilities();
  t.mock.timers.tick(10);
  token.resolve('synthetic-token');
  await fetchReached.promise;
  t.mock.timers.tick(5);
  response.resolve({
   ok: true, status: 200,
   json() {
    bodyReached.resolve();
    return body.promise;
   }
  });
  await bodyReached.promise;
  t.mock.timers.tick(5);
  assert.equal((await pending).reason, 'timeout');
  body.resolve({ result: { tools: [] } });
 });

 await t.test('success clears timeout and caller listener', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(performance, 'now', () => 0);
  const cleanup = t.mock.method(globalThis, 'clearTimeout');
  const caller = new AbortController();
  let providerSignal;
  const adapter = createCardPointersMcpAdapter({
   getAccessToken: () => 'synthetic-token', timeoutMs: 20,
   fetchImpl(_url, init) {
    providerSignal = init.signal;
    return mcpJsonResponse({ result: { tools: OFFICIAL_READ_TOOLS.map(name => ({ name })) } });
   }
  });
  const result = await adapter.discoverCapabilities({ signal: caller.signal });
  assert.equal(result.available, true);
  assert.equal(result.readSupported, true);
  assert.equal(cleanup.mock.callCount(), 1);
  assert.equal(getEventListeners(caller.signal, 'abort').length, 0);
  t.mock.timers.tick(20);
  caller.abort();
  assert.equal(providerSignal.aborted, false);
 });
});

test('MCP cancellation wins over synchronous stage completion', async t => {
 for (const stage of ['token', 'fetch', 'body']) {
  await t.test(stage, async () => {
   const caller = new AbortController();
   let fetchCalls = 0;
   let bodyCalls = 0;
   const adapter = createCardPointersMcpAdapter({
    getAccessToken() {
     if (stage === 'token') caller.abort(null);
     return 'synthetic-token';
    },
    fetchImpl() {
     fetchCalls++;
     if (stage === 'fetch') caller.abort(null);
     return {
      ok: true, status: 200,
      json() {
       bodyCalls++;
       if (stage === 'body') caller.abort(null);
       return { result: { tools: OFFICIAL_READ_TOOLS.map(name => ({ name })) } };
      }
     };
    }
   });
   const result = await adapter.discoverCapabilities({ signal: caller.signal });
   assert.equal(result.available, false);
   assert.equal(result.reason, 'aborted');
   assert.equal(fetchCalls, stage === 'token' ? 0 : 1);
   assert.equal(bodyCalls, stage === 'body' ? 1 : 0);
   assert.equal(getEventListeners(caller.signal, 'abort').length, 0);
  });
 }
});

test('timed-out wallet sync discards partial data and requires manual fallback', async t => {
 t.mock.timers.enable({ apis: ['setTimeout'] });
 t.mock.method(performance, 'now', () => 0);
 const stalled = Promise.withResolvers();
 const reached = Promise.withResolvers();
 let offersRead = false;
 const adapter = createCardPointersMcpAdapter({
  getAccessToken: () => 'synthetic-token', timeoutMs: 20,
  fetchImpl(_url, init) {
   const payload = JSON.parse(init.body);
   if (payload.params.name === 'list_my_cards') {
    reached.resolve();
    return stalled.promise;
   }
   return {
    ok: true, status: 200,
    json() {
     offersRead = true;
     return { result: { structuredContent: { offers: [{ id: 'synthetic-offer' }] } } };
    }
   };
  }
 });
 const service = createCardPointersService({ enabled: true, adapter, now: fixedNow });
 const pending = service.sync();
 await reached.promise;
 await new Promise(setImmediate);
 assert.equal(offersRead, true);
 t.mock.timers.tick(20);
 const result = await pending;
 assert.equal(result.ok, false);
 assert.equal(result.state, SOURCE_STATE.UNAVAILABLE);
 assert.equal(result.manualFallback.reason, 'timeout');
 assert.deepEqual(result.cards, []);
 assert.deepEqual(result.entitlements, []);
 stalled.resolve(mcpJsonResponse({ result: { structuredContent: { cards: [] } } }));
});

test('same provider offer coalesces incomplete caps and flags conflicting caps', () => {
 const cards = deduplicateCards([
  { id: 'card-a', accountId: 'account-a', bank: 'Synthetic Bank', card: 'Synthetic Card' },
  { id: 'card-b', accountId: 'account-b', bank: 'Synthetic Bank', card: 'Synthetic Card' }
 ]).cards;
 const base = {
  id: 'same-offer', cardId: 'card-a', merchant: 'Synthetic Membership', title: 'Membership Credit',
  cadence: 'monthly', periodKey: '2026-12', valueCents: 1500, maxTimes: 2, status: 'active'
 };
 const freshness = evaluateSourceFreshness({ fetchedAt: NOW_EPOCH, now: fixedNow, authoritative: true });
 for (const reversed of [false, true]) {
  const offers = [base, { ...base, capMode: 'per_use' }, { ...base, cardId: 'card-b' }];
  const deduped = deduplicateOffers(reversed ? offers.reverse() : offers, cards);
  assert.equal(deduped.entitlements.length, 2);
  assert.equal(deduped.duplicateCount, 1);
  const first = deduped.entitlements.find(ent => ent.stableAccountId === 'acct:account-a');
  assert.equal(first.capMode, 'per_use');
  assert.deepEqual(first.sourceOfferIds, ['same-offer']);
  const result = reconcileEntitlements({ cards, entitlements: deduped.entitlements, now: fixedNow, cardPointersFreshness: freshness });
  assert.equal(result.entitlements.find(ent => ent.stableAccountId === 'acct:account-a').entitlementAmountCents, 3000);
  assert.equal(result.totals.totalEntitlementCents, 4500);

  const conflicting = [base, { ...base, capMode: 'per_use' }, { ...base, capMode: 'total' }];
  const conflict = deduplicateOffers(reversed ? conflicting.reverse() : conflicting, cards);
  assert.equal(conflict.entitlements.length, 1);
  assert.equal(conflict.duplicateCount, 2);
  assert.equal(conflict.entitlements[0].capConflict, true);
  for (const financialEvidence of [[], [{
   id: 'credit-1', accountId: 'account-a', type: 'statement_credit', status: 'posted',
   amountCents: 1500, postedAt: '2026-12-03T10:00:00Z'
  }]]) {
   const reconciled = reconcileEntitlements({
    cards, entitlements: conflict.entitlements, now: fixedNow,
    cardPointersFreshness: freshness, financialFreshness: freshness, financialEvidence
   });
   assert.equal(reconciled.entitlements[0].status, RECONCILIATION_STATUS.UNVERIFIED);
   assert.equal(reconciled.entitlements[0].drift, 'conflicting_cap_terms');
   assert.equal(reconciled.entitlements[0].remainingAmountCents, 0);
  }
 }
});

test('source sightings resolve omitted terms before detecting conflicts', () => {
 const cards = deduplicateCards([
  { id: 'card-a', accountId: 'account-a', bank: 'Synthetic Bank', card: 'Synthetic Card' }
 ]).cards;
 const base = {
  id: 'same-offer', cardId: 'card-a', merchant: 'Synthetic Membership', title: 'Membership Credit',
  cadence: 'monthly', periodKey: '2026-12', valueCents: 1500, minSpendCents: 1000, capMode: 'per_use', maxTimes: 2
 };
 for (const [other, conflict] of [
  [{ ...base, valueCents: 3000, capMode: 'total', maxTimes: undefined }, true],
  [{ ...base, maxTimes: 3, minSpendCents: 2000 }, true],
  [{ ...base, minSpendCents: 0 }, true],
  [{ ...base, valueCents: undefined, minSpendCents: undefined, capMode: undefined, maxTimes: undefined }, false]
 ]) {
  let first;
  for (const offers of [[base, other], [other, base]]) {
   const deduped = deduplicateOffers(offers, cards);
   assert.equal(deduped.entitlements.length, 1);
   assert.equal(deduped.duplicateCount, 1);
   assert.equal(!!deduped.entitlements[0].capConflict, conflict);
   assert.equal(deduped.entitlements[0].valueCents, 1500);
   assert.equal(deduped.entitlements[0].minSpendCents, Math.max(1000, other.minSpendCents ?? 1000));
   const result = reconcileEntitlements({ cards, entitlements: deduped.entitlements, now: fixedNow });
   if (conflict) {
    assert.equal(result.entitlements[0].status, RECONCILIATION_STATUS.UNVERIFIED);
    assert.equal(result.entitlements[0].drift, 'conflicting_cap_terms');
    assert.equal(result.entitlements[0].remainingAmountCents, 0);
   } else {
    assert.equal(deduped.entitlements[0].maxTimes, 2);
    assert.equal(result.totals.totalEntitlementCents, 3000);
   }
   if (first) assert.deepEqual(deduped, first);
   first = deduped;
  }
 }
});

test('source conflicts stay distinct from genuinely unspecified promotions', () => {
 const cards = deduplicateCards([
  { id: 'card-a', accountId: 'account-a', bank: 'Synthetic Bank', card: 'Synthetic Card' }
 ]).cards;
 const base = {
  id: 'offer-a', cardId: 'card-a', merchant: 'Synthetic Membership', title: 'Membership Credit',
  periodKey: '2026-12', valueCents: 1500, status: 'active'
 };
 const offers = [{ ...base, capMode: 'per_use' }, { ...base, capMode: 'total' }, { ...base, id: 'offer-b' }];
 const freshness = evaluateSourceFreshness({ fetchedAt: NOW_EPOCH, now: fixedNow, authoritative: true });
 let first;
 for (const ordered of [offers, [...offers].reverse()]) {
  const deduped = deduplicateOffers(ordered, cards);
  assert.equal(deduped.entitlements.length, 2);
  assert.equal(deduped.duplicateCount, 1);
  const result = reconcileEntitlements({
   cards, entitlements: deduped.entitlements, now: fixedNow,
   cardPointersFreshness: freshness, financialFreshness: freshness
  });
  const conflictId = deduped.entitlements.find(ent => ent.sourceOfferIds.includes('offer-a')).entitlementId;
  const unspecifiedId = deduped.entitlements.find(ent => ent.sourceOfferIds.includes('offer-b')).entitlementId;
  const conflict = result.entitlements.find(ent => ent.entitlementId === conflictId);
  const unspecified = result.entitlements.find(ent => ent.entitlementId === unspecifiedId);
  assert.equal(conflict.status, RECONCILIATION_STATUS.UNVERIFIED);
  assert.equal(conflict.remainingAmountCents, 0);
  assert.equal(unspecified.status, RECONCILIATION_STATUS.VERIFIED_UNUSED);
  assert.equal(unspecified.remainingAmountCents, 1500);
  assert.equal(result.totals.totalRemainingCents, 1500);
  if (first) assert.deepEqual(deduped, first);
  first = deduped;
 }
});

test('source grouping preserves distinct accounts and canonical validity windows', () => {
 const cards = deduplicateCards([
  { id: 'card-a', accountId: 'account-a', bank: 'Synthetic Bank', card: 'Synthetic Card' },
  { id: 'card-b', accountId: 'account-b', bank: 'Synthetic Bank', card: 'Synthetic Card' }
 ]).cards;
 const base = {
  id: 'same-offer', cardId: 'card-a', merchant: 'Synthetic Membership', title: 'Membership Credit',
  periodKey: '2026-12', periodStart: '2026-12-01', expiration: '2026-12-31',
  valueCents: 1500, capMode: 'per_use', maxTimes: 2
 };
 const offers = [
  base,
  { ...base, periodStart: '2026-12-01T00:00:00Z', expiration: undefined, expiresAt: '2026-12-31T23:59:59Z', maxTimes: undefined },
  { ...base, cardId: 'card-b' },
  { ...base, periodKey: '2027-01', periodStart: '2027-01-01', expiration: '2027-01-31' }
 ];
 let first;
 for (const ordered of [offers, [...offers].reverse()]) {
  const deduped = deduplicateOffers(ordered, cards);
  assert.equal(deduped.entitlements.length, 3);
  assert.equal(deduped.duplicateCount, 1);
  assert.ok(deduped.entitlements.every(ent => !ent.capConflict && ent.maxTimes === 2));
  const identities = deduped.entitlements.map(ent => ent.entitlementId);
  if (first) assert.deepEqual(identities, first);
  first = identities;
 }
});

test('timestamp-less sightings merge known use counts in either order', () => {
 const cards = deduplicateCards([
  { id: 'card-a', accountId: 'account-a', bank: 'Synthetic Bank', card: 'Synthetic Card' }
 ]).cards;
 const base = {
  id: 'same-offer', cardId: 'card-a', merchant: 'Synthetic Membership', title: 'Membership Credit',
  periodKey: '2026-12', valueCents: 1500
 };
 const complete = { ...base, capMode: 'per_use', totalAvailable: 2, totalUsed: 1 };
 let first;
 for (const ordered of [[base, complete], [complete, base]]) {
  const deduped = deduplicateOffers(ordered, cards);
  assert.equal(deduped.entitlements.length, 1);
  assert.equal(deduped.entitlements[0].totalAvailable, 2);
  assert.equal(deduped.entitlements[0].totalUsed, 1);
  assert.equal(reconcileEntitlements({ cards, entitlements: deduped.entitlements }).totals.totalEntitlementCents, 3000);
  if (first) assert.deepEqual(deduped, first);
  first = deduped;
 }
});

test('unknown dispatched writes retain their key after fetch or body interruption', async t => {
 for (const stage of ['fetch', 'body', 'stream']) {
  for (const interruption of ['timeout', 'abort']) {
   await t.test(`${stage} ${interruption}`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.mock.method(performance, 'now', () => 0);
    const stalled = Promise.withResolvers();
    const reached = Promise.withResolvers();
    let writeCalls = 0;
    let streamingBody;
    let cancellations = 0;
    const mock = makeMockMcpFetch({
     tools: [{ name: 'synthetic_write' }],
     writeHandler() {
      writeCalls++;
      if (stage === 'fetch') {
       reached.resolve();
       return stalled.promise;
      }
      if (stage === 'stream') {
       streamingBody = new ReadableStream({
        pull() {
         if (streamingBody.locked) reached.resolve();
        },
        cancel() { cancellations++; }
       });
       return new Response(streamingBody);
      }
      return {
       ok: true, status: 200,
       json() {
        reached.resolve();
        return stalled.promise;
       }
      };
     }
    });
    const adapter = createCardPointersMcpAdapter({
     getAccessToken: () => 'synthetic-token', timeoutMs: 20, now: fixedNow,
     writeToolName: 'synthetic_write', fetchImpl: mock.fetchImpl
    });
    const service = createCardPointersService({
     enabled: true, allowWrites: true, adapter, now: fixedNow,
     verifyConsent: () => true, maxWriteReceipts: 1
    });
    const request = targetStatus => ({
     actor: { id: 'synthetic-owner' },
     entitlement: { entitlementId: 'synthetic-entitlement', stableAccountId: 'acct:synthetic', offerId: 'synthetic-offer' },
     targetStatus, idempotencyKey: 'same-key',
     consent: {
      consentId: 'synthetic-consent', actorId: 'synthetic-owner',
      entitlementId: 'synthetic-entitlement', stableAccountId: 'acct:synthetic',
      offerId: 'synthetic-offer', targetStatus, expiresAt: NOW_EPOCH + 300
     }
    });
    const caller = new AbortController();
    const pending = service.updateRedemption({ ...request('redeemed'), signal: caller.signal });
    await reached.promise;
    if (stage === 'stream') assert.equal(streamingBody.locked, true);
    if (interruption === 'timeout') t.mock.timers.tick(20);
    else caller.abort();
    const failed = await pending;
    assert.equal(failed.outcome, WRITE_OUTCOME.FAILED);
    assert.equal(failed.outcomeUnknown, true);
    assert.equal(failed.reason, interruption === 'timeout' ? 'timeout' : 'aborted');
    if (stage === 'stream') {
     await new Promise(setImmediate);
     assert.equal(cancellations, 1);
     assert.equal(streamingBody.locked, false);
    }
    const replay = await service.updateRedemption(request('redeemed'));
    assert.equal(replay.replayed, true);
    assert.equal(replay.outcomeUnknown, true);
    assert.equal((await service.updateRedemption(request('active'))).outcome, WRITE_OUTCOME.CONFLICT);
    assert.equal((await service.updateRedemption({ ...request('redeemed'), idempotencyKey: 'other-key' })).reason, 'receipt_capacity_exceeded');
    assert.equal(writeCalls, 1);

    const payload = { result: { structuredContent: { receiptId: 'late-receipt' } } };
    stalled.resolve(stage === 'fetch' ? mcpJsonResponse(payload) : payload);
    await new Promise(setImmediate);
    assert.equal((await service.updateRedemption(request('redeemed'))).outcomeUnknown, true);
    assert.equal(writeCalls, 1);
   });
  }
 }
});

test('late fetch bodies are cancelled and cancellation failures are reported', async t => {
 for (const rejects of [false, true]) {
  await t.test(rejects ? 'cancellation rejects' : 'stream cancelled', async t => {
   t.mock.timers.enable({ apis: ['setTimeout'] });
   t.mock.method(performance, 'now', () => 0);
   const warning = t.mock.method(console, 'warn', () => {});
   const stalled = Promise.withResolvers();
   const reached = Promise.withResolvers();
   let cancellations = 0;
   const adapter = createCardPointersMcpAdapter({
    getAccessToken: () => 'synthetic-token', timeoutMs: 20,
    fetchImpl() {
     reached.resolve();
     return stalled.promise;
    }
   });
   const pending = adapter.discoverCapabilities();
   await reached.promise;
   t.mock.timers.tick(20);
   assert.equal((await pending).reason, 'timeout');
   const body = new ReadableStream({
    cancel() {
     cancellations++;
     if (rejects) throw Error('synthetic cancellation failure');
    }
   });
   stalled.resolve(new Response(body));
   await new Promise(setImmediate);
   assert.equal(cancellations, 1);
   assert.equal(warning.mock.callCount(), rejects ? 1 : 0);
   if (rejects) assert.deepEqual(warning.mock.calls[0].arguments, ['CardPointers response body cancellation failed']);
  });
 }
});

test('post-race cancellation cancels the obtained unlocked response', async () => {
 const caller = new AbortController();
 let cancellations = 0;
 const body = new ReadableStream({ cancel() { cancellations++; } });
 const response = new Response(body);
 const adapter = createCardPointersMcpAdapter({
  getAccessToken: () => 'synthetic-token',
  fetchImpl: () => Promise.resolve(response).then(value => {
   queueMicrotask(() => queueMicrotask(() => caller.abort()));
   return value;
  })
 });
 const result = await adapter.discoverCapabilities({ signal: caller.signal });
 assert.equal(result.reason, 'aborted');
 assert.equal(result.available, false);
 assert.equal(cancellations, 1);
 assert.equal(body.locked, false);
});

test('owned response readers report cancellation failures and decode split UTF-8', async t => {
 await t.test('cancellation failure releases the reader with a safe warning', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(performance, 'now', () => 0);
  const warning = t.mock.method(console, 'warn', () => {});
  const reached = Promise.withResolvers();
  let cancellations = 0;
  const body = new ReadableStream({
   pull() {
    if (body.locked) reached.resolve();
   },
   cancel() {
    cancellations++;
    throw Error('synthetic private provider detail');
   }
  });
  const adapter = createCardPointersMcpAdapter({
   getAccessToken: () => 'synthetic-token', timeoutMs: 20, fetchImpl: () => new Response(body)
  });
  const pending = adapter.discoverCapabilities();
  await reached.promise;
  t.mock.timers.tick(20);
  assert.equal((await pending).reason, 'timeout');
  await new Promise(setImmediate);
  assert.equal(cancellations, 1);
  assert.equal(body.locked, false);
  assert.equal(warning.mock.callCount(), 1);
  assert.deepEqual(warning.mock.calls[0].arguments, ['CardPointers response body cancellation failed']);
 });
 await t.test('split UTF-8 BOM matches Response.json semantics', async () => {
  const bytes = new TextEncoder().encode('\uFEFF' + JSON.stringify({
   result: { tools: OFFICIAL_READ_TOOLS.map(name => ({ name })) }
  }));
  const body = new ReadableStream({
   start(controller) {
    controller.enqueue(bytes.slice(0, 1));
    controller.enqueue(bytes.slice(1, 2));
    controller.enqueue(bytes.slice(2));
    controller.close();
   }
  });
  const adapter = createCardPointersMcpAdapter({
   getAccessToken: () => 'synthetic-token', fetchImpl: () => new Response(body)
  });
  const result = await adapter.discoverCapabilities();
  assert.equal(result.available, true);
  assert.equal(result.readSupported, true);
  assert.equal(body.locked, false);
 });
});

test('write uncertainty distinguishes pre-dispatch failures from lost acknowledgements', async t => {
 for (const failure of ['pre-dispatch', 'invalid-json', 'invalid-stream-json', 'network', 'http-502']) {
  await t.test(failure, async () => {
   let tokenCalls = 0;
   let writeCalls = 0;
   const mock = makeMockMcpFetch({
    tools: [{ name: 'synthetic_write' }],
    writeHandler() {
     writeCalls++;
     if (writeCalls === 1 && failure === 'network') throw Error('synthetic transport failure');
     if (writeCalls === 1 && failure === 'invalid-json') {
      return { ok: true, status: 200, json() { throw Error('synthetic unreadable acknowledgement'); } };
     }
     if (writeCalls === 1 && failure === 'invalid-stream-json') return new Response('{not-json');
     if (writeCalls === 1 && failure === 'http-502') return new Response('synthetic server error', { status: 502 });
     return mcpJsonResponse({ result: { structuredContent: { receiptId: 'synthetic-receipt' } } });
    }
   });
   const adapter = createCardPointersMcpAdapter({
    getAccessToken() {
     if (++tokenCalls === 3 && failure === 'pre-dispatch') throw Error('synthetic credential failure');
     return 'synthetic-token';
    },
    fetchImpl: mock.fetchImpl, writeToolName: 'synthetic_write', now: fixedNow
   });
   const service = createCardPointersService({ enabled: true, allowWrites: true, adapter, now: fixedNow, verifyConsent: () => true });
   const request = {
    actor: { id: 'synthetic-owner' },
    entitlement: { entitlementId: 'synthetic-entitlement', stableAccountId: 'acct:synthetic', offerId: 'synthetic-offer' },
    idempotencyKey: 'same-key',
    consent: {
     consentId: 'synthetic-consent', actorId: 'synthetic-owner',
     entitlementId: 'synthetic-entitlement', stableAccountId: 'acct:synthetic',
     offerId: 'synthetic-offer', targetStatus: 'redeemed', expiresAt: NOW_EPOCH + 300
    }
   };
   const first = await service.updateRedemption(request);
   assert.equal(first.ok, false);
   assert.equal(first.reason, failure === 'pre-dispatch' ? 'missing_credentials'
    : failure.startsWith('invalid-') ? 'invalid_provider_response'
     : failure === 'http-502' ? 'provider_http_error' : 'network_error');
   assert.equal(first.outcomeUnknown, failure === 'pre-dispatch' ? undefined : true);
   const second = await service.updateRedemption(request);
   assert.equal(second.ok, failure === 'pre-dispatch');
   assert.equal(writeCalls, 1);
   if (failure !== 'pre-dispatch') {
    assert.equal(second.replayed, true);
    assert.equal(second.outcomeUnknown, true);
    const conflict = await service.updateRedemption({
     ...request, targetStatus: 'active', consent: { ...request.consent, targetStatus: 'active' }
    });
    assert.equal(conflict.outcome, WRITE_OUTCOME.CONFLICT);
    assert.equal(writeCalls, 1);
   }
  });
 }
});

test('elapsed deadlines reject synchronous stages before the timer callback', async t => {
 for (const stage of ['token', 'fetch', 'body']) {
  for (const elapsed of [9, 10]) {
   await t.test(`${stage} ${elapsed === 10 ? 'at deadline' : 'before deadline'}`, async t => {
    let clock = 0;
    t.mock.method(performance, 'now', () => clock);
    let fetchCalls = 0;
    let bodyCalls = 0;
    const adapter = createCardPointersMcpAdapter({
     timeoutMs: 10,
     getAccessToken() {
      if (stage === 'token') clock = elapsed;
      return 'synthetic-token';
     },
     fetchImpl() {
      fetchCalls++;
      if (stage === 'fetch') clock = elapsed;
      return {
       ok: true, status: 200,
       json() {
        bodyCalls++;
        if (stage === 'body') clock = elapsed;
        return { result: { tools: [] } };
       }
      };
     }
    });
    const result = await adapter.discoverCapabilities();
    assert.equal(result.available, elapsed < 10);
    if (elapsed === 10) assert.equal(result.reason, 'timeout');
    assert.equal(fetchCalls, stage === 'token' && elapsed === 10 ? 0 : 1);
    assert.equal(bodyCalls, stage !== 'body' && elapsed === 10 ? 0 : 1);
   });
  }
 }
});

test('default-off service makes zero adapter or consent calls and stays unmounted from worker', async () => {
 const workerSource = readFileSync(new URL('../src/worker.js', import.meta.url), 'utf8');
 assert.doesNotMatch(workerSource, /benefits\/cardpointers|createCardPointersService/);

 const service = createCardPointersService({
  adapter: {
   discoverCapabilities() { throw Error('must not run while disabled'); },
   fetchWalletAndOffers() { throw Error('must not run while disabled'); },
   updateRedemption() { throw Error('must not run while disabled'); }
  },
  verifyConsent() { throw Error('must not run while disabled'); }
 });

 const caps = await service.capabilities();
 assert.equal(caps.enabled, false);
 assert.equal(caps.state, SOURCE_STATE.DISABLED);
 assert.equal(caps.readSupported, false);
 assert.equal(caps.writeSupported, false);
 assert.equal(caps.manualFallbackRequired, true);
 assert.equal(Object.isFrozen(caps), true);

 const synced = await service.sync();
 assert.equal(synced.ok, false);
 assert.equal(synced.state, SOURCE_STATE.DISABLED);
 assert.equal(synced.freshness.status, SOURCE_STATE.DISABLED);
 assert.equal(synced.manualFallback.required, true);

 const reconciled = service.reconcile();
 assert.equal(reconciled.ok, false);
 assert.equal(reconciled.state, SOURCE_STATE.DISABLED);
 assert.equal(reconciled.totals.entitlementCount, 0);

 const writeRes = await service.updateRedemption({ entitlement: { entitlementId: 'e-1', stableAccountId: 'acct:1' } });
 assert.equal(writeRes.ok, false);
 assert.equal(writeRes.outcome, WRITE_OUTCOME.DISABLED);
 assert.equal(writeRes.manualFallback.required, true);
});

test('configuration validation rejects invalid service, MCP adapter, and manual snapshot options', () => {
 assert.throws(() => createCardPointersService({ enabled: 'true' }), /Invalid CardPointers service/);
 assert.throws(() => createCardPointersService({ allowWrites: 1 }), /Invalid CardPointers service/);
 assert.throws(() => createCardPointersService({ now: 'not-a-fn' }), /now must be a function/);
 assert.throws(() => createCardPointersService({ staleAfterSeconds: 0 }), /staleAfterSeconds/);
 assert.throws(() => createCardPointersService({ maxWriteReceipts: 0 }), /maxWriteReceipts/);
 assert.throws(() => createCardPointersService({ enabled: true }), /adapter required/);
 assert.throws(() => createCardPointersService({
  enabled: true,
  allowWrites: true,
  adapter: createManualCardPointersAdapter()
 }), /verifyConsent required/);

 assert.throws(() => createCardPointersMcpAdapter({
  endpoint: 'http://mcp.cardpointers.com/mcp',
  getAccessToken: () => 'tok'
 }), /Invalid CardPointers MCP endpoint/);
 assert.throws(() => createCardPointersMcpAdapter({
  endpoint: 'https://user:pass@mcp.cardpointers.com/mcp',
  getAccessToken: () => 'tok'
 }), /Invalid CardPointers MCP endpoint/);
 assert.throws(() => createCardPointersMcpAdapter({}), /getAccessToken required/);
 assert.throws(() => createCardPointersMcpAdapter({ getAccessToken: () => 'tok', fetchImpl: null }), /fetchImpl required/);
 assert.throws(() => createCardPointersMcpAdapter({ getAccessToken: () => 'tok', fetchImpl: () => {}, writeToolName: 'bad tool!' }), /writeToolName/);
 assert.throws(() => createCardPointersMcpAdapter({ getAccessToken: () => 'tok', fetchImpl: () => {}, timeoutMs: 0 }), /timeoutMs/);

 assert.throws(() => createManualCardPointersAdapter({ cards: 'bad' }), /must be arrays/);
 assert.throws(() => createManualCardPointersAdapter({ offers: null }), /must be arrays/);
});

test('card and offer deduplication removes duplicates, preserves per-card entitlements, and rejects PANs', () => {
 // Full PANs must never be accepted.
 assert.equal(normalizeAccountIdentity({ accountId: '4111 1111 1111 1111', bank: 'SyntheticBank' }), null);
 assert.equal(normalizeAccountIdentity({ cardName: 'Card 4111-1111-1111-1111', bank: 'SyntheticBank' }), null);
 assert.equal(normalizeAccountIdentity({ cardName: 'Platinum', bank: 'SyntheticBank', last4: '4111111111111111' }), null);
 assert.equal(normalizeAccountIdentity(null), null);
 assert.equal(normalizeAccountIdentity({}), null);
 assert.equal(normalizeAccountIdentity({ accountId: 'invalid id with space' }), null);
 assert.equal(normalizePromotionKey(null), null);
 assert.equal(normalizePromotionKey({}), null);

 const cardDedup = deduplicateCards([
  // Physical and wallet duplicate of the same underlying account
  {
   id: 'cp-card-1a',
   accountId: 'syn-plat-01',
   bank: 'SyntheticBank',
   card: 'Synthetic Platinum',
   last4: '1001',
   profile: 'p1',
   status: 'approved',
   annual_fee: 695,
   syncedAt: '2026-12-05T10:00:00Z'
  },
  {
   id: 'cp-card-1b',
   accountId: 'syn-plat-01',
   bank: 'SyntheticBank',
   card: 'Synthetic Platinum (Physical)',
   last4: '1001',
   profile: 'p1',
   status: 'approved',
   annual_fee: 695,
   approval_date: '2024-03-01',
   syncedAt: '2026-12-06T10:00:00Z'
  },
  // Second distinct card of the exact same product (different accountId / last4)
  {
   id: 'cp-card-2',
   accountId: 'syn-plat-02',
   bank: 'SyntheticBank',
   card: 'Synthetic Platinum',
   last4: '2002',
   profile: 'p2',
   status: 'approved',
   annual_fee: 695,
   syncedAt: '2026-12-06T10:00:00Z'
  },
  // Unique card without explicit accountId (for unambiguous name matching)
  {
   id: 'cp-card-3',
   bank: 'SyntheticBank',
   card: 'Synthetic Gold',
   last4: '3003',
   profile: 'p1',
   status: 'weird-status',
   syncedAt: '2026-12-06T10:00:00Z'
  },
  // Invalid entry with full PAN must be dropped
  {
   id: 'cp-bad',
   accountId: '5500-0000-0000-0004',
   bank: 'SyntheticBank',
   card: 'Leaked PAN'
  }
 ]);

 assert.equal(cardDedup.cards.length, 3);
 assert.equal(cardDedup.duplicateCount, 1);
 assert.equal(cardDedup.droppedInvalidCount, 1);
 const plat1 = cardDedup.cards.find(c => c.stableAccountId === 'acct:syn-plat-01');
 assert.deepEqual(plat1.sourceIds, ['cp-card-1a', 'cp-card-1b']);
 assert.equal(plat1.openedDate, '2024-03-01');
 const gold = cardDedup.cards.find(c => c.last4 === '3003');
 assert.equal(gold.status, 'unknown');

 const offerDedup = deduplicateOffers([
  // Duplicate sync copies of the SAME promotion on Card 1 (via two duplicate card source IDs)
  {
   id: 'off-1a',
   cardId: 'cp-card-1a',
   merchant: 'SyntheticStream Plus',
   title: 'Monthly Membership Credit',
   cadence: 'monthly',
   periodKey: '2026-12',
   value: 15,
   status: 'active',
   expiration: '2026-12-31',
   syncedAt: '2026-12-05T10:00:00Z'
  },
  {
   id: 'off-1b',
   cardId: 'cp-card-1b',
   merchant: '  syntheticstream   plus ',
   title: 'Monthly Membership Credit',
   cadence: 'monthly',
   periodKey: '2026-12',
   valueCents: 1500,
   status: 'active',
   expiration: '2026-12-31',
   syncedAt: '2026-12-06T10:00:00Z'
  },
  // Same promotion on Card 2 — MUST remain a distinct entitlement!
  {
   id: 'off-2',
   cardId: 'cp-card-2',
   merchant: 'SyntheticStream Plus',
   title: 'Monthly Membership Credit',
   cadence: 'monthly',
   periodKey: '2026-12',
   value: 15,
   status: 'active',
   expiration: '2026-12-31',
   syncedAt: '2026-12-06T10:00:00Z'
  },
  // Offer matched via unambiguous card descriptor (CLI output without cardId/last4)
  {
   id: 'off-3',
   bank: 'SyntheticBank',
   card: 'Synthetic Gold',
   profile: 'p1',
   merchant: 'SyntheticDining',
   title: 'Monthly Dining Credit',
   cadence: 'monthly',
   expiration: '2026-12-31',
   value: 10,
   total_used: 1,
   total_available: 1
  },
  null,
  { id: 'off-invalid', cardId: 'cp-card-1a' }
 ], cardDedup.cards);

 assert.equal(offerDedup.entitlements.length, 3);
 assert.equal(offerDedup.duplicateCount, 1);
 assert.equal(offerDedup.droppedInvalidCount, 2);

 const streamGroup = offerDedup.promotionGroups.find(g => g.merchant === 'SyntheticStream Plus');
 assert.equal(streamGroup.eligibleAccountCount, 2);
 assert.equal(streamGroup.totalEntitlementCents, 3000);
 assert.equal(streamGroup.entitlementIds.length, 2);

 const plat1Offer = offerDedup.entitlements.find(e => e.stableAccountId === 'acct:syn-plat-01');
 assert.deepEqual(plat1Offer.sourceOfferIds, ['off-1a', 'off-1b']);

 const goldOffer = offerDedup.entitlements.find(e => e.last4 === '3003');
 assert.equal(goldOffer.stableAccountId, gold.stableAccountId);
 assert.equal(goldOffer.cardPointersStatus, 'redeemed');

 // Non-array inputs degrade safely.
 assert.deepEqual(deduplicateCards(null).cards, []);
 assert.deepEqual(deduplicateOffers(null).entitlements, []);
});

test('reimbursed monthly membership still marked unused in CardPointers reconciles as verified_redeemed with drift while preserving sibling card entitlement', () => {
 const cards = deduplicateCards([
  { id: 'c1', accountId: 'syn-plat-01', bank: 'SyntheticBank', card: 'Synthetic Platinum', last4: '1001', profile: 'p1' },
  { id: 'c2', accountId: 'syn-plat-02', bank: 'SyntheticBank', card: 'Synthetic Platinum', last4: '2002', profile: 'p2' }
 ]).cards;

 const { entitlements } = deduplicateOffers([
  {
   id: 'offer-c1-dec',
   cardId: 'c1',
   merchant: 'SyntheticStream Plus',
   title: 'Monthly Membership Credit',
   cadence: 'monthly',
   periodKey: '2026-12',
   valueCents: 1500,
   status: 'active',
   totalUsed: 0,
   totalAvailable: 1,
   expiration: '2026-12-31',
   syncedAt: '2026-12-06T20:00:00Z'
  },
  {
   id: 'offer-c2-dec',
   cardId: 'c2',
   merchant: 'SyntheticStream Plus',
   title: 'Monthly Membership Credit',
   cadence: 'monthly',
   periodKey: '2026-12',
   valueCents: 1500,
   status: 'active',
   totalUsed: 0,
   totalAvailable: 1,
   expiration: '2026-12-31',
   syncedAt: '2026-12-06T20:00:00Z'
  }
 ], cards);

 const cpFreshness = evaluateSourceFreshness({ fetchedAt: '2026-12-06T20:00:00Z', now: fixedNow, mode: 'live' });
 const financialFreshness = evaluateSourceFreshness({
  fetchedAt: '2026-12-06T21:00:00Z',
  now: fixedNow,
  mode: 'live',
  authoritative: true
 });

 const result = reconcileEntitlements({
  entitlements,
  cardPointersFreshness: cpFreshness,
  financialFreshness,
  now: fixedNow,
  financialEvidence: [
   // Card 1: monthly membership charged and reimbursed by statement credit
   {
    id: 'tx-charge-1',
    type: 'charge',
    status: 'posted',
    stableAccountId: 'acct:syn-plat-01',
    merchant: 'SyntheticStream Plus',
    amountCents: 1500,
    postedAt: '2026-12-02T12:00:00Z',
    periodKey: '2026-12'
   },
   {
    id: 'tx-credit-1',
    type: 'statement_credit',
    status: 'posted',
    stableAccountId: 'acct:syn-plat-01',
    merchant: 'SyntheticStream Plus',
    amountCents: 1500,
    postedAt: '2026-12-04T12:00:00Z',
    periodKey: '2026-12'
   }
  ]
 });

 const card1Rec = result.entitlements.find(e => e.stableAccountId === 'acct:syn-plat-01');
 const card2Rec = result.entitlements.find(e => e.stableAccountId === 'acct:syn-plat-02');

 assert.equal(card1Rec.status, RECONCILIATION_STATUS.VERIFIED_REDEEMED);
 assert.equal(card1Rec.confidence, CONFIDENCE_LEVEL.HIGH);
 assert.equal(card1Rec.cardPointersStatus, 'active');
 assert.equal(card1Rec.redeemedAmountCents, 1500);
 assert.equal(card1Rec.remainingAmountCents, 0);
 assert.equal(card1Rec.drift, 'reimbursed_but_marked_unused');
 assert.equal(card1Rec.recommendedAction, 'mark_redeemed_in_cardpointers');
 assert.ok(card1Rec.evidence.some(ev => ev.kind === 'posted_statement_credit' && ev.verified === true));
 assert.ok(card1Rec.evidence.some(ev => ev.kind === 'posted_charge' && ev.verified === true));
 assert.ok(card1Rec.evidence.some(ev => ev.kind === 'cardpointers_status_active'));

 // Sibling card entitlement stays independent and verified unused
 assert.equal(card2Rec.status, RECONCILIATION_STATUS.VERIFIED_UNUSED);
 assert.equal(card2Rec.confidence, CONFIDENCE_LEVEL.HIGH);
 assert.equal(card2Rec.redeemedAmountCents, 0);
 assert.equal(card2Rec.remainingAmountCents, 1500);
 assert.equal(card2Rec.drift, 'none');

 assert.deepEqual(result.totals, {
  entitlementCount: 2,
  verifiedRedeemedCount: 1,
  verifiedUnusedCount: 1,
  likelyUnusedCount: 0,
  unverifiedCount: 0,
  driftCount: 1,
  totalEntitlementCents: 3000,
  totalRedeemedCents: 1500,
  totalRemainingCents: 1500
 });
});

test('reconciliation distinguishes all four states, partial credits, reversed credits, receipts, expiry, and staleness', () => {
 const cards = deduplicateCards([
  { id: 'c1', accountId: 'syn-1', bank: 'SyntheticBank', card: 'Card One', last4: '1111' }
 ]).cards;

 const makeOffers = () => deduplicateOffers([
  // 1. Partial credit with remaining balance
  { id: 'o1', cardId: 'c1', merchant: 'SyntheticRide', title: 'Monthly Ride Credit', cadence: 'monthly', periodKey: '2026-12', valueCents: 1500, status: 'active', expiration: '2026-12-31' },
  // 2. Pending credit / charge only -> unverified
  { id: 'o2', cardId: 'c1', merchant: 'SyntheticDelivery', title: 'Monthly Delivery Credit', cadence: 'monthly', periodKey: '2026-12', valueCents: 1000, status: 'active', expiration: '2026-12-31' },
  // 3. Receipt only -> unverified
  { id: 'o3', cardId: 'c1', merchant: 'SyntheticCoffee', title: 'Coffee Offer', periodKey: '2026-12', valueCents: 500, status: 'active', expiration: '2026-12-31' },
  // 4. Marked redeemed in CardPointers with NO financial credit -> unverified drift
  { id: 'o4', cardId: 'c1', merchant: 'SyntheticHotel', title: 'Hotel Credit', periodKey: '2026-12', valueCents: 5000, status: 'redeemed', redeemedDate: '2026-12-01', expiration: '2026-12-31' },
  // 5. Reversed credit should not count as redeemed -> verified_unused (when financial is authoritative)
  { id: 'o5', cardId: 'c1', merchant: 'SyntheticTransit', title: 'Transit Credit', periodKey: '2026-12', valueCents: 1000, status: 'active', expiration: '2026-12-31' },
  // 6. Expired unused offer -> remainingAmountCents 0
  { id: 'o6', cardId: 'c1', merchant: 'SyntheticGym', title: 'November Gym Credit', cadence: 'monthly', periodKey: '2026-11', valueCents: 2000, status: 'active', expiration: '2026-11-30' },
  // 7. Cleanly unused offer
  { id: 'o7', cardId: 'c1', merchant: 'SyntheticBooks', title: 'Bookstore Offer', periodKey: '2026-12', valueCents: 800, status: 'active', expiration: '2026-12-31' }
 ], cards).entitlements;

 const cpFresh = evaluateSourceFreshness({ fetchedAt: '2026-12-06T21:00:00Z', now: fixedNow, mode: 'live' });
 const finFresh = evaluateSourceFreshness({ fetchedAt: '2026-12-06T21:00:00Z', now: fixedNow, mode: 'live', authoritative: true });
 const finUnavailable = evaluateSourceFreshness({ available: false, reason: 'bank_feed_not_connected' });
 const cpStale = evaluateSourceFreshness({ fetchedAt: '2026-12-01T00:00:00Z', now: fixedNow, mode: 'live', staleAfterSeconds: 3600 });

 const financialEvidence = [
  { id: 'fin-partial', type: 'reimbursement', status: 'posted', issuer: 'SyntheticBank', last4: '1111', merchant: 'SyntheticRide', amountCents: 600, postedAt: '2026-12-03T10:00:00Z' },
  { id: 'fin-pending-cr', type: 'credit', status: 'pending', accountId: 'syn-1', merchant: 'SyntheticDelivery', amountCents: 1000, observedAt: '2026-12-05T10:00:00Z' },
  { id: 'fin-pending-chg', type: 'charge', status: 'pending', accountId: 'syn-1', merchant: 'SyntheticDelivery', amountCents: 1000, observedAt: '2026-12-05T09:00:00Z' },
  { id: 'fin-reversed', type: 'statement_credit', status: 'reversed', accountId: 'syn-1', merchant: 'SyntheticTransit', amountCents: 1000, postedAt: '2026-12-04T10:00:00Z' },
  // Wrong period should not match December SyntheticBooks
  { id: 'fin-wrong-period', type: 'statement_credit', status: 'posted', accountId: 'syn-1', merchant: 'SyntheticBooks', amountCents: 800, postedAt: '2026-11-10T10:00:00Z', periodKey: '2026-11' }
 ];
 const receiptEvidence = [
  { merchant: 'SyntheticCoffee', amountCents: 500, observedAt: '2026-12-05T15:00:00Z', last4: '1111' },
  // Receipt for a different card must not match Card One
  { merchant: 'SyntheticBooks', amountCents: 800, observedAt: '2026-12-05T15:00:00Z', last4: '9999' }
 ];

 // Case A: Authoritative fresh financial feed
 const withFin = reconcileEntitlements({
  entitlements: makeOffers(),
  financialEvidence,
  receiptEvidence,
  cardPointersFreshness: cpFresh,
  financialFreshness: finFresh,
  now: fixedNow
 });
 const byMerchant = m => withFin.entitlements.find(e => e.merchant === m);

 assert.equal(byMerchant('SyntheticRide').status, RECONCILIATION_STATUS.VERIFIED_UNUSED);
 assert.equal(byMerchant('SyntheticRide').partiallyRedeemed, true);
 assert.equal(byMerchant('SyntheticRide').redeemedAmountCents, 600);
 assert.equal(byMerchant('SyntheticRide').remainingAmountCents, 900);

 assert.equal(byMerchant('SyntheticDelivery').status, RECONCILIATION_STATUS.UNVERIFIED);
 assert.equal(byMerchant('SyntheticDelivery').drift, 'pending_reimbursement_confirmation');

 assert.equal(byMerchant('SyntheticCoffee').status, RECONCILIATION_STATUS.UNVERIFIED);
 assert.ok(byMerchant('SyntheticCoffee').evidence.some(ev => ev.kind === 'email_receipt'));

 assert.equal(byMerchant('SyntheticHotel').status, RECONCILIATION_STATUS.UNVERIFIED);
 assert.equal(byMerchant('SyntheticHotel').drift, 'marked_redeemed_without_financial_evidence');
 assert.equal(byMerchant('SyntheticHotel').remainingAmountCents, 0);

 assert.equal(byMerchant('SyntheticTransit').status, RECONCILIATION_STATUS.VERIFIED_UNUSED);
 assert.ok(byMerchant('SyntheticTransit').evidence.some(ev => ev.kind === 'statement_credit_reversed'));

 assert.equal(byMerchant('SyntheticGym').expired, true);
 assert.equal(byMerchant('SyntheticGym').status, RECONCILIATION_STATUS.VERIFIED_UNUSED);
 assert.equal(byMerchant('SyntheticGym').remainingAmountCents, 0);

 assert.equal(byMerchant('SyntheticBooks').status, RECONCILIATION_STATUS.VERIFIED_UNUSED);
 assert.equal(byMerchant('SyntheticBooks').remainingAmountCents, 800);

 // Case B: No authoritative financial feed -> likely_unused (and unverified for expired)
 const withoutFin = reconcileEntitlements({
  entitlements: makeOffers(),
  financialEvidence: [financialEvidence[0]],
  cardPointersFreshness: cpFresh,
  financialFreshness: finUnavailable,
  now: fixedNow
 });
 assert.equal(withoutFin.entitlements.find(e => e.merchant === 'SyntheticRide').status, RECONCILIATION_STATUS.LIKELY_UNUSED);
 assert.equal(withoutFin.entitlements.find(e => e.merchant === 'SyntheticBooks').status, RECONCILIATION_STATUS.LIKELY_UNUSED);
 assert.equal(withoutFin.entitlements.find(e => e.merchant === 'SyntheticBooks').confidence, CONFIDENCE_LEVEL.MEDIUM);
 assert.equal(withoutFin.entitlements.find(e => e.merchant === 'SyntheticGym').status, RECONCILIATION_STATUS.UNVERIFIED);

 // Case C: Stale CardPointers -> unverified with low confidence
 const staleRes = reconcileEntitlements({
  entitlements: makeOffers(),
  financialEvidence: [financialEvidence[0]],
  cardPointersFreshness: cpStale,
  financialFreshness: finUnavailable,
  now: fixedNow
 });
 assert.equal(staleRes.entitlements.find(e => e.merchant === 'SyntheticRide').status, RECONCILIATION_STATUS.UNVERIFIED);
 assert.equal(staleRes.entitlements.find(e => e.merchant === 'SyntheticBooks').status, RECONCILIATION_STATUS.UNVERIFIED);
 assert.equal(staleRes.entitlements.find(e => e.merchant === 'SyntheticBooks').confidence, CONFIDENCE_LEVEL.LOW);

 // Case D: Ambiguous credit matching two same-account promotions stays unverified instead of assigning by iteration order;
 // explicit entitlementId resolves the credit to one entitlement only.
 const twoSameMonth = deduplicateOffers([
  { id: 'a1', cardId: 'c1', merchant: 'SyntheticStream', title: 'Plan A', periodKey: '2026-12', valueCents: 1000, status: 'active' },
  { id: 'a2', cardId: 'c1', merchant: 'SyntheticStream', title: 'Plan B', periodKey: '2026-12', valueCents: 1000, status: 'active' }
 ], cards).entitlements;
 const ambiguousRes = reconcileEntitlements({
  entitlements: twoSameMonth,
  cardPointersFreshness: cpFresh,
  financialFreshness: finFresh,
  now: fixedNow,
  financialEvidence: [
   { id: 'one-credit-id', type: 'statement_credit', status: 'posted', stableAccountId: 'acct:syn-1', merchant: 'SyntheticStream', amountCents: 1000, periodKey: '2026-12' }
  ]
 });
 assert.equal(ambiguousRes.totals.verifiedRedeemedCount, 0);
 assert.equal(ambiguousRes.totals.unverifiedCount, 2);
 assert.ok(ambiguousRes.entitlements.every(e => e.drift === 'ambiguous_financial_match'));

 const targetedRes = reconcileEntitlements({
  entitlements: twoSameMonth,
  cardPointersFreshness: cpFresh,
  financialFreshness: finFresh,
  now: fixedNow,
  financialEvidence: [
   { id: 'one-credit-id', entitlementId: twoSameMonth[0].entitlementId, type: 'statement_credit', status: 'posted', stableAccountId: 'acct:syn-1', merchant: 'SyntheticStream', amountCents: 1000, periodKey: '2026-12' }
  ]
 });
 assert.equal(targetedRes.totals.verifiedRedeemedCount, 1);
 assert.equal(targetedRes.totals.verifiedUnusedCount, 1);
});

test('manual snapshot adapter provides offline read-only sync with explicit manual and stale freshness states', async () => {
 const adapter = createManualCardPointersAdapter({
  exportedAt: '2026-12-06T20:00:00Z',
  cards: [{ id: 'c1', accountId: 'syn-1', bank: 'SyntheticBank', card: 'Synthetic Gold', last4: '4004' }],
  offers: [{ id: 'o1', cardId: 'c1', merchant: 'SyntheticDining', title: 'Monthly Dining Credit', cadence: 'monthly', periodKey: '2026-12', value: 10, status: 'active' }]
 });

 const service = createCardPointersService({
  enabled: true,
  allowWrites: true,
  adapter,
  verifyConsent: async () => true,
  now: fixedNow,
  staleAfterSeconds: 14400
 });

 const caps = await service.capabilities();
 assert.equal(caps.state, SOURCE_STATE.MANUAL);
 assert.equal(caps.readSupported, true);
 assert.equal(caps.writeSupported, false);
 assert.equal(caps.manualFallbackRequired, true);
 assert.equal(caps.reason, 'manual_snapshot_read_only');

 const synced = await service.sync({
  financialFreshness: evaluateSourceFreshness({ available: false, reason: 'offline' })
 });
 assert.equal(synced.ok, true);
 assert.equal(synced.state, SOURCE_STATE.MANUAL);
 assert.equal(synced.freshness.status, SOURCE_STATE.MANUAL);
 assert.equal(synced.manualFallback, null);
 assert.equal(synced.reconciliation.totals.likelyUnusedCount, 1);

 // Manual snapshot write always returns explicit manual fallback
 const writeRes = await service.updateRedemption({
  actor: { id: 'owner-1' },
  entitlement: synced.entitlements[0],
  idempotencyKey: 'key-manual-1',
  consent: {
   consentId: 'cons-1',
   actorId: 'owner-1',
   entitlementId: synced.entitlements[0].entitlementId,
   stableAccountId: synced.entitlements[0].stableAccountId,
   targetStatus: 'redeemed',
   expiresAt: NOW_EPOCH + 300,
   confirmation: 'approved'
  }
 });
 assert.equal(writeRes.ok, false);
 assert.equal(writeRes.outcome, WRITE_OUTCOME.MANUAL_REQUIRED);
 assert.equal(writeRes.reason, 'manual_snapshot_read_only');
 assert.equal(writeRes.manualFallback.required, true);

 // Once past staleAfterSeconds, freshness flips to stale with manual fallback
 const staleService = createCardPointersService({
  enabled: true,
  adapter,
  now: () => NOW_EPOCH + 90000,
  staleAfterSeconds: 3600
 });
 const staleSync = await staleService.sync();
 assert.equal(staleSync.ok, true);
 assert.equal(staleSync.state, SOURCE_STATE.STALE);
 assert.equal(staleSync.freshness.stale, true);
 assert.equal(staleSync.manualFallback.reason, 'source_stale');
});

test('MCP adapter handles capability discovery, read sync, subscription -32001, auth failure, HTTP/RPC errors, timeouts, and aborts', async () => {
 const secretToken = 'synthetic-secret-bearer-token-do-not-leak';

 // 1. Standard read-only MCP discovery & sync
 const mock = makeMockMcpFetch({
  cards: [{ id: 'c1', accountId: 'syn-1', bank: 'SyntheticBank', card: 'Synthetic Platinum', last4: '1001' }],
  offers: [{ id: 'o1', cardId: 'c1', merchant: 'SyntheticStream Plus', title: 'Monthly Membership Credit', cadence: 'monthly', periodKey: '2026-12', value: 15, status: 'active' }]
 });
 const adapter = createCardPointersMcpAdapter({
  endpoint: OFFICIAL_MCP_ENDPOINT,
  getAccessToken: async () => secretToken,
  fetchImpl: mock.fetchImpl,
  now: fixedNow
 });
 const service = createCardPointersService({ enabled: true, adapter, now: fixedNow });

 const caps = await service.capabilities();
 assert.equal(caps.state, SOURCE_STATE.FRESH);
 assert.equal(caps.readSupported, true);
 assert.equal(caps.writeSupported, false);
 assert.equal(caps.reason, 'writes_disabled');
 assert.deepEqual(caps.readTools, [...OFFICIAL_READ_TOOLS]);

 const synced = await service.sync();
 assert.equal(synced.ok, true);
 assert.equal(synced.state, SOURCE_STATE.FRESH);
 assert.equal(synced.cards.length, 1);
 assert.equal(synced.entitlements.length, 1);
 assert.doesNotMatch(JSON.stringify(synced), new RegExp(secretToken));

 // Also supports structuredContent responses
 const structuredMock = makeMockMcpFetch({
  useStructuredContent: true,
  cards: [{ id: 'c1', accountId: 'syn-1', bank: 'SyntheticBank', card: 'Synthetic Platinum' }],
  offers: []
 });
 const structuredAdapter = createCardPointersMcpAdapter({
  getAccessToken: () => secretToken,
  fetchImpl: structuredMock.fetchImpl,
  now: fixedNow
 });
 const structuredFetched = await structuredAdapter.fetchWalletAndOffers();
 assert.equal(structuredFetched.ok, true);
 assert.equal(structuredFetched.cards.length, 1);

 // Direct updateRedemption on read-only MCP adapter returns manual_required
 const directWrite = await adapter.updateRedemption({ entitlementId: 'e1', stableAccountId: 'acct:syn-1', targetStatus: 'redeemed', idempotencyKey: 'k1' });
 assert.equal(directWrite.outcome, WRITE_OUTCOME.MANUAL_REQUIRED);

 // 2. CardPointers+ subscription required (-32001)
 const subAdapter = createCardPointersMcpAdapter({
  getAccessToken: () => secretToken,
  fetchImpl: async () => mcpJsonResponse({ jsonrpc: '2.0', id: 1, error: { code: -32001, message: 'CardPointers+ required', data: { upgrade_url: 'https://cardpointers.com/plus/' } } })
 });
 const subService = createCardPointersService({ enabled: true, adapter: subAdapter, now: fixedNow });
 const subCaps = await subService.capabilities();
 assert.equal(subCaps.state, SOURCE_STATE.UNAVAILABLE);
 assert.equal(subCaps.entitlementRequired, true);
 assert.equal(subCaps.reason, 'subscription_required');
 const subSync = await subService.sync();
 assert.equal(subSync.ok, false);
 assert.equal(subSync.entitlementRequired, true);
 assert.equal(subSync.manualFallback.reason, 'subscription_required');

 // 3. Auth failure (401), HTTP 500, malformed JSON, RPC error, invalid payload shape, missing credentials, network error
 const errorCases = [
  { name: '401', fetchImpl: async () => new Response('unauthorized', { status: 401 }), expected: 'authentication_failed' },
  { name: '500', fetchImpl: async () => new Response('err', { status: 500 }), expected: 'provider_http_error' },
  { name: 'bad-json', fetchImpl: async () => new Response('not-json', { status: 200 }), expected: 'invalid_provider_response' },
  { name: 'rpc-error', fetchImpl: async () => mcpJsonResponse({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'boom' } }), expected: 'provider_rpc_error' },
  { name: 'network', fetchImpl: async () => { throw Error('ECONNRESET'); }, expected: 'network_error' }
 ];
 for (const tc of errorCases) {
  const errAdapter = createCardPointersMcpAdapter({ getAccessToken: () => secretToken, fetchImpl: tc.fetchImpl });
  const res = await errAdapter.discoverCapabilities();
  assert.equal(res.available, false, tc.name);
  assert.equal(res.reason, tc.expected, tc.name);
  assert.doesNotMatch(JSON.stringify(res), new RegExp(secretToken));
 }

 const noCredAdapter = createCardPointersMcpAdapter({ getAccessToken: () => '', fetchImpl: async () => { throw Error('must not call'); } });
 assert.equal((await noCredAdapter.discoverCapabilities()).reason, 'missing_credentials');

 // Invalid tool payload shape in fetchWalletAndOffers (both cards bad and offers bad)
 const badOffersAdapter = createCardPointersMcpAdapter({
  getAccessToken: () => secretToken,
  fetchImpl: async (_url, init) => {
   const p = JSON.parse(init.body);
   if (p.params.name === 'list_my_cards') {
    return mcpJsonResponse({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify({ cards: [] }) }] } });
   }
   return mcpJsonResponse({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'not-json' }] } });
  }
 });
 assert.equal((await badOffersAdapter.fetchWalletAndOffers()).reason, 'invalid_provider_response');

 const failOffersAdapter = createCardPointersMcpAdapter({
  getAccessToken: () => secretToken,
  fetchImpl: async (_url, init) => {
   const p = JSON.parse(init.body);
   if (p.params.name === 'list_my_cards') {
    return mcpJsonResponse({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify({ cards: [] }) }] } });
   }
   return new Response('err', { status: 503 });
  }
 });
 assert.equal((await failOffersAdapter.fetchWalletAndOffers()).reason, 'provider_http_error');

 // 4. Timeout and explicit abort signal handling
 const slowAdapter = createCardPointersMcpAdapter({
  getAccessToken: () => secretToken,
  timeoutMs: 20,
  fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
   init.signal.addEventListener('abort', () => reject(Object.assign(Error('aborted'), { name: 'AbortError' })));
  })
 });
 assert.equal((await slowAdapter.discoverCapabilities()).reason, 'timeout');

 const preAborted = new AbortController();
 preAborted.abort();
 assert.equal((await slowAdapter.discoverCapabilities({ signal: preAborted.signal })).reason, 'aborted');

 const midAbort = new AbortController();
 const midPromise = slowAdapter.discoverCapabilities({ signal: midAbort.signal });
 setTimeout(() => midAbort.abort(), 5);
 assert.equal((await midPromise).reason, 'aborted');

 // 5. Throwing adapter methods degrade cleanly in service
 const throwingService = createCardPointersService({
  enabled: true,
  adapter: {
   discoverCapabilities() { throw Error('boom'); },
   fetchWalletAndOffers() { throw Error('boom'); }
  },
  now: fixedNow
 });
 assert.equal((await throwingService.capabilities()).reason, 'capability_discovery_failed');
 const failedSync = await throwingService.sync();
 assert.equal(failedSync.ok, false);
 assert.equal(failedSync.state, SOURCE_STATE.UNAVAILABLE);
 assert.equal(failedSync.manualFallback.reason, 'sync_exception');
});

test('authorized redemption writes require explicit consent, coalesce concurrent idempotent writes, detect conflicts, and fall back safely on failures', async () => {
 const writeCalls = [];
 let releaseWrite;
 let failNextWrite = false;

 const mock = makeMockMcpFetch({
  tools: [...OFFICIAL_READ_TOOLS.map(name => ({ name })), { name: 'update_offer_redemption' }],
  cards: [{ id: 'c1', accountId: 'syn-1', bank: 'SyntheticBank', card: 'Synthetic Platinum', last4: '1001' }],
  offers: [{ id: 'o1', cardId: 'c1', merchant: 'SyntheticStream Plus', title: 'Monthly Membership Credit', cadence: 'monthly', periodKey: '2026-12', value: 15, status: 'active' }],
  writeHandler: async (args, payload) => {
   writeCalls.push(args);
   if (releaseWrite) {
    await new Promise(resolve => { releaseWrite.push(resolve); });
   }
   if (failNextWrite) {
    return new Response('request rejected', { status: 400 });
   }
   return mcpJsonResponse({
    jsonrpc: '2.0',
    id: payload.id,
    result: { structuredContent: { receiptId: `rcpt-${writeCalls.length}` } }
   });
  }
 });

 const adapter = createCardPointersMcpAdapter({
  getAccessToken: () => 'tok-write-test',
  fetchImpl: mock.fetchImpl,
  writeToolName: 'update_offer_redemption',
  now: fixedNow
 });

 let consentAllowed = true;
 let consentThrows = false;
 const verifyConsent = async (_actor, details, confirmation) => {
  if (consentThrows) throw Error('consent store unavailable');
  return consentAllowed && confirmation === JSON.stringify(details);
 };

 const service = createCardPointersService({
  enabled: true,
  allowWrites: true,
  adapter,
  verifyConsent,
  now: fixedNow,
  maxWriteReceipts: 2
 });

 const synced = await service.sync();
 const ent = synced.entitlements[0];
 const actor = { id: 'owner-1' };
 const makeConsent = (overrides = {}) => {
  const idempotencyKey = overrides.idempotencyKey || 'idem-1';
  const targetStatus = overrides.targetStatus || 'redeemed';
  const expiresAt = overrides.expiresAt ?? NOW_EPOCH + 300;
  const offerId = 'offerId' in overrides ? overrides.offerId : (ent.sourceOfferIds[0] || null);
  const details = {
   consentId: overrides.consentId || 'consent-1',
   actorId: overrides.actorId || actor.id,
   entitlementId: overrides.entitlementId || ent.entitlementId,
   stableAccountId: overrides.stableAccountId || ent.stableAccountId,
   offerId,
   targetStatus,
   idempotencyKey,
   expiresAt
  };
  return {
   ...details,
   confirmation: overrides.confirmation ?? JSON.stringify(details)
  };
 };

 // 1. Validation & consent denial paths never invoke provider write
 assert.equal((await service.updateRedemption({ actor: null, entitlement: ent, idempotencyKey: 'k1' })).reason, 'invalid_actor');
 assert.equal((await service.updateRedemption({ actor, entitlement: null, idempotencyKey: 'k1' })).reason, 'invalid_entitlement');
 assert.equal((await service.updateRedemption({ actor, entitlement: ent, targetStatus: 'deleted', idempotencyKey: 'k1' })).reason, 'invalid_target_status');
 assert.equal((await service.updateRedemption({ actor, entitlement: ent, idempotencyKey: 'bad key!' })).reason, 'invalid_idempotency_key');
 assert.equal((await service.updateRedemption({ actor, entitlement: ent, idempotencyKey: 'k1', consent: null })).reason, 'consent_required');
 assert.equal((await service.updateRedemption({ actor, entitlement: ent, idempotencyKey: 'k1', consent: makeConsent({ idempotencyKey: 'k1', expiresAt: NOW_EPOCH }) })).reason, 'consent_expired');
 assert.equal((await service.updateRedemption({ actor, entitlement: ent, idempotencyKey: 'k1', consent: makeConsent({ idempotencyKey: 'k1', actorId: 'other-user' }) })).reason, 'consent_mismatch');
 assert.equal((await service.updateRedemption({ actor, entitlement: ent, idempotencyKey: 'k1', consent: makeConsent({ idempotencyKey: 'k1', confirmation: 'forged' }) })).reason, 'consent_denied');
 consentAllowed = false;
 assert.equal((await service.updateRedemption({ actor, entitlement: ent, idempotencyKey: 'k1', consent: makeConsent({ idempotencyKey: 'k1' }) })).reason, 'consent_denied');
 consentAllowed = true;
 consentThrows = true;
 assert.equal((await service.updateRedemption({ actor, entitlement: ent, idempotencyKey: 'k1', consent: makeConsent({ idempotencyKey: 'k1' }) })).reason, 'consent_denied');
 consentThrows = false;
 assert.equal(writeCalls.length, 0);

 // 2. Definitive provider rejection returns failed + manual fallback and remains retryable
 failNextWrite = true;
 const failedWrite = await service.updateRedemption({
  actor,
  entitlement: ent,
  idempotencyKey: 'idem-retry',
  consent: makeConsent({ idempotencyKey: 'idem-retry' })
 });
 assert.equal(failedWrite.ok, false);
 assert.equal(failedWrite.outcome, WRITE_OUTCOME.FAILED);
 assert.equal(failedWrite.reason, 'provider_http_error');
 assert.equal(failedWrite.outcomeUnknown, undefined);
 assert.equal(failedWrite.manualFallback.required, true);
 assert.equal(writeCalls.length, 1);

 failNextWrite = false;
 // 3. Concurrent identical authorized writes coalesce to ONE provider call; conflicting target under same in-flight key returns CONFLICT
 releaseWrite = [];
 const p1 = service.updateRedemption({
  actor,
  entitlement: ent,
  idempotencyKey: 'idem-retry',
  consent: makeConsent({ idempotencyKey: 'idem-retry' })
 });
 const p2 = service.updateRedemption({
  actor,
  entitlement: ent,
  idempotencyKey: 'idem-retry',
  consent: makeConsent({ idempotencyKey: 'idem-retry' })
 });
 // Wait until write handler has been entered once
 while (releaseWrite.length === 0) await new Promise(r => setTimeout(r, 5));
 const conflictInflight = await service.updateRedemption({
  actor,
  entitlement: ent,
  targetStatus: 'active',
  idempotencyKey: 'idem-retry',
  consent: makeConsent({ idempotencyKey: 'idem-retry', targetStatus: 'active' })
 });
 assert.equal(conflictInflight.ok, false);
 assert.equal(conflictInflight.outcome, WRITE_OUTCOME.CONFLICT);

 for (const fn of releaseWrite) fn();
 releaseWrite = null;

 const [r1, r2] = await Promise.all([p1, p2]);
 assert.equal(r1.ok, true);
 assert.equal(r2.ok, true);
 assert.equal(r1.outcome, WRITE_OUTCOME.UPDATED);
 assert.equal(r1.providerReceipt, r2.providerReceipt);
 assert.equal(writeCalls.length, 2); // 1 failed + 1 coalesced success

 // 4. Replay completed key returns cached receipt without calling provider again
 const replay = await service.updateRedemption({
  actor,
  entitlement: ent,
  idempotencyKey: 'idem-retry',
  consent: makeConsent({ idempotencyKey: 'idem-retry' })
 });
 assert.equal(replay.ok, true);
 assert.equal(replay.replayed, true);
 assert.equal(writeCalls.length, 2);

 // 5. Conflicting payload on completed key returns CONFLICT
 const conflictCompleted = await service.updateRedemption({
  actor,
  entitlement: ent,
  targetStatus: 'active',
  idempotencyKey: 'idem-retry',
  consent: makeConsent({ idempotencyKey: 'idem-retry', targetStatus: 'active' })
 });
 assert.equal(conflictCompleted.outcome, WRITE_OUTCOME.CONFLICT);

 // 6. Second distinct receipt fills maxWriteReceipts (2), third rejects safely
 const secondOk = await service.updateRedemption({
  actor,
  entitlement: ent,
  idempotencyKey: 'idem-2',
  consent: makeConsent({ idempotencyKey: 'idem-2' })
 });
 assert.equal(secondOk.ok, true);
 const thirdCap = await service.updateRedemption({
  actor,
  entitlement: ent,
  idempotencyKey: 'idem-3',
  consent: makeConsent({ idempotencyKey: 'idem-3' })
 });
 assert.equal(thirdCap.ok, false);
 assert.equal(thirdCap.reason, 'receipt_capacity_exceeded');
 assert.equal(thirdCap.manualFallback.required, true);

 // 7. Adapter write throwing exception or read-only service returns manual_required / failed safely
 const readOnlyService = createCardPointersService({ enabled: true, allowWrites: false, adapter, now: fixedNow });
 const roRes = await readOnlyService.updateRedemption({ actor, entitlement: ent, idempotencyKey: 'idem-ro' });
 assert.equal(roRes.outcome, WRITE_OUTCOME.MANUAL_REQUIRED);
 assert.equal(roRes.reason, 'writes_disabled');

 const throwingWriteService = createCardPointersService({
  enabled: true,
  allowWrites: true,
  verifyConsent: async () => true,
  now: fixedNow,
  adapter: {
   mode: 'live',
   discoverCapabilities: async () => ({ available: true, mode: 'live', readSupported: true, writeSupported: true, writeTools: ['custom_write'] }),
   fetchWalletAndOffers: async () => ({ ok: true, cards: [], offers: [], fetchedAt: '2026-12-06T21:00:00Z' }),
   updateRedemption: async () => { throw Error('socket closed'); }
  }
 });
 const excRes = await throwingWriteService.updateRedemption({
  actor,
  entitlement: ent,
  idempotencyKey: 'idem-exc',
  consent: makeConsent({ idempotencyKey: 'idem-exc' })
 });
 assert.equal(excRes.ok, false);
 assert.equal(excRes.outcome, WRITE_OUTCOME.FAILED);
 assert.equal(excRes.reason, 'provider_write_exception');

 // 8. Service reconcile() helper directly accepts raw cards + offers
 const directReconcile = service.reconcile({
  cards: [{ id: 'c1', accountId: 'syn-1', bank: 'SyntheticBank', card: 'Synthetic Platinum', last4: '1001' }],
  offers: [{ id: 'o1', cardId: 'c1', merchant: 'SyntheticStream Plus', title: 'Monthly Membership Credit', cadence: 'monthly', periodKey: '2026-12', value: 15, status: 'active' }],
  cardPointersFreshness: evaluateSourceFreshness({ fetchedAt: '2026-12-06T21:00:00Z', now: fixedNow, mode: 'live' }),
  financialFreshness: evaluateSourceFreshness({ fetchedAt: '2026-12-06T21:00:00Z', now: fixedNow, mode: 'live', authoritative: true }),
  financialEvidence: [{ id: 'cr-1', type: 'statement_credit', status: 'posted', accountId: 'syn-1', merchant: 'SyntheticStream Plus', amountCents: 1500, periodKey: '2026-12' }]
 });
 assert.equal(directReconcile.ok, true);
 assert.equal(directReconcile.promotionGroups.length, 1);
 assert.equal(directReconcile.totals.verifiedRedeemedCount, 1);

 // 9. Adapter without updateRedemption method and adapter returning manual_required mid-write
 const noWriteMethodService = createCardPointersService({
  enabled: true,
  allowWrites: true,
  verifyConsent: async () => true,
  now: fixedNow,
  adapter: {
   discoverCapabilities: async () => ({ available: true, readSupported: true, writeSupported: false }),
   fetchWalletAndOffers: async () => ({ ok: true, cards: [], offers: [], fetchedAt: '2026-12-06T21:00:00Z' })
  }
 });
 assert.equal((await noWriteMethodService.updateRedemption({ actor, entitlement: ent, idempotencyKey: 'k-nw' })).reason, 'unsupported_write_capability');

 const midManualService = createCardPointersService({
  enabled: true,
  allowWrites: true,
  verifyConsent: async () => true,
  now: fixedNow,
  adapter: {
   discoverCapabilities: async () => ({ available: true, readSupported: true, writeSupported: true, writeTools: ['w'] }),
   fetchWalletAndOffers: async () => ({ ok: true, cards: [], offers: [], fetchedAt: '2026-12-06T21:00:00Z' }),
   updateRedemption: async () => ({ ok: false, outcome: WRITE_OUTCOME.MANUAL_REQUIRED, reason: 'tool_removed' })
  }
 });
 const midManualRes = await midManualService.updateRedemption({
  actor,
  entitlement: ent,
  idempotencyKey: 'k-mid-manual',
  consent: makeConsent({ idempotencyKey: 'k-mid-manual' })
 });
 assert.equal(midManualRes.outcome, WRITE_OUTCOME.MANUAL_REQUIRED);
 assert.equal(midManualRes.reason, 'tool_removed');
});

test('freshness edge cases, direct identity matching, expired status, and write tool disappearing mid-run', async () => {
 // Freshness: missing timestamp, ms timestamps, and default clock
 const missingTs = evaluateSourceFreshness({ fetchedAt: null });
 assert.equal(missingTs.status, SOURCE_STATE.UNAVAILABLE);
 assert.equal(missingTs.reason, 'missing_timestamp');

 const invalidTs = evaluateSourceFreshness({ fetchedAt: -10, now: Date.now() });
 assert.equal(invalidTs.status, SOURCE_STATE.UNAVAILABLE);

 const msFresh = evaluateSourceFreshness({ fetchedAt: Date.now() - 5000 });
 assert.equal(msFresh.status, SOURCE_STATE.FRESH);

 // Offer identity matching via stableAccountId and accountId + redeemedDate inference + expired status
 const { cards } = deduplicateCards([
  { id: 'c1', accountId: 'syn-1', bank: 'SyntheticBank', card: 'Platinum', last4: '1001' }
 ]);
 const { entitlements } = deduplicateOffers([
  { id: 'o-stable', stableAccountId: 'acct:syn-1', merchant: 'SyntheticAir', title: 'Airline Fee', periodKey: '2026-12', valueCents: 2000, redeemedDate: '2026-12-01' },
  { id: 'o-acct', accountId: 'syn-1', merchant: 'SyntheticLounge', title: 'Lounge Pass', periodKey: '2026-12', valueCents: 3000, status: 'expired' },
  { id: 'o-fallback', bank: 'SyntheticBank', card: 'New Card', last4: '5555', merchant: 'SyntheticFuel', title: 'Fuel Offer', valueCents: 500 }
 ], cards);
 assert.equal(entitlements.length, 3);
 const airEnt = entitlements.find(e => e.merchant === 'SyntheticAir');
 const loungeEnt = entitlements.find(e => e.merchant === 'SyntheticLounge');
 assert.equal(airEnt.cardPointersStatus, 'redeemed');
 assert.equal(loungeEnt.cardPointersStatus, 'expired');

 // Reconcile with direct entitlementId match and unavailable CardPointers freshness
 const directMatch = reconcileEntitlements({
  entitlements,
  cardPointersFreshness: evaluateSourceFreshness({ available: false, reason: 'offline' }),
  financialFreshness: evaluateSourceFreshness({ available: false, reason: 'offline' }),
  financialEvidence: [
   { id: 'cr-direct', type: 'statement_credit', status: 'posted', entitlementId: airEnt.entitlementId, amountCents: 2000 }
  ]
 });
 const recAir = directMatch.entitlements.find(e => e.merchant === 'SyntheticAir');
 const recFuel = directMatch.entitlements.find(e => e.merchant === 'SyntheticFuel');
 const recLounge = directMatch.entitlements.find(e => e.merchant === 'SyntheticLounge');
 assert.equal(recAir.status, RECONCILIATION_STATUS.VERIFIED_REDEEMED);
 assert.equal(recAir.drift, 'none');
 assert.equal(recFuel.status, RECONCILIATION_STATUS.UNVERIFIED);
 assert.equal(recFuel.confidence, CONFIDENCE_LEVEL.NONE);
 assert.equal(recLounge.expired, true);
 assert.equal(recLounge.remainingAmountCents, 0);

 // MCP adapter with writeToolName configured when server does not advertise it returns manual_required
 const noWriteMock = makeMockMcpFetch({ tools: [{ name: 'list_my_cards' }, { name: 'list_my_offers' }] });
 const noWriteAdapter = createCardPointersMcpAdapter({
  getAccessToken: () => 'tok-1',
  fetchImpl: noWriteMock.fetchImpl,
  writeToolName: 'update_offer_redemption',
  now: fixedNow
 });
 const missingToolRes = await noWriteAdapter.updateRedemption({
  entitlementId: airEnt.entitlementId,
  stableAccountId: airEnt.stableAccountId,
  targetStatus: 'redeemed',
  idempotencyKey: 'k-missing-tool'
 });
 assert.equal(missingToolRes.outcome, WRITE_OUTCOME.MANUAL_REQUIRED);
 assert.equal(missingToolRes.reason, 'no_official_write_tool');

 // MCP write succeeding without explicit receiptId falls back to idempotencyKey
 const minimalWriteMock = makeMockMcpFetch({
  tools: [{ name: 'list_my_cards' }, { name: 'list_my_offers' }, { name: 'mark_redeemed' }],
  writeHandler: async (_args, payload) => mcpJsonResponse({ jsonrpc: '2.0', id: payload.id, result: { content: [{ type: 'text', text: '{}' }] } })
 });
 const minWriteAdapter = createCardPointersMcpAdapter({
  getAccessToken: () => 'tok-1',
  fetchImpl: minimalWriteMock.fetchImpl,
  writeToolName: 'mark_redeemed',
  now: fixedNow
 });
 const minWriteRes = await minWriteAdapter.updateRedemption({
  entitlementId: airEnt.entitlementId,
  stableAccountId: airEnt.stableAccountId,
  targetStatus: 'redeemed',
  idempotencyKey: 'k-fallback-receipt'
 });
 assert.equal(minWriteRes.ok, true);
 assert.equal(minWriteRes.providerReceipt, 'k-fallback-receipt');

 // Service reconcile() accepts pre-deduplicated entitlements directly
 const svc = createCardPointersService({ enabled: true, adapter: createManualCardPointersAdapter(), now: fixedNow });
 const preDedupRes = svc.reconcile({
  entitlements: [airEnt],
  cardPointersFreshness: evaluateSourceFreshness({ fetchedAt: '2026-12-06T21:00:00Z', now: fixedNow }),
  financialFreshness: evaluateSourceFreshness({ available: false })
 });
 assert.equal(preDedupRes.ok, true);
 assert.equal(preDedupRes.entitlements.length, 1);

 // Direct manual adapter updateRedemption always returns manual_required
 const manualDirect = await createManualCardPointersAdapter().updateRedemption();
 assert.equal(manualDirect.outcome, WRITE_OUTCOME.MANUAL_REQUIRED);

 // Exact YYYY-MM-DD periodKey match & empty MCP content payload
 const exactPeriodOffer = deduplicateOffers([
  { id: 'o-day', cardId: 'c1', merchant: 'SyntheticDayPass', title: 'Single Day Pass', periodKey: '2026-12-05', valueCents: 1200, status: 'active' }
 ], cards).entitlements;
 const exactRes = reconcileEntitlements({
  entitlements: exactPeriodOffer,
  cardPointersFreshness: evaluateSourceFreshness({ fetchedAt: '2026-12-06T21:00:00Z', now: fixedNow }),
  financialFreshness: evaluateSourceFreshness({ fetchedAt: '2026-12-06T21:00:00Z', now: fixedNow, authoritative: true }),
  financialEvidence: [
   { id: 'cr-day', type: 'statement_credit', status: 'posted', accountId: 'syn-1', merchant: 'SyntheticDayPass', amountCents: 1200, postedAt: '2026-12-05T12:00:00Z' }
  ]
 });
 assert.equal(exactRes.totals.verifiedRedeemedCount, 1);

 const emptyTextAdapter = createCardPointersMcpAdapter({
  getAccessToken: () => 'tok-1',
  fetchImpl: async () => mcpJsonResponse({ jsonrpc: '2.0', id: 1, result: { content: [] } })
 });
 assert.equal((await emptyTextAdapter.fetchWalletAndOffers({ profile: '' })).reason, 'invalid_provider_response');

 // Minimal card identities (accountId-only, issuer-only with openedDate, provider-id fallback, unresolved null)
 const idOnly = normalizeAccountIdentity({ accountId: 'syn-min' });
 assert.equal(idOnly.issuer, 'Unknown');
 assert.equal(idOnly.cardName, 'Unknown Card');
 const issuerOpened = normalizeAccountIdentity({ issuer: 'SyntheticBank', openedDate: '2025-01-15' });
 assert.match(issuerOpened.stableAccountId, /^card:p1:syntheticbank:unknown:2025-01-15$/);
 const providerOnly = normalizeAccountIdentity({ cardName: 'Minimal Card', id: 'cp-prov-1' });
 assert.match(providerOnly.stableAccountId, /^prov:p1:unknown:minimal-card:cp-prov-1$/);
 assert.equal(normalizeAccountIdentity({ cardName: 'Minimal Card' }), null);

 // Percentage/variable-value offer (valueCents: 0) reconciled via posted credit, plus expired offer with pending charge or stale CP
 const varOffers = deduplicateOffers([
  { id: 'o-pct', cardId: 'c1', merchant: 'SyntheticGrocer', title: '10% Back Grocery Offer', periodKey: '2026-12', valueCents: 0, status: 'active' },
  { id: 'o-exp-pend', cardId: 'c1', merchant: 'SyntheticCloud', title: 'Nov Cloud Credit', periodKey: '2026-11', valueCents: 1000, status: 'expired' }
 ], cards).entitlements;
 const varRec = reconcileEntitlements({
  entitlements: varOffers,
  cardPointersFreshness: evaluateSourceFreshness({ fetchedAt: '2026-12-06T21:00:00Z', now: fixedNow }),
  financialFreshness: evaluateSourceFreshness({ fetchedAt: '2026-12-06T21:00:00Z', now: fixedNow, authoritative: true }),
  financialEvidence: [
   { id: 'cr-pct', type: 'statement_credit', status: 'posted', accountId: 'syn-1', merchant: 'SyntheticGrocer', amountCents: 450, periodKey: '2026-12' },
   { id: 'chg-exp', type: 'charge', status: 'pending', accountId: 'syn-1', merchant: 'SyntheticCloud', amountCents: 1000, periodKey: '2026-11' }
  ]
 });
 const pctItem = varRec.entitlements.find(e => e.merchant === 'SyntheticGrocer');
 const expPendItem = varRec.entitlements.find(e => e.merchant === 'SyntheticCloud');
 assert.equal(pctItem.status, RECONCILIATION_STATUS.VERIFIED_REDEEMED);
 assert.equal(pctItem.redeemedAmountCents, 450);
 assert.equal(expPendItem.status, RECONCILIATION_STATUS.UNVERIFIED);
 assert.equal(expPendItem.remainingAmountCents, 0);

 const staleExpRec = reconcileEntitlements({
  entitlements: [varOffers.find(e => e.merchant === 'SyntheticCloud')],
  cardPointersFreshness: evaluateSourceFreshness({ fetchedAt: '2026-12-01T00:00:00Z', now: fixedNow, staleAfterSeconds: 3600 }),
  financialFreshness: evaluateSourceFreshness({ available: false })
 });
 assert.equal(staleExpRec.entitlements[0].remainingAmountCents, 0);
 assert.equal(staleExpRec.entitlements[0].status, RECONCILIATION_STATUS.UNVERIFIED);
});

test('review regressions: PAN screening across metadata, canonical/discriminator identity, validity windows, duplicate credit IDs, unknown status, and write/MCP safety', async () => {
 // 1. PAN screening covers id, issuer, profile, merchant, and title on cards & offers
 const panCards = deduplicateCards([
  { id: '4111111111111111', accountId: 'syn-ok', bank: 'SyntheticBank', card: 'Plat' },
  { id: 'c-ok', accountId: 'syn-ok-2', bank: 'Bank 5500-0000-0000-0004', card: 'Plat' },
  { id: 'c-ok2', accountId: 'syn-ok-3', bank: 'SyntheticBank', card: 'Plat', profile: '4111 1111 1111 1111' }
 ]);
 assert.equal(panCards.cards.length, 0);
 assert.equal(panCards.droppedInvalidCount, 3);

 const cleanCards = deduplicateCards([
  { id: 'c1', accountId: 'syn-1', bank: 'SyntheticBank', card: 'Synthetic Platinum', last4: '1001', profile: 'p1', approval_date: '2024-01-10' },
  // Same-product cards distinguished by snake_case approval_date and provider IDs
  { id: 'c2', bank: 'SyntheticBank', card: 'Synthetic Rewards', profile: 'p1', approval_date: '2024-02-01' },
  { id: 'c3', bank: 'SyntheticBank', card: 'Synthetic Rewards', profile: 'p1', approval_date: '2025-05-01' },
  // Two cards with same descriptor and no accountId/last4/date stay separate via provider id
  { id: 'c4', bank: 'SyntheticBank', card: 'Synthetic Basic', profile: 'p1' },
  { id: 'c5', bank: 'SyntheticBank', card: 'Synthetic Basic', profile: 'p1' }
 ]).cards;
 assert.equal(cleanCards.length, 5);

 // 2. Round-tripping normalized cards preserves canonical stableAccountId (no acct:acct: prefixing)
 const roundTripped = deduplicateCards(cleanCards);
 assert.deepEqual(roundTripped.cards.map(c => c.stableAccountId), cleanCards.map(c => c.stableAccountId));
 assert.equal(normalizeAccountIdentity({ stableAccountId: 'not-canonical' }), null);

 // 3. Offer PAN screening, unique explicit last4/approval_date resolution to acct: identity, and ambiguous descriptor rejection
 const offerRes = deduplicateOffers([
  { id: '4111111111111111', cardId: 'c1', merchant: 'SyntheticShop', title: 'Offer', valueCents: 500 },
  { id: 'o-pan-merchant', cardId: 'c1', merchant: 'Card 4111-1111-1111-1111', title: 'Offer', valueCents: 500 },
  // Explicit last4 matches c1's acct:syn-1 instead of synthesizing card:...
  { id: 'o-last4', bank: 'SyntheticBank', card: 'Synthetic Platinum', profile: 'p1', last4: '1001', merchant: 'SyntheticOneTime', title: 'One-Time $10 Offer', valueCents: 1000, periodStart: '2026-12-01', expiration: '2026-12-31', status: 'active' },
  // Explicit approval_date resolves uniquely to c2
  { id: 'o-opened', bank: 'SyntheticBank', card: 'Synthetic Rewards', profile: 'p1', approval_date: '2024-02-01', merchant: 'SyntheticAnnual', title: 'Annual Travel Credit', cadence: 'annual', expiration: '2026-12-31', valueCents: 2000, status: 'active' },
  // Ambiguous descriptor-only offer matching both c4 and c5 must be dropped, not merged
  { id: 'o-ambig', bank: 'SyntheticBank', card: 'Synthetic Basic', profile: 'p1', merchant: 'SyntheticAmbig', title: 'Ambig Offer', valueCents: 500 },
  // Ambiguous last4 matching two cards with same last4 (when present) and explicit last4 without issuer
  { id: 'o-last4-no-issuer', profile: 'p1', last4: '1001', merchant: 'SyntheticNoIssuer', title: 'No Issuer Offer', valueCents: 300, status: 'active' },
  // Unknown offer status on c1
  { id: 'o-unk', cardId: 'c1', merchant: 'SyntheticUnknown', title: 'Unknown State Offer', periodKey: '2026-12', valueCents: 1500, status: 'unknown' },
  // Period-bound monthly offer on c1
  { id: 'o-monthly', cardId: 'c1', merchant: 'SyntheticMonthly', title: 'Monthly Benefit', cadence: 'monthly', periodKey: '2026-12', valueCents: 1000, status: 'active' }
 ], cleanCards);
 assert.equal(offerRes.droppedInvalidCount, 3);
 const oneTimeEnt = offerRes.entitlements.find(e => e.merchant === 'SyntheticOneTime');
 const annualEnt = offerRes.entitlements.find(e => e.merchant === 'SyntheticAnnual');
 const unkEnt = offerRes.entitlements.find(e => e.merchant === 'SyntheticUnknown');
 const monthlyEnt = offerRes.entitlements.find(e => e.merchant === 'SyntheticMonthly');
 assert.equal(oneTimeEnt.stableAccountId, 'acct:syn-1');
 assert.equal(annualEnt.stableAccountId, cleanCards.find(c => c.openedDate === '2024-02-01').stableAccountId);
 assert.equal(annualEnt.periodKey, '2026');

 // 4. Validity window matching, duplicate credit ID deduplication, mismatched explicit refs, undated credit rejection, and unknown status
 const cpFresh = evaluateSourceFreshness({ fetchedAt: '2026-12-06T21:00:00Z', now: fixedNow, mode: 'live' });
 const finFresh = evaluateSourceFreshness({ fetchedAt: '2026-12-06T21:00:00Z', now: fixedNow, mode: 'live', authoritative: true });
 const rec = reconcileEntitlements({
  entitlements: [oneTimeEnt, annualEnt, unkEnt, monthlyEnt],
  cardPointersFreshness: cpFresh,
  financialFreshness: finFresh,
  now: fixedNow,
  financialEvidence: [
   // Valid credit inside one-time offer validity window (2026-12-05 <= 2026-12-31)
   { id: 'cr-window-ok', type: 'statement_credit', status: 'posted', stableAccountId: 'acct:syn-1', merchant: 'SyntheticOneTime', amountCents: 1000, postedAt: '2026-12-05T12:00:00Z' },
   // Duplicate rows with SAME credit ID (600 cents repeated twice) against $10 monthly entitlement must count only ONCE (600 cents, not 1200)
   { id: 'cr-dup-id', type: 'statement_credit', status: 'posted', stableAccountId: 'acct:syn-1', merchant: 'SyntheticMonthly', amountCents: 600, postedAt: '2026-12-03T12:00:00Z' },
   { id: 'cr-dup-id', type: 'statement_credit', status: 'posted', stableAccountId: 'acct:syn-1', merchant: 'SyntheticMonthly', amountCents: 600, postedAt: '2026-12-03T12:00:00Z' },
   // Undated credit must NOT match period-bound December monthly entitlement
   { id: 'cr-undated', type: 'statement_credit', status: 'posted', stableAccountId: 'acct:syn-1', merchant: 'SyntheticMonthly', amountCents: 1000 },
   // Mismatched explicit entitlementId / promotionKey must NOT fall through to merchant matching
   { id: 'cr-mismatch-ent', entitlementId: 'other-entitlement', type: 'statement_credit', status: 'posted', stableAccountId: annualEnt.stableAccountId, merchant: 'SyntheticAnnual', amountCents: 2000, postedAt: '2026-06-15T12:00:00Z' },
   { id: 'cr-mismatch-promo', promotionKey: 'promo:other', type: 'statement_credit', status: 'posted', stableAccountId: annualEnt.stableAccountId, merchant: 'SyntheticAnnual', amountCents: 2000, postedAt: '2026-06-15T12:00:00Z' }
  ]
 });

 const recOneTime = rec.entitlements.find(e => e.merchant === 'SyntheticOneTime');
 const recAnnual = rec.entitlements.find(e => e.merchant === 'SyntheticAnnual');
 const recUnk = rec.entitlements.find(e => e.merchant === 'SyntheticUnknown');
 const recMonthly = rec.entitlements.find(e => e.merchant === 'SyntheticMonthly');

 assert.equal(recOneTime.status, RECONCILIATION_STATUS.VERIFIED_REDEEMED);
 assert.equal(recOneTime.remainingAmountCents, 0);

 assert.equal(recAnnual.status, RECONCILIATION_STATUS.VERIFIED_UNUSED);
 assert.equal(recAnnual.remainingAmountCents, 2000);

 assert.equal(recUnk.status, RECONCILIATION_STATUS.UNVERIFIED);
 assert.equal(recUnk.remainingAmountCents, 0);
 assert.equal(recUnk.drift, 'unknown_cardpointers_status');

 assert.equal(recMonthly.status, RECONCILIATION_STATUS.VERIFIED_UNUSED);
 assert.equal(recMonthly.partiallyRedeemed, true);
 assert.equal(recMonthly.redeemedAmountCents, 600);
 assert.equal(recMonthly.remainingAmountCents, 400);

 // Evidence outside validity window (before periodStart or after expiration) does not match; duplicate pending credit ID is deduplicated
 const isoExpEnt = deduplicateOffers([
  { id: 'o-iso', cardId: 'c1', merchant: 'SyntheticIso', title: 'ISO Expiry Offer', expiration: '2026-12-31T23:59:59Z', valueCents: 1000, status: 'active' }
 ], cleanCards).entitlements[0];
 const outOfWindow = reconcileEntitlements({
  entitlements: [oneTimeEnt, isoExpEnt],
  cardPointersFreshness: cpFresh,
  financialFreshness: finFresh,
  now: fixedNow,
  financialEvidence: [
   { id: 'cr-early', type: 'statement_credit', status: 'posted', stableAccountId: 'acct:syn-1', merchant: 'SyntheticOneTime', amountCents: 1000, postedAt: '2026-11-25T12:00:00Z' },
   { id: 'cr-late', type: 'statement_credit', status: 'posted', stableAccountId: 'acct:syn-1', merchant: 'SyntheticOneTime', amountCents: 1000, postedAt: '2027-01-02T12:00:00Z' },
   { id: 'cr-pend-dup', type: 'statement_credit', status: 'pending', stableAccountId: 'acct:syn-1', merchant: 'SyntheticIso', amountCents: 1000, postedAt: '2026-12-05T12:00:00Z' },
   { id: 'cr-pend-dup', type: 'statement_credit', status: 'pending', stableAccountId: 'acct:syn-1', merchant: 'SyntheticIso', amountCents: 1000, postedAt: '2026-12-05T12:00:00Z' }
  ]
 });
 assert.equal(outOfWindow.entitlements[0].status, RECONCILIATION_STATUS.VERIFIED_UNUSED);
 assert.equal(outOfWindow.entitlements[1].evidence.filter(ev => ev.kind === 'pending_statement_credit').length, 1);

 // 5. MCP tool errors (isError: true), missing result envelope, and non-ok tool data must fail and never cache success
 const isErrorMock = makeMockMcpFetch({
  tools: [...OFFICIAL_READ_TOOLS.map(name => ({ name })), { name: 'update_offer_redemption' }],
  writeHandler: async (_args, payload) => mcpJsonResponse({
   jsonrpc: '2.0',
   id: payload.id,
   result: { isError: true, content: [{ type: 'text', text: '{"message":"rejected"}' }] }
  })
 });
 const isErrorAdapter = createCardPointersMcpAdapter({
  getAccessToken: () => 'tok-err',
  fetchImpl: isErrorMock.fetchImpl,
  writeToolName: 'update_offer_redemption',
  now: fixedNow
 });
 const isErrorRes = await isErrorAdapter.updateRedemption({
  entitlementId: monthlyEnt.entitlementId,
  offerId: 'o-monthly',
  stableAccountId: monthlyEnt.stableAccountId,
  targetStatus: 'redeemed',
  idempotencyKey: 'k-is-error'
 });
 assert.equal(isErrorRes.ok, false);
 assert.equal(isErrorRes.outcome, WRITE_OUTCOME.FAILED);
 assert.equal(isErrorRes.reason, 'provider_tool_error');

 const missingResultAdapter = createCardPointersMcpAdapter({
  getAccessToken: () => 'tok-missing',
  fetchImpl: async () => mcpJsonResponse({ jsonrpc: '2.0', id: 1 })
 });
 assert.equal((await missingResultAdapter.discoverCapabilities()).reason, 'invalid_provider_response');

 const okFalseMock = makeMockMcpFetch({
  tools: [...OFFICIAL_READ_TOOLS.map(name => ({ name })), { name: 'update_offer_redemption' }],
  writeHandler: async (_args, payload) => mcpJsonResponse({
   jsonrpc: '2.0',
   id: payload.id,
   result: { structuredContent: { ok: false } }
  })
 });
 const okFalseAdapter = createCardPointersMcpAdapter({
  getAccessToken: () => 'tok-false',
  fetchImpl: okFalseMock.fetchImpl,
  writeToolName: 'update_offer_redemption',
  now: fixedNow
 });
 assert.equal((await okFalseAdapter.updateRedemption({
  entitlementId: monthlyEnt.entitlementId,
  offerId: 'o-monthly',
  stableAccountId: monthlyEnt.stableAccountId,
  targetStatus: 'redeemed',
  idempotencyKey: 'k-ok-false'
 })).outcome, WRITE_OUTCOME.FAILED);

 // 6. Consent expiry rechecked after verifyConsent AND immediately before provider dispatch; offerId bound & immutable; sync throw does not poison inflightWrites
 let clock = NOW_EPOCH;
 const dispatched = [];
 let throwSyncOnce = true;
 const guardedService = createCardPointersService({
  enabled: true,
  allowWrites: true,
  now: () => clock,
  verifyConsent: async (_actor, details, confirmation) => {
   if (confirmation === 'slow-expire') clock = details.expiresAt + 1;
   return true;
  },
  adapter: {
   mode: 'live',
   discoverCapabilities: async () => ({ available: true, mode: 'live', readSupported: true, writeSupported: true, writeTools: ['w'] }),
   fetchWalletAndOffers: async () => ({ ok: true, cards: [], offers: [], fetchedAt: '2026-12-06T21:00:00Z' }),
   updateRedemption(args) {
    if (throwSyncOnce) {
     throwSyncOnce = false;
     throw Error('synchronous adapter failure');
    }
    dispatched.push(args);
    return Promise.resolve({ ok: true, outcome: WRITE_OUTCOME.UPDATED, providerReceipt: 'rcpt-sync-recovered' });
   }
  }
 });

 // Consent expiring during verifyConsent is denied before dispatch
 const slowExpRes = await guardedService.updateRedemption({
  actor: { id: 'owner-1' },
  entitlement: monthlyEnt,
  idempotencyKey: 'k-slow-exp',
  consent: {
   consentId: 'c-slow',
   actorId: 'owner-1',
   entitlementId: monthlyEnt.entitlementId,
   stableAccountId: monthlyEnt.stableAccountId,
   offerId: 'o-monthly',
   targetStatus: 'redeemed',
   expiresAt: NOW_EPOCH + 10,
   confirmation: 'slow-expire'
  }
 });
 assert.equal(slowExpRes.outcome, WRITE_OUTCOME.DENIED);
 assert.equal(slowExpRes.reason, 'consent_expired');
 assert.equal(dispatched.length, 0);

 // Reset clock; test mutable entitlement snapshot + offerId substitution defense + sync throw recovery
 clock = NOW_EPOCH;
 const mutableEnt = { ...monthlyEnt, sourceOfferIds: ['o-monthly'] };
 const syncFail = await guardedService.updateRedemption({
  actor: { id: 'owner-1' },
  entitlement: mutableEnt,
  idempotencyKey: 'k-sync-throw',
  consent: {
   consentId: 'c-sync',
   actorId: 'owner-1',
   entitlementId: monthlyEnt.entitlementId,
   stableAccountId: monthlyEnt.stableAccountId,
   offerId: 'o-monthly',
   targetStatus: 'redeemed',
   expiresAt: NOW_EPOCH + 60,
   confirmation: 'ok'
  }
 });
 assert.equal(syncFail.outcome, WRITE_OUTCOME.FAILED);
 // Same key must NOT be stuck in inflightWrites; retry succeeds cleanly
 const retryOk = await guardedService.updateRedemption({
  actor: { id: 'owner-1' },
  entitlement: mutableEnt,
  idempotencyKey: 'k-sync-throw',
  consent: {
   consentId: 'c-sync',
   actorId: 'owner-1',
   entitlementId: monthlyEnt.entitlementId,
   stableAccountId: monthlyEnt.stableAccountId,
   offerId: 'o-monthly',
   targetStatus: 'redeemed',
   expiresAt: NOW_EPOCH + 60,
   confirmation: 'ok'
  }
 });
 assert.equal(retryOk.ok, true);
 assert.equal(retryOk.providerReceipt, 'rcpt-sync-recovered');
 // Reusing same key for a different offerId must conflict
 const offerConflict = await guardedService.updateRedemption({
  actor: { id: 'owner-1' },
  entitlement: { ...monthlyEnt, sourceOfferIds: ['o-other'] },
  idempotencyKey: 'k-sync-throw',
  consent: {
   consentId: 'c-sync-2',
   actorId: 'owner-1',
   entitlementId: monthlyEnt.entitlementId,
   stableAccountId: monthlyEnt.stableAccountId,
   offerId: 'o-other',
   targetStatus: 'redeemed',
   expiresAt: NOW_EPOCH + 60,
   confirmation: 'ok'
  }
 });
 assert.equal(offerConflict.outcome, WRITE_OUTCOME.CONFLICT);

 // Consent expiring during adapter token retrieval is denied before fetchImpl runs
 let adapterClock = NOW_EPOCH;
 let fetchCalledOnExpired = false;
 const expMcpAdapter = createCardPointersMcpAdapter({
  getAccessToken: async () => {
   adapterClock = NOW_EPOCH + 100;
   return 'tok-exp';
  },
  fetchImpl: async (_url, init) => {
   const p = JSON.parse(init.body);
   if (p.method === 'tools/list') {
    return mcpJsonResponse({ jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'list_my_cards' }, { name: 'list_my_offers' }, { name: 'mark_redeemed' }] } });
   }
   fetchCalledOnExpired = true;
   return mcpJsonResponse({ jsonrpc: '2.0', id: 1, result: { structuredContent: { receiptId: 'should-not-run' } } });
  },
  writeToolName: 'mark_redeemed',
  now: () => adapterClock
 });
 const adapterExpRes = await expMcpAdapter.updateRedemption({
  entitlementId: monthlyEnt.entitlementId,
  offerId: 'o-monthly',
  stableAccountId: monthlyEnt.stableAccountId,
  targetStatus: 'redeemed',
  idempotencyKey: 'k-adapter-exp',
  consentExpiresAt: NOW_EPOCH + 50
 });
 assert.equal(adapterExpRes.outcome, WRITE_OUTCOME.DENIED);
 assert.equal(adapterExpRes.reason, 'consent_expired');
 assert.equal(fetchCalledOnExpired, false);

 // Service propagates adapter DENIED outcome and rejects invalid/PAN offerId on entitlement
 const svcExpAdapter = createCardPointersService({
  enabled: true,
  allowWrites: true,
  adapter: expMcpAdapter,
  verifyConsent: async () => true,
  now: () => NOW_EPOCH
 });
 adapterClock = NOW_EPOCH;
 const svcAdapterExp = await svcExpAdapter.updateRedemption({
  actor: { id: 'owner-1' },
  entitlement: monthlyEnt,
  idempotencyKey: 'k-svc-adapter-exp',
  consent: {
   consentId: 'c-ae',
   actorId: 'owner-1',
   entitlementId: monthlyEnt.entitlementId,
   stableAccountId: monthlyEnt.stableAccountId,
   offerId: 'o-monthly',
   targetStatus: 'redeemed',
   expiresAt: NOW_EPOCH + 50,
   confirmation: 'ok'
  }
 });
 assert.equal(svcAdapterExp.outcome, WRITE_OUTCOME.DENIED);
 assert.equal(svcAdapterExp.reason, 'consent_expired');

 const panOfferIdRes = await svcExpAdapter.updateRedemption({
  actor: { id: 'owner-1' },
  entitlement: { ...monthlyEnt, sourceOfferIds: ['4111111111111111'] },
  idempotencyKey: 'k-pan-offer'
 });
 assert.equal(panOfferIdRes.outcome, WRITE_OUTCOME.DENIED);
 assert.equal(panOfferIdRes.reason, 'invalid_entitlement');

 // Non-object JSON response and non-array cards/offers payload from MCP
 const nullJsonAdapter = createCardPointersMcpAdapter({
  getAccessToken: () => 'tok-null',
  fetchImpl: async () => new Response('null', { status: 200 })
 });
 assert.equal((await nullJsonAdapter.discoverCapabilities()).reason, 'invalid_provider_response');

 const badShapeAdapter = createCardPointersMcpAdapter({
  getAccessToken: () => 'tok-shape',
  fetchImpl: async () => mcpJsonResponse({ jsonrpc: '2.0', id: 1, result: { structuredContent: { cards: 'not-array', offers: 'not-array' } } })
 });
 assert.equal((await badShapeAdapter.fetchWalletAndOffers()).reason, 'invalid_provider_response');

 // Duplicate last4 across two distinct accounts in one profile is treated as ambiguous rather than guessing
 const dupLast4Cards = deduplicateCards([
  { id: 'd1', accountId: 'dup-a', bank: 'SyntheticBank', card: 'Card A', last4: '8888', profile: 'p1' },
  { id: 'd2', accountId: 'dup-b', bank: 'SyntheticBank', card: 'Card B', last4: '8888', profile: 'p1' }
 ]).cards;
 const ambigLast4 = deduplicateOffers([
  { id: 'o-dup-l4', bank: 'SyntheticBank', last4: '8888', profile: 'p1', merchant: 'SyntheticShop', title: 'Offer', valueCents: 500 }
 ], dupLast4Cards);
 assert.equal(ambigLast4.entitlements.length, 0);
 assert.equal(ambigLast4.droppedInvalidCount, 1);

 // Expiry passing right after verifyConsent microtask boundary (inside writePromise before adapter) is also denied
 let microClock = NOW_EPOCH;
 let nowCalls = 0;
 const microExpService = createCardPointersService({
  enabled: true,
  allowWrites: true,
  now: () => (++nowCalls >= 3 ? NOW_EPOCH + 100 : microClock),
  verifyConsent: async () => true,
  adapter: {
   mode: 'live',
   discoverCapabilities: async () => ({ available: true, mode: 'live', readSupported: true, writeSupported: true, writeTools: ['w'] }),
   fetchWalletAndOffers: async () => ({ ok: true, cards: [], offers: [], fetchedAt: '2026-12-06T21:00:00Z' }),
   updateRedemption: async () => { throw Error('must not dispatch after expiry'); }
  }
 });
 const microExpRes = await microExpService.updateRedemption({
  actor: { id: 'owner-1' },
  entitlement: monthlyEnt,
  idempotencyKey: 'k-micro-exp',
  consent: {
   consentId: 'c-micro',
   actorId: 'owner-1',
   entitlementId: monthlyEnt.entitlementId,
   stableAccountId: monthlyEnt.stableAccountId,
   offerId: 'o-monthly',
   targetStatus: 'redeemed',
   expiresAt: NOW_EPOCH + 50,
   confirmation: 'ok'
  }
 });
 assert.equal(microExpRes.outcome, WRITE_OUTCOME.DENIED);
 assert.equal(microExpRes.reason, 'consent_expired');

 // 7. Additional second-pass review regressions
 // PAN in expiration rejected while numeric timestamp preserved; PAN in financial timestamp sanitized
 const numericTsOffer = deduplicateOffers([
  { id: 'o-num-ts', cardId: 'c1', merchant: 'SyntheticNum', title: 'Numeric Added', addedDate: 1765000000000, valueCents: 500, status: 'active' },
  { id: 'o-pan-exp', cardId: 'c1', merchant: 'SyntheticPanExp', title: 'Bad Expiry', expiration: '4111 1111 1111 1111', valueCents: 500 }
 ], cleanCards);
 assert.equal(numericTsOffer.entitlements.length, 1);
 assert.equal(numericTsOffer.droppedInvalidCount, 1);

 // Same last4 with conflicting approval_date stays distinct (not merged)
 const sameLast4DiffOpen = deduplicateCards([
  { id: 'sl-1', bank: 'SyntheticBank', card: 'Platinum', profile: 'p1', last4: '7777', approval_date: '2023-01-01' },
  { id: 'sl-2', bank: 'SyntheticBank', card: 'Platinum', profile: 'p1', last4: '7777', approval_date: '2025-06-01' }
 ]);
 assert.equal(sameLast4DiffOpen.cards.length, 2);

 // Distinguishing max_times and subtitle produce distinct promotion keys; explicit unknown status stays 'unknown'
 const distinctTerms = deduplicateOffers([
  { id: 'dt-1', cardId: 'c1', merchant: 'SyntheticStore', title: 'Store Offer', valueCents: 1000, expiration: '2026-12-31', max_times: 1, subtitle: 'In-store only' },
  { id: 'dt-2', cardId: 'c1', merchant: 'SyntheticStore', title: 'Store Offer', valueCents: 1000, expiration: '2026-12-31', max_times: 2, subtitle: 'Online only' },
  { id: 'dt-unk', cardId: 'c1', merchant: 'SyntheticWeird', title: 'Weird Status', valueCents: 1000, status: 'paused_custom' }
 ], cleanCards);
 assert.equal(distinctTerms.entitlements.length, 3);
 assert.equal(distinctTerms.entitlements.find(e => e.merchant === 'SyntheticWeird').cardPointersStatus, 'unknown');

 // Profile-aware & uniqueness-checked financial last4 matching across P1/P2 sharing last4
 const sharedLast4Cards = deduplicateCards([
  { id: 'p1-c', accountId: 'p1-acct', bank: 'SyntheticBank', card: 'Plat', profile: 'p1', last4: '6666' },
  { id: 'p2-c', accountId: 'p2-acct', bank: 'SyntheticBank', card: 'Plat', profile: 'p2', last4: '6666' }
 ]).cards;
 const sharedLast4Ents = deduplicateOffers([
  { id: 'p1-o', cardId: 'p1-c', merchant: 'SyntheticShared', title: 'Monthly', cadence: 'monthly', periodKey: '2026-12', valueCents: 1000, status: 'active' },
  { id: 'p2-o', cardId: 'p2-c', merchant: 'SyntheticShared', title: 'Monthly', cadence: 'monthly', periodKey: '2026-12', valueCents: 1000, status: 'active' }
 ], sharedLast4Cards).entitlements;
 const p2CreditRec = reconcileEntitlements({
  entitlements: sharedLast4Ents,
  cardPointersFreshness: cpFresh,
  financialFreshness: finFresh,
  now: fixedNow,
  financialEvidence: [
   { id: 'cr-p2', type: 'statement_credit', status: 'posted', issuer: 'SyntheticBank', last4: '6666', profile: 'p2', merchant: 'SyntheticShared', amountCents: 1000, postedAt: '2026-12-04T10:00:00Z' },
   // Ambiguous last4 without profile must NOT match P1
   { id: 'cr-ambig-l4', type: 'statement_credit', status: 'posted', issuer: 'SyntheticBank', last4: '6666', merchant: 'SyntheticShared', amountCents: 1000, postedAt: '2026-12-04T10:00:00Z' }
  ]
 });
 assert.equal(p2CreditRec.entitlements.find(e => e.profileId === 'p2').status, RECONCILIATION_STATUS.VERIFIED_REDEEMED);
 assert.equal(p2CreditRec.entitlements.find(e => e.profileId === 'p1').status, RECONCILIATION_STATUS.UNVERIFIED);
 assert.equal(p2CreditRec.entitlements.find(e => e.profileId === 'p1').redeemedAmountCents, 0);
 assert.equal(p2CreditRec.entitlements.find(e => e.profileId === 'p1').drift, 'ambiguous_financial_match');

 // Narrow validity bounds inside periodKey, reversed row invalidating posted copy, ID-less credit, partial+pending, and redeemed+charge conservative 0 balance
 const edgeEnts = deduplicateOffers([
  { id: 'e-narrow', cardId: 'c1', merchant: 'SyntheticNarrow', title: 'Mid-Dec Offer', periodKey: '2026-12', periodStart: '2026-12-10', expiration: '2026-12-20', valueCents: 1000, status: 'active' },
  { id: 'e-rev', cardId: 'c1', merchant: 'SyntheticRev', title: 'Reversed Credit Offer', periodKey: '2026-12', valueCents: 1000, status: 'active' },
  { id: 'e-noid', cardId: 'c1', merchant: 'SyntheticNoId', title: 'ID-less Credit Offer', periodKey: '2026-12', valueCents: 1000, status: 'active' },
  { id: 'e-part-pend', cardId: 'c1', merchant: 'SyntheticPartPend', title: 'Partial Plus Pending', periodKey: '2026-12', valueCents: 1500, status: 'active' },
  { id: 'e-red-chg', cardId: 'c1', merchant: 'SyntheticRedChg', title: 'Redeemed With Charge', periodKey: '2026-12', valueCents: 1000, status: 'redeemed' }
 ], cleanCards).entitlements;
 const edgeRec = reconcileEntitlements({
  entitlements: edgeEnts,
  cardPointersFreshness: cpFresh,
  financialFreshness: finFresh,
  now: fixedNow,
  financialEvidence: [
   { id: 'cr-before-narrow', type: 'statement_credit', status: 'posted', stableAccountId: 'acct:syn-1', merchant: 'SyntheticNarrow', amountCents: 1000, postedAt: '2026-12-05T10:00:00Z' },
   { id: 'cr-after-narrow', type: 'statement_credit', status: 'posted', stableAccountId: 'acct:syn-1', merchant: 'SyntheticNarrow', amountCents: 1000, postedAt: '2026-12-25T10:00:00Z' },
   { id: 'cr-month-only-narrow', type: 'statement_credit', status: 'posted', stableAccountId: 'acct:syn-1', merchant: 'SyntheticNarrow', amountCents: 1000, periodKey: '2026-12' },
   // Posted followed by reversed with same ID -> reversed invalidates posted
   { id: 'cr-rev-both', type: 'statement_credit', status: 'posted', stableAccountId: 'acct:syn-1', merchant: 'SyntheticRev', amountCents: 1000, postedAt: '2026-12-03T10:00:00Z' },
   { id: 'cr-rev-both', type: 'statement_credit', status: 'reversed', stableAccountId: 'acct:syn-1', merchant: 'SyntheticRev', amountCents: 1000, postedAt: '2026-12-05T10:00:00Z' },
   // ID-less posted credit retained as unverified, never double-counted
   { type: 'statement_credit', status: 'posted', stableAccountId: 'acct:syn-1', merchant: 'SyntheticNoId', amountCents: 1000, periodKey: '2026-12', observedAt: '4111 1111 1111 1111' },
   // Partial posted ($6) + pending ($9) -> unverified with pending drift, preserving partial amounts
   { id: 'cr-pp-1', type: 'statement_credit', status: 'posted', stableAccountId: 'acct:syn-1', merchant: 'SyntheticPartPend', amountCents: 600, postedAt: '2026-12-02T10:00:00Z' },
   { id: 'cr-pp-2', type: 'statement_credit', status: 'pending', stableAccountId: 'acct:syn-1', merchant: 'SyntheticPartPend', amountCents: 900, postedAt: '2026-12-05T10:00:00Z' },
   // Already redeemed in CP + matching charge -> conservative 0 remaining balance
   { id: 'chg-red', type: 'charge', status: 'posted', stableAccountId: 'acct:syn-1', merchant: 'SyntheticRedChg', amountCents: 1000, postedAt: '2026-12-04T10:00:00Z' }
  ]
 });
 const byM = m => edgeRec.entitlements.find(e => e.merchant === m);
 assert.equal(byM('SyntheticNarrow').status, RECONCILIATION_STATUS.VERIFIED_UNUSED);
 assert.equal(byM('SyntheticRev').status, RECONCILIATION_STATUS.VERIFIED_UNUSED);
 assert.equal(byM('SyntheticNoId').status, RECONCILIATION_STATUS.UNVERIFIED);
 assert.equal(byM('SyntheticNoId').evidence.find(ev => ev.kind === 'unidentified_statement_credit').observedAt, null);
 assert.equal(byM('SyntheticPartPend').status, RECONCILIATION_STATUS.UNVERIFIED);
 assert.equal(byM('SyntheticPartPend').redeemedAmountCents, 600);
 assert.equal(byM('SyntheticPartPend').remainingAmountCents, 900);
 assert.equal(byM('SyntheticPartPend').drift, 'pending_reimbursement_confirmation');
 assert.equal(byM('SyntheticRedChg').status, RECONCILIATION_STATUS.UNVERIFIED);
 assert.equal(byM('SyntheticRedChg').remainingAmountCents, 0);

 // updateRedemption rejects PAN-like strings in stableAccountId or entitlementId before adapter/consent
 const panAcctWrite = await svcExpAdapter.updateRedemption({
  actor: { id: 'owner-1' },
  entitlement: { entitlementId: 'ent-1', stableAccountId: 'acct:4111111111111111' },
  idempotencyKey: 'k-pan-acct'
 });
 assert.equal(panAcctWrite.outcome, WRITE_OUTCOME.DENIED);
 assert.equal(panAcctWrite.reason, 'invalid_entitlement');
});

test('review regressions round 3: numeric PANs, future freshness/tx, partial card merge & sourceIds round-trip, cadence/window keys, scoped tx IDs, superseded pending, reimbursed charges, and wallet-wide last4', async () => {
 const fixedNow = () => Date.parse('2026-12-06T22:00:00Z') / 1000;
 const cpFresh = evaluateSourceFreshness({ fetchedAt: '2026-12-06T21:00:00Z', now: fixedNow, mode: 'live' });
 const finFresh = evaluateSourceFreshness({ fetchedAt: '2026-12-06T21:00:00Z', now: fixedNow, mode: 'live', authoritative: true });

 // 1. Numeric PAN in accountId or offer id is rejected; future source timestamp is unavailable.
 assert.equal(normalizeAccountIdentity({ accountId: 4111111111111111, bank: 'SyntheticBank', card: 'Plat' }), null);
 const numPanOffer = deduplicateOffers([
  { id: 4111111111111111, accountId: 'safe-1', bank: 'SyntheticBank', card: 'Plat', merchant: 'SyntheticShop', title: 'Offer', valueCents: 500 }
 ], [{ stableAccountId: 'acct:safe-1', profileId: 'p1', issuer: 'SyntheticBank', cardName: 'Plat', last4: '1234', sourceIds: ['c-safe'] }]);
 assert.equal(numPanOffer.entitlements.length, 0);
 assert.equal(numPanOffer.droppedInvalidCount, 1);

 const futureFresh = evaluateSourceFreshness({ fetchedAt: '2027-06-01T00:00:00Z', now: fixedNow, mode: 'live', authoritative: true });
 assert.equal(futureFresh.status, SOURCE_STATE.UNAVAILABLE);
 assert.equal(futureFresh.authoritative, false);
 assert.equal(futureFresh.reason, 'future_timestamp');

 // 2. Partial metadata enrichment (same provider ID / last4, one with approval_date) merges cleanly, and re-deduplicating normalized cards preserves sourceIds for offer resolution.
 const enriched = deduplicateCards([
  { id: 'prov-1', bank: 'SyntheticBank', card: 'Sapphire', profile: 'p1', last4: '4321' },
  { id: 'prov-1', bank: 'SyntheticBank', card: 'Sapphire', profile: 'p1', last4: '4321', approval_date: '2024-03-01' }
 ]);
 assert.equal(enriched.cards.length, 1);
 assert.equal(enriched.cards[0].openedDate, '2024-03-01');
 assert.deepEqual(enriched.cards[0].sourceIds, ['prov-1']);
 const roundTrip = deduplicateCards(enriched.cards);
 assert.deepEqual(roundTrip.cards[0].sourceIds, ['prov-1']);
 const offerAfterRoundTrip = deduplicateOffers([
  { id: 'o-rt', cardId: 'prov-1', merchant: 'SyntheticShop', title: 'Offer', valueCents: 1000 }
 ], roundTrip.cards);
 assert.equal(offerAfterRoundTrip.entitlements.length, 1);

 // 3. Cadence canonicalization ('one_time' === omitted), distinct explicit validity windows under same periodKey, and ambiguous last4 disambiguated by approval_date.
 const kExplicit = normalizePromotionKey({ merchant: 'M', title: 'T', cadence: 'one_time', periodKey: '2026-12', valueCents: 1000 });
 const kOmitted = normalizePromotionKey({ merchant: 'M', title: 'T', periodKey: '2026-12', valueCents: 1000 });
 assert.equal(kExplicit, kOmitted);
 const kWinA = normalizePromotionKey({ merchant: 'M', title: 'T', periodKey: '2026-12', periodStart: '2026-12-01', expiration: '2026-12-15', valueCents: 1000 });
 const kWinB = normalizePromotionKey({ merchant: 'M', title: 'T', periodKey: '2026-12', periodStart: '2026-12-16', expiration: '2026-12-31', valueCents: 1000 });
 assert.notEqual(kWinA, kWinB);

 const twoSameLast4 = deduplicateCards([
  { id: 'sl-a', bank: 'SyntheticBank', card: 'Plat', profile: 'p1', last4: '7777', approval_date: '2023-01-01' },
  { id: 'sl-b', bank: 'SyntheticBank', card: 'Plat', profile: 'p1', last4: '7777', approval_date: '2025-06-01' }
 ]).cards;
 const disambigOffer = deduplicateOffers([
  { id: 'o-dis', bank: 'SyntheticBank', last4: '7777', approval_date: '2025-06-01', profile: 'p1', merchant: 'SyntheticShop', title: 'Offer', valueCents: 500 }
 ], twoSameLast4);
 assert.equal(disambigOffer.entitlements.length, 1);
 assert.equal(disambigOffer.entitlements[0].stableAccountId, twoSameLast4.find(c => c.openedDate === '2025-06-01').stableAccountId);

 // 4. Account-scoped tx IDs, contradictory entitlement/period refs, allowlisted reversed kinds, future-dated tx, superseded pending copy, reimbursed charge, wallet-wide last4 ambiguity, long refs, and disabled PAN fallback.
 const walletCards = deduplicateCards([
  { id: 'wa', accountId: 'acct-a', bank: 'SyntheticBank', card: 'Card A', profile: 'p1', last4: '9999' },
  { id: 'wb', accountId: 'acct-b', bank: 'SyntheticBank', card: 'Card B', profile: 'p1', last4: '9999' },
  { id: 'wc', accountId: 'acct-c', bank: 'SyntheticBank', card: 'Card C', profile: 'p1', last4: '1111' }
 ]).cards;
 const longTitle = 'T'.repeat(155);
 const longMerchant = 'M'.repeat(115);
 const walletEnts = deduplicateOffers([
  { id: 'oe-a', cardId: 'wa', merchant: 'SyntheticDining', title: 'Dining $15', cadence: 'monthly', periodKey: '2026-12', valueCents: 1500, status: 'active' },
  { id: 'oe-c', cardId: 'wc', merchant: 'SyntheticDining', title: 'Dining $15', cadence: 'monthly', periodKey: '2026-12', valueCents: 1500, status: 'active' },
  { id: 'oe-long', cardId: 'wc', merchant: longMerchant, title: longTitle, subtitle: 'S'.repeat(115), cadence: 'monthly', periodKey: '2026-12', valueCents: 1000, status: 'active' }
 ], walletCards).entitlements;
 const entA = walletEnts.find(e => e.stableAccountId === 'acct:acct-a');
 const entC = walletEnts.find(e => e.stableAccountId === 'acct:acct-c' && e.merchant === 'SyntheticDining');
 const entLong = walletEnts.find(e => e.merchant === longMerchant);
 assert.ok(entLong.entitlementId.length > 400);

 const rec3 = reconcileEntitlements({
  entitlements: [entA, entC, entLong],
  cards: walletCards,
  cardPointersFreshness: cpFresh,
  financialFreshness: finFresh,
  now: fixedNow,
  financialEvidence: [
   // Contradictory accountId on exact entitlementId must NOT match entA
   { id: 'tx-wrong-acct', entitlementId: entA.entitlementId, accountId: 'acct-c', type: 'statement_credit', status: 'posted', amountCents: 1500, postedAt: '2026-12-03T10:00:00Z' },
   // Contradictory periodKey on exact promotionKey must NOT match entA
   { id: 'tx-wrong-period', promotionKey: entA.promotionKey, accountId: 'acct-a', periodKey: '2026-11', type: 'statement_credit', status: 'posted', amountCents: 1500, postedAt: '2026-11-15T10:00:00Z' },
   // Last4 '9999' is ambiguous across full wallet (wa & wb), even though only wa has an offer -> must NOT match entA
   { id: 'tx-wallet-ambig', issuer: 'SyntheticBank', profile: 'p1', last4: '9999', merchant: 'SyntheticDining', type: 'statement_credit', status: 'posted', amountCents: 1500, postedAt: '2026-12-03T10:00:00Z' },
   // Same provider-local ID 'tx-1' across acct-a (reversed with PAN in type!) and acct-c (posted $6 + pending $6 copy + posted $6 charge)
   { id: 'tx-1', accountId: 'acct-a', merchant: 'SyntheticDining', type: 'card 4111-1111-1111-1111', status: 'reversed', amountCents: 600, postedAt: '2026-12-03T10:00:00Z' },
   { id: 'tx-1', accountId: 'acct-c', merchant: 'SyntheticDining', type: 'statement_credit', status: 'pending', amountCents: 600, postedAt: '2026-12-03T10:00:00Z' },
   { id: 'tx-1', accountId: 'acct-c', merchant: 'SyntheticDining', type: 'statement_credit', status: 'posted', amountCents: 600, postedAt: '2026-12-04T10:00:00Z' },
   { id: 'chg-1', accountId: 'acct-c', merchant: 'SyntheticDining', type: 'charge', status: 'posted', amountCents: 600, postedAt: '2026-12-02T10:00:00Z' },
   // Future-dated credit on entLong (Dec 20 > Dec 6 now) stays unresolved instead of verified_redeemed
   { id: 'tx-future', entitlementId: entLong.entitlementId, accountId: 'acct-c', type: 'statement_credit', status: 'posted', amountCents: 1000, postedAt: '2026-12-20T10:00:00Z' }
  ]
 });

 const rA = rec3.entitlements.find(e => e.entitlementId === entA.entitlementId);
 const rC = rec3.entitlements.find(e => e.entitlementId === entC.entitlementId);
 const rLong = rec3.entitlements.find(e => e.entitlementId === entLong.entitlementId);
 assert.equal(rA.status, RECONCILIATION_STATUS.UNVERIFIED);
 assert.equal(rA.drift, 'ambiguous_financial_match');
 assert.equal(rA.redeemedAmountCents, 0);
 assert.equal(JSON.stringify(rA).includes('4111'), false);
 assert.ok(rA.evidence.some(ev => ev.kind === 'transaction_reversed'));
 // entC: $6 posted credit reimburses $6 posted charge & supersedes pending 'tx-1' -> verified_unused with $9 remaining!
 assert.equal(rC.status, RECONCILIATION_STATUS.VERIFIED_UNUSED);
 assert.equal(rC.redeemedAmountCents, 600);
 assert.equal(rC.remainingAmountCents, 900);
 // entLong: >400-char entitlementId matched, future-dated credit kept unverified
 assert.equal(rLong.status, RECONCILIATION_STATUS.UNVERIFIED);
 assert.equal(rLong.redeemedAmountCents, 0);

 // Disabled service manualFallback screens PAN in entitlement labels
 const disabledSvc = createCardPointersService({ enabled: false });
 const panFallback = await disabledSvc.updateRedemption({
  entitlement: { title: 'Card 4111-1111-1111-1111 Offer', cardName: 'Card 4111 1111 1111 1111' }
 });
 assert.equal(JSON.stringify(panFallback).includes('4111'), false);

 // 5. Round-4 regressions: unmatched explicit accountId never falls back to weaker last4; missing credit status stays unverified; late Jan credit with Dec periodKey matches Dec; multi-use caps; getAccessToken timeout/abort bound.
 const unmatchedExplicit = deduplicateOffers([
  { id: 'o-b', accountId: 'acct-b-missing', last4: '1111', bank: 'SyntheticBank', card: 'Card C', profile: 'p1', merchant: 'SyntheticShop', title: 'Offer B', valueCents: 500 }
 ], walletCards);
 assert.equal(unmatchedExplicit.entitlements.length, 1);
 assert.equal(unmatchedExplicit.entitlements[0].stableAccountId, 'acct:acct-b-missing');

 const missingStatusEnt = deduplicateOffers([
  { id: 'o-ms', cardId: 'wc', merchant: 'SyntheticMissingStatus', title: 'Offer', periodKey: '2026-12', valueCents: 1000, status: 'active' }
 ], walletCards).entitlements[0];
 const missingStatusRec = reconcileEntitlements({
  entitlements: [missingStatusEnt],
  cards: walletCards,
  cardPointersFreshness: cpFresh,
  financialFreshness: finFresh,
  now: fixedNow,
  financialEvidence: [
   { id: 'tx-no-status', accountId: 'acct-c', merchant: 'SyntheticMissingStatus', type: 'statement_credit', amountCents: 1000, postedAt: '2026-12-04T10:00:00Z' }
  ]
 });
 assert.equal(missingStatusRec.entitlements[0].status, RECONCILIATION_STATUS.UNVERIFIED);
 assert.equal(missingStatusRec.entitlements[0].redeemedAmountCents, 0);

 // Late Jan 2 credit carrying periodKey: '2026-12' for Dec membership expiring 2026-12-31 is attributed to Dec!
 const janNow = () => Date.parse('2027-01-05T12:00:00Z') / 1000;
 const decMemEnt = deduplicateOffers([
  { id: 'o-dec-mem', cardId: 'wc', merchant: 'SyntheticMem', title: 'Dec Membership', cadence: 'monthly', periodKey: '2026-12', expiration: '2026-12-31', valueCents: 1000, status: 'active' }
 ], walletCards).entitlements[0];
 const lateCreditRec = reconcileEntitlements({
  entitlements: [decMemEnt],
  cards: walletCards,
  cardPointersFreshness: evaluateSourceFreshness({ fetchedAt: '2027-01-05T11:00:00Z', now: janNow, mode: 'live' }),
  financialFreshness: evaluateSourceFreshness({ fetchedAt: '2027-01-05T11:00:00Z', now: janNow, mode: 'live', authoritative: true }),
  now: janNow,
  financialEvidence: [
   { id: 'tx-jan2', accountId: 'acct-c', merchant: 'SyntheticMem', type: 'statement_credit', status: 'posted', periodKey: '2026-12', amountCents: 1000, postedAt: '2027-01-02T10:00:00Z' }
  ]
 });
 assert.equal(lateCreditRec.entitlements[0].status, RECONCILIATION_STATUS.VERIFIED_REDEEMED);
 assert.equal(lateCreditRec.entitlements[0].redeemedAmountCents, 1000);

 // Multi-use offer: explicit per_use cap (2 x $10 = $20) leaves $10 remaining after one $10 credit; unspecified multi-use cap stays UNVERIFIED (not VERIFIED_REDEEMED).
 const multiUseEnts = deduplicateOffers([
  { id: 'o-mu-per', cardId: 'wc', merchant: 'SyntheticPerUse', title: 'Per Use', periodKey: '2026-12', valueCents: 1000, totalAvailable: 2, capMode: 'per_use', status: 'active' },
  { id: 'o-mu-unk', cardId: 'wc', merchant: 'SyntheticUnkUse', title: 'Unk Use', periodKey: '2026-12', valueCents: 1000, totalAvailable: 2, status: 'active' }
 ], walletCards).entitlements;
 const muRec = reconcileEntitlements({
  entitlements: multiUseEnts,
  cards: walletCards,
  cardPointersFreshness: cpFresh,
  financialFreshness: finFresh,
  now: fixedNow,
  financialEvidence: [
   { id: 'tx-mu-1', accountId: 'acct-c', merchant: 'SyntheticPerUse', type: 'statement_credit', status: 'posted', amountCents: 1000, postedAt: '2026-12-03T10:00:00Z' },
   { id: 'tx-mu-2', accountId: 'acct-c', merchant: 'SyntheticUnkUse', type: 'statement_credit', status: 'posted', amountCents: 1000, postedAt: '2026-12-03T10:00:00Z' }
  ]
 });
 const rPerUse = muRec.entitlements.find(e => e.merchant === 'SyntheticPerUse');
 const rUnkUse = muRec.entitlements.find(e => e.merchant === 'SyntheticUnkUse');
 assert.equal(rPerUse.status, RECONCILIATION_STATUS.VERIFIED_UNUSED);
 assert.equal(rPerUse.entitlementAmountCents, 2000);
 assert.equal(rPerUse.redeemedAmountCents, 1000);
 assert.equal(rPerUse.remainingAmountCents, 1000);
 assert.equal(rUnkUse.status, RECONCILIATION_STATUS.UNVERIFIED);
 assert.equal(rUnkUse.recommendedAction, 'none');

 // Stalled or rejecting getAccessToken respects timeoutMs / AbortSignal cleanly without hanging.
 const stalledTokAdapter = createCardPointersMcpAdapter({
  getAccessToken: () => new Promise(() => {}),
  fetchImpl: async () => { throw Error('should not fetch'); },
  timeoutMs: 25
 });
 const stalledRes = await stalledTokAdapter.discoverCapabilities();
 assert.equal(stalledRes.available, false);
 assert.equal(stalledRes.reason, 'timeout');

 const rejectTokAdapter = createCardPointersMcpAdapter({
  getAccessToken: async () => { throw Error('vault down'); },
  fetchImpl: async () => { throw Error('should not fetch'); }
 });
 assert.equal((await rejectTokAdapter.discoverCapabilities()).reason, 'missing_credentials');

 // 6. Round-5 regressions: canonical expiry boundaries, shared provider ID promoting fallback to acct:, alias collision disambiguation by profile, added_date != periodStart, word-boundary merchant match (Gap vs Singapore), exact-ref contradictory timestamp, conflicting posted credit amounts, charge dedupe/supersession, and receiptId PAN screening.
 const kDateOnly = normalizePromotionKey({ merchant: 'M', title: 'T', periodKey: '2026-12', expiration: '2026-12-31', valueCents: 1000 });
 const kIsoEnd = normalizePromotionKey({ merchant: 'M', title: 'T', periodKey: '2026-12', expiration: '2026-12-31T23:59:59Z', valueCents: 1000 });
 assert.equal(kDateOnly, kIsoEnd);

 // Shared provider ID merges fallback card: with explicit acct: (promoting to acct:).
 const promotedCards = deduplicateCards([
  { id: 'prov-merge', bank: 'SyntheticBank', card: 'Plat', profile: 'p1', last4: '5555' },
  { id: 'prov-merge', accountId: 'acct-promoted', bank: 'SyntheticBank', card: 'Plat', profile: 'p1', last4: '5555' }
 ]);
 assert.equal(promotedCards.cards.length, 1);
 assert.equal(promotedCards.cards[0].stableAccountId, 'acct:acct-promoted');

 // Shared cardId alias across two distinct accounts: profile disambiguates, ambiguous offer without profile is dropped.
 const aliasCards = deduplicateCards([
  { id: 'shared-alias', accountId: 'acct-p1', bank: 'SyntheticBank', card: 'Card', profile: 'p1' },
  { id: 'shared-alias', accountId: 'acct-p2', bank: 'SyntheticBank', card: 'Card', profile: 'p2' }
 ]).cards;
 const aliasOffers = deduplicateOffers([
  { id: 'ao-p2', cardId: 'shared-alias', profile: 'p2', merchant: 'SyntheticShop', title: 'Offer', valueCents: 500 },
  { id: 'ao-ambig', cardId: 'shared-alias', merchant: 'SyntheticShop', title: 'Offer 2', valueCents: 500 }
 ], aliasCards);
 assert.equal(aliasOffers.entitlements.length, 1);
 assert.equal(aliasOffers.entitlements[0].stableAccountId, 'acct:acct-p2');
 assert.equal(aliasOffers.droppedInvalidCount, 1);

 // added_date does NOT restrict earlier Dec 3 credit; Gap does NOT match Singapore Airlines; Nov 15 exact-ref credit rejected for Dec; conflicting posted credit amounts -> UNVERIFIED; duplicate/superseded charges deduplicated.
 const r5Ents = deduplicateOffers([
  { id: 'o-gap', cardId: 'wc', merchant: 'Gap', title: 'Gap $10', cadence: 'monthly', periodKey: '2026-12', added_date: '2026-12-05', expiration: '2026-12-31', valueCents: 1000, status: 'active' },
  { id: 'o-added', cardId: 'wc', merchant: 'SyntheticAdded', title: 'Added Dec 5', cadence: 'monthly', periodKey: '2026-12', added_date: '2026-12-05', expiration: '2026-12-31', valueCents: 1000, status: 'active' },
  { id: 'o-conf', cardId: 'wc', merchant: 'SyntheticConf', title: 'Conflicting Credit', cadence: 'monthly', periodKey: '2026-12', valueCents: 1500, status: 'active' },
  { id: 'o-chg', cardId: 'wc', merchant: 'SyntheticChgDup', title: 'Charge Dedupe', cadence: 'monthly', periodKey: '2026-12', valueCents: 1500, status: 'active' }
 ], walletCards).entitlements;
 const gapEnt = r5Ents.find(e => e.merchant === 'Gap');
 const addedEnt = r5Ents.find(e => e.merchant === 'SyntheticAdded');
 const confEnt = r5Ents.find(e => e.merchant === 'SyntheticConf');
 const chgEnt = r5Ents.find(e => e.merchant === 'SyntheticChgDup');

 const r5Rec = reconcileEntitlements({
  entitlements: [gapEnt, addedEnt, confEnt, chgEnt],
  cards: walletCards,
  cardPointersFreshness: cpFresh,
  financialFreshness: finFresh,
  now: fixedNow,
  financialEvidence: [
   // Singapore Airlines must NOT match Gap; Nov 15 credit with exact entitlementId must NOT match Dec Gap.
   { id: 'tx-sg', accountId: 'acct-c', merchant: 'Singapore Airlines', type: 'statement_credit', status: 'posted', amountCents: 1000, postedAt: '2026-12-03T10:00:00Z' },
   { id: 'tx-nov-ref', entitlementId: gapEnt.entitlementId, accountId: 'acct-c', type: 'statement_credit', status: 'posted', amountCents: 1000, postedAt: '2026-11-15T10:00:00Z' },
   // Dec 3 credit matches Dec offer added Dec 5.
   { id: 'tx-dec3', accountId: 'acct-c', merchant: 'SyntheticAdded', type: 'statement_credit', status: 'posted', amountCents: 1000, postedAt: '2026-12-03T10:00:00Z' },
   // Conflicting posted copies (600c vs 1500c) for same tx ID -> UNVERIFIED regardless of order.
   { id: 'tx-conflict-id', accountId: 'acct-c', merchant: 'SyntheticConf', type: 'statement_credit', status: 'posted', amountCents: 600, postedAt: '2026-12-03T10:00:00Z' },
   { id: 'tx-conflict-id', accountId: 'acct-c', merchant: 'SyntheticConf', type: 'statement_credit', status: 'posted', amountCents: 1500, postedAt: '2026-12-03T10:00:00Z' },
   // Duplicate posted charge + superseded pending charge + matching $6 credit -> VERIFIED_UNUSED with $9 remaining!
   { id: 'chg-dup', accountId: 'acct-c', merchant: 'SyntheticChgDup', type: 'charge', status: 'pending', amountCents: 600, postedAt: '2026-12-02T10:00:00Z' },
   { id: 'chg-dup', accountId: 'acct-c', merchant: 'SyntheticChgDup', type: 'charge', status: 'posted', amountCents: 600, postedAt: '2026-12-03T10:00:00Z' },
   { id: 'chg-dup', accountId: 'acct-c', merchant: 'SyntheticChgDup', type: 'charge', status: 'posted', amountCents: 600, postedAt: '2026-12-03T10:00:00Z' },
   { id: 'cr-chg-6', accountId: 'acct-c', merchant: 'SyntheticChgDup', type: 'statement_credit', status: 'posted', amountCents: 600, postedAt: '2026-12-04T10:00:00Z' }
  ]
 });
 assert.equal(r5Rec.entitlements.find(e => e.merchant === 'Gap').status, RECONCILIATION_STATUS.VERIFIED_UNUSED);
 assert.equal(r5Rec.entitlements.find(e => e.merchant === 'SyntheticAdded').status, RECONCILIATION_STATUS.VERIFIED_REDEEMED);
 assert.equal(r5Rec.entitlements.find(e => e.merchant === 'SyntheticConf').status, RECONCILIATION_STATUS.UNVERIFIED);
 assert.equal(r5Rec.entitlements.find(e => e.merchant === 'SyntheticConf').redeemedAmountCents, 0);
 assert.equal(r5Rec.entitlements.find(e => e.merchant === 'SyntheticChgDup').status, RECONCILIATION_STATUS.VERIFIED_UNUSED);
 assert.equal(r5Rec.entitlements.find(e => e.merchant === 'SyntheticChgDup').remainingAmountCents, 900);

 // MCP updateRedemption screens PAN-like receiptId and falls back to idempotencyKey.
 const panReceiptMock = makeMockMcpFetch({
  tools: [...OFFICIAL_READ_TOOLS.map(name => ({ name })), { name: 'update_offer_redemption' }],
  writeHandler: async (_args, payload) => mcpJsonResponse({
   jsonrpc: '2.0',
   id: payload.id,
   result: { structuredContent: { ok: true, receiptId: '4111111111111111' } }
  })
 });
 const panReceiptAdapter = createCardPointersMcpAdapter({
  getAccessToken: () => 'tok-ok',
  fetchImpl: panReceiptMock.fetchImpl,
  writeToolName: 'update_offer_redemption',
  now: fixedNow
 });
 const panRecWrite = await panReceiptAdapter.updateRedemption({
  entitlementId: gapEnt.entitlementId,
  offerId: 'o-gap',
  stableAccountId: gapEnt.stableAccountId,
  targetStatus: 'redeemed',
  idempotencyKey: 'safe-idem-receipt'
 });
 assert.equal(panRecWrite.ok, true);
 assert.equal(panRecWrite.providerReceipt, 'safe-idem-receipt');
});

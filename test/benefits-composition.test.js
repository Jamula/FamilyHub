import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeImport, emptyState, composeBenefits, applyConfirmation, normalizeSettings, normalizeProfile, benefitKey} from '../src/benefits/composition.js';
import {NOW, OWNER, benefit, evidence} from './benefits-fixtures.js';

function state(benefits = [benefit()], entries = [], extra = {}) {
 return {...emptyState(), dataset: normalizeImport({benefits, evidence: entries}, NOW), profile: normalizeProfile({subscriptions: ['streamco'], habitMerchants: ['uber', 'lyft', 'doordash']}), ...extra};
}
test('composition preserves confirmed financial amounts, tracker drift and unknown partial remainders', async () => {
 const base = state(undefined, [evidence('posted_charge', 1500), evidence('posted_credit', 1500), evidence('tracker_unused', 0)]);
 let view = await composeBenefits(base, OWNER, NOW);
 assert.equal(view.items[0].status, 'verified_redeemed'); assert.equal(view.items[0].remainingValueCents, 0); assert.equal(view.items[0].syncDrift, true);
 assert.equal(view.totalsByCurrency.USD.redeemedCents, 1500);
 const partial = state(undefined, [evidence('posted_charge', 1500), evidence('posted_credit', 500)]);
 view = await composeBenefits(partial, OWNER, NOW);
 assert.equal(view.items[0].status, 'unverified'); assert.equal(view.items[0].redeemedValueCents, 500); assert.equal(view.items[0].remainingValueCents, null);
 assert.equal(view.totalsByCurrency.USD.verifiedRemainingCents, 0);
 for (const entries of [[], [evidence('pending_charge', 1500)], [evidence('posted_charge', 1500)]]) {
  const [item] = (await composeBenefits(state(undefined, entries), OWNER, NOW)).items;
  assert.equal(item.status, 'unverified'); assert.equal(item.remainingValueCents, null);
 }
});
test('manual confirmations are period-bound, conservative when stale, and distinguish partial and complete', async () => {
 let s = state();
 s = applyConfirmation(s, {benefitId: 'ben-one', status: 'verified_unused', redeemedCents: 500, observedAt: new Date(NOW).toISOString()}, NOW);
 let view = await composeBenefits(s, OWNER, NOW);
 assert.equal(view.items[0].remainingValueCents, 1000); assert.equal(view.totalsByCurrency.USD.verifiedRemainingCents, 1000);
 view = await composeBenefits(s, OWNER, NOW + 86400001);
 assert.equal(view.items[0].remainingValueCents, null); assert.equal(view.items[0].redeemedValueCents, 500);
 s = applyConfirmation(s, {benefitId: 'ben-one', status: 'verified_redeemed', redeemedCents: 1500, observedAt: new Date(NOW + 100).toISOString()}, NOW + 100);
 assert.equal((await composeBenefits(s, OWNER, NOW + 86400002)).items[0].status, 'verified_redeemed');
 assert.throws(() => applyConfirmation(s, {benefitId: 'ben-one', status: 'verified_unused', redeemedCents: 0, observedAt: new Date(NOW).toISOString()}, NOW), /stale_confirmation/);
 for (const patch of [{benefitId: 'missing'}, {status: 'verified_redeemed', redeemedCents: 1}, {redeemedCents: 1501}, {observedAt: '2026-11-01T00:00:00Z'}, {observedAt: '2027-01-01T00:00:00Z'}]) {
  assert.throws(() => applyConfirmation(state(), {benefitId: 'ben-one', status: 'verified_unused', redeemedCents: 0, observedAt: new Date(NOW).toISOString(), ...patch}, NOW));
 }
 await assert.rejects(composeBenefits(s, {id: 'child', role: 'child'}, NOW), /owner_required/);
});
test('unknown manual promo observations retain historical forfeiture across persistence and explicit corrections', async () => {
 const promo = benefit({provider: 'doordash', merchant: 'doordash', category: 'restaurant', entitlementType: 'promo_credit', totalValueCents: 2000, perOrderCapCents: 1000, maxRedemptions: 2});
 const observation = {benefitId: promo.id, status: 'verified_unused', redeemedCents: 650, remainingCents: 1000, observedAt: new Date(NOW).toISOString()};
 let s = applyConfirmation(state([promo]), observation, NOW);
 assert.equal((await composeBenefits(s, OWNER, NOW)).items[0].unutilizedValueCents, 350);
 delete s.confirmations[0].unutilizedValueCents;
 s = applyConfirmation(JSON.parse(JSON.stringify(s)), {...observation, status: 'unverified'}, NOW);
 s = applyConfirmation(JSON.parse(JSON.stringify(s)), {...observation, status: 'unverified', observedAt: new Date(NOW + 100).toISOString()}, NOW + 100);
 const item = (await composeBenefits(s, OWNER, NOW + 86400101)).items[0];
 assert.equal(item.remainingValueCents, null); assert.equal(item.redeemedValueCents, 650); assert.equal(item.unutilizedValueCents, 350);
 assert.throws(() => applyConfirmation(s, {...observation, status: 'unverified', redeemedCents: 2000, observedAt: new Date(NOW + 100).toISOString()}, NOW + 100), /conflicting_confirmation/);
 s = applyConfirmation(s, {...observation, redeemedCents: 1000, observedAt: new Date(NOW + 100).toISOString()}, NOW + 100);
 assert.equal((await composeBenefits(s, OWNER, NOW + 100)).items[0].unutilizedValueCents, 0);
});
test('tracker drift uses the latest tracker observation at or after the redemption observation', async () => {
 const HOUR = 3600000;
 for (const [trackers, drift] of [
  [[['tracker_unused', -5]], false],
  [[['tracker_unused', -3], ['tracker_redeemed', -2]], false],
  [[['tracker_unused', -1], ['tracker_redeemed', -2]], true],
  [[['tracker_unused', -1], ['tracker_redeemed', -1]], false]
 ]) {
  const entries = [evidence('posted_charge', 1500, {occurredAt: new Date(NOW - 4 * HOUR).toISOString()}), evidence('posted_credit', 1500, {occurredAt: new Date(NOW - 4 * HOUR).toISOString()}),
   ...trackers.map(([kind, offset], index) => evidence(kind, 0, {referenceId: `tracker-${index}`, occurredAt: new Date(NOW + offset * HOUR).toISOString()}))];
  const item = (await composeBenefits(state(undefined, entries), OWNER, NOW)).items[0];
  assert.equal(item.status, 'verified_redeemed'); assert.equal(item.syncDrift, drift);
 }
 for (const [offset, drift] of [[-1, false], [0, true]]) {
  const s = applyConfirmation(state(undefined, [evidence('tracker_unused', 0, {occurredAt: new Date(NOW + offset * HOUR).toISOString()})]), {benefitId: 'ben-one', status: 'verified_redeemed', redeemedCents: 1500, observedAt: new Date(NOW).toISOString()}, NOW);
  assert.equal((await composeBenefits(s, OWNER, NOW)).items[0].syncDrift, drift);
 }
 const trackerOnly = state(undefined, [evidence('tracker_unused', 0, {occurredAt: new Date(NOW - HOUR).toISOString()}), evidence('tracker_redeemed', 0, {occurredAt: new Date(NOW - 2 * HOUR).toISOString()})]);
 assert.equal((await composeBenefits(trackerOnly, OWNER, NOW)).items[0].status, 'likely_unused');
});
test('account aliases collapse duplicate sightings but preserve currency, card and promotion entitlements', async () => {
 const one = benefit();
 const s = state([one, {...one, id: 'ben-copy', accountIdentity: 'acct-old'}, {...one, id: 'ben-cad', currency: 'CAD'}, {...one, id: 'ben-other-card', accountIdentity: 'acct-two'}, {...one, id: 'ben-other-promo', promotionTermsKey: 'another-promo'}]);
 s.dataset = normalizeImport({benefits: s.dataset.benefits, accountAliases: {'acct-old': 'acct-one'}}, NOW);
 let view = await composeBenefits(s, OWNER, NOW);
 assert.equal(view.items.length, 4); assert.equal(view.items.find(i => i.id === one.id).duplicateCount, 1);
 assert.deepEqual(Object.keys(view.totalsByCurrency).sort(), ['CAD', 'USD']);
 assert.throws(() => normalizeImport({benefits: [one, {...one, id: 'copy', totalValueCents: 1600}]}, NOW), /conflicting_entitlement/);
 const caseDistinct = state([one, {...one, id: 'case-card', accountIdentity: 'ACCT-ONE'}, {...one, id: 'case-terms', promotionTermsKey: 'MONTHLY-MEMBERSHIP'}]);
 assert.equal((await composeBenefits(caseDistinct, OWNER, NOW)).items.length, 3);
 assert.equal((await composeBenefits(state([benefit({accountIdentity: 'A'.repeat(80), promotionTermsKey: 'B'.repeat(80)})]), OWNER, NOW)).items.length, 1);
});
test('fully wallet-funded rides, promo forfeiture and informational cash never inflate remaining grants', async () => {
 const wallet = benefit({entitlementType: 'wallet_credit', provider: 'uber', merchant: 'uber'});
 let view = await composeBenefits(state([wallet], [evidence('wallet_redemption', 1500, {subtotalCents: 1500, cardChargedCents: 0})]), OWNER, NOW);
 assert.equal(view.items[0].status, 'verified_redeemed'); assert.equal(view.items[0].remainingValueCents, 0);
 const dash = benefit({entitlementType: 'promo_credit', provider: 'doordash', merchant: 'doordash', category: 'non_restaurant', totalValueCents: 2000, perOrderCapCents: 1000, maxRedemptions: 2});
 view = await composeBenefits(state([dash], [evidence('promo_redemption', 650, {subtotalCents: 650, cardChargedCents: 0}), evidence('promo_redemption', 1000, {referenceId: 'order-two', subtotalCents: 1000, cardChargedCents: 0})]), OWNER, NOW);
 assert.equal(view.items[0].redeemedValueCents, 1650); assert.equal(view.items[0].unutilizedValueCents, 350); assert.equal(view.items[0].status, 'verified_redeemed');
 const cash = benefit({id: 'cash', provider: 'lyft', merchant: 'lyft', entitlementType: 'wallet_cash', expiresAt: null, totalValueCents: 5000});
 view = await composeBenefits(state([cash]), OWNER, NOW);
 assert.equal(view.items[0].informational, true); assert.deepEqual(view.totalsByCurrency, {});
 const ride = benefit({provider: 'lyft', merchant: 'lyft', entitlementType: 'promo_credit'});
 view = await composeBenefits(state([ride], [evidence('promo_redemption', 500, {subtotalCents: 500, cardChargedCents: 0})]), OWNER, NOW);
 assert.equal(view.items[0].status, 'unverified'); assert.equal(view.items[0].redeemedValueCents, 500);
});
test('tracker suggestions stay likely and stale/conflicting data cannot prove unused', async () => {
 const recent = evidence('tracker_unused', 0, {occurredAt: new Date(NOW).toISOString()});
 const s = state(undefined, [recent]);
 assert.equal((await composeBenefits(s, OWNER, NOW)).items[0].status, 'likely_unused');
 assert.equal((await composeBenefits(s, OWNER, NOW + 86400001)).items[0].status, 'unverified');
 assert.equal((await composeBenefits(state(undefined, [recent, evidence('posted_charge', 1500)]), OWNER, NOW)).items[0].status, 'unverified');
});
test('strict import validation rejects malformed, unsafe and self-authorizing evidence atomically', () => {
 const one = benefit();
 for (const patch of [{currency: 'usd'}, {accountIdentity: '4111111111111111'}, {title: 'card 4111-1111-1111-1111'}, {cycleStart: '2026-02-30T00:00:00Z'}, {cycleEnd: '2026-12-01T00:00:00Z'}, {expiresAt: null}, {provider: 'scraper'}, {totalValueCents: 1.1}, {cadence: 'weekly'}, {maxRedemptions: 0}, {ownerId: 'someone'}]) assert.throws(() => normalizeImport({benefits: [{...one, ...patch}]}, NOW));
 assert.throws(() => normalizeImport({benefits: [one, one]}, NOW));
 assert.throws(() => normalizeImport({benefits: [one], accountAliases: {a: 'b', b: 'c'}}, NOW));
 assert.throws(() => normalizeImport({benefits: [one], evidence: [{...evidence('posted_credit', 1500), authoritative: true}]}, NOW));
 assert.throws(() => normalizeImport({benefits: [one], evidence: [evidence('posted_credit', 1500), evidence('posted_credit', 500)]}, NOW));
 assert.throws(() => normalizeImport({benefits: [one], evidence: [evidence('posted_credit', 1500, {benefitId: 'another'})]}, NOW));
 assert.throws(() => normalizeImport({benefits: [one], evidence: [evidence('posted_credit', 1500, {occurredAt: '2027-01-02T00:00:00Z'})]}, NOW));
 assert.throws(() => normalizeImport({benefits: [benefit({cycleStart: '2027-01-01T00:00:00Z', cycleEnd: '2027-02-01T00:00:00Z'})], evidence: [evidence('tracker_unused', 0, {occurredAt: new Date(NOW).toISOString()})]}, NOW), /invalid_tracker_window/);
 assert.equal(normalizeImport({benefits: [one], evidence: [evidence('posted_credit', 1500), evidence('posted_credit', 1500)]}, NOW).evidence.length, 1);
 assert.throws(() => normalizeSettings({timeZone: 'Unknown/Place'}));
 assert.throws(() => normalizeSettings({enabled: 'true'}));
 assert.throws(() => normalizeSettings({daysBeforeExpiry: 0}));
 assert.throws(() => normalizeProfile({subscriptions: [{}]}));
 assert.throws(() => normalizeImport({benefits: [benefit({entitlementType: 'wallet_credit', cadence: {unexpected: true}})]}, NOW), /invalid_benefit/);
 const normalized = normalizeImport({benefits: [one]}, NOW);
 assert.deepEqual(normalizeImport(JSON.parse(JSON.stringify(normalized)), NOW), normalized);
});
test('early statement expiry excludes later charges but permits credits for qualifying earlier charges', async () => {
 const b = benefit({expiresAt: '2026-12-15T00:00:00Z'});
 for (const linked of [true, false]) {
  for (const [at, expected] of [['2026-12-14T12:00:00Z', 1500], ['2026-12-15T00:00:00Z', 0], ['2026-12-20T12:00:00Z', 0]]) {
   const entries = [evidence('posted_charge', 1500, {occurredAt: at}), evidence('posted_credit', 1500, {occurredAt: '2026-12-21T12:00:00Z', ...(linked ? {linkedChargeId: 'ref-posted_charge'} : {})})];
   const item = (await composeBenefits(state([b], entries), OWNER, NOW)).items[0];
   assert.equal(item.redeemedValueCents, expected, `${at} linked=${linked}`);
   if (!expected) { assert.equal(item.status, 'unverified'); assert.equal(item.pendingValueCents, 0); }
  }
 }
 const refunded = (await composeBenefits(state([b], [
  evidence('posted_charge', 1500, {occurredAt: '2026-12-14T12:00:00Z'}),
  evidence('posted_credit', 1500, {occurredAt: '2026-12-16T12:00:00Z', linkedChargeId: 'ref-posted_charge'}),
  evidence('refund', 1500, {occurredAt: '2026-12-20T12:00:00Z', linkedChargeId: 'ref-posted_charge'})
 ]), OWNER, NOW)).items[0];
 assert.equal(refunded.redeemedValueCents, 0);
});
test('stale manual promo observations preserve historical forfeiture and fresh activity determines source age', async () => {
 const promo = benefit({provider: 'doordash', merchant: 'doordash', category: 'non_restaurant', entitlementType: 'promo_credit', totalValueCents: 2000, perOrderCapCents: 1000, maxRedemptions: 2});
 let s = applyConfirmation(state([promo]), {benefitId: promo.id, status: 'verified_unused', redeemedCents: 650, remainingCents: 1000, observedAt: new Date(NOW).toISOString()}, NOW);
 let item = (await composeBenefits(s, OWNER, NOW + 86400001)).items[0];
 assert.equal(item.status, 'unverified'); assert.equal(item.remainingValueCents, null);
 assert.equal(item.redeemedValueCents, 650); assert.equal(item.unutilizedValueCents, 350);
 s = applyConfirmation(state(), {benefitId: 'ben-one', status: 'verified_unused', redeemedCents: 0, observedAt: '2026-12-20T12:00:00Z'}, NOW);
 s.dataset = normalizeImport({benefits: [benefit()], evidence: [evidence('posted_charge', 1500, {occurredAt: new Date(NOW).toISOString()}), evidence('posted_credit', 1500, {occurredAt: new Date(NOW).toISOString()})]}, NOW);
 item = (await composeBenefits(s, OWNER, NOW)).items[0];
 assert.equal(item.status, 'verified_redeemed'); assert.equal(item.sourceFreshness.state, 'fresh');
 assert.equal(item.sourceFreshness.observedAt, new Date(NOW).toISOString());
});
test('early-expiry credits cannot exceed eligible net charges or reuse prior allocations', async () => {
 const b = benefit({expiresAt: '2026-12-15T00:00:00Z'});
 for (const linked of [true, false]) {
  for (const [charge, refund, expected] of [[100, 0, 0], [1500, 1000, 0], [1500, 0, 1500]]) {
   const entries = [
    evidence('posted_charge', charge, {occurredAt: '2026-12-10T00:00:00Z'}),
    evidence('posted_credit', 1500, {occurredAt: '2026-12-16T00:00:00Z', ...(linked ? {linkedChargeId: 'ref-posted_charge'} : {})}),
    ...(refund ? [evidence('refund', refund, {occurredAt: '2026-12-20T00:00:00Z', linkedChargeId: 'ref-posted_charge'})] : [])
   ];
   const item = (await composeBenefits(state([b], entries), OWNER, NOW)).items[0];
   assert.equal(item.redeemedValueCents, expected, `charge=${charge}, refund=${refund}, linked=${linked}`);
   assert.equal(item.status, expected === 1500 ? 'verified_redeemed' : 'unverified');
   assert.ok(item.pendingValueCents <= charge - refund);
  }
 }
 const item = (await composeBenefits(state([b], [
  evidence('posted_charge', 1000, {occurredAt: '2026-12-10T00:00:00Z'}),
  evidence('posted_credit', 1000, {referenceId: 'first-credit', occurredAt: '2026-12-12T00:00:00Z'}),
  evidence('posted_credit', 500, {referenceId: 'second-credit', occurredAt: '2026-12-16T00:00:00Z'})
 ]), OWNER, NOW)).items[0];
 assert.equal(item.redeemedValueCents, 1000); assert.equal(item.status, 'unverified');
 assert.equal(item.pendingValueCents, 0);
});
test('early-expiry allocation reserves linked charges before distributing unlinked credits', async () => {
 const b = benefit({totalValueCents: 1000, expiresAt: '2026-12-15T00:00:00Z'});
 const item = (await composeBenefits(state([b], [
  evidence('posted_charge', 500, {referenceId: 'first-charge', occurredAt: '2026-12-10T00:00:00Z'}),
  evidence('posted_charge', 500, {referenceId: 'second-charge', occurredAt: '2026-12-11T00:00:00Z'}),
  evidence('posted_credit', 500, {referenceId: 'unlinked-credit', occurredAt: '2026-12-12T00:00:00Z'}),
  evidence('posted_credit', 500, {referenceId: 'linked-credit', occurredAt: '2026-12-13T00:00:00Z', linkedChargeId: 'first-charge'})
 ]), OWNER, NOW)).items[0];
 assert.equal(item.redeemedValueCents, 1000);
 assert.equal(item.pendingValueCents, 0);
 assert.equal(item.status, 'verified_redeemed');
 assert.equal(item.remainingValueCents, 0);
});
test('early-expiry reserved allocation cannot move an unlinked credit onto a later charge', async () => {
 const b = benefit({totalValueCents: 1000, expiresAt: '2026-12-15T00:00:00Z'});
 const item = (await composeBenefits(state([b], [
  evidence('posted_charge', 500, {referenceId: 'first-charge', occurredAt: '2026-12-10T00:00:00Z'}),
  evidence('posted_credit', 500, {referenceId: 'unlinked-credit', occurredAt: '2026-12-11T00:00:00Z'}),
  evidence('posted_charge', 500, {referenceId: 'second-charge', occurredAt: '2026-12-12T00:00:00Z'}),
  evidence('posted_credit', 500, {referenceId: 'linked-credit', occurredAt: '2026-12-13T00:00:00Z', linkedChargeId: 'first-charge'})
 ]), OWNER, NOW)).items[0];
 assert.equal(item.redeemedValueCents, 500);
 assert.equal(item.pendingValueCents, 500);
 assert.equal(item.status, 'unverified');
 assert.equal(item.remainingValueCents, null);
});
test('DoorDash accepts the full public title limit without truncating the dashboard title', async () => {
 const title = 'Synthetic promotion '.padEnd(160, 'x');
 const b = benefit({title, provider: 'doordash', merchant: 'doordash', category: 'non_restaurant', entitlementType: 'promo_credit', totalValueCents: 2000, perOrderCapCents: 1000, maxRedemptions: 2});
 const s = state([b], [evidence('promo_redemption', 650, {subtotalCents: 650, cardChargedCents: 0})]);
 const item = (await composeBenefits(s, OWNER, NOW)).items[0];
 assert.equal(item.title, title); assert.equal(item.redeemedValueCents, 650); assert.equal(item.unutilizedValueCents, 350);
});
test('unverified manual confirmation preserves independently recorded promotion forfeiture', async () => {
 const b = benefit({provider: 'doordash', merchant: 'doordash', category: 'non_restaurant', entitlementType: 'promo_credit', totalValueCents: 2000, perOrderCapCents: 1000, maxRedemptions: 2});
 const s = applyConfirmation(state([b], [evidence('promo_redemption', 650, {subtotalCents: 650, cardChargedCents: 0})]), {benefitId: b.id, status: 'unverified', redeemedCents: 650, observedAt: new Date(NOW).toISOString()}, NOW);
 const item = (await composeBenefits(s, OWNER, NOW)).items[0];
 assert.equal(item.status, 'unverified'); assert.equal(item.remainingValueCents, null);
 assert.equal(item.redeemedValueCents, 650); assert.equal(item.unutilizedValueCents, 350);
});
test('invalid statement definitions are rejected before producing non-finite reconciliation fields', async () => {
 for (const entitlementType of ['statement_credit', 'membership_credit']) {
  assert.throws(() => normalizeImport({benefits: [benefit({entitlementType, totalValueCents: 0})]}, NOW), /invalid_statement_benefit/);
  const s = state([benefit({entitlementType})]); s.dataset.benefits[0].totalValueCents = 0;
  await assert.rejects(composeBenefits(s, OWNER, NOW), /invalid_statement_benefit/);
 }
});
test('non-string currencies are rejected with and without Lyft redemption evidence', () => {
 for (const currency of [['USD'], {toString: () => 'USD'}, 123, null]) {
  for (const entries of [[], [evidence('promo_redemption', 500, {subtotalCents: 500, cardChargedCents: 0})]]) {
   assert.throws(() => normalizeImport({benefits: [benefit({currency, provider: 'lyft', merchant: 'lyft', entitlementType: 'promo_credit'})], evidence: entries}, NOW), /invalid_benefit/);
  }
 }
});
test('wallet and promotion evidence must match the entitlement mechanism', async () => {
 for (const [provider, entitlementType, kind, extra] of [
  ['uber', 'wallet_credit', 'wallet_redemption', {}],
  ['manual', 'wallet_cash', 'wallet_redemption', {expiresAt: null}],
  ['lyft', 'wallet_cash', 'wallet_redemption', {expiresAt: null}],
  ['lyft', 'promo_credit', 'promo_redemption', {}],
  ['doordash', 'promo_credit', 'promo_redemption', {category: 'restaurant', perOrderCapCents: 1500}]
 ]) {
  const b = benefit({provider, merchant: provider, entitlementType, ...extra});
  const entry = evidence(kind, 1500, {subtotalCents: 1500, cardChargedCents: 0});
  const wrongKind = kind === 'wallet_redemption' ? 'promo_redemption' : 'wallet_redemption';
  assert.throws(() => state([b], [{...entry, kind: wrongKind}]), /wrong_evidence_mechanism/, `${provider} ${entitlementType}`);
  const item = (await composeBenefits(state([b], [entry]), OWNER, NOW)).items[0];
  assert.equal(item.redeemedValueCents, 1500);
 }
});
test('compact generated keys remain safe, distinct and stable without accepting raw card numbers', async () => {
 const benefits = ['shop-52', 'shop-53'].map((merchant, index) => benefit({id: `compact-${index}`, entitlementType: 'wallet_credit', accountIdentity: 'a'.repeat(80), promotionTermsKey: 'b'.repeat(80), merchant}));
 const keys = benefits.map(benefitKey);
 const view = await composeBenefits(state(benefits), OWNER, NOW);
 assert.equal(view.items.length, 2);
 assert.notEqual(keys[0], keys[1]);
 assert.deepEqual(benefits.map(benefitKey), keys);
 for (const key of keys) assert.doesNotMatch(key, /\d{13,19}/);
 assert.throws(() => state([benefit({...benefits[0], merchant: 'shop-4111111111111111'})]), /invalid_text/);
 assert.throws(() => state([benefit({...benefits[0], accountIdentity: 'a4111111111111111'})]), /invalid_text/);
});
test('early-expiry rejected overclaims do not hide later eligible reimbursements', async () => {
 const b = benefit({expiresAt: '2026-12-15T00:00:00Z'});
 for (const linked of [false, true]) {
  for (const refund of [0, 500]) {
   const entries = [
    evidence('posted_charge', 1000 + refund, {occurredAt: '2026-12-10T00:00:00Z'}),
    evidence('posted_credit', 1500, {referenceId: 'overclaim', occurredAt: '2026-12-12T00:00:00Z', ...(linked ? {linkedChargeId: 'ref-posted_charge'} : {})}),
    evidence('posted_credit', 1000, {referenceId: 'valid-credit', occurredAt: '2026-12-16T00:00:00Z', ...(linked ? {linkedChargeId: 'ref-posted_charge'} : {})}),
    ...(refund ? [evidence('refund', refund, {occurredAt: '2026-12-20T00:00:00Z', linkedChargeId: 'ref-posted_charge'})] : [])
   ];
   const item = (await composeBenefits(state([b], entries), OWNER, NOW)).items[0];
   assert.equal(item.redeemedValueCents, 1000, `linked=${linked} refund=${refund}`);
   assert.equal(item.pendingValueCents, 0);
   assert.equal(item.status, 'unverified');
   assert.equal(item.remainingValueCents, null);
  }
 }
});
test('early-expiry linked-first allocation covers the precise unequal-charge example', async () => {
 const b = benefit({expiresAt: '2026-12-15T00:00:00Z'});
 const entries = [
  evidence('posted_charge', 1000, {referenceId: 'large-charge', occurredAt: '2026-12-10T00:00:00Z'}),
  evidence('posted_charge', 500, {referenceId: 'small-charge', occurredAt: '2026-12-11T00:00:00Z'}),
  evidence('posted_credit', 500, {referenceId: 'unlinked-credit', occurredAt: '2026-12-12T00:00:00Z'}),
  evidence('posted_credit', 1000, {referenceId: 'linked-credit', occurredAt: '2026-12-13T00:00:00Z', linkedChargeId: 'large-charge'})
 ];
 const item = (await composeBenefits(state([b], entries), OWNER, NOW)).items[0];
 assert.equal(item.redeemedValueCents, 1500);
 assert.equal(item.pendingValueCents, 0);
 assert.equal(item.status, 'verified_redeemed');
});
test('early-expiry recovery retains posting eligibility, cross-window ambiguity and the entitlement cap', async () => {
 const b = benefit({expiresAt: '2026-12-15T00:00:00Z'});
 const now = Date.parse('2027-01-20T00:00:00Z');
 const charge = evidence('posted_charge', 1000, {occurredAt: '2026-12-10T00:00:00Z'});
 const overclaim = evidence('posted_credit', 1500, {referenceId: 'overclaim', occurredAt: '2026-12-12T00:00:00Z'});
 for (const [at, extra] of [
  ['2026-12-09T00:00:00Z', []],
  ['2027-01-16T00:00:00Z', []],
  ['2026-12-11T00:00:00Z', [evidence('posted_charge', 1000, {referenceId: 'prior-charge', occurredAt: '2026-11-30T00:00:00Z'})]]
 ]) {
  const s = {...emptyState(), dataset: normalizeImport({benefits: [b], evidence: [charge, overclaim, evidence('posted_credit', 1000, {referenceId: 'ineligible-credit', occurredAt: at}), ...extra]}, now)};
  const item = (await composeBenefits(s, OWNER, now)).items[0];
  assert.equal(item.redeemedValueCents, 0, at);
  assert.equal(item.pendingValueCents, 1000);
 }
 const item = (await composeBenefits(state([b], [
  {...charge, amountCents: 2000},
  {...overclaim, occurredAt: '2026-12-09T00:00:00Z'},
  evidence('posted_credit', 1000, {referenceId: 'valid-one', occurredAt: '2026-12-13T00:00:00Z'}),
  evidence('posted_credit', 1000, {referenceId: 'valid-two', occurredAt: '2026-12-14T00:00:00Z'})
 ]), OWNER, NOW)).items[0];
 assert.equal(item.redeemedValueCents, 1500);
 assert.equal(item.pendingValueCents, 0);
 assert.equal(item.status, 'verified_redeemed');
});
test('early-expiry reallocation cannot move delayed unlinked credits outside the charge grace window', async () => {
 const b = benefit({totalValueCents: 2000, expiresAt: '2026-12-28T00:00:00Z'});
 const now = Date.parse('2027-01-04T00:00:00Z');
 const s = {...emptyState(), dataset: normalizeImport({benefits: [b], evidence: [
  evidence('posted_charge', 1000, {referenceId: 'old-charge', occurredAt: '2026-12-01T00:00:00Z'}),
  evidence('posted_charge', 1000, {referenceId: 'recent-charge', occurredAt: '2026-12-24T00:00:00Z'}),
  evidence('posted_credit', 1000, {referenceId: 'linked-credit', occurredAt: '2026-12-26T00:00:00Z', linkedChargeId: 'recent-charge'}),
  evidence('posted_credit', 1000, {referenceId: 'delayed-credit', occurredAt: '2027-01-03T00:00:00Z'})
 ]}, now)};
 const item = (await composeBenefits(s, OWNER, now)).items[0];
 assert.equal(item.redeemedValueCents, 1000); assert.equal(item.pendingValueCents, 1000); assert.equal(item.status, 'unverified');
});
test('early-expiry allocation rejects the original overclaim even when the grant cap would hide it', async () => {
 const b = benefit({totalValueCents: 1000, expiresAt: '2026-12-15T00:00:00Z'});
 const item = (await composeBenefits(state([b], [
  evidence('posted_charge', 1000, {occurredAt: '2026-12-10T00:00:00Z'}),
  evidence('posted_credit', 1500, {occurredAt: '2026-12-12T00:00:00Z', linkedChargeId: 'ref-posted_charge'})
 ]), OWNER, NOW)).items[0];
 assert.equal(item.redeemedValueCents, 0); assert.equal(item.pendingValueCents, 1000); assert.equal(item.status, 'unverified');
});
test('a maximum-size early-expiry import rejects unsupported credits without repeated reconciliation authorization', async () => {
 const b = benefit({totalValueCents: 1, expiresAt: '2026-12-15T00:00:00Z'});
 const entries = Array.from({length: 499}, (_, i) => evidence('posted_credit', 1, {referenceId: `credit-${i}`, occurredAt: '2026-12-12T00:00:00Z'}));
 let identityReads = 0;
 const actor = {get id() { identityReads++; return OWNER.id; }, role: 'owner'};
 const item = (await composeBenefits(state([b], entries), actor, NOW)).items[0];
 assert.equal(item.redeemedValueCents, 0); assert.equal(item.pendingValueCents, 0); assert.equal(item.status, 'unverified');
 assert.ok(identityReads < 20, `reconciliation authorization must remain bounded; identity reads=${identityReads}`);
});
test('unsupported non-DoorDash promotion unit terms are rejected before manual accounting', () => {
 for (const provider of ['manual', 'cardpointers', 'uber', 'lyft']) {
  for (const terms of [{maxRedemptions: 2}, {perOrderCapCents: 1000}, {maxRedemptions: 2, perOrderCapCents: 1000}]) {
   assert.throws(() => state([benefit({provider, entitlementType: 'promo_credit', totalValueCents: 2000, ...terms})]), /unsupported_promo_units/);
  }
 }
});
test('a rejected linked overclaim cannot displace an earlier valid unlinked reimbursement', async () => {
 const b = benefit({totalValueCents: 1000, expiresAt: '2026-12-15T00:00:00Z'});
 const entries = [
  evidence('posted_charge', 500, {referenceId: 'first-charge', occurredAt: '2026-12-10T00:00:00Z'}),
  evidence('posted_charge', 500, {referenceId: 'later-charge', occurredAt: '2026-12-12T00:00:00Z'}),
  evidence('posted_credit', 500, {referenceId: 'valid-credit', occurredAt: '2026-12-11T00:00:00Z'}),
  evidence('posted_credit', 1000, {referenceId: 'overclaim', occurredAt: '2026-12-13T00:00:00Z', linkedChargeId: 'first-charge'})
 ];
 for (const ordered of [entries, [...entries].reverse()]) {
  const item = (await composeBenefits(state([b], ordered), OWNER, NOW)).items[0];
  assert.equal(item.redeemedValueCents, 500); assert.equal(item.pendingValueCents, 500); assert.equal(item.status, 'unverified');
 }
});
test('newer redeemed tracker observations invalidate unused confirmations without erasing historical amounts', async () => {
 for (const [b, redeemedCents, remainingCents, forfeited] of [
  [benefit(), 0, 1500, 0],
  [benefit({provider: 'doordash', merchant: 'doordash', category: 'restaurant', entitlementType: 'promo_credit', totalValueCents: 2000, perOrderCapCents: 1000, maxRedemptions: 2}), 650, 1000, 350]
 ]) {
  const tracker = evidence('tracker_redeemed', 0, {occurredAt: new Date(NOW - 100).toISOString()});
  const confirmation = {benefitId: b.id, status: 'verified_unused', redeemedCents, remainingCents, observedAt: new Date(NOW - 200).toISOString()};
  let s = applyConfirmation(state([b], [tracker]), confirmation, NOW);
  let view = await composeBenefits(s, OWNER, NOW);
  assert.equal(view.items[0].status, 'unverified'); assert.equal(view.items[0].remainingValueCents, null);
  assert.equal(view.items[0].redeemedValueCents, redeemedCents); assert.equal(view.items[0].unutilizedValueCents, forfeited);
  assert.equal(view.totalsByCurrency.USD.verifiedRemainingCents, 0);
  s = applyConfirmation(s, {...confirmation, observedAt: new Date(NOW).toISOString()}, NOW);
  view = await composeBenefits(s, OWNER, NOW);
  assert.equal(view.items[0].status, 'verified_unused'); assert.equal(view.items[0].remainingValueCents, remainingCents);
  assert.equal(view.items[0].unutilizedValueCents, forfeited);
 }
});
test('early expiry retains next-cycle charges for delayed-credit ambiguity without allocating them', async () => {
 const now = Date.parse('2027-01-04T12:00:00Z');
 const b = benefit({totalValueCents: 1000, expiresAt: '2026-12-28T00:00:00Z'});
 const dataset = normalizeImport({benefits: [b], evidence: [
  evidence('posted_charge', 1000, {referenceId: 'december-charge', occurredAt: '2026-12-24T00:00:00Z'}),
  evidence('posted_charge', 1000, {referenceId: 'january-charge', occurredAt: '2027-01-02T00:00:00Z'}),
  evidence('posted_credit', 1000, {referenceId: 'january-credit', occurredAt: '2027-01-03T00:00:00Z'})
 ]}, now);
 const item = (await composeBenefits({...emptyState(), dataset}, OWNER, now)).items[0];
 assert.equal(item.status, 'unverified'); assert.equal(item.redeemedValueCents, 0);
 assert.equal(item.remainingValueCents, null); assert.equal(item.pendingValueCents, 1000);
 const linked = normalizeImport({benefits: [b], evidence: dataset.evidence.map(e => e.kind === 'posted_credit' ? {...e, linkedChargeId: 'december-charge'} : e)}, now);
 const verified = (await composeBenefits({...emptyState(), dataset: linked}, OWNER, now)).items[0];
 assert.equal(verified.status, 'verified_redeemed'); assert.equal(verified.redeemedValueCents, 1000);
 assert.equal(verified.remainingValueCents, 0); assert.equal(verified.pendingValueCents, 0);
});
test('private composition preserves shared-engine conflicts even when valid credits fill the grant', async () => {
 for (const expiresAt of ['2026-12-15T00:00:00Z', '2027-01-01T00:00:00Z']) {
 const b = benefit({totalValueCents: 1000, expiresAt});
 const item = (await composeBenefits(state([b], [
  evidence('posted_charge', 1000, {referenceId: 'qualifying-charge', occurredAt: '2026-12-10T00:00:00Z'}),
  evidence('posted_credit', 1000, {referenceId: 'valid-credit', occurredAt: '2026-12-11T00:00:00Z'}),
  evidence('refund', 100, {referenceId: 'contradictory-refund', linkedChargeId: 'qualifying-charge', occurredAt: '2026-12-09T00:00:00Z'})
 ]), OWNER, NOW)).items[0];
 assert.equal(item.status, 'unverified'); assert.equal(item.statusReason, 'conflicting_evidence');
 assert.equal(item.redeemedValueCents, 1000); assert.equal(item.remainingValueCents, null);
 }
});

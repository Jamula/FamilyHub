import test from 'node:test';
import assert from 'node:assert/strict';
import {emptyState, normalizeImport, normalizeProfile, applyConfirmation} from '../src/benefits/composition.js';
import {planPrivateReminders, deliverPrivateBenefitsReminders} from '../src/benefits/reminders.js';
import {digest} from '../src/benefits/storage.js';
import {fixture, OWNER, NOW, benefit, evidence} from './benefits-fixtures.js';

function reminderState(nowMs = NOW, overrides = {}) {
 const b = benefit(overrides);
 let state = {...emptyState(), dataset: normalizeImport({benefits: [b]}, nowMs), profile: normalizeProfile({subscriptions: ['streamco']})};
 state.settings.enabled = true;
 return applyConfirmation(state, {benefitId: b.id, status: 'verified_unused', redeemedCents: 0, observedAt: new Date(nowMs).toISOString()}, nowMs);
}
test('reminders materialize only private generic notices once across service instances', async t => {
 const {db, env, store} = fixture(t);
 await store.save(OWNER.id, 0, reminderState(), 'setup-request', 'setup');
 const results = await Promise.all([deliverPrivateBenefitsReminders(env, {now: () => NOW}), deliverPrivateBenefitsReminders(env, {now: () => NOW})]);
 assert.equal(results.reduce((sum, r) => sum + r.inserted, 0), 1);
 const notice = (await store.notices(OWNER.id))[0];
 assert.match(notice.message, /private benefits review/);
 assert.doesNotMatch(JSON.stringify({...db.prepare('SELECT * FROM benefits_notices').get()}), /streamco|1500|membership/);
 assert.equal((await deliverPrivateBenefitsReminders(env, {now: () => NOW})).inserted, 0);
});
test('disabled, irrelevant, stale, redeemed, expired and non-expiring records never create reminders', async () => {
 assert.deepEqual(await deliverPrivateBenefitsReminders({}, {store: {reminderOwners() { throw Error('must not query'); }}}), {enabled: false, inserted: 0});
 let state = reminderState();
 state.settings.enabled = false; assert.deepEqual(await planPrivateReminders(state, OWNER.id, NOW), []);
 state = reminderState(); state.profile = normalizeProfile();
 assert.deepEqual(await planPrivateReminders(state, OWNER.id, NOW), []);
 state = reminderState();
 assert.deepEqual(await planPrivateReminders(state, OWNER.id, NOW + 2 * 86400000), []);
 state = applyConfirmation(state, {benefitId: 'ben-one', status: 'verified_redeemed', redeemedCents: 1500, observedAt: new Date(NOW).toISOString()}, NOW);
 assert.deepEqual(await planPrivateReminders(state, OWNER.id, NOW), []);
 assert.deepEqual(await planPrivateReminders(reminderState(), OWNER.id, Date.parse('2027-01-01T00:00:00Z')), []);
 assert.deepEqual(await planPrivateReminders(reminderState(NOW, {entitlementType: 'wallet_cash', expiresAt: null}), OWNER.id, NOW), []);
});
test('revoking reminders or editing data while planning prevents stale insertion', async t => {
 const {env, store} = fixture(t);
 const state = reminderState();
 await store.save(OWNER.id, 0, state, 'on-request', 'on');
 const addNotice = store.addNotice.bind(store);
 store.addNotice = async (...args) => {
  state.settings.enabled = false;
  await store.save(OWNER.id, 1, state, 'off-request', 'off');
  return addNotice(...args);
 };
 assert.equal((await deliverPrivateBenefitsReminders(env, {now: () => NOW, store})).inserted, 0);
 assert.deepEqual(await store.notices(OWNER.id), []);
});
test('reminder contract accepts composed partial-credit evidence without forwarding raw evidence fields', async () => {
 let state = reminderState();
 state.dataset = normalizeImport({benefits: [benefit()], evidence: [evidence('posted_charge', 1500), evidence('posted_credit', 500)]}, NOW);
 state = applyConfirmation(state, {benefitId: 'ben-one', status: 'verified_unused', redeemedCents: 500, observedAt: new Date(NOW).toISOString()}, NOW);
 const plan = await planPrivateReminders(state, OWNER.id, NOW);
 assert.equal(plan.length, 1); assert.equal(plan[0].remainingValueCents, 1000);
});
test('promo reminder thresholds use available units rather than forfeited cents', async () => {
 const b = benefit({provider: 'doordash', merchant: 'doordash', category: 'non_restaurant', entitlementType: 'promo_credit', totalValueCents: 2000, perOrderCapCents: 1000, maxRedemptions: 2});
 let state = {...emptyState(), dataset: normalizeImport({benefits: [b]}, NOW), profile: normalizeProfile({habitMerchants: ['doordash']})};
 state.settings.enabled = true; state.settings.minRemainingValueCents = 1100;
 state = applyConfirmation(state, {benefitId: b.id, status: 'verified_unused', redeemedCents: 650, remainingCents: 1000, observedAt: new Date(NOW).toISOString()}, NOW);
 assert.deepEqual(await planPrivateReminders(state, OWNER.id, NOW), []);
 state.settings.minRemainingValueCents = 1000;
 assert.equal((await planPrivateReminders(state, OWNER.id, NOW))[0].remainingValueCents, 1000);
});
test('timezone month-end boundaries respect local date, DST, leap years and explicit expiry', async () => {
 const cases = [
  ['2026-03-31T08:00:00Z', '2026-04-01T07:00:00Z', 'America/Los_Angeles'],
  ['2026-11-30T09:00:00Z', '2026-12-01T08:00:00Z', 'America/Los_Angeles'],
  ['2028-02-29T10:00:00Z', '2028-03-01T08:00:00Z', 'America/Los_Angeles'],
  ['2026-12-31T01:00:00Z', '2026-12-31T15:00:00Z', 'Asia/Tokyo']
 ];
 for (const [at, expiry, timeZone] of cases) {
  const nowMs = Date.parse(at), cycleStart = at.slice(0, 7) + '-01T00:00:00Z';
  const state = reminderState(nowMs, {entitlementType: 'wallet_credit', cycleStart, cycleEnd: expiry, expiresAt: expiry});
  state.settings = {...state.settings, timeZone, daysBeforeExpiry: 1, monthEndLeadDays: 2};
  const plan = await planPrivateReminders(state, OWNER.id, nowMs);
  assert.equal(plan.length, 1, at); assert.equal(plan[0].expiresAt, new Date(expiry).toISOString());
  assert.deepEqual(await planPrivateReminders(state, OWNER.id, Date.parse(expiry)), []);
 }
});
test('private notice identities depend on the vault secret rather than guessable benefit metadata', async () => {
 const state = reminderState(), plan = await planPrivateReminders(state, OWNER.id, NOW), ids = [];
 const store = {reminderOwners: async () => [OWNER.id], load: async () => ({state, version: 1}), addNotice: async (_owner, _version, id) => { ids.push(id); return true; }};
 for (const key of ['x', 'x', 'y']) await deliverPrivateBenefitsReminders({BENEFITS_ENABLED: 'true', GOOGLE_VAULT_KEY: btoa(key.repeat(32))}, {now: () => NOW, store});
 assert.equal(ids[0], ids[1]); assert.notEqual(ids[0], ids[2]);
 assert.notEqual(ids[0], await digest([OWNER.id, plan[0].benefitDedupeKey, plan[0].expiresAt]));
 await assert.rejects(deliverPrivateBenefitsReminders({BENEFITS_ENABLED: 'true'}, {now: () => NOW, store}), /Vault not configured/);
});

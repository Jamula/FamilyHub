import test from 'node:test';
import assert from 'node:assert/strict';
import {benefitsAPI} from '../src/benefits/private-api.js';
import {fixture, NOW, OWNER, benefit, evidence} from './benefits-fixtures.js';
import {seal} from '../src/vault.js';
import {digest} from '../src/benefits/storage.js';

export function request(path = '', body, options = {}) {
 return new Request('https://hub.test/api/benefits/private' + path, {method: body === undefined ? 'GET' : 'POST', ...(body === undefined ? {} : {body: JSON.stringify(body)}), headers: {origin: 'https://hub.test', 'content-type': 'application/json', ...options.headers}, ...Object.fromEntries(Object.entries(options).filter(([key]) => key !== 'headers'))});
}
async function preview(env, action, payload, expectedVersion = 0, now = NOW) {
 const response = await benefitsAPI(request('/preview', {action, payload, expectedVersion}), env, OWNER, {now: () => now});
 assert.equal(response.status, 200, await response.clone().text());
 return {response, data: await response.json()};
}
async function commit(env, data, payload, requestId = crypto.randomUUID(), now = NOW) {
 return benefitsAPI(request('/commit', {reviewToken: data.reviewToken, payload, requestId, confirmExactAction: true}), env, OWNER, {now: () => now});
}
test('manual-first preview/import/confirmation/settings persist an owner-private usable dashboard', async t => {
 const {env, db} = fixture(t);
 const payload = {benefits: [benefit()], evidence: [evidence('posted_charge', 1500), evidence('posted_credit', 500)]};
 let review = await preview(env, 'import', payload);
 assert.equal(db.prepare('SELECT count(*) AS n FROM benefits_state').get().n, 0);
 let response = await commit(env, review.data, payload);
 assert.equal(response.status, 200); assert.equal((await response.json()).version, 1);
 const confirmation = {benefitId: 'ben-one', status: 'verified_unused', redeemedCents: 500, observedAt: new Date(NOW).toISOString()};
 review = await preview(env, 'confirm', confirmation, 1);
 assert.equal((await commit(env, review.data, confirmation)).status, 200);
 const settings = {profile: {subscriptions: ['streamco']}, reminders: {enabled: true, timeZone: 'America/Los_Angeles'}};
 review = await preview(env, 'settings', settings, 2);
 assert.equal((await commit(env, review.data, settings)).status, 200);
 response = await benefitsAPI(request(), env, OWNER, {now: () => NOW});
 assert.equal(response.headers.get('cache-control'), 'no-store');
 const dashboard = await response.json();
 assert.equal(dashboard.items[0].status, 'verified_unused'); assert.equal(dashboard.items[0].remainingValueCents, 1000);
 assert.equal(dashboard.items[0].evidence[0].source, 'owner_attested_import'); assert.equal(dashboard.totalsByCurrency.USD.verifiedRemainingCents, 1000);
 assert.equal(dashboard.settings.timeZone, 'America/Los_Angeles');
 assert.equal(dashboard.capabilities.externalWrites, 'unsupported');
 assert.equal((await benefitsAPI(request('/notices'), env, OWNER)).status, 200);
});
test('owner auth, feature gating, methods and origins fail before storage or body reads', async () => {
 let reads = 0;
 const env = {BENEFITS_ENABLED: 'true', DB: {prepare() { reads++; throw Error('private storage'); }}};
 for (const actor of [undefined, {id: 'synthetic-parent', role: 'parent'}, {id: 'synthetic-child', role: 'child'}, {role: 'owner'}]) assert.equal((await benefitsAPI(request('/preview', {}), env, actor)).status, 403);
 assert.equal((await benefitsAPI(request(), {...env, BENEFITS_ENABLED: 'false'}, OWNER)).status, 503);
 assert.equal((await benefitsAPI(request('/purchase', {}), env, OWNER)).status, 404);
 assert.equal((await benefitsAPI(request('', {}), env, OWNER)).status, 405);
 assert.equal((await benefitsAPI(request('/preview', {}, {headers: {origin: 'https://other.test'}}), env, OWNER)).status, 403);
 assert.equal((await benefitsAPI(request('/preview', {}, {headers: {'content-type': 'text/plain'}}), env, OWNER)).status, 415);
 assert.equal(reads, 0);
});
test('review tokens bind actor, digest, version, expiry and exact consent; retries remain idempotent', async t => {
 const {env} = fixture(t);
 const payload = {benefits: [benefit()]};
 const {data} = await preview(env, 'import', payload);
 assert.equal((await benefitsAPI(request('/commit', {payload, reviewToken: data.reviewToken, requestId: crypto.randomUUID(), confirmExactAction: false}), env, OWNER)).status, 403);
 assert.equal((await commit(env, data, {benefits: [benefit({totalValueCents: 5000})]})).status, 403);
 assert.equal((await benefitsAPI(request('/commit', {payload, reviewToken: data.reviewToken, requestId: crypto.randomUUID(), confirmExactAction: true}), env, {id: 'another-owner', role: 'owner'})).status, 403);
 assert.equal((await commit(env, {reviewToken: '{}'}, payload)).status, 403);
 assert.equal((await commit(env, data, payload, crypto.randomUUID(), NOW + 600000)).status, 403);
 const requestId = crypto.randomUUID();
 assert.equal((await commit(env, data, payload, requestId)).status, 200);
 const replay = await commit(env, data, payload, requestId, NOW + 600001);
 assert.equal(replay.status, 200); assert.equal((await replay.json()).replayed, true);
 assert.equal((await commit(env, data, payload)).status, 409);
 const other = await preview(env, 'settings', {profile: {}, reminders: {}}, 1);
 assert.equal((await commit(env, other.data, {profile: {}, reminders: {}}, requestId)).status, 409);
 assert.equal((await benefitsAPI(request('/preview', {action: 'import', payload, expectedVersion: 0}), env, OWNER)).status, 409);
});
test('malformed batches, foreign ownership, PANs, oversized streams and storage faults return safe errors', async t => {
 const {env} = fixture(t);
 for (const payload of [{benefits: [benefit({ownerId: 'foreign'})]}, {benefits: [benefit({title: '4111 1111 1111 1111'})]}, {benefits: [benefit()], tokens: 'private-token'}, {benefits: Array.from({length: 501}, () => benefit())}]) {
  const response = await benefitsAPI(request('/preview', {action: 'import', payload, expectedVersion: 0}), env, OWNER, {now: () => NOW});
  assert.equal(response.status, 400); assert.doesNotMatch(await response.text(), /4111|private-token|foreign/);
 }
 for (const options of [{body: 'not json'}, {body: JSON.stringify({junk: 'x'.repeat(262145)})}, {body: '{}', headers: {'content-length': '262145'}}]) {
  const response = await benefitsAPI(request('/preview', {}, options), env, OWNER);
  assert.equal(response.status, options.body === 'not json' ? 400 : 413);
 }
 const broken = {load: async () => { throw Error('private-sql-financial-detail'); }};
 const response = await benefitsAPI(request(), env, OWNER, {store: broken});
 assert.equal(response.status, 503); assert.doesNotMatch(await response.text(), /private-sql/);
 assert.equal((await benefitsAPI(request('/notices/acknowledge', {noticeId: 'wrong'}), env, OWNER)).status, 400);
 assert.equal((await benefitsAPI(request('/notices/acknowledge', {noticeId: 'a'.repeat(64)}), env, OWNER)).status, 200);
});
test('a concurrent committed request replays after the first receipt lookup misses', async t => {
 for (const changed of [false, true]) {
  const {env, store} = fixture(t), payload = {benefits: [benefit()]}, requestId = crypto.randomUUID();
  const {data} = await preview(env, 'import', payload);
  const firstPayload = changed ? {benefits: [benefit({totalValueCents: 1000})]} : payload;
  const firstReview = changed ? (await preview(env, 'import', firstPayload)).data : data;
  let firstReceipt = true, committed = false;
  const interleaved = {...store, async receipt(...args) {
   if (firstReceipt) { firstReceipt = false; return null; }
   return store.receipt(...args);
  }, async load(owner) {
   if (!committed) {
    committed = true;
    assert.equal((await commit(env, firstReview, firstPayload, requestId)).status, 200);
   }
   return store.load(owner);
  }};
  const response = await benefitsAPI(request('/commit', {payload, reviewToken: data.reviewToken, requestId, confirmExactAction: true}), env, OWNER, {now: () => NOW, store: interleaved});
  const result = await response.json();
  assert.equal(response.status, changed ? 409 : 200);
  if (changed) assert.equal(result.code, 'request_conflict');
  else { assert.equal(result.replayed, true); assert.equal(result.version, 1); }
 }
});
test('preview rejects inconsistent wallet funding and zero statement values as invalid imports', async t => {
 const {env} = fixture(t);
 for (const [payload, code] of [
  [{benefits: [benefit({provider: 'uber', entitlementType: 'wallet_credit', merchant: 'uber'})], evidence: [evidence('wallet_redemption', 1000, {subtotalCents: 1500, cardChargedCents: 600})]}, 'invalid_wallet_evidence'],
  [{benefits: [benefit({totalValueCents: 0})]}, 'invalid_statement_benefit']
 ]) {
  const response = await benefitsAPI(request('/preview', {action: 'import', payload, expectedVersion: 0}), env, OWNER, {now: () => NOW});
  assert.equal(response.status, 400); assert.equal((await response.json()).code, code);
 }
});
test('preview never issues a review whose compact commit envelope exceeds the body cap', async t => {
 const {env, db} = fixture(t);
 const payload = {benefits: Array.from({length: 500}, (_, index) => benefit({id: `ben-${index}`, accountIdentity: `acct-${index}`, cardLabel: 'Synthetic card'.padEnd(160, 'c'), title: 'Synthetic grant'.padEnd(70, 't')}))};
 const previewBody = {action: 'import', payload, expectedVersion: 0};
 const targetBytes = 262100;
 let size = Buffer.byteLength(JSON.stringify(previewBody));
 for (const b of payload.benefits) {
  const padding = Math.min(90, targetBytes - size);
  if (padding <= 0) break;
  b.title += 'x'.repeat(padding); size += padding;
 }
 assert.equal(size, targetBytes);
 const response = await benefitsAPI(request('/preview', previewBody), env, OWNER, {now: () => NOW});
 assert.equal(response.status, 413); assert.equal((await response.json()).code, 'payload_too_large');
 assert.equal(db.prepare('SELECT count(*) AS n FROM benefits_state').get().n, 0);
 for (const b of payload.benefits.slice(0, 10)) b.title = b.title.slice(0, -50);
 const {data} = await preview(env, 'import', payload);
 const envelope = {reviewToken: data.reviewToken, payload, requestId: crypto.randomUUID(), confirmExactAction: true};
 const commitBytes = Buffer.byteLength(JSON.stringify(envelope));
 assert.ok(commitBytes <= 262144 && commitBytes > 261000);
 assert.equal((await benefitsAPI(request('/commit', envelope), env, OWNER, {now: () => NOW})).status, 200);
});
test('invalid currency types and mismatched redemption mechanisms fail import preview without persistence', async t => {
 const {env, db} = fixture(t);
 for (const [payload, code] of [
  [{benefits: [benefit({currency: ['USD']})]}, 'invalid_benefit'],
  [{benefits: [benefit({currency: ['USD'], provider: 'lyft', merchant: 'lyft', entitlementType: 'promo_credit'})], evidence: [evidence('promo_redemption', 500, {subtotalCents: 500, cardChargedCents: 0})]}, 'invalid_benefit'],
  [{benefits: [benefit({provider: 'doordash', merchant: 'doordash', category: 'restaurant', entitlementType: 'promo_credit', perOrderCapCents: 1500})], evidence: [evidence('wallet_redemption', 500, {subtotalCents: 500, cardChargedCents: 0})]}, 'wrong_evidence_mechanism']
 ]) {
  const response = await benefitsAPI(request('/preview', {action: 'import', payload, expectedVersion: 0}), env, OWNER, {now: () => NOW});
  assert.equal(response.status, 400);
  assert.equal((await response.json()).code, code);
 }
 assert.equal(db.prepare('SELECT count(*) AS n FROM benefits_state').get().n, 0);
});
test('safe compact keys support the full import preview, commit and dashboard flow', async t => {
 const {env} = fixture(t);
 const payload = {benefits: [benefit({entitlementType: 'wallet_credit', accountIdentity: 'a'.repeat(80), promotionTermsKey: 'b'.repeat(80), merchant: 'shop-52'})]};
 const {data} = await preview(env, 'import', payload);
 assert.equal((await commit(env, data, payload)).status, 200);
 const response = await benefitsAPI(request(), env, OWNER, {now: () => NOW});
 assert.equal(response.status, 200);
 const dashboard = await response.json();
 assert.equal(dashboard.items.length, 1);
 assert.equal(dashboard.items[0].merchant, 'shop-52');
 assert.equal(dashboard.items[0].currency, 'USD');
});
test('evidence-derived forfeiture rejects inconsistent previews and older review tokens before persistence', async t => {
 const {env, db} = fixture(t);
 const imported = {benefits: [benefit({provider: 'doordash', merchant: 'doordash', category: 'restaurant', entitlementType: 'promo_credit', totalValueCents: 2000, perOrderCapCents: 1000, maxRedemptions: 2})],
  evidence: [evidence('promo_redemption', 650, {subtotalCents: 650, cardChargedCents: 0})]};
 const reviewed = await preview(env, 'import', imported);
 assert.equal((await commit(env, reviewed.data, imported)).status, 200);
 const payload = {benefitId: 'ben-one', status: 'unverified', redeemedCents: 2000, observedAt: new Date(NOW).toISOString()};
 const proposed = await benefitsAPI(request('/preview', {action: 'confirm', payload, expectedVersion: 1}), env, OWNER, {now: () => NOW});
 assert.equal(proposed.status, 400); assert.equal((await proposed.json()).code, 'conflicting_confirmation');
 const reviewToken = await seal(env, {actorId: OWNER.id, action: 'confirm', digest: await digest(payload), version: 1, expiresAt: NOW + 600000}, `benefits:review:${OWNER.id}`);
 const older = await commit(env, {reviewToken}, payload);
 assert.equal(older.status, 400); assert.equal((await older.json()).code, 'conflicting_confirmation');
 assert.equal(db.prepare('SELECT version FROM benefits_state').get().version, 1);
 const valid = {...payload, redeemedCents: 650};
 const corrected = await preview(env, 'confirm', valid, 1);
 assert.equal((await commit(env, corrected.data, valid)).status, 200);
 const view = await (await benefitsAPI(request(), env, OWNER, {now: () => NOW})).json();
 assert.equal(view.items[0].redeemedValueCents, 650); assert.equal(view.items[0].unutilizedValueCents, 350);
 assert.equal(view.items[0].remainingValueCents, null);
 assert.equal(db.prepare('SELECT count(*) AS n FROM benefits_requests').get().n, 2);
});

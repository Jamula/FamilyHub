import test from 'node:test';
import assert from 'node:assert/strict';
import {createBenefitsAPI} from '../src/benefits/api.js';
import {api} from '../src/worker.js';
import {NOW, OWNER, snapshot} from './fixtures/benefits.mjs';

function request(path = '', body, headers = {}) {
 return new Request('https://hub.test/api/benefits' + path, {
  method: body === undefined ? 'GET' : 'POST',
  headers: {origin: 'https://hub.test', 'content-type': 'application/json', ...headers},
  body: body === undefined ? undefined : JSON.stringify(body)
 });
}
const handler = overrides => createBenefitsAPI({enabled: true, loadSnapshot: async () => snapshot(), now: () => NOW, ...overrides});

test('read-only API and Worker route default off and deny nonowners without reading sources', async () => {
 let calls = 0;
 const route = handler({loadSnapshot: async () => { calls++; return snapshot(); }});
 for (const user of [undefined, {id: OWNER.id, role: 'parent'}, {id: OWNER.id, role: 'child'}, {...OWNER, active: false}, {...OWNER, id: ''}]) {
  assert.equal((await route(request(), user)).status, 403);
 }
 assert.equal((await handler({enabled: false})(request(), OWNER)).status, 503);
 assert.equal((await api(request(), {}, OWNER)).status, 503);
 assert.equal((await api(request(), {BENEFITS_DASHBOARD_ENABLED: 'true'}, OWNER)).status, 503);
 assert.equal(calls, 0);
 assert.throws(() => createBenefitsAPI({enabled: 'true'}), /flag/);
 assert.throws(() => createBenefitsAPI({loadSnapshot: true}), /loader/);
 assert.throws(() => createBenefitsAPI({now: true}), /clock/);
});

test('trusted snapshot produces deduplicated owner-only values and preview without writes', async () => {
 const calls = [];
 const route = handler({loadSnapshot: async (actor, scope) => {
  calls.push({actor, scope});
  assert.ok(Object.isFrozen(actor) && Object.isFrozen(scope));
  const data = snapshot();
  data.benefits.push({...data.benefits[0], ownerId: 'other-owner', id: 'private-other'});
  return data;
 }});
 const response = await route(request(), OWNER);
 assert.equal(response.status, 200);
 assert.equal(response.headers.get('cache-control'), 'no-store');
 const view = await response.json();
 assert.equal(view.ownerId, OWNER.id);
 assert.equal(view.relevantBenefits.length, 1);
 assert.equal(view.summary.duplicateRecordsCollapsed, 1);
 assert.equal(view.summary.verifiedRemainingValueCents, 1500);
 assert.equal(view.excludedBenefits[0].relevance.reason, 'non_habit_no_unnecessary_spend');
 assert.equal(JSON.stringify(view).includes('private-other'), false);
 const preview = await (await route(request('/preview', {}), OWNER)).json();
 assert.equal(preview.previewOnly, true);
 assert.equal(preview.deliveryEnabled, false);
 assert.equal(preview.reminders.length, 1);
 assert.match(preview.reminders[0].message, /normal spending/);
 assert.deepEqual(calls.map(call => call.scope), [{ownerId: OWNER.id}, {ownerId: OWNER.id}]);
});

test('month-end preview includes exclusive midnight expiry without widening next-month eligibility', async t => {
 for (const {name, expiresAt, settings = {}, trigger} of [
  {name: 'last current-month millisecond', expiresAt: '2026-03-31T23:59:59.999Z', trigger: 'month_end'},
  {name: 'exclusive month-end midnight', expiresAt: '2026-04-01T00:00:00.000Z', trigger: 'month_end'},
  {name: 'one millisecond into next month', expiresAt: '2026-04-01T00:00:00.001Z'},
  {name: 'later next-month expiry', expiresAt: '2026-04-02T00:00:00.000Z'},
  {name: 'next-month expiry inside expiry lead', expiresAt: '2026-04-01T00:00:00.001Z',
   settings: {daysBeforeExpiry: 5}, trigger: 'expiry_window'},
  {name: 'exclusive midnight outside month-end lead', expiresAt: '2026-04-01T00:00:00.000Z',
   settings: {monthEndLeadDays: 1}}
 ]) await t.test(name, async () => {
  const data = snapshot();
  data.benefits = [{...data.benefits[0], expiresAt}];
  const route = handler({loadSnapshot: async () => data});
  const response = await route(request('/preview', {daysBeforeExpiry: 1, monthEndLeadDays: 5, ...settings}), OWNER);
  assert.equal(response.status, 200);
  const preview = await response.json();
  assert.equal(preview.generatedAt, new Date(NOW).toISOString());
  assert.equal(preview.previewOnly, true);
  assert.equal(preview.deliveryEnabled, false);
  assert.deepEqual(preview.reminders.map(reminder => ({
   expiresAt: reminder.expiresAt, trigger: reminder.trigger, remainingValueCents: reminder.remainingValueCents
  })), trigger ? [{expiresAt, trigger, remainingValueCents: 1500}] : []);
  assert.deepEqual(preview.skipped.map(item => item.reason), trigger ? [] : ['outside_reminder_window']);
 });
});

test('forged data, invalid settings, methods, origin, and oversized bodies fail before loading', async () => {
 let calls = 0;
 const route = handler({loadSnapshot: async () => { calls++; return snapshot(); }});
 for (const body of [
  null, [], {ownerId: 'other'}, {benefits: []}, {reconciliations: []}, {sources: []},
  {enabled: null}, {includeUnverified: 'true'}, {daysBeforeExpiry: 0}, {daysBeforeExpiry: 32},
  {monthEndLeadDays: 1.5}, {minRemainingValueCents: -1}, {minRemainingValueCents: '100'},
  JSON.parse('{"__proto__":{}}')
 ]) assert.equal((await route(request('/preview', body), OWNER)).status, 400);
 assert.equal((await route(request('?ownerId=other'), OWNER)).status, 400);
 assert.equal((await route(request('/preview'), OWNER)).status, 405);
 assert.equal((await route(request('', {}), OWNER)).status, 405);
 assert.equal((await route(request('/confirm', {}), OWNER)).status, 404);
 assert.equal((await route(request('/preview', {}, {origin: 'https://other.test'}), OWNER)).status, 403);
 assert.equal((await route(request('/preview', {}, {'content-type': 'text/plain'}), OWNER)).status, 415);
 assert.equal((await route(request('/preview', {}, {'content-length': '3000'}), OWNER)).status, 413);
 assert.equal((await route(request('/preview', {padding: 'x'.repeat(3000)}), OWNER)).status, 413);
 const invalid = new Request('https://hub.test/api/benefits/preview', {
  method: 'POST', headers: {origin: 'https://hub.test', 'content-type': 'application/json'}, body: '{'
 });
 assert.equal((await route(invalid, OWNER)).status, 400);
 assert.equal(calls, 0);
});

test('unavailable and malformed loader failures are explicit and sanitized, then recover', async () => {
 for (const loadSnapshot of [undefined, async () => { throw Error('PRIVATE_TOKEN'); }, async () => null, async () => ({}), async () => ({benefits: [{}]})]) {
  const response = await handler({loadSnapshot})(request(), OWNER);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('x-benefits-availability'), loadSnapshot === undefined ? 'not-connected' : null);
  const body = await response.json();
  assert.equal(body.ok, false);
  assert.doesNotMatch(body.error, /PRIVATE_TOKEN/);
 }
 let fail = true;
 const route = handler({loadSnapshot: async () => {
  if (fail) throw Error('offline');
  return snapshot();
 }});
 assert.equal((await route(request(), OWNER)).status, 503);
 fail = false;
 assert.equal((await route(request(), OWNER)).status, 200);
});

test('only disabled and disconnected benefits responses carry expected availability markers', async () => {
 for (const [options, availability, error] of [
  [{enabled: false}, 'disabled', 'Benefits dashboard is disabled. No sources were accessed.'],
  [{loadSnapshot: undefined}, 'not-connected', 'Benefit sources are not connected. Manual confirmation cannot yet be saved.']
 ]) {
  const route = handler(options);
  for (const req of [request(), request('/preview', {})]) {
   const response = await route(req, OWNER);
   assert.equal(response.status, 503);
   assert.equal(response.headers.get('cache-control'), 'no-store');
   assert.equal(response.headers.get('x-benefits-availability'), availability);
   assert.deepEqual(await response.json(), {ok: false, error});
  }
  const denied = await route(request(), {...OWNER, role: 'child'});
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get('x-benefits-availability'), null);
 }
 const invalid = await handler({loadSnapshot: undefined})(request('/preview', {}, {origin: 'https://other.test'}), OWNER);
 assert.equal(invalid.status, 403);
 assert.equal(invalid.headers.get('x-benefits-availability'), null);
 const success = await handler()(request(), OWNER);
 assert.equal(success.status, 200);
 assert.equal(success.headers.get('x-benefits-availability'), null);
});

test('interrupted preview body reports a read failure without touching sources', async () => {
 let called = false;
 const route = handler({loadSnapshot: async () => { called = true; return snapshot(); }});
 const body = new ReadableStream({start(controller) { controller.error(Error('Disconnected')); }});
 const interrupted = new Request('https://hub.test/api/benefits/preview', {
  method: 'POST', headers: {origin: 'https://hub.test', 'content-type': 'application/json'}, body, duplex: 'half'
 });
 const response = await route(interrupted, OWNER);
 assert.equal(response.status, 400);
 assert.match((await response.json()).error, /could not be read/);
 assert.equal(called, false);
});

test('stale and unsupported values are not actionable; expired and extra-spend benefits never get previews', async () => {
 const data = snapshot();
 data.sources[0].state = 'unsupported';
 data.benefits.push({...data.benefits[0], id: 'expired', promotionTermsKey: 'expired', expiresAt: '2026-03-20T00:00:00.000Z'});
 data.benefits.push({...data.benefits[0], id: 'extra-spend', promotionTermsKey: 'extra-spend', minimumSpendCents: 10000});
 const route = handler({loadSnapshot: async () => data});
 const view = await (await route(request(), OWNER)).json();
 assert.equal(view.summary.verifiedRemainingValueCents, 0);
 assert.equal(view.summary.actionableRemainingValueCents, 0);
 assert.ok(view.relevantBenefits.every(b => b.status === 'unverified'));
 assert.ok(view.excludedBenefits.some(b => b.relevance.reason === 'requires_extra_spend'));
 assert.equal((await (await route(request('/preview', {}), OWNER)).json()).reminders.length, 0);
 const preview = await (await route(request('/preview', {includeUnverified: true}), OWNER)).json();
 assert.equal(preview.reminders.length, 1);
 assert.equal(preview.reminders[0].manualCheckOnly, true);
 assert.match(preview.reminders[0].message, /confirm before assuming unused/);
 const disabled = await (await route(request('/preview', {enabled: false}), OWNER)).json();
 assert.equal(disabled.enabled, false);
 assert.equal(disabled.reminders.length, 0);
});

test('simultaneous requests have isolated snapshots and preserve partial redemption accounting', async () => {
 const route = handler({loadSnapshot: async actor => {
  const data = snapshot();
  data.benefits = [{...data.benefits[0], ownerId: actor.id}];
  data.reconciliations = [{
   benefitId: 'synthetic-benefit', sourceId: 'synthetic',
   redeemedCents: 500, authoritative: true, status: 'verified_unused'
  }];
  return data;
 }});
 const results = await Promise.all([OWNER, {...OWNER, id: 'synthetic-second'}].map(async user =>
  (await route(request(), user)).json()));
 assert.deepEqual(results.map(view => view.ownerId), [OWNER.id, 'synthetic-second']);
 assert.ok(results.every(view => view.relevantBenefits[0].remainingValueCents === 1000));
 assert.ok(results.every(view => view.relevantBenefits[0].redeemedValueCents === 500));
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

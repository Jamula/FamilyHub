import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPair, exportJWK, SignJWT} from 'jose';
import worker, {api, deliverScheduled, auditIdentity} from '../src/worker.js';
import {fixture, benefit, NOW, OWNER} from './benefits-fixtures.js';
import {emptyState, normalizeImport, normalizeProfile, applyConfirmation} from '../src/benefits/composition.js';

test('merged Worker preserves independent benefits and parking routes before shared-room handling', async () => {
 const env = {get DB() { throw Error('storage must not be accessed'); }};
 const benefits = await api(new Request('https://hub.test/api/benefits/private'), env, OWNER, {});
 assert.equal(benefits.status, 503); assert.equal((await benefits.json()).code, 'benefits_disabled');
 const readonly = await api(new Request('https://hub.test/api/benefits'), env, OWNER, {});
 assert.equal(readonly.status, 503); assert.equal(readonly.headers.get('x-benefits-availability'), 'disabled');
 const parking = await api(new Request('https://hub.test/api/parking/config'), env, OWNER, {});
 assert.equal(parking.status, 403); assert.equal((await parking.json()).error, 'Verified owner identity required.');
});

test('production Worker enforces Access and owner policy before benefits APIs and static page', async t => {
 const {env, db} = fixture(t);
 const {publicKey, privateKey} = await generateKeyPair('RS256'), jwk = await exportJWK(publicKey);
 jwk.kid = 'benefits-test-key';
 const issuer = 'https://benefits-tests.cloudflareaccess.com', audience = 'synthetic-audience';
 let assetReads = 0;
 Object.assign(env, {ACCESS_TEAM_DOMAIN: issuer, ACCESS_AUD: audience, MEMBER_ALIASES: JSON.stringify({'owner@example.test': 'cyrus', 'parent@example.test': 'anhaita', 'child@example.test': 'iyanah'}), ASSETS: {fetch: async () => { assetReads++; return new Response('Synthetic benefits page'); }}});
 const originalFetch = globalThis.fetch;
 globalThis.fetch = async url => { assert.equal(String(url), issuer + '/cdn-cgi/access/certs'); return Response.json({keys: [jwk]}); };
 t.after(() => { globalThis.fetch = originalFetch; });
 const sign = email => new SignJWT({email}).setProtectedHeader({alg: 'RS256', kid: jwk.kid}).setIssuer(issuer).setAudience(audience).setIssuedAt().setExpirationTime('5m').sign(privateKey);
 for (const path of ['/benefits.html', '/benefits', '/benefits/', '/benefits%2ehtml', '/benefits.html/', '/api/benefits/private', '/api/benefits/private/notices']) {
  assert.equal((await worker.fetch(new Request('https://hub.test' + path), env)).status, 401);
  for (const email of ['parent@example.test', 'child@example.test']) {
   const response = await worker.fetch(new Request('https://hub.test' + path, {headers: {'Cf-Access-Jwt-Assertion': await sign(email)}}), env);
   assert.equal(response.status, 403, path);
  }
  const request = new Request('https://hub.test' + path, {headers: {'Cf-Access-Jwt-Assertion': await sign('owner@example.test')}});
  assert.equal((await worker.fetch(request, {...env, BENEFITS_ENABLED: 'false'})).status, 503);
  const response = await worker.fetch(request, env); assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
 }
 const beforeInvalid = assetReads;
 for (const path of ['/%zz', '/api/%E0%A4%A', '/guide%', '/benefits%ZZ.html']) {
  for (const email of ['owner@example.test', 'parent@example.test']) {
   const response = await worker.fetch(new Request('https://hub.test' + path, {headers: {'Cf-Access-Jwt-Assertion': await sign(email)}}), env);
   assert.equal(response.status, 400, path); assert.equal((await response.json()).code, 'invalid_path');
   assert.equal(response.headers.get('cache-control'), 'no-store');
  }
 }
 assert.equal(assetReads, beforeInvalid);
 assert.equal(db.prepare('SELECT count(*) AS n FROM benefits_state').get().n, 0);
});
test('benefits scheduler failure cannot suppress existing scheduled work or leak errors', async t => {
 const seen = [];
 const logs = [];
 t.mock.method(console, 'error', message => logs.push(message));
 const env = {BENEFITS_ENABLED: 'true', DB: {prepare(query) { seen.push(query); if (query.startsWith('SELECT owner_id FROM benefits_state')) throw Error('private-detail'); return {bind() { return {}; }, all: async () => ({results: []})}; }, batch: async () => []}};
 await assert.rejects(deliverScheduled(env), {message: 'Benefits reminder scheduling failed'});
 assert.equal(seen.some(q => q.startsWith('INSERT OR IGNORE INTO notifications')), true);
 assert.equal(seen.some(q => q.startsWith('SELECT owner_id FROM benefits_state')), true);
 assert.deepEqual(logs, ['{"event":"benefits_reminder_failed"}']);
});
test('both scheduling failures preserve every original shared thrown value and still attempt private planning', async t => {
 t.mock.method(console, 'error', () => {});
 for (const phase of ['delivery', 'publishing']) {
 for (const failure of [Error('synthetic shared failure'), undefined, null, false, 0, '']) {
  let privateAttempted = false;
  const env = {BENEFITS_ENABLED: 'true', PUSH_VAPID_JWK: 'synthetic-not-used', DB: {
   prepare(query) {
    if (query.startsWith('SELECT owner_id FROM benefits_state')) { privateAttempted = true; throw Error('private-detail'); }
    if (phase === 'publishing' && query.startsWith('SELECT d.id')) throw failure;
    return {bind() { return {}; }};
   },
   async batch() { if (phase === 'delivery') throw failure; return []; }
  }};
  await deliverScheduled(env).then(() => assert.fail('shared failure must reject'), error => assert.equal(error, failure));
  assert.equal(privateAttempted, true);
 }
 }
});
test('production scheduled instrumentation records a safe diagnostic for private scheduling failure', async t => {
 const logs = [], batches = [], waits = [];
 t.mock.method(console, 'error', message => logs.push(message));
 const env = {BENEFITS_ENABLED: 'true', TELEMETRY_ENABLED: 'true', DB: {
  prepare(sql) {
   if (sql.startsWith('SELECT owner_id FROM benefits_state')) throw Error('synthetic-private-storage-detail');
   return {bind(...args) { return {sql, args}; }};
  },
  async batch(statements) { batches.push(statements); return []; }
 }};
 await worker.scheduled({}, env, {waitUntil(promise) { waits.push(promise); }});
 assert.equal(waits.length, 1);
 await assert.rejects(waits[0], /^Error: Scheduled Hub job failed\. Reference: [a-f0-9-]+$/);
 assert.equal(batches.length, 2);
 const diagnostic = batches[1].find(s => s.sql.startsWith('INSERT OR IGNORE INTO diagnostics'));
 assert.ok(diagnostic);
 assert.equal(diagnostic.args[2], 'job/reminders-and-push');
 assert.equal(diagnostic.args[3], 'SCHEDULED');
 assert.equal(diagnostic.args[4], 503);
 assert.equal(diagnostic.args[6], 'scheduled_error');
 assert.deepEqual(logs, ['{"event":"benefits_reminder_failed"}']);
 assert.doesNotMatch(JSON.stringify({logs, batches}), /synthetic-private-storage-detail/);
});
test('benefits mutations record only existing identity provenance before processing', async () => {
 const calls = [], env = {DB: {prepare(sql) { return {bind(...args) { calls.push({sql, args}); return {run: async () => ({success: true})}; }}; }}};
 for (const path of ['/api/benefits/private/preview', '/api/benefits/private/commit', '/api/benefits/private/notices/acknowledge']) {
  await auditIdentity(new Request('https://hub.test' + path, {method: 'POST', headers: {origin: 'https://hub.test'}, body: '{"private":"must-not-be-audited"}'}), env, {...OWNER, signInEmail: 'owner@example.test'});
 }
 assert.equal(calls.length, 3);
 assert.doesNotMatch(JSON.stringify(calls), /must-not-be-audited/);
 assert.deepEqual(calls.map(c => c.args[3]), ['/api/benefits/private/preview', '/api/benefits/private/commit', '/api/benefits/private/notices/acknowledge']);
});
test('shared scheduling failure still produces eligible private notices and preserves the original error', async t => {
 const {env, store} = fixture(t);
 let state = {...emptyState(), dataset: normalizeImport({benefits: [benefit()]}, NOW), profile: normalizeProfile({subscriptions: ['streamco']})};
 state.settings.enabled = true;
 state = applyConfirmation(state, {benefitId: 'ben-one', status: 'verified_unused', redeemedCents: 0, observedAt: new Date(NOW).toISOString()}, NOW);
 await store.save(OWNER.id, 0, state, 'setup-request', 'setup');
 const failure = Error('synthetic shared delivery failure');
 const healthy = env.DB;
 env.DB = {...healthy, async batch() { throw failure; }};
 await assert.rejects(deliverScheduled(env, {now: () => NOW}), error => error === failure);
 assert.equal((await store.notices(OWNER.id)).length, 1);
});

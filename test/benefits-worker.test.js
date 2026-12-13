import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPair, exportJWK, SignJWT} from 'jose';
import worker, {deliverScheduled} from '../src/worker.js';
import {fixture} from './benefits-fixtures.js';

test('production Worker enforces Access and owner policy before benefits APIs and static page', async t => {
 const {env, db} = fixture(t);
 const {publicKey, privateKey} = await generateKeyPair('RS256'), jwk = await exportJWK(publicKey);
 jwk.kid = 'benefits-test-key';
 const issuer = 'https://benefits-tests.cloudflareaccess.com', audience = 'synthetic-audience';
 Object.assign(env, {ACCESS_TEAM_DOMAIN: issuer, ACCESS_AUD: audience, MEMBER_ALIASES: JSON.stringify({'owner@example.test': 'cyrus', 'parent@example.test': 'anhaita', 'child@example.test': 'iyanah'}), ASSETS: {fetch: async () => new Response('Synthetic benefits page')}});
 const originalFetch = globalThis.fetch;
 globalThis.fetch = async url => { assert.equal(String(url), issuer + '/cdn-cgi/access/certs'); return Response.json({keys: [jwk]}); };
 t.after(() => { globalThis.fetch = originalFetch; });
 const sign = email => new SignJWT({email}).setProtectedHeader({alg: 'RS256', kid: jwk.kid}).setIssuer(issuer).setAudience(audience).setIssuedAt().setExpirationTime('5m').sign(privateKey);
 for (const path of ['/benefits.html', '/benefits', '/benefits/', '/benefits%2ehtml', '/benefits.html/', '/api/benefits', '/api/benefits/notices']) {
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
 assert.equal(db.prepare('SELECT count(*) AS n FROM benefits_state').get().n, 0);
});
test('benefits scheduler failure cannot suppress existing scheduled work or leak errors', async () => {
 const seen = [];
 const env = {BENEFITS_ENABLED: 'true', DB: {prepare(query) { seen.push(query); if (query.startsWith('SELECT owner_id FROM benefits_state')) throw Error('private-detail'); return {bind() { return {}; }, all: async () => ({results: []})}; }, batch: async () => []}};
 await deliverScheduled(env);
 assert.equal(seen.some(q => q.startsWith('INSERT OR IGNORE INTO notifications')), true);
 assert.equal(seen.some(q => q.startsWith('SELECT owner_id FROM benefits_state')), true);
});

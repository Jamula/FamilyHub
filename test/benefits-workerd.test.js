import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, writeFile, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {unstable_dev} from 'wrangler';
import {benefit, evidence, NOW} from './benefits-fixtures.js';

test('real local workerd/D1 supports atomic reviewed intake, confirmation, reminders and replay', {timeout: 60000}, async t => {
 const dir = await mkdtemp(join(tmpdir(), 'benefits-workerd-'));
 let runtime;
 t.after(async () => { try { await runtime?.stop(); } finally { await rm(dir, {recursive: true, force: true}); } });
 const schema = await readFile(new URL('../migrations/0011_benefits.sql', import.meta.url), 'utf8');
 const api = fileURLToPath(new URL('../src/benefits/private-api.js', import.meta.url));
 const reminders = fileURLToPath(new URL('../src/benefits/reminders.js', import.meta.url));
 const entry = join(dir, 'worker.mjs'), config = join(dir, 'wrangler.json');
 await writeFile(entry, `import {benefitsAPI} from ${JSON.stringify(api)};
 import {deliverPrivateBenefitsReminders} from ${JSON.stringify(reminders)};
 export default {async fetch(request,env){
  const path=new URL(request.url).pathname;
  if(path==='/test-schema'){await env.DB.batch(${JSON.stringify(schema.replace(/^--.*$/gm, '').split(';').map(sql => sql.trim()).filter(Boolean))}.map(sql=>env.DB.prepare(sql)));return Response.json({ok:true});}
  if(path==='/test-tick')return Response.json(await deliverPrivateBenefitsReminders(env,{now:()=>${NOW}}));
  return benefitsAPI(request,env,{id:'synthetic-owner',role:'owner'},{now:()=>${NOW}});
 }};`);
 // No production configuration, identities, secrets, or remote bindings enter this fixture.
 await writeFile(config, JSON.stringify({name: 'benefits-local-test', main: entry, compatibility_date: '2026-10-23', send_metrics: false, vars: {BENEFITS_ENABLED: 'true', GOOGLE_VAULT_KEY: btoa('z'.repeat(32))}, d1_databases: [{binding: 'DB', database_name: 'synthetic-benefits', database_id: '00000000-0000-0000-0000-000000000001'}]}));
 runtime = await unstable_dev(entry, {config, envFiles: [], ip: '127.0.0.1', port: 0, inspectorPort: 0, local: true, persist: false, logLevel: 'error', experimental: {disableExperimentalWarning: true, disableDevRegistry: true, showInteractiveDevSession: false, forceLocal: true, watch: false}});
 const origin = `http://${runtime.address}:${runtime.port}`;
 const send = async (path, body) => {
  const response = await fetch(origin + path, body === undefined ? {} : {method: 'POST', headers: {origin, 'content-type': 'application/json'}, body: JSON.stringify(body)});
  return {status: response.status, data: await response.json()};
 };
 assert.equal((await send('/test-schema')).status, 200);
 assert.equal((await send('/api/benefits/private')).data.version, 0);
 const change = async (action, payload, version, requestId = crypto.randomUUID()) => {
  const preview = await send('/api/benefits/private/preview', {action, payload, expectedVersion: version});
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  const body = {reviewToken: preview.data.reviewToken, payload, requestId, confirmExactAction: true};
  const result = await send('/api/benefits/private/commit', body);
  assert.equal(result.status, 200, JSON.stringify(result.data));
  return body;
 };
 const imported = await change('import', {benefits: [benefit()], evidence: [evidence('posted_charge', 1500), evidence('posted_credit', 500)]}, 0);
 await change('confirm', {benefitId: 'ben-one', status: 'verified_unused', redeemedCents: 500, observedAt: new Date(NOW).toISOString()}, 1);
 await change('settings', {profile: {subscriptions: ['streamco']}, reminders: {enabled: true, timeZone: 'America/Los_Angeles'}}, 2);
 const view = (await send('/api/benefits/private')).data;
 assert.equal(view.items[0].remainingValueCents, 1000); assert.equal(view.totalsByCurrency.USD.redeemedCents, 500);
 assert.equal((await send('/test-tick')).data.inserted, 1);
 assert.equal((await send('/test-tick')).data.inserted, 0);
 const notices = (await send('/api/benefits/private/notices')).data.notices;
 assert.equal(notices.length, 1); assert.doesNotMatch(notices[0].message, /streamco|1500|membership/);
 assert.equal((await send('/api/benefits/private/commit', imported)).data.replayed, true);
 assert.equal((await send('/api/benefits/private')).data.version, 3);
});

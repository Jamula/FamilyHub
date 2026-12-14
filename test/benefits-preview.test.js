import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';

test('loopback harness serves synthetic UI and real read-only API without production bindings', {timeout: 15000}, async t => {
 const child = spawn(process.execPath, [fileURLToPath(new URL('../scripts/preview-benefits.mjs', import.meta.url))], {stdio: ['ignore', 'pipe', 'pipe']});
 t.after(async () => {
  if (child.pid && child.exitCode === null && child.signalCode === null) {
   const exited = once(child, 'exit');
   child.kill();
   await exited;
  }
 });
 const [chunk] = await Promise.race([
  once(child.stdout, 'data'),
  once(child, 'exit').then(([code, signal]) => {
   throw new Error(`Preview harness exited before startup (code ${code}, signal ${signal})`);
  })
 ]);
 const url = String(chunk).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
 assert.ok(url, 'harness listens on loopback with a generated port');
 const html = await (await fetch(url)).text();
 assert.match(html, /Synthetic local benefits preview/);
 assert.doesNotMatch(html, /gmail|wrangler|ACCESS_AUD/);
 for (const path of ['/benefits.js', '/style.css']) assert.equal((await fetch(url + path)).status, 200);
 const me = await (await fetch(url + '/api/me')).json();
 assert.equal(me.id, 'synthetic-owner');
 const view = await (await fetch(url + '/api/benefits')).json();
 assert.equal(view.relevantBenefits[0].remainingValueCents, 1500);
 const preview = await (await fetch(url + '/api/benefits/preview', {
  method: 'POST', headers: {origin: url, 'content-type': 'application/json'}, body: '{}'
 })).json();
 assert.equal(preview.previewOnly, true);
 assert.equal(preview.deliveryEnabled, false);
 assert.equal((await fetch(url + '/api/benefits/write', {method: 'POST', body: '{}'})).status, 404);
 assert.equal((await fetch(url + '/api/benefits/preview', {method: 'POST', body: 'x'.repeat(3000)})).status, 413);
});

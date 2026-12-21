import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {createPreviewServer, startPreviewServer} from '../scripts/preview-benefits.mjs';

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

test('in-process preview isolates static reads, rejects oversized bodies, and reports read failures', async () => {
 let failCss = false;
 const server = startPreviewServer(createPreviewServer({readFile: async url => {
  if (failCss && String(url).endsWith('style.css')) throw new Error('synthetic css read failure');
  return readFile(url);
 }}));
 await once(server, 'listening');
 const base = 'http://127.0.0.1:' + server.address().port;
 try {
  const html = await fetch(base + '/');
  assert.equal(html.headers.get('content-type'), 'text/html');
  assert.equal(html.headers.get('cache-control'), 'no-store');
  assert.match(await html.text(), /Synthetic local benefits preview/);
  assert.doesNotMatch(await (await fetch(base + '/')).text(), /gmail|wrangler|ACCESS_AUD/);
  const script = await fetch(base + '/benefits.js');
  assert.equal(script.headers.get('content-type'), 'text/javascript');
  assert.equal((await script.text()).includes('startBenefitsDashboard'), true);
  const css = await fetch(base + '/style.css');
  assert.equal(css.headers.get('content-type'), 'text/css');
  assert.ok((await css.text()).length > 0);
  const me = await (await fetch(base + '/api/me')).json();
  assert.equal(me.id, 'synthetic-owner');
  const preview = await (await fetch(base + '/api/benefits/preview', {method: 'POST', headers: {origin: base, 'content-type': 'application/json'}, body: '{}'})).json();
  assert.equal(preview.previewOnly, true);
  assert.equal(preview.deliveryEnabled, false);
  assert.equal((await fetch(base + '/api/benefits/write', {method: 'POST', body: '{}'})).status, 404);
  assert.equal((await fetch(base + '/api/benefits/preview', {method: 'POST', body: 'x'.repeat(3000)})).status, 413);
  failCss = true;
  const failed = await fetch(base + '/style.css');
  assert.equal(failed.status, 500);
  assert.equal(await failed.text(), 'Synthetic preview failed');
  assert.equal((await fetch(base + '/benefits.js')).status, 200);
  const [left, right] = await Promise.all([fetch(base + '/api/me'), fetch(base + '/benefits.js')]);
  assert.equal(left.status, 200);
  assert.equal(right.status, 200);
 } finally {
  server.close();
  await once(server, 'close');
 }
});

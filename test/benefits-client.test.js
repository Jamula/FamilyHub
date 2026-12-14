import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {createBenefitsAPI} from '../src/benefits/api.js';
import {NOW, OWNER, snapshot} from './fixtures/benefits.mjs';

const source = await readFile(new URL('../public/benefits.js', import.meta.url), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
async function client({user = OWNER, loadSnapshot = async () => snapshot(), enabled = true, host = true,
 visibilityState = 'visible', hostHidden = false, intercept: initialIntercept} = {}) {
 const elements = {}, events = [], listeners = {}, calls = [];
 let intercept = initialIntercept, currentUser = user;
 class Element {
  constructor(tag) { this.tag = tag; this.children = []; this._text = ''; this.value = ''; this.hidden = false; this.isConnected = true; }
  set id(id) { elements[id] = this; this._id = id; }
  get id() { return this._id; }
  set textContent(text) { this._text = String(text); this.children = []; }
  get textContent() { return this._text + this.children.map(child => child.textContent).join(' '); }
  append(...children) { this.children.push(...children); }
  prepend(...children) { this.children.unshift(...children); }
  replaceChildren(...children) { this._text = ''; this.children = children; }
  setAttribute(key, value) { this[key] = value; }
  addEventListener(name, listener) { (this.listeners ??= {})[name] = listener; }
  async click() { this.onclick?.(); return this.listeners?.click?.(); }
 }
 if (host) { const node = new Element('section'); node.id = 'view-advanced'; node.hidden = hostHidden; }
 const advanced = new Element('button');
 advanced.id = 'benefits-test-advanced';
 advanced.onclick = () => { if (currentUser.role === 'owner' && host) elements['view-advanced'].hidden = false; };
 const route = createBenefitsAPI({enabled, loadSnapshot, now: () => NOW});
 const document = {
  visibilityState, getElementById: id => elements[id],
  createElement: tag => new Element(tag),
  querySelectorAll: () => [advanced],
  addEventListener(name, listener) { (listeners[name] ??= []).push(listener); },
  dispatchEvent(event) { events.push(event); for (const listener of listeners[event.type] ?? []) listener(event); }
 };
 const sandbox = {
  document, Event, fetch: async (path, options) => {
   calls.push({path, options});
   const custom = await intercept?.(path, options);
   if (custom) return custom;
   if (path === '/api/me') return Response.json(currentUser);
   return route(new Request('https://hub.test' + path, {
    ...options, headers: {origin: 'https://hub.test', ...options.headers}
   }), currentUser);
  }
 };
 vm.runInNewContext(source.replace(/\nstartBenefitsDashboard\(\);\s*$/, '\nglobalThis.ui = startBenefitsDashboard();'), sandbox, {
  filename: fileURLToPath(new URL('../public/benefits.js', import.meta.url))
 });
 const settle = async () => { for (let i = 0; i < 15; i++) await tick(); };
 await settle();
 return {elements, calls, events, document, ui: sandbox.ui, settle,
  intercept: fn => { intercept = fn; }, user: next => { currentUser = next; }};
}

test('owner renders real domain values safely, shows evidence and exclusions, and makes no writes', async () => {
 const data = snapshot();
 data.benefits[0].title = '<img src=x onerror=alert(1)>';
 const c = await client({loadSnapshot: async () => data});
 assert.equal(c.elements['benefits-dashboard'].hidden, false);
 const text = c.elements['benefits-content'].textContent;
 assert.match(text, /Verified remaining: \$15.00/);
 assert.match(text, /<img src=x onerror=alert\(1\)>/);
 assert.match(text, /Synthetic evidence only/);
 assert.match(text, /Excluded benefits \(1\)/);
 assert.match(text, /non_habit_no_unnecessary_spend/);
 assert.match(text, /manual_only \(disabled here\)/);
 assert.match(text, /Last synced/);
 assert.equal(c.elements['benefits-dashboard']['data-html2canvas-ignore'], 'true');
 assert.ok(c.calls.every(call => call.options.cache === 'no-store' && call.options.redirect === 'manual'));
 assert.equal(c.calls.some(call => call.options.method === 'POST'), false);
});

test('preview uses validated settings only, explicitly reports no delivery, and supports empty results', async () => {
 const c = await client();
 const dashboard = c.elements['benefits-content'].textContent;
 await c.ui.preview();
 assert.equal(c.elements['benefits-content'].textContent, dashboard);
 assert.match(c.elements['benefits-status'].textContent, /No reminder was scheduled or delivered/);
 assert.match(c.elements['benefits-previews'].textContent, /normal spending/);
 assert.deepEqual(Object.keys(JSON.parse(c.calls.findLast(call => call.options.body).options.body)).sort(),
  ['daysBeforeExpiry', 'enabled', 'includeUnverified', 'minRemainingValueCents', 'monthEndLeadDays']);
 c.elements['benefits-enabled'].checked = false;
 await c.elements['benefits-preview-form'].onsubmit({preventDefault() {}});
 assert.equal(c.elements['benefits-content'].textContent, dashboard);
 assert.match(c.elements['benefits-previews'].textContent, /No reminders match/);
 c.elements['benefits-daysBeforeExpiry'].value = '';
 await c.ui.preview();
 assert.match(c.elements['benefits-status'].textContent, /Invalid reminder settings/);
 assert.equal(c.elements['benefits-previews'].textContent, '');
 assert.equal(c.elements['benefits-content'].textContent, '');
});

test('disabled and failed sources are explicit, retry recovers, and no prior data survives failures', async () => {
 const disabled = await client({enabled: false});
 assert.match(disabled.elements['benefits-status'].textContent, /disabled/);
 let fail = false;
 const c = await client({loadSnapshot: async () => { if (fail) throw Error('PRIVATE_ERROR'); return snapshot(); }});
 fail = true;
 await c.ui.refresh();
 assert.equal(c.elements['benefits-content'].textContent, '');
 assert.match(c.elements['benefits-status'].textContent, /temporarily unavailable/);
 assert.doesNotMatch(c.elements['benefits-status'].textContent, /PRIVATE_ERROR/);
 fail = false;
 await c.ui.refresh();
 assert.match(c.elements['benefits-content'].textContent, /Verified remaining/);
 c.intercept(path => { if (path === '/api/benefits') throw Error('Network unavailable'); });
 await c.ui.refresh();
 assert.match(c.elements['benefits-status'].textContent, /Network unavailable/);
 assert.equal(c.elements['benefits-content'].textContent, '');
});

test('nonowner never requests financial data; missing host performs no requests', async () => {
 for (const role of ['parent', 'child']) {
  const c = await client({user: {...OWNER, role}});
  assert.equal(c.elements['benefits-dashboard'].hidden, true);
  assert.ok(c.calls.every(call => call.path === '/api/me'));
 }
 const c = await client({host: false});
 assert.equal(c.ui, undefined);
 assert.equal(c.calls.length, 0);
});

test('identity change during a response clears private data and locks every subsequent request', async () => {
 const c = await client();
 c.intercept(path => {
  if (path === '/api/benefits') c.user({...OWNER, id: 'other-owner'});
 });
 await c.ui.refresh();
 assert.equal(c.elements['benefits-dashboard'].hidden, true);
 assert.equal(c.elements['benefits-dashboard'].textContent, '');
 assert.ok(c.events.some(event => event.type === 'hub-session-locked'));
 const count = c.calls.length;
 await c.ui.preview();
 await c.ui.refresh();
 assert.equal(c.calls.length, count);
});

test('denial, login HTML, and redirected responses lock the panel; shared lock events clear it', async () => {
 for (const response of [
  Response.json({error: 'expired'}, {status: 401}),
  Response.json({error: 'denied'}, {status: 403}),
  new Response('login', {headers: {'content-type': 'text/html'}}),
  new Response(null, {status: 302})
 ]) {
  const c = await client();
  c.intercept(() => response);
  await c.ui.refresh();
  assert.equal(c.elements['benefits-dashboard'].hidden, true);
  assert.equal(c.elements['benefits-dashboard'].textContent, '');
 }
 const c = await client();
 c.document.dispatchEvent(new Event('hub-session-locked'));
 const count = c.calls.length;
 await c.ui.refresh();
 assert.equal(c.calls.length, count);
 assert.equal(c.elements['benefits-dashboard'].textContent, '');
});

test('late refresh cannot replace newer data, and visibility refresh clears stale private content', async () => {
 const c = await client();
 let resolve;
 const delayed = new Promise(done => { resolve = done; });
 let first = true;
 c.intercept(path => {
  if (path === '/api/benefits' && first) { first = false; return delayed; }
 });
 const older = c.ui.refresh();
 await tick();
 const newer = c.ui.refresh();
 await newer;
 resolve(Response.json({ok: false, error: 'OLD_RESPONSE'}, {status: 503}));
 await older;
 assert.doesNotMatch(c.elements['benefits-status'].textContent, /OLD_RESPONSE/);
 assert.match(c.elements['benefits-content'].textContent, /Verified remaining/);
 c.user({...OWNER, role: 'parent'});
 c.document.dispatchEvent(new Event('visibilitychange'));
 await c.settle();
 assert.equal(c.elements['benefits-dashboard'].textContent, '');
});

test('superseded authentication responses cannot lock a successful newer refresh', async () => {
 for (const response of [
  Response.json({error: 'expired'}, {status: 401}),
  Response.json({error: 'denied'}, {status: 403}),
  new Response(null, {status: 302}),
  {type: 'opaqueredirect'},
  {redirected: true},
  new Response('login', {headers: {'content-type': 'text/html'}})
 ]) {
  const c = await client();
  const delayed = Promise.withResolvers(), started = Promise.withResolvers();
  let first = true;
  c.intercept(path => {
   if (path === '/api/benefits' && first) {
    first = false;
    started.resolve();
    return delayed.promise;
   }
  });
  const older = c.ui.refresh();
  await started.promise;
  await c.ui.refresh();
  const requests = c.calls.length;
  delayed.resolve(response);
  await older;
  assert.equal(c.events.some(event => event.type === 'hub-session-locked'), false);
  assert.equal(c.elements['benefits-dashboard'].hidden, false);
  assert.match(c.elements['benefits-content'].textContent, /Verified remaining: \$15.00/);
  assert.equal(c.calls.length, requests);
 }
});

test('current denial clears balances and locks immediately without waiting for body cancellation', async () => {
 for (const rejects of [false, true]) {
  const c = await client();
  await c.ui.preview();
  const cancelled = Promise.withResolvers(), started = Promise.withResolvers();
  c.intercept(path => {
   if (path === '/api/benefits/preview') {
    return {status: 401, body: {cancel() { started.resolve(); return cancelled.promise; }}};
   }
  });
  const pending = c.ui.preview();
  await started.promise;
  assert.equal(c.elements['benefits-dashboard'].hidden, true);
  assert.equal(c.elements['benefits-content'].textContent, '');
  assert.equal(c.elements['benefits-previews'].textContent, '');
  assert.equal(c.elements['benefits-dashboard'].textContent, '');
  assert.equal(c.events.filter(event => event.type === 'hub-session-locked').length, 1);
  const requests = c.calls.length;
  await c.ui.refresh();
  await pending;
  assert.equal(c.calls.length, requests);
  if (rejects) cancelled.reject(Error('Cancellation unavailable'));
  else cancelled.resolve();
  await c.settle();
 }
 const c = await client();
 c.intercept(() => ({status: 403, body: {cancel: async () => { throw Error('Cancellation unavailable'); }}}));
 await c.ui.refresh();
 assert.equal(c.elements['benefits-dashboard'].hidden, true);
 assert.equal(c.elements['benefits-dashboard'].textContent, '');
 assert.equal(c.events.filter(event => event.type === 'hub-session-locked').length, 1);
});

test('a backgrounded denial cannot lock the session and foregrounding can reload', async () => {
 const c = await client();
 const delayed = Promise.withResolvers(), started = Promise.withResolvers();
 c.intercept(path => {
  if (path === '/api/benefits/preview') { started.resolve(); return delayed.promise; }
 });
 const pending = c.ui.preview();
 await started.promise;
 c.document.visibilityState = 'hidden';
 c.document.dispatchEvent(new Event('visibilitychange'));
 delayed.resolve(Response.json({error: 'expired'}, {status: 401}));
 await pending;
 assert.equal(c.elements['benefits-content'].textContent, '');
 assert.equal(c.events.some(event => event.type === 'hub-session-locked'), false);
 c.intercept(null);
 c.document.visibilityState = 'visible';
 c.document.dispatchEvent(new Event('visibilitychange'));
 await c.settle();
 assert.match(c.elements['benefits-content'].textContent, /Verified remaining/);
});

test('previews cannot supersede initial or refreshed dashboard loads, including failed-load recovery', async () => {
 const initial = Promise.withResolvers();
 const c = await client({loadSnapshot: () => initial.promise});
 const submit = c.elements['benefits-preview-form'].children.at(-1);
 assert.equal(submit.disabled, true);
 const requests = c.calls.length;
 await c.ui.preview();
 c.elements['benefits-daysBeforeExpiry'].value = '4';
 c.elements['benefits-preview-form'].oninput();
 assert.equal(c.calls.length, requests);
 initial.resolve(snapshot());
 await c.settle();
 assert.match(c.elements['benefits-content'].textContent, /Verified remaining/);
 assert.equal(submit.disabled, false);

 const refreshed = Promise.withResolvers(), started = Promise.withResolvers();
 c.intercept(path => {
  if (path === '/api/benefits') { started.resolve(); return refreshed.promise; }
 });
 const loading = c.ui.refresh();
 await started.promise;
 const refreshRequests = c.calls.length;
 assert.equal(submit.disabled, true);
 await c.elements['benefits-preview-form'].onsubmit({preventDefault() {}});
 assert.equal(c.calls.length, refreshRequests);
 refreshed.resolve(Response.json({error: 'Snapshot unavailable'}, {status: 503}));
 await loading;
 assert.equal(submit.disabled, true);
 await c.ui.preview();
 assert.match(c.elements['benefits-status'].textContent, /Snapshot unavailable/);
 c.intercept(null);
 await c.ui.refresh();
 assert.equal(submit.disabled, false);
 assert.match(c.elements['benefits-content'].textContent, /Verified remaining/);
 await c.ui.preview();
 assert.match(c.elements['benefits-previews'].textContent, /normal spending/);
});

test('settings edits clear prior previews and discard in-flight results without losing balances', async () => {
 const c = await client();
 c.elements['benefits-includeUnverified'].checked = true;
 await c.ui.preview();
 assert.notEqual(c.elements['benefits-previews'].textContent, '');
 const dashboard = c.elements['benefits-content'].textContent;
 c.elements['benefits-includeUnverified'].checked = false;
 c.elements['benefits-preview-form'].onchange();
 assert.equal(c.elements['benefits-previews'].textContent, '');
 for (const stage of ['/api/me', '/api/benefits/preview']) {
  const delayed = Promise.withResolvers(), started = Promise.withResolvers();
  let first = true;
  c.intercept(path => {
   if (path === stage && first) { first = false; started.resolve(); return delayed.promise; }
  });
  const pending = c.ui.preview();
  await started.promise;
  c.elements['benefits-daysBeforeExpiry'].value = '3';
  c.elements['benefits-preview-form'].oninput();
  delayed.resolve(stage === '/api/me' ? Response.json(OWNER)
   : Response.json({previewOnly: true, deliveryEnabled: false, reminders: [{message: 'OUTDATED_SETTINGS'}]}));
  await pending;
  assert.equal(c.elements['benefits-previews'].textContent, '');
  assert.equal(c.elements['benefits-content'].textContent, dashboard);
  assert.match(c.elements['benefits-status'].textContent, /Settings changed/);
 }
 c.intercept(null);
 await c.ui.preview();
 assert.notEqual(c.elements['benefits-previews'].textContent, '');
});

test('hidden Advanced view makes no startup requests and opens after the app changes its visibility', async () => {
 const c = await client({hostHidden: true});
 await c.ui.refresh();
 await c.ui.preview();
 c.document.dispatchEvent(new Event('visibilitychange'));
 await c.settle();
 assert.equal(c.calls.length, 0);
 await c.elements['benefits-test-advanced'].click();
 assert.equal(c.elements['view-advanced'].hidden, false);
 assert.deepEqual(c.calls.map(call => call.path), ['/api/me', '/api/benefits', '/api/me']);
 assert.match(c.elements['benefits-content'].textContent, /Verified remaining/);
 const denied = await client({hostHidden: true, user: {...OWNER, role: 'parent'}});
 await denied.elements['benefits-test-advanced'].click();
 assert.equal(denied.calls.length, 0);
});

test('pending activity and reconciliation reasons explain remainders without claiming funds are available', async () => {
 const data = snapshot();
 data.reconciliations = [{benefitId: 'synthetic-benefit', sourceId: 'synthetic',
  pendingCents: 500, reconciledAt: '2026-03-28T11:00:00.000Z'}];
 const c = await client({loadSnapshot: async () => data});
 const text = c.elements['benefits-content'].textContent;
 assert.match(text, /Pending activity: \$5.00 \(not subtracted from the remainder\)/);
 assert.match(text, /Remaining: \$15.00 \(before pending activity settles; not confirmed available to spend\)/);
 assert.match(text, /Status reason: Pending charge\/credit observed; awaiting posted settlement/);
 const uncertain = snapshot();
 uncertain.sources[0].state = 'manual_only';
 const manual = await client({loadSnapshot: async () => uncertain});
 assert.match(manual.elements['benefits-content'].textContent,
  /Unverified nominal remainder: \$15.00 \(before pending activity settles; not confirmed available to spend\)/);
});

test('superseded JSON parsing cannot change identity, render values, or issue identity rechecks', async () => {
 for (const [path, data] of [
  ['/api/me', {...OWNER, id: 'superseded-owner'}],
  ['/api/me', {...OWNER, role: 'parent'}],
  ['/api/benefits', {}]
 ]) {
  const c = await client();
  const parsed = Promise.withResolvers(), started = Promise.withResolvers();
  let first = true;
  c.intercept(requestPath => {
   if (requestPath === path && first) {
    first = false;
    return {ok: true, status: 200, headers: new Headers({'content-type': 'application/json'}),
     json() { started.resolve(); return parsed.promise; }};
   }
  });
  const older = c.ui.refresh();
  await started.promise;
  await c.ui.refresh();
  const requests = c.calls.length;
  parsed.resolve(data);
  await older;
  assert.equal(c.calls.length, requests);
  assert.equal(c.events.some(event => event.type === 'hub-session-locked'), false);
  assert.equal(c.elements['benefits-dashboard'].hidden, false);
  assert.match(c.elements['benefits-content'].textContent, /Verified remaining: \$15.00/);
  await c.ui.refresh();
  assert.equal(c.events.some(event => event.type === 'hub-session-locked'), false);
 }
});

test('identity continuations check revision after JSON returns and before identity side effects', async () => {
 const c = await client();
 let first = true, newer;
 c.intercept(path => {
  if (path === '/api/me' && first) {
   first = false;
   return {ok: true, status: 200, headers: new Headers({'content-type': 'application/json'}),
    json: () => Promise.resolve({...OWNER, id: 'superseded-owner'}).then(data => {
     queueMicrotask(() => queueMicrotask(() => { newer = c.ui.refresh(); }));
     return data;
    })};
  }
 });
 await c.ui.refresh();
 await newer;
 assert.equal(c.events.some(event => event.type === 'hub-session-locked'), false);
 assert.equal(c.elements['benefits-dashboard'].hidden, false);
 assert.match(c.elements['benefits-content'].textContent, /Verified remaining: \$15.00/);
});

test('hidden startup and manual actions make no requests until the document becomes visible', async () => {
 const c = await client({visibilityState: 'hidden'});
 await c.ui.refresh();
 await c.ui.preview();
 await c.elements['benefits-test-advanced'].click();
 await c.elements['benefits-preview-form'].onsubmit({preventDefault() {}});
 assert.equal(c.calls.length, 0);
 assert.equal(c.elements['benefits-dashboard'].hidden, true);
 assert.equal(c.elements['benefits-content'].textContent, '');
 assert.equal(c.elements['benefits-previews'].textContent, '');
 c.document.visibilityState = 'visible';
 c.document.dispatchEvent(new Event('visibilitychange'));
 await c.settle();
 assert.match(c.elements['benefits-content'].textContent, /Verified remaining: \$15.00/);
});

test('preview keeps balances while pending but errors, identity changes, and backgrounding clear them', async () => {
 for (const outcome of ['failure', 'identity', 'background']) {
  const c = await client();
  await c.ui.preview();
  const dashboard = c.elements['benefits-content'].textContent;
  const response = Promise.withResolvers(), started = Promise.withResolvers();
  c.intercept(path => {
   if (path === '/api/benefits/preview') { started.resolve(); return response.promise; }
  });
  const pending = c.ui.preview();
  await started.promise;
  assert.equal(c.elements['benefits-content'].textContent, dashboard);
  assert.equal(c.elements['benefits-previews'].textContent, '');
  if (outcome === 'identity') c.user({...OWNER, id: 'other-owner'});
  if (outcome === 'background') {
   c.document.visibilityState = 'hidden';
   c.document.dispatchEvent(new Event('visibilitychange'));
   assert.equal(c.elements['benefits-content'].textContent, '');
   assert.equal(c.elements['benefits-previews'].textContent, '');
  }
  response.resolve(outcome === 'failure'
   ? Response.json({error: 'Preview unavailable'}, {status: 503})
   : Response.json({previewOnly: true, deliveryEnabled: false, reminders: [{message: 'STALE_PREVIEW'}]}));
  await pending;
  assert.equal(c.elements['benefits-content'].textContent, '');
  assert.equal(c.elements['benefits-previews'].textContent, '');
  if (outcome === 'failure') assert.match(c.elements['benefits-status'].textContent, /Preview unavailable/);
  if (outcome === 'identity') {
   assert.equal(c.elements['benefits-dashboard'].hidden, true);
   assert.equal(c.events.filter(event => event.type === 'hub-session-locked').length, 1);
  }
 }
});

test('empty and uncertain portfolios retain explicit labels and manual-only previews', async () => {
 const empty = await client({loadSnapshot: async () => ({benefits: [], sources: []})});
 assert.match(empty.elements['benefits-content'].textContent, /No relevant benefits/);
 const data = snapshot();
 data.sources[0].state = 'manual_only';
 data.sources[0].reason = 'Unsupported API; check manually';
 const c = await client({loadSnapshot: async () => data});
 assert.match(c.elements['benefits-content'].textContent, /Unverified nominal remainder/);
 assert.match(c.elements['benefits-content'].textContent, /Manual verification required/);
 assert.match(c.elements['benefits-content'].textContent, /Unsupported API/);
 c.elements['benefits-includeUnverified'].checked = true;
 await c.ui.preview();
 assert.match(c.elements['benefits-previews'].textContent, /status unverified; confirm before assuming unused/);
});

test('navigation retries identity failures, and backgrounding immediately clears private values', async () => {
 const c = await client();
 c.intercept(path => path === '/api/me' ? Response.json({error: 'Identity temporarily unavailable'}, {status: 503}) : undefined);
 await c.elements['benefits-test-advanced'].click();
 assert.match(c.elements['benefits-status'].textContent, /Identity temporarily unavailable/);
 assert.equal(c.elements['benefits-content'].textContent, '');
 c.intercept(null);
 await c.elements['benefits-test-advanced'].click();
 assert.match(c.elements['benefits-content'].textContent, /Verified remaining/);
 c.document.visibilityState = 'hidden';
 c.document.dispatchEvent(new Event('visibilitychange'));
 assert.equal(c.elements['benefits-content'].textContent, '');
 assert.equal(c.elements['benefits-previews'].textContent, '');
 const before = c.calls.length;
 await c.settle();
 assert.equal(c.calls.length, before);
});

test('expired balances stay separate, and a delivery-shaped preview is never accepted', async () => {
 const data = snapshot();
 data.benefits[0].expiresAt = '2026-03-20T00:00:00.000Z';
 data.benefits[1].expiresAt = data.benefits[0].expiresAt;
 const c = await client({loadSnapshot: async () => data});
 assert.match(c.elements['benefits-content'].textContent, /Expired value \(not actionable\): \$15.00/);
 assert.match(c.elements['benefits-content'].textContent, /Confidence: high \| Expired/);
 c.intercept(path => path === '/api/benefits/preview' ? Response.json({previewOnly: true, deliveryEnabled: true, reminders: []}) : undefined);
 await c.ui.preview();
 assert.match(c.elements['benefits-status'].textContent, /preview was not confirmed/);
 assert.equal(c.elements['benefits-previews'].textContent, '');
 c.intercept(path => path === '/api/benefits' ? Response.json({}, {status: 503}) : undefined);
 await c.ui.refresh();
 assert.match(c.elements['benefits-status'].textContent, /Benefits unavailable/);
});

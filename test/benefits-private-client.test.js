import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
const source = await readFile(new URL('../public/private-benefits.js', import.meta.url), 'utf8');
const html = await readFile(new URL('../public/benefits.html', import.meta.url), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
async function settle() { for (let n = 0; n < 20; n++) await tick(); }
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return {promise, resolve}; }
async function client(Clock = Date) {
 const all = [], elements = {}, events = {}, calls = [];
 class Element {
  constructor(tag = 'div') { this.tag = tag; this.children = []; this.value = ''; this.defaultValue = ''; this.checked = false; this.hidden = false; this.disabled = false; this._text = ''; this.attributes = {}; all.push(this); }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name] ?? null; }
  set textContent(value) { this._text = String(value); this.children = []; }
  get textContent() { return this._text + this.children.map(node => typeof node === 'string' ? node : node.textContent).join(' '); }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; this._text = ''; }
 }
 for (const match of html.matchAll(/<([\w-]+)\b([^>]*\bid="([^"]+)"[^>]*)>/g)) {
  const el = new Element(match[1]); el.hidden = /\bhidden\b/.test(match[2]); el.value = el.defaultValue = /value="([^"]*)"/.exec(match[2])?.[1] ?? ''; elements[match[3]] = el;
 }
 const body = new Element('body'); body.append(...Object.values(elements));
 const document = {body, visibilityState: 'visible', getElementById: id => elements[id], createElement: tag => new Element(tag), createTextNode: value => value, addEventListener: (key, fn) => { events[key] = fn; }, querySelectorAll: selector => all.filter(el => selector === 'button' ? el.tag === 'button' : ['input', 'textarea'].includes(el.tag))};
 let person = {id: 'synthetic-owner', role: 'owner'}, override;
 const item = {id: 'ben-one', title: '<script>private-fixture</script>', cardLabel: 'Synthetic card', currency: 'USD', totalValueCents: 1500, remainingValueCents: null, redeemedValueCents: 500, status: 'unverified', confidence: 'none', statusReason: 'Manual confirmation required', sourceFreshness: {state: 'stale', observedAt: null}, relevance: {relevant: true, reason: 'matched_subscription'}, expiresAt: '2027-01-01T00:00:00Z', evidence: [{referenceId: 'ref', source: 'owner_attested_import'}]};
 const snapshot = {generatedAt: new Date().toISOString(), version: 0, items: [item], totalsByCurrency: {USD: {verifiedRemainingCents: 0, likelyRemainingCents: 0, redeemedCents: 500, unknownCount: 1}}, profile: {subscriptions: ['streamco'], habitMerchants: [], habitCategories: [], mutedMerchants: [], mutedCategories: []}, settings: {enabled: false, timeZone: 'UTC', daysBeforeExpiry: 5, monthEndLeadDays: 5, minRemainingValueCents: 100}, dataset: {benefits: [], evidence: [], accountAliases: {}}};
 const sandbox = {document, window: {location: {reload() {}}}, crypto, Intl, Date: Clock, performance, fetch: async (path, options = {}) => {
  const entry = {path, options, body: options.body ? JSON.parse(options.body) : undefined}; calls.push(entry);
  const result = await override?.(entry); if (result) return result;
  if (path === '/api/me') return Response.json(person);
  if (path.endsWith('/notices')) return Response.json({notices: [{id: 'a'.repeat(64), created: '2026-12-28', acknowledged: false, message: 'A private review is ready'}]});
  if (path.endsWith('/preview')) return Response.json({reviewToken: 'opaque-review', expiresAt: '2026-12-28', warning: 'Owner-attested records only', view: snapshot});
  return Response.json(path.endsWith('/commit') || path.endsWith('/acknowledge') ? {ok: true} : snapshot);
 }};
 const context = vm.createContext(sandbox);
 vm.runInContext(source, context, {filename: fileURLToPath(new URL('../public/private-benefits.js', import.meta.url))});
 const hooks = vm.runInContext('({refresh,preview,act,getReview:()=>review})', context);
 await settle();
 return {document, all, elements, calls, events, snapshot, hooks, override(fn) { override = fn; }, person(value) { person = value; }, async visibility(value) { document.visibilityState = value; events.visibilitychange(); await settle(); }};
}
test('private UI renders evidence as text, unknown balances and currency totals without executing markup', async () => {
 const c = await client();
 assert.equal(c.elements['private-content'].hidden, false);
 assert.match(c.elements.benefits.textContent, /<script>private-fixture<\/script>/);
 assert.equal(c.all.some(el => el.tag === 'script'), false);
 assert.match(c.elements.benefits.textContent, /Unknown/);
 assert.match(c.elements.totals.textContent, /unknown balances 1/);
 c.snapshot.items[0].pendingValueCents = 1000;
 await c.elements.refresh.onclick();
 assert.match(c.elements.benefits.textContent, /Pending or unreimbursed charges:.*10\.00.*do not spend again/);
 for (const {options} of c.calls) { assert.equal(options.cache, 'no-store'); assert.equal(options.credentials, 'same-origin'); assert.equal(options.redirect, 'manual'); }
});
test('reviews require exact consent and commit the reviewed payload with a stable retry request ID', async () => {
 const c = await client();
 c.elements['import-json'].value = '{"benefits":[]}'; await c.elements['preview-import'].onclick();
 assert.equal(c.elements['review-panel'].hidden, false); assert.match(c.elements['review-content'].textContent, /Owner|benefits|proposedItems/);
 await c.elements.commit.onclick(); assert.match(c.elements.error.textContent, /approve/);
 assert.equal(c.calls.some(r => r.path.endsWith('/commit')), false);
 const bodies = [];
 c.override(entry => { if (entry.path.endsWith('/commit')) { bodies.push(entry.body); return bodies.length === 1 ? Response.json({error: 'Temporary storage failure'}, {status: 503}) : Response.json({ok: true}); } });
 c.elements['exact-consent'].checked = true; await c.elements.commit.onclick(); await c.elements.commit.onclick();
 assert.equal(bodies.length, 2); assert.equal(bodies[0].requestId, bodies[1].requestId); assert.equal(bodies[0].confirmExactAction, true);
 assert.deepEqual(bodies[0].payload, {benefits: []}); assert.equal(c.elements['review-panel'].hidden, true);
});
test('identity changes, redirects and authorization failures erase private UI and block later requests', async () => {
 for (const reply of [() => Response.json({id: 'another-owner', role: 'owner'}), () => Response.json({id: 'child', role: 'child'}), () => new Response('login', {headers: {'content-type': 'text/html'}}), () => new Response('', {status: 401})]) {
  const c = await client(); c.elements['import-json'].value = 'private-input';
  c.override(entry => entry.path === '/api/me' ? reply() : undefined);
  await c.elements.refresh.onclick();
  assert.match(c.document.body.textContent, /Reload/); assert.doesNotMatch(c.document.body.textContent, /private-fixture|private-input/);
  const count = c.calls.length; await c.elements.refresh.onclick(); assert.equal(c.calls.length, count);
 }
});
test('identity change while a financial response is pending prevents its rendering', async () => {
 const c = await client(), gate = deferred();
 c.override(entry => entry.path === '/api/benefits/private' ? gate.promise : undefined);
 const work = c.elements.refresh.onclick(); await settle();
 c.person({id: 'child', role: 'child'});
 gate.resolve(Response.json({...c.snapshot, items: [{...c.snapshot.items[0], title: 'stale-private-payload'}]})); await work;
 assert.match(c.document.body.textContent, /Reload/); assert.doesNotMatch(c.document.body.textContent, /stale-private-payload/);
});
test('hidden pages clear private inputs and late previews cannot restore the review', async () => {
 const c = await client(), gate = deferred();
 c.override(entry => entry.path.endsWith('/preview') ? gate.promise : undefined);
 c.elements['import-json'].value = '{"benefits":[]}';
 const work = c.elements['preview-import'].onclick(); await settle();
 await c.visibility('hidden');
 assert.equal(c.elements['private-content'].hidden, true); assert.equal(c.elements['import-json'].value, '');
 gate.resolve(Response.json({reviewToken: 'opaque', view: c.snapshot})); await work;
 assert.equal(c.elements['review-panel'].hidden, true); assert.equal(c.hooks.getReview(), undefined);
 await c.visibility('visible');
 assert.equal(c.elements['private-content'].hidden, false);
});
test('showing the page during an outstanding request queues a fresh identity-verified render', async () => {
 const c = await client(), gate = deferred(); let hold = true;
 c.override(entry => { if (entry.path === '/api/benefits/private' && hold) { hold = false; return gate.promise; } });
 const work = c.elements.refresh.onclick(); await settle();
 await c.visibility('hidden'); await c.visibility('visible');
 gate.resolve(Response.json(c.snapshot)); await work; await settle();
 assert.equal(c.elements['private-content'].hidden, false);
 assert.match(c.elements.identity.textContent, /Verified owner/);
});
test('manual forms and preferences use reviewed allowlisted payloads without submitting automatically', async () => {
 const c = await client();
 const values = {'benefit-id': 'new-benefit', 'account-id': 'acct-one', 'card-label': 'Synthetic card', title: 'Cash wallet', merchant: 'lyft', category: 'general', provider: 'lyft', 'terms-key': 'cash', type: 'wallet_cash', 'total-cents': '5000', currency: 'USD', 'cycle-start': '2026-12-01T00:00:00Z', 'cycle-end': '2027-01-01T00:00:00Z', 'max-redemptions': '1', cadence: 'monthly', 'per-order-cap': '1000'};
 for (const [id, value] of Object.entries(values)) c.elements[id].value = value;
 c.elements['manual-form'].onsubmit({preventDefault() {}}); await settle();
 let preview = c.calls.findLast(entry => entry.path.endsWith('/preview'));
 assert.equal(preview.body.action, 'import'); assert.equal(preview.body.payload.benefits[0].expiresAt, null);
 assert.equal(preview.body.payload.benefits[0].totalValueCents, 5000); assert.equal(preview.body.payload.benefits[0].perOrderCapCents, 1000);
 c.snapshot.dataset.benefits.push({id: 'new-benefit'}); await c.elements.refresh.onclick();
 c.elements['manual-form'].onsubmit({preventDefault() {}}); await settle();
 assert.match(c.elements.error.textContent, /already exists/);
 c.elements['habit-merchants'].value = 'uber, lyft'; c.elements['subscriptions'].value = 'streamco';
 c.elements['reminders-enabled'].checked = true; c.elements['time-zone'].value = 'America/Los_Angeles';
 c.elements['settings-form'].onsubmit({preventDefault() {}}); await settle();
 preview = c.calls.findLast(entry => entry.path.endsWith('/preview'));
 assert.equal(preview.body.action, 'settings'); assert.deepEqual(preview.body.payload.profile.habitMerchants, ['uber', 'lyft']); assert.equal(preview.body.payload.reminders.enabled, true);
 assert.equal(c.calls.some(entry => entry.path.endsWith('/commit')), false);
 c.elements['cancel-review'].onclick(); assert.equal(c.elements['review-panel'].hidden, true);
 const button = c.elements.notices.children[0].children.find(el => el.tag === 'button');
 await button.onclick(); assert.equal(c.calls.some(entry => entry.path.endsWith('/notices/acknowledge')), true);
});
test('blank redeemed inputs cannot preview amount-dependent confirmations while explicit zero remains valid', async () => {
 for (const promo of [false, true]) {
  const c = await client();
  if (promo) {
   c.snapshot.items[0] = {...c.snapshot.items[0], provider: 'doordash', entitlementType: 'promo_credit', perOrderCapCents: 1000, totalValueCents: 2000, unutilizedValueCents: 350};
   await c.elements.refresh.onclick();
  }
  const article = c.elements.benefits.children[0];
  const labels = article.children.filter(el => el.tag === 'label');
  const amount = labels[0].children[1];
  if (promo) labels[1].children[1].value = '1000';
  const buttons = article.children.filter(el => el.tag === 'button');
  for (const status of ['verified unused', 'unverified', ...(promo ? ['verified redeemed'] : [])]) {
   amount.value = '';
   const count = c.calls.filter(entry => entry.path.endsWith('/preview')).length;
   await buttons.find(el => el.textContent === `Review ${status}`).onclick();
   assert.match(c.elements.error.textContent, /redeemed amount/);
   assert.equal(c.calls.filter(entry => entry.path.endsWith('/preview')).length, count);
  }
  amount.value = '0';
  await buttons.find(el => el.textContent === 'Review verified unused').onclick();
  assert.equal(c.calls.findLast(entry => entry.path.endsWith('/preview')).body.payload.redeemedCents, 0);
  if (!promo) {
   amount.value = '';
   await buttons.find(el => el.textContent === 'Review verified redeemed').onclick();
   assert.equal(c.calls.findLast(entry => entry.path.endsWith('/preview')).body.payload.redeemedCents, 1500);
  }
 }
});
test('promo confirmations require explicit remaining units and distinguish forfeiture from redeemed value', async () => {
 const c = await client();
 c.snapshot.items[0] = {...c.snapshot.items[0], provider: 'doordash', entitlementType: 'promo_credit', perOrderCapCents: 1000, totalValueCents: 2000, unutilizedValueCents: 350, informational: true, syncDrift: true, expired: true};
 await c.elements.refresh.onclick();
 assert.match(c.elements.benefits.textContent, /Forfeited unit remainder/); assert.match(c.elements.benefits.textContent, /Tracker drift/); assert.match(c.elements.benefits.textContent, /Informational wallet/);
 const article = c.elements.benefits.children[0];
 const unused = article.children.find(el => el.tag === 'button' && el.textContent.includes('verified unused'));
 await unused.onclick(); assert.match(c.elements.error.textContent, /remaining promotion units/);
 const labels = article.children.filter(el => el.tag === 'label');
 labels[0].children[1].value = '650'; labels[1].children[1].value = '1000';
 await unused.onclick();
 const payload = c.calls.findLast(entry => entry.path.endsWith('/preview')).body.payload;
 assert.equal(payload.remainingCents, 1000); assert.equal(payload.redeemedCents, 650);
 await article.children.find(el => el.tag === 'button' && el.textContent.includes('verified redeemed')).onclick();
 assert.equal(c.calls.findLast(entry => entry.path.endsWith('/preview')).body.payload.redeemedCents, 650);
});
test('empty data and invalid JSON are explicit and a benefits authorization failure locks the page', async () => {
 const c = await client();
 c.snapshot.totalsByCurrency = {}; c.snapshot.items = []; await c.elements.refresh.onclick();
 assert.match(c.elements.totals.textContent, /No expiring benefits/);
 c.elements['import-json'].value = 'not-json'; await c.elements['preview-import'].onclick();
 assert.notEqual(c.elements.error.textContent, '');
 c.override(entry => entry.path === '/api/benefits/private' ? Response.json({error: 'denied'}, {status: 403}) : undefined);
 await c.elements.refresh.onclick(); assert.match(c.document.body.textContent, /Reload/);
});
test('late commit and acknowledgment completions cannot refresh a hidden private page', async () => {
 for (const mutation of ['commit', 'acknowledge']) {
  const c = await client(), gate = deferred();
  let work;
  c.override(entry => entry.path.endsWith('/' + mutation) ? gate.promise : undefined);
  if (mutation === 'commit') {
   c.elements['import-json'].value = '{"benefits":[]}';
   await c.elements['preview-import'].onclick(); c.elements['exact-consent'].checked = true;
   work = c.elements.commit.onclick();
  } else {
   work = c.elements.notices.children[0].children.find(el => el.tag === 'button').onclick();
  }
  await settle(); await c.visibility('hidden');
  const reads = c.calls.filter(entry => entry.path === '/api/benefits/private').length;
  gate.resolve(Response.json({ok: true})); await work;
  assert.equal(c.elements['private-content'].hidden, true);
  assert.equal(c.elements.benefits.textContent, '');
  assert.equal(c.calls.filter(entry => entry.path === '/api/benefits/private').length, reads);
  await c.visibility('visible'); assert.equal(c.elements['private-content'].hidden, false);
 }
});
test('review expiry retains the authenticated page and draft for a new preview', async () => {
 const c = await client();
 c.elements['import-json'].value = '{"benefits":[]}'; await c.elements['preview-import'].onclick();
 c.elements['exact-consent'].checked = true;
 c.override(entry => entry.path.endsWith('/commit') ? Response.json({code: 'review_expired', error: 'review expired'}, {status: 403}) : undefined);
 await c.elements.commit.onclick();
 assert.equal(c.elements['import-json'].value, '{"benefits":[]}');
 assert.equal(c.elements['private-content'].hidden, false); assert.equal(c.elements['review-panel'].hidden, true);
 assert.match(c.elements.error.textContent, /review expired/); assert.equal(c.hooks.getReview(), undefined);
 await c.elements['preview-import'].onclick(); assert.equal(c.elements['review-panel'].hidden, false);
});
test('confirmation timestamps use server time even when the device wall clock is ahead', async () => {
 class AheadDate extends Date {
  constructor(...args) { super(...(args.length ? args : [Date.now() + 3600000])); }
  static now() { return Date.now() + 3600000; }
 }
 const c = await client(AheadDate);
 const button = c.elements.benefits.children[0].children.find(el => el.tag === 'button' && el.textContent.includes('verified unused'));
 await button.onclick();
 const payload = c.calls.findLast(entry => entry.path.endsWith('/preview')).body.payload;
 assert.ok(Date.parse(payload.observedAt) >= Date.parse(c.snapshot.generatedAt));
 assert.ok(Date.parse(payload.observedAt) <= Date.now() + 1000);
});
test('repeated confirmation controls identify their benefit and card without changing visible labels', async () => {
 const c = await client();
 c.snapshot.items.push({...c.snapshot.items[0], id: 'ben-two', title: 'Other promotion', cardLabel: 'Other card', provider: 'doordash', entitlementType: 'promo_credit', perOrderCapCents: 1000, unutilizedValueCents: 0});
 await c.elements.refresh.onclick();
 for (const [index, article] of c.elements.benefits.children.entries()) {
  const item = c.snapshot.items[index];
  for (const label of article.children.filter(el => el.tag === 'label')) {
   const input = label.children.find(el => el.tag === 'input');
   assert.ok(input.getAttribute('aria-label')?.includes(item.title));
   assert.ok(input.getAttribute('aria-label')?.includes(item.cardLabel));
  }
  for (const button of article.children.filter(el => el.tag === 'button')) {
   assert.ok(button.getAttribute('aria-label')?.startsWith(button.textContent));
   assert.ok(button.getAttribute('aria-label')?.includes(item.title));
   assert.ok(button.getAttribute('aria-label')?.includes(item.cardLabel));
  }
 }
});
test('malformed private JSON produces a fixed error and visibility cleanup clears errors and restores defaults', async () => {
 const c = await client();
 c.elements['import-json'].value = '{"private-financial-marker": broken}';
 await c.elements['preview-import'].onclick();
 assert.equal(c.elements.error.textContent, 'Invalid JSON. Check the import format and preview again.');
 assert.equal(c.calls.some(entry => entry.path.endsWith('/preview')), false);
 c.elements.category.value = 'private-category'; c.elements.currency.value = 'CAD'; c.elements['max-redemptions'].value = '7';
 await c.visibility('hidden');
 assert.equal(c.elements.error.textContent, '');
 assert.equal(c.elements['import-json'].value, '');
 assert.equal(c.elements.category.value, 'general'); assert.equal(c.elements.currency.value, 'USD'); assert.equal(c.elements['max-redemptions'].value, '1');
 await c.visibility('visible');
 assert.equal(c.elements['private-content'].hidden, false);
 const gate = deferred();
 c.override(entry => entry.path.endsWith('/preview') ? gate.promise : undefined);
 c.elements['import-json'].value = '{"benefits":[]}';
 const pending = c.elements['preview-import'].onclick(); await settle(); await c.visibility('hidden');
 gate.resolve(Response.json({error: 'synthetic-private-error'}, {status: 400})); await pending;
 assert.equal(c.elements.error.textContent, '');
});
test('visibility events after an identity lock never access removed private elements', async () => {
 const c = await client();
 c.person({id: 'child', role: 'child'}); await c.elements.refresh.onclick();
 c.document.getElementById = () => null;
 await c.visibility('hidden'); await c.visibility('visible');
 assert.match(c.document.body.textContent, /Reload/);
});

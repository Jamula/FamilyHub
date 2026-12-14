const $ = id => document.getElementById(id);
let identity, snapshot, snapshotReceivedAt, review, locked = false, busy = false, generation = 0, refreshPending = false;
const sessionError = 'Sign-in changed or expired. Reload to verify your account.';
function lock() {
 if (locked) return;
 locked = true; generation++; snapshot = snapshotReceivedAt = review = identity = undefined;
 document.querySelectorAll('input,textarea').forEach(el => { el.value = ''; el.checked = false; });
 const message = document.createElement('p'); message.textContent = sessionError;
 const reload = document.createElement('button'); reload.type = 'button'; reload.textContent = 'Reload and verify'; reload.onclick = () => window.location.reload();
 document.body.replaceChildren(message, reload);
}
async function verifiedIdentity() {
 if (locked) throw Error(sessionError);
 const response = await fetch('/api/me', {credentials: 'same-origin', cache: 'no-store', redirect: 'manual'});
 if (locked) throw Error(sessionError);
 if (!response.ok || response.redirected || response.type === 'opaqueredirect' || !response.headers.get('content-type')?.includes('application/json')) { await response.body?.cancel(); lock(); throw Error(sessionError); }
 const current = await response.json();
 if (locked || current?.role !== 'owner' || !current.id || identity && (current.id !== identity.id || current.role !== identity.role)) { lock(); throw Error(sessionError); }
 identity = current;
}
async function call(path, body) {
 await verifiedIdentity();
 const response = await fetch('/api/benefits/private' + path, {method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'manual', headers: body === undefined ? {} : {'content-type': 'application/json'}, body: body === undefined ? undefined : JSON.stringify(body)});
 if (locked) { await response.body?.cancel(); throw Error(sessionError); }
 if (response.status === 401 || response.redirected || response.type === 'opaqueredirect' || !response.headers.get('content-type')?.includes('application/json')) { await response.body?.cancel(); lock(); throw Error(sessionError); }
 const result = await response.json();
 await verifiedIdentity();
 if (response.status === 403) {
  if (result.code === 'review_expired') { discardReview(); throw Error(result.error || 'Review expired. Preview the change again.'); }
  lock(); throw Error(sessionError);
 }
 if (!response.ok) throw Error(result.error || 'Private benefits request failed');
 return result;
}
async function act(fn) {
 if (busy || locked) return;
 busy = true; $('error').textContent = '';
 document.querySelectorAll('button').forEach(button => { button.disabled = true; });
 try { await fn(); } catch (error) { if (!locked && document.visibilityState === 'visible') $('error').textContent = error.message; }
 finally {
  busy = false;
  if (!locked) {
   document.querySelectorAll('button').forEach(button => { button.disabled = false; });
   if (refreshPending && document.visibilityState === 'visible') { refreshPending = false; act(refresh); }
  }
 }
}
const paragraph = text => { const el = document.createElement('p'); el.textContent = text; return el; };
const money = (amount, currency) => amount === null ? 'Unknown - not included in remaining totals' : new Intl.NumberFormat(undefined, {style: 'currency', currency}).format(amount / 100);
function discardReview() {
 review = undefined; $('review-panel').hidden = true; $('review-content').textContent = ''; $('exact-consent').checked = false;
}
function render(view) {
 $('totals').replaceChildren();
 for (const [currency, total] of Object.entries(view.totalsByCurrency)) $('totals').append(paragraph(`${currency}: verified remaining ${money(total.verifiedRemainingCents, currency)}; likely remaining ${money(total.likelyRemainingCents, currency)}; confirmed redeemed ${money(total.redeemedCents, currency)}; unknown balances ${total.unknownCount}`));
 if (!Object.keys(view.totalsByCurrency).length) $('totals').append(paragraph('No expiring benefits entered.'));
 $('benefits').replaceChildren();
 for (const b of view.items) {
  const article = document.createElement('article');
  const heading = document.createElement('h3'); heading.textContent = `${b.title} - ${b.cardLabel}`;
  article.append(heading, paragraph(`${b.status} (${b.confidence}) - ${b.statusReason}`), paragraph(`Remaining: ${money(b.remainingValueCents, b.currency)}; confirmed redeemed: ${money(b.redeemedValueCents, b.currency)}`),
   paragraph(`Source: owner manual/imported evidence; ${b.sourceFreshness.state}; observed ${b.sourceFreshness.observedAt ?? 'never'}`),
   paragraph(`Expiry: ${b.expiresAt ?? 'No expiry (informational cash)'}${b.expired ? ' - expired' : ''}. Relevance: ${b.relevance.reason}. External writes: manual only.`));
  if (b.syncDrift) article.append(paragraph('Tracker drift: redemption evidence conflicts with unused tracker status.'));
  if (b.pendingValueCents > 0) article.append(paragraph(`Pending or unreimbursed charges: ${money(b.pendingValueCents, b.currency)}. Check the existing charge; do not spend again to use this benefit.`));
  if (b.informational) article.append(paragraph('Informational wallet balance; excluded from expiring-benefit totals.'));
  const details = document.createElement('details'), summary = document.createElement('summary'), evidence = document.createElement('pre');
  summary.textContent = 'Evidence'; evidence.textContent = JSON.stringify(b.evidence, null, 2); details.append(summary, evidence); article.append(details);
  const label = document.createElement('label'), amount = document.createElement('input');
  amount.type = 'number'; amount.min = '0'; amount.max = String(b.totalValueCents); amount.step = '1'; amount.value = String(b.redeemedValueCents);
  amount.setAttribute('aria-label', `Confirmed redeemed cents (partial balances supported) for ${b.title} - ${b.cardLabel}`);
  label.append(document.createTextNode('Confirmed redeemed cents (partial balances supported)'), amount); article.append(label);
  const unitPromo = b.provider === 'doordash' && b.entitlementType === 'promo_credit';
  const remaining = document.createElement('input');
  if (unitPromo) {
   const remainingLabel = document.createElement('label');
   remaining.type = 'number'; remaining.min = '0'; remaining.step = String(b.perOrderCapCents); remaining.value = b.remainingValueCents === null ? '' : String(b.remainingValueCents);
   remaining.setAttribute('aria-label', `Confirmed remaining cents (whole remaining promo units) for ${b.title} - ${b.cardLabel}`);
   remainingLabel.append(document.createTextNode('Confirmed remaining cents (whole remaining promo units)'), remaining); article.append(remainingLabel);
   article.append(paragraph(`Forfeited unit remainder: ${money(b.unutilizedValueCents, b.currency)} (not redeemed value).`));
  }
  for (const status of ['verified_unused', 'verified_redeemed', 'unverified']) {
   const button = document.createElement('button'); button.type = 'button'; button.textContent = `Review ${status.replaceAll('_', ' ')}`;
   button.setAttribute('aria-label', `${button.textContent} for ${b.title} - ${b.cardLabel}`);
   button.onclick = () => act(() => {
    if ((status !== 'verified_redeemed' || unitPromo) && amount.value.trim() === '') throw Error('Confirm the redeemed amount first.');
    if (unitPromo && status === 'verified_unused' && remaining.value === '') throw Error('Confirm the remaining promotion units first.');
    return preview('confirm', {benefitId: b.id, status, redeemedCents: status === 'verified_redeemed' && !unitPromo ? b.totalValueCents : Number(amount.value), ...(unitPromo && status === 'verified_unused' ? {remainingCents: Number(remaining.value)} : {}), observedAt: new Date(Date.parse(snapshot.generatedAt) + performance.now() - snapshotReceivedAt).toISOString()});
   }); article.append(button);
  }
  $('benefits').append(article);
 }
 for (const [id, key] of [['subscriptions', 'subscriptions'], ['habit-merchants', 'habitMerchants'], ['habit-categories', 'habitCategories'], ['muted-merchants', 'mutedMerchants'], ['muted-categories', 'mutedCategories']]) $(id).value = view.profile[key].join(', ');
 $('reminders-enabled').checked = view.settings.enabled; $('time-zone').value = view.settings.timeZone;
 $('expiry-days').value = view.settings.daysBeforeExpiry; $('month-end-days').value = view.settings.monthEndLeadDays; $('minimum-cents').value = view.settings.minRemainingValueCents;
}
async function refresh() {
 if (document.visibilityState === 'hidden') return;
 const epoch = ++generation;
 discardReview();
 const view = await call('');
 const notices = await call('/notices');
 if (locked || epoch !== generation || document.visibilityState === 'hidden') return;
 snapshot = view; snapshotReceivedAt = performance.now(); render(view);
 $('identity').textContent = 'Verified owner - private manual benefits';
 $('private-content').hidden = false; $('notices').replaceChildren();
 for (const notice of notices.notices) {
  const article = document.createElement('article'); article.append(paragraph(notice.message), paragraph(notice.created));
  if (!notice.acknowledged) {
   const button = document.createElement('button'); button.textContent = 'Mark reviewed'; button.type = 'button';
   button.onclick = () => act(async () => { await call('/notices/acknowledge', {noticeId: notice.id}); await refresh(); }); article.append(button);
  }
  $('notices').append(article);
 }
}
async function preview(action, payload) {
 const epoch = generation;
 discardReview();
 const result = await call('/preview', {action, payload, expectedVersion: snapshot.version});
 if (locked || epoch !== generation || document.visibilityState === 'hidden') return;
 review = {payload, reviewToken: result.reviewToken, requestId: crypto.randomUUID()};
 $('review-warning').textContent = result.warning + ' Review expires at ' + result.expiresAt;
 $('review-content').textContent = JSON.stringify({action, payload, proposedItems: result.view.items, proposedTotals: result.view.totalsByCurrency}, null, 2);
 $('review-panel').hidden = false;
}
$('refresh').onclick = () => act(refresh);
$('cancel-review').onclick = discardReview;
$('preview-import').onclick = () => act(async () => {
 let payload;
 try { payload = JSON.parse($('import-json').value); } catch { throw Error('Invalid JSON. Check the import format and preview again.'); }
 await preview('import', payload);
});
$('commit').onclick = () => act(async () => {
 if (!review || !$('exact-consent').checked) throw Error('Review and approve the exact change first.');
 await call('/commit', {...review, confirmExactAction: true});
 $('import-json').value = ''; discardReview(); await refresh();
});
$('manual-form').onsubmit = event => {
 event.preventDefault();
 act(async () => {
  const benefits = snapshot.dataset.benefits.map(b => ({...b}));
  const b = {id: $('benefit-id').value, accountIdentity: $('account-id').value, cardLabel: $('card-label').value, title: $('title').value, merchant: $('merchant').value, category: $('category').value, provider: $('provider').value, promotionTermsKey: $('terms-key').value, entitlementType: $('type').value, totalValueCents: Number($('total-cents').value), currency: $('currency').value, cycleStart: $('cycle-start').value, cycleEnd: $('cycle-end').value, expiresAt: $('type').value === 'wallet_cash' ? null : $('expiry').value || $('cycle-end').value, cadence: $('cadence').value, maxRedemptions: Number($('max-redemptions').value)};
  if ($('per-order-cap').value) b.perOrderCapCents = Number($('per-order-cap').value);
  if (benefits.some(item => item.id === b.id)) throw Error('Benefit ID already exists. Use a reviewed full import to correct definitions.');
  benefits.push(b);
  await preview('import', {...snapshot.dataset, benefits});
 });
};
const tokens = id => $(id).value.split(',').map(value => value.trim()).filter(Boolean);
$('settings-form').onsubmit = event => {
 event.preventDefault();
 act(() => preview('settings', {profile: {subscriptions: tokens('subscriptions'), habitMerchants: tokens('habit-merchants'), habitCategories: tokens('habit-categories'), mutedMerchants: tokens('muted-merchants'), mutedCategories: tokens('muted-categories')}, reminders: {enabled: $('reminders-enabled').checked, timeZone: $('time-zone').value, daysBeforeExpiry: Number($('expiry-days').value), monthEndLeadDays: Number($('month-end-days').value), minRemainingValueCents: Number($('minimum-cents').value)}}));
};
document.addEventListener('visibilitychange', () => {
 if (locked) return;
 if (document.visibilityState === 'hidden') {
  generation++; snapshot = snapshotReceivedAt = undefined; discardReview(); $('benefits').replaceChildren(); $('totals').replaceChildren(); $('notices').replaceChildren(); $('error').textContent = ''; document.querySelectorAll('input,textarea').forEach(el => { el.value = el.defaultValue; el.checked = false; }); $('private-content').hidden = true;
 } else if (busy) refreshPending = true;
 else act(refresh);
});
act(refresh);

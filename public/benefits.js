// Read-only and owner-private; settings and snapshots live only on this page.
function startBenefitsDashboard() {
 const host = document.getElementById('view-advanced');
 if (!host) return;
 const el = (tag, text) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = String(text);
  return node;
 };
 const panel = el('section');
 panel.id = 'benefits-dashboard';
 panel.className = 'panel benefits-dashboard';
 panel.setAttribute('data-html2canvas-ignore', 'true');
 panel.hidden = true;
 host.prepend(panel);
 const status = el('p');
 status.id = 'benefits-status';
 status.setAttribute('role', 'status');
 status.setAttribute('aria-live', 'polite');
 const refresh = el('button', 'Refresh benefits');
 refresh.type = 'button';
 const content = el('div'), previews = el('div'), form = el('form');
 content.id = 'benefits-content';
 previews.id = 'benefits-previews';
 form.id = 'benefits-preview-form';
 const fields = {};
 function field(key, title, value, type) {
  const input = el('input');
  input.id = 'benefits-' + key;
  input.type = type;
  if (type === 'checkbox') input.checked = value;
  else {
   input.value = String(value);
   input.required = true;
   input.min = key === 'minRemainingValueCents' ? '0' : '1';
   if (key !== 'minRemainingValueCents') input.max = '31';
   input.step = '1';
  }
  fields[key] = input;
  const label = el('label', title);
  label.append(input);
  form.append(label);
 }
 field('enabled', 'Enable preview (does not schedule reminders)', true, 'checkbox');
 field('daysBeforeExpiry', 'Days before expiry (1-31)', 5, 'number');
 field('monthEndLeadDays', 'Days before UTC month-end (1-31)', 5, 'number');
 field('minRemainingValueCents', 'Minimum remaining value in cents', 100, 'number');
 field('includeUnverified', 'Include manual-check previews for unverified benefits', false, 'checkbox');
 const submit = el('button', 'Preview expiry reminders');
 submit.type = 'submit';
 submit.disabled = true;
 form.append(submit);
 panel.append(el('h3', 'Your benefits'),
  el('p', 'Owner-only. Use benefits only for existing subscriptions or normal spending, never unnecessary purchases.'),
  refresh, status, content, el('h4', 'Reminder previews'), form, previews,
  el('p', 'Previews are not scheduled or delivered. Settings are not saved. Check the provider directly for manual confirmation; confirmations and provider writes are not available here.'));
 let identity, locked = false, revision = 0, settingsRevision = 0, dashboardReady = false, activePreview;
 const updateSubmit = () => { submit.disabled = !dashboardReady || activePreview !== undefined; };
 const alive = () => !locked && panel.isConnected;
 const current = version => alive() && version === revision && document.visibilityState === 'visible';
 function checkCurrent(version) { if (!current(version)) throw Error('Verify your sign-in.'); }
 function clearPrivate() {
  content.replaceChildren();
  previews.replaceChildren();
  dashboardReady = false;
  updateSubmit();
 }
 function lock() {
  if (locked) return;
  locked = true;
  ++revision;
  identity = undefined;
  panel.hidden = true;
  clearPrivate();
  panel.replaceChildren();
  document.dispatchEvent(new Event('hub-session-locked'));
 }
 async function json(path, body, version) {
  checkCurrent(version);
  const response = await fetch(path, {
   method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin',
   cache: 'no-store', redirect: 'manual',
   headers: body === undefined ? {} : {'content-type': 'application/json'},
   body: body === undefined ? undefined : JSON.stringify(body)
  });
  checkCurrent(version);
  if (response.type === 'opaqueredirect' || response.redirected || response.status === 401 ||
      response.status === 403 || response.status >= 300 && response.status < 400 ||
      !response.headers.get('content-type')?.includes('application/json')) {
   lock();
   try { Promise.resolve(response.body?.cancel()).catch(() => {}); } catch {}
   throw Error('Verify your sign-in.');
  }
  const data = await response.json();
  checkCurrent(version);
  if (!response.ok) throw Error(data.error || 'Benefits unavailable. Check the provider directly.');
  return data;
 }
 async function verifyIdentity(version) {
  const user = await json('/api/me', undefined, version);
  checkCurrent(version);
  if (identity && (user.id !== identity.id || user.role !== identity.role)) {
   lock();
   throw Error('Your sign-in changed.');
  }
  if (user.role !== 'owner') {
   panel.hidden = true;
   clearPrivate();
   return false;
  }
  identity = {id: user.id, role: user.role};
  panel.hidden = false;
  return true;
 }
 const money = value => '$' + (value / 100).toFixed(2);
 function render(view) {
  content.replaceChildren();
  const totals = view.summary;
  content.append(el('p', 'Verified remaining: ' + money(totals.verifiedRemainingValueCents) +
   ' | Likely remaining (not verified): ' + money(totals.likelyRemainingValueCents) +
   ' | Unverified nominal value (not actionable): ' + money(totals.unverifiedValueCents)),
  el('p', 'Expired value (not actionable): ' + money(totals.expiredUnusedValueCents) +
   ' | Duplicate sightings collapsed: ' + totals.duplicateRecordsCollapsed));
  if (!view.relevantBenefits.length) content.append(el('p', 'No relevant benefits in this snapshot. No purchase is suggested.'));
  function card(benefit, target) {
   const article = el('article');
   article.append(el('h4', benefit.title + ' - ' + benefit.cardLabel),
    el('p', benefit.status + ' | Confidence: ' + benefit.confidence + ' | ' + (benefit.expired ? 'Expired' : 'Expires ' + benefit.expiresAt)),
    el('p', 'Status reason: ' + benefit.statusReason),
    el('p', (benefit.status === 'unverified' ? 'Unverified nominal remainder: ' : 'Remaining: ') + money(benefit.remainingValueCents) +
     ' (before pending activity settles; not confirmed available to spend)'),
    el('p', 'Pending activity: ' + money(benefit.pendingValueCents) + ' (not subtracted from the remainder)'),
    el('p', 'Relevance: ' + benefit.relevance.reason + ' | Provider writes: ' + benefit.writeCapability + ' (disabled here)'));
   const evidence = el('details');
   evidence.append(el('summary', 'Evidence and freshness'));
   for (const source of view.sources.filter(source => benefit.sourceIds.includes(source.sourceId))) {
    evidence.append(el('p', source.provider + ': ' + source.freshnessState +
     ' | Last synced: ' + (source.lastSyncedAt || 'Never') + ' | Read: ' + source.capabilities.read +
     (source.reason ? ' | ' + source.reason : '')));
   }
   for (const item of benefit.evidence) evidence.append(el('p', item.source + ': ' + item.summary));
   if (benefit.manualFallbackRequired) evidence.append(el('p', 'Manual verification required. Check the provider directly; no confirmation can be saved here.'));
   article.append(evidence);
   target.append(article);
  }
  for (const benefit of view.relevantBenefits) card(benefit, content);
  const excluded = el('details');
  excluded.append(el('summary', 'Excluded benefits (' + view.excludedBenefits.length + ')'));
  for (const benefit of view.excludedBenefits) card(benefit, excluded);
  content.append(excluded);
  const sources = el('details');
  sources.append(el('summary', 'All source capabilities'));
  for (const source of view.sources) sources.append(el('p', source.provider + ': ' + source.declaredState +
   ' | ' + source.freshnessState + ' | Last synced: ' + (source.lastSyncedAt || 'Never') +
   ' | Read: ' + source.capabilities.read + ' | Write: ' + source.capabilities.write + ' (disabled here)' +
   (source.reason ? ' | ' + source.reason : '')));
  content.append(sources);
 }
 async function run(preview = false) {
  if (!alive() || host.hidden || document.visibilityState !== 'visible' ||
      preview && (!dashboardReady || activePreview !== undefined)) return;
  const version = ++revision;
  const settingsVersion = settingsRevision;
  const config = preview ? Object.fromEntries(Object.entries(fields).map(([key, node]) =>
   [key, node.type === 'checkbox' ? node.checked : node.value.trim() === '' ? null : Number(node.value)])) : undefined;
  activePreview = preview ? version : undefined;
  if (preview) { previews.replaceChildren(); updateSubmit(); }
  else clearPrivate();
  status.textContent = 'Loading owner benefits...';
  try {
   if (!await verifyIdentity(version) || !current(version)) return;
   const data = await json(preview ? '/api/benefits/preview' : '/api/benefits', config, version);
   if (!await verifyIdentity(version) || !current(version)) return;
   if (preview) {
    if (settingsVersion !== settingsRevision) return;
    if (data.previewOnly !== true || data.deliveryEnabled !== false) throw Error('Reminder preview was not confirmed. Nothing was scheduled.');
    previews.replaceChildren();
    for (const reminder of data.reminders) previews.append(el('p', reminder.message));
    if (!data.reminders.length) previews.append(el('p', 'No reminders match these settings.'));
    status.textContent = 'Preview only. No reminder was scheduled or delivered.';
   } else {
    render(data);
    dashboardReady = true;
    status.textContent = 'Snapshot as of ' + data.generatedAt + '. No changes were made.';
   }
  } catch (error) {
   if (current(version)) { clearPrivate(); status.textContent = error.message; }
  } finally {
   if (activePreview === version) activePreview = undefined;
   updateSubmit();
  }
 }
 function invalidatePreview() {
  ++settingsRevision;
  previews.replaceChildren();
  if (dashboardReady) status.textContent = 'Settings changed. Preview again to see matching reminders.';
 }
 form.oninput = invalidatePreview;
 form.onchange = invalidatePreview;
 refresh.onclick = () => run();
 form.onsubmit = event => { event.preventDefault(); return run(true); };
 document.addEventListener('hub-session-locked', () => {
  if (!locked) { locked = true; ++revision; identity = undefined; panel.hidden = true; clearPrivate(); panel.replaceChildren(); }
 });
 document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') { ++revision; clearPrivate(); return; }
  if (document.visibilityState === 'visible' && !host.hidden) run();
 });
 for (const button of document.querySelectorAll?.('[data-view="advanced"]') ?? []) {
  button.addEventListener('click', () => run());
 }
 if (!host.hidden) run();
 return {refresh: () => run(), preview: () => run(true)};
}
startBenefitsDashboard();

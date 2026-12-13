import {createBenefitsDashboard} from './dashboard.js';
import {composeBenefits} from './composition.js';
import {createBenefitsStore, digest} from './storage.js';

export async function planPrivateReminders(state, ownerId, nowMs) {
 if (!state.settings.enabled) return [];
 const actor = {id: ownerId, role: 'owner'};
 const view = await composeBenefits(state, actor, nowMs);
 const candidates = view.items.filter(item => !item.informational && item.relevance.relevant && !item.expired && ['verified_unused', 'likely_unused'].includes(item.status) && item.remainingValueCents > 0);
 const dashboard = createBenefitsDashboard({enabled: true, resolveActor: async () => actor, now: () => nowMs});
 const benefits = candidates.map(item => ({
  id: item.id, accountIdentity: item.accountIdentity, cardLabel: item.cardLabel, merchant: item.merchant,
  category: item.category, provider: item.provider, title: item.title, promotionTermsKey: item.promotionTermsKey,
  entitlementType: item.entitlementType, totalValueCents: item.totalValueCents, minimumSpendCents: item.minimumSpendCents,
  cycleStart: item.cycleStart, cycleEnd: item.cycleEnd, expiresAt: item.expiresAt,
  ownerId, dedupeKey: item.key, perOrderCapCents: item.perOrderCapCents ?? undefined,
  // The planner needs unavailable value, including forfeited promo-unit remainders.
  reportedStatus: item.status, reportedRedeemedCents: item.totalValueCents - item.remainingValueCents, sourceId: 'manual'
 }));
 const plan = await dashboard.planExpiryReminders(null, {benefits, profile: state.profile, sources: [{sourceId: 'manual', state: 'available', lastSyncedAt: new Date(nowMs).toISOString()}], reminderConfig: {...state.settings, includeUnverified: false}});
 if (!plan.ok) throw Error('Benefits reminder planning unavailable');
 return plan.reminders;
}

export async function deliverPrivateBenefitsReminders(env, {now = () => Date.now(), store = createBenefitsStore(env)} = {}) {
 if (env.BENEFITS_ENABLED !== 'true') return {enabled: false, inserted: 0};
 let inserted = 0;
 // This internal service can only materialize generic private notices, never dispatch providers.
 for (const ownerId of await store.reminderOwners()) {
  const {state, version} = await store.load(ownerId);
  const nowMs = now();
  for (const reminder of await planPrivateReminders(state, ownerId, nowMs)) {
   const noticeId = await digest([ownerId, reminder.benefitDedupeKey, reminder.expiresAt]);
   if (await store.addNotice(ownerId, version, noticeId, new Date(nowMs).toISOString())) inserted++;
  }
 }
 return {enabled: true, inserted};
}

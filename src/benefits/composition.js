import {computeBenefitDedupeKey, createBenefitsDashboard} from './dashboard.js';
import {createBenefitsReconciliationEngine, looksLikeRawCardNumber, resolveBenefitWindow} from './reconciliation.js';
import {classifyOrderFunding} from './uber.js';
import {reconcileLyftEntitlement} from './lyft.js';
import {normalizeEntitlement as normalizeDoorDashEntitlement, createDoorDashBenefitsAdapter} from './doordash.js';

const DAY = 86400000;
const TYPES = ['statement_credit', 'membership_credit', 'wallet_credit', 'promo_credit', 'wallet_cash'];
const KINDS = ['posted_charge', 'posted_credit', 'pending_charge', 'refund', 'wallet_redemption', 'promo_redemption', 'tracker_unused', 'tracker_redeemed'];
export const IMPORT_LIMIT_BYTES = 262144;
export const MAX_RECORDS = 500;
export class BenefitsError extends Error {
 constructor(code, status = 400) { super(code); this.code = code; this.status = status; }
}
export function object(value, keys) {
 if (!value || Object.getPrototypeOf(value) !== Object.prototype || Object.keys(value).some(k => !keys.includes(k))) throw new BenefitsError('invalid_fields');
 return value;
}
export function text(value, max = 160) {
 if (typeof value !== 'string' || !value.trim() || value !== value.trim() || value.length > max || /[\u0000-\u001f]/.test(value) || looksLikeRawCardNumber(value) || /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/.test(value)) throw new BenefitsError('invalid_text');
 return value;
}
export function identifier(value) {
 const result = text(value, 80);
 if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(result) || ['constructor', 'prototype', '__proto__'].includes(result)) throw new BenefitsError('invalid_identifier');
 return result;
}
export function cents(value) {
 if (!Number.isSafeInteger(value) || value < 0 || value > 100000000) throw new BenefitsError('invalid_amount');
 return value;
}
export function timestamp(value) {
 if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value) || !Number.isFinite(Date.parse(value))) throw new BenefitsError('invalid_timestamp');
 const iso = new Date(value).toISOString();
 if (iso.slice(0, 19) !== value.slice(0, 19)) throw new BenefitsError('invalid_timestamp');
 return iso;
}
function list(value) {
 if (!Array.isArray(value) || value.length > MAX_RECORDS) throw new BenefitsError('invalid_list');
 return value;
}
export function normalizeSettings(raw = {}) {
 object(raw, ['enabled', 'timeZone', 'daysBeforeExpiry', 'monthEndLeadDays', 'minRemainingValueCents']);
 const result = {enabled: raw.enabled ?? false, timeZone: raw.timeZone ?? 'UTC', daysBeforeExpiry: raw.daysBeforeExpiry ?? 5, monthEndLeadDays: raw.monthEndLeadDays ?? 5, minRemainingValueCents: raw.minRemainingValueCents ?? 100};
 if (typeof result.enabled !== 'boolean') throw new BenefitsError('invalid_settings');
 try { new Intl.DateTimeFormat('en', {timeZone: text(result.timeZone, 80)}).format(); } catch { throw new BenefitsError('invalid_timezone'); }
 for (const key of ['daysBeforeExpiry', 'monthEndLeadDays']) if (!Number.isInteger(result[key]) || result[key] < 1 || result[key] > 31) throw new BenefitsError('invalid_settings');
 cents(result.minRemainingValueCents);
 return result;
}
export function normalizeProfile(raw = {}) {
 object(raw, ['subscriptions', 'habitMerchants', 'habitCategories', 'mutedMerchants', 'mutedCategories']);
 return Object.fromEntries(['subscriptions', 'habitMerchants', 'habitCategories', 'mutedMerchants', 'mutedCategories'].map(key => [key, list(raw[key] ?? []).map(item => text(item, 80).toLowerCase())]));
}
export function emptyState() {
 return {dataset: {benefits: [], evidence: [], accountAliases: {}}, confirmations: [], profile: normalizeProfile(), settings: normalizeSettings()};
}
export function normalizeImport(raw, nowMs = Date.now()) {
 object(raw, ['benefits', 'evidence', 'accountAliases']);
 const aliases = raw.accountAliases ?? {};
 if (!aliases || Object.getPrototypeOf(aliases) !== Object.prototype || Object.keys(aliases).length > MAX_RECORDS) throw new BenefitsError('invalid_aliases');
 const accountAliases = {};
 for (const [from, to] of Object.entries(aliases)) {
  identifier(from); identifier(to);
  if (from === to || Object.hasOwn(aliases, to)) throw new BenefitsError('ambiguous_alias');
  accountAliases[from] = to;
 }
 const ids = new Set();
 const benefits = list(raw.benefits).map(b => {
  object(b, ['id', 'accountIdentity', 'cardLabel', 'merchant', 'category', 'provider', 'title', 'promotionTermsKey', 'entitlementType', 'totalValueCents', 'currency', 'cycleStart', 'cycleEnd', 'expiresAt', 'cadence', 'perOrderCapCents', 'minimumSpendCents', 'maxRedemptions']);
  const id = identifier(b.id);
  if (ids.has(id)) throw new BenefitsError('duplicate_benefit_id');
  ids.add(id);
  const accountIdentity = identifier(b.accountIdentity);
  const result = {
   id, accountIdentity: Object.hasOwn(accountAliases, accountIdentity) ? accountAliases[accountIdentity] : accountIdentity,
   cardLabel: text(b.cardLabel), merchant: text(b.merchant, 80).toLowerCase(),
   category: text(b.category ?? 'general', 80).toLowerCase(), provider: b.provider ?? 'manual',
   title: text(b.title), promotionTermsKey: identifier(b.promotionTermsKey),
   entitlementType: b.entitlementType, totalValueCents: cents(b.totalValueCents), currency: b.currency,
   cycleStart: timestamp(b.cycleStart), cycleEnd: timestamp(b.cycleEnd),
   expiresAt: b.expiresAt === null ? null : timestamp(b.expiresAt ?? b.cycleEnd),
   cadence: b.cadence ?? 'monthly', minimumSpendCents: cents(b.minimumSpendCents ?? 0),
   perOrderCapCents: b.perOrderCapCents === undefined || b.perOrderCapCents === null ? null : cents(b.perOrderCapCents),
   maxRedemptions: b.maxRedemptions ?? 1
  };
  if (!['manual', 'cardpointers', 'uber', 'lyft', 'doordash'].includes(result.provider) || !TYPES.includes(result.entitlementType) || !['monthly', 'annual'].includes(result.cadence) || typeof result.currency !== 'string' || !/^[A-Z]{3}$/.test(result.currency)) throw new BenefitsError('invalid_benefit');
  if (!Number.isInteger(result.maxRedemptions) || result.maxRedemptions < 1 || result.maxRedemptions > 100) throw new BenefitsError('invalid_redemption_count');
  if (result.cycleEnd <= result.cycleStart || (result.expiresAt !== null && (result.expiresAt <= result.cycleStart || result.expiresAt > result.cycleEnd))) throw new BenefitsError('invalid_cycle');
  if ((result.expiresAt === null) !== (result.entitlementType === 'wallet_cash')) throw new BenefitsError('invalid_expiry');
  if (['statement_credit', 'membership_credit'].includes(result.entitlementType)) {
   if (result.totalValueCents === 0) throw new BenefitsError('invalid_statement_benefit');
   const window = resolveBenefitWindow(result, Date.parse(result.cycleStart));
   if (!window || window.start !== result.cycleStart || window.end !== result.cycleEnd) throw new BenefitsError('unsupported_statement_window');
  }
  if (result.provider === 'doordash' && result.entitlementType === 'promo_credit') {
   if (!['restaurant', 'non_restaurant'].includes(result.category) || !result.perOrderCapCents || result.totalValueCents !== result.perOrderCapCents * result.maxRedemptions) throw new BenefitsError('invalid_promo_units');
   normalizeDoorDashEntitlement({id, accountId: result.accountIdentity, category: result.category, label: result.title.slice(0, 120), startsAt: result.cycleStart, expiresAt: result.expiresAt, perOrderLimitCents: result.perOrderCapCents, maxRedemptions: result.maxRedemptions});
  }
  return result;
 });
 const byId = new Map(benefits.map(b => [b.id, b]));
 const seen = new Map();
 const evidence = [];
 for (const e of list(raw.evidence ?? [])) {
  object(e, ['referenceId', 'benefitId', 'kind', 'amountCents', 'occurredAt', 'subtotalCents', 'cardChargedCents', 'linkedChargeId']);
  const benefit = byId.get(e.benefitId);
  if (!benefit || !KINDS.includes(e.kind)) throw new BenefitsError('invalid_evidence_target');
  const value = {referenceId: identifier(e.referenceId), benefitId: benefit.id, kind: e.kind, amountCents: cents(e.amountCents ?? 0), occurredAt: timestamp(e.occurredAt)};
  if (Date.parse(value.occurredAt) > nowMs) throw new BenefitsError('future_evidence');
  if (value.kind.startsWith('tracker_') && value.occurredAt < benefit.cycleStart) throw new BenefitsError('invalid_tracker_window');
  if (e.subtotalCents !== undefined) value.subtotalCents = cents(e.subtotalCents);
  if (e.cardChargedCents !== undefined) value.cardChargedCents = cents(e.cardChargedCents);
  if (e.linkedChargeId !== undefined) value.linkedChargeId = identifier(e.linkedChargeId);
  const wallet = ['wallet_redemption', 'promo_redemption'].includes(value.kind);
  if (wallet && value.kind !== (benefit.entitlementType === 'promo_credit' ? 'promo_redemption' : ['wallet_credit', 'wallet_cash'].includes(benefit.entitlementType) ? 'wallet_redemption' : null)) throw new BenefitsError('wrong_evidence_mechanism');
  if (wallet && (['statement_credit', 'membership_credit'].includes(benefit.entitlementType) || value.occurredAt < benefit.cycleStart || value.occurredAt >= benefit.expiresAt || value.subtotalCents === undefined || value.cardChargedCents === undefined || value.amountCents > value.subtotalCents)) throw new BenefitsError('invalid_wallet_evidence');
  if (wallet && benefit.provider === 'uber') {
   try { classifyOrderFunding({totalCents: value.subtotalCents, uberCashCents: value.amountCents, cardChargedCents: value.cardChargedCents, promoCents: 0}); }
   catch { throw new BenefitsError('invalid_wallet_evidence'); }
  }
  if (['posted_charge', 'posted_credit', 'pending_charge', 'refund'].includes(value.kind) && !['statement_credit', 'membership_credit'].includes(benefit.entitlementType)) throw new BenefitsError('wrong_evidence_mechanism');
  const prior = seen.get(value.referenceId);
  if (prior) {
   if (JSON.stringify(prior) !== JSON.stringify(value)) throw new BenefitsError('conflicting_evidence_reference');
   continue;
  }
  seen.set(value.referenceId, value); evidence.push(value);
 }
 if (benefits.length + (raw.evidence ?? []).length + Object.keys(aliases).length > MAX_RECORDS) throw new BenefitsError('too_many_records');
 // Reject conflicting definitions rather than silently selecting the largest value.
 const identities = new Map();
 for (const b of benefits) {
  const key = benefitKey(b), prior = identities.get(key);
  if (prior && JSON.stringify({...prior, id: '', cardLabel: ''}) !== JSON.stringify({...b, id: '', cardLabel: ''})) throw new BenefitsError('conflicting_entitlement');
  identities.set(key, b);
 }
 return {benefits, evidence, accountAliases};
}
export function benefitKey(b) {
 // Append a case mask before the dashboard's case-insensitive tokenization.
 const opaque = value => value + value.replace(/./g, char => /[A-Z]/.test(char) ? 'b' : 'a');
 const key = computeBenefitDedupeKey({...b, merchant: `${b.merchant}_${b.currency}_${b.entitlementType}`, accountIdentity: opaque(b.accountIdentity), promotionTermsKey: opaque(b.promotionTermsKey), ownerId: 'owner', entitlementType: b.entitlementType === 'wallet_cash' ? 'wallet_credit' : b.entitlementType});
 // Preserve existing safe keys; bijectively encode unsafe digests without changing raw input validation.
 return key.replace(/#h:([0-9a-f]{32})$/, (_, digest) => '#h:' + (/(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/.test(digest) ? digest.replace(/./g, char => 'ghijklmnopqrstuv'[parseInt(char, 16)]) : digest));
}
export function applyConfirmation(state, raw, nowMs) {
 object(raw, ['benefitId', 'status', 'redeemedCents', 'remainingCents', 'observedAt']);
 const benefit = state.dataset.benefits.find(b => b.id === raw.benefitId);
 if (!benefit || !['verified_unused', 'verified_redeemed', 'unverified'].includes(raw.status)) throw new BenefitsError('invalid_confirmation');
 const redeemedCents = cents(raw.redeemedCents);
 const observedAt = timestamp(raw.observedAt);
 if (redeemedCents > benefit.totalValueCents || Date.parse(observedAt) > nowMs || observedAt < benefit.cycleStart) throw new BenefitsError('invalid_confirmation');
 const unitPromo = benefit.provider === 'doordash' && benefit.entitlementType === 'promo_credit';
 if (raw.status === 'verified_redeemed' && !unitPromo && redeemedCents !== benefit.totalValueCents || raw.status === 'verified_unused' && redeemedCents >= benefit.totalValueCents) throw new BenefitsError('conflicting_confirmation');
 const remainingCents = raw.status === 'unverified' ? null : raw.status === 'verified_redeemed' ? 0 : raw.remainingCents === undefined && !unitPromo ? benefit.totalValueCents - redeemedCents : cents(raw.remainingCents);
 if (remainingCents !== null && (remainingCents > benefit.totalValueCents - redeemedCents || raw.status === 'verified_unused' && remainingCents === 0 || !unitPromo && remainingCents + redeemedCents !== benefit.totalValueCents || unitPromo && remainingCents % benefit.perOrderCapCents !== 0)) throw new BenefitsError('conflicting_confirmation');
 const key = benefitKey(benefit);
 const previous = state.confirmations.find(c => c.key === key);
 if (previous && previous.observedAt > observedAt) throw new BenefitsError('stale_confirmation', 409);
 const unutilizedValueCents = remainingCents !== null ? benefit.totalValueCents - redeemedCents - remainingCents
  : previous?.unutilizedValueCents ?? (previous?.remainingCents != null ? benefit.totalValueCents - previous.redeemedCents - previous.remainingCents : 0);
 if (unutilizedValueCents > benefit.totalValueCents - redeemedCents) throw new BenefitsError('conflicting_confirmation');
 return {...state, confirmations: [...state.confirmations.filter(c => c.key !== key), {key, status: raw.status, redeemedCents, remainingCents, unutilizedValueCents, observedAt}]};
}

export async function composeBenefits(state, actor, nowMs = Date.now()) {
 if (actor?.role !== 'owner' || !actor.id) throw new BenefitsError('owner_required', 403);
 const records = state.dataset.benefits;
 const groups = new Map();
 for (const b of records) {
  const key = benefitKey(b);
  if (!groups.has(key)) groups.set(key, {benefit: b, ids: []});
  groups.get(key).ids.push(b.id);
 }
 const items = [];
 for (const [key, {benefit: b, ids}] of groups) {
  const evidence = state.dataset.evidence.filter(e => ids.includes(e.benefitId));
  let redeemed = 0, remaining = null, status = 'unverified', reason = 'Manual confirmation required';
  let pending = 0, unutilizedValueCents = 0;
  if (['statement_credit', 'membership_credit'].includes(b.entitlementType)) {
   const engine = createBenefitsReconciliationEngine({enabled: true, authorize: async principal => principal.id === actor.id && principal.role === 'owner', now: () => nowMs});
   let financial = evidence.filter(e => ['posted_charge', 'posted_credit', 'pending_charge', 'refund'].includes(e.kind));
   const earlyExpiry = b.expiresAt < b.cycleEnd;
   if (earlyExpiry) {
    const qualifyingCharges = financial.filter(e => e.kind === 'posted_charge' && e.occurredAt >= b.cycleStart && e.occurredAt < b.expiresAt);
    financial = financial.filter(e => {
     if (['posted_charge', 'pending_charge'].includes(e.kind)) return e.occurredAt < b.expiresAt;
     if (e.kind === 'posted_credit' && e.occurredAt >= b.expiresAt) return qualifyingCharges.some(c => c.occurredAt <= e.occurredAt && (!e.linkedChargeId || e.linkedChargeId === c.referenceId));
     return true;
    });
   }
   const transactions = financial.map(e => ({
    id: e.referenceId, benefitId: b.id, accountId: b.accountIdentity, amountCents: e.amountCents, merchant: b.merchant,
    type: e.kind === 'posted_credit' ? 'credit' : e.kind === 'refund' ? 'refund' : 'charge', status: e.kind === 'pending_charge' ? 'pending' : 'posted',
    postedAt: e.occurredAt, authorizedAt: e.occurredAt, ...(e.linkedChargeId ? {linkedChargeId: e.linkedChargeId} : {})
   }));
   const rejectedCredits = new Set();
   let retry;
   do {
    retry = false;
    const result = await engine.reconcile({benefits: [{id: b.id, accountId: b.accountIdentity, name: b.title, cadence: b.cadence, entitlementCents: b.totalValueCents, merchants: [b.merchant], creditDescriptors: [b.merchant], allowsWalletFunding: false}], transactions: transactions.filter(t => !rejectedCredits.has(t.id)), windowDate: b.cycleStart}, {principal: actor});
    if (!result.ok) throw new BenefitsError('reconciliation_failed', 503);
    const match = result.results[0];
    if (match?.entitlementCents !== b.totalValueCents || !Number.isSafeInteger(match.unreimbursedChargeCents)) throw new BenefitsError('invalid_statement_benefit');
    redeemed = match.verifiedRedeemedCents;
    pending = match.unreimbursedChargeCents + match.evidence.pendingTransactions.reduce((sum, e) => sum + e.amountCents, 0);
    reason = match.reason;
    if (earlyExpiry) {
     // Reuse reconciled net charges, including refunds, without reusing their credit capacity.
     const charges = match.evidence.postedCharges.map(c => ({...c, availableCents: c.netAmountCents}));
     redeemed = 0;
     // Reserve explicit targets before flexible credits, retaining posting-time eligibility below.
     const credits = [...match.evidence.postedCredits].sort((a, b) => Number(Boolean(b.linkedChargeId)) - Number(Boolean(a.linkedChargeId)));
     for (const credit of credits) {
      const eligible = charges.filter(c => c.postedAt <= credit.postedAt && (!credit.linkedChargeId || c.id === credit.linkedChargeId));
      if (credit.allocatedCents > eligible.reduce((sum, c) => sum + c.availableCents, 0)) {
       rejectedCredits.add(credit.id); retry = true; continue;
      }
      let unallocated = credit.allocatedCents;
      for (const charge of eligible) {
       const applied = Math.min(charge.availableCents, unallocated);
       charge.availableCents -= applied; unallocated -= applied;
      }
      redeemed += credit.allocatedCents;
     }
     if (rejectedCredits.size) reason = 'Credit exceeds eligible net charges; review unverified evidence';
     pending = Math.max(0, Math.min(b.totalValueCents, charges.reduce((sum, c) => sum + c.netAmountCents, 0)) - redeemed) + match.evidence.pendingTransactions.reduce((sum, e) => sum + e.amountCents, 0);
    }
    // Retry the same capped reconciliation without rejected credits so hidden eligible credits can surface.
   } while (retry);
   if (redeemed >= b.totalValueCents && b.totalValueCents > 0) { status = 'verified_redeemed'; remaining = 0; }
  } else {
   const redemptions = evidence.filter(e => ['wallet_redemption', 'promo_redemption'].includes(e.kind));
   if (b.provider === 'lyft' && redemptions.length) {
    const lyft = reconcileLyftEntitlement({
     entitlement: {id: b.id, label: b.title, mechanism: b.entitlementType === 'wallet_cash' ? 'lyft_cash' : 'in_app_promo', amountCents: b.totalValueCents, currency: b.currency, periodStart: b.cycleStart, expiresAt: b.expiresAt},
     receipts: redemptions.map(e => ({rideId: e.referenceId, entitlementId: b.id, occurredAt: e.occurredAt, currency: b.currency, subtotalCents: e.subtotalCents, inAppCreditCents: e.amountCents, lyftCashCents: b.entitlementType === 'wallet_cash' ? e.amountCents : 0, cardChargedCents: e.cardChargedCents})),
     nowMs
    });
    redeemed = lyft.redeemedCents ?? 0;
   } else if (b.provider === 'doordash' && b.entitlementType === 'promo_credit') {
    const adapter = createDoorDashBenefitsAdapter({
     enabled: true, authorize: async user => user.id === actor.id && user.role === 'owner', now: () => nowMs,
     store: {
      async listManualEntries() { return redemptions.filter(e => e.amountCents > 0).map(e => ({kind: 'redemption', idempotencyKey: e.referenceId, orderId: e.referenceId, entitlementId: b.id, accountId: b.accountIdentity, category: b.category, redeemedAt: e.occurredAt, promoAppliedCents: e.amountCents, cardChargeCents: e.cardChargedCents, subtotalCents: e.subtotalCents})); },
      async putManualEntryIfAbsent() { throw Error('Read-only composition'); }
     }
    });
    const result = await adapter.syncAndReconcile(actor, {entitlements: [{id: b.id, accountId: b.accountIdentity, category: b.category, label: b.title.slice(0, 120), startsAt: b.cycleStart, expiresAt: b.expiresAt, perOrderLimitCents: b.perOrderCapCents, maxRedemptions: b.maxRedemptions}]});
    if (!result.ok) throw new BenefitsError('reconciliation_failed', 503);
    const promo = result.entitlements[0];
    redeemed = promo.redeemedValueCents;
    if (promo.redemptionsRemaining === 0) { status = 'verified_redeemed'; remaining = 0; reason = 'All promotion units consumed (including forfeited remainder)'; }
    unutilizedValueCents = promo.redemptions.reduce((sum, e) => sum + e.unutilizedPerOrderCents, 0);
   } else redeemed = redemptions.reduce((sum, e) => sum + e.amountCents, 0);
   redeemed = Math.min(b.totalValueCents, redeemed);
   if (redeemed >= b.totalValueCents && b.totalValueCents > 0) { status = 'verified_redeemed'; remaining = 0; reason = 'Owner-attested redemption evidence'; }
  }
  const latestTracker = evidence.filter(e => e.kind.startsWith('tracker_')).sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || Number(a.kind === 'tracker_redeemed') - Number(b.kind === 'tracker_redeemed')).at(-1);
  const unusedTracker = latestTracker?.kind === 'tracker_unused' && nowMs - Date.parse(latestTracker.occurredAt) <= DAY ? latestTracker : null;
  if (status === 'unverified' && unusedTracker && !evidence.some(e => !e.kind.startsWith('tracker_'))) {
   status = 'likely_unused'; remaining = b.totalValueCents; reason = 'Owner-imported tracker suggests unused; not independently verified';
  }
  const confirmation = state.confirmations.find(c => c.key === key);
  const newestActivity = Math.max(0, ...evidence.filter(e => !e.kind.startsWith('tracker_')).map(e => Date.parse(e.occurredAt)));
  let redemptionObservedAt = Math.max(0, ...evidence.filter(e => ['posted_credit', 'wallet_redemption', 'promo_redemption'].includes(e.kind)).map(e => Date.parse(e.occurredAt)));
  if (confirmation && Date.parse(confirmation.observedAt) >= newestActivity) {
   redeemed = confirmation.redeemedCents;
   redemptionObservedAt = Date.parse(confirmation.observedAt);
   if (confirmation.remainingCents !== null) unutilizedValueCents = b.totalValueCents - redeemed - confirmation.remainingCents;
   else unutilizedValueCents = Math.max(unutilizedValueCents, confirmation.unutilizedValueCents ?? 0);
   if (confirmation.status === 'verified_redeemed' || nowMs - Date.parse(confirmation.observedAt) <= DAY) {
    status = confirmation.status;
    remaining = confirmation.remainingCents;
    reason = 'Owner manual confirmation';
   } else { status = 'unverified'; remaining = null; reason = 'Manual confirmation is stale'; }
  }
  const observedAt = [confirmation?.observedAt, ...evidence.map(e => e.occurredAt)].filter(Boolean).sort().at(-1) ?? null;
  const sourceState = observedAt ? nowMs - Date.parse(observedAt) <= DAY ? 'fresh' : 'stale' : 'unavailable';
  const dashboard = createBenefitsDashboard({enabled: true, resolveActor: async () => actor});
  const normalized = {...b, ownerId: actor.id, entitlementType: b.entitlementType === 'wallet_cash' ? 'wallet_credit' : b.entitlementType, expiresAt: b.expiresAt ?? b.cycleEnd, dedupeKey: key, perOrderCapCents: b.perOrderCapCents ?? undefined};
  const view = await dashboard.getDashboard(null, {benefits: [normalized], profile: state.profile});
  if (!view.ok) throw new BenefitsError('composition_failed', 503);
  const relevance = [...view.relevantBenefits, ...view.excludedBenefits][0].relevance;
  items.push({
   ...b, key, duplicateCount: ids.length - 1, status, redeemedValueCents: redeemed, remainingValueCents: remaining,
   pendingValueCents: pending, unutilizedValueCents, confidence: status.startsWith('verified_') ? 'high' : status === 'likely_unused' ? 'medium' : 'none', statusReason: reason,
   relevance, expired: b.expiresAt !== null && Date.parse(b.expiresAt) <= nowMs, informational: b.entitlementType === 'wallet_cash',
   sourceFreshness: {state: sourceState, observedAt}, evidence: evidence.map(e => ({...e, source: 'owner_attested_import'})),
   syncDrift: status === 'verified_redeemed' && latestTracker?.kind === 'tracker_unused' && Date.parse(latestTracker.occurredAt) >= redemptionObservedAt,
   manualFallbackRequired: status === 'unverified', writeCapability: 'manual_only'
  });
 }
 const totalsByCurrency = {};
 for (const item of items.filter(i => !i.informational)) {
  const t = totalsByCurrency[item.currency] ??= {verifiedRemainingCents: 0, likelyRemainingCents: 0, redeemedCents: 0, unknownCount: 0};
  if (!item.relevance.relevant) continue;
  t.redeemedCents += item.redeemedValueCents;
  if (item.remainingValueCents === null) t.unknownCount++;
  else if (!item.expired && item.status === 'verified_unused') t.verifiedRemainingCents += item.remainingValueCents;
  else if (!item.expired && item.status === 'likely_unused') t.likelyRemainingCents += item.remainingValueCents;
 }
 return {ok: true, generatedAt: new Date(nowMs).toISOString(), items, totalsByCurrency, settings: state.settings, profile: state.profile,
  capabilities: {cardpointers: 'manual_only', uber: 'manual_only', lyft: 'manual_only', doordash: 'manual_only', externalWrites: 'unsupported'}};
}

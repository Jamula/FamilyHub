// Unmounted and off by default. Accepts provider-neutral normalized benefit,
// reconciliation, and source-freshness records so it composes cleanly with
// provider integrations (#107-#111) once reviewed and mounted. Creates no
// routes, credentials, migrations, paid calls, or automatic purchases.

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_NOTE_LENGTH = 300;
const MAX_ID_LENGTH = 160;
const MAX_TEXT_LENGTH = 200;
const RAW_CARD_NUMBER_PATTERN = /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const PROHIBITED_PURCHASE_ACTIONS = new Set(['purchase', 'order', 'checkout', 'auto_purchase', 'spend']);

export const DEFAULT_FRESHNESS_MAX_AGE_MS = DAY_MS;

export const BENEFIT_STATUSES = Object.freeze({
 VERIFIED_REDEEMED: 'verified_redeemed',
 VERIFIED_UNUSED: 'verified_unused',
 LIKELY_UNUSED: 'likely_unused',
 UNVERIFIED: 'unverified'
});

export const CONFIDENCE_LEVELS = Object.freeze({
 HIGH: 'high',
 MEDIUM: 'medium',
 LOW: 'low',
 NONE: 'none'
});

export const FRESHNESS_STATES = Object.freeze({
 FRESH: 'fresh',
 STALE: 'stale',
 UNAVAILABLE: 'unavailable',
 MANUAL: 'manual'
});

export const SOURCE_STATES = Object.freeze({
 AVAILABLE: 'available',
 STALE: 'stale',
 DEGRADED: 'degraded',
 UNAVAILABLE: 'unavailable',
 MANUAL_ONLY: 'manual_only',
 UNSUPPORTED: 'unsupported'
});

export const CAPABILITY_STATES = Object.freeze({
 SUPPORTED: 'supported',
 MANUAL_ONLY: 'manual_only',
 UNSUPPORTED: 'unsupported'
});

export const ENTITLEMENT_TYPES = Object.freeze({
 STATEMENT_CREDIT: 'statement_credit',
 WALLET_CREDIT: 'wallet_credit',
 PROMO_CREDIT: 'promo_credit',
 MEMBERSHIP_CREDIT: 'membership_credit'
});

export const RELEVANCE_REASONS = Object.freeze({
 MATCHED_SUBSCRIPTION: 'matched_subscription',
 MATCHED_HABIT_MERCHANT: 'matched_habit_merchant',
 MATCHED_HABIT_CATEGORY: 'matched_habit_category',
 MUTED_BY_USER: 'muted_by_user',
 NON_HABIT_NO_UNNECESSARY_SPEND: 'non_habit_no_unnecessary_spend',
 REQUIRES_EXTRA_SPEND: 'requires_extra_spend'
});

export const WRITE_ACTIONS = Object.freeze({
 SYNC_REDEMPTION_STATUS: 'sync_redemption_status',
 MARK_REDEEMED: 'mark_redeemed',
 MARK_UNUSED: 'mark_unused',
 MANUAL_CONFIRMATION: 'manual_confirmation',
 DISPATCH_REMINDERS: 'dispatch_reminders'
});

export const REMINDER_DEFAULTS = Object.freeze({
 enabled: true,
 daysBeforeExpiry: 5,
 monthEndLeadDays: 5,
 minRemainingValueCents: 100,
 includeUnverified: false
});

const VALID_STATUSES = new Set(Object.values(BENEFIT_STATUSES));
const VALID_SOURCE_STATES = new Set(Object.values(SOURCE_STATES));
const VALID_CAPABILITIES = new Set(Object.values(CAPABILITY_STATES));
const VALID_ENTITLEMENT_TYPES = new Set(Object.values(ENTITLEMENT_TYPES));
const VALID_EXTERNAL_WRITE_ACTIONS = new Set([
 WRITE_ACTIONS.SYNC_REDEMPTION_STATUS,
 WRITE_ACTIONS.MARK_REDEEMED,
 WRITE_ACTIONS.MARK_UNUSED
]);
const VALID_MANUAL_STATUSES = new Set([
 BENEFIT_STATUSES.VERIFIED_REDEEMED,
 BENEFIT_STATUSES.VERIFIED_UNUSED
]);
const STATUS_SORT_RANK = Object.freeze({
 [BENEFIT_STATUSES.VERIFIED_UNUSED]: 0,
 [BENEFIT_STATUSES.LIKELY_UNUSED]: 1,
 [BENEFIT_STATUSES.UNVERIFIED]: 2,
 [BENEFIT_STATUSES.VERIFIED_REDEEMED]: 3
});
const CAPABILITY_RANK = Object.freeze({
 [CAPABILITY_STATES.SUPPORTED]: 2,
 [CAPABILITY_STATES.MANUAL_ONLY]: 1,
 [CAPABILITY_STATES.UNSUPPORTED]: 0
});

function isPlainObject(value) {
 if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
 const proto = Object.getPrototypeOf(value);
 return proto === Object.prototype || proto === null;
}

function assertSafeString(value, field, { maxLength = MAX_TEXT_LENGTH, allowEmpty = false, rejectCardNumber = true } = {}) {
 if (typeof value !== 'string') throw Error(`Invalid ${field}`);
 const trimmed = value.trim();
 if (!allowEmpty && !trimmed) throw Error(`Invalid ${field}`);
 if (trimmed.length > maxLength || FORBIDDEN_KEYS.has(trimmed)) throw Error(`Invalid ${field}`);
 if (rejectCardNumber && RAW_CARD_NUMBER_PATTERN.test(trimmed)) throw Error(`Sensitive card number pattern rejected in ${field}`);
 return trimmed;
}

function normalizeToken(value, field, maxLength = MAX_ID_LENGTH) {
 return assertSafeString(value, field, { maxLength }).toLowerCase();
}

function parseIsoTimestamp(value, field) {
 if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
  throw Error(`Invalid ISO timestamp for ${field}`);
 }
 const ms = Date.parse(value);
 if (!Number.isFinite(ms)) throw Error(`Invalid ISO timestamp for ${field}`);
 return { iso: new Date(ms).toISOString(), ms };
}

function assertNonNegativeCents(value, field) {
 if (!Number.isSafeInteger(value) || value < 0) throw Error(`Invalid cent amount for ${field}`);
 return value;
}

function emitSafe(onEvent, event) {
 if (typeof onEvent !== 'function') return;
 try {
  const result = onEvent(Object.freeze(event));
  if (result && typeof result.then === 'function') {
   result.then(undefined, () => {});
  }
 } catch {
  // Telemetry must never alter or repeat a domain operation.
 }
}

function deepFreeze(value) {
 if (!value || typeof value !== 'object') return value;
 if (Array.isArray(value)) {
  for (const item of value) deepFreeze(item);
 } else {
  for (const key of Object.keys(value)) deepFreeze(value[key]);
 }
 return Object.freeze(value);
}

function compactHash128(text) {
 const MASK = (1n << 64n) - 1n;
 let h1 = 0xcbf29ce484222325n;
 let h2 = 0x84222325cbf29ce4n;
 for (let i = 0; i < text.length; i++) {
  const c = BigInt(text.charCodeAt(i));
  h1 = ((h1 ^ c) * 0x100000001b3n) & MASK;
  h2 = ((h2 ^ (c + BigInt(i))) * 0x100000001b3n) & MASK;
 }
 return h1.toString(16).padStart(16, '0') + h2.toString(16).padStart(16, '0');
}

function encodeDedupePart(value) {
 return value.replace(/%/g, '%25').replace(/\|/g, '%7c');
}

export function computeBenefitDedupeKey(record) {
 if (!isPlainObject(record)) throw Error('Invalid benefit record');
 if (record.dedupeKey !== undefined) {
  return normalizeToken(record.dedupeKey, 'dedupeKey', 240);
 }
 const ownerId = encodeDedupePart(record.ownerId !== undefined ? normalizeToken(record.ownerId, 'ownerId') : 'owner');
 const accountIdentity = encodeDedupePart(normalizeToken(record.accountIdentity, 'accountIdentity'));
 const merchant = encodeDedupePart(normalizeToken(record.merchant, 'merchant'));
 const entitlementType = record.entitlementType ?? ENTITLEMENT_TYPES.STATEMENT_CREDIT;
 if (!VALID_ENTITLEMENT_TYPES.has(entitlementType)) throw Error('Invalid entitlementType');
 const termsKey = encodeDedupePart(normalizeToken(record.promotionTermsKey ?? record.title, 'promotionTermsKey'));
 const cycleStart = parseIsoTimestamp(record.cycleStart, 'cycleStart').iso.toLowerCase();
 const cycleEnd = parseIsoTimestamp(record.cycleEnd, 'cycleEnd').iso.toLowerCase();
 const rawKey = `${ownerId}|${accountIdentity}|${merchant}|${entitlementType}|${termsKey}|${cycleStart}|${cycleEnd}`;
 if (rawKey.length <= 240) return rawKey;
 return `${rawKey.slice(0, 200)}#h:${compactHash128(rawKey)}`;
}

function normalizeEvidenceList(items, defaultSource) {
 if (items === undefined) return [];
 if (!Array.isArray(items)) throw Error('Invalid evidence list');
 const seen = new Set();
 const result = [];
 for (const item of items) {
  if (!isPlainObject(item)) throw Error('Invalid evidence item');
  const source = normalizeToken(item.source ?? defaultSource, 'evidence.source');
  const kind = normalizeToken(item.kind, 'evidence.kind');
  const summary = assertSafeString(item.summary, 'evidence.summary', { maxLength: MAX_NOTE_LENGTH });
  const recordedAt = item.recordedAt !== undefined && item.recordedAt !== null
   ? parseIsoTimestamp(item.recordedAt, 'evidence.recordedAt').iso
   : null;
  const amountCents = item.amountCents !== undefined && item.amountCents !== null
   ? assertNonNegativeCents(item.amountCents, 'evidence.amountCents')
   : null;
  const referenceId = item.referenceId !== undefined && item.referenceId !== null
   ? assertSafeString(item.referenceId, 'evidence.referenceId', { maxLength: MAX_ID_LENGTH })
   : null;
  const authoritative = item.authoritative === true;
  const key = `${source}|${kind}|${referenceId ?? ''}|${recordedAt ?? ''}|${amountCents ?? ''}|${summary}`;
  if (seen.has(key)) continue;
  seen.add(key);
  result.push({ source, kind, summary, recordedAt, amountCents, referenceId, authoritative });
 }
 return result;
}

function normalizeBenefit(raw, defaultOwnerId) {
 if (!isPlainObject(raw)) throw Error('Invalid benefit record');
 const id = assertSafeString(raw.id, 'benefit.id', { maxLength: MAX_ID_LENGTH });
 const ownerId = raw.ownerId !== undefined ? normalizeToken(raw.ownerId, 'benefit.ownerId') : defaultOwnerId;
 const accountIdentity = normalizeToken(raw.accountIdentity, 'benefit.accountIdentity');
 const cardId = raw.cardId !== undefined ? assertSafeString(raw.cardId, 'benefit.cardId', { maxLength: MAX_ID_LENGTH }) : accountIdentity;
 const cardLabel = assertSafeString(raw.cardLabel ?? cardId, 'benefit.cardLabel');
 const provider = normalizeToken(raw.provider ?? raw.sourceId ?? 'unknown', 'benefit.provider');
 const sourceId = normalizeToken(raw.sourceId ?? provider, 'benefit.sourceId');
 const merchant = normalizeToken(raw.merchant, 'benefit.merchant');
 const category = normalizeToken(raw.category ?? 'general', 'benefit.category');
 const entitlementType = raw.entitlementType ?? ENTITLEMENT_TYPES.STATEMENT_CREDIT;
 if (!VALID_ENTITLEMENT_TYPES.has(entitlementType)) throw Error('Invalid benefit.entitlementType');
 const title = assertSafeString(raw.title, 'benefit.title');
 const promotionTermsKey = normalizeToken(raw.promotionTermsKey ?? title, 'benefit.promotionTermsKey');
 const totalValueCents = assertNonNegativeCents(raw.totalValueCents, 'benefit.totalValueCents');
 const perOrderCapCents = raw.perOrderCapCents !== undefined && raw.perOrderCapCents !== null
  ? assertNonNegativeCents(raw.perOrderCapCents, 'benefit.perOrderCapCents')
  : null;
 const minimumSpendCents = raw.minimumSpendCents !== undefined && raw.minimumSpendCents !== null
  ? assertNonNegativeCents(raw.minimumSpendCents, 'benefit.minimumSpendCents')
  : 0;
 const cycleStart = parseIsoTimestamp(raw.cycleStart, 'benefit.cycleStart');
 const cycleEnd = parseIsoTimestamp(raw.cycleEnd, 'benefit.cycleEnd');
 const expiresAt = parseIsoTimestamp(raw.expiresAt ?? raw.cycleEnd, 'benefit.expiresAt');
 if (cycleEnd.ms <= cycleStart.ms) throw Error('benefit.cycleEnd must be after benefit.cycleStart');
 if (expiresAt.ms < cycleStart.ms) throw Error('benefit.expiresAt must not precede benefit.cycleStart');
 const reportedStatus = raw.reportedStatus ?? null;
 if (reportedStatus !== null && !VALID_STATUSES.has(reportedStatus)) throw Error('Invalid benefit.reportedStatus');
 const reportedRedeemedCents = raw.reportedRedeemedCents !== undefined && raw.reportedRedeemedCents !== null
  ? assertNonNegativeCents(raw.reportedRedeemedCents, 'benefit.reportedRedeemedCents')
  : null;
 const writeCapability = raw.writeCapability ?? CAPABILITY_STATES.MANUAL_ONLY;
 if (!VALID_CAPABILITIES.has(writeCapability)) throw Error('Invalid benefit.writeCapability');
 const dedupeKey = computeBenefitDedupeKey({
  dedupeKey: raw.dedupeKey,
  ownerId,
  accountIdentity,
  merchant,
  entitlementType,
  promotionTermsKey,
  cycleStart: cycleStart.iso,
  cycleEnd: cycleEnd.iso
 });
 const evidence = normalizeEvidenceList(raw.evidence, sourceId);
 return {
  id,
  dedupeKey,
  ownerId,
  accountIdentity,
  cardId,
  cardLabel,
  provider,
  sourceId,
  merchant,
  category,
  entitlementType,
  title,
  promotionTermsKey,
  totalValueCents,
  perOrderCapCents,
  minimumSpendCents,
  cycleStart: cycleStart.iso,
  cycleStartMs: cycleStart.ms,
  cycleEnd: cycleEnd.iso,
  cycleEndMs: cycleEnd.ms,
  expiresAt: expiresAt.iso,
  expiresAtMs: expiresAt.ms,
  reportedStatus,
  reportedRedeemedCents,
  writeCapability,
  evidence
 };
}

function normalizeReconciliation(raw) {
 if (!isPlainObject(raw)) throw Error('Invalid reconciliation record');
 const id = raw.id !== undefined ? assertSafeString(raw.id, 'reconciliation.id', { maxLength: MAX_ID_LENGTH }) : null;
 const benefitId = raw.benefitId !== undefined && raw.benefitId !== null
  ? assertSafeString(raw.benefitId, 'reconciliation.benefitId', { maxLength: MAX_ID_LENGTH })
  : null;
 const dedupeKey = raw.dedupeKey !== undefined && raw.dedupeKey !== null
  ? normalizeToken(raw.dedupeKey, 'reconciliation.dedupeKey', 240)
  : null;
 if (!benefitId && !dedupeKey) throw Error('Reconciliation must reference benefitId or dedupeKey');
 const status = raw.status ?? BENEFIT_STATUSES.UNVERIFIED;
 if (!VALID_STATUSES.has(status)) throw Error('Invalid reconciliation.status');
 const sourceId = normalizeToken(raw.sourceId ?? 'reconciliation', 'reconciliation.sourceId');
 const redeemedCents = assertNonNegativeCents(raw.redeemedCents ?? 0, 'reconciliation.redeemedCents');
 const pendingCents = assertNonNegativeCents(raw.pendingCents ?? 0, 'reconciliation.pendingCents');
 const walletFundedCents = assertNonNegativeCents(raw.walletFundedCents ?? 0, 'reconciliation.walletFundedCents');
 const missingCardCharge = raw.missingCardCharge === true;
 const authoritative = raw.authoritative !== false;
 const reconciledAt = raw.reconciledAt !== undefined && raw.reconciledAt !== null
  ? parseIsoTimestamp(raw.reconciledAt, 'reconciliation.reconciledAt')
  : null;
 const referenceId = raw.referenceId !== undefined && raw.referenceId !== null
  ? assertSafeString(raw.referenceId, 'reconciliation.referenceId', { maxLength: MAX_ID_LENGTH })
  : null;
 const redemptionEvents = [];
 if (raw.redemptionEvents !== undefined) {
  if (!Array.isArray(raw.redemptionEvents)) throw Error('Invalid reconciliation.redemptionEvents');
  for (const ev of raw.redemptionEvents) {
   if (!isPlainObject(ev)) throw Error('Invalid redemption event');
   const evRef = assertSafeString(ev.referenceId, 'redemptionEvent.referenceId', { maxLength: MAX_ID_LENGTH });
   const amountCents = assertNonNegativeCents(ev.amountCents, 'redemptionEvent.amountCents');
   const pending = ev.pending === true;
   const kind = normalizeToken(ev.kind ?? 'posted_credit', 'redemptionEvent.kind');
   const postedAt = ev.postedAt !== undefined && ev.postedAt !== null
    ? parseIsoTimestamp(ev.postedAt, 'redemptionEvent.postedAt').iso
    : null;
   redemptionEvents.push({ referenceId: evRef, amountCents, pending, kind, postedAt });
  }
 }
 const evidence = normalizeEvidenceList(raw.evidence, sourceId);
 return {
  id,
  benefitId,
  dedupeKey,
  status,
  sourceId,
  redeemedCents,
  pendingCents,
  walletFundedCents,
  missingCardCharge,
  authoritative,
  reconciledAt: reconciledAt?.iso ?? null,
  reconciledAtMs: reconciledAt?.ms ?? 0,
  referenceId,
  redemptionEvents,
  evidence
 };
}

function normalizeSources(sourcesInput, nowMs, defaultMaxAgeMs) {
 const map = new Map();
 if (sourcesInput === undefined) return map;
 if (!Array.isArray(sourcesInput)) throw Error('Invalid sources list');
 for (const raw of sourcesInput) {
  if (!isPlainObject(raw)) throw Error('Invalid source record');
  const sourceId = normalizeToken(raw.sourceId, 'source.sourceId');
  const provider = normalizeToken(raw.provider ?? sourceId, 'source.provider');
  const declaredState = raw.state ?? SOURCE_STATES.UNAVAILABLE;
  if (!VALID_SOURCE_STATES.has(declaredState)) throw Error('Invalid source.state');
  const maxAgeMs = raw.maxAgeMs !== undefined && raw.maxAgeMs !== null
   ? assertNonNegativeCents(raw.maxAgeMs, 'source.maxAgeMs')
   : defaultMaxAgeMs;
  const lastSynced = raw.lastSyncedAt !== undefined && raw.lastSyncedAt !== null
   ? parseIsoTimestamp(raw.lastSyncedAt, 'source.lastSyncedAt')
   : null;
  const ageMs = lastSynced ? Math.max(0, nowMs - lastSynced.ms) : null;
  let freshnessState;
  if (declaredState === SOURCE_STATES.UNAVAILABLE || declaredState === SOURCE_STATES.UNSUPPORTED) {
   freshnessState = FRESHNESS_STATES.UNAVAILABLE;
  } else if (declaredState === SOURCE_STATES.MANUAL_ONLY) {
   freshnessState = FRESHNESS_STATES.MANUAL;
  } else if (declaredState === SOURCE_STATES.STALE) {
   freshnessState = FRESHNESS_STATES.STALE;
  } else if (!lastSynced) {
   freshnessState = FRESHNESS_STATES.UNAVAILABLE;
  } else if (ageMs > maxAgeMs) {
   freshnessState = FRESHNESS_STATES.STALE;
  } else {
   freshnessState = FRESHNESS_STATES.FRESH;
  }
  const caps = isPlainObject(raw.capabilities) ? raw.capabilities : {};
  const readCap = caps.read ?? (declaredState === SOURCE_STATES.UNSUPPORTED ? CAPABILITY_STATES.UNSUPPORTED : declaredState === SOURCE_STATES.MANUAL_ONLY ? CAPABILITY_STATES.MANUAL_ONLY : CAPABILITY_STATES.SUPPORTED);
  const writeCap = caps.write ?? CAPABILITY_STATES.MANUAL_ONLY;
  if (!VALID_CAPABILITIES.has(readCap) || !VALID_CAPABILITIES.has(writeCap)) throw Error('Invalid source capabilities');
  const reason = raw.reason !== undefined && raw.reason !== null
   ? assertSafeString(raw.reason, 'source.reason', { maxLength: MAX_NOTE_LENGTH })
   : null;
  map.set(sourceId, {
   sourceId,
   provider,
   declaredState,
   freshnessState,
   lastSyncedAt: lastSynced?.iso ?? null,
   ageMs,
   maxAgeMs,
   capabilities: { read: readCap, write: writeCap },
   reason
  });
 }
 return map;
}

function normalizeProfile(profileInput) {
 if (profileInput === undefined || profileInput === null) {
  return { subscriptions: new Map(), habitMerchants: new Map(), habitCategories: new Set(), mutedMerchants: new Set(), mutedCategories: new Set() };
 }
 if (!isPlainObject(profileInput)) throw Error('Invalid spending profile');
 const subscriptions = new Map();
 if (profileInput.subscriptions !== undefined) {
  if (!Array.isArray(profileInput.subscriptions)) throw Error('Invalid profile.subscriptions');
  for (const item of profileInput.subscriptions) {
   if (typeof item === 'string') {
    subscriptions.set(normalizeToken(item, 'profile.subscription'), { active: true, monthlySpendCents: null });
   } else if (isPlainObject(item)) {
    const merchant = normalizeToken(item.merchant, 'profile.subscription.merchant');
    const active = item.active !== false;
    const monthlySpendCents = item.monthlySpendCents !== undefined && item.monthlySpendCents !== null
     ? assertNonNegativeCents(item.monthlySpendCents, 'profile.subscription.monthlySpendCents')
     : null;
    if (active) subscriptions.set(merchant, { active: true, monthlySpendCents });
   } else {
    throw Error('Invalid profile.subscription');
   }
  }
 }
 const habitMerchants = new Map();
 if (profileInput.habitMerchants !== undefined) {
  if (!Array.isArray(profileInput.habitMerchants)) throw Error('Invalid profile.habitMerchants');
  for (const item of profileInput.habitMerchants) {
   if (typeof item === 'string') {
    habitMerchants.set(normalizeToken(item, 'profile.habitMerchant'), { typicalSpendCents: null });
   } else if (isPlainObject(item)) {
    const merchant = normalizeToken(item.merchant, 'profile.habitMerchant.merchant');
    const typicalSpendCents = item.typicalSpendCents !== undefined && item.typicalSpendCents !== null
     ? assertNonNegativeCents(item.typicalSpendCents, 'profile.habitMerchant.typicalSpendCents')
     : null;
    habitMerchants.set(merchant, { typicalSpendCents });
   } else {
    throw Error('Invalid profile.habitMerchant');
   }
  }
 }
 const toTokenSet = (arr, field) => {
  const out = new Set();
  if (arr === undefined) return out;
  if (!Array.isArray(arr)) throw Error(`Invalid ${field}`);
  for (const item of arr) out.add(normalizeToken(item, field));
  return out;
 };
 return {
  subscriptions,
  habitMerchants,
  habitCategories: toTokenSet(profileInput.habitCategories, 'profile.habitCategories'),
  mutedMerchants: toTokenSet(profileInput.mutedMerchants, 'profile.mutedMerchants'),
  mutedCategories: toTokenSet(profileInput.mutedCategories, 'profile.mutedCategories')
 };
}

function normalizeReminderConfig(configInput) {
 if (configInput === undefined || configInput === null) return { ...REMINDER_DEFAULTS };
 if (!isPlainObject(configInput)) throw Error('Invalid reminderConfig');
 const enabled = configInput.enabled ?? REMINDER_DEFAULTS.enabled;
 const daysBeforeExpiry = configInput.daysBeforeExpiry ?? REMINDER_DEFAULTS.daysBeforeExpiry;
 const monthEndLeadDays = configInput.monthEndLeadDays ?? REMINDER_DEFAULTS.monthEndLeadDays;
 const minRemainingValueCents = configInput.minRemainingValueCents ?? REMINDER_DEFAULTS.minRemainingValueCents;
 const includeUnverified = configInput.includeUnverified ?? REMINDER_DEFAULTS.includeUnverified;
 if (typeof enabled !== 'boolean' || typeof includeUnverified !== 'boolean') throw Error('Invalid reminderConfig flags');
 if (!Number.isSafeInteger(daysBeforeExpiry) || daysBeforeExpiry < 1 || daysBeforeExpiry > 31) throw Error('Invalid reminderConfig.daysBeforeExpiry');
 if (!Number.isSafeInteger(monthEndLeadDays) || monthEndLeadDays < 1 || monthEndLeadDays > 31) throw Error('Invalid reminderConfig.monthEndLeadDays');
 assertNonNegativeCents(minRemainingValueCents, 'reminderConfig.minRemainingValueCents');
 return { enabled, daysBeforeExpiry, monthEndLeadDays, minRemainingValueCents, includeUnverified };
}

function evaluateRelevance(benefit, profile) {
 if (profile.mutedMerchants.has(benefit.merchant) || profile.mutedCategories.has(benefit.category)) {
  return {
   relevant: false,
   score: 0,
   reason: RELEVANCE_REASONS.MUTED_BY_USER,
   recommendedAction: 'skip_do_not_spend',
   requiresExtraSpend: false
  };
 }
 const sub = profile.subscriptions.get(benefit.merchant);
 if (sub) {
  const requiresExtraSpend = benefit.minimumSpendCents > benefit.totalValueCents &&
   (sub.monthlySpendCents === null || sub.monthlySpendCents < benefit.minimumSpendCents);
  if (requiresExtraSpend) {
   return {
    relevant: false,
    score: 0,
    reason: RELEVANCE_REASONS.REQUIRES_EXTRA_SPEND,
    recommendedAction: 'skip_do_not_spend',
    requiresExtraSpend: true
   };
  }
  return {
   relevant: true,
   score: 100,
   reason: RELEVANCE_REASONS.MATCHED_SUBSCRIPTION,
   recommendedAction: 'verify_existing_subscription_credit',
   requiresExtraSpend: false
  };
 }
 const habit = profile.habitMerchants.get(benefit.merchant);
 if (habit) {
  const requiresExtraSpend = benefit.minimumSpendCents > benefit.totalValueCents &&
   (habit.typicalSpendCents === null || habit.typicalSpendCents < benefit.minimumSpendCents);
  if (requiresExtraSpend) {
   return {
    relevant: false,
    score: 0,
    reason: RELEVANCE_REASONS.REQUIRES_EXTRA_SPEND,
    recommendedAction: 'skip_do_not_spend',
    requiresExtraSpend: true
   };
  }
  return {
   relevant: true,
   score: 80,
   reason: RELEVANCE_REASONS.MATCHED_HABIT_MERCHANT,
   recommendedAction: 'apply_to_normal_spend',
   requiresExtraSpend: false
  };
 }
 if (profile.habitCategories.has(benefit.category)) {
  if (benefit.minimumSpendCents > benefit.totalValueCents) {
   return {
    relevant: false,
    score: 0,
    reason: RELEVANCE_REASONS.REQUIRES_EXTRA_SPEND,
    recommendedAction: 'skip_do_not_spend',
    requiresExtraSpend: true
   };
  }
  return {
   relevant: true,
   score: 60,
   reason: RELEVANCE_REASONS.MATCHED_HABIT_CATEGORY,
   recommendedAction: 'apply_to_normal_spend',
   requiresExtraSpend: false
  };
 }
 return {
  relevant: false,
  score: 0,
  reason: RELEVANCE_REASONS.NON_HABIT_NO_UNNECESSARY_SPEND,
  recommendedAction: 'skip_do_not_spend',
  requiresExtraSpend: true
 };
}

function evaluateBenefitFreshness(sourceIds, sourcesMap, manualConfirmation, nowMs, defaultMaxAgeMs) {
 const linked = [];
 const degradedSources = [];
 let latestSyncIso = null;
 let latestSyncMs = -1;
 let anyFresh = false;
 let anyStale = false;
 let anyManual = false;
 for (const sid of sourceIds) {
  const src = sourcesMap.get(sid);
  if (!src) {
   degradedSources.push(sid);
   linked.push({ sourceId: sid, freshnessState: FRESHNESS_STATES.UNAVAILABLE, lastSyncedAt: null, reason: 'Source status not reported' });
   continue;
  }
  linked.push({ sourceId: src.sourceId, freshnessState: src.freshnessState, lastSyncedAt: src.lastSyncedAt, reason: src.reason });
  if (src.lastSyncedAt) {
   const ms = Date.parse(src.lastSyncedAt);
   if (ms > latestSyncMs) {
    latestSyncMs = ms;
    latestSyncIso = src.lastSyncedAt;
   }
  }
  if (src.freshnessState === FRESHNESS_STATES.FRESH) anyFresh = true;
  else if (src.freshnessState === FRESHNESS_STATES.STALE) {
   anyStale = true;
   degradedSources.push(sid);
  } else if (src.freshnessState === FRESHNESS_STATES.MANUAL) {
   anyManual = true;
  } else {
   degradedSources.push(sid);
  }
 }
 const manualFresh = manualConfirmation ? (nowMs - Date.parse(manualConfirmation.confirmedAt)) <= defaultMaxAgeMs : false;
 let state;
 if (anyFresh) state = FRESHNESS_STATES.FRESH;
 else if (manualFresh) state = FRESHNESS_STATES.MANUAL;
 else if (anyStale) state = FRESHNESS_STATES.STALE;
 else if (anyManual) state = FRESHNESS_STATES.MANUAL;
 else state = FRESHNESS_STATES.UNAVAILABLE;
 return {
  state,
  lastSyncedAt: latestSyncIso,
  manualConfirmedAt: manualConfirmation?.confirmedAt ?? null,
  manualFresh,
  degradedSources,
  sources: linked
 };
}

function shouldReplaceEvent(existing, incoming) {
 if (existing.pending && !incoming.pending) return true;
 if (!existing.pending && incoming.pending) return false;
 const existingMs = existing.postedAt ? Date.parse(existing.postedAt) : 0;
 const incomingMs = incoming.postedAt ? Date.parse(incoming.postedAt) : 0;
 return incomingMs > existingMs;
}

function aggregateReconciliations(recs, totalValueCents, sourcesMap) {
 const isSourceFresh = sid => sourcesMap.get(sid)?.freshnessState === FRESHNESS_STATES.FRESH;
 const eventMap = new Map();
 const refSummaryMap = new Map();
 const cumulativeBySource = new Map();
 let missingCardCharge = false;
 let anyAuthoritativeVerifiedRedeemed = false;
 let anyAuthoritativeFreshUnused = false;
 let anyFreshLikelyUnused = false;
 let latestVerifiedRedeemedAtMs = 0;
 let latestAuthoritativeRedeemedAtMs = 0;
 let latestAuthoritativeFreshUnusedAtMs = 0;
 const evidence = [];
 const sourceIds = new Set();

 for (const rec of recs) {
  sourceIds.add(rec.sourceId);
  const sourceFresh = isSourceFresh(rec.sourceId);
  if (rec.missingCardCharge) missingCardCharge = true;
  if (rec.authoritative && rec.status === BENEFIT_STATUSES.VERIFIED_REDEEMED) {
   anyAuthoritativeVerifiedRedeemed = true;
   if (rec.reconciledAtMs > latestVerifiedRedeemedAtMs) latestVerifiedRedeemedAtMs = rec.reconciledAtMs;
  }
  if (rec.authoritative && rec.status === BENEFIT_STATUSES.VERIFIED_UNUSED && sourceFresh && !rec.missingCardCharge) {
   anyAuthoritativeFreshUnused = true;
   if (rec.reconciledAtMs > latestAuthoritativeFreshUnusedAtMs) latestAuthoritativeFreshUnusedAtMs = rec.reconciledAtMs;
  }
  if (rec.status === BENEFIT_STATUSES.LIKELY_UNUSED && sourceFresh) {
   anyFreshLikelyUnused = true;
  }
  for (const ev of rec.evidence) evidence.push(ev);

  let recPostedAmount = 0;
  if (rec.redemptionEvents.length > 0) {
   for (const ev of rec.redemptionEvents) {
    if (!ev.pending) recPostedAmount += ev.amountCents;
    const enrichedEv = { ...ev, authoritative: rec.authoritative, sourceFresh };
    const prevEv = eventMap.get(ev.referenceId);
    if (!prevEv || shouldReplaceEvent(prevEv, enrichedEv) || (prevEv.pending === enrichedEv.pending && !prevEv.authoritative && enrichedEv.authoritative)) {
     eventMap.set(ev.referenceId, enrichedEv);
    }
   }
  } else if (rec.referenceId) {
   recPostedAmount = Math.max(rec.redeemedCents, rec.walletFundedCents);
   const prev = refSummaryMap.get(rec.referenceId);
   const prevPosted = prev ? Math.max(prev.redeemedCents, prev.walletFundedCents) : 0;
   const upgradePendingToPosted = prev && prevPosted === 0 && recPostedAmount > 0;
   const keepExistingPosted = prev && prevPosted > 0 && recPostedAmount === 0;
   if (!prev || upgradePendingToPosted || (!keepExistingPosted && rec.reconciledAtMs >= prev.reconciledAtMs)) {
    refSummaryMap.set(rec.referenceId, {
     redeemedCents: rec.redeemedCents,
     pendingCents: rec.pendingCents,
     walletFundedCents: rec.walletFundedCents,
     reconciledAtMs: rec.reconciledAtMs,
     authoritative: rec.authoritative,
     sourceFresh
    });
   }
  } else {
   recPostedAmount = Math.max(rec.redeemedCents, rec.walletFundedCents);
   const prev = cumulativeBySource.get(rec.sourceId);
   if (!prev || rec.reconciledAtMs >= prev.reconciledAtMs) {
    cumulativeBySource.set(rec.sourceId, {
     redeemedCents: rec.redeemedCents,
     pendingCents: rec.pendingCents,
     walletFundedCents: rec.walletFundedCents,
     reconciledAtMs: rec.reconciledAtMs,
     authoritative: rec.authoritative,
     sourceFresh
    });
   }
  }
  if (rec.authoritative && recPostedAmount > 0 && rec.reconciledAtMs > latestAuthoritativeRedeemedAtMs) {
   latestAuthoritativeRedeemedAtMs = rec.reconciledAtMs;
  }
 }

 let eventRedeemedCents = 0;
 let authEventRedeemedCents = 0;
 let eventPendingCents = 0;
 let freshEventPendingCents = 0;
 let eventWalletCents = 0;
 let authEventWalletCents = 0;

 // Reconcile reference summaries with events sharing the same referenceId:
 // a posted reference summary supersedes a pending event with the same referenceId.
 const supersededPendingEventRefs = new Set();
 let distinctRefRedeemedCents = 0;
 let authDistinctRefRedeemedCents = 0;
 let distinctRefPendingCents = 0;
 let freshDistinctRefPendingCents = 0;
 let distinctRefWalletCents = 0;
 let authDistinctRefWalletCents = 0;

 for (const [refId, entry] of refSummaryMap.entries()) {
  const refPosted = Math.max(entry.redeemedCents, entry.walletFundedCents);
  const existingEv = eventMap.get(refId);
  if (existingEv) {
   if (existingEv.pending && refPosted > 0) {
    supersededPendingEventRefs.add(refId);
   } else {
    continue;
   }
  }
  distinctRefRedeemedCents += refPosted;
  if (entry.authoritative) {
   authDistinctRefRedeemedCents += refPosted;
   authDistinctRefWalletCents += entry.walletFundedCents;
  }
  distinctRefPendingCents += entry.pendingCents;
  if (entry.sourceFresh) freshDistinctRefPendingCents += entry.pendingCents;
  distinctRefWalletCents += entry.walletFundedCents;
 }

 for (const [refId, ev] of eventMap.entries()) {
  if (supersededPendingEventRefs.has(refId)) continue;
  if (ev.pending) {
   eventPendingCents += ev.amountCents;
   if (ev.sourceFresh) freshEventPendingCents += ev.amountCents;
  } else {
   eventRedeemedCents += ev.amountCents;
   if (ev.authoritative) authEventRedeemedCents += ev.amountCents;
   if (ev.kind.includes('wallet')) {
    eventWalletCents += ev.amountCents;
    if (ev.authoritative) authEventWalletCents += ev.amountCents;
   }
  }
 }

 let maxCumulativeRedeemedCents = 0;
 let maxAuthCumulativeRedeemedCents = 0;
 let maxCumulativePendingCents = 0;
 let maxFreshCumulativePendingCents = 0;
 let maxCumulativeWalletCents = 0;
 let maxAuthCumulativeWalletCents = 0;
 for (const entry of cumulativeBySource.values()) {
  const posted = Math.max(entry.redeemedCents, entry.walletFundedCents);
  // Add distinct posted events/ref summaries dated strictly AFTER this cumulative snapshot's reconciledAt cutoff.
  let postSnapEvents = 0;
  let postSnapAuthEvents = 0;
  let postSnapWallet = 0;
  let postSnapAuthWallet = 0;
  for (const [refId, ev] of eventMap.entries()) {
   if (supersededPendingEventRefs.has(refId) || ev.pending) continue;
   const evMs = ev.postedAt ? Date.parse(ev.postedAt) : 0;
   if (evMs > entry.reconciledAtMs) {
    postSnapEvents += ev.amountCents;
    if (ev.authoritative) postSnapAuthEvents += ev.amountCents;
    if (ev.kind.includes('wallet')) {
     postSnapWallet += ev.amountCents;
     if (ev.authoritative) postSnapAuthWallet += ev.amountCents;
    }
   }
  }
  for (const [refId, ref] of refSummaryMap.entries()) {
   const existingEv = eventMap.get(refId);
   if (existingEv && !supersededPendingEventRefs.has(refId)) continue;
   const refPosted = Math.max(ref.redeemedCents, ref.walletFundedCents);
   if (refPosted > 0 && ref.reconciledAtMs > entry.reconciledAtMs) {
    postSnapEvents += refPosted;
    postSnapWallet += ref.walletFundedCents;
    if (ref.authoritative) {
     postSnapAuthEvents += refPosted;
     postSnapAuthWallet += ref.walletFundedCents;
    }
   }
  }
  maxCumulativeRedeemedCents = Math.max(maxCumulativeRedeemedCents, posted + postSnapEvents);
  maxCumulativePendingCents = Math.max(maxCumulativePendingCents, entry.pendingCents);
  if (entry.sourceFresh) maxFreshCumulativePendingCents = Math.max(maxFreshCumulativePendingCents, entry.pendingCents);
  maxCumulativeWalletCents = Math.max(maxCumulativeWalletCents, entry.walletFundedCents + postSnapWallet);
  if (entry.authoritative) {
   maxAuthCumulativeRedeemedCents = Math.max(maxAuthCumulativeRedeemedCents, posted + postSnapAuthEvents);
   maxAuthCumulativeWalletCents = Math.max(maxAuthCumulativeWalletCents, entry.walletFundedCents + postSnapAuthWallet);
  }
 }

 const redeemedValueCents = Math.min(
  totalValueCents,
  Math.max(eventRedeemedCents + distinctRefRedeemedCents, maxCumulativeRedeemedCents)
 );
 const authoritativeRedeemedValueCents = Math.min(
  totalValueCents,
  Math.max(authEventRedeemedCents + authDistinctRefRedeemedCents, maxAuthCumulativeRedeemedCents)
 );
 const pendingValueCents = Math.max(eventPendingCents + distinctRefPendingCents, maxCumulativePendingCents);
 const freshPendingValueCents = Math.max(freshEventPendingCents + freshDistinctRefPendingCents, maxFreshCumulativePendingCents);
 const walletFundedValueCents = Math.min(
  totalValueCents,
  Math.max(eventWalletCents + distinctRefWalletCents, maxCumulativeWalletCents)
 );
 const authoritativeWalletFundedValueCents = Math.min(
  totalValueCents,
  Math.max(authEventWalletCents + authDistinctRefWalletCents, maxAuthCumulativeWalletCents)
 );

 return {
  redeemedValueCents,
  authoritativeRedeemedValueCents,
  pendingValueCents,
  freshPendingValueCents,
  walletFundedValueCents,
  authoritativeWalletFundedValueCents,
  missingCardCharge,
  anyAuthoritativeVerifiedRedeemed,
  anyAuthoritativeFreshUnused,
  anyFreshLikelyUnused,
  latestVerifiedRedeemedAtMs,
  latestAuthoritativeRedeemedAtMs,
  latestAuthoritativeFreshUnusedAtMs,
  evidence,
  sourceIds
 };
}

function resolveBenefitState(group, recs, sourcesMap, manualConfirmation, nowMs, defaultMaxAgeMs) {
 const isSourceFresh = sid => sourcesMap.get(sid)?.freshnessState === FRESHNESS_STATES.FRESH;
 const recSummary = aggregateReconciliations(recs, group.totalValueCents, sourcesMap);
 const allSourceIds = new Set([...group.sourceIds, ...recSummary.sourceIds]);
 const freshness = evaluateBenefitFreshness(allSourceIds, sourcesMap, manualConfirmation, nowMs, defaultMaxAgeMs);

 const combinedEvidence = normalizeEvidenceList([
  ...group.evidence,
  ...recSummary.evidence,
  ...(manualConfirmation
   ? [{
    source: 'manual',
    kind: 'manual_confirmation',
    recordedAt: manualConfirmation.confirmedAt,
    summary: manualConfirmation.note || `Manual confirmation: ${manualConfirmation.status}`,
    amountCents: manualConfirmation.redeemedValueCents,
    referenceId: manualConfirmation.confirmationId,
    authoritative: true
   }]
   : [])
 ], group.provider);

 const hasAutomatedFreshSource = freshness.sources.some(s => s.freshnessState === FRESHNESS_STATES.FRESH);
 const hasFreshTrackerUnused = group.reportedObservations.some(
  obs => obs.status === BENEFIT_STATUSES.VERIFIED_UNUSED && isSourceFresh(obs.sourceId)
 );
 const hasFreshTrackerLikelyUnused = group.reportedObservations.some(
  obs => obs.status === BENEFIT_STATUSES.LIKELY_UNUSED && isSourceFresh(obs.sourceId)
 );
 const hasFreshTrackerRedeemed = group.reportedObservations.some(
  obs => obs.status === BENEFIT_STATUSES.VERIFIED_REDEEMED && isSourceFresh(obs.sourceId)
 );
 const trackerReportedUnused = group.reportedObservations.some(
  obs => obs.status === BENEFIT_STATUSES.VERIFIED_UNUSED || obs.status === BENEFIT_STATUSES.LIKELY_UNUSED
 );
 const trackerReportedRedeemed = group.reportedObservations.some(
  obs => obs.status === BENEFIT_STATUSES.VERIFIED_REDEEMED
 );

 let freshTrackerRedeemedCents = null;
 for (const obs of group.reportedObservations) {
  if (obs.redeemedCents !== null && isSourceFresh(obs.sourceId)) {
   freshTrackerRedeemedCents = freshTrackerRedeemedCents === null
    ? obs.redeemedCents
    : Math.max(freshTrackerRedeemedCents, obs.redeemedCents);
  }
 }

 let redeemedValueCents = recSummary.authoritativeRedeemedValueCents;
 if (freshTrackerRedeemedCents !== null) {
  redeemedValueCents = Math.min(group.totalValueCents, Math.max(redeemedValueCents, freshTrackerRedeemedCents));
 }

 let status;
 let confidence;
 let remainingValueConfidence;
 let manualFallbackRequired = false;
 let statusReason;

 const manualConfirmedAtMs = manualConfirmation ? Date.parse(manualConfirmation.confirmedAt) : 0;
 const newerAuthoritativeRedemption = recSummary.anyAuthoritativeVerifiedRedeemed && recSummary.latestVerifiedRedeemedAtMs > manualConfirmedAtMs;
 const newerPartialAuthoritativeRedemption = recSummary.latestAuthoritativeRedeemedAtMs > manualConfirmedAtMs && recSummary.authoritativeRedeemedValueCents > 0;
 const authoritativeFullRedemption = group.totalValueCents > 0 && recSummary.authoritativeRedeemedValueCents >= group.totalValueCents;
 const fullReconciledRedemption = authoritativeFullRedemption &&
  (recSummary.latestAuthoritativeRedeemedAtMs > manualConfirmedAtMs || !manualConfirmation);
 const manualUnusedSupersededOrStale = Boolean(
  manualConfirmation &&
  manualConfirmation.status === BENEFIT_STATUSES.VERIFIED_UNUSED &&
  (!freshness.manualFresh || (recSummary.anyAuthoritativeFreshUnused && recSummary.latestAuthoritativeFreshUnusedAtMs > manualConfirmedAtMs))
 );
 const useManualBranch = Boolean(
  manualConfirmation &&
  !newerAuthoritativeRedemption &&
  !fullReconciledRedemption &&
  !manualUnusedSupersededOrStale
 );

 if (useManualBranch) {
  if (manualConfirmation.status === BENEFIT_STATUSES.VERIFIED_REDEEMED) {
   status = BENEFIT_STATUSES.VERIFIED_REDEEMED;
   redeemedValueCents = group.totalValueCents;
   confidence = CONFIDENCE_LEVELS.HIGH;
   remainingValueConfidence = 'verified';
   statusReason = 'Confirmed redeemed by owner';
  } else {
   status = BENEFIT_STATUSES.VERIFIED_UNUSED;
   if (newerPartialAuthoritativeRedemption) {
    redeemedValueCents = Math.min(group.totalValueCents, Math.max(manualConfirmation.redeemedValueCents ?? 0, redeemedValueCents));
   } else {
    redeemedValueCents = Math.min(group.totalValueCents, manualConfirmation.redeemedValueCents ?? redeemedValueCents);
   }
   confidence = CONFIDENCE_LEVELS.HIGH;
   remainingValueConfidence = 'verified';
   statusReason = newerPartialAuthoritativeRedemption
    ? 'Confirmed unused by owner; updated with newer partial posted redemption'
    : 'Confirmed unused by owner';
  }
 } else if (
  recSummary.anyAuthoritativeVerifiedRedeemed ||
  authoritativeFullRedemption ||
  ((hasFreshTrackerRedeemed || (group.totalValueCents > 0 && freshTrackerRedeemedCents !== null && freshTrackerRedeemedCents >= group.totalValueCents)) &&
   !recSummary.anyAuthoritativeFreshUnused)
 ) {
  status = BENEFIT_STATUSES.VERIFIED_REDEEMED;
  redeemedValueCents = group.totalValueCents;
  confidence = CONFIDENCE_LEVELS.HIGH;
  remainingValueConfidence = 'verified';
  statusReason = recSummary.authoritativeWalletFundedValueCents > 0
   ? 'Verified redeemed via wallet/promotional balance'
   : 'Verified redeemed via posted transaction or authoritative source';
 } else if (recSummary.missingCardCharge && !recSummary.anyAuthoritativeFreshUnused) {
  status = BENEFIT_STATUSES.UNVERIFIED;
  confidence = CONFIDENCE_LEVELS.LOW;
  remainingValueConfidence = 'unverified';
  manualFallbackRequired = true;
  statusReason = 'Absent card charge does not prove unused; wallet or promo funding may apply';
 } else if (!hasAutomatedFreshSource) {
  status = BENEFIT_STATUSES.UNVERIFIED;
  confidence = (freshness.state === FRESHNESS_STATES.STALE || (manualConfirmation && !freshness.manualFresh))
   ? CONFIDENCE_LEVELS.LOW
   : CONFIDENCE_LEVELS.NONE;
  remainingValueConfidence = 'unverified';
  manualFallbackRequired = true;
  statusReason = (manualConfirmation && !freshness.manualFresh)
   ? 'Manual confirmation is stale; re-confirmation required'
   : freshness.state === FRESHNESS_STATES.STALE
    ? 'Connected source is stale; manual check required'
    : 'Source unavailable or manual-only; manual confirmation required';
 } else if (
  recSummary.anyAuthoritativeFreshUnused ||
  (hasFreshTrackerUnused && !recSummary.anyFreshLikelyUnused && !recSummary.missingCardCharge && recSummary.pendingValueCents === 0)
 ) {
  status = BENEFIT_STATUSES.VERIFIED_UNUSED;
  confidence = CONFIDENCE_LEVELS.HIGH;
  remainingValueConfidence = 'verified';
  statusReason = 'Verified unused by fresh authoritative source';
 } else if (recSummary.anyFreshLikelyUnused || hasFreshTrackerLikelyUnused || recSummary.freshPendingValueCents > 0) {
  status = BENEFIT_STATUSES.LIKELY_UNUSED;
  confidence = CONFIDENCE_LEVELS.MEDIUM;
  remainingValueConfidence = 'estimated';
  statusReason = recSummary.freshPendingValueCents > 0
   ? 'Pending charge/credit observed; awaiting posted settlement'
   : 'Fresh source shows no redemption yet';
 } else {
  status = BENEFIT_STATUSES.UNVERIFIED;
  confidence = CONFIDENCE_LEVELS.LOW;
  remainingValueConfidence = 'unverified';
  manualFallbackRequired = true;
  statusReason = (manualConfirmation && !freshness.manualFresh)
   ? 'Manual confirmation is stale; re-confirmation required'
   : 'Insufficient evidence to confirm redemption status';
 }

 const remainingValueCents = status === BENEFIT_STATUSES.VERIFIED_REDEEMED
  ? 0
  : Math.max(0, group.totalValueCents - redeemedValueCents);

 const syncDrift = (status === BENEFIT_STATUSES.VERIFIED_REDEEMED && trackerReportedUnused) ||
  (status === BENEFIT_STATUSES.VERIFIED_UNUSED && trackerReportedRedeemed);

 const providerWriteCapabilities = new Map(group.providerWriteCapabilities);
 for (const sid of allSourceIds) {
  const src = sourcesMap.get(sid);
  if (!src) continue;
  const srcProvider = src.provider ?? sid;
  const prevCap = providerWriteCapabilities.get(srcProvider);
  if (prevCap !== undefined && CAPABILITY_RANK[src.capabilities.write] > CAPABILITY_RANK[prevCap]) {
   providerWriteCapabilities.set(srcProvider, src.capabilities.write);
  }
 }
 const effectiveWriteCapability = providerWriteCapabilities.get(group.provider) ?? group.writeCapability;
 const sortedProviderCaps = {};
 for (const key of [...providerWriteCapabilities.keys()].sort()) {
  sortedProviderCaps[key] = providerWriteCapabilities.get(key);
 }

 return {
  dedupeKey: group.dedupeKey,
  ownerId: group.ownerId,
  accountIdentity: group.accountIdentity,
  cardId: group.cardId,
  cardLabel: group.cardLabel,
  provider: group.provider,
  sourceIds: [...allSourceIds].sort(),
  mergedRecordIds: [...group.recordIds].sort(),
  duplicateCount: Math.max(0, group.recordIds.size - 1),
  merchant: group.merchant,
  category: group.category,
  entitlementType: group.entitlementType,
  title: group.title,
  promotionTermsKey: group.promotionTermsKey,
  totalValueCents: group.totalValueCents,
  redeemedValueCents,
  remainingValueCents,
  pendingValueCents: recSummary.pendingValueCents,
  walletFundedValueCents: recSummary.walletFundedValueCents,
  perOrderCapCents: group.perOrderCapCents,
  minimumSpendCents: group.minimumSpendCents,
  cycleStart: group.cycleStart,
  cycleEnd: group.cycleEnd,
  expiresAt: group.expiresAt,
  expiresAtMs: group.expiresAtMs,
  status,
  confidence,
  remainingValueConfidence,
  statusReason,
  manualFallbackRequired,
  syncDrift,
  valueDiscrepancy: group.valueDiscrepancy,
  writeCapability: effectiveWriteCapability,
  providerWriteCapabilities: sortedProviderCaps,
  freshness,
  evidence: combinedEvidence
 };
}

function buildManualWriteSteps(benefit, targetProvider, targetStatus) {
 return [
  `Open ${targetProvider} directly using your own session (no credentials are stored or automated here).`,
  `Locate "${benefit.title}" on ${benefit.cardLabel} for cycle ending ${benefit.cycleEnd}.`,
  `Update its redemption status to "${targetStatus}" manually or record a manual confirmation in Family Hub.`
 ];
}

export function createInMemoryBenefitStores() {
 const confirmations = new Map();
 const reminders = new Map();
 const writes = new Map();
 return Object.freeze({
  confirmationStore: Object.freeze({
   async list(ownerId) {
    const out = [];
    for (const rec of confirmations.values()) {
     if (rec.ownerId === ownerId) out.push(rec);
    }
    return out;
   },
   async saveIfAbsent(ownerId, record) {
    const key = `${ownerId}:${record.confirmationId}`;
    const existing = confirmations.get(key);
    if (existing) return { saved: false, existing };
    confirmations.set(key, record);
    return { saved: true, record };
   }
  }),
  reminderStore: Object.freeze({
   async reserve(key, record) {
    const existing = reminders.get(key);
    if (existing && (existing.state === 'reserved' || existing.state === 'delivered')) {
     return { reserved: false, existing };
    }
    const next = { ...record, state: 'reserved' };
    reminders.set(key, next);
    return { reserved: true, record: next };
   },
   async markDelivered(key, meta) {
    const existing = reminders.get(key);
    if (!existing) return;
    reminders.set(key, { ...existing, state: 'delivered', deliveredAt: meta.deliveredAt });
   },
   async markFailed(key, reason) {
    const existing = reminders.get(key);
    if (!existing) return;
    reminders.set(key, { ...existing, state: 'failed', lastError: reason });
   },
   async get(key) {
    return reminders.get(key) ?? null;
   }
  }),
  writeStore: Object.freeze({
   async get(requestId) {
    return writes.get(requestId) ?? null;
   },
   async claim(requestId, { fingerprint }) {
    const existing = writes.get(requestId);
    if (existing) {
     return { claimed: false, state: existing.state, existing };
    }
    writes.set(requestId, { state: 'pending', fingerprint, record: null });
    return { claimed: true };
   },
   async complete(requestId, { fingerprint, record }) {
    writes.set(requestId, { state: 'completed', fingerprint, record });
    return record;
   },
   async release(requestId, { fingerprint }) {
    const existing = writes.get(requestId);
    if (existing && existing.state === 'pending' && existing.fingerprint === fingerprint) {
     writes.delete(requestId);
    }
   }
  })
 });
}

export function createBenefitsDashboard(options = {}) {
 if (!isPlainObject(options)) throw Error('Invalid benefits dashboard configuration');
 const {
  enabled = false,
  resolveActor,
  authorizeRead,
  loadSnapshot,
  confirmationStore,
  reminderStore,
  reminderSink,
  writeStore,
  writeProvider,
  providerWriteCapabilities,
  resolveWriteCapability,
  verifyConsent,
  now = () => Date.now(),
  defaultFreshnessMaxAgeMs = DEFAULT_FRESHNESS_MAX_AGE_MS,
  onEvent
 } = options;

 if (typeof enabled !== 'boolean') throw Error('Invalid benefits dashboard configuration: enabled must be boolean');
 if (!enabled) {
  const disabledResult = deepFreeze({
   ok: false,
   status: 503,
   code: 'benefits_dashboard_disabled',
   error: 'Benefits dashboard is disabled'
  });
  return Object.freeze({
   enabled: false,
   async getDashboard() { return disabledResult; },
   async planExpiryReminders() { return disabledResult; },
   async dispatchExpiryReminders() { return disabledResult; },
   async confirmBenefit() { return disabledResult; },
   async requestWriteAction() { return disabledResult; }
  });
 }

 if (typeof resolveActor !== 'function') throw Error('Invalid benefits dashboard configuration: resolveActor required');
 if (authorizeRead !== undefined && typeof authorizeRead !== 'function') throw Error('Invalid authorizeRead');
 if (loadSnapshot !== undefined && typeof loadSnapshot !== 'function') throw Error('Invalid loadSnapshot');
 if (reminderSink !== undefined && typeof reminderSink !== 'function') throw Error('Invalid reminderSink');
 if (writeProvider !== undefined && typeof writeProvider !== 'function') throw Error('Invalid writeProvider');
 if (resolveWriteCapability !== undefined && typeof resolveWriteCapability !== 'function') throw Error('Invalid resolveWriteCapability');
 const configuredProviderCaps = new Map();
 if (providerWriteCapabilities !== undefined) {
  if (!isPlainObject(providerWriteCapabilities)) throw Error('Invalid providerWriteCapabilities');
  for (const [prov, cap] of Object.entries(providerWriteCapabilities)) {
   const normProv = normalizeToken(prov, 'providerWriteCapabilities key');
   if (!VALID_CAPABILITIES.has(cap)) throw Error('Invalid providerWriteCapabilities value');
   configuredProviderCaps.set(normProv, cap);
  }
 }
 if (verifyConsent !== undefined && typeof verifyConsent !== 'function') throw Error('Invalid verifyConsent');
 if (typeof now !== 'function') throw Error('Invalid now clock');
 assertNonNegativeCents(defaultFreshnessMaxAgeMs, 'defaultFreshnessMaxAgeMs');

 const defaultStores = createInMemoryBenefitStores();
 const confirmations = confirmationStore ?? defaultStores.confirmationStore;
 const reminders = reminderStore ?? defaultStores.reminderStore;
 const writes = writeStore ?? defaultStores.writeStore;
 const inFlightConfirmations = new Map();
 const inFlightReminders = new Map();
 const inFlightWrites = new Map();

 async function authenticate(session, { requireOwner = false, targetOwnerId } = {}) {
  let actor;
  try {
   actor = await resolveActor(session);
  } catch {
   emitSafe(onEvent, { type: 'benefits.auth_error' });
   return { ok: false, status: 403, code: 'authorization_denied', error: 'Authorization denied' };
  }
  if (!isPlainObject(actor) || typeof actor.id !== 'string' || !actor.id.trim() || typeof actor.role !== 'string' || actor.active === false) {
   emitSafe(onEvent, { type: 'benefits.auth_denied', reason: 'invalid_actor' });
   return { ok: false, status: 403, code: 'authorization_denied', error: 'Authorization denied' };
  }
  const actorId = actor.id.trim().toLowerCase();
  if (targetOwnerId !== undefined && (typeof targetOwnerId !== 'string' || !targetOwnerId.trim())) {
   return { ok: false, status: 400, code: 'invalid_owner_id', error: 'Invalid ownerId' };
  }
  const effectiveOwnerId = targetOwnerId ? targetOwnerId.trim().toLowerCase() : actorId;

  if (requireOwner) {
   if (actor.role !== 'owner' || effectiveOwnerId !== actorId) {
    emitSafe(onEvent, { type: 'benefits.auth_denied', reason: 'owner_required', role: actor.role });
    return { ok: false, status: 403, code: 'owner_authorization_required', error: 'Owner authorization required' };
   }
   return { ok: true, actor: { id: actorId, role: actor.role }, ownerId: effectiveOwnerId };
  }

  if (actor.role === 'owner') {
   if (effectiveOwnerId !== actorId) {
    emitSafe(onEvent, { type: 'benefits.auth_denied', reason: 'cross_owner_read_denied', role: actor.role });
    return { ok: false, status: 403, code: 'authorization_denied', error: 'Authorization denied' };
   }
   return { ok: true, actor: { id: actorId, role: actor.role }, ownerId: effectiveOwnerId };
  }
  if (actor.role === 'child' || effectiveOwnerId !== actorId || typeof authorizeRead !== 'function') {
   emitSafe(onEvent, { type: 'benefits.auth_denied', reason: 'member_read_denied', role: actor.role });
   return { ok: false, status: 403, code: 'authorization_denied', error: 'Authorization denied' };
  }
  let allowed = false;
  try {
   allowed = (await authorizeRead(Object.freeze({ id: actorId, role: actor.role }), Object.freeze({ ownerId: effectiveOwnerId }))) === true;
  } catch {
   allowed = false;
  }
  if (!allowed) {
   emitSafe(onEvent, { type: 'benefits.auth_denied', reason: 'policy_denied', role: actor.role });
   return { ok: false, status: 403, code: 'authorization_denied', error: 'Authorization denied' };
  }
  return { ok: true, actor: { id: actorId, role: actor.role }, ownerId: effectiveOwnerId };
 }

 async function validateExplicitConsent(actor, expected, consent, nowMs) {
  if (!isPlainObject(consent) || consent.approved !== true) {
   return { ok: false, status: 403, code: 'explicit_consent_required', error: 'Explicit user consent is required for this action' };
  }
  let requestId, expiresAt;
  try {
   requestId = assertSafeString(consent.requestId, 'consent.requestId', { maxLength: MAX_ID_LENGTH });
   expiresAt = parseIsoTimestamp(consent.expiresAt, 'consent.expiresAt');
  } catch {
   return { ok: false, status: 400, code: 'invalid_consent', error: 'Invalid consent payload' };
  }
  if (expiresAt.ms <= nowMs) {
   return { ok: false, status: 403, code: 'consent_expired', error: 'User consent has expired' };
  }
  const consentActorId = typeof consent.actorId === 'string' ? consent.actorId.trim().toLowerCase() : '';
  const consentDedupeKey = typeof consent.benefitDedupeKey === 'string' ? consent.benefitDedupeKey.trim().toLowerCase() : '';
  const consentProvider = typeof consent.targetProvider === 'string' ? consent.targetProvider.trim().toLowerCase() : '';
  if (
   consentActorId !== actor.id ||
   consent.action !== expected.action ||
   consentDedupeKey !== expected.benefitDedupeKey ||
   consentProvider !== expected.targetProvider ||
   consent.targetStatus !== expected.targetStatus
  ) {
   return { ok: false, status: 403, code: 'consent_scope_mismatch', error: 'Consent does not match the requested write action' };
  }
  if (typeof verifyConsent === 'function') {
   let verified = false;
   try {
    verified = (await verifyConsent(actor, expected.action, Object.freeze({ ...expected }), Object.freeze({ ...consent }))) === true;
   } catch {
    verified = false;
   }
   if (!verified) {
    return { ok: false, status: 403, code: 'consent_verification_failed', error: 'Consent verification failed' };
   }
  }
  return { ok: true, requestId, expiresAt: expiresAt.iso };
 }

 async function buildDashboardView(actor, ownerId, input) {
  const nowMs = now();
  if (!Number.isFinite(nowMs)) throw Error('Invalid clock timestamp');
  if (input !== undefined && !isPlainObject(input)) throw Error('Invalid dashboard input');
  let snapshot = input;
  if ((input === undefined || input.benefits === undefined) && typeof loadSnapshot === 'function') {
   let loaded;
   try {
    loaded = await loadSnapshot(Object.freeze({ ...actor }), Object.freeze({ ownerId }));
   } catch {
    emitSafe(onEvent, { type: 'benefits.snapshot_load_error' });
    const loaderError = Error('Benefit sources are temporarily unavailable; use manual confirmation');
    loaderError.publicStatus = 503;
    loaderError.publicCode = 'snapshot_unavailable';
    throw loaderError;
   }
   snapshot = { ...(isPlainObject(loaded) ? loaded : {}), ...(isPlainObject(input) ? input : {}) };
  }
  if (!isPlainObject(snapshot)) throw Error('Invalid dashboard input');
  if (!Array.isArray(snapshot.benefits)) throw Error('Invalid benefits array');
  if (snapshot.reconciliations !== undefined && !Array.isArray(snapshot.reconciliations)) throw Error('Invalid reconciliations array');

  const sourcesMap = normalizeSources(snapshot.sources, nowMs, defaultFreshnessMaxAgeMs);
  const profile = normalizeProfile(snapshot.profile);

  // Deduplicate benefits for this ownerId only (strict per-owner isolation).
  const groups = new Map();
  const benefitIdToDedupeKey = new Map();
  let duplicateRecordsCollapsed = 0;

  for (const rawBenefit of snapshot.benefits) {
   const b = normalizeBenefit(rawBenefit, ownerId);
   if (b.ownerId !== ownerId) continue;
   benefitIdToDedupeKey.set(b.id, b.dedupeKey);
   const existing = groups.get(b.dedupeKey);
   const observation = {
    sourceId: b.sourceId,
    status: b.reportedStatus,
    redeemedCents: b.reportedRedeemedCents
   };
   if (!existing) {
    groups.set(b.dedupeKey, {
     dedupeKey: b.dedupeKey,
     ownerId: b.ownerId,
     accountIdentity: b.accountIdentity,
     cardId: b.cardId,
     cardLabel: b.cardLabel,
     provider: b.provider,
     sourceIds: new Set([b.sourceId]),
     recordIds: new Set([b.id]),
     merchant: b.merchant,
     category: b.category,
     entitlementType: b.entitlementType,
     title: b.title,
     promotionTermsKey: b.promotionTermsKey,
     totalValueCents: b.totalValueCents,
     perOrderCapCents: b.perOrderCapCents,
     minimumSpendCents: b.minimumSpendCents,
     cycleStart: b.cycleStart,
     cycleEnd: b.cycleEnd,
     expiresAt: b.expiresAt,
     expiresAtMs: b.expiresAtMs,
     reportedObservations: [observation],
     writeCapability: b.writeCapability,
     providerWriteCapabilities: new Map([[b.provider, b.writeCapability]]),
     valueDiscrepancy: false,
     evidence: [...b.evidence]
    });
   } else {
    duplicateRecordsCollapsed++;
    existing.recordIds.add(b.id);
    existing.sourceIds.add(b.sourceId);
    existing.reportedObservations.push(observation);
    if (b.totalValueCents !== existing.totalValueCents) {
     existing.valueDiscrepancy = true;
     existing.totalValueCents = Math.max(existing.totalValueCents, b.totalValueCents);
    }
    existing.minimumSpendCents = Math.max(existing.minimumSpendCents, b.minimumSpendCents);
    const prevProvCap = existing.providerWriteCapabilities.get(b.provider);
    if (prevProvCap === undefined || CAPABILITY_RANK[b.writeCapability] > CAPABILITY_RANK[prevProvCap]) {
     existing.providerWriteCapabilities.set(b.provider, b.writeCapability);
    }
    if (b.provider === existing.provider && CAPABILITY_RANK[b.writeCapability] > CAPABILITY_RANK[existing.writeCapability]) {
     existing.writeCapability = b.writeCapability;
    }
    if (b.expiresAtMs < existing.expiresAtMs) {
     existing.expiresAt = b.expiresAt;
     existing.expiresAtMs = b.expiresAtMs;
    }
    for (const ev of b.evidence) existing.evidence.push(ev);
   }
  }

  // Group reconciliations by canonical dedupeKey.
  const recsByKey = new Map();
  for (const rawRec of snapshot.reconciliations ?? []) {
   const rec = normalizeReconciliation(rawRec);
   const key = rec.dedupeKey ?? (rec.benefitId ? benefitIdToDedupeKey.get(rec.benefitId) : null);
   if (!key || !groups.has(key)) continue;
   if (!recsByKey.has(key)) recsByKey.set(key, []);
   recsByKey.get(key).push(rec);
  }

  // Load latest stored manual confirmation per benefit for this owner.
  let storedConfirmations;
  try {
   storedConfirmations = await confirmations.list(ownerId);
  } catch {
   emitSafe(onEvent, { type: 'benefits.confirmation_store_error' });
   const storeErr = Error('Confirmation store is temporarily unavailable');
   storeErr.publicStatus = 503;
   storeErr.publicCode = 'confirmation_store_unavailable';
   throw storeErr;
  }
  const manualByKey = new Map();
  for (const conf of storedConfirmations ?? []) {
   if (!conf || conf.ownerId !== ownerId) continue;
   const prev = manualByKey.get(conf.benefitDedupeKey);
   if (!prev || Date.parse(conf.confirmedAt) >= Date.parse(prev.confirmedAt)) {
    manualByKey.set(conf.benefitDedupeKey, conf);
   }
  }

  const relevantBenefits = [];
  const excludedBenefits = [];
  const byStatus = {
   [BENEFIT_STATUSES.VERIFIED_REDEEMED]: 0,
   [BENEFIT_STATUSES.VERIFIED_UNUSED]: 0,
   [BENEFIT_STATUSES.LIKELY_UNUSED]: 0,
   [BENEFIT_STATUSES.UNVERIFIED]: 0
  };
  let verifiedRemainingValueCents = 0;
  let likelyRemainingValueCents = 0;
  let unverifiedValueCents = 0;
  let expiredUnusedValueCents = 0;
  let redeemedValueCents = 0;
  let excludedIrrelevantValueCents = 0;
  let manualActionRequiredCount = 0;
  let syncDriftCount = 0;

  for (const group of groups.values()) {
   const resolved = resolveBenefitState(
    group,
    recsByKey.get(group.dedupeKey) ?? [],
    sourcesMap,
    manualByKey.get(group.dedupeKey) ?? null,
    nowMs,
    defaultFreshnessMaxAgeMs
   );
   const relevance = evaluateRelevance(resolved, profile);
   const expired = resolved.expiresAtMs <= nowMs;
   const { expiresAtMs: _ignored, ...publicBenefit } = resolved;
   const item = { ...publicBenefit, expired, relevance };

   if (relevance.relevant) {
    relevantBenefits.push(item);
    byStatus[item.status]++;
    redeemedValueCents += item.redeemedValueCents;
    if (expired && item.status !== BENEFIT_STATUSES.VERIFIED_REDEEMED) {
     expiredUnusedValueCents += item.remainingValueCents;
    } else if (item.status === BENEFIT_STATUSES.VERIFIED_UNUSED) {
     verifiedRemainingValueCents += item.remainingValueCents;
    } else if (item.status === BENEFIT_STATUSES.LIKELY_UNUSED) {
     likelyRemainingValueCents += item.remainingValueCents;
    } else if (item.status === BENEFIT_STATUSES.UNVERIFIED) {
     unverifiedValueCents += item.remainingValueCents;
    }
    if (item.manualFallbackRequired) manualActionRequiredCount++;
    if (item.syncDrift) syncDriftCount++;
   } else {
    excludedBenefits.push(item);
    if (!expired) excludedIrrelevantValueCents += item.remainingValueCents;
   }
  }

  relevantBenefits.sort((a, b) => {
   const rankDiff = STATUS_SORT_RANK[a.status] - STATUS_SORT_RANK[b.status];
   if (rankDiff !== 0) return rankDiff;
   const scoreDiff = b.relevance.score - a.relevance.score;
   if (scoreDiff !== 0) return scoreDiff;
   const expDiff = Date.parse(a.expiresAt) - Date.parse(b.expiresAt);
   if (expDiff !== 0) return expDiff;
   const valDiff = b.remainingValueCents - a.remainingValueCents;
   if (valDiff !== 0) return valDiff;
   return a.dedupeKey.localeCompare(b.dedupeKey);
  });
  excludedBenefits.sort((a, b) => a.dedupeKey.localeCompare(b.dedupeKey));

  const sources = [...sourcesMap.values()].sort((a, b) => a.sourceId.localeCompare(b.sourceId));
  const staleSourceCount = sources.filter(s => s.freshnessState === FRESHNESS_STATES.STALE).length;
  const unavailableSourceCount = sources.filter(s => s.freshnessState === FRESHNESS_STATES.UNAVAILABLE).length;

  return {
   nowMs,
   view: {
    ok: true,
    generatedAt: new Date(nowMs).toISOString(),
    ownerId,
    relevantBenefits,
    excludedBenefits,
    sources,
    summary: {
     totalRelevantCount: relevantBenefits.length,
     excludedCount: excludedBenefits.length,
     duplicateRecordsCollapsed,
     byStatus,
     verifiedRemainingValueCents,
     likelyRemainingValueCents,
     actionableRemainingValueCents: verifiedRemainingValueCents + likelyRemainingValueCents,
     unverifiedValueCents,
     expiredUnusedValueCents,
     redeemedValueCents,
     excludedIrrelevantValueCents,
     manualActionRequiredCount,
     staleSourceCount,
     unavailableSourceCount,
     syncDriftCount
    }
   }
  };
 }

 function buildReminderPlan(view, nowMs, reminderConfigInput) {
  const cfg = normalizeReminderConfig(reminderConfigInput);
  if (!cfg.enabled) {
   return { ok: true, enabled: false, reminders: [], skipped: [] };
  }
  const nowDate = new Date(nowMs);
  const nextMonthStartMs = Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth() + 1, 1);
  const monthEndMs = nextMonthStartMs - 1;
  const msToMonthEnd = monthEndMs - nowMs;
  const inMonthEndWindow = msToMonthEnd >= 0 && msToMonthEnd <= cfg.monthEndLeadDays * DAY_MS;

  const remindersOut = [];
  const skipped = [];

  for (const benefit of view.relevantBenefits) {
   const expiresAtMs = Date.parse(benefit.expiresAt);
   const msRemaining = expiresAtMs - nowMs;
   if (benefit.status === BENEFIT_STATUSES.VERIFIED_REDEEMED || benefit.remainingValueCents === 0) {
    skipped.push({ dedupeKey: benefit.dedupeKey, reason: 'already_redeemed' });
    continue;
   }
   if (msRemaining <= 0) {
    skipped.push({ dedupeKey: benefit.dedupeKey, reason: 'already_expired' });
    continue;
   }
   if (benefit.status === BENEFIT_STATUSES.UNVERIFIED && !cfg.includeUnverified) {
    skipped.push({ dedupeKey: benefit.dedupeKey, reason: 'unverified_excluded_by_policy' });
    continue;
   }
   if (benefit.remainingValueCents < cfg.minRemainingValueCents) {
    skipped.push({ dedupeKey: benefit.dedupeKey, reason: 'below_min_value_threshold' });
    continue;
   }
   const inExpiryWindow = msRemaining <= cfg.daysBeforeExpiry * DAY_MS;
   // Monthly benefits may encode month end as an exclusive next-month midnight.
   const expiresThisMonth = expiresAtMs <= nextMonthStartMs;
   const trigger = inExpiryWindow ? 'expiry_window' : (inMonthEndWindow && expiresThisMonth ? 'month_end' : null);
   if (!trigger) {
    skipped.push({ dedupeKey: benefit.dedupeKey, reason: 'outside_reminder_window' });
    continue;
   }
   const daysRemaining = Math.max(1, Math.ceil(msRemaining / DAY_MS));
   const reminderKey = `benefit-expiry:${view.ownerId}:${benefit.dedupeKey}:${benefit.expiresAt}`;
   const message = benefit.status === BENEFIT_STATUSES.UNVERIFIED
    ? `Check "${benefit.title}" on ${benefit.cardLabel} before ${benefit.expiresAt.slice(0, 10)} (status unverified; confirm before assuming unused; do not make unnecessary purchases).`
    : `"${benefit.title}" on ${benefit.cardLabel} has $${(benefit.remainingValueCents / 100).toFixed(2)} remaining (${benefit.status}) and expires in ${daysRemaining} day(s) — only use for existing subscriptions or normal spending.`;
   remindersOut.push({
    reminderKey,
    ownerId: view.ownerId,
    benefitDedupeKey: benefit.dedupeKey,
    title: benefit.title,
    cardLabel: benefit.cardLabel,
    merchant: benefit.merchant,
    status: benefit.status,
    confidence: benefit.confidence,
    remainingValueCents: benefit.remainingValueCents,
    expiresAt: benefit.expiresAt,
    daysRemaining,
    trigger,
    manualCheckOnly: benefit.status === BENEFIT_STATUSES.UNVERIFIED,
    message
   });
  }

  for (const excluded of view.excludedBenefits) {
   skipped.push({ dedupeKey: excluded.dedupeKey, reason: excluded.relevance.reason });
  }

  return { ok: true, enabled: true, config: cfg, generatedAt: view.generatedAt, reminders: remindersOut, skipped };
 }

 return Object.freeze({
  enabled: true,

  async getDashboard(session, input = {}) {
   const targetOwnerId = isPlainObject(input) && typeof input.ownerId === 'string' ? input.ownerId : undefined;
   const auth = await authenticate(session, { requireOwner: false, targetOwnerId });
   if (!auth.ok) return deepFreeze(auth);
   try {
    const { view } = await buildDashboardView(auth.actor, auth.ownerId, input);
    emitSafe(onEvent, { type: 'benefits.dashboard_loaded', relevantCount: view.summary.totalRelevantCount, excludedCount: view.summary.excludedCount });
    return deepFreeze(view);
   } catch (err) {
    emitSafe(onEvent, { type: 'benefits.dashboard_error' });
    return deepFreeze({
     ok: false,
     status: err.publicStatus ?? 400,
     code: err.publicCode ?? 'invalid_dashboard_input',
     error: err.message
    });
   }
  },

  async planExpiryReminders(session, input = {}) {
   const targetOwnerId = isPlainObject(input) && typeof input.ownerId === 'string' ? input.ownerId : undefined;
   const auth = await authenticate(session, { requireOwner: false, targetOwnerId });
   if (!auth.ok) return deepFreeze(auth);
   try {
    const { nowMs, view } = await buildDashboardView(auth.actor, auth.ownerId, input);
    const plan = buildReminderPlan(view, nowMs, input?.reminderConfig);
    emitSafe(onEvent, { type: 'benefits.reminders_planned', count: plan.reminders.length });
    return deepFreeze(plan);
   } catch (err) {
    return deepFreeze({
     ok: false,
     status: err.publicStatus ?? 400,
     code: err.publicCode ?? 'invalid_reminder_input',
     error: err.message
    });
   }
  },

  async dispatchExpiryReminders(session, input = {}) {
   const targetOwnerId = isPlainObject(input) && typeof input.ownerId === 'string' ? input.ownerId : undefined;
   const consentSnapshot = isPlainObject(input) && isPlainObject(input.consent) ? { ...input.consent } : null;
   const auth = await authenticate(session, { requireOwner: true, targetOwnerId });
   if (!auth.ok) return deepFreeze(auth);
   let plan, nowMs;
   try {
    const built = await buildDashboardView(auth.actor, auth.ownerId, input);
    nowMs = built.nowMs;
    plan = buildReminderPlan(built.view, nowMs, input?.reminderConfig);
   } catch (err) {
    return deepFreeze({
     ok: false,
     status: err.publicStatus ?? 400,
     code: err.publicCode ?? 'invalid_reminder_input',
     error: err.message
    });
   }
   if (!plan.enabled) {
    return deepFreeze({ ok: true, enabled: false, delivered: [], deduplicated: [], failed: [], totalPlanned: 0 });
   }
   const consentCheck = await validateExplicitConsent(
    auth.actor,
    {
     action: WRITE_ACTIONS.DISPATCH_REMINDERS,
     benefitDedupeKey: 'expiry_reminders',
     targetProvider: 'reminder_sink',
     targetStatus: 'dispatch'
    },
    consentSnapshot,
    nowMs
   );
   if (!consentCheck.ok) return deepFreeze(consentCheck);
   if (typeof reminderSink !== 'function') {
    emitSafe(onEvent, { type: 'benefits.reminders_sink_unavailable', planned: plan.reminders.length });
    return deepFreeze({
     ok: false,
     status: 503,
     code: 'reminder_sink_unavailable',
     error: 'Reminder delivery sink is not configured',
     enabled: true,
     totalPlanned: plan.reminders.length,
     delivered: [],
     deduplicated: [],
     failed: []
    });
   }

   const delivered = [];
   const deduplicated = [];
   const failed = [];

   for (const reminder of plan.reminders) {
    const key = reminder.reminderKey;
    if (inFlightReminders.has(key)) {
     const outcome = await inFlightReminders.get(key);
     if (outcome === 'failed') failed.push({ reminderKey: key, error: 'Reminder delivery failed' });
     else if (outcome === 'uncertain') {
      failed.push({ reminderKey: key, code: 'delivery_outcome_uncertain', error: 'Reminder delivery outcome is uncertain; verify before retrying' });
     } else if (outcome === 'ack_failed') {
      failed.push({ reminderKey: key, code: 'delivery_acknowledgment_failed', error: 'Reminder sent but delivery state could not be recorded; manual verification required' });
     } else deduplicated.push(key);
     continue;
    }
    const work = (async () => {
     let reservation;
     try {
      reservation = await reminders.reserve(key, reminder);
     } catch {
      emitSafe(onEvent, { type: 'benefits.reminder_reserve_failed' });
      failed.push({ reminderKey: key, code: 'reminder_ledger_unavailable', error: 'Reminder ledger unavailable; delivery skipped' });
      return 'failed';
     }
     if (!reservation?.reserved) {
      deduplicated.push(key);
      return 'deduplicated';
     }
     try {
      await reminderSink(deepFreeze({ ...reminder }));
     } catch (err) {
      if (err && err.definitelyNotSent === true) {
       try {
        await reminders.markFailed(key, 'Reminder sink delivery failed');
       } catch {
        emitSafe(onEvent, { type: 'benefits.reminder_ledger_error' });
       }
       failed.push({ reminderKey: key, error: 'Reminder delivery failed' });
       return 'failed';
      }
      // Keep reservation non-retryable on unknown delivery outcome to preserve at-most-once guarantee.
      emitSafe(onEvent, { type: 'benefits.reminder_outcome_uncertain' });
      failed.push({
       reminderKey: key,
       code: 'delivery_outcome_uncertain',
       error: 'Reminder delivery outcome is uncertain; verify before retrying'
      });
      return 'uncertain';
     }
     try {
      await reminders.markDelivered(key, { deliveredAt: new Date(nowMs).toISOString() });
      delivered.push(reminder);
      return 'delivered';
     } catch {
      // Do not markFailed after reminderSink succeeded: keep reservation non-retryable to avoid duplicate sends.
      emitSafe(onEvent, { type: 'benefits.reminder_ack_failed' });
      failed.push({
       reminderKey: key,
       code: 'delivery_acknowledgment_failed',
       error: 'Reminder sent but delivery state could not be recorded; manual verification required'
      });
      return 'ack_failed';
     }
    })();
    inFlightReminders.set(key, work);
    try {
     await work;
    } finally {
     inFlightReminders.delete(key);
    }
   }

   emitSafe(onEvent, {
    type: 'benefits.reminders_dispatched',
    delivered: delivered.length,
    deduplicated: deduplicated.length,
    failed: failed.length
   });
   return deepFreeze({
    ok: failed.length === 0,
    status: failed.length === 0 ? 200 : 207,
    enabled: true,
    totalPlanned: plan.reminders.length,
    delivered,
    deduplicated,
    failed
   });
  },

  async confirmBenefit(session, request) {
   if (!isPlainObject(request)) {
    return deepFreeze({ ok: false, status: 400, code: 'invalid_confirmation', error: 'Invalid manual confirmation request' });
   }
   const auth = await authenticate(session, { requireOwner: true, targetOwnerId: request.ownerId });
   if (!auth.ok) return deepFreeze(auth);
   const nowMs = now();
   let benefitDedupeKey, status, redeemedValueCents, note;
   try {
    benefitDedupeKey = normalizeToken(request.benefitDedupeKey, 'benefitDedupeKey', 240);
    status = request.status;
    if (!VALID_MANUAL_STATUSES.has(status)) throw Error('Manual confirmation status must be verified_redeemed or verified_unused');
    redeemedValueCents = request.redeemedValueCents !== undefined && request.redeemedValueCents !== null
     ? assertNonNegativeCents(request.redeemedValueCents, 'redeemedValueCents')
     : null;
    note = request.note !== undefined && request.note !== null
     ? assertSafeString(request.note, 'note', { maxLength: MAX_NOTE_LENGTH, allowEmpty: true })
     : '';
   } catch (err) {
    return deepFreeze({ ok: false, status: 400, code: 'invalid_confirmation', error: err.message });
   }

   const consentCheck = await validateExplicitConsent(
    auth.actor,
    {
     action: WRITE_ACTIONS.MANUAL_CONFIRMATION,
     benefitDedupeKey,
     targetProvider: 'manual',
     targetStatus: status
    },
    request.consent,
    nowMs
   );
   if (!consentCheck.ok) return deepFreeze(consentCheck);

   const confirmationId = consentCheck.requestId;
   const lockKey = `${auth.ownerId}:${confirmationId}`;
   const fingerprint = JSON.stringify({ benefitDedupeKey, status, redeemedValueCents, note });
   const confFingerprint = rec => JSON.stringify({
    benefitDedupeKey: rec.benefitDedupeKey,
    status: rec.status,
    redeemedValueCents: rec.redeemedValueCents,
    note: rec.note
   });

   const execute = async () => {
    const record = {
     confirmationId,
     ownerId: auth.ownerId,
     benefitDedupeKey,
     status,
     redeemedValueCents,
     note,
     confirmedAt: new Date(nowMs).toISOString(),
     confirmedBy: auth.actor.id
    };
    let saveResult;
    try {
     saveResult = await confirmations.saveIfAbsent(auth.ownerId, record);
    } catch {
     emitSafe(onEvent, { type: 'benefits.confirmation_save_failed' });
     return {
      ok: false,
      status: 503,
      code: 'confirmation_persistence_failed',
      error: 'Manual confirmation could not be acknowledged; retry with the same requestId'
     };
    }
    if (!saveResult.saved) {
     if (saveResult.existing && confFingerprint(saveResult.existing) === fingerprint) {
      return { ok: true, status: 200, idempotentReplay: true, confirmation: saveResult.existing };
     }
     return { ok: false, status: 409, code: 'confirmation_conflict', error: 'Confirmation ID already used with different details' };
    }
    emitSafe(onEvent, { type: 'benefits.manual_confirmed', status });
    return { ok: true, status: 201, idempotentReplay: false, confirmation: record };
   };

   if (inFlightConfirmations.has(lockKey)) {
    const first = await inFlightConfirmations.get(lockKey);
    if (first.ok && first.confirmation) {
     return deepFreeze(confFingerprint(first.confirmation) === fingerprint
      ? { ok: true, status: 200, idempotentReplay: true, confirmation: first.confirmation }
      : { ok: false, status: 409, code: 'confirmation_conflict', error: 'Confirmation ID already used with different details' });
    }
   }

   const promise = execute();
   inFlightConfirmations.set(lockKey, promise);
   try {
    return deepFreeze(await promise);
   } finally {
    inFlightConfirmations.delete(lockKey);
   }
  },

  async requestWriteAction(session, request) {
   if (!isPlainObject(request)) {
    return deepFreeze({ ok: false, status: 400, code: 'invalid_write_request', error: 'Invalid write request' });
   }
   // Snapshot caller-owned request and consent fields synchronously before any await.
   const reqSnap = Object.freeze({
    ownerId: request.ownerId,
    action: request.action,
    benefitDedupeKey: request.benefitDedupeKey,
    targetProvider: request.targetProvider,
    targetStatus: request.targetStatus,
    writeCapability: request.writeCapability,
    benefitTitle: request.benefitTitle,
    cardLabel: request.cardLabel,
    cycleEnd: request.cycleEnd,
    consent: isPlainObject(request.consent) ? Object.freeze({ ...request.consent }) : null
   });

   const auth = await authenticate(session, { requireOwner: true, targetOwnerId: reqSnap.ownerId });
   if (!auth.ok) return deepFreeze(auth);
   const nowMs = now();

   if (typeof reqSnap.action === 'string' && PROHIBITED_PURCHASE_ACTIONS.has(reqSnap.action.trim().toLowerCase())) {
    return deepFreeze({
     ok: false,
     status: 403,
     code: 'automatic_purchases_prohibited',
     error: 'Automatic purchases and spending actions are prohibited'
    });
   }
   if (!VALID_EXTERNAL_WRITE_ACTIONS.has(reqSnap.action)) {
    return deepFreeze({ ok: false, status: 400, code: 'unsupported_write_action', error: 'Unsupported write action' });
   }

   let benefitDedupeKey, targetProvider, targetStatus, safeTitle, safeCardLabel, safeCycleEnd;
   try {
    benefitDedupeKey = normalizeToken(reqSnap.benefitDedupeKey, 'benefitDedupeKey', 240);
    targetProvider = normalizeToken(reqSnap.targetProvider, 'targetProvider');
    targetStatus = reqSnap.targetStatus;
    if (!VALID_MANUAL_STATUSES.has(targetStatus)) throw Error('targetStatus must be verified_redeemed or verified_unused');
    if (reqSnap.writeCapability !== undefined && !VALID_CAPABILITIES.has(reqSnap.writeCapability)) {
     const capErr = Error('Invalid writeCapability');
     capErr.publicCode = 'invalid_write_capability';
     throw capErr;
    }
    safeTitle = reqSnap.benefitTitle !== undefined && reqSnap.benefitTitle !== null
     ? assertSafeString(reqSnap.benefitTitle, 'benefitTitle', { maxLength: MAX_TEXT_LENGTH })
     : benefitDedupeKey;
    safeCardLabel = reqSnap.cardLabel !== undefined && reqSnap.cardLabel !== null
     ? assertSafeString(reqSnap.cardLabel, 'cardLabel', { maxLength: MAX_TEXT_LENGTH })
     : 'your card';
    safeCycleEnd = reqSnap.cycleEnd !== undefined && reqSnap.cycleEnd !== null
     ? assertSafeString(reqSnap.cycleEnd, 'cycleEnd', { maxLength: MAX_ID_LENGTH })
     : 'current cycle';
   } catch (err) {
    return deepFreeze({ ok: false, status: 400, code: err.publicCode ?? 'invalid_write_request', error: err.message });
   }

   const consentCheck = await validateExplicitConsent(
    auth.actor,
    {
     action: reqSnap.action,
     benefitDedupeKey,
     targetProvider,
     targetStatus
    },
    reqSnap.consent,
    nowMs
   );
   if (!consentCheck.ok) return deepFreeze(consentCheck);

   // Resolve write capability from trusted adapter/snapshot metadata rather than trusting caller-supplied request.writeCapability.
   let trustedCapability = CAPABILITY_STATES.MANUAL_ONLY;
   if (typeof resolveWriteCapability === 'function') {
    try {
     const resolved = await resolveWriteCapability(
      Object.freeze({ ...auth.actor }),
      Object.freeze({ ownerId: auth.ownerId, benefitDedupeKey, targetProvider })
     );
     if (VALID_CAPABILITIES.has(resolved)) trustedCapability = resolved;
    } catch {
     trustedCapability = CAPABILITY_STATES.MANUAL_ONLY;
    }
   } else if (configuredProviderCaps.has(targetProvider)) {
    trustedCapability = configuredProviderCaps.get(targetProvider);
   } else if (typeof loadSnapshot === 'function') {
    try {
     const built = await buildDashboardView(auth.actor, auth.ownerId, undefined);
     const allBenefits = [...built.view.relevantBenefits, ...built.view.excludedBenefits];
     const matched = allBenefits.find(b => b.dedupeKey === benefitDedupeKey);
     if (matched && matched.providerWriteCapabilities && VALID_CAPABILITIES.has(matched.providerWriteCapabilities[targetProvider])) {
      trustedCapability = matched.providerWriteCapabilities[targetProvider];
     }
    } catch {
     trustedCapability = CAPABILITY_STATES.MANUAL_ONLY;
    }
   }
   const capability = reqSnap.writeCapability !== undefined && CAPABILITY_RANK[reqSnap.writeCapability] < CAPABILITY_RANK[trustedCapability]
    ? reqSnap.writeCapability
    : trustedCapability;

   if (capability !== CAPABILITY_STATES.SUPPORTED || typeof writeProvider !== 'function') {
    const fallbackBenefit = {
     title: safeTitle,
     cardLabel: safeCardLabel,
     cycleEnd: safeCycleEnd
    };
    return deepFreeze({
     ok: false,
     status: 422,
     code: 'write_unsupported_manual_required',
     error: 'Provider does not support authorized write updates; complete manually',
     manualSteps: buildManualWriteSteps(fallbackBenefit, targetProvider, targetStatus)
    });
   }

   const requestId = consentCheck.requestId;
   const writeKey = `${auth.ownerId}:${requestId}`;
   const fingerprint = JSON.stringify({
    ownerId: auth.ownerId,
    action: reqSnap.action,
    benefitDedupeKey,
    targetProvider,
    targetStatus
   });

   if (inFlightWrites.has(writeKey)) {
    const first = await inFlightWrites.get(writeKey);
    if (first.ok) {
     const stored = await writes.get(writeKey);
     if (stored && stored.fingerprint === fingerprint) {
      return deepFreeze({ ok: true, status: 200, idempotentReplay: true, write: stored.record });
     }
     return deepFreeze({ ok: false, status: 409, code: 'write_request_conflict', error: 'Write request ID already used with different parameters' });
    }
   }

   const ackFailedWriteKeys = inFlightWrites._ackFailed || (inFlightWrites._ackFailed = new Set());
   const runWrite = async () => {
    if (ackFailedWriteKeys.has(writeKey)) {
     return {
      ok: false,
      status: 503,
      code: 'write_acknowledgment_failed',
      error: 'Provider write previously succeeded but receipt persistence failed; verify status manually before retrying'
     };
    }
    const claim = await writes.claim(writeKey, { fingerprint });
    if (!claim.claimed) {
     if (claim.state === 'completed' && claim.existing?.fingerprint === fingerprint) {
      return { ok: true, status: 200, idempotentReplay: true, write: claim.existing.record };
     }
     if (claim.state === 'pending' && claim.existing?.fingerprint === fingerprint) {
      return { ok: false, status: 409, code: 'write_in_progress', error: 'Write request is already in progress' };
     }
     return { ok: false, status: 409, code: 'write_request_conflict', error: 'Write request ID already used with different parameters' };
    }
    let providerResult;
    try {
     providerResult = await writeProvider(deepFreeze({
      requestId,
      ownerId: auth.ownerId,
      action: reqSnap.action,
      benefitDedupeKey,
      targetProvider,
      targetStatus
     }));
    } catch {
     await writes.release(writeKey, { fingerprint });
     emitSafe(onEvent, { type: 'benefits.write_failed', provider: targetProvider });
     return { ok: false, status: 502, code: 'provider_write_failed', error: 'Provider write failed; use manual update fallback' };
    }
    if (!isPlainObject(providerResult) || providerResult.ok !== true) {
     await writes.release(writeKey, { fingerprint });
     emitSafe(onEvent, { type: 'benefits.write_failed', provider: targetProvider });
     return { ok: false, status: 502, code: 'provider_write_failed', error: 'Provider write failed; use manual update fallback' };
    }
    const record = {
     requestId,
     ownerId: auth.ownerId,
     action: reqSnap.action,
     benefitDedupeKey,
     targetProvider,
     targetStatus,
     externalReferenceId: typeof providerResult.externalReferenceId === 'string' ? providerResult.externalReferenceId : null,
     completedAt: new Date(nowMs).toISOString()
    };
    try {
     await writes.complete(writeKey, { fingerprint, record });
    } catch {
     // Preserve pending claim (do not release) so duplicate provider writes are blocked, and expose explicit recovery state.
     ackFailedWriteKeys.add(writeKey);
     emitSafe(onEvent, { type: 'benefits.write_ack_failed', provider: targetProvider, action: reqSnap.action });
     return {
      ok: false,
      status: 503,
      code: 'write_acknowledgment_failed',
      error: 'Provider write succeeded but receipt persistence failed; verify status manually before retrying',
      write: record
     };
    }
    emitSafe(onEvent, { type: 'benefits.write_succeeded', provider: targetProvider, action: reqSnap.action });
    return { ok: true, status: 200, idempotentReplay: false, write: record };
   };

   const promise = runWrite();
   inFlightWrites.set(writeKey, promise);
   try {
    return deepFreeze(await promise);
   } finally {
    inFlightWrites.delete(writeKey);
   }
  }
 });
}

// Default-off Lyft benefits adapter (#109, parent epic #106).
// Unmounted and disabled by default. Never scrapes credentials, cookies,
// or unsupported private APIs, and never infers unused benefits from absent card charges.

export const LYFT_EVIDENCE_STATUS = Object.freeze({
 VERIFIED_REDEEMED: 'verified_redeemed',
 VERIFIED_UNUSED: 'verified_unused',
 LIKELY_UNUSED: 'likely_unused',
 UNVERIFIED: 'unverified'
});

export const LYFT_CREDIT_MECHANISM = Object.freeze({
 IN_APP_PROMO: 'in_app_promo',
 LYFT_CASH: 'lyft_cash',
 ISSUER_STATEMENT_REIMBURSEMENT: 'issuer_statement_reimbursement'
});

export const LYFT_SOURCE_KIND = Object.freeze({
 DIRECT_API: 'direct_api',
 MANUAL_CONFIRMATION: 'manual_confirmation',
 AUTHORIZED_RECEIPT: 'authorized_receipt',
 ISSUER_STATEMENT: 'issuer_statement',
 NONE: 'none'
});

export const LYFT_CAPABILITY_STATE = Object.freeze({
 DISABLED: 'disabled',
 UNAVAILABLE: 'unavailable',
 AVAILABLE: 'available'
});

export const LYFT_EXPIRY_STATE = Object.freeze({
 ACTIVE: 'active',
 EXPIRING_SOON: 'expiring_soon',
 EXPIRED: 'expired',
 NO_EXPIRY: 'no_expiry'
});

export const LYFT_SCOPES = Object.freeze({
 READ: 'lyft:benefits:read',
 MANUAL_RECORD: 'lyft:manual:record',
 RECEIPT_INGEST: 'lyft:receipt:ingest',
 ISSUER_INGEST: 'lyft:issuer:ingest'
});

export const LYFT_DEFAULT_CONFIG = Object.freeze({
 freshnessWindowMs: 72 * 60 * 60 * 1000,
 expiringSoonMs: 7 * 24 * 60 * 60 * 1000,
 providerTimeoutMs: 5000
});

const MECHANISMS = new Set(Object.values(LYFT_CREDIT_MECHANISM));
const MANUAL_STATUSES = new Set(['unused', 'redeemed', 'partial', 'unknown']);
const ISSUER_EVENT_KINDS = new Set(['statement_credit', 'charge', 'no_charge_observed']);
const CURRENCY_RE = /^[A-Z]{3}$/;
const MAX_CENTS = 100_000_000;

function isPlainObject(value) {
 return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function deepFreeze(value) {
 if (value === null || typeof value !== 'object') return value;
 Object.freeze(value);
 for (const key of Object.keys(value)) deepFreeze(value[key]);
 return value;
}

function parseId(value, field, maxLen = 128) {
 if (typeof value !== 'string') throw new TypeError(`Invalid ${field}`);
 const trimmed = value.trim();
 if (!trimmed || trimmed.length > maxLen) throw new TypeError(`Invalid ${field}`);
 return trimmed;
}

function parseOptionalId(value, field, maxLen = 128) {
 if (value === undefined || value === null || value === '') return null;
 return parseId(value, field, maxLen);
}

function parseCents(value, field) {
 if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > MAX_CENTS) {
  throw new TypeError(`Invalid ${field}`);
 }
 return value;
}

function parseOptionalCents(value, field) {
 if (value === undefined || value === null) return null;
 return parseCents(value, field);
}

function parseTimestampMs(value, field) {
 if (typeof value === 'number') {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`Invalid ${field}`);
  return value;
 }
 if (typeof value === 'string' && value.trim()) {
  const parsed = Date.parse(value);
  if (Number.isFinite(parsed) && parsed >= 0) return parsed;
 }
 throw new TypeError(`Invalid ${field}`);
}

function parseOptionalTimestampMs(value, field) {
 if (value === undefined || value === null) return null;
 return parseTimestampMs(value, field);
}

function parseCurrency(value = 'USD') {
 if (typeof value !== 'string' || !CURRENCY_RE.test(value)) throw new TypeError('Invalid currency');
 return value;
}

function parsePositiveMs(value, field, fallback) {
 if (value === undefined) return fallback;
 if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
  throw new TypeError(`Invalid ${field}`);
 }
 return value;
}

function isoOrNull(ms) {
 return typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export function classifyExpiry(expiresAt, nowMs, expiringSoonMs = LYFT_DEFAULT_CONFIG.expiringSoonMs) {
 const now = parseTimestampMs(nowMs, 'nowMs');
 const soonMs = parsePositiveMs(expiringSoonMs, 'expiringSoonMs', LYFT_DEFAULT_CONFIG.expiringSoonMs);
 const expiryMs = parseOptionalTimestampMs(expiresAt, 'expiresAt');
 if (expiryMs === null) {
  return deepFreeze({
   state: LYFT_EXPIRY_STATE.NO_EXPIRY,
   expiresAt: null,
   msUntilExpiry: null
  });
 }
 const delta = expiryMs - now;
 let state = LYFT_EXPIRY_STATE.ACTIVE;
 if (delta <= 0) state = LYFT_EXPIRY_STATE.EXPIRED;
 else if (delta <= soonMs) state = LYFT_EXPIRY_STATE.EXPIRING_SOON;
 return deepFreeze({
  state,
  expiresAt: isoOrNull(expiryMs),
  msUntilExpiry: delta
 });
}

export function classifyFreshness(
 observedAt,
 nowMs,
 freshnessWindowMs = LYFT_DEFAULT_CONFIG.freshnessWindowMs,
 source = LYFT_SOURCE_KIND.NONE
) {
 const now = parseTimestampMs(nowMs, 'nowMs');
 const windowMs = parsePositiveMs(freshnessWindowMs, 'freshnessWindowMs', LYFT_DEFAULT_CONFIG.freshnessWindowMs);
 const observedMs = parseOptionalTimestampMs(observedAt, 'observedAt');
 if (observedMs === null) {
  return deepFreeze({
   source,
   observedAt: null,
   ageMs: null,
   state: 'unknown',
   freshnessWindowMs: windowMs
  });
 }
 const ageMs = Math.max(0, now - observedMs);
 return deepFreeze({
  source,
  observedAt: isoOrNull(observedMs),
  ageMs,
  state: ageMs <= windowMs ? 'fresh' : 'stale',
  freshnessWindowMs: windowMs
 });
}

export function describeLyftCapabilities({ enabled = false, provider = null } = {}) {
 if (typeof enabled !== 'boolean') throw new TypeError('Invalid enabled flag');
 if (!enabled) {
  return deepFreeze({
   enabled: false,
   directPromotionalBalance: LYFT_CAPABILITY_STATE.DISABLED,
   directCreditExpiry: LYFT_CAPABILITY_STATE.DISABLED,
   directRideHistory: LYFT_CAPABILITY_STATE.DISABLED,
   manualBalanceConfirmation: LYFT_CAPABILITY_STATE.DISABLED,
   authorizedReceiptFallback: LYFT_CAPABILITY_STATE.DISABLED,
   issuerReimbursementTracking: LYFT_CAPABILITY_STATE.DISABLED,
   writeActions: LYFT_CAPABILITY_STATE.DISABLED,
   supportedApiNote: 'Lyft benefits adapter is disabled by default.'
  });
 }
 const supportsBalance = Boolean(
  provider &&
  provider.supportsPromotionalBalance === true &&
  typeof provider.fetchBalances === 'function'
 );
 const supportsExpiry = Boolean(supportsBalance && provider.supportsCreditExpiry === true);
 const supportsRides = Boolean(
  provider &&
  provider.supportsRideHistory === true &&
  typeof provider.fetchRides === 'function'
 );
 return deepFreeze({
  enabled: true,
  directPromotionalBalance: supportsBalance ? LYFT_CAPABILITY_STATE.AVAILABLE : LYFT_CAPABILITY_STATE.UNAVAILABLE,
  directCreditExpiry: supportsExpiry ? LYFT_CAPABILITY_STATE.AVAILABLE : LYFT_CAPABILITY_STATE.UNAVAILABLE,
  directRideHistory: supportsRides ? LYFT_CAPABILITY_STATE.AVAILABLE : LYFT_CAPABILITY_STATE.UNAVAILABLE,
  manualBalanceConfirmation: LYFT_CAPABILITY_STATE.AVAILABLE,
  authorizedReceiptFallback: LYFT_CAPABILITY_STATE.AVAILABLE,
  issuerReimbursementTracking: LYFT_CAPABILITY_STATE.AVAILABLE,
  writeActions: LYFT_CAPABILITY_STATE.UNAVAILABLE,
  supportedApiNote: supportsBalance
   ? 'Injected authorized read-only Lyft provider is configured; manual and receipt fallbacks remain active.'
   : 'No supported self-serve Lyft consumer API exposes promotional credit balances or expiry; use manual confirmation and authorized ride receipts.'
 });
}

function normalizeEntitlement(raw) {
 if (!isPlainObject(raw)) throw new TypeError('Invalid entitlement');
 const id = parseId(raw.id, 'entitlement.id');
 const label = parseId(raw.label, 'entitlement.label', 160);
 if (!MECHANISMS.has(raw.mechanism)) throw new TypeError('Invalid entitlement.mechanism');
 const amountCents = parseCents(raw.amountCents, 'entitlement.amountCents');
 const currency = parseCurrency(raw.currency);
 const periodStartMs = parseOptionalTimestampMs(raw.periodStart, 'entitlement.periodStart');
 const expiresAtMs = raw.mechanism === LYFT_CREDIT_MECHANISM.LYFT_CASH
  ? parseOptionalTimestampMs(raw.expiresAt, 'entitlement.expiresAt')
  : parseTimestampMs(raw.expiresAt, 'entitlement.expiresAt');
 if (periodStartMs !== null && expiresAtMs !== null && periodStartMs >= expiresAtMs) {
  throw new TypeError('Invalid entitlement period range');
 }
 const cardRef = parseOptionalId(raw.cardRef, 'entitlement.cardRef', 64);
 return Object.freeze({
  id,
  label,
  mechanism: raw.mechanism,
  amountCents,
  currency,
  periodStartMs,
  expiresAtMs,
  cardRef
 });
}

function normalizeManualConfirmation(raw) {
 if (!isPlainObject(raw)) throw new TypeError('Invalid manual confirmation');
 const confirmationId = parseId(raw.confirmationId, 'confirmation.confirmationId');
 const entitlementId = parseId(raw.entitlementId, 'confirmation.entitlementId');
 const observedAtMs = parseTimestampMs(raw.observedAt, 'confirmation.observedAt');
 if (!MANUAL_STATUSES.has(raw.status)) throw new TypeError('Invalid confirmation.status');
 const remainingCents = parseOptionalCents(raw.remainingCents, 'confirmation.remainingCents');
 const redeemedCents = parseOptionalCents(raw.redeemedCents, 'confirmation.redeemedCents');
 const balanceCents = parseOptionalCents(raw.balanceCents, 'confirmation.balanceCents');
 const expiresAtMs = parseOptionalTimestampMs(raw.expiresAt, 'confirmation.expiresAt');
 const currency = parseCurrency(raw.currency);
 return Object.freeze({
  confirmationId,
  entitlementId,
  observedAtMs,
  status: raw.status,
  remainingCents,
  redeemedCents,
  balanceCents,
  expiresAtMs,
  currency,
  source: LYFT_SOURCE_KIND.MANUAL_CONFIRMATION
 });
}

// Strips any personal fields (addresses, driver names, emails, card PANs) and keeps only
// privacy-safe financial reconciliation fields.
function normalizeRideEvidence(raw, source) {
 if (!isPlainObject(raw)) throw new TypeError('Invalid ride evidence');
 const rideId = parseId(raw.rideId, 'ride.rideId');
 const evidenceId = source === LYFT_SOURCE_KIND.AUTHORIZED_RECEIPT
  ? parseId(raw.receiptId ?? raw.rideId, 'receipt.receiptId')
  : rideId;
 const occurredAtMs = parseTimestampMs(raw.occurredAt, 'ride.occurredAt');
 const currency = parseCurrency(raw.currency);
 const subtotalCents = parseCents(raw.subtotalCents ?? 0, 'ride.subtotalCents');
 const inAppCreditCents = parseCents(raw.inAppCreditCents ?? 0, 'ride.inAppCreditCents');
 const lyftCashCents = parseCents(raw.lyftCashCents ?? 0, 'ride.lyftCashCents');
 const cardChargedCents = parseCents(raw.cardChargedCents ?? 0, 'ride.cardChargedCents');
 const entitlementId = parseOptionalId(raw.entitlementId, 'ride.entitlementId');
 return Object.freeze({
  evidenceId,
  rideId,
  entitlementId,
  occurredAtMs,
  currency,
  subtotalCents,
  inAppCreditCents,
  lyftCashCents,
  cardChargedCents,
  source
 });
}

function normalizeIssuerEvent(raw) {
 if (!isPlainObject(raw)) throw new TypeError('Invalid issuer event');
 const eventId = parseId(raw.eventId, 'issuerEvent.eventId');
 const entitlementId = parseOptionalId(raw.entitlementId, 'issuerEvent.entitlementId');
 const occurredAtMs = parseTimestampMs(raw.occurredAt, 'issuerEvent.occurredAt');
 if (!ISSUER_EVENT_KINDS.has(raw.kind)) throw new TypeError('Invalid issuerEvent.kind');
 const amountCents = raw.kind === 'no_charge_observed'
  ? parseCents(raw.amountCents ?? 0, 'issuerEvent.amountCents')
  : parseCents(raw.amountCents, 'issuerEvent.amountCents');
 const currency = parseCurrency(raw.currency);
 const cardRef = parseOptionalId(raw.cardRef, 'issuerEvent.cardRef', 64);
 return Object.freeze({
  eventId,
  entitlementId,
  occurredAtMs,
  kind: raw.kind,
  amountCents,
  currency,
  cardRef,
  source: LYFT_SOURCE_KIND.ISSUER_STATEMENT
 });
}

function normalizeDirectBalance(raw) {
 if (!isPlainObject(raw)) throw new TypeError('Invalid direct balance');
 const entitlementId = parseId(raw.entitlementId, 'directBalance.entitlementId');
 const observedAtMs = parseTimestampMs(raw.observedAt, 'directBalance.observedAt');
 const currency = parseCurrency(raw.currency);
 const remainingCents = parseOptionalCents(raw.remainingCents, 'directBalance.remainingCents');
 const redeemedCents = parseOptionalCents(raw.redeemedCents, 'directBalance.redeemedCents');
 const balanceCents = parseOptionalCents(raw.balanceCents, 'directBalance.balanceCents');
 const expiresAtMs = parseOptionalTimestampMs(raw.expiresAt, 'directBalance.expiresAt');
 return Object.freeze({
  entitlementId,
  observedAtMs,
  currency,
  remainingCents,
  redeemedCents,
  balanceCents,
  expiresAtMs,
  source: LYFT_SOURCE_KIND.DIRECT_API
 });
}

function matchesEntitlementWindow(entitlement, item) {
 if (item.currency !== entitlement.currency) return false;
 if (item.entitlementId !== null) return item.entitlementId === entitlement.id;
 if (entitlement.periodStartMs !== null && item.occurredAtMs < entitlement.periodStartMs) return false;
 if (entitlement.expiresAtMs !== null && item.occurredAtMs > entitlement.expiresAtMs) return false;
 return true;
}

function deduplicateRides(directRides, receipts) {
 const byRideId = new Map();
 for (const receipt of receipts) {
  const existing = byRideId.get(receipt.rideId);
  if (!existing || receipt.occurredAtMs > existing.occurredAtMs) {
   byRideId.set(receipt.rideId, { ...receipt, linkedIds: [receipt.evidenceId] });
  }
 }
 for (const ride of directRides) {
  const existing = byRideId.get(ride.rideId);
  const linkedIds = existing ? [...existing.linkedIds, ride.evidenceId] : [ride.evidenceId];
  byRideId.set(ride.rideId, { ...ride, linkedIds });
 }
 return Array.from(byRideId.values());
}

function latestByObservedAt(records) {
 let latest = null;
 for (const item of records) {
  if (!latest || item.observedAtMs > latest.observedAtMs) latest = item;
 }
 return latest;
}

function pickBestSnapshot(directBalance, latestManual) {
 if (directBalance && latestManual) {
  return directBalance.observedAtMs >= latestManual.observedAtMs ? directBalance : latestManual;
 }
 return directBalance || latestManual || null;
}

function reconcileInAppPromo(entitlement, context) {
 const { directBalance, rides, latestManual, issuerEvents, nowMs, freshnessWindowMs, expiringSoonMs } = context;
 const reasons = [];
 const evidenceIds = [];
 const matchingRides = rides.filter(r => matchesEntitlementWindow(entitlement, r));
 const matchingIssuer = issuerEvents.filter(e =>
  e.entitlementId === entitlement.id || (e.entitlementId === null && entitlement.cardRef !== null && e.cardRef === entitlement.cardRef)
 );
 const hasStatementCredit = matchingIssuer.some(e => e.kind === 'statement_credit');
 const hasNoChargeSignal = matchingIssuer.some(e => e.kind === 'no_charge_observed');
 if (hasStatementCredit) reasons.push('issuer_statement_credit_separated_from_in_app_promo');

 const snapshot = pickBestSnapshot(directBalance, latestManual);
 const effectiveExpiresAtMs = snapshot?.expiresAtMs ?? directBalance?.expiresAtMs ?? latestManual?.expiresAtMs ?? entitlement.expiresAtMs;
 const expiry = classifyExpiry(effectiveExpiresAtMs, nowMs, expiringSoonMs);
 const expired = expiry.state === LYFT_EXPIRY_STATE.EXPIRED;

 let rideRedeemedCents = 0;
 let latestRedeemingRide = null;
 let latestRide = null;
 for (const ride of matchingRides) {
  if (!latestRide || ride.occurredAtMs > latestRide.occurredAtMs) latestRide = ride;
  if (ride.inAppCreditCents > 0) {
   rideRedeemedCents += ride.inAppCreditCents;
   evidenceIds.push(...ride.linkedIds);
   if (!latestRedeemingRide || ride.occurredAtMs > latestRedeemingRide.occurredAtMs) {
    latestRedeemingRide = ride;
   }
  }
 }

 if (snapshot) {
  evidenceIds.push(snapshot.source === LYFT_SOURCE_KIND.MANUAL_CONFIRMATION ? snapshot.confirmationId : `direct:${entitlement.id}`);
 }

 const snapshotRedeemedCents = snapshot
  ? (snapshot.redeemedCents !== null
   ? snapshot.redeemedCents
   : (snapshot.remainingCents !== null && snapshot.remainingCents < entitlement.amountCents
    ? entitlement.amountCents - snapshot.remainingCents
    : (snapshot.status === 'redeemed' ? entitlement.amountCents : 0)))
  : 0;

 const isRedeemed = rideRedeemedCents > 0 ||
  snapshotRedeemedCents > 0 ||
  snapshot?.status === 'redeemed' ||
  snapshot?.status === 'partial';

 if (isRedeemed) {
  const redeemedCents = Math.min(entitlement.amountCents, Math.max(rideRedeemedCents, snapshotRedeemedCents));
  const leftoverCents = Math.max(0, entitlement.amountCents - redeemedCents);
  const remainingCents = expired ? 0 : leftoverCents;
  const expiredCents = expired ? leftoverCents : 0;
  const authoritativeObservedAt = latestRedeemingRide && (!snapshot || latestRedeemingRide.occurredAtMs >= snapshot.observedAtMs)
   ? latestRedeemingRide.occurredAtMs
   : snapshot.observedAtMs;
  const authoritativeSource = latestRedeemingRide && (!snapshot || latestRedeemingRide.occurredAtMs >= snapshot.observedAtMs)
   ? latestRedeemingRide.source
   : snapshot.source;
  reasons.push(rideRedeemedCents > 0 ? 'in_app_credit_applied_on_ride' : 'redemption_confirmed_by_snapshot');
  return deepFreeze({
   entitlementId: entitlement.id,
   label: entitlement.label,
   mechanism: entitlement.mechanism,
   currency: entitlement.currency,
   cardRef: entitlement.cardRef,
   evidenceStatus: LYFT_EVIDENCE_STATUS.VERIFIED_REDEEMED,
   redemptionState: redeemedCents >= entitlement.amountCents ? 'full' : 'partial',
   entitlementCents: entitlement.amountCents,
   redeemedCents,
   remainingCents,
   expiredCents,
   unverifiedCents: 0,
   expiry,
   freshness: classifyFreshness(authoritativeObservedAt, nowMs, freshnessWindowMs, authoritativeSource),
   manualFallbackRequired: false,
   reasons,
   evidenceIds: [...new Set(evidenceIds)]
  });
 }

 if (snapshot && snapshot.status !== 'unknown') {
  const observedRemaining = snapshot.remainingCents ?? entitlement.amountCents;
  const boundedRemaining = Math.min(entitlement.amountCents, observedRemaining);
  const freshness = classifyFreshness(snapshot.observedAtMs, nowMs, freshnessWindowMs, snapshot.source);
  const status = freshness.state === 'fresh'
   ? LYFT_EVIDENCE_STATUS.VERIFIED_UNUSED
   : LYFT_EVIDENCE_STATUS.LIKELY_UNUSED;
  reasons.push(freshness.state === 'fresh' ? 'unused_balance_freshly_confirmed' : 'unused_balance_confirmation_stale');
  return deepFreeze({
   entitlementId: entitlement.id,
   label: entitlement.label,
   mechanism: entitlement.mechanism,
   currency: entitlement.currency,
   cardRef: entitlement.cardRef,
   evidenceStatus: status,
   redemptionState: 'unused',
   entitlementCents: entitlement.amountCents,
   redeemedCents: 0,
   remainingCents: expired ? 0 : boundedRemaining,
   expiredCents: expired ? boundedRemaining : 0,
   unverifiedCents: 0,
   expiry,
   freshness,
   manualFallbackRequired: freshness.state !== 'fresh',
   reasons,
   evidenceIds: [...new Set(evidenceIds)]
  });
 }

 if (latestRide) {
  const freshness = classifyFreshness(latestRide.occurredAtMs, nowMs, freshnessWindowMs, latestRide.source);
  if (freshness.state === 'fresh') {
   reasons.push('rides_observed_without_in_app_credit');
   return deepFreeze({
    entitlementId: entitlement.id,
    label: entitlement.label,
    mechanism: entitlement.mechanism,
    currency: entitlement.currency,
    cardRef: entitlement.cardRef,
    evidenceStatus: LYFT_EVIDENCE_STATUS.LIKELY_UNUSED,
    redemptionState: 'unused',
    entitlementCents: entitlement.amountCents,
    redeemedCents: 0,
    remainingCents: expired ? 0 : entitlement.amountCents,
    expiredCents: expired ? entitlement.amountCents : 0,
    unverifiedCents: 0,
    expiry,
    freshness,
    manualFallbackRequired: true,
    reasons,
    evidenceIds: [...new Set(matchingRides.flatMap(r => r.linkedIds))]
   });
  }
 }

 // Never infer unused from absent card charges or missing direct API access.
 if (hasNoChargeSignal || matchingIssuer.length === 0) {
  reasons.push('absent_card_charges_not_proof_of_unused');
 }
 reasons.push('direct_lyft_balance_unavailable_manual_confirmation_required');
 const fallbackObservedAt = snapshot?.observedAtMs ?? null;
 const fallbackSource = snapshot ? snapshot.source : LYFT_SOURCE_KIND.NONE;
 return deepFreeze({
  entitlementId: entitlement.id,
  label: entitlement.label,
  mechanism: entitlement.mechanism,
  currency: entitlement.currency,
  cardRef: entitlement.cardRef,
  evidenceStatus: LYFT_EVIDENCE_STATUS.UNVERIFIED,
  redemptionState: 'unknown',
  entitlementCents: entitlement.amountCents,
  redeemedCents: null,
  remainingCents: null,
  expiredCents: null,
  unverifiedCents: entitlement.amountCents,
  expiry,
  freshness: classifyFreshness(fallbackObservedAt, nowMs, freshnessWindowMs, fallbackSource),
  manualFallbackRequired: true,
  reasons,
  evidenceIds: [...new Set(evidenceIds)]
 });
}

function reconcileLyftCash(entitlement, context) {
 const { directBalance, rides, latestManual, issuerEvents, nowMs, freshnessWindowMs, expiringSoonMs } = context;
 const reasons = [];
 const evidenceIds = [];
 const matchingRides = rides.filter(r => matchesEntitlementWindow(entitlement, r));
 const hasNoChargeSignal = issuerEvents.some(e => e.kind === 'no_charge_observed');

 const effectiveExpiresAtMs = directBalance?.expiresAtMs ?? latestManual?.expiresAtMs ?? entitlement.expiresAtMs;
 const expiry = classifyExpiry(effectiveExpiresAtMs, nowMs, expiringSoonMs);
 const expired = expiry.state === LYFT_EXPIRY_STATE.EXPIRED;

 const snapshot = pickBestSnapshot(directBalance, latestManual);
 const snapshotBalanceCents = snapshot
  ? (snapshot.balanceCents ?? snapshot.remainingCents)
  : null;

 if (snapshot && snapshot.status !== 'unknown' && snapshotBalanceCents !== null) {
  evidenceIds.push(snapshot.source === LYFT_SOURCE_KIND.MANUAL_CONFIRMATION ? snapshot.confirmationId : `direct:${entitlement.id}`);
  let postSnapshotSpendCents = 0;
  let latestSpendRide = null;
  for (const ride of matchingRides) {
   if (ride.lyftCashCents > 0 && ride.occurredAtMs > snapshot.observedAtMs) {
    postSnapshotSpendCents += ride.lyftCashCents;
    evidenceIds.push(...ride.linkedIds);
    if (!latestSpendRide || ride.occurredAtMs > latestSpendRide.occurredAtMs) latestSpendRide = ride;
   }
  }
  const adjustedBalanceCents = Math.max(0, snapshotBalanceCents - postSnapshotSpendCents);
  const remainingCents = expired ? 0 : adjustedBalanceCents;
  const expiredCents = expired ? adjustedBalanceCents : 0;
  const observedAtMs = latestSpendRide ? latestSpendRide.occurredAtMs : snapshot.observedAtMs;
  const source = latestSpendRide ? latestSpendRide.source : snapshot.source;
  const freshness = classifyFreshness(observedAtMs, nowMs, freshnessWindowMs, source);

  if (postSnapshotSpendCents > 0 || snapshot.status === 'redeemed') {
   const redeemedCents = postSnapshotSpendCents > 0
    ? postSnapshotSpendCents
    : (snapshot.redeemedCents ?? Math.max(0, entitlement.amountCents - snapshotBalanceCents));
   reasons.push(postSnapshotSpendCents > 0 ? 'lyft_cash_spend_applied_after_snapshot' : 'lyft_cash_redemption_confirmed');
   return deepFreeze({
    entitlementId: entitlement.id,
    label: entitlement.label,
    mechanism: entitlement.mechanism,
    currency: entitlement.currency,
    cardRef: entitlement.cardRef,
    evidenceStatus: LYFT_EVIDENCE_STATUS.VERIFIED_REDEEMED,
    redemptionState: remainingCents === 0 ? 'full' : 'partial',
    entitlementCents: entitlement.amountCents,
    redeemedCents,
    remainingCents,
    expiredCents,
    unverifiedCents: 0,
    expiry,
    freshness,
    manualFallbackRequired: false,
    reasons,
    evidenceIds: [...new Set(evidenceIds)]
   });
  }

  const status = freshness.state === 'fresh'
   ? LYFT_EVIDENCE_STATUS.VERIFIED_UNUSED
   : LYFT_EVIDENCE_STATUS.LIKELY_UNUSED;
  reasons.push(freshness.state === 'fresh' ? 'lyft_cash_balance_freshly_confirmed' : 'lyft_cash_balance_confirmation_stale');
  return deepFreeze({
   entitlementId: entitlement.id,
   label: entitlement.label,
   mechanism: entitlement.mechanism,
   currency: entitlement.currency,
   cardRef: entitlement.cardRef,
   evidenceStatus: status,
   redemptionState: 'unused',
   entitlementCents: entitlement.amountCents,
   redeemedCents: 0,
   remainingCents,
   expiredCents,
   unverifiedCents: 0,
   expiry,
   freshness,
   manualFallbackRequired: freshness.state !== 'fresh',
   reasons,
   evidenceIds: [...new Set(evidenceIds)]
  });
 }

 let totalCashSpendCents = 0;
 let latestSpendRide = null;
 for (const ride of matchingRides) {
  if (ride.lyftCashCents > 0) {
   totalCashSpendCents += ride.lyftCashCents;
   evidenceIds.push(...ride.linkedIds);
   if (!latestSpendRide || ride.occurredAtMs > latestSpendRide.occurredAtMs) latestSpendRide = ride;
  }
 }
 if (totalCashSpendCents > 0) {
  reasons.push('lyft_cash_spend_observed_without_balance_snapshot');
  return deepFreeze({
   entitlementId: entitlement.id,
   label: entitlement.label,
   mechanism: entitlement.mechanism,
   currency: entitlement.currency,
   cardRef: entitlement.cardRef,
   evidenceStatus: LYFT_EVIDENCE_STATUS.VERIFIED_REDEEMED,
   redemptionState: 'partial',
   entitlementCents: entitlement.amountCents,
   redeemedCents: totalCashSpendCents,
   remainingCents: null,
   expiredCents: null,
   unverifiedCents: 0,
   expiry,
   freshness: classifyFreshness(latestSpendRide.occurredAtMs, nowMs, freshnessWindowMs, latestSpendRide.source),
   manualFallbackRequired: true,
   reasons,
   evidenceIds: [...new Set(evidenceIds)]
  });
 }

 if (hasNoChargeSignal) reasons.push('absent_card_charges_not_proof_of_unused');
 reasons.push('lyft_cash_balance_unverified_manual_confirmation_required');
 return deepFreeze({
  entitlementId: entitlement.id,
  label: entitlement.label,
  mechanism: entitlement.mechanism,
  currency: entitlement.currency,
  cardRef: entitlement.cardRef,
  evidenceStatus: LYFT_EVIDENCE_STATUS.UNVERIFIED,
  redemptionState: 'unknown',
  entitlementCents: entitlement.amountCents,
  redeemedCents: null,
  remainingCents: null,
  expiredCents: null,
  unverifiedCents: entitlement.amountCents,
  expiry,
  freshness: classifyFreshness(null, nowMs, freshnessWindowMs, LYFT_SOURCE_KIND.NONE),
  manualFallbackRequired: true,
  reasons,
  evidenceIds
 });
}

function reconcileIssuerReimbursement(entitlement, context) {
 const { rides, latestManual, issuerEvents, nowMs, freshnessWindowMs, expiringSoonMs } = context;
 const reasons = [];
 const evidenceIds = [];
 const expiry = classifyExpiry(entitlement.expiresAtMs, nowMs, expiringSoonMs);
 const expired = expiry.state === LYFT_EXPIRY_STATE.EXPIRED;

 const hasInAppCreditRides = rides.some(r => r.inAppCreditCents > 0 && matchesEntitlementWindow(entitlement, r));
 if (hasInAppCreditRides) reasons.push('in_app_credit_separated_from_issuer_reimbursement');

 const matchingEvents = issuerEvents.filter(e => {
  if (e.currency !== entitlement.currency) return false;
  if (e.entitlementId !== null) return e.entitlementId === entitlement.id;
  if (entitlement.cardRef !== null && e.cardRef !== null && e.cardRef !== entitlement.cardRef) return false;
  if (entitlement.periodStartMs !== null && e.occurredAtMs < entitlement.periodStartMs) return false;
  if (entitlement.expiresAtMs !== null && e.occurredAtMs > entitlement.expiresAtMs) return false;
  return true;
 });

 let statementCreditCents = 0;
 let latestCreditEvent = null;
 let hasPostedCharge = false;
 let hasNoChargeSignal = false;
 for (const event of matchingEvents) {
  if (event.kind === 'statement_credit') {
   statementCreditCents += event.amountCents;
   evidenceIds.push(event.eventId);
   if (!latestCreditEvent || event.occurredAtMs > latestCreditEvent.occurredAtMs) latestCreditEvent = event;
  } else if (event.kind === 'charge') {
   hasPostedCharge = true;
   evidenceIds.push(event.eventId);
  } else if (event.kind === 'no_charge_observed') {
   hasNoChargeSignal = true;
  }
 }

 const manualRedeemedCents = latestManual && (latestManual.status === 'redeemed' || latestManual.status === 'partial')
  ? (latestManual.redeemedCents !== null
   ? latestManual.redeemedCents
   : (latestManual.remainingCents !== null && latestManual.remainingCents < entitlement.amountCents
    ? entitlement.amountCents - latestManual.remainingCents
    : (latestManual.status === 'redeemed' ? entitlement.amountCents : 0)))
  : 0;

 if (statementCreditCents > 0 || manualRedeemedCents > 0) {
  const redeemedCents = Math.min(entitlement.amountCents, Math.max(statementCreditCents, manualRedeemedCents));
  const leftoverCents = Math.max(0, entitlement.amountCents - redeemedCents);
  const useStatement = latestCreditEvent && (!latestManual || latestCreditEvent.occurredAtMs >= latestManual.observedAtMs);
  if (latestManual && !useStatement) evidenceIds.push(latestManual.confirmationId);
  reasons.push(statementCreditCents > 0 ? 'issuer_statement_credit_posted' : 'issuer_reimbursement_manually_confirmed');
  return deepFreeze({
   entitlementId: entitlement.id,
   label: entitlement.label,
   mechanism: entitlement.mechanism,
   currency: entitlement.currency,
   cardRef: entitlement.cardRef,
   evidenceStatus: LYFT_EVIDENCE_STATUS.VERIFIED_REDEEMED,
   redemptionState: redeemedCents >= entitlement.amountCents ? 'full' : 'partial',
   entitlementCents: entitlement.amountCents,
   redeemedCents,
   remainingCents: expired ? 0 : leftoverCents,
   expiredCents: expired ? leftoverCents : 0,
   unverifiedCents: 0,
   expiry,
   freshness: classifyFreshness(
    useStatement ? latestCreditEvent.occurredAtMs : latestManual.observedAtMs,
    nowMs,
    freshnessWindowMs,
    useStatement ? LYFT_SOURCE_KIND.ISSUER_STATEMENT : LYFT_SOURCE_KIND.MANUAL_CONFIRMATION
   ),
   manualFallbackRequired: false,
   reasons,
   evidenceIds: [...new Set(evidenceIds)]
  });
 }

 if (latestManual && latestManual.status === 'unused') {
  evidenceIds.push(latestManual.confirmationId);
  const observedRemaining = Math.min(entitlement.amountCents, latestManual.remainingCents ?? entitlement.amountCents);
  const freshness = classifyFreshness(latestManual.observedAtMs, nowMs, freshnessWindowMs, LYFT_SOURCE_KIND.MANUAL_CONFIRMATION);
  const status = freshness.state === 'fresh'
   ? LYFT_EVIDENCE_STATUS.VERIFIED_UNUSED
   : LYFT_EVIDENCE_STATUS.LIKELY_UNUSED;
  reasons.push(freshness.state === 'fresh' ? 'issuer_reimbursement_unused_freshly_confirmed' : 'issuer_reimbursement_unused_confirmation_stale');
  return deepFreeze({
   entitlementId: entitlement.id,
   label: entitlement.label,
   mechanism: entitlement.mechanism,
   currency: entitlement.currency,
   cardRef: entitlement.cardRef,
   evidenceStatus: status,
   redemptionState: 'unused',
   entitlementCents: entitlement.amountCents,
   redeemedCents: 0,
   remainingCents: expired ? 0 : observedRemaining,
   expiredCents: expired ? observedRemaining : 0,
   unverifiedCents: 0,
   expiry,
   freshness,
   manualFallbackRequired: freshness.state !== 'fresh',
   reasons,
   evidenceIds: [...new Set(evidenceIds)]
  });
 }

 // Never infer unused from absent card charges; posted charges also do not prove statement credit yet.
 if (hasPostedCharge) reasons.push('posted_charge_awaiting_issuer_statement_credit');
 if (hasNoChargeSignal || !hasPostedCharge) reasons.push('absent_card_charges_not_proof_of_unused');
 return deepFreeze({
  entitlementId: entitlement.id,
  label: entitlement.label,
  mechanism: entitlement.mechanism,
  currency: entitlement.currency,
  cardRef: entitlement.cardRef,
  evidenceStatus: LYFT_EVIDENCE_STATUS.UNVERIFIED,
  redemptionState: 'unknown',
  entitlementCents: entitlement.amountCents,
  redeemedCents: null,
  remainingCents: null,
  expiredCents: null,
  unverifiedCents: entitlement.amountCents,
  expiry,
  freshness: classifyFreshness(null, nowMs, freshnessWindowMs, LYFT_SOURCE_KIND.NONE),
  manualFallbackRequired: true,
  reasons,
  evidenceIds: [...new Set(evidenceIds)]
 });
}

export function reconcileLyftEntitlement({
 entitlement,
 directBalance = null,
 directRides = [],
 manualConfirmations = [],
 receipts = [],
 issuerEvents = [],
 nowMs = Date.now(),
 freshnessWindowMs = LYFT_DEFAULT_CONFIG.freshnessWindowMs,
 expiringSoonMs = LYFT_DEFAULT_CONFIG.expiringSoonMs
} = {}) {
 const normEntitlement = normalizeEntitlement(entitlement);
 const now = parseTimestampMs(nowMs, 'nowMs');
 const windowMs = parsePositiveMs(freshnessWindowMs, 'freshnessWindowMs', LYFT_DEFAULT_CONFIG.freshnessWindowMs);
 const soonMs = parsePositiveMs(expiringSoonMs, 'expiringSoonMs', LYFT_DEFAULT_CONFIG.expiringSoonMs);

 const normDirectBalance = directBalance ? normalizeDirectBalance(directBalance) : null;
 const normDirectRides = directRides.map(r => normalizeRideEvidence(r, LYFT_SOURCE_KIND.DIRECT_API));
 const normReceipts = receipts.map(r => normalizeRideEvidence(r, LYFT_SOURCE_KIND.AUTHORIZED_RECEIPT));
 const normManuals = manualConfirmations
  .map(normalizeManualConfirmation)
  .filter(m => m.entitlementId === normEntitlement.id);
 const normIssuerEvents = issuerEvents.map(normalizeIssuerEvent);

 const rides = deduplicateRides(normDirectRides, normReceipts);
 const latestManual = latestByObservedAt(normManuals);
 const context = {
  directBalance: normDirectBalance && normDirectBalance.entitlementId === normEntitlement.id ? normDirectBalance : null,
  rides,
  latestManual,
  issuerEvents: normIssuerEvents,
  nowMs: now,
  freshnessWindowMs: windowMs,
  expiringSoonMs: soonMs
 };

 if (normEntitlement.mechanism === LYFT_CREDIT_MECHANISM.IN_APP_PROMO) {
  return reconcileInAppPromo(normEntitlement, context);
 }
 if (normEntitlement.mechanism === LYFT_CREDIT_MECHANISM.LYFT_CASH) {
  return reconcileLyftCash(normEntitlement, context);
 }
 return reconcileIssuerReimbursement(normEntitlement, context);
}

function withTimeout(promiseFactory, timeoutMs) {
 let timerId;
 const timeoutPromise = new Promise((_, reject) => {
  timerId = setTimeout(() => {
   const err = new Error('Provider request timed out');
   err.code = 'provider_timeout';
   reject(err);
  }, timeoutMs);
 });
 return Promise.race([Promise.resolve().then(promiseFactory), timeoutPromise]).finally(() => {
  clearTimeout(timerId);
 });
}

function emitTelemetry(onTelemetry, event) {
 if (typeof onTelemetry !== 'function') return;
 // Fail-safe privacy-safe telemetry: never alters or retries the operation.
 try {
  onTelemetry(Object.freeze(event));
 } catch {
  // Intentionally ignored.
 }
}

function summarizeBucket(items) {
 let verifiedRemainingCents = 0;
 let likelyRemainingCents = 0;
 let redeemedCents = 0;
 let expiredCents = 0;
 let unverifiedCents = 0;
 for (const item of items) {
  if (typeof item.redeemedCents === 'number') redeemedCents += item.redeemedCents;
  if (typeof item.expiredCents === 'number') expiredCents += item.expiredCents;
  if (typeof item.unverifiedCents === 'number') unverifiedCents += item.unverifiedCents;
  if (typeof item.remainingCents === 'number') {
   if (item.evidenceStatus === LYFT_EVIDENCE_STATUS.LIKELY_UNUSED) likelyRemainingCents += item.remainingCents;
   else verifiedRemainingCents += item.remainingCents;
  }
 }
 return Object.freeze({
  count: items.length,
  verifiedRemainingCents,
  likelyRemainingCents,
  redeemedCents,
  expiredCents,
  unverifiedCents
 });
}

export function createLyftBenefitsAdapter({
 enabled = false,
 authorize,
 provider = null,
 now = () => Date.now(),
 freshnessWindowMs = LYFT_DEFAULT_CONFIG.freshnessWindowMs,
 expiringSoonMs = LYFT_DEFAULT_CONFIG.expiringSoonMs,
 providerTimeoutMs = LYFT_DEFAULT_CONFIG.providerTimeoutMs,
 onTelemetry
} = {}) {
 if (typeof enabled !== 'boolean') throw new TypeError('Invalid enabled flag');
 if (typeof now !== 'function') throw new TypeError('Invalid clock');
 const validFreshnessMs = parsePositiveMs(freshnessWindowMs, 'freshnessWindowMs', LYFT_DEFAULT_CONFIG.freshnessWindowMs);
 const validExpiringSoonMs = parsePositiveMs(expiringSoonMs, 'expiringSoonMs', LYFT_DEFAULT_CONFIG.expiringSoonMs);
 const validTimeoutMs = parsePositiveMs(providerTimeoutMs, 'providerTimeoutMs', LYFT_DEFAULT_CONFIG.providerTimeoutMs);

 if (!enabled) {
  const disabledResult = deepFreeze({
   ok: false,
   code: 'adapter_disabled',
   error: 'Lyft benefits adapter is disabled',
   evidenceStatus: LYFT_EVIDENCE_STATUS.UNVERIFIED
  });
  const disabledCaps = describeLyftCapabilities({ enabled: false });
  return Object.freeze({
   capabilities: () => disabledCaps,
   async registerEntitlement() { return disabledResult; },
   async recordManualConfirmation() { return disabledResult; },
   async ingestReceipt() { return disabledResult; },
   async ingestIssuerEvent() { return disabledResult; },
   async syncDirectProvider() { return disabledResult; },
   async getSummary() { return disabledResult; }
  });
 }

 if (typeof authorize !== 'function') {
  throw new TypeError('Authorized gate function is required when Lyft benefits adapter is enabled');
 }

 const caps = describeLyftCapabilities({ enabled: true, provider });
 const entitlements = new Map();
 const manualConfirmationIds = new Set();
 const latestManualByEntitlement = new Map();
 const receiptsByKey = new Map();
 const issuerEventsById = new Map();
 const directBalancesByEntitlement = new Map();
 const directRidesById = new Map();
 let lastProviderSync = null;
 let inFlightSync = null;

 async function checkAuthorization(actor, action, scope) {
  if (!isPlainObject(actor) || typeof actor.id !== 'string' || !actor.id.trim()) {
   emitTelemetry(onTelemetry, { event: 'lyft_auth_denied', action, scope, reason: 'missing_actor' });
   return { ok: false, code: 'authorization_denied', error: 'Verified actor identity required' };
  }
  let decision;
  try {
   decision = await authorize({ actor: Object.freeze({ ...actor }), action, scope });
  } catch {
   emitTelemetry(onTelemetry, { event: 'lyft_auth_error', action, scope });
   return { ok: false, code: 'authorization_error', error: 'Authorization check failed' };
  }
  if (!decision || decision.allowed !== true) {
   emitTelemetry(onTelemetry, { event: 'lyft_auth_denied', action, scope, reason: 'policy_denied' });
   return { ok: false, code: 'authorization_denied', error: 'Lyft benefits action not authorized' };
  }
  return { ok: true };
 }

 return Object.freeze({
  capabilities: () => caps,

  async registerEntitlement(actor, rawEntitlement) {
   const auth = await checkAuthorization(actor, 'register_entitlement', LYFT_SCOPES.MANUAL_RECORD);
   if (!auth.ok) return deepFreeze(auth);
   let entitlement;
   try {
    entitlement = normalizeEntitlement(rawEntitlement);
   } catch (err) {
    return deepFreeze({ ok: false, code: 'invalid_input', error: err.message });
   }
   entitlements.set(entitlement.id, entitlement);
   emitTelemetry(onTelemetry, { event: 'lyft_entitlement_registered', mechanism: entitlement.mechanism });
   return deepFreeze({ ok: true, entitlementId: entitlement.id, mechanism: entitlement.mechanism });
  },

  async recordManualConfirmation(actor, rawConfirmation) {
   const auth = await checkAuthorization(actor, 'record_manual_confirmation', LYFT_SCOPES.MANUAL_RECORD);
   if (!auth.ok) return deepFreeze(auth);
   let confirmation;
   try {
    confirmation = normalizeManualConfirmation(rawConfirmation);
   } catch (err) {
    return deepFreeze({ ok: false, code: 'invalid_input', error: err.message });
   }
   if (!entitlements.has(confirmation.entitlementId)) {
    return deepFreeze({ ok: false, code: 'unknown_entitlement', error: 'Entitlement not registered' });
   }
   if (manualConfirmationIds.has(confirmation.confirmationId)) {
    return deepFreeze({ ok: true, applied: false, duplicate: true, stale: false, confirmationId: confirmation.confirmationId });
   }
   const existing = latestManualByEntitlement.get(confirmation.entitlementId);
   if (existing && confirmation.observedAtMs < existing.observedAtMs) {
    manualConfirmationIds.add(confirmation.confirmationId);
    return deepFreeze({ ok: true, applied: false, duplicate: false, stale: true, confirmationId: confirmation.confirmationId });
   }
   manualConfirmationIds.add(confirmation.confirmationId);
   latestManualByEntitlement.set(confirmation.entitlementId, confirmation);
   emitTelemetry(onTelemetry, { event: 'lyft_manual_confirmation_recorded', status: confirmation.status });
   return deepFreeze({ ok: true, applied: true, duplicate: false, stale: false, confirmationId: confirmation.confirmationId });
  },

  async ingestReceipt(actor, rawReceipt) {
   const auth = await checkAuthorization(actor, 'ingest_receipt', LYFT_SCOPES.RECEIPT_INGEST);
   if (!auth.ok) return deepFreeze(auth);
   let receipt;
   try {
    receipt = normalizeRideEvidence(rawReceipt, LYFT_SOURCE_KIND.AUTHORIZED_RECEIPT);
   } catch (err) {
    return deepFreeze({ ok: false, code: 'invalid_input', error: err.message });
   }
   if (receiptsByKey.has(receipt.rideId)) {
    return deepFreeze({ ok: true, applied: false, duplicate: true, rideId: receipt.rideId });
   }
   receiptsByKey.set(receipt.rideId, receipt);
   emitTelemetry(onTelemetry, { event: 'lyft_receipt_ingested' });
   return deepFreeze({ ok: true, applied: true, duplicate: false, rideId: receipt.rideId });
  },

  async ingestIssuerEvent(actor, rawEvent) {
   const auth = await checkAuthorization(actor, 'ingest_issuer_event', LYFT_SCOPES.ISSUER_INGEST);
   if (!auth.ok) return deepFreeze(auth);
   let event;
   try {
    event = normalizeIssuerEvent(rawEvent);
   } catch (err) {
    return deepFreeze({ ok: false, code: 'invalid_input', error: err.message });
   }
   if (issuerEventsById.has(event.eventId)) {
    return deepFreeze({ ok: true, applied: false, duplicate: true, eventId: event.eventId });
   }
   issuerEventsById.set(event.eventId, event);
   emitTelemetry(onTelemetry, { event: 'lyft_issuer_event_ingested', kind: event.kind });
   return deepFreeze({ ok: true, applied: true, duplicate: false, eventId: event.eventId });
  },

  async syncDirectProvider(actor, options = {}) {
   const auth = await checkAuthorization(actor, 'sync_direct_provider', LYFT_SCOPES.READ);
   if (!auth.ok) return deepFreeze(auth);

   const canFetchBalances = caps.directPromotionalBalance === LYFT_CAPABILITY_STATE.AVAILABLE;
   const canFetchRides = caps.directRideHistory === LYFT_CAPABILITY_STATE.AVAILABLE;
   if (!canFetchBalances && !canFetchRides) {
    const observedAtMs = parseTimestampMs(now(), 'now');
    lastProviderSync = Object.freeze({
     status: 'unavailable',
     observedAtMs,
     code: 'provider_unavailable'
    });
    emitTelemetry(onTelemetry, { event: 'lyft_direct_sync_unavailable' });
    return deepFreeze({
     ok: false,
     code: 'provider_unavailable',
     error: 'Direct Lyft promotional balance and ride history API is unavailable; use manual confirmation or authorized receipts.',
     fallback: 'manual_or_receipt',
     capabilities: caps
    });
   }

   if (inFlightSync) return inFlightSync;

   const startedAt = parseTimestampMs(now(), 'now');
   const run = (async () => {
    const accountRef = parseOptionalId(options.accountRef, 'accountRef', 64);
    let appliedBalances = 0;
    let staleBalances = 0;
    let appliedRides = 0;
    let duplicateRides = 0;
    try {
     if (canFetchBalances) {
      const rawBalances = await withTimeout(
       () => provider.fetchBalances({ actorId: actor.id, accountRef, scope: LYFT_SCOPES.READ }),
       validTimeoutMs
      );
      if (!Array.isArray(rawBalances)) throw new TypeError('Invalid provider balance response');
      for (const item of rawBalances) {
       const normalized = normalizeDirectBalance(item);
       const prev = directBalancesByEntitlement.get(normalized.entitlementId);
       if (prev && normalized.observedAtMs < prev.observedAtMs) {
        staleBalances++;
        continue;
       }
       directBalancesByEntitlement.set(normalized.entitlementId, normalized);
       appliedBalances++;
      }
     }

     if (canFetchRides) {
      const rawRides = await withTimeout(
       () => provider.fetchRides({ actorId: actor.id, accountRef, scope: LYFT_SCOPES.READ }),
       validTimeoutMs
      );
      if (!Array.isArray(rawRides)) throw new TypeError('Invalid provider ride response');
      for (const item of rawRides) {
       const normalized = normalizeRideEvidence(item, LYFT_SOURCE_KIND.DIRECT_API);
       if (directRidesById.has(normalized.rideId)) {
        duplicateRides++;
        continue;
       }
       directRidesById.set(normalized.rideId, normalized);
       appliedRides++;
      }
     }

     const finishedAt = parseTimestampMs(now(), 'now');
     lastProviderSync = Object.freeze({
      status: 'ok',
      observedAtMs: finishedAt,
      code: 'synced'
     });
     emitTelemetry(onTelemetry, {
      event: 'lyft_direct_sync_ok',
      durationMs: Math.max(0, finishedAt - startedAt),
      appliedBalances,
      appliedRides
     });
     return deepFreeze({
      ok: true,
      appliedBalances,
      staleBalances,
      appliedRides,
      duplicateRides,
      syncedAt: isoOrNull(finishedAt),
      capabilities: caps
     });
    } catch (err) {
     const finishedAt = parseTimestampMs(now(), 'now');
     const code = err?.code === 'provider_timeout'
      ? 'provider_timeout'
      : err?.code === 'provider_auth_denied'
       ? 'provider_auth_denied'
       : err instanceof TypeError
        ? 'provider_invalid_response'
        : 'provider_error';
     lastProviderSync = Object.freeze({
      status: 'failed',
      observedAtMs: finishedAt,
      code
     });
     emitTelemetry(onTelemetry, {
      event: 'lyft_direct_sync_failed',
      code,
      durationMs: Math.max(0, finishedAt - startedAt)
     });
     return deepFreeze({
      ok: false,
      code,
      error: 'Direct Lyft provider sync failed; retaining existing verified records and manual fallback.',
      fallback: 'manual_or_receipt',
      capabilities: caps
     });
    } finally {
     inFlightSync = null;
    }
   })();

   inFlightSync = run;
   return run;
  },

  async getSummary(actor) {
   const auth = await checkAuthorization(actor, 'get_summary', LYFT_SCOPES.READ);
   if (!auth.ok) return deepFreeze(auth);
   const nowMs = parseTimestampMs(now(), 'now');
   const allDirectRides = Array.from(directRidesById.values());
   const allReceipts = Array.from(receiptsByKey.values());
   const allIssuerEvents = Array.from(issuerEventsById.values());

   const inAppPromotionalCredits = [];
   const lyftCash = [];
   const issuerReimbursements = [];

   for (const entitlement of entitlements.values()) {
    const manual = latestManualByEntitlement.get(entitlement.id);
    const reconciled = reconcileLyftEntitlement({
     entitlement: {
      id: entitlement.id,
      label: entitlement.label,
      mechanism: entitlement.mechanism,
      amountCents: entitlement.amountCents,
      currency: entitlement.currency,
      periodStart: entitlement.periodStartMs,
      expiresAt: entitlement.expiresAtMs,
      cardRef: entitlement.cardRef
     },
     directBalance: directBalancesByEntitlement.get(entitlement.id)
      ? {
       entitlementId: entitlement.id,
       observedAt: directBalancesByEntitlement.get(entitlement.id).observedAtMs,
       currency: directBalancesByEntitlement.get(entitlement.id).currency,
       remainingCents: directBalancesByEntitlement.get(entitlement.id).remainingCents,
       redeemedCents: directBalancesByEntitlement.get(entitlement.id).redeemedCents,
       balanceCents: directBalancesByEntitlement.get(entitlement.id).balanceCents,
       expiresAt: directBalancesByEntitlement.get(entitlement.id).expiresAtMs
      }
      : null,
     directRides: allDirectRides.map(r => ({
      rideId: r.rideId,
      entitlementId: r.entitlementId,
      occurredAt: r.occurredAtMs,
      currency: r.currency,
      subtotalCents: r.subtotalCents,
      inAppCreditCents: r.inAppCreditCents,
      lyftCashCents: r.lyftCashCents,
      cardChargedCents: r.cardChargedCents
     })),
     manualConfirmations: manual
      ? [{
       confirmationId: manual.confirmationId,
       entitlementId: manual.entitlementId,
       observedAt: manual.observedAtMs,
       status: manual.status,
       remainingCents: manual.remainingCents,
       redeemedCents: manual.redeemedCents,
       balanceCents: manual.balanceCents,
       expiresAt: manual.expiresAtMs,
       currency: manual.currency
      }]
      : [],
     receipts: allReceipts.map(r => ({
      receiptId: r.evidenceId,
      rideId: r.rideId,
      entitlementId: r.entitlementId,
      occurredAt: r.occurredAtMs,
      currency: r.currency,
      subtotalCents: r.subtotalCents,
      inAppCreditCents: r.inAppCreditCents,
      lyftCashCents: r.lyftCashCents,
      cardChargedCents: r.cardChargedCents
     })),
     issuerEvents: allIssuerEvents.map(e => ({
      eventId: e.eventId,
      entitlementId: e.entitlementId,
      occurredAt: e.occurredAtMs,
      kind: e.kind,
      amountCents: e.amountCents,
      currency: e.currency,
      cardRef: e.cardRef
     })),
     nowMs,
     freshnessWindowMs: validFreshnessMs,
     expiringSoonMs: validExpiringSoonMs
    });

    if (entitlement.mechanism === LYFT_CREDIT_MECHANISM.IN_APP_PROMO) {
     inAppPromotionalCredits.push(reconciled);
    } else if (entitlement.mechanism === LYFT_CREDIT_MECHANISM.LYFT_CASH) {
     lyftCash.push(reconciled);
    } else {
     issuerReimbursements.push(reconciled);
    }
   }

   emitTelemetry(onTelemetry, {
    event: 'lyft_summary_read',
    entitlementCount: entitlements.size
   });

   return deepFreeze({
    ok: true,
    generatedAt: isoOrNull(nowMs),
    capabilities: caps,
    providerStatus: lastProviderSync
     ? {
      status: lastProviderSync.status,
      code: lastProviderSync.code,
      freshness: classifyFreshness(
       lastProviderSync.observedAtMs,
       nowMs,
       validFreshnessMs,
       LYFT_SOURCE_KIND.DIRECT_API
      )
     }
     : {
      status: caps.directPromotionalBalance === LYFT_CAPABILITY_STATE.AVAILABLE || caps.directRideHistory === LYFT_CAPABILITY_STATE.AVAILABLE
       ? 'never_synced'
       : 'unavailable',
      code: caps.directPromotionalBalance === LYFT_CAPABILITY_STATE.AVAILABLE || caps.directRideHistory === LYFT_CAPABILITY_STATE.AVAILABLE
       ? 'never_synced'
       : 'provider_unavailable',
      freshness: classifyFreshness(null, nowMs, validFreshnessMs, LYFT_SOURCE_KIND.NONE)
     },
    inAppPromotionalCredits,
    lyftCash,
    issuerReimbursements,
    totals: {
     inAppPromotionalCredits: summarizeBucket(inAppPromotionalCredits),
     lyftCash: summarizeBucket(lyftCash),
     issuerReimbursements: summarizeBucket(issuerReimbursements)
    }
   });
  }
 });
}

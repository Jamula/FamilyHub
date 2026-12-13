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

const MAX_DATE_MS = 8_640_000_000_000_000;
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;

function parseTimestampMs(value, field) {
 if (typeof value === 'number') {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_DATE_MS) throw new TypeError(`Invalid ${field}`);
  return value;
 }
 if (typeof value === 'string' && value.trim()) {
  const parsed = Date.parse(value);
  if (Number.isFinite(parsed) && parsed >= 0 && parsed <= MAX_DATE_MS) return parsed;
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
 if (observedMs > now + MAX_CLOCK_SKEW_MS) {
  return deepFreeze({
   source,
   observedAt: isoOrNull(observedMs),
   ageMs: null,
   state: 'future',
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
 if (raw.status === 'partial' && remainingCents === null && redeemedCents === null && balanceCents === null) {
  throw new TypeError('Partial manual confirmation requires a monetary amount');
 }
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
// privacy-safe financial reconciliation fields. Omitted amounts stay null (unknown).
function normalizeRideEvidence(raw, source, nowMs) {
 if (!isPlainObject(raw)) throw new TypeError('Invalid ride evidence');
 const rideId = parseId(raw.rideId, 'ride.rideId');
 const evidenceId = source === LYFT_SOURCE_KIND.AUTHORIZED_RECEIPT
  ? parseId(raw.receiptId ?? raw.rideId, 'receipt.receiptId')
  : rideId;
 const occurredAtMs = parseTimestampMs(raw.occurredAt, 'ride.occurredAt');
 if (occurredAtMs > nowMs + MAX_CLOCK_SKEW_MS) {
  throw new TypeError('Ride timestamp cannot be in the future');
 }
 const currency = parseCurrency(raw.currency);
 const subtotalCents = parseOptionalCents(raw.subtotalCents, 'ride.subtotalCents');
 const inAppCreditCents = parseOptionalCents(raw.inAppCreditCents, 'ride.inAppCreditCents');
 const lyftCashCents = parseOptionalCents(raw.lyftCashCents, 'ride.lyftCashCents');
 const cardChargedCents = parseOptionalCents(raw.cardChargedCents, 'ride.cardChargedCents');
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

function normalizeIssuerEvent(raw, nowMs) {
 if (!isPlainObject(raw)) throw new TypeError('Invalid issuer event');
 const eventId = parseId(raw.eventId, 'issuerEvent.eventId');
 const entitlementId = parseOptionalId(raw.entitlementId, 'issuerEvent.entitlementId');
 const occurredAtMs = parseTimestampMs(raw.occurredAt, 'issuerEvent.occurredAt');
 if (occurredAtMs > nowMs + MAX_CLOCK_SKEW_MS) {
  throw new TypeError('Issuer event timestamp cannot be in the future');
 }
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
 if (remainingCents === null && redeemedCents === null && balanceCents === null) {
  throw new TypeError('Direct balance requires a monetary measurement');
 }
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
 if (item.entitlementId !== null && item.entitlementId !== entitlement.id) return false;
 if (entitlement.periodStartMs !== null && item.occurredAtMs < entitlement.periodStartMs) return false;
 if (entitlement.expiresAtMs !== null && item.occurredAtMs > entitlement.expiresAtMs) return false;
 return true;
}

function matchesIssuerEntitlement(entitlement, event) {
 if (event.currency !== entitlement.currency) return false;
 if (event.entitlementId !== null) return event.entitlementId === entitlement.id;
 if (entitlement.cardRef === null || event.cardRef === null || event.cardRef !== entitlement.cardRef) return false;
 if (entitlement.periodStartMs !== null && event.occurredAtMs < entitlement.periodStartMs) return false;
 if (entitlement.expiresAtMs !== null && event.occurredAtMs > entitlement.expiresAtMs) return false;
 return true;
}

function mergeRideRecords(primary, secondary) {
 const sameCurrency = secondary && secondary.currency === primary.currency;
 const linkedIds = sameCurrency
  ? [...new Set([...(secondary.linkedIds ?? []), primary.evidenceId])]
  : [primary.evidenceId];
 return {
  ...primary,
  entitlementId: primary.entitlementId ?? (sameCurrency ? secondary.entitlementId : null) ?? null,
  subtotalCents: primary.subtotalCents ?? (sameCurrency ? secondary.subtotalCents : null) ?? null,
  inAppCreditCents: primary.inAppCreditCents ?? (sameCurrency ? secondary.inAppCreditCents : null) ?? null,
  lyftCashCents: primary.lyftCashCents ?? (sameCurrency ? secondary.lyftCashCents : null) ?? null,
  cardChargedCents: primary.cardChargedCents ?? (sameCurrency ? secondary.cardChargedCents : null) ?? null,
  linkedIds
 };
}

function deduplicateRides(directRides, receipts) {
 const byRideId = new Map();
 for (const receipt of receipts) {
  const existing = byRideId.get(receipt.rideId);
  if (!existing || receipt.occurredAtMs > existing.occurredAtMs) {
   byRideId.set(receipt.rideId, mergeRideRecords(receipt, existing));
  } else {
   byRideId.set(receipt.rideId, mergeRideRecords(existing, { ...receipt, linkedIds: [receipt.evidenceId] }));
  }
 }
 // Direct API rides take precedence when non-null, while preserving receipt fields omitted by the provider.
 for (const ride of directRides) {
  const existing = byRideId.get(ride.rideId);
  byRideId.set(ride.rideId, mergeRideRecords(ride, existing));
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

 const usableDirectBalance = directBalance && (directBalance.remainingCents !== null || directBalance.redeemedCents !== null)
  ? directBalance
  : null;
 const snapshot = pickBestSnapshot(usableDirectBalance, latestManual);
 const effectiveExpiresAtMs = snapshot?.expiresAtMs ?? usableDirectBalance?.expiresAtMs ?? latestManual?.expiresAtMs ?? entitlement.expiresAtMs;
 const expiry = classifyExpiry(effectiveExpiresAtMs, nowMs, expiringSoonMs);
 const expired = expiry.state === LYFT_EXPIRY_STATE.EXPIRED;

 const usableSnapshot = snapshot && snapshot.status !== 'unknown' ? snapshot : null;
 let rideRedeemedCents = 0;
 let postSnapshotRideRedeemedCents = 0;
 let latestRedeemingRide = null;
 let latestRide = null;
 for (const ride of matchingRides) {
  if (!latestRide || ride.occurredAtMs > latestRide.occurredAtMs) latestRide = ride;
  if (typeof ride.inAppCreditCents === 'number' && ride.inAppCreditCents > 0) {
   rideRedeemedCents += ride.inAppCreditCents;
   if (usableSnapshot && ride.occurredAtMs > usableSnapshot.observedAtMs) {
    postSnapshotRideRedeemedCents += ride.inAppCreditCents;
   }
   evidenceIds.push(...ride.linkedIds);
   if (!latestRedeemingRide || ride.occurredAtMs > latestRedeemingRide.occurredAtMs) {
    latestRedeemingRide = ride;
   }
  }
 }

 if (usableSnapshot) {
  evidenceIds.push(usableSnapshot.source === LYFT_SOURCE_KIND.MANUAL_CONFIRMATION ? usableSnapshot.confirmationId : `direct:${entitlement.id}`);
 }

 const preExpiryBalance = usableSnapshot !== null && (entitlement.expiresAtMs === null || usableSnapshot.observedAtMs < entitlement.expiresAtMs);
 const snapshotRedeemedCents = usableSnapshot
  ? (usableSnapshot.redeemedCents !== null
   ? usableSnapshot.redeemedCents
   : (preExpiryBalance && usableSnapshot.remainingCents !== null && usableSnapshot.remainingCents < entitlement.amountCents
    ? entitlement.amountCents - usableSnapshot.remainingCents
    : (usableSnapshot.status === 'redeemed' ? entitlement.amountCents : 0)))
  : 0;

 const isRedeemed = rideRedeemedCents > 0 ||
  snapshotRedeemedCents > 0 ||
  usableSnapshot?.status === 'redeemed';

 if (isRedeemed) {
  const incrementalRedeemed = usableSnapshot ? snapshotRedeemedCents + postSnapshotRideRedeemedCents : 0;
  const redeemedCents = Math.min(entitlement.amountCents, Math.max(rideRedeemedCents, incrementalRedeemed));
  const leftoverCents = Math.max(0, entitlement.amountCents - redeemedCents);
  const remainingCents = expired ? 0 : leftoverCents;
  const expiredCents = expired ? leftoverCents : 0;
  const authoritativeObservedAt = latestRedeemingRide && (!usableSnapshot || latestRedeemingRide.occurredAtMs >= usableSnapshot.observedAtMs)
   ? latestRedeemingRide.occurredAtMs
   : usableSnapshot.observedAtMs;
  const authoritativeSource = latestRedeemingRide && (!usableSnapshot || latestRedeemingRide.occurredAtMs >= usableSnapshot.observedAtMs)
   ? latestRedeemingRide.source
   : usableSnapshot.source;
  const freshness = classifyFreshness(authoritativeObservedAt, nowMs, freshnessWindowMs, authoritativeSource);
  const balanceFreshness = usableSnapshot
   ? classifyFreshness(usableSnapshot.observedAtMs, nowMs, freshnessWindowMs, usableSnapshot.source)
   : freshness;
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
   freshness,
   balanceFreshness,
   manualFallbackRequired: remainingCents > 0 && balanceFreshness.state !== 'fresh',
   reasons,
   evidenceIds: [...new Set(evidenceIds)]
  });
 }

 const postExpiryZeroAmbiguous = usableSnapshot !== null &&
  !preExpiryBalance &&
  usableSnapshot.remainingCents === 0 &&
  usableSnapshot.redeemedCents === null &&
  usableSnapshot.status !== 'unused';
 const hasUsableUnusedSnapshot = usableSnapshot !== null && !postExpiryZeroAmbiguous && (
  usableSnapshot.remainingCents !== null ||
  usableSnapshot.redeemedCents === 0 ||
  usableSnapshot.status === 'unused'
 );
 if (hasUsableUnusedSnapshot) {
  const observedRemaining = usableSnapshot.remainingCents ?? entitlement.amountCents;
  const boundedRemaining = Math.min(entitlement.amountCents, observedRemaining);
  const freshness = classifyFreshness(usableSnapshot.observedAtMs, nowMs, freshnessWindowMs, usableSnapshot.source);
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

 // Only treat rides as a likely_unused signal when every matching ride explicitly observed zero in-app credit.
 if (latestRide && matchingRides.every(r => r.inAppCreditCents === 0)) {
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

 const snapshot = pickBestSnapshot(directBalance, latestManual);
 const effectiveExpiresAtMs = snapshot?.expiresAtMs ?? directBalance?.expiresAtMs ?? latestManual?.expiresAtMs ?? entitlement.expiresAtMs;
 const expiry = classifyExpiry(effectiveExpiresAtMs, nowMs, expiringSoonMs);
 const expired = expiry.state === LYFT_EXPIRY_STATE.EXPIRED;

 const snapshotBalanceCents = snapshot
  ? (snapshot.balanceCents ?? snapshot.remainingCents ?? (snapshot.status === 'redeemed' ? 0 : null))
  : null;

 if (snapshot && snapshot.status !== 'unknown' && snapshotBalanceCents !== null) {
  evidenceIds.push(snapshot.source === LYFT_SOURCE_KIND.MANUAL_CONFIRMATION ? snapshot.confirmationId : `direct:${entitlement.id}`);
  let historicalSpendCents = 0;
  let postSnapshotSpendCents = 0;
  let latestSpendRide = null;
  for (const ride of matchingRides) {
   if (typeof ride.lyftCashCents === 'number' && ride.lyftCashCents > 0) {
    historicalSpendCents += ride.lyftCashCents;
    evidenceIds.push(...ride.linkedIds);
    if (ride.occurredAtMs > snapshot.observedAtMs) {
     postSnapshotSpendCents += ride.lyftCashCents;
     if (!latestSpendRide || ride.occurredAtMs > latestSpendRide.occurredAtMs) latestSpendRide = ride;
    }
   }
  }
  const adjustedBalanceCents = Math.max(0, snapshotBalanceCents - postSnapshotSpendCents);
  const remainingCents = expired ? 0 : adjustedBalanceCents;
  const expiredCents = expired ? adjustedBalanceCents : 0;
  const observedAtMs = latestSpendRide ? latestSpendRide.occurredAtMs : snapshot.observedAtMs;
  const source = latestSpendRide ? latestSpendRide.source : snapshot.source;
  const freshness = classifyFreshness(observedAtMs, nowMs, freshnessWindowMs, source);
  const balanceFreshness = classifyFreshness(snapshot.observedAtMs, nowMs, freshnessWindowMs, snapshot.source);

  const snapshotRedeemedCents = snapshot.redeemedCents !== null
   ? snapshot.redeemedCents
   : (snapshot.status === 'redeemed' || snapshot.status === 'partial'
    ? Math.max(0, entitlement.amountCents - snapshotBalanceCents)
    : 0);
  const totalRedeemedCents = Math.max(historicalSpendCents, snapshotRedeemedCents + postSnapshotSpendCents);

  if (totalRedeemedCents > 0 || snapshot.status === 'redeemed' || snapshot.status === 'partial') {
   reasons.push(postSnapshotSpendCents > 0 ? 'lyft_cash_spend_applied_after_snapshot' : 'lyft_cash_redemption_confirmed');
   return deepFreeze({
    entitlementId: entitlement.id,
    label: entitlement.label,
    mechanism: entitlement.mechanism,
    currency: entitlement.currency,
    cardRef: entitlement.cardRef,
    evidenceStatus: LYFT_EVIDENCE_STATUS.VERIFIED_REDEEMED,
    redemptionState: adjustedBalanceCents === 0 ? 'full' : 'partial',
    entitlementCents: entitlement.amountCents,
    redeemedCents: totalRedeemedCents,
    remainingCents,
    expiredCents,
    unverifiedCents: 0,
    expiry,
    freshness,
    balanceFreshness,
    manualFallbackRequired: remainingCents > 0 && balanceFreshness.state !== 'fresh',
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
  if (typeof ride.lyftCashCents === 'number' && ride.lyftCashCents > 0) {
   totalCashSpendCents += ride.lyftCashCents;
   evidenceIds.push(...ride.linkedIds);
   if (!latestSpendRide || ride.occurredAtMs > latestSpendRide.occurredAtMs) latestSpendRide = ride;
  }
 }
 const snapshotOnlyRedeemedCents = snapshot && snapshot.status !== 'unknown' && snapshot.redeemedCents !== null
  ? snapshot.redeemedCents
  : 0;
 if (totalCashSpendCents > 0 || snapshotOnlyRedeemedCents > 0) {
  const postSnap = snapshot && snapshotOnlyRedeemedCents > 0
   ? matchingRides
    .filter(r => typeof r.lyftCashCents === 'number' && r.lyftCashCents > 0 && r.occurredAtMs > snapshot.observedAtMs)
    .reduce((sum, r) => sum + r.lyftCashCents, 0)
   : 0;
  const redeemedCents = Math.max(totalCashSpendCents, snapshotOnlyRedeemedCents + postSnap);
  if (snapshot && snapshotOnlyRedeemedCents > 0) {
   evidenceIds.push(snapshot.source === LYFT_SOURCE_KIND.MANUAL_CONFIRMATION ? snapshot.confirmationId : `direct:${entitlement.id}`);
  }
  const useRide = latestSpendRide && (!snapshot || latestSpendRide.occurredAtMs >= snapshot.observedAtMs);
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
   redeemedCents,
   remainingCents: null,
   expiredCents: null,
   unverifiedCents: 0,
   expiry,
   freshness: classifyFreshness(
    useRide ? latestSpendRide.occurredAtMs : snapshot.observedAtMs,
    nowMs,
    freshnessWindowMs,
    useRide ? latestSpendRide.source : snapshot.source
   ),
   manualFallbackRequired: true,
   reasons,
   evidenceIds: [...new Set(evidenceIds)]
  });
 }

 if (hasNoChargeSignal || issuerEvents.length === 0) reasons.push('absent_card_charges_not_proof_of_unused');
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

 const hasInAppCreditRides = rides.some(r => typeof r.inAppCreditCents === 'number' && r.inAppCreditCents > 0 && matchesEntitlementWindow(entitlement, r));
 if (hasInAppCreditRides) reasons.push('in_app_credit_separated_from_issuer_reimbursement');

 const matchingEvents = issuerEvents.filter(e => matchesIssuerEntitlement(entitlement, e));

 let statementCreditCents = 0;
 let postSnapshotCreditCents = 0;
 let latestCreditEvent = null;
 let hasPostedCharge = false;
 let hasNoChargeSignal = false;
 for (const event of matchingEvents) {
  if (event.kind === 'statement_credit') {
   statementCreditCents += event.amountCents;
   if (latestManual && event.occurredAtMs > latestManual.observedAtMs) {
    postSnapshotCreditCents += event.amountCents;
   }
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
  const incrementalRedeemed = latestManual ? manualRedeemedCents + postSnapshotCreditCents : 0;
  const redeemedCents = Math.min(entitlement.amountCents, Math.max(statementCreditCents, incrementalRedeemed));
  const leftoverCents = Math.max(0, entitlement.amountCents - redeemedCents);
  const useStatement = latestCreditEvent && (!latestManual || latestCreditEvent.occurredAtMs >= latestManual.observedAtMs);
  const freshness = classifyFreshness(
   useStatement ? latestCreditEvent.occurredAtMs : latestManual.observedAtMs,
   nowMs,
   freshnessWindowMs,
   useStatement ? LYFT_SOURCE_KIND.ISSUER_STATEMENT : LYFT_SOURCE_KIND.MANUAL_CONFIRMATION
  );
  const remainingCents = expired ? 0 : leftoverCents;
  const balanceFreshness = latestManual && latestManual.status !== 'unknown'
   ? classifyFreshness(latestManual.observedAtMs, nowMs, freshnessWindowMs, LYFT_SOURCE_KIND.MANUAL_CONFIRMATION)
   : freshness;
  if (latestManual && manualRedeemedCents > 0) evidenceIds.push(latestManual.confirmationId);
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
   remainingCents,
   expiredCents: expired ? leftoverCents : 0,
   unverifiedCents: 0,
   expiry,
   freshness,
   balanceFreshness,
   manualFallbackRequired: remainingCents > 0 && balanceFreshness.state !== 'fresh',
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
 const normDirectRides = directRides.map(r => normalizeRideEvidence(r, LYFT_SOURCE_KIND.DIRECT_API, now));
 const normReceipts = receipts.map(r => normalizeRideEvidence(r, LYFT_SOURCE_KIND.AUTHORIZED_RECEIPT, now));
 const normManuals = manualConfirmations
  .map(normalizeManualConfirmation)
  .filter(m => {
   if (m.entitlementId !== normEntitlement.id || m.currency !== normEntitlement.currency) return false;
   if (normEntitlement.mechanism !== LYFT_CREDIT_MECHANISM.LYFT_CASH && m.status === 'partial' && m.remainingCents === null && m.redeemedCents === null) {
    throw new TypeError('Partial manual confirmation requires remainingCents or redeemedCents');
   }
   return true;
  });
 const seenEventIds = new Set();
 const normIssuerEvents = [];
 for (const raw of issuerEvents) {
  const ev = normalizeIssuerEvent(raw, now);
  if (seenEventIds.has(ev.eventId)) continue;
  seenEventIds.add(ev.eventId);
  normIssuerEvents.push(ev);
 }

 const rides = deduplicateRides(normDirectRides, normReceipts);
 const latestManual = latestByObservedAt(normManuals);
 const context = {
  directBalance: normDirectBalance && normDirectBalance.entitlementId === normEntitlement.id && normDirectBalance.currency === normEntitlement.currency
   ? normDirectBalance
   : null,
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
 // Fail-safe privacy-safe telemetry: swallows sync throws and async rejections without awaiting or retrying.
 try {
  const result = onTelemetry(Object.freeze(event));
  if (result && typeof result.catch === 'function') result.catch(() => {});
 } catch {
  // Intentionally ignored.
 }
}

function summarizeBucket(items) {
 const byCurrencyMutable = new Map();
 for (const item of items) {
  let bucket = byCurrencyMutable.get(item.currency);
  if (!bucket) {
   bucket = {
    currency: item.currency,
    count: 0,
    verifiedRemainingCents: 0,
    likelyRemainingCents: 0,
    redeemedCents: 0,
    expiredCents: 0,
    unverifiedCents: 0
   };
   byCurrencyMutable.set(item.currency, bucket);
  }
  bucket.count++;
  if (typeof item.redeemedCents === 'number') bucket.redeemedCents += item.redeemedCents;
  if (typeof item.expiredCents === 'number') bucket.expiredCents += item.expiredCents;
  if (typeof item.unverifiedCents === 'number') bucket.unverifiedCents += item.unverifiedCents;
  if (typeof item.remainingCents === 'number') {
   const effectiveBalanceFreshness = item.balanceFreshness ?? item.freshness;
   const isFreshVerifiedRemaining = effectiveBalanceFreshness?.state === 'fresh' && item.evidenceStatus !== LYFT_EVIDENCE_STATUS.LIKELY_UNUSED;
   if (isFreshVerifiedRemaining) bucket.verifiedRemainingCents += item.remainingCents;
   else bucket.likelyRemainingCents += item.remainingCents;
  }
 }
 const currencies = Array.from(byCurrencyMutable.keys()).sort();
 const byCurrency = {};
 for (const code of currencies) {
  byCurrency[code] = Object.freeze(byCurrencyMutable.get(code));
 }
 if (currencies.length === 0) {
  return deepFreeze({
   currency: null,
   currencies,
   count: 0,
   verifiedRemainingCents: 0,
   likelyRemainingCents: 0,
   redeemedCents: 0,
   expiredCents: 0,
   unverifiedCents: 0,
   byCurrency
  });
 }
 if (currencies.length === 1) {
  const only = byCurrency[currencies[0]];
  return deepFreeze({
   currency: only.currency,
   currencies,
   count: only.count,
   verifiedRemainingCents: only.verifiedRemainingCents,
   likelyRemainingCents: only.likelyRemainingCents,
   redeemedCents: only.redeemedCents,
   expiredCents: only.expiredCents,
   unverifiedCents: only.unverifiedCents,
   byCurrency
  });
 }
 // Multiple currencies present: never sum mixed currencies into currency-less totals.
 return deepFreeze({
  currency: null,
  currencies,
  count: items.length,
  verifiedRemainingCents: null,
  likelyRemainingCents: null,
  redeemedCents: null,
  expiredCents: null,
  unverifiedCents: null,
  byCurrency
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
 const inFlightSyncs = new Map();

 async function checkAuthorization(actor, action, scope) {
  if (!isPlainObject(actor) || typeof actor.id !== 'string' || !actor.id.trim()) {
   emitTelemetry(onTelemetry, { event: 'lyft_auth_denied', action, scope, reason: 'missing_actor' });
   return { ok: false, code: 'authorization_denied', error: 'Verified actor identity required' };
  }
  const actorSnapshot = Object.freeze({ ...actor, id: actor.id });
  let decision;
  try {
   decision = await authorize({ actor: actorSnapshot, action, scope });
  } catch {
   emitTelemetry(onTelemetry, { event: 'lyft_auth_error', action, scope });
   return { ok: false, code: 'authorization_error', error: 'Authorization check failed' };
  }
  if (!decision || decision.allowed !== true) {
   emitTelemetry(onTelemetry, { event: 'lyft_auth_denied', action, scope, reason: 'policy_denied' });
   return { ok: false, code: 'authorization_denied', error: 'Lyft benefits action not authorized' };
  }
  return { ok: true, actor: actorSnapshot };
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
   const nowMs = parseTimestampMs(now(), 'now');
   if (confirmation.observedAtMs > nowMs + MAX_CLOCK_SKEW_MS) {
    return deepFreeze({ ok: false, code: 'invalid_input', error: 'Manual confirmation timestamp cannot be in the future' });
   }
   const entitlement = entitlements.get(confirmation.entitlementId);
   if (!entitlement) {
    return deepFreeze({ ok: false, code: 'unknown_entitlement', error: 'Entitlement not registered' });
   }
   if (confirmation.currency !== entitlement.currency) {
    return deepFreeze({ ok: false, code: 'currency_mismatch', error: 'Manual confirmation currency does not match entitlement currency' });
   }
   if (entitlement.mechanism !== LYFT_CREDIT_MECHANISM.LYFT_CASH && confirmation.status === 'partial' && confirmation.remainingCents === null && confirmation.redeemedCents === null) {
    return deepFreeze({ ok: false, code: 'invalid_input', error: 'Partial manual confirmation requires remainingCents or redeemedCents' });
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
    receipt = normalizeRideEvidence(rawReceipt, LYFT_SOURCE_KIND.AUTHORIZED_RECEIPT, parseTimestampMs(now(), 'now'));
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
    event = normalizeIssuerEvent(rawEvent, parseTimestampMs(now(), 'now'));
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

   let accountRef;
   try {
    if (!isPlainObject(options)) throw new TypeError('Invalid sync options');
    accountRef = parseOptionalId(options.accountRef, 'accountRef', 64);
   } catch (err) {
    return deepFreeze({ ok: false, code: 'invalid_input', error: err.message });
   }

   const verifiedActor = auth.actor;
   const syncKey = `${verifiedActor.id}\0${accountRef ?? ''}`;
   const existingSync = inFlightSyncs.get(syncKey);
   if (existingSync) return existingSync;

   const startedAt = parseTimestampMs(now(), 'now');
   const run = (async () => {
    let appliedBalances = 0;
    let staleBalances = 0;
    let appliedRides = 0;
    let duplicateRides = 0;
    const stagedBalances = new Map();
    const stagedRides = new Map();
    try {
     if (canFetchBalances) {
      const rawBalances = await withTimeout(
       () => provider.fetchBalances({ actorId: verifiedActor.id, accountRef, scope: LYFT_SCOPES.READ }),
       validTimeoutMs
      );
      if (!Array.isArray(rawBalances)) throw new TypeError('Invalid provider balance response');
      for (const item of rawBalances) {
       const normalized = normalizeDirectBalance(item);
       if (normalized.observedAtMs > startedAt + MAX_CLOCK_SKEW_MS) {
        throw new TypeError('Provider balance timestamp cannot be in the future');
       }
       const registered = entitlements.get(normalized.entitlementId);
       if (registered && normalized.currency !== registered.currency) {
        throw new TypeError('Provider balance currency mismatch');
       }
       const prev = stagedBalances.get(normalized.entitlementId) ?? directBalancesByEntitlement.get(normalized.entitlementId);
       if (prev && normalized.observedAtMs < prev.observedAtMs) {
        staleBalances++;
        continue;
       }
       stagedBalances.set(normalized.entitlementId, normalized);
       appliedBalances++;
      }
     }

     if (canFetchRides) {
      const rawRides = await withTimeout(
       () => provider.fetchRides({ actorId: verifiedActor.id, accountRef, scope: LYFT_SCOPES.READ }),
       validTimeoutMs
      );
      if (!Array.isArray(rawRides)) throw new TypeError('Invalid provider ride response');
      for (const item of rawRides) {
       const normalized = normalizeRideEvidence(item, LYFT_SOURCE_KIND.DIRECT_API, startedAt);
       if (directRidesById.has(normalized.rideId) || stagedRides.has(normalized.rideId)) {
        duplicateRides++;
        continue;
       }
       stagedRides.set(normalized.rideId, normalized);
       appliedRides++;
      }
     }

     // Publish staged provider updates atomically only after every fetch and record validates.
     for (const [id, balance] of stagedBalances.entries()) {
      const current = directBalancesByEntitlement.get(id);
      if (current && balance.observedAtMs < current.observedAtMs) {
       appliedBalances = Math.max(0, appliedBalances - 1);
       staleBalances++;
       continue;
      }
      directBalancesByEntitlement.set(id, balance);
     }
     for (const [rideId, ride] of stagedRides.entries()) {
      directRidesById.set(rideId, ride);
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
     inFlightSyncs.delete(syncKey);
    }
   })();

   inFlightSyncs.set(syncKey, run);
   return run;
  },

  async getSummary(actor) {
   const auth = await checkAuthorization(actor, 'get_summary', LYFT_SCOPES.READ);
   if (!auth.ok) return deepFreeze(auth);
   const nowMs = parseTimestampMs(now(), 'now');
   const allEntitlements = Array.from(entitlements.values());
   const promoEntitlements = allEntitlements.filter(e => e.mechanism === LYFT_CREDIT_MECHANISM.IN_APP_PROMO);
   const cashEntitlements = allEntitlements.filter(e => e.mechanism === LYFT_CREDIT_MECHANISM.LYFT_CASH);
   const issuerEntitlements = allEntitlements.filter(e => e.mechanism === LYFT_CREDIT_MECHANISM.ISSUER_STATEMENT_REIMBURSEMENT);

   const mergedRides = deduplicateRides(Array.from(directRidesById.values()), Array.from(receiptsByKey.values()));
   const allIssuerEvents = Array.from(issuerEventsById.values());

   const ridesByEntitlement = new Map(allEntitlements.map(e => [e.id, []]));
   const pushUniqueRide = (bucket, rideRecord) => {
    if (!bucket.some(existing => existing.rideId === rideRecord.rideId)) {
     bucket.push(rideRecord);
    }
   };
   for (const ride of mergedRides) {
    const taggedEnt = ride.entitlementId !== null ? entitlements.get(ride.entitlementId) : null;
    const untaggedRide = ride.entitlementId === null ? ride : { ...ride, entitlementId: null };
    // Allocate in-app promo component independently from Lyft Cash so mixed-payment rides update both.
    if (taggedEnt && taggedEnt.mechanism === LYFT_CREDIT_MECHANISM.IN_APP_PROMO) {
     pushUniqueRide(ridesByEntitlement.get(taggedEnt.id), ride);
    } else if (
     (typeof ride.inAppCreditCents === 'number' && ride.inAppCreditCents > 0) ||
     ride.entitlementId === null
    ) {
     const promoMatches = promoEntitlements.filter(e => matchesEntitlementWindow(e, untaggedRide));
     if (promoMatches.length === 1) {
      pushUniqueRide(ridesByEntitlement.get(promoMatches[0].id), untaggedRide);
     }
    }
    if (taggedEnt && taggedEnt.mechanism === LYFT_CREDIT_MECHANISM.LYFT_CASH) {
     pushUniqueRide(ridesByEntitlement.get(taggedEnt.id), ride);
    } else if (typeof ride.lyftCashCents === 'number' && ride.lyftCashCents > 0) {
     const cashMatches = cashEntitlements.filter(e => matchesEntitlementWindow(e, untaggedRide));
     if (cashMatches.length === 1) {
      pushUniqueRide(ridesByEntitlement.get(cashMatches[0].id), untaggedRide);
     }
    }
    if (taggedEnt && taggedEnt.mechanism === LYFT_CREDIT_MECHANISM.ISSUER_STATEMENT_REIMBURSEMENT) {
     pushUniqueRide(ridesByEntitlement.get(taggedEnt.id), ride);
    }
    if (typeof ride.inAppCreditCents === 'number' && ride.inAppCreditCents > 0) {
     for (const ent of issuerEntitlements) {
      if (matchesEntitlementWindow(ent, untaggedRide)) {
       pushUniqueRide(ridesByEntitlement.get(ent.id), untaggedRide);
      }
     }
    }
   }

   const issuerEventsByEntitlement = new Map(allEntitlements.map(e => [e.id, []]));
   for (const event of allIssuerEvents) {
    if (event.entitlementId !== null) {
     const bucket = issuerEventsByEntitlement.get(event.entitlementId);
     if (bucket) bucket.push(event);
    } else {
     // Only allocate untagged issuer events when they match a unique card-scoped issuer entitlement.
     const issuerMatches = issuerEntitlements.filter(e => matchesIssuerEntitlement(e, event));
     if (issuerMatches.length === 1) {
      issuerEventsByEntitlement.get(issuerMatches[0].id).push(event);
     }
     for (const ent of promoEntitlements) {
      if (event.kind === 'no_charge_observed' || (ent.cardRef !== null && event.cardRef === ent.cardRef)) {
       issuerEventsByEntitlement.get(ent.id).push(event);
      }
     }
     if (event.kind === 'no_charge_observed') {
      for (const ent of cashEntitlements) {
       issuerEventsByEntitlement.get(ent.id).push(event);
      }
     }
    }
   }

   const inAppPromotionalCredits = [];
   const lyftCash = [];
   const issuerReimbursements = [];

   for (const entitlement of allEntitlements) {
    const manual = latestManualByEntitlement.get(entitlement.id) ?? null;
    const rawDirect = directBalancesByEntitlement.get(entitlement.id) ?? null;
    const directBalance = rawDirect && rawDirect.currency === entitlement.currency ? rawDirect : null;
    const context = {
     directBalance,
     rides: ridesByEntitlement.get(entitlement.id),
     latestManual: manual && manual.currency === entitlement.currency ? manual : null,
     issuerEvents: issuerEventsByEntitlement.get(entitlement.id),
     nowMs,
     freshnessWindowMs: validFreshnessMs,
     expiringSoonMs: validExpiringSoonMs
    };

    if (entitlement.mechanism === LYFT_CREDIT_MECHANISM.IN_APP_PROMO) {
     inAppPromotionalCredits.push(reconcileInAppPromo(entitlement, context));
    } else if (entitlement.mechanism === LYFT_CREDIT_MECHANISM.LYFT_CASH) {
     lyftCash.push(reconcileLyftCash(entitlement, context));
    } else {
     issuerReimbursements.push(reconcileIssuerReimbursement(entitlement, context));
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

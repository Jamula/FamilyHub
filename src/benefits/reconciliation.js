// Default-off, unmounted financial reconciliation engine for credit card benefits (#111 / #106).
// Matches posted charges, statement credits/reimbursements, authoritative provider status, and
// supplementary authorized email receipts without storing secrets or inferring unused from missing data.

export const RECONCILIATION_STATUS = Object.freeze({
  VERIFIED_REDEEMED: 'verified_redeemed',
  VERIFIED_UNUSED: 'verified_unused',
  LIKELY_UNUSED: 'likely_unused',
  UNVERIFIED: 'unverified'
});

export const CONFIDENCE_LEVEL = Object.freeze({
  HIGH: 'high',
  MEDIUM: 'medium',
  LOW: 'low',
  NONE: 'none'
});

export const SOURCE_FRESHNESS = Object.freeze({
  FRESH: 'fresh',
  STALE: 'stale',
  INCOMPLETE: 'incomplete',
  UNAVAILABLE: 'unavailable',
  UNAUTHORIZED: 'unauthorized',
  INVALID: 'invalid'
});

export const DEFAULT_OPTIONS = Object.freeze({
  staleAfterMs: 24 * 60 * 60 * 1000,
  creditGraceDays: 14,
  pendingSettlementDays: 7,
  maxFutureSkewMs: 5 * 60 * 1000,
  maxBenefits: 200,
  maxTransactions: 5000,
  maxReceipts: 2000
});

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_DATE_MS = 8_640_000_000_000_000;
const RAW_PAN_PATTERN = /^(?:\d[ -]?){13,19}$/;
const LAST4_PATTERN = /^\d{4}$/;
const VALID_TX_TYPES = new Set(['charge', 'credit', 'refund']);
const VALID_TX_STATUSES = new Set(['posted', 'pending', 'voided', 'reversed', 'cancelled']);
const VALID_PROVIDER_STATES = new Set(['redeemed', 'partial', 'unused', 'unknown']);
const VALID_CADENCES = new Set(['monthly', 'annual']);

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) {
    deepFreeze(value[key]);
  }
  return value;
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function snapshotPlainValue(value) {
  const seen = new WeakMap();
  const created = [];

  function clone(current) {
    if (current === null || typeof current !== 'object') return current;
    if (seen.has(current)) return seen.get(current);
    if (Array.isArray(current)) {
      const copy = new Array(current.length);
      seen.set(current, copy);
      created.push(copy);
      for (let i = 0; i < current.length; i++) {
        copy[i] = clone(current[i]);
      }
      return copy;
    }
    if (isPlainObject(current)) {
      const copy = {};
      seen.set(current, copy);
      created.push(copy);
      for (const key of Object.keys(current)) {
        Object.defineProperty(copy, key, {
          value: clone(current[key]),
          writable: true,
          enumerable: true,
          configurable: true
        });
      }
      return copy;
    }
    return current;
  }

  const result = clone(value);
  for (const obj of created) {
    Object.freeze(obj);
  }
  return result;
}

function parseTimestamp(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) && Math.abs(value) <= MAX_DATE_MS ? value : null;
  }
  if (typeof value !== 'string' || !value.trim()) return null;
  const trimmed = value.trim();
  // Require explicit ISO date or UTC timestamp format to avoid locale-dependent Date.parse ambiguity.
  if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2}))?$/.test(trimmed)) {
    return null;
  }
  const normalized = trimmed.length === 10 ? `${trimmed}T00:00:00.000Z` : trimmed;
  const ms = Date.parse(normalized);
  if (!Number.isFinite(ms) || Math.abs(ms) > MAX_DATE_MS) return null;
  // Guard against calendar rollover like 2026-02-30 becoming March 2.
  const datePart = normalized.slice(0, 10);
  const [y, m, d] = datePart.split('-').map(Number);
  const probe = new Date(Date.UTC(y, m - 1, d));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() + 1 !== m || probe.getUTCDate() !== d) {
    return null;
  }
  return ms;
}

function isPositiveInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function containsRawCardNumber(value) {
  if (typeof value !== 'string') return false;
  return looksLikeRawCardNumber(value) || /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/.test(value);
}

export function looksLikeRawCardNumber(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!RAW_PAN_PATTERN.test(trimmed)) return false;
  const digits = trimmed.replace(/[ -]/g, '');
  return digits.length >= 13 && digits.length <= 19;
}

export function normalizeAccountIdentity(ref, aliases = {}) {
  if (typeof ref !== 'string') return null;
  const trimmed = ref.trim();
  if (!trimmed || trimmed.length > 128 || looksLikeRawCardNumber(trimmed)) return null;
  let current = trimmed;
  const visited = new Set([current]);
  while (isPlainObject(aliases) && Object.hasOwn(aliases, current)) {
    const next = aliases[current];
    if (typeof next !== 'string') return null;
    const cleaned = next.trim();
    if (!cleaned || cleaned.length > 128 || looksLikeRawCardNumber(cleaned) || visited.has(cleaned)) {
      return null;
    }
    visited.add(cleaned);
    current = cleaned;
  }
  return current;
}

export function normalizeMerchantTokens(text) {
  if (typeof text !== 'string') return [];
  const cleaned = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  if (!cleaned) return [];
  return cleaned.split(' ').filter(Boolean);
}

export function matchesMerchant(text, patterns) {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;
  const tokens = normalizeMerchantTokens(text);
  if (tokens.length === 0) return false;
  for (const rawPattern of patterns) {
    const patternTokens = normalizeMerchantTokens(rawPattern);
    if (patternTokens.length === 0 || patternTokens.length > tokens.length) continue;
    for (let i = 0; i <= tokens.length - patternTokens.length; i++) {
      let allMatch = true;
      for (let j = 0; j < patternTokens.length; j++) {
        if (tokens[i + j] !== patternTokens[j]) {
          allMatch = false;
          break;
        }
      }
      if (allMatch) return true;
    }
  }
  return false;
}

function isLeapYear(year) {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function clampDay(year, month, day) {
  const daysInMonth = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return Math.min(day, daysInMonth[month - 1]);
}

export function resolveBenefitWindow(benefit, referenceMs) {
  if (
    !isPlainObject(benefit) ||
    !VALID_CADENCES.has(benefit.cadence) ||
    !Number.isFinite(referenceMs) ||
    Math.abs(referenceMs) > MAX_DATE_MS
  ) {
    return null;
  }
  const ref = new Date(referenceMs);
  const year = ref.getUTCFullYear();
  const month = ref.getUTCMonth() + 1;

  if (benefit.cadence === 'monthly') {
    const startMs = Date.UTC(year, month - 1, 1);
    const endMs = Date.UTC(year, month, 1);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || Math.abs(startMs) > MAX_DATE_MS || Math.abs(endMs) > MAX_DATE_MS) {
      return null;
    }
    const key = `${year}-${String(month).padStart(2, '0')}`;
    return Object.freeze({
      cadence: 'monthly',
      key,
      startMs,
      endMs,
      start: new Date(startMs).toISOString(),
      end: new Date(endMs).toISOString()
    });
  }

  // Annual window: calendar year by default, or cardmember anniversary year when specified.
  const hasAnniversary = benefit.anniversaryMonth !== undefined || benefit.anniversaryDay !== undefined;
  if (!hasAnniversary) {
    const startMs = Date.UTC(year, 0, 1);
    const endMs = Date.UTC(year + 1, 0, 1);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || Math.abs(startMs) > MAX_DATE_MS || Math.abs(endMs) > MAX_DATE_MS) {
      return null;
    }
    return Object.freeze({
      cadence: 'annual',
      key: `${year}`,
      startMs,
      endMs,
      start: new Date(startMs).toISOString(),
      end: new Date(endMs).toISOString()
    });
  }

  const annMonth = benefit.anniversaryMonth;
  const annDay = benefit.anniversaryDay;
  if (!isPositiveInteger(annMonth) || annMonth > 12 || !isPositiveInteger(annDay) || annDay > 31) {
    return null;
  }
  const thisYearStartMs = Date.UTC(year, annMonth - 1, clampDay(year, annMonth, annDay));
  const startYear = referenceMs >= thisYearStartMs ? year : year - 1;
  const startMs = Date.UTC(startYear, annMonth - 1, clampDay(startYear, annMonth, annDay));
  const endMs = Date.UTC(startYear + 1, annMonth - 1, clampDay(startYear + 1, annMonth, annDay));
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || Math.abs(startMs) > MAX_DATE_MS || Math.abs(endMs) > MAX_DATE_MS) {
    return null;
  }
  const key = `${startYear}-${String(annMonth).padStart(2, '0')}-${String(clampDay(startYear, annMonth, annDay)).padStart(2, '0')}`;
  return Object.freeze({
    cadence: 'annual',
    key,
    startMs,
    endMs,
    start: new Date(startMs).toISOString(),
    end: new Date(endMs).toISOString()
  });
}

function merchantsCompatible(merchantA, merchantB) {
  const tokensA = normalizeMerchantTokens(merchantA);
  const tokensB = normalizeMerchantTokens(merchantB);
  if (tokensA.length === 0 || tokensB.length === 0) return false;
  const setB = new Set(tokensB);
  return tokensA.some(token => token.length >= 2 && setB.has(token));
}

function compareByTimeAndId(a, b) {
  if (a.occurredAtMs !== b.occurredAtMs) return a.occurredAtMs - b.occurredAtMs;
  return a.id.localeCompare(b.id);
}

export function deduplicateTransactions(
  rawTransactions,
  aliases = {},
  pendingSettlementDays = DEFAULT_OPTIONS.pendingSettlementDays,
  maxTimestampMs = null
) {
  let validPosted = [];
  let validPending = [];
  const rejected = [];
  const duplicateIds = [];
  const ignoredInactive = [];
  const byId = new Map();
  const conflictingIds = new Set();
  const conflictingTransactions = [];

  for (let i = 0; i < rawTransactions.length; i++) {
    const raw = rawTransactions[i];
    if (!isPlainObject(raw)) {
      rejected.push({ index: i, reason: 'invalid_record' });
      continue;
    }
    const rawId = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : null;
    if (rawId && looksLikeRawCardNumber(rawId)) {
      rejected.push({ index: i, reason: 'prohibited_raw_card_number' });
      continue;
    }
    const id = rawId;
    const type = VALID_TX_TYPES.has(raw.type) ? raw.type : null;
    const status = VALID_TX_STATUSES.has(raw.status) ? raw.status : null;
    const accountId = normalizeAccountIdentity(raw.accountId, aliases);
    const amountCents = isPositiveInteger(raw.amountCents) ? raw.amountCents : null;
    const occurredAtMs = parseTimestamp(status === 'posted' ? (raw.postedAt ?? raw.authorizedAt) : (raw.authorizedAt ?? raw.postedAt));
    const merchant = typeof raw.merchant === 'string' ? raw.merchant.trim() : '';
    const descriptor = typeof raw.descriptor === 'string' ? raw.descriptor.trim() : '';

    if (!id || !type || !status || !accountId || amountCents === null || occurredAtMs === null || (!merchant && !descriptor)) {
      const reason = typeof raw.accountId === 'string' && looksLikeRawCardNumber(raw.accountId)
        ? 'prohibited_raw_card_number'
        : 'malformed_transaction';
      rejected.push({ index: i, id: id ?? undefined, reason });
      continue;
    }

    if (maxTimestampMs !== null && occurredAtMs > maxTimestampMs) {
      rejected.push({ index: i, id: id ?? undefined, reason: 'future_timestamp' });
      continue;
    }

    if (status === 'voided' || status === 'reversed' || status === 'cancelled') {
      ignoredInactive.push({ id, status });
      continue;
    }

    const benefitId = typeof raw.benefitId === 'string' && raw.benefitId.trim() ? raw.benefitId.trim() : null;
    const pendingTransactionId = typeof raw.pendingTransactionId === 'string' && raw.pendingTransactionId.trim() ? raw.pendingTransactionId.trim() : null;
    const authorizationCode = typeof raw.authorizationCode === 'string' && raw.authorizationCode.trim() ? raw.authorizationCode.trim() : null;
    const linkedChargeId = typeof raw.linkedChargeId === 'string' && raw.linkedChargeId.trim() ? raw.linkedChargeId.trim() : null;

    if (
      (benefitId && looksLikeRawCardNumber(benefitId)) ||
      (pendingTransactionId && looksLikeRawCardNumber(pendingTransactionId)) ||
      (authorizationCode && looksLikeRawCardNumber(authorizationCode)) ||
      (linkedChargeId && looksLikeRawCardNumber(linkedChargeId))
    ) {
      rejected.push({ index: i, id: id ?? undefined, reason: 'prohibited_raw_card_number' });
      continue;
    }

    const normalized = {
      id,
      type,
      status,
      accountId,
      amountCents,
      occurredAtMs,
      occurredAt: new Date(occurredAtMs).toISOString(),
      merchant,
      descriptor,
      benefitId,
      pendingTransactionId,
      authorizationCode,
      linkedChargeId
    };

    const existing = byId.get(id);
    if (existing) {
      const samePayload =
        existing.type === normalized.type &&
        existing.status === normalized.status &&
        existing.accountId === normalized.accountId &&
        existing.amountCents === normalized.amountCents &&
        existing.occurredAtMs === normalized.occurredAtMs &&
        existing.merchant === normalized.merchant &&
        existing.descriptor === normalized.descriptor &&
        existing.benefitId === normalized.benefitId &&
        existing.pendingTransactionId === normalized.pendingTransactionId &&
        existing.authorizationCode === normalized.authorizationCode &&
        existing.linkedChargeId === normalized.linkedChargeId;
      if (samePayload) {
        duplicateIds.push(id);
      } else {
        if (!conflictingIds.has(id)) {
          conflictingTransactions.push(existing);
          conflictingIds.add(id);
        }
        conflictingTransactions.push(normalized);
        rejected.push({ index: i, id, reason: 'duplicate_id_conflict' });
      }
      continue;
    }
    byId.set(id, normalized);

    if (status === 'posted') {
      validPosted.push(normalized);
    } else {
      validPending.push(normalized);
    }
  }

  // A rejected same-ID variant also disputes the otherwise valid copy, without retaining its unsafe payload.
  for (const { id } of rejected) {
    if (id && byId.has(id) && !conflictingIds.has(id)) {
      conflictingIds.add(id);
      conflictingTransactions.push(byId.get(id));
    }
  }

  // Quarantine the whole ID before settlement matching; a later identical copy cannot restore it.
  validPosted = validPosted.filter(tx => !conflictingIds.has(tx.id)).sort(compareByTimeAndId);
  validPending = validPending.filter(tx => !conflictingIds.has(tx.id)).sort(compareByTimeAndId);

  // Deduplicate pending transactions absorbed by a posted transaction (1-to-1 matching).
  const matchedPendingIds = new Set();
  const matchedPostedIds = new Set();
  const ambiguousSettlementIds = new Set();
  const disputedPending = conflictingTransactions.filter(tx => tx.status === 'pending');
  const dedupedPendingLinks = [];
  const settlementWindowMs = pendingSettlementDays * DAY_MS;

  // Pass 1: Explicit pendingTransactionId reference.
  const pendingById = new Map(validPending.map(p => [p.id, p]));
  for (const posted of validPosted) {
    if (!posted.pendingTransactionId) continue;
    const pending = pendingById.get(posted.pendingTransactionId);
    if (pending && !matchedPendingIds.has(pending.id) && pending.accountId === posted.accountId && pending.type === posted.type) {
      matchedPendingIds.add(pending.id);
      matchedPostedIds.add(posted.id);
      dedupedPendingLinks.push({ pendingId: pending.id, postedId: posted.id, method: 'pending_transaction_id' });
    }
  }

  // Pass 2: Matching authorizationCode (allows tip/final-amount settlement differences).
  for (const posted of validPosted) {
    if (matchedPostedIds.has(posted.id) || !posted.authorizationCode || conflictingIds.has(posted.pendingTransactionId)) continue;
    const matches = p =>
      !matchedPendingIds.has(p.id) &&
      p.accountId === posted.accountId &&
      p.type === posted.type &&
      p.authorizationCode === posted.authorizationCode &&
      posted.occurredAtMs >= p.occurredAtMs - DAY_MS &&
      posted.occurredAtMs <= p.occurredAtMs + settlementWindowMs;
    if (disputedPending.some(matches)) {
      ambiguousSettlementIds.add(posted.id);
      continue;
    }
    const pending = validPending.find(matches);
    if (pending) {
      matchedPendingIds.add(pending.id);
      matchedPostedIds.add(posted.id);
      dedupedPendingLinks.push({ pendingId: pending.id, postedId: posted.id, method: 'authorization_code' });
    }
  }

  // Pass 3: Heuristic fallback (same account, type, exact amount, compatible merchant, within settlement window).
  for (const posted of validPosted) {
    if (matchedPostedIds.has(posted.id) || ambiguousSettlementIds.has(posted.id) || conflictingIds.has(posted.pendingTransactionId)) continue;
    const matches = p =>
      !matchedPendingIds.has(p.id) &&
      p.accountId === posted.accountId &&
      p.type === posted.type &&
      p.amountCents === posted.amountCents &&
      !(p.authorizationCode && posted.authorizationCode && p.authorizationCode !== posted.authorizationCode) &&
      posted.occurredAtMs >= p.occurredAtMs - DAY_MS &&
      posted.occurredAtMs <= p.occurredAtMs + settlementWindowMs &&
      merchantsCompatible(p.merchant || p.descriptor, posted.merchant || posted.descriptor);
    if (disputedPending.some(matches)) continue;
    const pending = validPending.find(matches);
    if (pending) {
      matchedPendingIds.add(pending.id);
      matchedPostedIds.add(posted.id);
      dedupedPendingLinks.push({ pendingId: pending.id, postedId: posted.id, method: 'heuristic' });
    }
  }

  const activePending = validPending.filter(p => !matchedPendingIds.has(p.id));
  return deepFreeze({
    posted: validPosted,
    pending: activePending,
    settledPending: validPending.filter(p => matchedPendingIds.has(p.id)),
    dedupedPendingLinks,
    duplicateIds: duplicateIds.filter(id => !conflictingIds.has(id)),
    conflictingTransactions,
    ignoredInactive,
    rejected
  });
}

function normalizeReceipts(rawReceipts, aliases, maxTimestampMs = null) {
  const valid = [];
  const rejected = [];
  const byId = new Map();

  for (let i = 0; i < rawReceipts.length; i++) {
    const raw = rawReceipts[i];
    if (!isPlainObject(raw)) {
      rejected.push({ index: i, reason: 'invalid_record' });
      continue;
    }
    const rawId = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : null;
    if (rawId && looksLikeRawCardNumber(rawId)) {
      rejected.push({ index: i, reason: 'prohibited_raw_card_number' });
      continue;
    }
    const id = rawId;
    const merchant = typeof raw.merchant === 'string' ? raw.merchant.trim() : '';
    const amountCents = isPositiveInteger(raw.amountCents) ? raw.amountCents : null;
    const receivedAtMs = parseTimestamp(raw.receivedAt ?? raw.purchasedAt);
    const status = raw.status === undefined ? 'confirmed' : raw.status;
    if (status === 'refunded' || status === 'cancelled') {
      if (maxTimestampMs !== null && receivedAtMs !== null && receivedAtMs > maxTimestampMs) {
        rejected.push({ index: i, id: id ?? undefined, reason: 'future_timestamp' });
      }
      continue;
    }

    let accountId = null;
    if (raw.accountId !== undefined && raw.accountId !== null) {
      accountId = normalizeAccountIdentity(raw.accountId, aliases);
      if (!accountId) {
        const reason = looksLikeRawCardNumber(raw.accountId) ? 'prohibited_raw_card_number' : 'malformed_receipt';
        rejected.push({ index: i, id: id ?? undefined, reason });
        continue;
      }
    }

    let cardLast4 = null;
    if (raw.cardLast4 !== undefined && raw.cardLast4 !== null) {
      if (typeof raw.cardLast4 !== 'string' || !LAST4_PATTERN.test(raw.cardLast4.trim())) {
        rejected.push({ index: i, id: id ?? undefined, reason: 'malformed_receipt' });
        continue;
      }
      cardLast4 = raw.cardLast4.trim();
    }

    const paymentMethod = raw.paymentMethod === undefined ? 'unknown' : raw.paymentMethod;
    const walletFundedCents = raw.walletFundedCents === undefined ? (paymentMethod === 'wallet' ? amountCents : 0) : raw.walletFundedCents;

    if (
      !id ||
      !merchant ||
      amountCents === null ||
      receivedAtMs === null ||
      !['confirmed', 'completed'].includes(status) ||
      !['card', 'wallet', 'split', 'unknown'].includes(paymentMethod) ||
      !isNonNegativeInteger(walletFundedCents) ||
      walletFundedCents > amountCents
    ) {
      rejected.push({ index: i, id: id ?? undefined, reason: 'malformed_receipt' });
      continue;
    }

    if (maxTimestampMs !== null && receivedAtMs > maxTimestampMs) {
      rejected.push({ index: i, id: id ?? undefined, reason: 'future_timestamp' });
      continue;
    }

    const benefitId = typeof raw.benefitId === 'string' && raw.benefitId.trim() ? raw.benefitId.trim() : null;
    if (benefitId && looksLikeRawCardNumber(benefitId)) {
      rejected.push({ index: i, id: id ?? undefined, reason: 'prohibited_raw_card_number' });
      continue;
    }

    const normalized = {
      id,
      merchant,
      amountCents,
      walletFundedCents,
      paymentMethod,
      accountId,
      cardLast4,
      benefitId,
      occurredAtMs: receivedAtMs,
      occurredAt: new Date(receivedAtMs).toISOString()
    };

    const existing = byId.get(id);
    if (existing) {
      const samePayload =
        existing.merchant === normalized.merchant &&
        existing.amountCents === normalized.amountCents &&
        existing.walletFundedCents === normalized.walletFundedCents &&
        existing.paymentMethod === normalized.paymentMethod &&
        existing.accountId === normalized.accountId &&
        existing.cardLast4 === normalized.cardLast4 &&
        existing.benefitId === normalized.benefitId &&
        existing.occurredAtMs === normalized.occurredAtMs;
      if (!samePayload) {
        rejected.push({ index: i, id, reason: 'duplicate_id_conflict' });
      }
      continue;
    }
    byId.set(id, normalized);
    valid.push(normalized);
  }

  valid.sort(compareByTimeAndId);
  return { valid, rejected };
}

function normalizeProviderStatuses(rawStatuses, aliases, asOfMs, staleAfterMs, maxFutureSkewMs) {
  const byBenefitId = new Map();
  const records = [];
  const rejected = [];

  for (let i = 0; i < rawStatuses.length; i++) {
    const raw = rawStatuses[i];
    if (!isPlainObject(raw)) {
      rejected.push({ index: i, reason: 'invalid_record' });
      continue;
    }
    const rawBenefitId = typeof raw.benefitId === 'string' && raw.benefitId.trim() ? raw.benefitId.trim() : null;
    if (rawBenefitId && looksLikeRawCardNumber(rawBenefitId)) {
      rejected.push({ index: i, reason: 'prohibited_raw_card_number' });
      continue;
    }
    const benefitId = rawBenefitId;
    const accountId = normalizeAccountIdentity(raw.accountId, aliases);
    const state = VALID_PROVIDER_STATES.has(raw.state) ? raw.state : null;
    const observedAtMs = parseTimestamp(raw.observedAt);
    const redeemedCents = raw.redeemedCents === undefined ? 0 : raw.redeemedCents;
    const authoritative = raw.authoritative === true;

    if (!benefitId || !accountId || !state || observedAtMs === null || !isNonNegativeInteger(redeemedCents)) {
      rejected.push({ index: i, benefitId: benefitId ?? undefined, reason: 'malformed_provider_status' });
      continue;
    }

    const ageMs = asOfMs - observedAtMs;
    const freshness =
      ageMs < -maxFutureSkewMs
        ? SOURCE_FRESHNESS.INVALID
        : ageMs > staleAfterMs
          ? SOURCE_FRESHNESS.STALE
          : SOURCE_FRESHNESS.FRESH;

    const record = {
      benefitId,
      accountId,
      state,
      redeemedCents,
      authoritative,
      observedAtMs,
      observedAt: new Date(observedAtMs).toISOString(),
      windowKey: typeof raw.windowKey === 'string' && raw.windowKey.trim() ? raw.windowKey.trim() : null,
      freshness,
      ageMs: Math.max(0, ageMs)
    };

    records.push(record);
    let list = byBenefitId.get(benefitId);
    if (!list) {
      list = [];
      byBenefitId.set(benefitId, list);
    }
    list.push(record);
  }

  for (const list of byBenefitId.values()) {
    list.sort((a, b) => b.observedAtMs - a.observedAtMs);
  }

  return { byBenefitId, records, rejected };
}

function evaluateSourceFreshness(meta, { asOfMs, staleAfterMs, maxFutureSkewMs, authorized = true, hasMalformed = false, windowStartMs = null }) {
  if (!authorized) {
    return Object.freeze({ status: SOURCE_FRESHNESS.UNAUTHORIZED, syncedAt: null, ageMs: null, complete: false });
  }
  if (!isPlainObject(meta) || meta.available !== true) {
    return Object.freeze({ status: SOURCE_FRESHNESS.UNAVAILABLE, syncedAt: null, ageMs: null, complete: false });
  }
  const syncedAtMs = parseTimestamp(meta.syncedAt);
  if (syncedAtMs === null) {
    return Object.freeze({ status: SOURCE_FRESHNESS.INVALID, syncedAt: null, ageMs: null, complete: false });
  }
  const ageMs = asOfMs - syncedAtMs;
  if (ageMs < -maxFutureSkewMs) {
    return Object.freeze({
      status: SOURCE_FRESHNESS.INVALID,
      syncedAt: new Date(syncedAtMs).toISOString(),
      ageMs: null,
      complete: false
    });
  }
  if (ageMs > staleAfterMs) {
    return Object.freeze({
      status: SOURCE_FRESHNESS.STALE,
      syncedAt: new Date(syncedAtMs).toISOString(),
      ageMs,
      complete: meta.complete === true
    });
  }
  const coverageStartMs = meta.coverageStart !== undefined ? parseTimestamp(meta.coverageStart) : null;
  if (meta.coverageStart !== undefined && coverageStartMs === null) {
    return Object.freeze({
      status: SOURCE_FRESHNESS.INVALID,
      syncedAt: new Date(syncedAtMs).toISOString(),
      ageMs: Math.max(0, ageMs),
      complete: false
    });
  }
  const coversWindowStart = coverageStartMs === null || windowStartMs === null || coverageStartMs <= windowStartMs;
  const syncReachesWindow = windowStartMs === null || syncedAtMs >= windowStartMs;
  if (meta.complete !== true || hasMalformed || !coversWindowStart || !syncReachesWindow) {
    return Object.freeze({
      status: SOURCE_FRESHNESS.INCOMPLETE,
      syncedAt: new Date(syncedAtMs).toISOString(),
      ageMs: Math.max(0, ageMs),
      complete: false
    });
  }
  return Object.freeze({
    status: SOURCE_FRESHNESS.FRESH,
    syncedAt: new Date(syncedAtMs).toISOString(),
    ageMs: Math.max(0, ageMs),
    complete: true
  });
}

function validateBenefit(raw, aliases, windowRefMs, defaultCreditGraceDays) {
  if (!isPlainObject(raw)) return { ok: false, id: null, reason: 'invalid_benefit_definition' };
  const rawId = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : null;
  if (!rawId) return { ok: false, id: null, reason: 'invalid_benefit_definition' };
  if (looksLikeRawCardNumber(rawId)) return { ok: false, id: null, reason: 'prohibited_raw_card_number' };
  const id = rawId;

  const accountId = normalizeAccountIdentity(raw.accountId, aliases);
  if (!accountId) {
    const reason = looksLikeRawCardNumber(raw.accountId) ? 'prohibited_raw_card_number' : 'missing_account_identity';
    return { ok: false, id, reason };
  }

  if (!isPositiveInteger(raw.entitlementCents)) {
    return { ok: false, id, reason: 'invalid_benefit_definition' };
  }

  const window = resolveBenefitWindow(raw, windowRefMs);
  if (!window) {
    return { ok: false, id, reason: 'invalid_benefit_window' };
  }

  const merchants = Array.isArray(raw.merchants)
    ? raw.merchants.filter(m => typeof m === 'string' && m.trim()).map(m => m.trim())
    : [];
  const creditDescriptors = Array.isArray(raw.creditDescriptors)
    ? raw.creditDescriptors.filter(m => typeof m === 'string' && m.trim()).map(m => m.trim())
    : [];

  if (merchants.length === 0 && creditDescriptors.length === 0) {
    return { ok: false, id, reason: 'invalid_benefit_definition' };
  }

  const creditGraceDays = raw.creditGraceDays === undefined ? defaultCreditGraceDays : raw.creditGraceDays;
  if (!isNonNegativeInteger(creditGraceDays) || creditGraceDays > 90) {
    return { ok: false, id, reason: 'invalid_benefit_definition' };
  }

  let cardLast4 = null;
  if (raw.cardLast4 !== undefined && raw.cardLast4 !== null) {
    if (typeof raw.cardLast4 !== 'string' || !LAST4_PATTERN.test(raw.cardLast4.trim())) {
      return { ok: false, id, reason: 'invalid_benefit_definition' };
    }
    cardLast4 = raw.cardLast4.trim();
  }

  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : id;
  if (containsRawCardNumber(name)) {
    return { ok: false, id, reason: 'prohibited_raw_card_number' };
  }

  return {
    ok: true,
    benefit: {
      id,
      accountId,
      cardLast4,
      name,
      cadence: raw.cadence,
      entitlementCents: raw.entitlementCents,
      merchants,
      creditDescriptors: creditDescriptors.length > 0 ? creditDescriptors : merchants,
      allowsWalletFunding: raw.allowsWalletFunding === true,
      creditGraceDays,
      window
    }
  };
}

function txMatchesBenefitCharge(tx, benefit, ownership = null) {
  if (tx.accountId !== benefit.accountId) return false;
  if (ownership?.blockedChargeIds.has(tx.id)) return false;
  const explicitOwner = ownership?.explicitChargeOwner.get(tx.id) ?? tx.benefitId;
  if (explicitOwner) return explicitOwner === benefit.id;
  return matchesMerchant(tx.merchant, benefit.merchants) || matchesMerchant(tx.descriptor, benefit.merchants);
}

function txMatchesBenefitCredit(tx, benefit, matchedChargeIds, ownership = null) {
  if (tx.accountId !== benefit.accountId) return false;
  if (ownership?.blockedCreditIds.has(tx.id)) return false;
  const explicitOwner = ownership?.explicitCreditOwner.get(tx.id) ?? tx.benefitId;
  if (explicitOwner && explicitOwner !== benefit.id) return false;
  if (tx.linkedChargeId) {
    if (ownership) {
      const linked = ownership.postedById.get(tx.linkedChargeId);
      if (!linked || linked.type !== 'charge' || linked.accountId !== tx.accountId) return false;
      if (ownership.blockedChargeIds.has(linked.id)) return false;
      const linkedOwner = ownership.explicitChargeOwner.get(linked.id) ?? linked.benefitId;
      if (linkedOwner && linkedOwner !== benefit.id) return false;
    }
    return matchedChargeIds.has(tx.linkedChargeId);
  }
  if (explicitOwner) return true;
  return (
    matchesMerchant(tx.descriptor, benefit.creditDescriptors) ||
    matchesMerchant(tx.merchant, benefit.creditDescriptors) ||
    matchesMerchant(tx.merchant, benefit.merchants)
  );
}

function receiptMatchesBenefit(receipt, benefit) {
  if (receipt.occurredAtMs < benefit.window.startMs || receipt.occurredAtMs >= benefit.window.endMs) return false;
  if (receipt.accountId && receipt.accountId !== benefit.accountId) return false;
  if (receipt.cardLast4 && benefit.cardLast4 && receipt.cardLast4 !== benefit.cardLast4) return false;
  if (receipt.benefitId) return receipt.benefitId === benefit.id;
  return matchesMerchant(receipt.merchant, benefit.merchants);
}

function checkAuthorizationResult(result) {
  if (result === true) return true;
  if (isPlainObject(result) && result.allowed === true) return true;
  return false;
}

export function createBenefitsReconciliationEngine(config = {}) {
  if (!isPlainObject(config)) {
    throw new Error('Invalid benefits reconciliation configuration');
  }
  const {
    enabled = false,
    authorize,
    now = () => Date.now(),
    requireEligibleChargeCapacity = false,
    staleAfterMs = DEFAULT_OPTIONS.staleAfterMs,
    creditGraceDays = DEFAULT_OPTIONS.creditGraceDays,
    pendingSettlementDays = DEFAULT_OPTIONS.pendingSettlementDays,
    maxFutureSkewMs = DEFAULT_OPTIONS.maxFutureSkewMs
  } = config;

  if (typeof enabled !== 'boolean') {
    throw new Error('Invalid benefits reconciliation configuration: enabled must be boolean');
  }
  if (typeof now !== 'function') {
    throw new Error('Invalid benefits reconciliation configuration: now must be a function');
  }
  if (typeof requireEligibleChargeCapacity !== 'boolean') {
    throw new Error('Invalid benefits reconciliation configuration: requireEligibleChargeCapacity must be boolean');
  }
  if (!isPositiveInteger(staleAfterMs) || !isNonNegativeInteger(creditGraceDays) || !isNonNegativeInteger(pendingSettlementDays) || !isNonNegativeInteger(maxFutureSkewMs)) {
    throw new Error('Invalid benefits reconciliation configuration: invalid timing thresholds');
  }

  if (!enabled) {
    return Object.freeze({
      enabled: false,
      async reconcile() {
        return deepFreeze({
          ok: false,
          status: 'unavailable',
          reason: 'benefits_reconciliation_disabled',
          manualFallbackRequired: true,
          results: []
        });
      }
    });
  }

  if (typeof authorize !== 'function') {
    throw new Error('Invalid benefits reconciliation configuration: authorize function required when enabled');
  }

  return Object.freeze({
    enabled: true,
    async reconcile(input, context = {}) {
      if (!isPlainObject(input) || !isPlainObject(context)) {
        return deepFreeze({
          ok: false,
          status: 'invalid_input',
          reason: 'malformed_input',
          errors: ['input and context must be plain objects'],
          manualFallbackRequired: true,
          results: []
        });
      }

      const rawAsOfInput = input.asOf;
      const rawNow = rawAsOfInput !== undefined ? rawAsOfInput : now();
      const asOfMs = parseTimestamp(rawNow);
      if (asOfMs === null) {
        return deepFreeze({
          ok: false,
          status: 'invalid_input',
          reason: 'malformed_input',
          errors: ['invalid asOf timestamp'],
          manualFallbackRequired: true,
          results: []
        });
      }

      const rawWindowDate = input.windowDate;
      const windowRefMs = rawWindowDate !== undefined ? parseTimestamp(rawWindowDate) : asOfMs;
      if (windowRefMs === null) {
        return deepFreeze({
          ok: false,
          status: 'invalid_input',
          reason: 'malformed_input',
          errors: ['invalid windowDate timestamp'],
          manualFallbackRequired: true,
          results: []
        });
      }

      const rawBenefitsInput = input.benefits;
      if (!Array.isArray(rawBenefitsInput) || rawBenefitsInput.length > DEFAULT_OPTIONS.maxBenefits) {
        return deepFreeze({
          ok: false,
          status: 'invalid_input',
          reason: 'malformed_input',
          errors: ['benefits must be an array within bounds'],
          manualFallbackRequired: true,
          results: []
        });
      }

      const rawTransactionsInput = input.transactions === undefined ? [] : input.transactions;
      const rawReceiptsInput = input.receipts === undefined ? [] : input.receipts;
      const rawProviderStatusesInput = input.providerStatuses === undefined ? [] : input.providerStatuses;
      const rawAliasesInput = input.accountAliases === undefined ? {} : input.accountAliases;
      const rawSourcesInput = input.sources === undefined ? {} : input.sources;

      if (
        !Array.isArray(rawTransactionsInput) ||
        rawTransactionsInput.length > DEFAULT_OPTIONS.maxTransactions ||
        !Array.isArray(rawReceiptsInput) ||
        rawReceiptsInput.length > DEFAULT_OPTIONS.maxReceipts ||
        !Array.isArray(rawProviderStatusesInput) ||
        !isPlainObject(rawAliasesInput) ||
        !isPlainObject(rawSourcesInput)
      ) {
        return deepFreeze({
          ok: false,
          status: 'invalid_input',
          reason: 'malformed_input',
          errors: ['collections or metadata are malformed or exceed bounds'],
          manualFallbackRequired: true,
          results: []
        });
      }

      // Deep-snapshot nested payload and principal before authorization so caller mutations during await cannot bypass scope.
      const snapshotBenefits = snapshotPlainValue(rawBenefitsInput);
      const rawTransactions = snapshotPlainValue(rawTransactionsInput);
      const rawReceipts = snapshotPlainValue(rawReceiptsInput);
      const rawProviderStatuses = snapshotPlainValue(rawProviderStatusesInput);
      const aliases = snapshotPlainValue(rawAliasesInput);
      const sourcesMeta = snapshotPlainValue(rawSourcesInput);
      const principal = snapshotPlainValue(context.principal ?? null);
      input = Object.freeze({
        asOf: asOfMs,
        windowDate: windowRefMs,
        benefits: snapshotBenefits,
        transactions: rawTransactions,
        receipts: rawReceipts,
        providerStatuses: rawProviderStatuses,
        accountAliases: aliases,
        sources: sourcesMeta
      });
      context = Object.freeze({ principal });

      // Extract non-sensitive account IDs for least-privilege authorization check.
      const accountIdSet = new Set();
      for (const b of input.benefits) {
        if (isPlainObject(b) && typeof b.accountId === 'string') {
          const normalized = normalizeAccountIdentity(b.accountId, aliases);
          if (normalized) accountIdSet.add(normalized);
        }
      }
      const requestedAccountIds = Object.freeze([...accountIdSet].sort());

      let primaryAllowed = false;
      try {
        primaryAllowed = checkAuthorizationResult(
          await authorize(context.principal, Object.freeze({ action: 'benefits:reconcile', accountIds: requestedAccountIds }))
        );
      } catch {
        return deepFreeze({
          ok: false,
          status: 'unauthorized',
          reason: 'authorization_error',
          manualFallbackRequired: true,
          results: []
        });
      }

      if (!primaryAllowed) {
        return deepFreeze({
          ok: false,
          status: 'unauthorized',
          reason: 'authorization_denied',
          manualFallbackRequired: true,
          results: []
        });
      }

      // Check secondary email receipt authorization only when email receipt source or records are supplied.
      const hasReceiptSourceOrData = rawReceipts.length > 0 || isPlainObject(sourcesMeta.emailReceipts);
      let emailReceiptsAuthorized = false;
      if (hasReceiptSourceOrData) {
        try {
          emailReceiptsAuthorized = checkAuthorizationResult(
            await authorize(context.principal, Object.freeze({ action: 'email_receipts:read', accountIds: requestedAccountIds }))
          );
        } catch {
          emailReceiptsAuthorized = false;
        }
      }

      const maxRecordTimestampMs = asOfMs + maxFutureSkewMs;
      const dedupedTx = deduplicateTransactions(rawTransactions, aliases, pendingSettlementDays, maxRecordTimestampMs);
      const receiptsResult = emailReceiptsAuthorized
        ? normalizeReceipts(rawReceipts, aliases, maxRecordTimestampMs)
        : { valid: [], rejected: [] };
      const providerResult = normalizeProviderStatuses(rawProviderStatuses, aliases, asOfMs, staleAfterMs, maxFutureSkewMs);

      const postedById = new Map(dedupedTx.posted.map(tx => [tx.id, tx]));
      const postedCharges = dedupedTx.posted.filter(tx => tx.type === 'charge');
      const postedCredits = dedupedTx.posted.filter(tx => tx.type === 'credit');
      const postedRefunds = dedupedTx.posted.filter(tx => tx.type === 'refund');
      const disputedCharges = dedupedTx.conflictingTransactions.filter(tx => tx.type === 'charge' && tx.status === 'posted');

      // Precompute explicit charge/credit ownership and detect contradictory or unresolved linkedChargeId references
      // before refund netting so refunds respect explicit benefit ownership.
      const explicitChargeOwner = new Map();
      const explicitCreditOwner = new Map();
      const blockedChargeIds = new Set();
      const blockedCreditIds = new Set();
      const creditsByLinkedChargeId = new Map();

      for (const c of postedCharges) {
        if (c.benefitId) {
          explicitChargeOwner.set(c.id, c.benefitId);
        }
      }

      for (const cr of postedCredits) {
        if (cr.benefitId) {
          explicitCreditOwner.set(cr.id, cr.benefitId);
        }
        if (!cr.linkedChargeId) continue;

        const linked = postedById.get(cr.linkedChargeId);
        if (!linked || linked.type !== 'charge' || linked.accountId !== cr.accountId) {
          blockedCreditIds.add(cr.id);
          explicitCreditOwner.delete(cr.id);
          continue;
        }

        let linkedCredits = creditsByLinkedChargeId.get(linked.id);
        if (!linkedCredits) {
          linkedCredits = [];
          creditsByLinkedChargeId.set(linked.id, linkedCredits);
        }
        linkedCredits.push(cr);

        if (cr.benefitId) {
          const existingChargeOwner = explicitChargeOwner.get(linked.id);
          if (blockedChargeIds.has(linked.id) || (existingChargeOwner && existingChargeOwner !== cr.benefitId)) {
            blockedChargeIds.add(linked.id);
            explicitChargeOwner.delete(linked.id);
            for (const otherCr of linkedCredits) {
              blockedCreditIds.add(otherCr.id);
              explicitCreditOwner.delete(otherCr.id);
            }
          } else {
            explicitChargeOwner.set(linked.id, cr.benefitId);
          }
        }
      }

      for (const cr of postedCredits) {
        if (!cr.linkedChargeId || blockedCreditIds.has(cr.id)) continue;
        if (blockedChargeIds.has(cr.linkedChargeId)) {
          blockedCreditIds.add(cr.id);
          explicitCreditOwner.delete(cr.id);
          continue;
        }
        if (!explicitCreditOwner.has(cr.id) && explicitChargeOwner.has(cr.linkedChargeId)) {
          explicitCreditOwner.set(cr.id, explicitChargeOwner.get(cr.linkedChargeId));
        }
      }

      // Compute net unreimbursed amount per posted charge after subtracting matching refunds.
      // Respect explicit benefitId ownership, prefer unique amount-compatible targets, and preserve unresolved refund amounts.
      const chargeNetCents = new Map(postedCharges.map(c => [c.id, c.amountCents]));
      const usedRefundIds = new Set();
      const unresolvedRefunds = [];
      const unresolvedRefundCandidates = new Map();
      for (const refund of postedRefunds) {
        if (usedRefundIds.has(refund.id)) continue;
        let target = null;
        let refundCandidates = [];
        if (refund.linkedChargeId) {
          if (chargeNetCents.has(refund.linkedChargeId)) {
            const candidate = postedById.get(refund.linkedChargeId);
            const chargeOwner = candidate ? (explicitChargeOwner.get(candidate.id) ?? null) : null;
            const ownerCompatible = !refund.benefitId || !chargeOwner || chargeOwner === refund.benefitId;
            if (
              candidate &&
              candidate.accountId === refund.accountId &&
              refund.occurredAtMs >= candidate.occurredAtMs &&
              ownerCompatible &&
              chargeNetCents.get(candidate.id) >= refund.amountCents
            ) {
              target = candidate;
            }
          }
        } else {
          let candidates = [...postedCharges, ...disputedCharges].filter(c => {
            if (
              c.accountId !== refund.accountId ||
              (chargeNetCents.get(c.id) ?? c.amountCents) <= 0 ||
              refund.occurredAtMs < c.occurredAtMs ||
              refund.occurredAtMs - c.occurredAtMs > 60 * DAY_MS ||
              !merchantsCompatible(c.merchant || c.descriptor, refund.merchant || refund.descriptor)
            ) {
              return false;
            }
            const chargeOwner = explicitChargeOwner.get(c.id) ?? c.benefitId;
            if (refund.benefitId && chargeOwner && chargeOwner !== refund.benefitId) {
              return false;
            }
            return true;
          });
          if (refund.benefitId) {
            const ownedMatches = candidates.filter(c => (explicitChargeOwner.get(c.id) ?? c.benefitId) === refund.benefitId);
            if (ownedMatches.length > 0) {
              candidates = ownedMatches;
            }
          }
          const exactMatches = candidates.filter(c => (chargeNetCents.get(c.id) ?? c.amountCents) === refund.amountCents);
          const sufficientMatches = candidates.filter(c => (chargeNetCents.get(c.id) ?? c.amountCents) >= refund.amountCents);
          refundCandidates = candidates;
          if (exactMatches.length === 1) {
            target = exactMatches[0];
          } else if (exactMatches.length > 1) {
            const ownerSet = new Set(exactMatches.map(c => explicitChargeOwner.get(c.id) ?? c.benefitId));
            if (ownerSet.size === 1 && !ownerSet.has(null) && exactMatches.every(c => chargeNetCents.has(c.id))) {
              target = exactMatches[0];
            }
          } else if (sufficientMatches.length === 1) {
            target = sufficientMatches[0];
          }
        }
        if (target && chargeNetCents.has(target.id)) {
          usedRefundIds.add(refund.id);
          chargeNetCents.set(target.id, chargeNetCents.get(target.id) - refund.amountCents);
        } else {
          unresolvedRefunds.push(refund);
          unresolvedRefundCandidates.set(refund.id, refundCandidates);
        }
      }

      // Track remaining allocatable cents per credit, charge, and receipt so distinct entitlements never double-count.
      const remainingCreditCents = new Map(postedCredits.map(cr => [cr.id, cr.amountCents]));
      const claimedChargeIds = new Set();
      const claimedReceiptIds = new Set();

      // Validate benefits and separate unique valid entitlements from invalid/duplicate definitions.
      const validated = input.benefits.map((raw, index) => ({
        index,
        parsed: validateBenefit(raw, aliases, windowRefMs, creditGraceDays)
      }));

      const seenBenefitIds = new Set();
      const resultByIndex = new Map();
      const uniqueValidEntries = [];

      for (const entry of validated) {
        if (!entry.parsed.ok) {
          resultByIndex.set(entry.index, {
            benefitId: entry.parsed.id,
            status: RECONCILIATION_STATUS.UNVERIFIED,
            confidence: CONFIDENCE_LEVEL.NONE,
            reason: entry.parsed.reason,
            manualFallbackRequired: true,
            redemptionProgress: 'none',
            entitlementCents: null,
            verifiedRedeemedCents: 0,
            supplementaryRedeemedCents: 0,
            remainingCents: null,
            evidence: {
              postedCharges: [],
              postedCredits: [],
              pendingTransactions: [],
              corroboratingReceipts: [],
              walletReceipts: [],
              providerStatus: null
            },
            freshness: null
          });
          continue;
        }
        const benefit = entry.parsed.benefit;
        if (seenBenefitIds.has(benefit.id)) {
          resultByIndex.set(entry.index, {
            benefitId: benefit.id,
            accountId: benefit.accountId,
            window: benefit.window,
            status: RECONCILIATION_STATUS.UNVERIFIED,
            confidence: CONFIDENCE_LEVEL.NONE,
            reason: 'duplicate_benefit_entitlement',
            manualFallbackRequired: true,
            redemptionProgress: 'none',
            entitlementCents: benefit.entitlementCents,
            verifiedRedeemedCents: 0,
            supplementaryRedeemedCents: 0,
            remainingCents: null,
            evidence: {
              postedCharges: [],
              postedCredits: [],
              pendingTransactions: [],
              corroboratingReceipts: [],
              walletReceipts: [],
              providerStatus: null
            },
            freshness: null
          });
          continue;
        }
        seenBenefitIds.add(benefit.id);
        uniqueValidEntries.push(entry);
      }

      const ownership = {
        explicitChargeOwner,
        explicitCreditOwner,
        blockedChargeIds,
        blockedCreditIds,
        postedById
      };

      const unresolvedLinkedActivityBenefits = new Set();
      const nodesByType = new Map([...VALID_TX_TYPES].map(type => [type, new Map()]));
      const chargeNodesByAccount = nodesByType.get('charge');
      const associationTransactions = [
        ...dedupedTx.posted,
        ...dedupedTx.pending,
        ...dedupedTx.settledPending,
        ...dedupedTx.conflictingTransactions
      ];
      for (const tx of associationTransactions) {
        const accounts = nodesByType.get(tx.type);
        let nodes = accounts.get(tx.accountId);
        if (!nodes) {
          nodes = new Map();
          accounts.set(tx.accountId, nodes);
        }
        let node = nodes.get(tx.id);
        if (!node) {
          node = { records: [], neighbours: new Set(), scope: null, conflicts: null };
          nodes.set(tx.id, node);
        }
        node.records.push(tx);
      }
      const connectNodes = (node, pending) => {
        if (pending) {
          node.neighbours.add(pending);
          pending.neighbours.add(node);
        }
      };
      for (const tx of associationTransactions) {
        const nodes = nodesByType.get(tx.type).get(tx.accountId);
        connectNodes(nodes.get(tx.id), nodes.get(tx.pendingTransactionId));
      }
      for (const link of dedupedTx.dedupedPendingLinks) {
        const posted = postedById.get(link.postedId);
        const nodes = nodesByType.get(posted.type).get(posted.accountId);
        connectNodes(nodes.get(posted.id), nodes.get(link.pendingId));
      }
      const linkedOwners = new Map();
      for (const cr of postedCredits) {
        const node = chargeNodesByAccount.get(cr.accountId)?.get(cr.linkedChargeId);
        if (!cr.benefitId || !node) continue;
        let owners = linkedOwners.get(node);
        if (!owners) {
          owners = new Set();
          linkedOwners.set(node, owners);
        }
        owners.add(cr.benefitId);
      }
      const matchesConflictCharge = (charge, benefit) => {
        if (charge.accountId !== benefit.accountId) return false;
        const owner = explicitChargeOwner.get(charge.id) ?? charge.benefitId;
        if (owner) return owner === benefit.id;
        const owners = linkedOwners.get(chargeNodesByAccount.get(charge.accountId)?.get(charge.id));
        if (owners?.size) return owners.has(benefit.id);
        return txMatchesBenefitCharge(charge, benefit);
      };
      // Cache each settlement component once; only charge nodes can supply linked ownership/window evidence.
      const chargeScope = node => {
        if (node.scope) return node.scope;
        const visited = new Set([node]);
        const scope = { matching: new Set(), windows: new Set() };
        for (const current of visited) {
          for (const neighbour of current.neighbours) visited.add(neighbour);
          for (const charge of current.records) {
            for (const { parsed: { benefit } } of uniqueValidEntries) {
              if (charge.accountId !== benefit.accountId ||
                  charge.occurredAtMs < benefit.window.startMs || charge.occurredAtMs >= benefit.window.endMs) continue;
              scope.windows.add(benefit.id);
              if (matchesConflictCharge(charge, benefit)) scope.matching.add(benefit.id);
            }
          }
        }
        for (const current of visited) current.scope = scope;
        return scope;
      };
      const addConflictScope = (tx, conflicts) => {
        const nodes = chargeNodesByAccount.get(tx.accountId);
        const linked = nodes?.get(tx.type === 'charge' ? tx.id : tx.linkedChargeId);
        if (linked) {
          const scope = chargeScope(linked);
          for (const id of scope.matching) conflicts.add(id);
          if (tx.benefitId && scope.windows.has(tx.benefitId)) conflicts.add(tx.benefitId);
          const validRefundLink = tx.type !== 'refund' || linked.records.every(charge => {
            const owner = explicitChargeOwner.get(charge.id) ?? charge.benefitId;
            return charge.status === 'posted' && tx.occurredAtMs >= charge.occurredAtMs &&
              !blockedChargeIds.has(charge.id) && (!tx.benefitId || !owner || tx.benefitId === owner);
          });
          if (validRefundLink) return;
        }
        for (const { parsed: { benefit } } of uniqueValidEntries) {
          if (tx.accountId !== benefit.accountId) continue;
          const activityEndMs = benefit.window.endMs +
            (tx.type === 'refund' ? 60 : tx.type === 'credit' ? benefit.creditGraceDays : 0) * DAY_MS;
          if (tx.occurredAtMs < benefit.window.startMs ||
              (tx.type === 'credit' ? tx.occurredAtMs > activityEndMs : tx.occurredAtMs >= activityEndMs)) continue;
          const patterns = tx.type === 'credit' ? benefit.creditDescriptors : benefit.merchants;
          if (tx.benefitId ? tx.benefitId === benefit.id :
              matchesMerchant(tx.merchant, patterns) || matchesMerchant(tx.descriptor, patterns) ||
              (tx.type === 'credit' && matchesMerchant(tx.merchant, benefit.merchants))) {
            conflicts.add(benefit.id);
          }
        }
      };
      const markConflict = tx => {
        const node = nodesByType.get(tx.type).get(tx.accountId)?.get(tx.id);
        if (!node.conflicts) {
          const visited = new Set([node]);
          const conflicts = new Set();
          for (const current of visited) {
            for (const neighbour of current.neighbours) visited.add(neighbour);
            for (const record of current.records) addConflictScope(record, conflicts);
          }
          for (const current of visited) current.conflicts = conflicts;
        }
        for (const id of node.conflicts) unresolvedLinkedActivityBenefits.add(id);
      };
      for (const tx of dedupedTx.conflictingTransactions) markConflict(tx);
      for (const refund of unresolvedRefunds) {
        markConflict(refund);
        for (const candidate of unresolvedRefundCandidates.get(refund.id)) markConflict(candidate);
      }
      for (const c of postedCharges) {
        if (blockedChargeIds.has(c.id) && chargeNetCents.get(c.id) > 0) markConflict(c);
      }
      for (const cr of postedCredits) {
        if (blockedCreditIds.has(cr.id)) markConflict(cr);
      }

      // Prioritize benefits with explicit targets before generic merchant fallback, then sort deterministically by ID.
      const explicitTargetBenefitIds = new Set();
      for (const { parsed: { benefit } } of uniqueValidEntries) {
        const graceMs = benefit.creditGraceDays * DAY_MS;
        const hasExplicitCharge = postedCharges.some(
          c =>
            c.accountId === benefit.accountId &&
            !blockedChargeIds.has(c.id) &&
            explicitChargeOwner.get(c.id) === benefit.id &&
            chargeNetCents.get(c.id) > 0 &&
            c.occurredAtMs >= benefit.window.startMs &&
            c.occurredAtMs < benefit.window.endMs
        );
        const hasExplicitCredit = postedCredits.some(
          cr =>
            cr.accountId === benefit.accountId &&
            !blockedCreditIds.has(cr.id) &&
            explicitCreditOwner.get(cr.id) === benefit.id &&
            cr.occurredAtMs >= benefit.window.startMs &&
            cr.occurredAtMs <= benefit.window.endMs + graceMs
        );
        const hasExplicitReceipt = receiptsResult.valid.some(
          r => r.benefitId === benefit.id && receiptMatchesBenefit(r, benefit)
        );
        if (hasExplicitCharge || hasExplicitCredit || hasExplicitReceipt) {
          explicitTargetBenefitIds.add(benefit.id);
        }
      }

      const validEntries = [...uniqueValidEntries].sort((a, b) => {
        const aExplicit = explicitTargetBenefitIds.has(a.parsed.benefit.id) ? 0 : 1;
        const bExplicit = explicitTargetBenefitIds.has(b.parsed.benefit.id) ? 0 : 1;
        if (aExplicit !== bExplicit) return aExplicit - bExplicit;
        return a.parsed.benefit.id.localeCompare(b.parsed.benefit.id);
      });

      // Separate activity detection from monetary allocation for overlapping same-account entitlements.
      const ambiguousSharedChargeBenefits = new Set();
      for (const c of postedCharges) {
        if (explicitChargeOwner.has(c.id) || blockedChargeIds.has(c.id) || chargeNetCents.get(c.id) <= 0) continue;
        const matching = uniqueValidEntries.filter(
          ({ parsed: { benefit } }) =>
            c.occurredAtMs >= benefit.window.startMs &&
            c.occurredAtMs < benefit.window.endMs &&
            txMatchesBenefitCharge(c, benefit, ownership)
        );
        if (matching.length > 1) {
          for (const m of matching) ambiguousSharedChargeBenefits.add(m.parsed.benefit.id);
        }
      }

      const ambiguousSharedCreditBenefits = new Set();
      const ambiguousSharedCreditIds = new Set();
      for (const cr of postedCredits) {
        if (explicitCreditOwner.has(cr.id) || blockedCreditIds.has(cr.id)) continue;
        let matching;
        if (cr.linkedChargeId) {
          const linked = postedById.get(cr.linkedChargeId);
          if (!linked || linked.type !== 'charge' || linked.accountId !== cr.accountId || blockedChargeIds.has(linked.id)) {
            continue;
          }
          matching = uniqueValidEntries.filter(({ parsed: { benefit } }) => {
            const graceMs = benefit.creditGraceDays * DAY_MS;
            return (
              linked.occurredAtMs >= benefit.window.startMs &&
              linked.occurredAtMs < benefit.window.endMs &&
              cr.occurredAtMs >= linked.occurredAtMs &&
              cr.occurredAtMs <= Math.max(benefit.window.endMs + graceMs, linked.occurredAtMs + graceMs) &&
              txMatchesBenefitCharge(linked, benefit, ownership)
            );
          });
        } else {
          matching = uniqueValidEntries.filter(({ parsed: { benefit } }) => {
            const graceMs = benefit.creditGraceDays * DAY_MS;
            return (
              cr.occurredAtMs >= benefit.window.startMs &&
              cr.occurredAtMs <= benefit.window.endMs + graceMs &&
              txMatchesBenefitCredit(cr, benefit, new Set(), ownership)
            );
          });
        }
        if (matching.length > 1) {
          ambiguousSharedCreditIds.add(cr.id);
          for (const m of matching) ambiguousSharedCreditBenefits.add(m.parsed.benefit.id);
        }
      }

      const ambiguousSharedPendingBenefits = new Set();
      for (const p of dedupedTx.pending) {
        if (p.benefitId || p.linkedChargeId) continue;
        const matching = uniqueValidEntries.filter(({ parsed: { benefit } }) => {
          if (p.occurredAtMs < benefit.window.startMs || p.occurredAtMs >= benefit.window.endMs) return false;
          return p.type === 'credit'
            ? txMatchesBenefitCredit(p, benefit, new Set(), ownership)
            : txMatchesBenefitCharge(p, benefit, ownership);
        });
        if (matching.length > 1) {
          for (const m of matching) ambiguousSharedPendingBenefits.add(m.parsed.benefit.id);
        }
      }

      const ambiguousSharedReceiptBenefits = new Set();
      for (const r of receiptsResult.valid) {
        if (r.benefitId) continue;
        const matching = uniqueValidEntries.filter(({ parsed: { benefit } }) => receiptMatchesBenefit(r, benefit));
        if (matching.length > 1) {
          for (const m of matching) ambiguousSharedReceiptBenefits.add(m.parsed.benefit.id);
        }
      }

      for (const entry of validEntries) {
        const benefit = entry.parsed.benefit;
        const graceMs = benefit.creditGraceDays * DAY_MS;
        const txFreshness = evaluateSourceFreshness(sourcesMeta.transactions, {
          asOfMs,
          staleAfterMs,
          maxFutureSkewMs,
          authorized: true,
          hasMalformed: dedupedTx.rejected.length > 0,
          windowStartMs: benefit.window.startMs
        });
        const receiptFreshness = evaluateSourceFreshness(sourcesMeta.emailReceipts, {
          asOfMs,
          staleAfterMs,
          maxFutureSkewMs,
          authorized: emailReceiptsAuthorized,
          hasMalformed: receiptsResult.rejected.length > 0,
          windowStartMs: benefit.window.startMs
        });

        const providerRecords = providerResult.byBenefitId.get(benefit.id) ?? [];
        const applicableProvider =
          providerRecords.find(
            record =>
              record.accountId === benefit.accountId &&
              (record.windowKey !== null
                ? record.windowKey === benefit.window.key
                : record.observedAtMs >= benefit.window.startMs && record.observedAtMs < benefit.window.endMs)
          ) ?? null;
        const providerFreshness = applicableProvider
          ? Object.freeze({
              status: applicableProvider.freshness,
              syncedAt: applicableProvider.observedAt,
              ageMs: applicableProvider.ageMs,
              complete: applicableProvider.freshness === SOURCE_FRESHNESS.FRESH
            })
          : evaluateSourceFreshness(sourcesMeta.providerStatus, {
              asOfMs,
              staleAfterMs,
              maxFutureSkewMs,
              authorized: true,
              hasMalformed: providerResult.rejected.length > 0,
              windowStartMs: benefit.window.startMs
            });

        // 1. Identify qualifying posted charges across current, prior, and next windows (excluding fully refunded charges).
        const inWindowCharges = postedCharges.filter(
          c =>
            !claimedChargeIds.has(c.id) &&
            c.occurredAtMs >= benefit.window.startMs &&
            c.occurredAtMs < benefit.window.endMs &&
            txMatchesBenefitCharge(c, benefit, ownership)
        );
        const activeInWindowCharges = inWindowCharges.filter(c => chargeNetCents.get(c.id) > 0);
        const activeChargeIds = new Set(activeInWindowCharges.map(c => c.id));
        const refundedInWindowChargeIds = new Set(
          inWindowCharges.filter(c => chargeNetCents.get(c.id) <= 0).map(c => c.id)
        );

        const priorWindowCharges = postedCharges.filter(
          c =>
            c.occurredAtMs >= benefit.window.startMs - graceMs &&
            c.occurredAtMs < benefit.window.startMs &&
            chargeNetCents.get(c.id) > 0 &&
            txMatchesBenefitCharge(c, benefit, ownership)
        );
        const nextWindowCharges = postedCharges.filter(
          c =>
            c.occurredAtMs >= benefit.window.endMs &&
            c.occurredAtMs <= benefit.window.endMs + graceMs &&
            chargeNetCents.get(c.id) > 0 &&
            txMatchesBenefitCharge(c, benefit, ownership)
        );
        const disputedAttributionCharges = disputedCharges.filter(
          c =>
            c.occurredAtMs >= benefit.window.startMs - graceMs &&
            c.occurredAtMs <= benefit.window.endMs + graceMs &&
            (c.occurredAtMs < benefit.window.startMs || c.occurredAtMs >= benefit.window.endMs) &&
            matchesConflictCharge(c, benefit)
        );

        // 2. Attribute posted statement credits consistently across window boundaries before allocation.
        const matchedCredits = [];
        const matchedCreditTimes = new Map();
        let creditAllocatedTotal = 0;
        let hasAmbiguousCrossBoundaryCredit = false;
        let hasRefundedLinkedCredit = false;
        const strictChargeRemaining = new Map(activeInWindowCharges.map(c => [c.id, chargeNetCents.get(c.id)]));
        const creditsToAllocate = requireEligibleChargeCapacity
          ? [...postedCredits].sort((a, b) => Number(Boolean(b.linkedChargeId)) - Number(Boolean(a.linkedChargeId)))
          : postedCredits;

        for (const cr of creditsToAllocate) {
          if (
            cr.linkedChargeId &&
            refundedInWindowChargeIds.has(cr.linkedChargeId) &&
            txMatchesBenefitCredit(cr, benefit, refundedInWindowChargeIds, ownership)
          ) {
            const linked = postedById.get(cr.linkedChargeId);
            if (
              linked &&
              cr.occurredAtMs >= linked.occurredAtMs &&
              cr.occurredAtMs <= Math.max(benefit.window.endMs + graceMs, linked.occurredAtMs + graceMs)
            ) {
              hasRefundedLinkedCredit = true;
            }
            continue;
          }
          if (ambiguousSharedCreditIds.has(cr.id)) continue;
          const availableCents = remainingCreditCents.get(cr.id);
          if (!availableCents || availableCents <= 0) continue;
          if (!txMatchesBenefitCredit(cr, benefit, activeChargeIds, ownership)) continue;

          const inWindow = cr.occurredAtMs >= benefit.window.startMs && cr.occurredAtMs < benefit.window.endMs;
          const inPostWindowGrace = cr.occurredAtMs >= benefit.window.endMs && cr.occurredAtMs <= benefit.window.endMs + graceMs;
          if (!inWindow && !inPostWindowGrace) continue;

          if (cr.linkedChargeId) {
            const linked = postedById.get(cr.linkedChargeId);
            const linkedInWindow =
              linked !== undefined &&
              linked.occurredAtMs >= benefit.window.startMs &&
              linked.occurredAtMs < benefit.window.endMs &&
              activeChargeIds.has(linked.id);
            if (
              !linkedInWindow ||
              cr.occurredAtMs < linked.occurredAtMs ||
              cr.occurredAtMs > Math.max(benefit.window.endMs + graceMs, linked.occurredAtMs + graceMs)
            ) {
              continue;
            }
          } else {
            if (disputedAttributionCharges.some(
              c => c.occurredAtMs <= cr.occurredAtMs && cr.occurredAtMs - c.occurredAtMs <= graceMs
            )) {
              hasAmbiguousCrossBoundaryCredit = true;
              continue;
            }
            const windowEligibleTotal = charges =>
              charges.reduce(
                (sum, c) =>
                  c.occurredAtMs <= cr.occurredAtMs && cr.occurredAtMs - c.occurredAtMs <= graceMs
                    ? sum + chargeNetCents.get(c.id)
                    : sum,
                0
              );

            const hasPriorEligible = windowEligibleTotal(priorWindowCharges) >= cr.amountCents;
            const hasCurrentEligible = windowEligibleTotal(activeInWindowCharges) >= cr.amountCents;
            const hasNextEligible = windowEligibleTotal(nextWindowCharges) >= cr.amountCents;

            if (hasCurrentEligible && (hasPriorEligible || hasNextEligible)) {
              hasAmbiguousCrossBoundaryCredit = true;
              continue;
            }
            if (!hasCurrentEligible && (hasPriorEligible || hasNextEligible)) {
              continue;
            }
            if (!hasCurrentEligible && !inWindow) {
              continue;
            }
          }

          const eligibleCharges = requireEligibleChargeCapacity
            ? activeInWindowCharges.filter(c => c.occurredAtMs <= cr.occurredAtMs &&
                (cr.linkedChargeId ? c.id === cr.linkedChargeId : cr.occurredAtMs - c.occurredAtMs <= graceMs))
            : [];
          if (requireEligibleChargeCapacity &&
              cr.amountCents > eligibleCharges.reduce((sum, c) => sum + strictChargeRemaining.get(c.id), 0)) continue;
          const needed = Math.max(0, benefit.entitlementCents - creditAllocatedTotal);
          if (needed === 0) continue;
          const allocate = Math.min(availableCents, needed);
          if (requireEligibleChargeCapacity) {
            let unallocated = allocate;
            for (const charge of eligibleCharges) {
              const remaining = strictChargeRemaining.get(charge.id);
              const applied = Math.min(remaining, unallocated);
              strictChargeRemaining.set(charge.id, remaining - applied);
              unallocated -= applied;
            }
          }
          remainingCreditCents.set(cr.id, availableCents - allocate);
          creditAllocatedTotal += allocate;
          matchedCreditTimes.set(cr.id, cr.occurredAtMs);
          matchedCredits.push({
            id: cr.id,
            allocatedCents: allocate,
            totalAmountCents: cr.amountCents,
            postedAt: cr.occurredAt,
            linkedChargeId: cr.linkedChargeId,
            crossBoundary: inPostWindowGrace
          });
        }

        for (const c of activeInWindowCharges) {
          claimedChargeIds.add(c.id);
        }

        // 3. Identify unmatched pending transactions in this window.
        const matchedPending = dedupedTx.pending.filter(
          p =>
            p.occurredAtMs >= benefit.window.startMs &&
            p.occurredAtMs < benefit.window.endMs &&
            (p.type === 'credit'
              ? txMatchesBenefitCredit(p, benefit, activeChargeIds, ownership)
              : txMatchesBenefitCharge(p, benefit, ownership))
        );

        // 4. Match authorized supplementary email receipts (1-to-1 with posted charges).
        const matchedReceipts = receiptsResult.valid.filter(r => !claimedReceiptIds.has(r.id) && receiptMatchesBenefit(r, benefit));
        const corroboratingReceipts = [];
        const walletReceipts = [];
        const pairedReceiptChargeIds = new Set();

        for (const r of matchedReceipts) {
          claimedReceiptIds.add(r.id);
          const matchesPostedCharge = activeInWindowCharges.find(
            c =>
              !pairedReceiptChargeIds.has(c.id) &&
              r.paymentMethod !== 'wallet' &&
              Math.abs(c.occurredAtMs - r.occurredAtMs) <= 5 * DAY_MS &&
              (c.amountCents === r.amountCents || r.amountCents - r.walletFundedCents === c.amountCents) &&
              merchantsCompatible(c.merchant || c.descriptor, r.merchant)
          );
          if (matchesPostedCharge) {
            pairedReceiptChargeIds.add(matchesPostedCharge.id);
            corroboratingReceipts.push({
              id: r.id,
              amountCents: r.amountCents,
              paymentMethod: r.paymentMethod,
              receivedAt: r.occurredAt,
              linkedChargeId: matchesPostedCharge.id
            });
            if (r.walletFundedCents > 0) {
              walletReceipts.push({
                id: r.id,
                walletFundedCents: r.walletFundedCents,
                totalAmountCents: r.amountCents,
                receivedAt: r.occurredAt
              });
            }
          } else if (r.paymentMethod === 'wallet' || r.walletFundedCents > 0) {
            walletReceipts.push({
              id: r.id,
              walletFundedCents: r.walletFundedCents > 0 ? r.walletFundedCents : r.amountCents,
              totalAmountCents: r.amountCents,
              receivedAt: r.occurredAt
            });
          } else {
            corroboratingReceipts.push({
              id: r.id,
              amountCents: r.amountCents,
              paymentMethod: r.paymentMethod,
              receivedAt: r.occurredAt,
              linkedChargeId: null
            });
          }
        }

        const providerIsAuthoritativeFresh =
          applicableProvider !== null &&
          applicableProvider.authoritative === true &&
          applicableProvider.freshness === SOURCE_FRESHNESS.FRESH;

        const providerRedeemedCents =
          providerIsAuthoritativeFresh && (applicableProvider.state === 'redeemed' || applicableProvider.state === 'partial')
            ? applicableProvider.state === 'redeemed' && applicableProvider.redeemedCents === 0
              ? benefit.entitlementCents
              : Math.min(benefit.entitlementCents, applicableProvider.redeemedCents)
            : 0;

        const effectiveRedeemedCents = Math.min(
          benefit.entitlementCents,
          Math.max(creditAllocatedTotal, providerRedeemedCents)
        );
        const providerResolvesRemainder =
          providerIsAuthoritativeFresh &&
          (applicableProvider.state === 'redeemed' ||
            (applicableProvider.state === 'partial' && providerRedeemedCents >= creditAllocatedTotal));

        const totalChargeNetCents = activeInWindowCharges.reduce((sum, c) => sum + chargeNetCents.get(c.id), 0);
        const expectedCreditFromCharges = Math.min(totalChargeNetCents, benefit.entitlementCents);
        const unreimbursedChargeCents = Math.max(0, expectedCreditFromCharges - effectiveRedeemedCents);
        const supplementaryWalletCents = Math.min(
          benefit.entitlementCents,
          walletReceipts.reduce((sum, r) => sum + r.walletFundedCents, 0)
        );

        // Allocate matched credits per charge (linked first, then FIFO) so grace checks inspect only uncovered charges.
        const chargeUncoveredCents = new Map(activeInWindowCharges.map(c => [c.id, chargeNetCents.get(c.id)]));
        for (const mc of matchedCredits) {
          if (mc.linkedChargeId && chargeUncoveredCents.has(mc.linkedChargeId)) {
            const uncovered = chargeUncoveredCents.get(mc.linkedChargeId);
            const applied = Math.min(uncovered, mc.allocatedCents);
            chargeUncoveredCents.set(mc.linkedChargeId, uncovered - applied);
          }
        }
        for (const mc of matchedCredits) {
          if (mc.linkedChargeId && chargeUncoveredCents.has(mc.linkedChargeId)) continue;
          let remainingToApply = mc.allocatedCents;
          const crTime = matchedCreditTimes.get(mc.id);
          for (const c of activeInWindowCharges) {
            if (remainingToApply === 0) break;
            if (c.occurredAtMs > crTime) continue;
            const uncovered = chargeUncoveredCents.get(c.id);
            if (uncovered <= 0) continue;
            const applied = Math.min(uncovered, remainingToApply);
            chargeUncoveredCents.set(c.id, uncovered - applied);
            remainingToApply -= applied;
          }
          for (const c of activeInWindowCharges) {
            if (remainingToApply === 0) break;
            const uncovered = chargeUncoveredCents.get(c.id);
            if (uncovered <= 0) continue;
            const applied = Math.min(uncovered, remainingToApply);
            chargeUncoveredCents.set(c.id, uncovered - applied);
            remainingToApply -= applied;
          }
        }
        let extraProviderCovered = Math.max(0, providerRedeemedCents - creditAllocatedTotal);
        for (const c of activeInWindowCharges) {
          if (extraProviderCovered === 0) break;
          const uncovered = chargeUncoveredCents.get(c.id);
          if (uncovered <= 0) continue;
          const applied = Math.min(uncovered, extraProviderCovered);
          chargeUncoveredCents.set(c.id, uncovered - applied);
          extraProviderCovered -= applied;
        }

        // Determine if any qualifying charge with remaining uncovered amount has missed its statement credit grace window.
        let hasPastGraceCharge = false;
        if (unreimbursedChargeCents > 0) {
          for (const c of activeInWindowCharges) {
            if (chargeUncoveredCents.get(c.id) > 0 && asOfMs - c.occurredAtMs > graceMs) {
              hasPastGraceCharge = true;
              break;
            }
          }
        }

        const hasAmbiguousSharedActivity =
          ambiguousSharedChargeBenefits.has(benefit.id) ||
          ambiguousSharedCreditBenefits.has(benefit.id) ||
          ambiguousSharedPendingBenefits.has(benefit.id) ||
          ambiguousSharedReceiptBenefits.has(benefit.id);
        const hasUnresolvedLinkedActivity =
          unresolvedLinkedActivityBenefits.has(benefit.id) || hasRefundedLinkedCredit;
        const hasUnmatchedCorroboratingReceipt = corroboratingReceipts.some(r => r.linkedChargeId === null);

        // 5. Compute final canonical 4-state reconciliation status.
        let status;
        let confidence;
        let reason;
        let manualFallbackRequired;
        const verifiedRedeemedCents = effectiveRedeemedCents;
        let remainingCents = null;
        const redemptionProgress = effectiveRedeemedCents >= benefit.entitlementCents
          ? 'full'
          : effectiveRedeemedCents > 0 ? 'partial' : 'none';

        if (hasUnresolvedLinkedActivity) {
          status = RECONCILIATION_STATUS.UNVERIFIED;
          confidence = CONFIDENCE_LEVEL.LOW;
          reason = 'conflicting_evidence';
          manualFallbackRequired = true;
        } else if (effectiveRedeemedCents >= benefit.entitlementCents) {
          status = RECONCILIATION_STATUS.VERIFIED_REDEEMED;
          confidence = CONFIDENCE_LEVEL.HIGH;
          reason =
            creditAllocatedTotal >= benefit.entitlementCents
              ? matchedCredits.some(c => c.crossBoundary)
                ? 'posted_credit_reimbursed_cross_boundary'
                : 'posted_credit_reimbursed'
              : 'authoritative_provider_redeemed';
          manualFallbackRequired = false;
          remainingCents = 0;
        } else if (effectiveRedeemedCents > 0) {
          if (hasAmbiguousCrossBoundaryCredit) {
            status = RECONCILIATION_STATUS.UNVERIFIED;
            confidence = CONFIDENCE_LEVEL.LOW;
            reason = 'ambiguous_cross_boundary_credit';
            manualFallbackRequired = true;
          } else if (hasAmbiguousSharedActivity) {
            status = RECONCILIATION_STATUS.UNVERIFIED;
            confidence = CONFIDENCE_LEVEL.LOW;
            reason = 'ambiguous_shared_merchant_activity';
            manualFallbackRequired = true;
          } else if (unreimbursedChargeCents > 0) {
            status = RECONCILIATION_STATUS.UNVERIFIED;
            confidence = CONFIDENCE_LEVEL.LOW;
            reason = hasPastGraceCharge ? 'partial_credit_with_missing_credit' : 'partial_credit_pending_window';
            manualFallbackRequired = true;
          } else if (matchedPending.length > 0) {
            status = RECONCILIATION_STATUS.UNVERIFIED;
            confidence = CONFIDENCE_LEVEL.LOW;
            reason = 'partial_credit_with_pending_transaction';
            manualFallbackRequired = true;
          } else if (walletReceipts.length > 0) {
            status = RECONCILIATION_STATUS.UNVERIFIED;
            confidence = CONFIDENCE_LEVEL.MEDIUM;
            reason = 'partial_credit_with_wallet_receipt';
            manualFallbackRequired = true;
          } else if (hasUnmatchedCorroboratingReceipt) {
            status = RECONCILIATION_STATUS.UNVERIFIED;
            confidence = CONFIDENCE_LEVEL.LOW;
            reason = 'partial_credit_with_unmatched_receipt';
            manualFallbackRequired = true;
          } else if (!providerResolvesRemainder && txFreshness.status !== SOURCE_FRESHNESS.FRESH) {
            status = RECONCILIATION_STATUS.UNVERIFIED;
            confidence = CONFIDENCE_LEVEL.LOW;
            reason =
              txFreshness.status === SOURCE_FRESHNESS.UNAVAILABLE
                ? 'partial_credit_source_unavailable'
                : 'partial_credit_stale_source_data';
            manualFallbackRequired = true;
          } else if (!providerResolvesRemainder && hasReceiptSourceOrData && receiptFreshness.status !== SOURCE_FRESHNESS.FRESH) {
            status = RECONCILIATION_STATUS.UNVERIFIED;
            confidence = CONFIDENCE_LEVEL.LOW;
            reason = 'partial_credit_receipt_source_unverified';
            manualFallbackRequired = true;
          } else if (!providerResolvesRemainder && benefit.allowsWalletFunding) {
            status = RECONCILIATION_STATUS.UNVERIFIED;
            confidence = CONFIDENCE_LEVEL.LOW;
            reason = 'partial_credit_wallet_channel_unverified';
            manualFallbackRequired = true;
          } else {
            status = RECONCILIATION_STATUS.VERIFIED_REDEEMED;
            confidence = CONFIDENCE_LEVEL.HIGH;
            reason = providerRedeemedCents > creditAllocatedTotal ? 'authoritative_provider_redeemed' : 'posted_partial_credit';
            manualFallbackRequired = false;
            remainingCents = benefit.entitlementCents - effectiveRedeemedCents;
          }
        } else if (hasAmbiguousCrossBoundaryCredit) {
          status = RECONCILIATION_STATUS.UNVERIFIED;
          confidence = CONFIDENCE_LEVEL.LOW;
          reason = 'ambiguous_cross_boundary_credit';
          manualFallbackRequired = true;
        } else if (unreimbursedChargeCents > 0) {
          status = RECONCILIATION_STATUS.UNVERIFIED;
          confidence = CONFIDENCE_LEVEL.LOW;
          reason = hasPastGraceCharge ? 'missing_statement_credit' : 'credit_pending_window';
          manualFallbackRequired = hasPastGraceCharge || hasAmbiguousSharedActivity;
        } else if (matchedPending.length > 0) {
          status = RECONCILIATION_STATUS.UNVERIFIED;
          confidence = CONFIDENCE_LEVEL.LOW;
          reason = 'pending_transaction_present';
          manualFallbackRequired = hasAmbiguousSharedActivity;
        } else if (walletReceipts.length > 0) {
          // Secondary email receipt indicates wallet-funded spend without a card charge: never claim unused.
          status = RECONCILIATION_STATUS.UNVERIFIED;
          confidence = CONFIDENCE_LEVEL.MEDIUM;
          reason = 'wallet_funded_receipt_only';
          manualFallbackRequired = true;
        } else if (corroboratingReceipts.length > 0) {
          // Receipt exists for this benefit without a matching posted card transaction yet.
          status = RECONCILIATION_STATUS.UNVERIFIED;
          confidence = CONFIDENCE_LEVEL.LOW;
          reason = 'receipt_without_posted_transaction';
          manualFallbackRequired = true;
        } else if (hasAmbiguousSharedActivity) {
          status = RECONCILIATION_STATUS.UNVERIFIED;
          confidence = CONFIDENCE_LEVEL.LOW;
          reason = 'ambiguous_shared_merchant_activity';
          manualFallbackRequired = true;
        } else if (providerIsAuthoritativeFresh && applicableProvider.state === 'unused') {
          status = RECONCILIATION_STATUS.VERIFIED_UNUSED;
          confidence = CONFIDENCE_LEVEL.HIGH;
          reason = 'authoritative_provider_unused';
          manualFallbackRequired = false;
          remainingCents = benefit.entitlementCents;
        } else if (txFreshness.status !== SOURCE_FRESHNESS.FRESH) {
          status = RECONCILIATION_STATUS.UNVERIFIED;
          confidence = CONFIDENCE_LEVEL.NONE;
          reason = txFreshness.status === SOURCE_FRESHNESS.UNAVAILABLE ? 'source_unavailable' : 'stale_source_data';
          manualFallbackRequired = true;
        } else if (benefit.allowsWalletFunding) {
          // Wallet-funded redemptions leave no card charge; missing card transactions cannot prove unused.
          status = RECONCILIATION_STATUS.UNVERIFIED;
          confidence = CONFIDENCE_LEVEL.LOW;
          reason = 'wallet_channel_unverified';
          manualFallbackRequired = true;
        } else if (receiptFreshness.status === SOURCE_FRESHNESS.FRESH) {
          // Card-only benefit with both fresh/complete card feed AND fresh/complete authorized email receipts showing zero activity.
          status = RECONCILIATION_STATUS.LIKELY_UNUSED;
          confidence = CONFIDENCE_LEVEL.MEDIUM;
          reason = 'fresh_card_and_receipt_sources_empty';
          manualFallbackRequired = false;
          remainingCents = benefit.entitlementCents;
        } else {
          // Never claim unused merely from missing card transactions.
          status = RECONCILIATION_STATUS.UNVERIFIED;
          confidence = CONFIDENCE_LEVEL.LOW;
          reason = 'missing_transactions_insufficient_for_unused';
          manualFallbackRequired = true;
        }

        // Detect conflict if authoritative provider explicitly says unused while card/receipt evidence shows usage.
        if (
          providerIsAuthoritativeFresh &&
          applicableProvider.state === 'unused' &&
          (creditAllocatedTotal > 0 ||
            applicableProvider.redeemedCents > 0 ||
            activeInWindowCharges.length > 0 ||
            matchedPending.length > 0 ||
            walletReceipts.length > 0 ||
            corroboratingReceipts.length > 0 ||
            hasAmbiguousSharedActivity ||
            hasAmbiguousCrossBoundaryCredit ||
            hasUnresolvedLinkedActivity)
        ) {
          status = RECONCILIATION_STATUS.UNVERIFIED;
          confidence = CONFIDENCE_LEVEL.LOW;
          reason = 'conflicting_evidence';
          manualFallbackRequired = true;
          remainingCents = null;
        }

        const evidenceSources = [];
        if (activeInWindowCharges.length > 0 || matchedCredits.length > 0 || matchedPending.length > 0) {
          evidenceSources.push('card_transactions');
        }
        if (corroboratingReceipts.length > 0 || walletReceipts.length > 0) {
          evidenceSources.push('email_receipts');
        }
        if (applicableProvider) {
          evidenceSources.push('provider_status');
        }

        resultByIndex.set(entry.index, {
          benefitId: benefit.id,
          name: benefit.name,
          accountId: benefit.accountId,
          window: benefit.window,
          status,
          confidence,
          reason,
          manualFallbackRequired,
          redemptionProgress,
          entitlementCents: benefit.entitlementCents,
          verifiedRedeemedCents,
          supplementaryRedeemedCents: supplementaryWalletCents,
          unreimbursedChargeCents,
          outOfPocketCents: Math.max(0, totalChargeNetCents - verifiedRedeemedCents),
          remainingCents,
          evidenceSources,
          evidence: {
            postedCharges: activeInWindowCharges.map(c => ({
              id: c.id,
              amountCents: c.amountCents,
              netAmountCents: chargeNetCents.get(c.id),
              postedAt: c.occurredAt
            })),
            postedCredits: matchedCredits,
            pendingTransactions: matchedPending.map(p => ({
              id: p.id,
              type: p.type,
              amountCents: p.amountCents,
              authorizedAt: p.occurredAt
            })),
            corroboratingReceipts,
            walletReceipts,
            providerStatus: applicableProvider
              ? {
                  state: applicableProvider.state,
                  authoritative: applicableProvider.authoritative,
                  redeemedCents: applicableProvider.redeemedCents,
                  observedAt: applicableProvider.observedAt,
                  freshness: applicableProvider.freshness
                }
              : null
          },
          freshness: {
            asOf: new Date(asOfMs).toISOString(),
            transactions: txFreshness,
            emailReceipts: receiptFreshness,
            providerStatus: providerFreshness,
            isFresh:
              txFreshness.status === SOURCE_FRESHNESS.FRESH &&
              (!hasReceiptSourceOrData || receiptFreshness.status === SOURCE_FRESHNESS.FRESH)
          }
        });
      }

      const orderedResults = [];
      for (let i = 0; i < input.benefits.length; i++) {
        orderedResults.push(resultByIndex.get(i));
      }

      return deepFreeze({
        ok: true,
        status: 'reconciled',
        asOf: new Date(asOfMs).toISOString(),
        windowReference: new Date(windowRefMs).toISOString(),
        results: orderedResults,
        diagnostics: {
          dedupedPendingCount: dedupedTx.dedupedPendingLinks.length,
          duplicateTransactionIds: dedupedTx.duplicateIds,
          ignoredInactiveCount: dedupedTx.ignoredInactive.length,
          rejectedTransactionCount: dedupedTx.rejected.length,
          rejectedReceiptCount: receiptsResult.rejected.length,
          rejectedProviderStatusCount: providerResult.rejected.length,
          emailReceiptsAuthorized
        }
      });
    }
  });
}

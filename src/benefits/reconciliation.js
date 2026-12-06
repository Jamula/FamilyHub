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

function parseTimestamp(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value !== 'string' || !value.trim()) return null;
  const trimmed = value.trim();
  // Require explicit ISO date or UTC timestamp format to avoid locale-dependent Date.parse ambiguity.
  if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2}))?$/.test(trimmed)) {
    return null;
  }
  const normalized = trimmed.length === 10 ? `${trimmed}T00:00:00.000Z` : trimmed;
  const ms = Date.parse(normalized);
  if (!Number.isFinite(ms)) return null;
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
  if (!isPlainObject(benefit) || !VALID_CADENCES.has(benefit.cadence) || !Number.isFinite(referenceMs)) {
    return null;
  }
  const ref = new Date(referenceMs);
  const year = ref.getUTCFullYear();
  const month = ref.getUTCMonth() + 1;

  if (benefit.cadence === 'monthly') {
    const startMs = Date.UTC(year, month - 1, 1);
    const endMs = Date.UTC(year, month, 1);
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

export function deduplicateTransactions(rawTransactions, aliases = {}, pendingSettlementDays = DEFAULT_OPTIONS.pendingSettlementDays) {
  const validPosted = [];
  const validPending = [];
  const rejected = [];
  const duplicateIds = [];
  const ignoredInactive = [];
  const byId = new Map();

  for (let i = 0; i < rawTransactions.length; i++) {
    const raw = rawTransactions[i];
    if (!isPlainObject(raw)) {
      rejected.push({ index: i, reason: 'invalid_record' });
      continue;
    }
    const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : null;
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

    if (status === 'voided' || status === 'reversed' || status === 'cancelled') {
      ignoredInactive.push({ id, status });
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
      benefitId: typeof raw.benefitId === 'string' && raw.benefitId.trim() ? raw.benefitId.trim() : null,
      pendingTransactionId: typeof raw.pendingTransactionId === 'string' && raw.pendingTransactionId.trim() ? raw.pendingTransactionId.trim() : null,
      authorizationCode: typeof raw.authorizationCode === 'string' && raw.authorizationCode.trim() ? raw.authorizationCode.trim() : null,
      linkedChargeId: typeof raw.linkedChargeId === 'string' && raw.linkedChargeId.trim() ? raw.linkedChargeId.trim() : null
    };

    const existing = byId.get(id);
    if (existing) {
      const samePayload =
        existing.type === normalized.type &&
        existing.status === normalized.status &&
        existing.accountId === normalized.accountId &&
        existing.amountCents === normalized.amountCents &&
        existing.occurredAtMs === normalized.occurredAtMs;
      if (samePayload) {
        duplicateIds.push(id);
      } else {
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

  validPosted.sort(compareByTimeAndId);
  validPending.sort(compareByTimeAndId);

  // Deduplicate pending transactions absorbed by a posted transaction (1-to-1 matching).
  const matchedPendingIds = new Set();
  const matchedPostedIds = new Set();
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
    if (matchedPostedIds.has(posted.id) || !posted.authorizationCode) continue;
    const pending = validPending.find(
      p =>
        !matchedPendingIds.has(p.id) &&
        p.accountId === posted.accountId &&
        p.type === posted.type &&
        p.authorizationCode === posted.authorizationCode &&
        posted.occurredAtMs >= p.occurredAtMs - DAY_MS &&
        posted.occurredAtMs <= p.occurredAtMs + settlementWindowMs
    );
    if (pending) {
      matchedPendingIds.add(pending.id);
      matchedPostedIds.add(posted.id);
      dedupedPendingLinks.push({ pendingId: pending.id, postedId: posted.id, method: 'authorization_code' });
    }
  }

  // Pass 3: Heuristic fallback (same account, type, exact amount, compatible merchant, within settlement window).
  for (const posted of validPosted) {
    if (matchedPostedIds.has(posted.id)) continue;
    const pending = validPending.find(
      p =>
        !matchedPendingIds.has(p.id) &&
        p.accountId === posted.accountId &&
        p.type === posted.type &&
        p.amountCents === posted.amountCents &&
        posted.occurredAtMs >= p.occurredAtMs - DAY_MS &&
        posted.occurredAtMs <= p.occurredAtMs + settlementWindowMs &&
        merchantsCompatible(p.merchant || p.descriptor, posted.merchant || posted.descriptor)
    );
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
    dedupedPendingLinks,
    duplicateIds,
    ignoredInactive,
    rejected
  });
}

function normalizeReceipts(rawReceipts, aliases) {
  const valid = [];
  const rejected = [];
  const seenIds = new Set();

  for (let i = 0; i < rawReceipts.length; i++) {
    const raw = rawReceipts[i];
    if (!isPlainObject(raw)) {
      rejected.push({ index: i, reason: 'invalid_record' });
      continue;
    }
    const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : null;
    const merchant = typeof raw.merchant === 'string' ? raw.merchant.trim() : '';
    const amountCents = isPositiveInteger(raw.amountCents) ? raw.amountCents : null;
    const receivedAtMs = parseTimestamp(raw.receivedAt ?? raw.purchasedAt);
    const status = raw.status === undefined ? 'confirmed' : raw.status;
    if (status === 'refunded' || status === 'cancelled') continue;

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

    if (seenIds.has(id)) continue;
    seenIds.add(id);

    valid.push({
      id,
      merchant,
      amountCents,
      walletFundedCents,
      paymentMethod,
      accountId,
      cardLast4,
      benefitId: typeof raw.benefitId === 'string' && raw.benefitId.trim() ? raw.benefitId.trim() : null,
      occurredAtMs: receivedAtMs,
      occurredAt: new Date(receivedAtMs).toISOString()
    });
  }

  valid.sort(compareByTimeAndId);
  return { valid, rejected };
}

function normalizeProviderStatuses(rawStatuses, aliases, asOfMs, staleAfterMs, maxFutureSkewMs) {
  const byBenefitId = new Map();
  const rejected = [];

  for (let i = 0; i < rawStatuses.length; i++) {
    const raw = rawStatuses[i];
    if (!isPlainObject(raw)) {
      rejected.push({ index: i, reason: 'invalid_record' });
      continue;
    }
    const benefitId = typeof raw.benefitId === 'string' && raw.benefitId.trim() ? raw.benefitId.trim() : null;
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

    const existing = byBenefitId.get(benefitId);
    if (!existing || record.observedAtMs > existing.observedAtMs) {
      byBenefitId.set(benefitId, record);
    }
  }

  return { byBenefitId, rejected };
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
  if (meta.complete !== true || hasMalformed || !coversWindowStart) {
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
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : null;
  if (!id) return { ok: false, id: null, reason: 'invalid_benefit_definition' };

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

  return {
    ok: true,
    benefit: {
      id,
      accountId,
      cardLast4,
      name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : id,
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

function txMatchesBenefitCharge(tx, benefit) {
  if (tx.accountId !== benefit.accountId) return false;
  if (tx.benefitId) return tx.benefitId === benefit.id;
  return matchesMerchant(tx.merchant, benefit.merchants) || matchesMerchant(tx.descriptor, benefit.merchants);
}

function txMatchesBenefitCredit(tx, benefit, matchedChargeIds) {
  if (tx.accountId !== benefit.accountId) return false;
  if (tx.benefitId) return tx.benefitId === benefit.id;
  if (tx.linkedChargeId && matchedChargeIds.has(tx.linkedChargeId)) return true;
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

      const rawNow = input.asOf !== undefined ? input.asOf : now();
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

      const windowRefMs = input.windowDate !== undefined ? parseTimestamp(input.windowDate) : asOfMs;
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

      if (!Array.isArray(input.benefits) || input.benefits.length > DEFAULT_OPTIONS.maxBenefits) {
        return deepFreeze({
          ok: false,
          status: 'invalid_input',
          reason: 'malformed_input',
          errors: ['benefits must be an array within bounds'],
          manualFallbackRequired: true,
          results: []
        });
      }

      const rawTransactions = input.transactions === undefined ? [] : input.transactions;
      const rawReceipts = input.receipts === undefined ? [] : input.receipts;
      const rawProviderStatuses = input.providerStatuses === undefined ? [] : input.providerStatuses;
      const aliases = input.accountAliases === undefined ? {} : input.accountAliases;
      const sourcesMeta = input.sources === undefined ? {} : input.sources;

      if (
        !Array.isArray(rawTransactions) ||
        rawTransactions.length > DEFAULT_OPTIONS.maxTransactions ||
        !Array.isArray(rawReceipts) ||
        rawReceipts.length > DEFAULT_OPTIONS.maxReceipts ||
        !Array.isArray(rawProviderStatuses) ||
        !isPlainObject(aliases) ||
        !isPlainObject(sourcesMeta)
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
          await authorize(context.principal ?? null, Object.freeze({ action: 'benefits:reconcile', accountIds: requestedAccountIds }))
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
            await authorize(context.principal ?? null, Object.freeze({ action: 'email_receipts:read', accountIds: requestedAccountIds }))
          );
        } catch {
          emailReceiptsAuthorized = false;
        }
      }

      const dedupedTx = deduplicateTransactions(rawTransactions, aliases, pendingSettlementDays);
      const receiptsResult = emailReceiptsAuthorized
        ? normalizeReceipts(rawReceipts, aliases)
        : { valid: [], rejected: [] };
      const providerResult = normalizeProviderStatuses(rawProviderStatuses, aliases, asOfMs, staleAfterMs, maxFutureSkewMs);

      const postedById = new Map(dedupedTx.posted.map(tx => [tx.id, tx]));
      const postedCharges = dedupedTx.posted.filter(tx => tx.type === 'charge');
      const postedCredits = dedupedTx.posted.filter(tx => tx.type === 'credit');
      const postedRefunds = dedupedTx.posted.filter(tx => tx.type === 'refund');

      // Compute net unreimbursed amount per posted charge after subtracting matching refunds.
      const chargeNetCents = new Map(postedCharges.map(c => [c.id, c.amountCents]));
      const usedRefundIds = new Set();
      for (const refund of postedRefunds) {
        let target = null;
        if (refund.linkedChargeId && chargeNetCents.has(refund.linkedChargeId)) {
          target = postedById.get(refund.linkedChargeId);
        } else {
          target = postedCharges.find(
            c =>
              c.accountId === refund.accountId &&
              chargeNetCents.get(c.id) > 0 &&
              refund.occurredAtMs >= c.occurredAtMs &&
              refund.occurredAtMs - c.occurredAtMs <= 60 * DAY_MS &&
              merchantsCompatible(c.merchant || c.descriptor, refund.merchant || refund.descriptor)
          );
        }
        if (target && !usedRefundIds.has(refund.id)) {
          usedRefundIds.add(refund.id);
          const next = Math.max(0, chargeNetCents.get(target.id) - refund.amountCents);
          chargeNetCents.set(target.id, next);
        }
      }

      // Track remaining allocatable cents per credit, charge, and receipt so distinct entitlements never double-count.
      const remainingCreditCents = new Map(postedCredits.map(cr => [cr.id, cr.amountCents]));
      const claimedChargeIds = new Set();
      const claimedReceiptIds = new Set();

      // Validate and deterministically order benefits: explicit benefitId targets first, then by ID.
      const validated = input.benefits.map((raw, index) => ({
        index,
        parsed: validateBenefit(raw, aliases, windowRefMs, creditGraceDays)
      }));

      const validEntries = validated
        .filter(v => v.parsed.ok)
        .sort((a, b) => a.parsed.benefit.id.localeCompare(b.parsed.benefit.id));

      const seenBenefitIds = new Set();
      const resultByIndex = new Map();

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
        }
      }

      for (const entry of validEntries) {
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

        const providerRecord = providerResult.byBenefitId.get(benefit.id) ?? null;
        const applicableProvider =
          providerRecord &&
          providerRecord.accountId === benefit.accountId &&
          (!providerRecord.windowKey || providerRecord.windowKey === benefit.window.key)
            ? providerRecord
            : null;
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

        // 1. Identify in-window qualifying posted charges (excluding fully refunded charges) and prior-window charges.
        const inWindowCharges = postedCharges.filter(
          c =>
            !claimedChargeIds.has(c.id) &&
            c.occurredAtMs >= benefit.window.startMs &&
            c.occurredAtMs < benefit.window.endMs &&
            txMatchesBenefitCharge(c, benefit)
        );
        const activeInWindowCharges = inWindowCharges.filter(c => chargeNetCents.get(c.id) > 0);
        const activeChargeIds = new Set(activeInWindowCharges.map(c => c.id));

        const priorWindowCharges = postedCharges.filter(
          c =>
            c.occurredAtMs >= benefit.window.startMs - graceMs &&
            c.occurredAtMs < benefit.window.startMs &&
            chargeNetCents.get(c.id) > 0 &&
            txMatchesBenefitCharge(c, benefit)
        );

        // 2. Identify eligible posted statement credits (in-window excluding prior-window settlements, plus delayed post-window credits for in-window charges).
        const matchedCredits = [];
        let creditAllocatedTotal = 0;

        for (const cr of postedCredits) {
          const availableCents = remainingCreditCents.get(cr.id);
          if (!availableCents || availableCents <= 0) continue;
          if (!txMatchesBenefitCredit(cr, benefit, activeChargeIds)) continue;

          const inWindow = cr.occurredAtMs >= benefit.window.startMs && cr.occurredAtMs < benefit.window.endMs;
          const inPostWindowGrace = cr.occurredAtMs >= benefit.window.endMs && cr.occurredAtMs <= benefit.window.endMs + graceMs;
          if (!inWindow && !inPostWindowGrace) continue;

          if (inWindow) {
            // Do not count a credit in this window if it settles a charge from a prior window.
            if (cr.linkedChargeId) {
              const linked = postedById.get(cr.linkedChargeId);
              if (linked && linked.occurredAtMs < benefit.window.startMs) continue;
            } else if (activeInWindowCharges.length === 0 && priorWindowCharges.length > 0) {
              const settlesPrior = priorWindowCharges.some(
                pc => cr.occurredAtMs >= pc.occurredAtMs && cr.occurredAtMs - pc.occurredAtMs <= graceMs && cr.amountCents <= pc.amountCents
              );
              if (settlesPrior) continue;
            }
          } else {
            // Post-window delayed credit must correspond to a qualifying charge inside this window.
            const linkedCharge = activeInWindowCharges.find(
              c =>
                cr.occurredAtMs >= c.occurredAtMs &&
                cr.occurredAtMs - c.occurredAtMs <= graceMs &&
                (cr.linkedChargeId === c.id || (!cr.linkedChargeId && cr.amountCents <= chargeNetCents.get(c.id)))
            );
            if (!linkedCharge) continue;
          }

          const needed = Math.max(0, benefit.entitlementCents - creditAllocatedTotal);
          if (needed === 0) break;
          const allocate = Math.min(availableCents, needed);
          remainingCreditCents.set(cr.id, availableCents - allocate);
          creditAllocatedTotal += allocate;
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
            (txMatchesBenefitCharge(p, benefit) || txMatchesBenefitCredit(p, benefit, activeChargeIds))
        );

        // 4. Match authorized supplementary email receipts.
        const matchedReceipts = receiptsResult.valid.filter(r => !claimedReceiptIds.has(r.id) && receiptMatchesBenefit(r, benefit));
        const corroboratingReceipts = [];
        const walletReceipts = [];

        for (const r of matchedReceipts) {
          claimedReceiptIds.add(r.id);
          const matchesPostedCharge = activeInWindowCharges.find(
            c =>
              r.paymentMethod !== 'wallet' &&
              Math.abs(c.occurredAtMs - r.occurredAtMs) <= 5 * DAY_MS &&
              (c.amountCents === r.amountCents || r.amountCents - r.walletFundedCents === c.amountCents)
          );
          if (matchesPostedCharge) {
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

        const totalChargeNetCents = activeInWindowCharges.reduce((sum, c) => sum + chargeNetCents.get(c.id), 0);
        const expectedCreditFromCharges = Math.min(totalChargeNetCents, benefit.entitlementCents);
        const unreimbursedChargeCents = Math.max(0, expectedCreditFromCharges - creditAllocatedTotal);
        const supplementaryWalletCents = Math.min(
          benefit.entitlementCents,
          walletReceipts.reduce((sum, r) => sum + r.walletFundedCents, 0)
        );

        // Determine if any qualifying charge has missed its statement credit grace window.
        let hasPastGraceCharge = false;
        if (unreimbursedChargeCents > 0) {
          for (const c of activeInWindowCharges) {
            if (asOfMs - c.occurredAtMs > graceMs) {
              hasPastGraceCharge = true;
              break;
            }
          }
        }

        const providerIsAuthoritativeFresh =
          applicableProvider !== null &&
          applicableProvider.authoritative === true &&
          applicableProvider.freshness === SOURCE_FRESHNESS.FRESH;

        // 5. Compute final canonical 4-state reconciliation status.
        let status = RECONCILIATION_STATUS.UNVERIFIED;
        let confidence = CONFIDENCE_LEVEL.LOW;
        let reason = 'missing_transactions_insufficient_for_unused';
        let manualFallbackRequired = true;
        let verifiedRedeemedCents = creditAllocatedTotal;
        let remainingCents = null;
        let redemptionProgress = 'none';

        if (creditAllocatedTotal > 0) {
          if (creditAllocatedTotal >= benefit.entitlementCents) {
            status = RECONCILIATION_STATUS.VERIFIED_REDEEMED;
            confidence = CONFIDENCE_LEVEL.HIGH;
            reason = matchedCredits.some(c => c.crossBoundary)
              ? 'posted_credit_reimbursed_cross_boundary'
              : 'posted_credit_reimbursed';
            manualFallbackRequired = false;
            verifiedRedeemedCents = benefit.entitlementCents;
            remainingCents = 0;
            redemptionProgress = 'full';
          } else if (unreimbursedChargeCents > 0) {
            status = RECONCILIATION_STATUS.UNVERIFIED;
            confidence = CONFIDENCE_LEVEL.LOW;
            reason = hasPastGraceCharge ? 'partial_credit_with_missing_credit' : 'partial_credit_pending_window';
            manualFallbackRequired = true;
            remainingCents = null;
            redemptionProgress = 'partial';
          } else if (matchedPending.length > 0) {
            status = RECONCILIATION_STATUS.UNVERIFIED;
            confidence = CONFIDENCE_LEVEL.LOW;
            reason = 'partial_credit_with_pending_transaction';
            manualFallbackRequired = true;
            remainingCents = null;
            redemptionProgress = 'partial';
          } else {
            status = RECONCILIATION_STATUS.VERIFIED_REDEEMED;
            confidence = CONFIDENCE_LEVEL.HIGH;
            reason = 'posted_partial_credit';
            manualFallbackRequired = false;
            remainingCents = benefit.entitlementCents - creditAllocatedTotal;
            redemptionProgress = 'partial';
          }
        } else if (providerIsAuthoritativeFresh && (applicableProvider.state === 'redeemed' || applicableProvider.state === 'partial')) {
          verifiedRedeemedCents = Math.min(
            benefit.entitlementCents,
            applicableProvider.state === 'redeemed' && applicableProvider.redeemedCents === 0
              ? benefit.entitlementCents
              : applicableProvider.redeemedCents
          );
          status = RECONCILIATION_STATUS.VERIFIED_REDEEMED;
          confidence = CONFIDENCE_LEVEL.HIGH;
          reason = 'authoritative_provider_redeemed';
          manualFallbackRequired = false;
          remainingCents = Math.max(0, benefit.entitlementCents - verifiedRedeemedCents);
          redemptionProgress = remainingCents === 0 ? 'full' : 'partial';
        } else if (unreimbursedChargeCents > 0) {
          status = RECONCILIATION_STATUS.UNVERIFIED;
          confidence = CONFIDENCE_LEVEL.LOW;
          reason = hasPastGraceCharge ? 'missing_statement_credit' : 'credit_pending_window';
          manualFallbackRequired = hasPastGraceCharge;
          remainingCents = null;
        } else if (matchedPending.length > 0) {
          status = RECONCILIATION_STATUS.UNVERIFIED;
          confidence = CONFIDENCE_LEVEL.LOW;
          reason = 'pending_transaction_present';
          manualFallbackRequired = false;
          remainingCents = null;
        } else if (walletReceipts.length > 0) {
          // Secondary email receipt indicates wallet-funded spend without a card charge: never claim unused.
          status = RECONCILIATION_STATUS.UNVERIFIED;
          confidence = CONFIDENCE_LEVEL.MEDIUM;
          reason = 'wallet_funded_receipt_only';
          manualFallbackRequired = true;
          remainingCents = null;
        } else if (corroboratingReceipts.length > 0) {
          // Receipt exists for this benefit without a matching posted card transaction yet.
          status = RECONCILIATION_STATUS.UNVERIFIED;
          confidence = CONFIDENCE_LEVEL.LOW;
          reason = 'receipt_without_posted_transaction';
          manualFallbackRequired = true;
          remainingCents = null;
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
          (creditAllocatedTotal > 0 || activeInWindowCharges.length > 0 || matchedPending.length > 0 || walletReceipts.length > 0 || corroboratingReceipts.length > 0)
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

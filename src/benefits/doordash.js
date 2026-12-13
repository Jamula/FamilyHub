// Unmounted and disabled by default. Provides a privacy-preserving DoorDash /
// DashPass promotion reconciliation adapter with explicit capability reporting,
// authorized receipt evidence, and owner-attested manual fallback.
// Never scrapes credentials, calls unsupported private APIs, initiates orders,
// or infers unused entitlements from absent card charges.

export const DOORDASH_PROMO_CATEGORIES = Object.freeze({
  RESTAURANT: 'restaurant',
  NON_RESTAURANT: 'non_restaurant'
});

export const BENEFIT_EVIDENCE_STATUS = Object.freeze({
  VERIFIED_REDEEMED: 'verified_redeemed',
  VERIFIED_UNUSED: 'verified_unused',
  LIKELY_UNUSED: 'likely_unused',
  UNVERIFIED: 'unverified'
});

export const EVIDENCE_SOURCES = Object.freeze({
  DIRECT_API: 'direct_api',
  RECEIPT: 'receipt',
  MANUAL: 'manual',
  CARD_TRANSACTION: 'card_transaction',
  NONE: 'none'
});

export const CAPABILITY_STATE = Object.freeze({
  SUPPORTED: 'supported',
  UNAVAILABLE: 'unavailable',
  MANUAL_FALLBACK: 'manual_fallback'
});

export const DEFAULT_FRESHNESS_MS = 24 * 60 * 60 * 1000;

const SAFE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const VALID_CATEGORIES = new Set(Object.values(DOORDASH_PROMO_CATEGORIES));
const SOURCE_PRIORITY = Object.freeze({
  [EVIDENCE_SOURCES.DIRECT_API]: 3,
  [EVIDENCE_SOURCES.RECEIPT]: 2,
  [EVIDENCE_SOURCES.MANUAL]: 1
});
const CARD_MATCH_LEAD_MS = 24 * 60 * 60 * 1000;
const CARD_MATCH_LAG_MS = 7 * 24 * 60 * 60 * 1000;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseTimestamp(value, field) {
  let ms;
  if (typeof value === 'number') {
    ms = value;
  } else if (typeof value === 'string' && value.trim() !== '') {
    ms = Date.parse(value);
  } else {
    throw new Error(`Invalid ${field}`);
  }
  if (!Number.isFinite(ms)) throw new Error(`Invalid ${field}`);
  return Math.trunc(ms);
}

function assertSafeId(value, field) {
  if (typeof value !== 'string' || !SAFE_ID_PATTERN.test(value)) {
    throw new Error(`Invalid ${field}`);
  }
  return value;
}

function assertAccountInScope(accountId, requestedAccountIds) {
  if (!requestedAccountIds.has(accountId)) {
    throw new Error('Account outside requested scope');
  }
}

function assertNonNegativeCents(value, field) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid ${field}`);
  }
  return value;
}

function assertPositiveInt(value, field) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Invalid ${field}`);
  }
  return value;
}

function assertCategory(value) {
  if (!VALID_CATEGORIES.has(value)) {
    throw new Error('Invalid promotion category');
  }
  return value;
}

function sanitizeLabel(value) {
  if (value === undefined) return '';
  if (typeof value !== 'string' || value.length > 120) {
    throw new Error('Invalid label');
  }
  return value.trim();
}

export function normalizeEntitlement(raw) {
  if (!isPlainObject(raw)) throw new Error('Invalid entitlement');
  const id = assertSafeId(raw.id, 'entitlement id');
  const accountId = assertSafeId(raw.accountId, 'accountId');
  const category = assertCategory(raw.category);
  const perOrderLimitCents = assertPositiveInt(raw.perOrderLimitCents, 'perOrderLimitCents');
  const maxRedemptions = assertPositiveInt(raw.maxRedemptions, 'maxRedemptions');
  const startsAt = parseTimestamp(raw.startsAt, 'startsAt');
  const expiresAt = parseTimestamp(raw.expiresAt, 'expiresAt');
  if (expiresAt <= startsAt) throw new Error('Entitlement expiresAt must be after startsAt');
  const label = sanitizeLabel(raw.label);
  return Object.freeze({
    id,
    accountId,
    category,
    perOrderLimitCents,
    maxRedemptions,
    startsAt,
    expiresAt,
    label
  });
}

function normalizeRedemption(raw, source) {
  if (!isPlainObject(raw)) throw new Error('Invalid redemption record');
  const orderId = assertSafeId(raw.orderId, 'orderId');
  const accountId = assertSafeId(raw.accountId, 'accountId');
  const category = assertCategory(raw.category);
  const redeemedAt = parseTimestamp(raw.redeemedAt, 'redeemedAt');
  const promoAppliedCents = assertPositiveInt(raw.promoAppliedCents, 'promoAppliedCents');
  const cardChargeCents = assertNonNegativeCents(raw.cardChargeCents, 'cardChargeCents');
  const subtotalCents = raw.subtotalCents === undefined
    ? promoAppliedCents + cardChargeCents
    : assertNonNegativeCents(raw.subtotalCents, 'subtotalCents');
  const entitlementId = raw.entitlementId === undefined
    ? null
    : assertSafeId(raw.entitlementId, 'entitlementId');

  // Fully discounted orders leave a $0 card charge and will not appear on card statements.
  const isFullyDiscounted = cardChargeCents === 0 && promoAppliedCents > 0;
  return Object.freeze({
    orderId,
    accountId,
    category,
    entitlementId,
    redeemedAt,
    promoAppliedCents,
    cardChargeCents,
    subtotalCents,
    isFullyDiscounted,
    cardTransactionExpected: cardChargeCents > 0,
    source
  });
}

function normalizeCardTransaction(raw) {
  if (!isPlainObject(raw)) throw new Error('Invalid card transaction');
  const id = assertSafeId(raw.id, 'card transaction id');
  const amountCents = assertNonNegativeCents(raw.amountCents, 'amountCents');
  const postedAt = parseTimestamp(raw.postedAt, 'postedAt');
  const accountId = raw.accountId === undefined ? null : assertSafeId(raw.accountId, 'accountId');
  return Object.freeze({ id, accountId, amountCents, postedAt });
}

function normalizeManualEntry(raw) {
  if (!isPlainObject(raw)) throw new Error('Invalid manual fallback entry');
  const idempotencyKey = assertSafeId(raw.idempotencyKey, 'idempotencyKey');
  const entitlementId = assertSafeId(raw.entitlementId, 'entitlementId');
  const accountId = assertSafeId(raw.accountId, 'accountId');
  const category = assertCategory(raw.category);
  if (raw.kind === 'redemption') {
    const redemption = normalizeRedemption({ ...raw, entitlementId, accountId, category }, EVIDENCE_SOURCES.MANUAL);
    return Object.freeze({
      kind: 'redemption',
      idempotencyKey,
      entitlementId,
      accountId,
      category,
      orderId: redemption.orderId,
      redeemedAt: redemption.redeemedAt,
      promoAppliedCents: redemption.promoAppliedCents,
      cardChargeCents: redemption.cardChargeCents,
      subtotalCents: redemption.subtotalCents,
      isFullyDiscounted: redemption.isFullyDiscounted,
      cardTransactionExpected: redemption.cardTransactionExpected
    });
  }
  if (raw.kind === 'confirm_unused') {
    const attestedAt = parseTimestamp(raw.attestedAt, 'attestedAt');
    const remainingCount = raw.remainingCount === undefined || raw.remainingCount === null
      ? null
      : assertPositiveInt(raw.remainingCount, 'remainingCount');
    return Object.freeze({
      kind: 'confirm_unused',
      idempotencyKey,
      entitlementId,
      accountId,
      category,
      attestedAt,
      remainingCount
    });
  }
  throw new Error('Invalid manual fallback kind');
}

function createInMemoryStore() {
  const byKey = new Map();
  return Object.freeze({
    async putManualEntryIfAbsent(entry) {
      const existing = byKey.get(entry.idempotencyKey);
      if (existing) {
        return { created: false, existing };
      }
      byKey.set(entry.idempotencyKey, entry);
      return { created: true, entry };
    },
    async listManualEntries(accountIds) {
      const allowed = new Set(accountIds);
      const entries = [];
      for (const entry of byKey.values()) {
        if (allowed.has(entry.accountId)) entries.push(entry);
      }
      return entries;
    }
  });
}

async function withTimeout(operation, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(operation),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error('Provider request timed out');
          err.code = 'TIMEOUT';
          reject(err);
        }, timeoutMs);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function stableEntrySignature(entry) {
  return JSON.stringify(entry);
}

function makeOrderKey(accountId, orderId) {
  return JSON.stringify([accountId, orderId]);
}

function mergeRedemptions(records) {
  const byOrder = new Map();
  for (const record of records) {
    const key = makeOrderKey(record.accountId, record.orderId);
    const existing = byOrder.get(key);
    if (!existing) {
      byOrder.set(key, record);
      continue;
    }
    const incomingPriority = SOURCE_PRIORITY[record.source] || 0;
    const existingPriority = SOURCE_PRIORITY[existing.source] || 0;
    const winner = incomingPriority > existingPriority ? record : existing;
    const fallback = winner === record ? existing : record;
    const entitlementId =
      winner.entitlementId ?? (fallback.category === winner.category ? fallback.entitlementId : null);
    byOrder.set(key, entitlementId === winner.entitlementId ? winner : Object.freeze({ ...winner, entitlementId }));
  }
  return [...byOrder.values()].sort((a, b) =>
    a.redeemedAt - b.redeemedAt ||
    a.accountId.localeCompare(b.accountId) ||
    a.orderId.localeCompare(b.orderId)
  );
}

function canAcceptUntaggedOrder(bucket, entitlement, activeAttestation, order) {
  if (bucket.length >= entitlement.maxRedemptions) return false;
  if (!activeAttestation) return true;
  if (order.redeemedAt > activeAttestation.attestedAt) {
    const afterCount = bucket.filter(item => item.redeemedAt > activeAttestation.attestedAt).length;
    return afterCount < activeAttestation.remainingCount;
  }
  const beforeCount = bucket.filter(item => item.redeemedAt <= activeAttestation.attestedAt).length;
  return beforeCount < entitlement.maxRedemptions - activeAttestation.remainingCount;
}

function allocateRedemptionsToEntitlements({
  entitlements,
  redemptions,
  manualAttestations,
  directAccountStates,
  currentTime,
  freshnessWindowMs
}) {
  const allocated = new Map(entitlements.map(e => [e.id, []]));
  const consumedOrders = new Set();

  // First bind redemptions explicitly tagged with an entitlementId.
  for (const entitlement of entitlements) {
    const bucket = allocated.get(entitlement.id);
    for (const order of redemptions) {
      const orderKey = makeOrderKey(order.accountId, order.orderId);
      if (consumedOrders.has(orderKey)) continue;
      if (order.entitlementId !== entitlement.id) continue;
      if (order.accountId !== entitlement.accountId || order.category !== entitlement.category) continue;
      if (order.redeemedAt < entitlement.startsAt || order.redeemedAt >= entitlement.expiresAt) continue;
      bucket.push(order);
      consumedOrders.add(orderKey);
    }
  }

  // Allocate remaining untagged redemptions to earliest-expiring eligible entitlements
  // first, honoring non-superseded manual remainingCount capacity so one promo's
  // attested usage does not starve overlapping promotions.
  const orderedEntitlements = [...entitlements].sort(
    (a, b) => a.expiresAt - b.expiresAt || a.id.localeCompare(b.id)
  );
  for (const entitlement of orderedEntitlements) {
    const bucket = allocated.get(entitlement.id);
    const directCandidate = buildDirectCandidate(
      entitlement,
      directAccountStates.get(entitlement.accountId) || null,
      currentTime,
      freshnessWindowMs
    );
    const windowManualAttestations = findWindowManualAttestations(entitlement, manualAttestations, currentTime);
    const latestCountedAttestation = windowManualAttestations.find(entry => entry.remainingCount !== null) || null;
    const activeAttestation =
      latestCountedAttestation &&
      latestCountedAttestation.remainingCount <= entitlement.maxRedemptions &&
      !(directCandidate && directCandidate.verifiesUnused && directCandidate.checkedAt >= latestCountedAttestation.attestedAt)
        ? latestCountedAttestation
        : null;

    for (const order of redemptions) {
      const orderKey = makeOrderKey(order.accountId, order.orderId);
      if (consumedOrders.has(orderKey) || order.entitlementId !== null) continue;
      if (order.accountId !== entitlement.accountId || order.category !== entitlement.category) continue;
      if (order.redeemedAt < entitlement.startsAt || order.redeemedAt >= entitlement.expiresAt) continue;
      if (canAcceptUntaggedOrder(bucket, entitlement, activeAttestation, order)) {
        bucket.push(order);
        consumedOrders.add(orderKey);
      }
    }
  }

  // Attach any remaining unconsumed excess untagged orders to the first matching
  // entitlement so anomalies remain visible without double-counting across buckets.
  for (const order of redemptions) {
    const orderKey = makeOrderKey(order.accountId, order.orderId);
    if (consumedOrders.has(orderKey) || order.entitlementId !== null) continue;
    const match = orderedEntitlements.find(entitlement =>
      order.accountId === entitlement.accountId &&
      order.category === entitlement.category &&
      order.redeemedAt >= entitlement.startsAt &&
      order.redeemedAt < entitlement.expiresAt
    );
    if (match) {
      allocated.get(match.id).push(order);
      consumedOrders.add(orderKey);
    }
  }

  for (const bucket of allocated.values()) {
    bucket.sort((a, b) => a.redeemedAt - b.redeemedAt || a.orderId.localeCompare(b.orderId));
  }

  return allocated;
}

function canMatchCardTransaction(order, tx) {
  return (
    tx.amountCents === order.cardChargeCents &&
    (tx.accountId === null || tx.accountId === order.accountId) &&
    tx.postedAt >= order.redeemedAt - CARD_MATCH_LEAD_MS &&
    tx.postedAt <= order.redeemedAt + CARD_MATCH_LAG_MS
  );
}

function reconcileCards(redemptions, cardTransactions) {
  const orderReconciliation = new Map();
  const billableOrders = [];

  for (const order of redemptions) {
    if (order.isFullyDiscounted) {
      orderReconciliation.set(makeOrderKey(order.accountId, order.orderId), Object.freeze({
        orderId: order.orderId,
        reconciliationState: 'fully_discounted_no_card_charge',
        cardTransactionId: null,
        cardChargeCents: 0,
        promoAppliedCents: order.promoAppliedCents,
        isFullyDiscounted: true
      }));
    } else {
      billableOrders.push(order);
    }
  }

  // Canonical chronological ordering removes sensitivity to input array order,
  // and augmenting-path matching preserves maximum one-to-one matches across
  // overlapping posting windows and mixed account-specific vs generic charges.
  const sortedTransactions = [...cardTransactions].sort((a, b) =>
    a.postedAt - b.postedAt || a.id.localeCompare(b.id)
  );
  const candidatesByOrder = billableOrders.map(order => {
    const indices = [];
    for (let txIdx = 0; txIdx < sortedTransactions.length; txIdx++) {
      if (canMatchCardTransaction(order, sortedTransactions[txIdx])) {
        indices.push(txIdx);
      }
    }
    return indices;
  });

  const txAssignedOrder = new Array(sortedTransactions.length).fill(-1);
  function tryAugment(orderIdx, visitedTx) {
    for (const txIdx of candidatesByOrder[orderIdx]) {
      if (visitedTx[txIdx]) continue;
      visitedTx[txIdx] = true;
      if (txAssignedOrder[txIdx] === -1 || tryAugment(txAssignedOrder[txIdx], visitedTx)) {
        txAssignedOrder[txIdx] = orderIdx;
        return true;
      }
    }
    return false;
  }

  for (let orderIdx = 0; orderIdx < billableOrders.length; orderIdx++) {
    tryAugment(orderIdx, new Array(sortedTransactions.length).fill(false));
  }

  const matchedTxByOrderIdx = new Map();
  const matchedTxIndices = new Set();
  for (let txIdx = 0; txIdx < txAssignedOrder.length; txIdx++) {
    const orderIdx = txAssignedOrder[txIdx];
    if (orderIdx !== -1) {
      matchedTxByOrderIdx.set(orderIdx, sortedTransactions[txIdx]);
      matchedTxIndices.add(txIdx);
    }
  }

  for (let orderIdx = 0; orderIdx < billableOrders.length; orderIdx++) {
    const order = billableOrders[orderIdx];
    const match = matchedTxByOrderIdx.get(orderIdx);
    const orderKey = makeOrderKey(order.accountId, order.orderId);
    if (match) {
      orderReconciliation.set(orderKey, Object.freeze({
        orderId: order.orderId,
        reconciliationState: 'matched_card_charge',
        cardTransactionId: match.id,
        cardChargeCents: order.cardChargeCents,
        promoAppliedCents: order.promoAppliedCents,
        isFullyDiscounted: false
      }));
    } else {
      orderReconciliation.set(orderKey, Object.freeze({
        orderId: order.orderId,
        reconciliationState: 'awaiting_card_settlement',
        cardTransactionId: null,
        cardChargeCents: order.cardChargeCents,
        promoAppliedCents: order.promoAppliedCents,
        isFullyDiscounted: false
      }));
    }
  }

  const unmatchedTransactions = sortedTransactions
    .filter((_, txIdx) => !matchedTxIndices.has(txIdx))
    .map(tx => Object.freeze({
      id: tx.id,
      accountId: tx.accountId,
      amountCents: tx.amountCents,
      postedAt: tx.postedAt,
      reconciliationState: 'card_only_unmatched',
      status: BENEFIT_EVIDENCE_STATUS.UNVERIFIED
    }));

  return { orderReconciliation, unmatchedTransactions: Object.freeze(unmatchedTransactions) };
}

function isFreshTimestamp(timestamp, currentTime, freshnessWindowMs) {
  return timestamp <= currentTime && currentTime - timestamp <= freshnessWindowMs;
}

function isConfirmationInWindow(timestamp, startsAt, currentTime) {
  return timestamp >= startsAt && timestamp <= currentTime;
}

function evaluateFreshness(checkedAt, currentTime, freshnessWindowMs, source) {
  if (checkedAt === null || checkedAt > currentTime) {
    return Object.freeze({
      checkedAt,
      ageMs: null,
      isFresh: false,
      freshnessWindowMs,
      source
    });
  }
  const ageMs = currentTime - checkedAt;
  return Object.freeze({
    checkedAt,
    ageMs,
    isFresh: ageMs <= freshnessWindowMs,
    freshnessWindowMs,
    source
  });
}

function buildConfirmationCandidate({
  checkedAt,
  currentTime,
  freshnessWindowMs,
  source,
  windowState,
  expiresAt,
  verifiedReason,
  staleReason
}) {
  const freshness = evaluateFreshness(checkedAt, currentTime, freshnessWindowMs, source);
  const coversExpiry = windowState !== 'expired' || checkedAt >= expiresAt;
  return {
    source,
    checkedAt,
    freshness,
    verifiesUnused: freshness.isFresh && coversExpiry,
    verifiedReason,
    staleReason
  };
}

function selectUnusedConfirmation(directCandidate, manualCandidate) {
  if (!directCandidate) return manualCandidate;
  if (!manualCandidate) return directCandidate;
  if (directCandidate.verifiesUnused !== manualCandidate.verifiesUnused) {
    return directCandidate.verifiesUnused ? directCandidate : manualCandidate;
  }
  return manualCandidate.checkedAt > directCandidate.checkedAt ? manualCandidate : directCandidate;
}

function getWindowState(entitlement, currentTime) {
  return currentTime < entitlement.startsAt
    ? 'upcoming'
    : currentTime >= entitlement.expiresAt
      ? 'expired'
      : 'active';
}

function buildDirectCandidate(entitlement, directState, currentTime, freshnessWindowMs) {
  if (!directState || !directState.ok || !isConfirmationInWindow(directState.fetchedAt, entitlement.startsAt, currentTime)) {
    return null;
  }
  return buildConfirmationCandidate({
    checkedAt: directState.fetchedAt,
    currentTime,
    freshnessWindowMs,
    source: EVIDENCE_SOURCES.DIRECT_API,
    windowState: getWindowState(entitlement, currentTime),
    expiresAt: entitlement.expiresAt,
    verifiedReason: 'Supported direct account snapshot confirmed remaining entitlement',
    staleReason: 'Direct account snapshot is stale or predates window expiry'
  });
}

function findWindowManualAttestations(entitlement, manualAttestations, currentTime) {
  return manualAttestations
    .filter(entry =>
      entry.entitlementId === entitlement.id &&
      entry.accountId === entitlement.accountId &&
      entry.category === entitlement.category &&
      isConfirmationInWindow(entry.attestedAt, entitlement.startsAt, currentTime)
    )
    .sort((a, b) => b.attestedAt - a.attestedAt);
}

function resolveEntitlementSummary({
  entitlement,
  matchingOrders,
  orderReconciliation,
  directState,
  receiptSyncAt,
  manualAttestations,
  currentTime,
  freshnessWindowMs
}) {
  const windowState = getWindowState(entitlement, currentTime);

  // Model one entitlement allocation per order and cap its discount at both
  // perOrderLimitCents and order subtotal (excluding taxes, fees, and tip).
  // Prioritize explicitly attributed orders so earlier untagged excess orders
  // cannot displace a tagged redemption, then restore chronological ordering.
  const prioritizedMatches = [...matchingOrders].sort((a, b) => {
    const aTagged = a.entitlementId === entitlement.id ? 0 : 1;
    const bTagged = b.entitlementId === entitlement.id ? 0 : 1;
    return aTagged - bTagged || a.redeemedAt - b.redeemedAt || a.orderId.localeCompare(b.orderId);
  });
  const selectedMatches = prioritizedMatches
    .slice(0, entitlement.maxRedemptions)
    .sort((a, b) => a.redeemedAt - b.redeemedAt || a.orderId.localeCompare(b.orderId));
  const countedRedemptions = selectedMatches.map(order => {
    const appliedValueCents = Math.min(order.promoAppliedCents, entitlement.perOrderLimitCents, order.subtotalCents);
    const cappedByPerOrderLimit = order.promoAppliedCents > entitlement.perOrderLimitCents;
    const cappedBySubtotal = order.promoAppliedCents > order.subtotalCents;
    const unutilizedPerOrderCents = Math.max(0, entitlement.perOrderLimitCents - appliedValueCents);
    const cardMatch = orderReconciliation.get(makeOrderKey(order.accountId, order.orderId));
    return Object.freeze({
      orderId: order.orderId,
      redeemedAt: order.redeemedAt,
      source: order.source,
      promoAppliedCents: order.promoAppliedCents,
      subtotalCents: order.subtotalCents,
      appliedValueCents,
      cappedByPerOrderLimit,
      cappedBySubtotal,
      unutilizedPerOrderCents,
      cardChargeCents: order.cardChargeCents,
      isFullyDiscounted: order.isFullyDiscounted,
      reconciliationState: cardMatch.reconciliationState,
      cardTransactionId: cardMatch.cardTransactionId
    });
  });

  const recordedRedemptionsUsed = countedRedemptions.length;
  const excessRedemptions = Math.max(0, matchingOrders.length - entitlement.maxRedemptions);
  const recordedRemaining = Math.max(0, entitlement.maxRedemptions - recordedRedemptionsUsed);
  const redeemedValueCents = countedRedemptions.reduce((sum, item) => sum + item.appliedValueCents, 0);
  const fullyDiscountedOrderCount = countedRedemptions.filter(item => item.isFullyDiscounted).length;
  const latestRedemptionAt = countedRedemptions.length > 0
    ? countedRedemptions[countedRedemptions.length - 1].redeemedAt
    : null;

  const directCandidate = buildDirectCandidate(entitlement, directState, currentTime, freshnessWindowMs);
  const windowManualAttestations = findWindowManualAttestations(entitlement, manualAttestations, currentTime);

  const latestCountedAttestation = windowManualAttestations.find(entry => entry.remainingCount !== null) || null;
  const directSupersedesCountedAttestation = Boolean(
    latestCountedAttestation &&
    directCandidate &&
    directCandidate.verifiesUnused &&
    directCandidate.checkedAt >= latestCountedAttestation.attestedAt
  );

  let manualAttestationConflict = false;
  let redemptionsRemaining = recordedRemaining;
  if (latestCountedAttestation && !directSupersedesCountedAttestation) {
    const usedAtOrBeforeAttestation = countedRedemptions.filter(
      order => order.redeemedAt <= latestCountedAttestation.attestedAt
    ).length;
    const usedAfterAttestation = recordedRedemptionsUsed - usedAtOrBeforeAttestation;
    const maxPossibleRemainingAtAttestation = entitlement.maxRedemptions - usedAtOrBeforeAttestation;
    if (
      latestCountedAttestation.remainingCount > maxPossibleRemainingAtAttestation ||
      usedAfterAttestation > latestCountedAttestation.remainingCount
    ) {
      manualAttestationConflict = true;
    } else {
      redemptionsRemaining = Math.max(0, latestCountedAttestation.remainingCount - usedAfterAttestation);
    }
  }

  const redemptionsUsed = entitlement.maxRedemptions - redemptionsRemaining;
  const remainingValueCents = windowState === 'expired' ? 0 : redemptionsRemaining * entitlement.perOrderLimitCents;
  const expiredUnusedValueCents = windowState === 'expired' ? redemptionsRemaining * entitlement.perOrderLimitCents : 0;

  const latestManualUnused = windowManualAttestations.find(
    entry => latestRedemptionAt === null || entry.attestedAt >= latestRedemptionAt
  ) || null;

  const manualCandidate =
    latestManualUnused && !manualAttestationConflict
      ? buildConfirmationCandidate({
          checkedAt: latestManualUnused.attestedAt,
          currentTime,
          freshnessWindowMs,
          source: EVIDENCE_SOURCES.MANUAL,
          windowState,
          expiresAt: entitlement.expiresAt,
          verifiedReason: 'Owner manual fallback confirmed remaining entitlement',
          staleReason: 'Manual unused attestation is stale or predates window expiry'
        })
      : null;

  let status;
  let evidenceSource;
  let freshness;
  let reason;

  if (manualAttestationConflict) {
    status = BENEFIT_EVIDENCE_STATUS.UNVERIFIED;
    evidenceSource = EVIDENCE_SOURCES.MANUAL;
    freshness = evaluateFreshness(
      latestCountedAttestation.attestedAt,
      currentTime,
      freshnessWindowMs,
      evidenceSource
    );
    reason = 'Manual unused attestation conflicts with entitlement limit or recorded redemptions';
  } else if (redemptionsRemaining === 0) {
    status = BENEFIT_EVIDENCE_STATUS.VERIFIED_REDEEMED;
    const authoritativeOrder = countedRedemptions.reduce((best, cur) =>
      (SOURCE_PRIORITY[cur.source] || 0) > (SOURCE_PRIORITY[best.source] || 0) ? cur : best
    );
    evidenceSource = authoritativeOrder.source;
    freshness = evaluateFreshness(latestRedemptionAt, currentTime, freshnessWindowMs, evidenceSource);
    reason = fullyDiscountedOrderCount > 0
      ? 'Redemption verified including fully discounted ($0 card charge) order'
      : 'All per-window redemptions verified';
  } else {
    const chosenConfirmation = selectUnusedConfirmation(directCandidate, manualCandidate);
    if (chosenConfirmation) {
      evidenceSource = chosenConfirmation.source;
      freshness = chosenConfirmation.freshness;
      if (chosenConfirmation.verifiesUnused) {
        status = BENEFIT_EVIDENCE_STATUS.VERIFIED_UNUSED;
        reason = chosenConfirmation.verifiedReason;
      } else {
        status = BENEFIT_EVIDENCE_STATUS.LIKELY_UNUSED;
        reason = chosenConfirmation.staleReason;
      }
    } else if (
      receiptSyncAt !== null &&
      isConfirmationInWindow(receiptSyncAt, entitlement.startsAt, currentTime)
    ) {
      evidenceSource = EVIDENCE_SOURCES.RECEIPT;
      freshness = evaluateFreshness(receiptSyncAt, currentTime, freshnessWindowMs, evidenceSource);
      const coversExpiry = windowState !== 'expired' || receiptSyncAt >= entitlement.expiresAt;
      if (freshness.isFresh && coversExpiry) {
        status = BENEFIT_EVIDENCE_STATUS.LIKELY_UNUSED;
        reason = 'Authorized receipt feed showed no matching full redemption; direct DoorDash API unavailable';
      } else {
        status = BENEFIT_EVIDENCE_STATUS.UNVERIFIED;
        reason = 'Receipt evidence is stale or did not cover the full expiration window';
      }
    } else {
      status = BENEFIT_EVIDENCE_STATUS.UNVERIFIED;
      evidenceSource = EVIDENCE_SOURCES.NONE;
      freshness = evaluateFreshness(null, currentTime, freshnessWindowMs, evidenceSource);
      reason = 'No direct API, receipt, or manual confirmation available; absent card charges never prove unused';
    }
  }

  return Object.freeze({
    entitlementId: entitlement.id,
    accountId: entitlement.accountId,
    category: entitlement.category,
    label: entitlement.label,
    windowState,
    startsAt: entitlement.startsAt,
    expiresAt: entitlement.expiresAt,
    perOrderLimitCents: entitlement.perOrderLimitCents,
    maxRedemptions: entitlement.maxRedemptions,
    redemptionsUsed,
    redemptionsRemaining,
    partiallyRedeemed: redemptionsUsed > 0 && redemptionsRemaining > 0,
    excessRedemptions,
    redeemedValueCents,
    remainingValueCents,
    expiredUnusedValueCents,
    fullyDiscountedOrderCount,
    status,
    evidenceSource,
    freshness,
    reason,
    absentCardChargeInferred: false,
    redemptions: Object.freeze(countedRedemptions)
  });
}

export function createDoorDashBenefitsAdapter({
  enabled = false,
  authorize,
  directProvider = null,
  receiptProvider = null,
  store = null,
  now = () => Date.now(),
  freshnessWindowMs = DEFAULT_FRESHNESS_MS,
  timeoutMs = 5000
} = {}) {
  if (typeof enabled !== 'boolean') throw new Error('Invalid DoorDash adapter configuration');
  if (typeof now !== 'function') throw new Error('Invalid DoorDash adapter configuration');
  if (!Number.isSafeInteger(freshnessWindowMs) || freshnessWindowMs <= 0) {
    throw new Error('Invalid DoorDash adapter configuration');
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error('Invalid DoorDash adapter configuration');
  }

  if (!enabled) {
    const disabledResponse = async () => Object.freeze({
      ok: false,
      disabled: true,
      status: 503,
      capability: CAPABILITY_STATE.UNAVAILABLE,
      error: 'DoorDash benefits adapter is disabled'
    });
    return Object.freeze({
      enabled: false,
      getCapabilities: disabledResponse,
      recordManualFallback: disabledResponse,
      syncAndReconcile: disabledResponse
    });
  }

  if (typeof authorize !== 'function') throw new Error('Invalid DoorDash adapter configuration');
  if (directProvider !== null && (!isPlainObject(directProvider) || typeof directProvider.fetchAccountSnapshot !== 'function')) {
    throw new Error('Invalid DoorDash adapter configuration');
  }
  if (receiptProvider !== null && (!isPlainObject(receiptProvider) || typeof receiptProvider.fetchReceipts !== 'function')) {
    throw new Error('Invalid DoorDash adapter configuration');
  }

  const activeStore = store === null ? createInMemoryStore() : store;
  if (
    !activeStore ||
    typeof activeStore.putManualEntryIfAbsent !== 'function' ||
    typeof activeStore.listManualEntries !== 'function'
  ) {
    throw new Error('Invalid DoorDash adapter configuration');
  }

  // Serialize same-isolate retries sharing an idempotency key to reduce write
  // contention; cross-instance/isolate atomicity is enforced by putManualEntryIfAbsent.
  const inflightManualWrites = new Map();

  async function requireAuthorization(actor, action) {
    try {
      const allowed = await authorize(actor, action);
      if (allowed === true) return null;
    } catch {
      return Object.freeze({ ok: false, status: 403, error: 'Authorization denied' });
    }
    return Object.freeze({ ok: false, status: 403, error: 'Authorization denied' });
  }

  async function getCapabilities(actor) {
    const denied = await requireAuthorization(actor, 'benefits:doordash:read');
    if (denied) return denied;
    return Object.freeze({
      ok: true,
      enabled: true,
      costModel: '$0',
      directAccountApi: directProvider ? CAPABILITY_STATE.SUPPORTED : CAPABILITY_STATE.UNAVAILABLE,
      receiptEvidence: receiptProvider ? CAPABILITY_STATE.SUPPORTED : CAPABILITY_STATE.UNAVAILABLE,
      manualFallback: CAPABILITY_STATE.SUPPORTED,
      manualFallbackRequired: !directProvider,
      absentCardChargeInferenceAllowed: false,
      notes: Object.freeze([
        directProvider
          ? 'Supported direct account provider configured'
          : 'DoorDash provides no public consumer API for DashPass promotions or redemption history; use authorized receipts and manual fallback',
        'Fully discounted ($0 card charge) orders do not appear on card statements; absent card charges never imply unused'
      ])
    });
  }

  async function recordManualFallback(actor, rawEntry) {
    const denied = await requireAuthorization(actor, 'benefits:doordash:manual_write');
    if (denied) return denied;

    let entry;
    try {
      entry = normalizeManualEntry(rawEntry);
    } catch (error) {
      return Object.freeze({ ok: false, status: 400, error: error.message });
    }

    const key = entry.idempotencyKey;
    const runWrite = async () => {
      try {
        const result = await activeStore.putManualEntryIfAbsent(entry);
        if (!isPlainObject(result) || typeof result.created !== 'boolean') {
          throw new Error('Malformed store response');
        }
        const stored = normalizeManualEntry(result.created ? result.entry : result.existing);
        if (stored.idempotencyKey !== key) {
          throw new Error('Malformed store response');
        }
        if (result.created) {
          if (stableEntrySignature(stored) !== stableEntrySignature(entry)) {
            throw new Error('Malformed store response');
          }
          return Object.freeze({ ok: true, deduplicated: false, entry: stored });
        }
        if (stableEntrySignature(stored) === stableEntrySignature(entry)) {
          return Object.freeze({ ok: true, deduplicated: true, entry: stored });
        }
        return Object.freeze({ ok: false, status: 409, error: 'Idempotency key conflict' });
      } catch {
        return Object.freeze({ ok: false, status: 503, error: 'Benefits store unavailable' });
      }
    };

    const previous = inflightManualWrites.get(key) || Promise.resolve();
    const current = previous.then(runWrite, runWrite);
    inflightManualWrites.set(key, current);
    try {
      return await current;
    } finally {
      if (inflightManualWrites.get(key) === current) {
        inflightManualWrites.delete(key);
      }
    }
  }

  async function syncAndReconcile(actor, input = {}) {
    const denied = await requireAuthorization(actor, 'benefits:doordash:sync');
    if (denied) return denied;

    if (!isPlainObject(input) || !Array.isArray(input.entitlements) || input.entitlements.length === 0) {
      return Object.freeze({ ok: false, status: 400, error: 'At least one entitlement is required' });
    }
    if (input.cardTransactions !== undefined && !Array.isArray(input.cardTransactions)) {
      return Object.freeze({ ok: false, status: 400, error: 'Invalid cardTransactions' });
    }

    let entitlements;
    let cardTransactions;
    let requestedAccountIds;
    try {
      entitlements = input.entitlements.map(normalizeEntitlement);
      const seenIds = new Set();
      for (const entitlement of entitlements) {
        if (seenIds.has(entitlement.id)) throw new Error('Duplicate entitlement id');
        seenIds.add(entitlement.id);
      }
      requestedAccountIds = new Set(entitlements.map(e => e.accountId));
      cardTransactions = (input.cardTransactions || []).map(normalizeCardTransaction);
      const seenTxIds = new Set();
      for (const tx of cardTransactions) {
        if (tx.accountId !== null) assertAccountInScope(tx.accountId, requestedAccountIds);
        if (seenTxIds.has(tx.id)) throw new Error('Duplicate card transaction id');
        seenTxIds.add(tx.id);
      }
    } catch (error) {
      return Object.freeze({ ok: false, status: 400, error: error.message });
    }

    const currentTime = parseTimestamp(now(), 'now');
    const accountIds = [...requestedAccountIds];
    const minStart = Math.min(...entitlements.map(e => e.startsAt));
    const maxEnd = Math.max(...entitlements.map(e => e.expiresAt));

    let manualEntries;
    try {
      const rawManualEntries = await activeStore.listManualEntries(accountIds);
      if (!Array.isArray(rawManualEntries)) {
        throw new Error('Malformed store response');
      }
      manualEntries = rawManualEntries.map(normalizeManualEntry);
      for (const entry of manualEntries) assertAccountInScope(entry.accountId, requestedAccountIds);
    } catch {
      return Object.freeze({ ok: false, status: 503, error: 'Benefits store unavailable' });
    }

    let directRedemptions = [];
    const directAccountStates = new Map();
    let directProviderStatus;
    if (!directProvider) {
      directProviderStatus = Object.freeze({
        state: CAPABILITY_STATE.UNAVAILABLE,
        reason: 'DoorDash provides no public consumer API for DashPass promotions or redemption history'
      });
    } else {
      try {
        const snapshot = await withTimeout(
          () => directProvider.fetchAccountSnapshot({ accountIds, now: currentTime }),
          timeoutMs
        );
        if (!isPlainObject(snapshot) || !Array.isArray(snapshot.redemptions)) {
          throw new Error('Malformed direct snapshot');
        }
        const fetchedAt = parseTimestamp(snapshot.fetchedAt ?? currentTime, 'fetchedAt');
        const normalizedRedemptions = snapshot.redemptions.map(item =>
          normalizeRedemption(item, EVIDENCE_SOURCES.DIRECT_API)
        );
        for (const order of normalizedRedemptions) assertAccountInScope(order.accountId, requestedAccountIds);
        if (snapshot.confirmedAccountIds !== undefined && !Array.isArray(snapshot.confirmedAccountIds)) {
          throw new Error('Malformed direct snapshot');
        }
        const confirmedAccounts = snapshot.confirmedAccountIds === undefined
          ? accountIds
          : snapshot.confirmedAccountIds.map(id => assertSafeId(id, 'confirmedAccountIds[]'));
        for (const accountId of confirmedAccounts) assertAccountInScope(accountId, requestedAccountIds);
        directRedemptions = normalizedRedemptions;
        for (const accountId of confirmedAccounts) {
          directAccountStates.set(accountId, { ok: true, fetchedAt });
        }
        directProviderStatus = Object.freeze({
          state: CAPABILITY_STATE.SUPPORTED,
          fetchedAt,
          isFresh: isFreshTimestamp(fetchedAt, currentTime, freshnessWindowMs)
        });
      } catch (error) {
        directProviderStatus = Object.freeze({
          state: error?.code === 'TIMEOUT' ? 'timeout' : 'error',
          error: error?.code === 'TIMEOUT' ? 'Provider request timed out' : 'Direct provider unavailable'
        });
      }
    }

    let receiptRedemptions = [];
    const receiptSyncByAccount = new Map();
    let receiptProviderStatus;
    if (!receiptProvider) {
      receiptProviderStatus = Object.freeze({
        state: CAPABILITY_STATE.UNAVAILABLE,
        reason: 'No authorized receipt source configured'
      });
    } else {
      try {
        const result = await withTimeout(
          () => receiptProvider.fetchReceipts({ accountIds, since: minStart, until: maxEnd }),
          timeoutMs
        );
        if (!isPlainObject(result) || !Array.isArray(result.receipts)) {
          throw new Error('Malformed receipt response');
        }
        const syncedAt = parseTimestamp(result.syncedAt ?? currentTime, 'syncedAt');
        const normalizedReceipts = result.receipts.map(item =>
          normalizeRedemption(item, EVIDENCE_SOURCES.RECEIPT)
        );
        for (const order of normalizedReceipts) assertAccountInScope(order.accountId, requestedAccountIds);
        if (result.syncedAccountIds !== undefined && !Array.isArray(result.syncedAccountIds)) {
          throw new Error('Malformed receipt response');
        }
        const syncedAccounts = result.syncedAccountIds === undefined
          ? accountIds
          : result.syncedAccountIds.map(id => assertSafeId(id, 'syncedAccountIds[]'));
        for (const accountId of syncedAccounts) assertAccountInScope(accountId, requestedAccountIds);
        receiptRedemptions = normalizedReceipts;
        for (const accountId of syncedAccounts) {
          receiptSyncByAccount.set(accountId, syncedAt);
        }
        receiptProviderStatus = Object.freeze({
          state: CAPABILITY_STATE.SUPPORTED,
          syncedAt,
          isFresh: isFreshTimestamp(syncedAt, currentTime, freshnessWindowMs)
        });
      } catch (error) {
        receiptProviderStatus = Object.freeze({
          state: error?.code === 'TIMEOUT' ? 'timeout' : 'error',
          error: error?.code === 'TIMEOUT' ? 'Provider request timed out' : 'Receipt provider unavailable'
        });
      }
    }

    const manualRedemptions = manualEntries
      .filter(entry => entry.kind === 'redemption')
      .map(entry => normalizeRedemption(entry, EVIDENCE_SOURCES.MANUAL));
    const manualAttestations = manualEntries.filter(entry => entry.kind === 'confirm_unused');

    const mergedRedemptions = mergeRedemptions(
      [...manualRedemptions, ...receiptRedemptions, ...directRedemptions]
        .filter(order => order.redeemedAt <= currentTime)
    );
    const allocatedByEntitlement = allocateRedemptionsToEntitlements({
      entitlements,
      redemptions: mergedRedemptions,
      manualAttestations,
      directAccountStates,
      currentTime,
      freshnessWindowMs
    });
    const { orderReconciliation, unmatchedTransactions } = reconcileCards(mergedRedemptions, cardTransactions);

    const summaries = entitlements.map(entitlement => resolveEntitlementSummary({
      entitlement,
      matchingOrders: allocatedByEntitlement.get(entitlement.id),
      orderReconciliation,
      directState: directAccountStates.get(entitlement.accountId) || null,
      receiptSyncAt: receiptSyncByAccount.has(entitlement.accountId)
        ? receiptSyncByAccount.get(entitlement.accountId)
        : null,
      manualAttestations,
      currentTime,
      freshnessWindowMs
    }));

    const totals = summaries.reduce(
      (acc, summary) => {
        acc.remainingValueCents += summary.remainingValueCents;
        acc.redeemedValueCents += summary.redeemedValueCents;
        acc.expiredUnusedValueCents += summary.expiredUnusedValueCents;
        acc.fullyDiscountedOrderCount += summary.fullyDiscountedOrderCount;
        return acc;
      },
      { remainingValueCents: 0, redeemedValueCents: 0, expiredUnusedValueCents: 0, fullyDiscountedOrderCount: 0 }
    );

    return Object.freeze({
      ok: true,
      evaluatedAt: currentTime,
      capabilities: Object.freeze({
        directAccountApi: directProviderStatus,
        receiptEvidence: receiptProviderStatus,
        manualFallback: CAPABILITY_STATE.SUPPORTED,
        absentCardChargeInferenceAllowed: false
      }),
      entitlements: Object.freeze(summaries),
      totals: Object.freeze(totals),
      cardReconciliation: Object.freeze({
        matchedCount: cardTransactions.length - unmatchedTransactions.length,
        unmatchedTransactions
      })
    });
  }

  return Object.freeze({
    enabled: true,
    getCapabilities,
    recordManualFallback,
    syncAndReconcile
  });
}

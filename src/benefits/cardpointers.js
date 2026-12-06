// Unmounted and disabled by default. Provides CardPointers capability
// discovery, wallet/offer sync, deduplication preserving per-card entitlements,
// financial/receipt reconciliation, and explicitly consented redemption writes.
// Creates no Worker route, credential, migration, or live network call.

export const OFFICIAL_MCP_ENDPOINT = 'https://mcp.cardpointers.com/mcp';
export const OFFICIAL_READ_TOOLS = Object.freeze([
 'list_my_cards',
 'list_my_offers',
 'search_my_offers',
 'recommend_card',
 'list_profiles'
]);
export const DEFAULT_STALE_AFTER_SECONDS = 86400;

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

export const SOURCE_STATE = Object.freeze({
 FRESH: 'fresh',
 STALE: 'stale',
 MANUAL: 'manual',
 UNAVAILABLE: 'unavailable',
 DISABLED: 'disabled'
});

export const WRITE_OUTCOME = Object.freeze({
 UPDATED: 'updated',
 MANUAL_REQUIRED: 'manual_required',
 DENIED: 'denied',
 FAILED: 'failed',
 DISABLED: 'disabled',
 CONFLICT: 'conflict'
});

const ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const LAST4_PATTERN = /^\d{4}$/;
const PAN_PATTERN = /(?:\d[\s-]?){13,19}/;
const PERIOD_KEY_PATTERN = /^\d{4}-\d{2}(?:-\d{2})?$/;
const VALID_CARD_STATUSES = new Set(['approved', 'applied', 'denied', 'closed', 'unknown']);
const VALID_OFFER_STATUSES = new Set(['active', 'redeemed', 'snoozed', 'expired', 'unknown']);
const VALID_TARGET_STATUSES = new Set(['redeemed', 'active']);

const defaultNow = () => Math.floor(Date.now() / 1000);

function deepFreeze(value) {
 if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
 Object.freeze(value);
 for (const key of Object.keys(value)) deepFreeze(value[key]);
 return value;
}

function cleanText(value, maxLength = 200) {
 if (typeof value !== 'string') return '';
 const trimmed = value.trim().replace(/\s+/g, ' ');
 return trimmed.length > maxLength ? '' : trimmed;
}

function firstText(record, fields, maxLength = 200) {
 if (!record || typeof record !== 'object') return '';
 for (const field of fields) {
  const val = record[field];
  if (val === null || val === undefined) continue;
  const cleaned = cleanText(typeof val === 'string' ? val : String(val), maxLength);
  if (cleaned) return cleaned;
 }
 return '';
}

function firstTimestamp(record, fields) {
 if (!record || typeof record !== 'object') return null;
 for (const field of fields) {
  const ts = toTimestampSeconds(record[field]);
  if (ts !== null) return ts;
 }
 return null;
}

function firstNonNegNumber(record, fields, fallback) {
 for (const field of fields) {
  const value = record?.[field];
  if (value !== undefined && value !== null && Number.isFinite(Number(value))) {
   return Math.max(0, Number(value));
  }
 }
 return fallback;
}

function normalizeToken(value) {
 return cleanText(value).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function hasPanLikeDigits(value) {
 return typeof value === 'string' && PAN_PATTERN.test(value);
}

function toTimestampSeconds(value) {
 if (typeof value === 'number') {
  if (!Number.isFinite(value) || value < 0) return null;
  return value > 1e11 ? Math.floor(value / 1000) : Math.floor(value);
 }
 if (typeof value === 'string' && value) {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
 }
 return null;
}

function toCents(record, centsField, dollarsField) {
 if (record && typeof record[centsField] === 'number' && Number.isFinite(record[centsField]) && record[centsField] >= 0) {
  return Math.round(record[centsField]);
 }
 if (record && typeof record[dollarsField] === 'number' && Number.isFinite(record[dollarsField]) && record[dollarsField] >= 0) {
  return Math.round(record[dollarsField] * 100);
 }
 return 0;
}

function normalizeLast4(value) {
 if (value === null || value === undefined || value === '') return '';
 const text = String(value).trim();
 if (hasPanLikeDigits(text)) return null;
 return LAST4_PATTERN.test(text) ? text : '';
}

function derivePeriodKey(record) {
 const explicit = firstText(record, ['periodKey'], 16);
 if (PERIOD_KEY_PATTERN.test(explicit)) return explicit;
 const cadence = normalizeToken(firstText(record, ['cadence'], 32));
 const dateSource = firstText(record, ['periodStart', 'expiration', 'postedAt', 'observedAt'], 40);
 const match = /^(\d{4}-\d{2})(?:-\d{2})?/.exec(dateSource);
 if (!match) return '';
 return cadence === 'monthly' ? match[1] : match[0];
}

function canonicalHttpsEndpoint(value) {
 try {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
   throw Error('Invalid endpoint');
  }
  return url.toString();
 } catch {
  throw Error('Invalid CardPointers MCP endpoint configuration');
 }
}

export function evaluateSourceFreshness({
 fetchedAt = null,
 now = defaultNow,
 staleAfterSeconds = DEFAULT_STALE_AFTER_SECONDS,
 mode = 'live',
 available = true,
 authoritative = false,
 reason = null
} = {}) {
 if (mode === 'disabled') {
  return deepFreeze({
   status: SOURCE_STATE.DISABLED,
   mode,
   authoritative: false,
   fetchedAt: null,
   ageSeconds: null,
   staleAfterSeconds,
   stale: true,
   reason: reason || 'integration_disabled'
  });
 }
 if (!available) {
  return deepFreeze({
   status: SOURCE_STATE.UNAVAILABLE,
   mode,
   authoritative: false,
   fetchedAt: null,
   ageSeconds: null,
   staleAfterSeconds,
   stale: true,
   reason: reason || 'source_unavailable'
  });
 }
 const fetchedSec = toTimestampSeconds(fetchedAt);
 const currentSec = toTimestampSeconds(typeof now === 'function' ? now() : now);
 if (fetchedSec === null || currentSec === null) {
  return deepFreeze({
   status: SOURCE_STATE.UNAVAILABLE,
   mode,
   authoritative: false,
   fetchedAt: null,
   ageSeconds: null,
   staleAfterSeconds,
   stale: true,
   reason: reason || 'missing_timestamp'
  });
 }
 const ageSeconds = Math.max(0, currentSec - fetchedSec);
 const stale = ageSeconds > staleAfterSeconds;
 const status = stale
  ? SOURCE_STATE.STALE
  : (mode === 'manual_snapshot' ? SOURCE_STATE.MANUAL : SOURCE_STATE.FRESH);
 return deepFreeze({
  status,
  mode,
  authoritative: Boolean(authoritative && !stale),
  fetchedAt: new Date(fetchedSec * 1000).toISOString(),
  ageSeconds,
  staleAfterSeconds,
  stale,
  reason: stale ? (reason || 'source_stale') : reason
 });
}

export function normalizeAccountIdentity(card) {
 if (!card || typeof card !== 'object') return null;
 const rawAccountId = firstText(card, ['accountId', 'stableAccountId'], 128);
 const rawIssuer = firstText(card, ['issuer', 'bank'], 80);
 const rawCardName = firstText(card, ['cardName', 'card', 'product'], 120);
 const rawProfile = firstText(card, ['profileId', 'profile'], 64) || 'p1';
 const last4 = normalizeLast4(card.last4);
 const openedDate = firstText(card, ['openedDate', 'approvalDate'], 32);

 // Never accept or persist full payment card numbers.
 if (last4 === null || hasPanLikeDigits(rawAccountId) || hasPanLikeDigits(rawCardName)) {
  return null;
 }

 const profileId = normalizeToken(rawProfile) || 'p1';
 const issuer = normalizeToken(rawIssuer);
 const cardName = normalizeToken(rawCardName);

 if (rawAccountId) {
  const normalizedId = rawAccountId.toLowerCase();
  if (!ID_PATTERN.test(normalizedId)) return null;
  return deepFreeze({
   stableAccountId: `acct:${normalizedId}`,
   profileId,
   issuer: rawIssuer || 'Unknown',
   cardName: rawCardName || 'Unknown Card',
   last4
  });
 }

 if (!issuer && !cardName) return null;
 const discriminator = last4 || normalizeToken(openedDate) || 'primary';
 const slug = [profileId, issuer || 'unknown', cardName || 'unknown', discriminator]
  .map(part => part.replace(/\s+/g, '-'))
  .join(':');

 return deepFreeze({
  stableAccountId: `card:${slug}`,
  profileId,
  issuer: rawIssuer || 'Unknown',
  cardName: rawCardName || 'Unknown Card',
  last4
 });
}

export function normalizePromotionKey(offer) {
 if (!offer || typeof offer !== 'object') return null;
 const merchant = normalizeToken(firstText(offer, ['merchant', 'program'], 120));
 const title = normalizeToken(firstText(offer, ['title', 'benefit'], 160));
 if (!merchant && !title) return null;
 const offerType = normalizeToken(firstText(offer, ['offerType', 'type'], 40)) || 'standard';
 const cadence = normalizeToken(firstText(offer, ['cadence'], 40)) || 'one_time';
 const periodKey = derivePeriodKey(offer) || 'open';
 const valueCents = toCents(offer, 'valueCents', 'value');
 const minSpendCents = toCents(offer, 'minSpendCents', 'minSpend');
 const subject = (merchant || title).replace(/\s+/g, '-');
 const label = (title || merchant).replace(/\s+/g, '-');
 return `promo:${subject}:${label}:${offerType}:${cadence}:${periodKey}:${valueCents}:${minSpendCents}`;
}

export function deduplicateCards(rawCards = []) {
 if (!Array.isArray(rawCards)) {
  return deepFreeze({ cards: [], duplicateCount: 0, droppedInvalidCount: 0 });
 }
 const byAccount = new Map();
 let duplicateCount = 0;
 let droppedInvalidCount = 0;

 for (const raw of rawCards) {
  const identity = normalizeAccountIdentity(raw);
  if (!identity) {
   droppedInvalidCount++;
   continue;
  }
  const sourceId = firstText(raw, ['id', 'cardId'], 128);
  const rawStatus = normalizeToken(firstText(raw, ['status'], 40) || 'approved');
  const status = VALID_CARD_STATUSES.has(rawStatus) ? rawStatus : 'unknown';
  const syncedAt = firstTimestamp(raw, ['syncedAt', 'updatedAt', 'addedDate', 'added_date']);
  const annualFeeCents = toCents(raw, 'annualFeeCents', 'annual_fee');
  const openedDate = firstText(raw, ['openedDate', 'approvalDate', 'approval_date'], 32) || null;
  const existing = byAccount.get(identity.stableAccountId);

  if (!existing) {
   byAccount.set(identity.stableAccountId, {
    stableAccountId: identity.stableAccountId,
    profileId: identity.profileId,
    issuer: identity.issuer,
    cardName: identity.cardName,
    last4: identity.last4,
    status,
    annualFeeCents,
    openedDate,
    syncedAt,
    sourceIds: sourceId ? [sourceId] : []
   });
   continue;
  }

  duplicateCount++;
  if (sourceId && !existing.sourceIds.includes(sourceId)) {
   existing.sourceIds.push(sourceId);
  }
  const isFresher = syncedAt !== null && (existing.syncedAt === null || syncedAt >= existing.syncedAt);
  if (isFresher) {
   existing.syncedAt = syncedAt;
   if (status !== 'unknown') existing.status = status;
   if (annualFeeCents > 0) existing.annualFeeCents = annualFeeCents;
  }
  if (!existing.last4 && identity.last4) existing.last4 = identity.last4;
  if (!existing.openedDate && openedDate) existing.openedDate = openedDate;
 }

 const cards = [...byAccount.values()]
  .sort((a, b) => a.stableAccountId.localeCompare(b.stableAccountId))
  .map(card => ({
   ...card,
   syncedAt: card.syncedAt !== null ? new Date(card.syncedAt * 1000).toISOString() : null,
   sourceIds: [...card.sourceIds].sort()
  }));

 return deepFreeze({ cards, duplicateCount, droppedInvalidCount });
}

function resolveOfferCardIdentity(offer, cardsBySourceId, cardsByAccountId, uniqueCardByDescriptor) {
 if (typeof offer.stableAccountId === 'string' && cardsByAccountId.has(offer.stableAccountId)) {
  return cardsByAccountId.get(offer.stableAccountId);
 }
 const directAccountId = firstText(offer, ['accountId'], 128);
 if (directAccountId && !hasPanLikeDigits(directAccountId)) {
  const key = `acct:${directAccountId.toLowerCase()}`;
  if (cardsByAccountId.has(key)) return cardsByAccountId.get(key);
 }
 const refCardId = firstText(offer, ['cardId'], 128);
 if (refCardId && cardsBySourceId.has(refCardId)) {
  return cardsBySourceId.get(refCardId);
 }
 const hasExplicitDiscriminator = Boolean(directAccountId || normalizeLast4(offer.last4) || firstText(offer, ['openedDate'], 32));
 if (!hasExplicitDiscriminator) {
  const profile = normalizeToken(firstText(offer, ['profileId', 'profile'], 64) || 'p1') || 'p1';
  const issuer = normalizeToken(firstText(offer, ['issuer', 'bank'], 80));
  const cardName = normalizeToken(firstText(offer, ['cardName', 'card'], 120));
  const matched = uniqueCardByDescriptor.get(`${profile}:${issuer}:${cardName}`);
  if (matched) return matched;
 }
 return normalizeAccountIdentity(offer);
}

function normalizeOfferStatus(offer) {
 const raw = normalizeToken(firstText(offer, ['status'], 40));
 if (VALID_OFFER_STATUSES.has(raw)) return raw;
 if (firstText(offer, ['redeemedDate', 'redeemed_date'], 40)) return 'redeemed';
 const used = firstNonNegNumber(offer, ['totalUsed', 'total_used'], 0);
 const available = firstNonNegNumber(offer, ['totalAvailable', 'total_available'], 0);
 return available > 0 && used >= available ? 'redeemed' : 'active';
}

export function deduplicateOffers(rawOffers = [], cards = []) {
 if (!Array.isArray(rawOffers)) {
  return deepFreeze({ entitlements: [], promotionGroups: [], duplicateCount: 0, droppedInvalidCount: 0 });
 }
 const cardsByAccountId = new Map();
 const cardsBySourceId = new Map();
 const descriptorCounts = new Map();
 const descriptorFirst = new Map();
 for (const card of cards) {
  if (!card?.stableAccountId) continue;
  cardsByAccountId.set(card.stableAccountId, card);
  for (const sid of card.sourceIds || []) {
   cardsBySourceId.set(sid, card);
  }
  const descriptor = `${card.profileId}:${normalizeToken(card.issuer)}:${normalizeToken(card.cardName)}`;
  descriptorCounts.set(descriptor, (descriptorCounts.get(descriptor) || 0) + 1);
  if (!descriptorFirst.has(descriptor)) descriptorFirst.set(descriptor, card);
 }
 const uniqueCardByDescriptor = new Map();
 for (const [descriptor, count] of descriptorCounts) {
  if (count === 1) uniqueCardByDescriptor.set(descriptor, descriptorFirst.get(descriptor));
 }

 const byEntitlement = new Map();
 let duplicateCount = 0;
 let droppedInvalidCount = 0;

 for (const raw of rawOffers) {
  if (!raw || typeof raw !== 'object') {
   droppedInvalidCount++;
   continue;
  }
  const account = resolveOfferCardIdentity(raw, cardsBySourceId, cardsByAccountId, uniqueCardByDescriptor);
  const promotionKey = normalizePromotionKey(raw);
  if (!account || !promotionKey) {
   droppedInvalidCount++;
   continue;
  }

  const entitlementId = `${account.stableAccountId}::${promotionKey}`;
  const sourceOfferId = firstText(raw, ['id', 'offerId'], 128);
  const valueCents = toCents(raw, 'valueCents', 'value');
  const minSpendCents = toCents(raw, 'minSpendCents', 'minSpend');
  const cardPointersStatus = normalizeOfferStatus(raw);
  const syncedAt = firstTimestamp(raw, ['syncedAt', 'updatedAt', 'addedDate', 'added_date']);
  const redeemedDate = firstText(raw, ['redeemedDate', 'redeemed_date'], 40) || null;
  const expiration = firstText(raw, ['expiration', 'expiresAt'], 40) || null;
  const periodKey = derivePeriodKey(raw) || null;
  const merchant = firstText(raw, ['merchant', 'program', 'title'], 120);
  const title = firstText(raw, ['title', 'benefit'], 160) || merchant;
  const cadence = normalizeToken(firstText(raw, ['cadence'], 40)) || 'one_time';
  const totalUsed = firstNonNegNumber(raw, ['totalUsed', 'total_used'], 0);
  const totalAvailable = firstNonNegNumber(raw, ['totalAvailable', 'total_available'], 1);

  const existing = byEntitlement.get(entitlementId);
  if (!existing) {
   byEntitlement.set(entitlementId, {
    entitlementId,
    stableAccountId: account.stableAccountId,
    profileId: account.profileId,
    issuer: account.issuer,
    cardName: account.cardName,
    last4: account.last4 || '',
    promotionKey,
    merchant,
    title,
    cadence,
    periodKey,
    expiration,
    valueCents,
    minSpendCents,
    cardPointersStatus,
    totalUsed,
    totalAvailable,
    redeemedDate,
    syncedAt,
    sourceOfferIds: sourceOfferId ? [sourceOfferId] : []
   });
   continue;
  }

  duplicateCount++;
  if (sourceOfferId && !existing.sourceOfferIds.includes(sourceOfferId)) {
   existing.sourceOfferIds.push(sourceOfferId);
  }
  const isFresher = syncedAt !== null && (existing.syncedAt === null || syncedAt >= existing.syncedAt);
  if (isFresher) {
   existing.syncedAt = syncedAt;
   existing.cardPointersStatus = cardPointersStatus;
   existing.totalUsed = Math.max(existing.totalUsed, totalUsed);
   existing.totalAvailable = Math.max(existing.totalAvailable, totalAvailable);
   if (redeemedDate) existing.redeemedDate = redeemedDate;
   if (expiration) existing.expiration = expiration;
  }
 }

 const entitlements = [...byEntitlement.values()]
  .sort((a, b) => a.entitlementId.localeCompare(b.entitlementId))
  .map(item => ({
   ...item,
   syncedAt: item.syncedAt !== null ? new Date(item.syncedAt * 1000).toISOString() : null,
   sourceOfferIds: [...item.sourceOfferIds].sort()
  }));

 const groupMap = new Map();
 for (const ent of entitlements) {
  let group = groupMap.get(ent.promotionKey);
  if (!group) {
   group = {
    promotionKey: ent.promotionKey,
    merchant: ent.merchant,
    title: ent.title,
    cadence: ent.cadence,
    periodKey: ent.periodKey,
    eligibleAccountCount: 0,
    totalEntitlementCents: 0,
    entitlementIds: []
   };
   groupMap.set(ent.promotionKey, group);
  }
  group.eligibleAccountCount += 1;
  group.totalEntitlementCents += ent.valueCents;
  group.entitlementIds.push(ent.entitlementId);
 }

 const promotionGroups = [...groupMap.values()].sort((a, b) => a.promotionKey.localeCompare(b.promotionKey));
 return deepFreeze({ entitlements, promotionGroups, duplicateCount, droppedInvalidCount });
}

function evidenceMatchesAccount(record, entitlement) {
 if (record.entitlementId && record.entitlementId === entitlement.entitlementId) return true;
 if (record.stableAccountId) return record.stableAccountId === entitlement.stableAccountId;
 if (record.accountId) return `acct:${String(record.accountId).trim().toLowerCase()}` === entitlement.stableAccountId;
 const recordLast4 = normalizeLast4(record.last4);
 const recordIssuer = normalizeToken(firstText(record, ['issuer', 'bank'], 80));
 if (recordLast4 && entitlement.last4 && recordLast4 === entitlement.last4) {
  return !recordIssuer || recordIssuer === normalizeToken(entitlement.issuer);
 }
 return false;
}

function evidenceMatchesMerchant(record, entitlement) {
 if (record.entitlementId === entitlement.entitlementId || record.promotionKey === entitlement.promotionKey) return true;
 const recMerchant = normalizeToken(firstText(record, ['merchant', 'program', 'description'], 160));
 if (!recMerchant) return false;
 const entMerchant = normalizeToken(entitlement.merchant);
 const entTitle = normalizeToken(entitlement.title);
 return [entMerchant, entTitle].some(term => term && (recMerchant.includes(term) || term.includes(recMerchant)));
}

function evidenceMatchesPeriod(record, entitlement) {
 const entPeriod = entitlement.periodKey;
 const recPeriod = derivePeriodKey(record);
 if (entPeriod && recPeriod) {
  if (entPeriod.length === 7) return recPeriod.startsWith(entPeriod);
  return recPeriod === entPeriod;
 }
 return true;
}

function isEntitlementExpired(entitlement, nowSeconds) {
 if (entitlement.cardPointersStatus === 'expired') return true;
 if (!entitlement.expiration || nowSeconds === null) return false;
 const expText = entitlement.expiration.trim();
 const expSeconds = /^\d{4}-\d{2}-\d{2}$/.test(expText)
  ? toTimestampSeconds(`${expText}T23:59:59Z`)
  : toTimestampSeconds(expText);
 return expSeconds !== null && expSeconds < nowSeconds;
}

export function reconcileEntitlements({
 entitlements = [],
 financialEvidence = [],
 receiptEvidence = [],
 cardPointersFreshness,
 financialFreshness,
 now = defaultNow
} = {}) {
 const nowSeconds = toTimestampSeconds(typeof now === 'function' ? now() : now);
 const cpFreshness = cardPointersFreshness || evaluateSourceFreshness({ available: false, reason: 'missing_cardpointers_freshness' });
 const finFreshness = financialFreshness || evaluateSourceFreshness({ available: false, reason: 'financial_source_unavailable' });

 const consumedCreditIds = new Set();
 const reconciled = [];

 for (const ent of entitlements) {
  const evidence = [];
  const expired = isEntitlementExpired(ent, nowSeconds);

  const matchingCredits = [];
  const matchingCharges = [];

  for (const item of financialEvidence) {
   if (!item || typeof item !== 'object') continue;
   if (!evidenceMatchesAccount(item, ent) || !evidenceMatchesMerchant(item, ent) || !evidenceMatchesPeriod(item, ent)) {
    continue;
   }
   const itemStatus = normalizeToken(firstText(item, ['status'], 32) || 'posted');
   const itemType = normalizeToken(firstText(item, ['type'], 40));
   const amountCents = toCents(item, 'amountCents', 'amount');
   const evidenceId = firstText(item, ['id', 'evidenceId'], 128);
   const observedAt = firstText(item, ['postedAt', 'observedAt'], 40) || null;

   if (itemStatus === 'reversed' || itemStatus === 'void') {
    evidence.push({
     source: 'financial',
     kind: `${itemType || 'transaction'}_reversed`,
     verified: false,
     observedAt,
     amountCents,
     summary: 'Reversed financial entry excluded from verified redemption'
    });
    continue;
   }

   const isCredit = itemType === 'statement credit' || itemType === 'reimbursement' || itemType === 'credit' || item.isReimbursement === true;
   if (isCredit) {
    if (evidenceId && consumedCreditIds.has(evidenceId)) continue;
    matchingCredits.push({ itemStatus, amountCents, evidenceId, observedAt });
   } else {
    matchingCharges.push({ itemStatus, amountCents, observedAt });
   }
  }

  const matchingReceipts = [];
  for (const rec of receiptEvidence) {
   if (!rec || typeof rec !== 'object') continue;
   if (!evidenceMatchesMerchant(rec, ent) || !evidenceMatchesPeriod(rec, ent)) continue;
   // Receipts may omit card account info; if present, it must match this card.
   if ((rec.stableAccountId || rec.accountId || rec.last4) && !evidenceMatchesAccount(rec, ent)) continue;
   matchingReceipts.push(rec);
  }

  let postedCreditCents = 0;
  for (const credit of matchingCredits) {
   if (credit.itemStatus === 'posted') {
    postedCreditCents += credit.amountCents;
    if (credit.evidenceId) consumedCreditIds.add(credit.evidenceId);
    evidence.push({
     source: 'financial',
     kind: 'posted_statement_credit',
     verified: true,
     observedAt: credit.observedAt,
     amountCents: credit.amountCents,
     summary: 'Authoritative posted statement credit/reimbursement'
    });
   } else {
    evidence.push({
     source: 'financial',
     kind: 'pending_statement_credit',
     verified: false,
     observedAt: credit.observedAt,
     amountCents: credit.amountCents,
     summary: 'Pending statement credit not yet posted'
    });
   }
  }

  for (const charge of matchingCharges) {
   evidence.push({
    source: 'financial',
    kind: charge.itemStatus === 'posted' ? 'posted_charge' : 'pending_charge',
    verified: charge.itemStatus === 'posted',
    observedAt: charge.observedAt,
    amountCents: charge.amountCents,
    summary: charge.itemStatus === 'posted'
     ? 'Posted merchant charge matched to card account'
     : 'Pending merchant charge matched to card account'
   });
  }

  for (const rec of matchingReceipts) {
   evidence.push({
    source: 'receipt',
    kind: 'email_receipt',
    verified: false,
    observedAt: firstText(rec, ['observedAt'], 40) || null,
    amountCents: toCents(rec, 'amountCents', 'amount'),
    summary: 'Supplementary merchant receipt evidence'
   });
  }

  const cpSourceValid = cpFreshness.status === SOURCE_STATE.FRESH || cpFreshness.status === SOURCE_STATE.MANUAL;
  const finAuthoritative = finFreshness.status === SOURCE_STATE.FRESH && finFreshness.authoritative === true;
  const entitlementAmountCents = ent.valueCents;

  let status;
  let confidence;
  let redeemedAmountCents = 0;
  let remainingAmountCents = expired ? 0 : entitlementAmountCents;
  let partiallyRedeemed = false;
  let drift = 'none';
  let recommendedAction = 'none';

  const fullyReimbursed = postedCreditCents > 0 && (entitlementAmountCents === 0 || postedCreditCents >= entitlementAmountCents);

  if (fullyReimbursed) {
   status = RECONCILIATION_STATUS.VERIFIED_REDEEMED;
   confidence = CONFIDENCE_LEVEL.HIGH;
   redeemedAmountCents = entitlementAmountCents > 0 ? entitlementAmountCents : postedCreditCents;
   remainingAmountCents = 0;
   if (ent.cardPointersStatus !== 'redeemed') {
    drift = 'reimbursed_but_marked_unused';
    recommendedAction = 'mark_redeemed_in_cardpointers';
   }
  } else if (postedCreditCents > 0) {
   partiallyRedeemed = true;
   redeemedAmountCents = postedCreditCents;
   remainingAmountCents = expired ? 0 : Math.max(0, entitlementAmountCents - postedCreditCents);
   if (finAuthoritative && cpSourceValid) {
    status = RECONCILIATION_STATUS.VERIFIED_UNUSED;
    confidence = CONFIDENCE_LEVEL.HIGH;
   } else if (cpSourceValid) {
    status = RECONCILIATION_STATUS.LIKELY_UNUSED;
    confidence = CONFIDENCE_LEVEL.MEDIUM;
   } else {
    status = RECONCILIATION_STATUS.UNVERIFIED;
    confidence = CONFIDENCE_LEVEL.LOW;
   }
  } else if (matchingCharges.length > 0 || matchingCredits.length > 0 || matchingReceipts.length > 0) {
   // Charge, pending credit, or receipt exists without a posted reimbursement yet.
   status = RECONCILIATION_STATUS.UNVERIFIED;
   confidence = CONFIDENCE_LEVEL.LOW;
   remainingAmountCents = expired ? 0 : entitlementAmountCents;
   drift = 'pending_reimbursement_confirmation';
  } else if (ent.cardPointersStatus === 'redeemed') {
   status = RECONCILIATION_STATUS.UNVERIFIED;
   confidence = CONFIDENCE_LEVEL.LOW;
   remainingAmountCents = 0;
   drift = 'marked_redeemed_without_financial_evidence';
  } else if (!cpSourceValid) {
   status = RECONCILIATION_STATUS.UNVERIFIED;
   confidence = cpFreshness.status === SOURCE_STATE.STALE ? CONFIDENCE_LEVEL.LOW : CONFIDENCE_LEVEL.NONE;
   remainingAmountCents = expired ? 0 : entitlementAmountCents;
  } else if (finAuthoritative) {
   status = RECONCILIATION_STATUS.VERIFIED_UNUSED;
   confidence = CONFIDENCE_LEVEL.HIGH;
   remainingAmountCents = expired ? 0 : entitlementAmountCents;
  } else if (expired) {
   status = RECONCILIATION_STATUS.UNVERIFIED;
   confidence = CONFIDENCE_LEVEL.LOW;
   remainingAmountCents = 0;
  } else {
   status = RECONCILIATION_STATUS.LIKELY_UNUSED;
   confidence = CONFIDENCE_LEVEL.MEDIUM;
   remainingAmountCents = entitlementAmountCents;
  }

  evidence.push({
   source: 'cardpointers',
   kind: `cardpointers_status_${ent.cardPointersStatus}`,
   verified: false,
   observedAt: ent.syncedAt || cpFreshness.fetchedAt,
   amountCents: entitlementAmountCents,
   summary: `CardPointers reported status "${ent.cardPointersStatus}" (${cpFreshness.status})`
  });

  reconciled.push({
   entitlementId: ent.entitlementId,
   stableAccountId: ent.stableAccountId,
   profileId: ent.profileId,
   issuer: ent.issuer,
   cardName: ent.cardName,
   last4: ent.last4,
   promotionKey: ent.promotionKey,
   merchant: ent.merchant,
   title: ent.title,
   cadence: ent.cadence,
   periodKey: ent.periodKey,
   expiration: ent.expiration,
   expired,
   status,
   confidence,
   cardPointersStatus: ent.cardPointersStatus,
   entitlementAmountCents,
   redeemedAmountCents,
   remainingAmountCents,
   partiallyRedeemed,
   drift,
   recommendedAction,
   evidence,
   sourceFreshness: {
    cardpointers: cpFreshness,
    financial: finFreshness
   }
  });
 }

 const totals = {
  entitlementCount: reconciled.length,
  verifiedRedeemedCount: 0,
  verifiedUnusedCount: 0,
  likelyUnusedCount: 0,
  unverifiedCount: 0,
  driftCount: 0,
  totalEntitlementCents: 0,
  totalRedeemedCents: 0,
  totalRemainingCents: 0
 };

 for (const item of reconciled) {
  if (item.status === RECONCILIATION_STATUS.VERIFIED_REDEEMED) totals.verifiedRedeemedCount++;
  else if (item.status === RECONCILIATION_STATUS.VERIFIED_UNUSED) totals.verifiedUnusedCount++;
  else if (item.status === RECONCILIATION_STATUS.LIKELY_UNUSED) totals.likelyUnusedCount++;
  else totals.unverifiedCount++;
  if (item.drift !== 'none') totals.driftCount++;
  totals.totalEntitlementCents += item.entitlementAmountCents;
  totals.totalRedeemedCents += item.redeemedAmountCents;
  totals.totalRemainingCents += item.remainingAmountCents;
 }

 return deepFreeze({
  entitlements: reconciled,
  totals,
  freshness: {
   cardpointers: cpFreshness,
   financial: finFreshness
  }
 });
}

function buildManualFallback(reason, entitlement = null) {
 const target = entitlement
  ? `${firstText(entitlement, ['title', 'merchant', 'entitlementId'])} on ${firstText(entitlement, ['cardName', 'stableAccountId'])}`
  : 'your CardPointers wallet and offers';
 return deepFreeze({
  required: true,
  reason,
  steps: [
   `Open CardPointers (app, web, or browser extension) and review ${target}.`,
   'Manually update redemption status or export a fresh JSON snapshot for offline reconciliation.'
  ]
 });
}

export function createCardPointersMcpAdapter({
 endpoint = OFFICIAL_MCP_ENDPOINT,
 getAccessToken,
 fetchImpl = globalThis.fetch,
 writeToolName = null,
 timeoutMs = 10000,
 now = defaultNow
} = {}) {
 const canonicalEndpoint = canonicalHttpsEndpoint(endpoint);
 if (typeof getAccessToken !== 'function') throw Error('Invalid CardPointers MCP adapter configuration: getAccessToken required');
 if (typeof fetchImpl !== 'function') throw Error('Invalid CardPointers MCP adapter configuration: fetchImpl required');
 if (writeToolName !== null && (typeof writeToolName !== 'string' || !ID_PATTERN.test(writeToolName))) {
  throw Error('Invalid CardPointers MCP adapter configuration: invalid writeToolName');
 }
 if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) {
  throw Error('Invalid CardPointers MCP adapter configuration: invalid timeoutMs');
 }

 async function rpc(method, params = {}, signal) {
  const token = await getAccessToken();
  if (typeof token !== 'string' || !token.trim()) {
   return { ok: false, reason: 'missing_credentials', entitlementRequired: false };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(Error('timeout')), timeoutMs);
  const onAbort = () => controller.abort(signal.reason || Error('aborted'));
  if (signal) {
   if (signal.aborted) {
    clearTimeout(timer);
    return { ok: false, reason: 'aborted', entitlementRequired: false };
   }
   signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
   const response = await fetchImpl(canonicalEndpoint, {
    method: 'POST',
    headers: {
     'content-type': 'application/json',
     authorization: `Bearer ${token.trim()}`
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: controller.signal
   });
   if (response.status === 401 || response.status === 403) {
    return { ok: false, reason: 'authentication_failed', statusCode: response.status, entitlementRequired: false };
   }
   if (!response.ok) {
    return { ok: false, reason: 'provider_http_error', statusCode: response.status, entitlementRequired: false };
   }
   let payload;
   try {
    payload = await response.json();
   } catch {
    return { ok: false, reason: 'invalid_provider_response', entitlementRequired: false };
   }
   if (payload?.error) {
    const code = Number(payload.error.code);
    if (code === -32001) {
     return { ok: false, reason: 'subscription_required', errorCode: code, entitlementRequired: true };
    }
    return { ok: false, reason: 'provider_rpc_error', errorCode: Number.isFinite(code) ? code : null, entitlementRequired: false };
   }
   return { ok: true, result: payload?.result };
  } catch {
   if (signal?.aborted) {
    return { ok: false, reason: 'aborted', entitlementRequired: false };
   }
   return { ok: false, reason: controller.signal.aborted ? 'timeout' : 'network_error', entitlementRequired: false };
  } finally {
   clearTimeout(timer);
   if (signal) signal.removeEventListener('abort', onAbort);
  }
}

 function parseToolResult(result) {
  if (result?.structuredContent && typeof result.structuredContent === 'object') {
   return result.structuredContent;
  }
  const text = result?.content?.[0]?.text;
  if (typeof text !== 'string') return null;
  try {
   return JSON.parse(text);
  } catch {
   return null;
  }
 }

 return Object.freeze({
  mode: 'live',
  async discoverCapabilities({ signal } = {}) {
   const res = await rpc('tools/list', {}, signal);
   if (!res.ok) {
    return deepFreeze({
     available: false,
     mode: 'live',
     readSupported: false,
     writeSupported: false,
     readTools: [],
     writeTools: [],
     entitlementRequired: Boolean(res.entitlementRequired),
     reason: res.reason
    });
   }
   const tools = Array.isArray(res.result?.tools) ? res.result.tools : [];
   const names = new Set(tools.map(t => cleanText(t?.name || '', 128)).filter(Boolean));
   const readTools = OFFICIAL_READ_TOOLS.filter(name => names.has(name));
   const writeTools = writeToolName && names.has(writeToolName) ? [writeToolName] : [];
   const readSupported = names.has('list_my_cards') && names.has('list_my_offers');
   return deepFreeze({
    available: true,
    mode: 'live',
    readSupported,
    writeSupported: writeTools.length > 0,
    readTools,
    writeTools,
    entitlementRequired: false,
    reason: writeTools.length > 0 ? null : 'no_official_write_tool'
   });
  },
  async fetchWalletAndOffers({ profile = 'all', offerStatus = 'all', signal } = {}) {
   const cardArgs = { status: 'all', ...(profile ? { profile } : {}) };
   const offerArgs = { status: offerStatus, ...(profile ? { profile } : {}) };
   const [cardsRes, offersRes] = await Promise.all([
    rpc('tools/call', { name: 'list_my_cards', arguments: cardArgs }, signal),
    rpc('tools/call', { name: 'list_my_offers', arguments: offerArgs }, signal)
   ]);
   if (!cardsRes.ok) {
    return deepFreeze({ ok: false, source: 'cardpointers_mcp', reason: cardsRes.reason, entitlementRequired: Boolean(cardsRes.entitlementRequired), cards: [], offers: [], fetchedAt: null });
   }
   if (!offersRes.ok) {
    return deepFreeze({ ok: false, source: 'cardpointers_mcp', reason: offersRes.reason, entitlementRequired: Boolean(offersRes.entitlementRequired), cards: [], offers: [], fetchedAt: null });
   }
   const cardsPayload = parseToolResult(cardsRes.result);
   const offersPayload = parseToolResult(offersRes.result);
   if (!Array.isArray(cardsPayload?.cards) || !Array.isArray(offersPayload?.offers)) {
    return deepFreeze({ ok: false, source: 'cardpointers_mcp', reason: 'invalid_provider_response', entitlementRequired: false, cards: [], offers: [], fetchedAt: null });
   }
   const fetchedSec = toTimestampSeconds(now());
   return deepFreeze({
    ok: true,
    source: 'cardpointers_mcp',
    reason: null,
    entitlementRequired: false,
    cards: cardsPayload.cards,
    offers: offersPayload.offers,
    fetchedAt: fetchedSec !== null ? new Date(fetchedSec * 1000).toISOString() : null
   });
  },
  async updateRedemption({ entitlementId, offerId, stableAccountId, targetStatus, idempotencyKey, signal } = {}) {
   if (!writeToolName) {
    return deepFreeze({ ok: false, outcome: WRITE_OUTCOME.MANUAL_REQUIRED, reason: 'no_official_write_tool' });
   }
   const caps = await this.discoverCapabilities({ signal });
   if (!caps.available || !caps.writeSupported) {
    return deepFreeze({ ok: false, outcome: WRITE_OUTCOME.MANUAL_REQUIRED, reason: caps.reason || 'no_official_write_tool' });
   }
   const res = await rpc('tools/call', {
    name: writeToolName,
    arguments: { entitlementId, offerId: offerId || null, stableAccountId, status: targetStatus, idempotencyKey }
   }, signal);
   if (!res.ok) {
    return deepFreeze({ ok: false, outcome: WRITE_OUTCOME.FAILED, reason: res.reason });
   }
   const parsed = parseToolResult(res.result);
   return deepFreeze({
    ok: true,
    outcome: WRITE_OUTCOME.UPDATED,
    reason: null,
    providerReceipt: parsed?.receiptId ? String(parsed.receiptId) : idempotencyKey
   });
  }
 });
}

export function createManualCardPointersAdapter({ cards = [], offers = [], exportedAt = null } = {}) {
 if (!Array.isArray(cards) || !Array.isArray(offers)) {
  throw Error('Invalid manual CardPointers snapshot: cards and offers must be arrays');
 }
 const snapshotCards = deepFreeze(structuredClone(cards));
 const snapshotOffers = deepFreeze(structuredClone(offers));
 const exportedSec = toTimestampSeconds(exportedAt);
 const normalizedExportedAt = exportedSec !== null ? new Date(exportedSec * 1000).toISOString() : null;

 return Object.freeze({
  mode: 'manual_snapshot',
  async discoverCapabilities() {
   return deepFreeze({
    available: true,
    mode: 'manual_snapshot',
    readSupported: true,
    writeSupported: false,
    readTools: [],
    writeTools: [],
    entitlementRequired: false,
    reason: 'manual_snapshot_read_only'
   });
  },
  async fetchWalletAndOffers() {
   return deepFreeze({
    ok: true,
    source: 'manual_snapshot',
    reason: null,
    entitlementRequired: false,
    cards: snapshotCards,
    offers: snapshotOffers,
    fetchedAt: normalizedExportedAt
   });
  },
  async updateRedemption() {
   return deepFreeze({
    ok: false,
    outcome: WRITE_OUTCOME.MANUAL_REQUIRED,
    reason: 'manual_snapshot_read_only'
   });
  }
 });
}

export function createCardPointersService({
 enabled = false,
 allowWrites = false,
 adapter = null,
 verifyConsent = null,
 now = defaultNow,
 staleAfterSeconds = DEFAULT_STALE_AFTER_SECONDS,
 maxWriteReceipts = 256
} = {}) {
 if (typeof enabled !== 'boolean' || typeof allowWrites !== 'boolean') {
  throw Error('Invalid CardPointers service configuration');
 }
 if (typeof now !== 'function') {
  throw Error('Invalid CardPointers service configuration: now must be a function');
 }
 if (!Number.isSafeInteger(staleAfterSeconds) || staleAfterSeconds < 1) {
  throw Error('Invalid CardPointers service configuration: invalid staleAfterSeconds');
 }
 if (!Number.isSafeInteger(maxWriteReceipts) || maxWriteReceipts < 1) {
  throw Error('Invalid CardPointers service configuration: invalid maxWriteReceipts');
 }
 if (enabled && (!adapter || typeof adapter.discoverCapabilities !== 'function' || typeof adapter.fetchWalletAndOffers !== 'function')) {
  throw Error('Invalid CardPointers service configuration: adapter required when enabled');
 }
 if (enabled && allowWrites && typeof verifyConsent !== 'function') {
  throw Error('Invalid CardPointers service configuration: verifyConsent required when writes are allowed');
 }

 if (!enabled) {
  const disabledFreshness = evaluateSourceFreshness({ mode: 'disabled', staleAfterSeconds });
  return Object.freeze({
   async capabilities() {
    return deepFreeze({
     enabled: false,
     state: SOURCE_STATE.DISABLED,
     readSupported: false,
     writeSupported: false,
     manualFallbackRequired: true,
     reason: 'integration_disabled'
    });
   },
   async sync() {
    return deepFreeze({
     ok: false,
     enabled: false,
     state: SOURCE_STATE.DISABLED,
     freshness: disabledFreshness,
     cards: [],
     entitlements: [],
     promotionGroups: [],
     duplicateCardCount: 0,
     duplicateOfferCount: 0,
     manualFallback: buildManualFallback('integration_disabled')
    });
   },
   reconcile() {
    return deepFreeze({
     ok: false,
     enabled: false,
     state: SOURCE_STATE.DISABLED,
     entitlements: [],
     totals: {
      entitlementCount: 0,
      verifiedRedeemedCount: 0,
      verifiedUnusedCount: 0,
      likelyUnusedCount: 0,
      unverifiedCount: 0,
      driftCount: 0,
      totalEntitlementCents: 0,
      totalRedeemedCents: 0,
      totalRemainingCents: 0
     },
     freshness: {
      cardpointers: disabledFreshness,
      financial: evaluateSourceFreshness({ available: false, reason: 'integration_disabled', staleAfterSeconds })
     }
    });
   },
   async updateRedemption({ entitlement = null } = {}) {
    return deepFreeze({
     ok: false,
     outcome: WRITE_OUTCOME.DISABLED,
     reason: 'integration_disabled',
     manualFallback: buildManualFallback('integration_disabled', entitlement)
    });
   }
  });
 }

 const completedReceipts = new Map();
 const inflightWrites = new Map();

 return Object.freeze({
  async capabilities({ signal } = {}) {
   try {
    const cap = (await adapter.discoverCapabilities({ signal })) || {};
    const available = Boolean(cap.available);
    const writeSupported = Boolean(allowWrites && available && cap.writeSupported);
    return deepFreeze({
     enabled: true,
     state: !available
      ? SOURCE_STATE.UNAVAILABLE
      : (cap.mode === 'manual_snapshot' ? SOURCE_STATE.MANUAL : SOURCE_STATE.FRESH),
     mode: cap.mode || adapter.mode || 'live',
     readSupported: Boolean(available && cap.readSupported),
     writeSupported,
     entitlementRequired: Boolean(cap.entitlementRequired),
     readTools: Array.isArray(cap.readTools) ? cap.readTools : [],
     writeTools: writeSupported && Array.isArray(cap.writeTools) ? cap.writeTools : [],
     manualFallbackRequired: !available || !writeSupported,
     reason: !available
      ? (cap.reason || 'provider_unavailable')
      : (!allowWrites ? 'writes_disabled' : (cap.writeSupported ? null : (cap.reason || 'unsupported_write_capability')))
    });
   } catch {
    return deepFreeze({
     enabled: true,
     state: SOURCE_STATE.UNAVAILABLE,
     mode: adapter.mode || 'live',
     readSupported: false,
     writeSupported: false,
     entitlementRequired: false,
     readTools: [],
     writeTools: [],
     manualFallbackRequired: true,
     reason: 'capability_discovery_failed'
    });
   }
  },

  async sync({ profile = 'all', offerStatus = 'all', financialEvidence, receiptEvidence, financialFreshness, signal } = {}) {
   let fetched;
   try {
    fetched = (await adapter.fetchWalletAndOffers({ profile, offerStatus, signal })) || {};
   } catch {
    const freshness = evaluateSourceFreshness({
     available: false,
     mode: adapter.mode || 'live',
     staleAfterSeconds,
     reason: 'sync_exception'
    });
    return deepFreeze({
     ok: false,
     enabled: true,
     state: SOURCE_STATE.UNAVAILABLE,
     freshness,
     cards: [],
     entitlements: [],
     promotionGroups: [],
     duplicateCardCount: 0,
     duplicateOfferCount: 0,
     manualFallback: buildManualFallback('sync_exception')
    });
   }

   if (!fetched.ok) {
    const reason = fetched.reason || 'provider_unavailable';
    const freshness = evaluateSourceFreshness({
     available: false,
     mode: adapter.mode || 'live',
     staleAfterSeconds,
     reason
    });
    return deepFreeze({
     ok: false,
     enabled: true,
     state: SOURCE_STATE.UNAVAILABLE,
     entitlementRequired: Boolean(fetched.entitlementRequired),
     freshness,
     cards: [],
     entitlements: [],
     promotionGroups: [],
     duplicateCardCount: 0,
     duplicateOfferCount: 0,
     manualFallback: buildManualFallback(reason)
    });
   }

   const mode = fetched.source === 'manual_snapshot' ? 'manual_snapshot' : 'live';
   const freshness = evaluateSourceFreshness({
    fetchedAt: fetched.fetchedAt,
    now,
    staleAfterSeconds,
    mode,
    available: true,
    authoritative: false
   });

   const cardDedup = deduplicateCards(fetched.cards);
   const offerDedup = deduplicateOffers(fetched.offers, cardDedup.cards);
   const reconciled = (financialEvidence !== undefined || receiptEvidence !== undefined || financialFreshness !== undefined)
    ? reconcileEntitlements({
       entitlements: offerDedup.entitlements,
       financialEvidence: financialEvidence || [],
       receiptEvidence: receiptEvidence || [],
       cardPointersFreshness: freshness,
       financialFreshness,
       now
      })
    : null;

   return deepFreeze({
    ok: true,
    enabled: true,
    state: freshness.status,
    freshness,
    cards: cardDedup.cards,
    entitlements: offerDedup.entitlements,
    promotionGroups: offerDedup.promotionGroups,
    duplicateCardCount: cardDedup.duplicateCount,
    duplicateOfferCount: offerDedup.duplicateCount,
    droppedInvalidCards: cardDedup.droppedInvalidCount,
    droppedInvalidOffers: offerDedup.droppedInvalidCount,
    reconciliation: reconciled,
    manualFallback: freshness.stale ? buildManualFallback('source_stale') : null
   });
  },

  reconcile({
   cards = [],
   offers = [],
   entitlements = null,
   financialEvidence = [],
   receiptEvidence = [],
   cardPointersFreshness,
   financialFreshness
  } = {}) {
   let resolvedEntitlements = entitlements;
   let promotionGroups = [];
   if (!Array.isArray(resolvedEntitlements)) {
    const cardDedup = deduplicateCards(cards);
    const offerDedup = deduplicateOffers(offers, cardDedup.cards);
    resolvedEntitlements = offerDedup.entitlements;
    promotionGroups = offerDedup.promotionGroups;
   }
   const result = reconcileEntitlements({
    entitlements: resolvedEntitlements,
    financialEvidence,
    receiptEvidence,
    cardPointersFreshness,
    financialFreshness,
    now
   });
   return deepFreeze({
    ok: true,
    enabled: true,
    state: result.freshness.cardpointers.status,
    promotionGroups,
    ...result
   });
  },

  async updateRedemption({
   actor,
   entitlement,
   targetStatus = 'redeemed',
   idempotencyKey,
   consent,
   signal
  } = {}) {
   if (!actor || typeof actor.id !== 'string' || !ID_PATTERN.test(actor.id)) {
    return deepFreeze({ ok: false, outcome: WRITE_OUTCOME.DENIED, reason: 'invalid_actor' });
   }
   if (!entitlement || typeof entitlement.entitlementId !== 'string' || !entitlement.entitlementId ||
       typeof entitlement.stableAccountId !== 'string' || !entitlement.stableAccountId) {
    return deepFreeze({ ok: false, outcome: WRITE_OUTCOME.DENIED, reason: 'invalid_entitlement' });
   }
   if (!VALID_TARGET_STATUSES.has(targetStatus)) {
    return deepFreeze({ ok: false, outcome: WRITE_OUTCOME.DENIED, reason: 'invalid_target_status' });
   }
   if (typeof idempotencyKey !== 'string' || !ID_PATTERN.test(idempotencyKey)) {
    return deepFreeze({ ok: false, outcome: WRITE_OUTCOME.DENIED, reason: 'invalid_idempotency_key' });
   }

   if (!allowWrites) {
    return deepFreeze({
     ok: false,
     outcome: WRITE_OUTCOME.MANUAL_REQUIRED,
     reason: 'writes_disabled',
     manualFallback: buildManualFallback('writes_disabled', entitlement)
    });
   }

   if (typeof adapter.updateRedemption !== 'function') {
    return deepFreeze({
     ok: false,
     outcome: WRITE_OUTCOME.MANUAL_REQUIRED,
     reason: 'unsupported_write_capability',
     manualFallback: buildManualFallback('unsupported_write_capability', entitlement)
    });
   }

   const cap = await this.capabilities({ signal });
   if (!cap.writeSupported) {
    const reason = cap.reason || 'unsupported_write_capability';
    return deepFreeze({
     ok: false,
     outcome: WRITE_OUTCOME.MANUAL_REQUIRED,
     reason,
     manualFallback: buildManualFallback(reason, entitlement)
    });
   }

   // Explicit, non-expired, exact-target user consent is required before any write.
   const currentSec = toTimestampSeconds(now());
   const consentExpiresSec = toTimestampSeconds(consent?.expiresAt);
   if (!consent || typeof consent !== 'object' || typeof consent.consentId !== 'string' || !ID_PATTERN.test(consent.consentId)) {
    return deepFreeze({ ok: false, outcome: WRITE_OUTCOME.DENIED, reason: 'consent_required' });
   }
   if (currentSec === null || consentExpiresSec === null || consentExpiresSec <= currentSec) {
    return deepFreeze({ ok: false, outcome: WRITE_OUTCOME.DENIED, reason: 'consent_expired' });
   }
   if (consent.actorId !== actor.id ||
       consent.entitlementId !== entitlement.entitlementId ||
       consent.stableAccountId !== entitlement.stableAccountId ||
       consent.targetStatus !== targetStatus) {
    return deepFreeze({ ok: false, outcome: WRITE_OUTCOME.DENIED, reason: 'consent_mismatch' });
   }

   const consentDetails = deepFreeze({
    consentId: consent.consentId,
    actorId: actor.id,
    entitlementId: entitlement.entitlementId,
    stableAccountId: entitlement.stableAccountId,
    targetStatus,
    idempotencyKey,
    expiresAt: consentExpiresSec
   });

   let approved = false;
   try {
    approved = await verifyConsent(actor, consentDetails, consent.confirmation) === true;
   } catch {
    approved = false;
   }
   if (!approved) {
    return deepFreeze({ ok: false, outcome: WRITE_OUTCOME.DENIED, reason: 'consent_denied' });
   }

   const fingerprint = JSON.stringify([actor.id, entitlement.entitlementId, entitlement.stableAccountId, targetStatus]);

   const cached = completedReceipts.get(idempotencyKey);
   if (cached) {
    if (cached.fingerprint !== fingerprint) {
     return deepFreeze({ ok: false, outcome: WRITE_OUTCOME.CONFLICT, reason: 'idempotency_key_conflict' });
    }
    return deepFreeze({ ...cached.receipt, replayed: true });
   }

   const inflight = inflightWrites.get(idempotencyKey);
   if (inflight) {
    if (inflight.fingerprint !== fingerprint) {
     return deepFreeze({ ok: false, outcome: WRITE_OUTCOME.CONFLICT, reason: 'idempotency_key_conflict' });
    }
    return inflight.promise;
   }

   if (completedReceipts.size + inflightWrites.size >= maxWriteReceipts) {
    return deepFreeze({
     ok: false,
     outcome: WRITE_OUTCOME.FAILED,
     reason: 'receipt_capacity_exceeded',
     manualFallback: buildManualFallback('receipt_capacity_exceeded', entitlement)
    });
   }

   const writePromise = (async () => {
    try {
     const res = (await adapter.updateRedemption({
      entitlementId: entitlement.entitlementId,
      offerId: Array.isArray(entitlement.sourceOfferIds) ? (entitlement.sourceOfferIds[0] || null) : null,
      stableAccountId: entitlement.stableAccountId,
      targetStatus,
      idempotencyKey,
      signal
     })) || {};
     if (res.outcome === WRITE_OUTCOME.MANUAL_REQUIRED) {
      const reason = res.reason || 'unsupported_write_capability';
      return deepFreeze({
       ok: false,
       outcome: WRITE_OUTCOME.MANUAL_REQUIRED,
       reason,
       manualFallback: buildManualFallback(reason, entitlement)
      });
     }
     if (!res.ok) {
      const reason = res.reason || 'provider_write_failed';
      return deepFreeze({
       ok: false,
       outcome: WRITE_OUTCOME.FAILED,
       reason,
       manualFallback: buildManualFallback(reason, entitlement)
      });
     }
     const receipt = deepFreeze({
      ok: true,
      outcome: WRITE_OUTCOME.UPDATED,
      replayed: false,
      entitlementId: entitlement.entitlementId,
      stableAccountId: entitlement.stableAccountId,
      targetStatus,
      idempotencyKey,
      providerReceipt: res.providerReceipt || idempotencyKey,
      updatedAt: new Date(currentSec * 1000).toISOString()
     });
     completedReceipts.set(idempotencyKey, { fingerprint, receipt });
     return receipt;
    } catch {
     return deepFreeze({
      ok: false,
      outcome: WRITE_OUTCOME.FAILED,
      reason: 'provider_write_exception',
      manualFallback: buildManualFallback('provider_write_exception', entitlement)
     });
    } finally {
     inflightWrites.delete(idempotencyKey);
    }
   })();

   inflightWrites.set(idempotencyKey, { fingerprint, promise: writePromise });
   return writePromise;
  }
 });
}

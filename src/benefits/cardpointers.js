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
const CANONICAL_STABLE_ID_PATTERN = /^(?:acct|card|prov):[a-z0-9._:-]{1,200}$/;
const LAST4_PATTERN = /^\d{4}$/;
const PAN_PATTERN = /(?:\d[\s-]?){13,19}/;
const PERIOD_KEY_PATTERN = /^\d{4}(?:-\d{2}(?:-\d{2})?)?$/;
const AMBIGUOUS = Symbol('ambiguous');
const CARD_PAN_FIELDS = Object.freeze([
 'accountId', 'stableAccountId', 'id', 'cardId', 'issuer', 'bank',
 'cardName', 'card', 'product', 'profileId', 'profile', 'last4',
 'openedDate', 'approvalDate', 'approval_date'
]);
const OFFER_PAN_FIELDS = Object.freeze([
 ...CARD_PAN_FIELDS, 'offerId', 'merchant', 'program', 'title',
 'benefit', 'subtitle', 'promotionKey', 'offerType', 'type',
 'cadence', 'periodKey', 'periodStart', 'addedDate', 'added_date',
 'expiration', 'expiresAt', 'redeemedDate', 'redeemed_date'
]);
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

const DATE_FIELDS = new Set([
 'openedDate', 'approvalDate', 'approval_date', 'periodStart',
 'addedDate', 'added_date', 'expiration', 'expiresAt',
 'redeemedDate', 'redeemed_date', 'postedAt', 'observedAt',
 'syncedAt', 'updatedAt'
]);
const ALLOWED_REVERSED_KINDS = Object.freeze({
 'statement credit': 'statement_credit_reversed',
 reimbursement: 'reimbursement_reversed',
 credit: 'credit_reversed',
 charge: 'charge_reversed',
 purchase: 'purchase_reversed'
});

function hasPanLikeDigits(value, field = '') {
 if (typeof value === 'string') return PAN_PATTERN.test(value);
 if (typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value)) {
  const digits = String(Math.trunc(Math.abs(value)));
  if (digits.length >= 15 && digits.length <= 19) return true;
  if (DATE_FIELDS.has(field)) return false;
  return digits.length >= 13 && digits.length <= 14;
 }
 return false;
}

function recordHasPan(record, fields) {
 for (const field of fields) {
  if (hasPanLikeDigits(record[field], field)) return true;
 }
 return false;
}

function canonicalCadence(rawValue) {
 const norm = normalizeToken(rawValue);
 return (norm || 'one time').replace(/\s+/g, '_');
}

function canonicalCapMode(value) {
 return value === 'per_use' || value === 'total' ? value : 'unspecified';
}

function safeDateText(record, fields, maxLength = 40) {
 const value = firstText(record, fields, maxLength);
 return value && !hasPanLikeDigits(value) ? value : null;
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

function deriveOfferPeriodKey(record) {
 const explicit = firstText(record, ['periodKey'], 16);
 if (PERIOD_KEY_PATTERN.test(explicit)) return explicit;
 const cadence = normalizeToken(firstText(record, ['cadence'], 32));
 const dateSource = firstText(record, ['periodStart', 'expiration', 'expiresAt'], 40);
 const match = /^(\d{4})-(\d{2})/.exec(dateSource);
 if (!match) return '';
 if (cadence === 'monthly') return `${match[1]}-${match[2]}`;
 if (cadence === 'annual' || cadence === 'yearly') return match[1];
 return '';
}

function deriveEvidencePeriod(record) {
 const explicit = firstText(record, ['periodKey'], 16);
 if (PERIOD_KEY_PATTERN.test(explicit)) return explicit;
 const dateSource = firstText(record, ['postedAt', 'observedAt'], 40);
 const match = /^(\d{4}-\d{2}-\d{2})/.exec(dateSource);
 return match ? match[1] : '';
}

function parseBoundarySeconds(value, endOfDay = false) {
 if (!value) return null;
 const text = String(value).trim();
 if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
  return toTimestampSeconds(`${text}T${endOfDay ? '23:59:59Z' : '00:00:00Z'}`);
 }
 return toTimestampSeconds(text);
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
 if (fetchedSec > currentSec) {
  return deepFreeze({
   status: SOURCE_STATE.UNAVAILABLE,
   mode,
   authoritative: false,
   fetchedAt: null,
   ageSeconds: null,
   staleAfterSeconds,
   stale: true,
   reason: reason || 'future_timestamp'
  });
 }
 const ageSeconds = currentSec - fetchedSec;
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
 if (!card || typeof card !== 'object' || recordHasPan(card, CARD_PAN_FIELDS)) return null;
 const rawStableId = firstText(card, ['stableAccountId'], 210);
 const rawAccountId = firstText(card, ['accountId'], 128);
 const rawIssuer = firstText(card, ['issuer', 'bank'], 80);
 const rawCardName = firstText(card, ['cardName', 'card', 'product'], 120);
 const rawProfile = firstText(card, ['profileId', 'profile'], 64) || 'p1';
 const last4 = normalizeLast4(card.last4);
 if (last4 === null) return null;
 const openedDate = firstText(card, ['openedDate', 'approvalDate', 'approval_date'], 32);
 const providerId = firstText(card, ['id', 'cardId'], 128);

 const profileId = normalizeToken(rawProfile) || 'p1';
 const issuer = normalizeToken(rawIssuer);
 const cardName = normalizeToken(rawCardName);

 if (rawStableId) {
  const normalizedStable = rawStableId.toLowerCase();
  if (!CANONICAL_STABLE_ID_PATTERN.test(normalizedStable)) return null;
  return deepFreeze({
   stableAccountId: normalizedStable,
   profileId,
   issuer: rawIssuer || 'Unknown',
   cardName: rawCardName || 'Unknown Card',
   last4
  });
 }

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
 const normOpened = normalizeToken(openedDate);
 const discriminatorParts = [last4, normOpened].filter(Boolean);
 if (discriminatorParts.length > 0) {
  const slug = [profileId, issuer || 'unknown', cardName || 'unknown', ...discriminatorParts]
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

 // Avoid collapsing distinct same-product cards with no accountId/last4/date.
 if (providerId && ID_PATTERN.test(providerId)) {
  const slug = [profileId, issuer || 'unknown', cardName || 'unknown', providerId.toLowerCase()]
   .map(part => part.replace(/\s+/g, '-'))
   .join(':');
  return deepFreeze({
   stableAccountId: `prov:${slug}`,
   profileId,
   issuer: rawIssuer || 'Unknown',
   cardName: rawCardName || 'Unknown Card',
   last4
  });
 }

 return null;
}

function normalizeOfferWindow(offer) {
 const periodKey = deriveOfferPeriodKey(offer) || 'open';
 const startRaw = safeDateText(offer, ['periodStart'], 40) || '';
 const endRaw = safeDateText(offer, ['expiration', 'expiresAt'], 40) || '';
 const startSec = parseBoundarySeconds(startRaw, false);
 const endSec = parseBoundarySeconds(endRaw, true);
 const startBound = startSec !== null ? String(startSec) : startRaw;
 const endBound = endSec !== null ? String(endSec) : endRaw;
 return { periodKey, startBound, endBound };
}

export function normalizePromotionKey(offer) {
 if (!offer || typeof offer !== 'object' || recordHasPan(offer, OFFER_PAN_FIELDS)) return null;
 const merchant = normalizeToken(firstText(offer, ['merchant', 'program'], 120));
 const title = normalizeToken(firstText(offer, ['title', 'benefit'], 160));
 if (!merchant && !title) return null;
 const offerType = normalizeToken(firstText(offer, ['offerType', 'type'], 40)) || 'standard';
 const cadence = canonicalCadence(firstText(offer, ['cadence'], 40));
 const { periodKey, startBound, endBound } = normalizeOfferWindow(offer);
 const windowBound = (startBound || endBound) ? `win:${startBound}..${endBound}` : '';
 const valueCents = toCents(offer, 'valueCents', 'value');
 const minSpendCents = toCents(offer, 'minSpendCents', 'minSpend');
 const maxTimes = firstNonNegNumber(offer, ['maxTimes', 'max_times'], 0);
 const subtitle = normalizeToken(firstText(offer, ['subtitle'], 120)).replace(/\s+/g, '-');
 const subject = (merchant || title).replace(/\s+/g, '-');
 const label = (title || merchant).replace(/\s+/g, '-');
 const capMode = canonicalCapMode(offer.capMode);
 const extras = [windowBound, maxTimes > 0 ? `max${maxTimes}` : '', subtitle, capMode !== 'unspecified' ? `cap:${capMode}` : ''].filter(Boolean).join(':');
 return `promo:${subject}:${label}:${offerType}:${cadence}:${periodKey}:${valueCents}:${minSpendCents}${extras ? `:${extras}` : ''}`;
}

function collectValidCardSourceIds(raw) {
 const ids = [];
 const pushIfValid = val => {
  if (val === null || val === undefined) return;
  if (hasPanLikeDigits(val, 'id')) return;
  const text = cleanText(typeof val === 'string' ? val : String(val), 128);
  if (text && ID_PATTERN.test(text) && !ids.includes(text)) ids.push(text);
 };
 pushIfValid(raw.id);
 pushIfValid(raw.cardId);
 if (Array.isArray(raw.sourceIds)) {
  for (const sid of raw.sourceIds) pushIfValid(sid);
 }
 return ids;
}

function cardMetadataCompatible(a, b) {
 if (a.profileId !== b.profileId) return false;
 if (normalizeToken(a.issuer) !== normalizeToken(b.issuer)) return false;
 if (normalizeToken(a.cardName) !== normalizeToken(b.cardName)) return false;
 if (a.last4 && b.last4 && a.last4 !== b.last4) return false;
 const aDate = normalizeToken(a.openedDate || '');
 const bDate = normalizeToken(b.openedDate || '');
 if (aDate && bDate && aDate !== bDate) return false;
 return true;
}

export function deduplicateCards(rawCards = []) {
 if (!Array.isArray(rawCards)) {
  return deepFreeze({ cards: [], duplicateCount: 0, droppedInvalidCount: 0 });
 }
 const entries = [];
 const byAccount = new Map();
 let duplicateCount = 0;
 let droppedInvalidCount = 0;

 for (const raw of rawCards) {
  const identity = normalizeAccountIdentity(raw);
  if (!identity) {
   droppedInvalidCount++;
   continue;
  }
  const incomingSourceIds = collectValidCardSourceIds(raw);
  const rawStatus = normalizeToken(firstText(raw, ['status'], 40) || 'approved');
  const status = VALID_CARD_STATUSES.has(rawStatus) ? rawStatus : 'unknown';
  const syncedAt = firstTimestamp(raw, ['syncedAt', 'updatedAt', 'addedDate', 'added_date']);
  const annualFeeCents = toCents(raw, 'annualFeeCents', 'annual_fee');
  const openedDate = firstText(raw, ['openedDate', 'approvalDate', 'approval_date'], 32) || null;
  const candidate = {
   stableAccountId: identity.stableAccountId,
   profileId: identity.profileId,
   issuer: identity.issuer,
   cardName: identity.cardName,
   last4: identity.last4,
   status,
   annualFeeCents,
   openedDate,
   syncedAt,
   sourceIds: incomingSourceIds
  };

  let existing = byAccount.get(identity.stableAccountId) || null;
  const hasExplicitAccount = identity.stableAccountId.startsWith('acct:');
  if (!existing && incomingSourceIds.length > 0) {
   // Merge by shared provider sourceId across compatible fallback and explicit acct: identities,
   // while keeping genuinely conflicting explicit acct: identities separate.
   const byProv = entries.filter(e => {
    if (hasExplicitAccount && e.stableAccountId.startsWith('acct:') && e.stableAccountId !== identity.stableAccountId) {
     return false;
    }
    return e.sourceIds.some(sid => incomingSourceIds.includes(sid)) && cardMetadataCompatible(e, candidate);
   });
   if (byProv.length === 1) existing = byProv[0];
  }
  if (!existing && !hasExplicitAccount && identity.last4) {
   // Merge compatible partial identities (e.g., same profile/issuer/cardName/last4 where only one supplies openedDate).
   const partial = entries.filter(
    e => !e.stableAccountId.startsWith('acct:') &&
     e.last4 === identity.last4 &&
     cardMetadataCompatible(e, candidate) &&
     (Boolean(e.openedDate) !== Boolean(openedDate))
   );
   if (partial.length === 1) existing = partial[0];
  }

  if (!existing) {
   entries.push(candidate);
   byAccount.set(candidate.stableAccountId, candidate);
   continue;
  }

  duplicateCount++;
  for (const sid of incomingSourceIds) {
   if (!existing.sourceIds.includes(sid)) existing.sourceIds.push(sid);
  }
  const isFresher = syncedAt !== null && (existing.syncedAt === null || syncedAt >= existing.syncedAt);
  if (isFresher) {
   existing.syncedAt = syncedAt;
   if (status !== 'unknown') existing.status = status;
   if (annualFeeCents > 0) existing.annualFeeCents = annualFeeCents;
  }
  if (!existing.last4 && identity.last4) existing.last4 = identity.last4;
  if (hasExplicitAccount && !existing.stableAccountId.startsWith('acct:')) {
   byAccount.delete(existing.stableAccountId);
   existing.stableAccountId = identity.stableAccountId;
   byAccount.set(existing.stableAccountId, existing);
   if (!existing.openedDate && openedDate) existing.openedDate = openedDate;
  } else if (!existing.openedDate && openedDate) {
   existing.openedDate = openedDate;
   if (existing.stableAccountId.startsWith('card:') && identity.stableAccountId.startsWith('card:')) {
    byAccount.delete(existing.stableAccountId);
    existing.stableAccountId = identity.stableAccountId;
    byAccount.set(existing.stableAccountId, existing);
   }
  } else if (existing.stableAccountId.startsWith('prov:') && identity.stableAccountId.startsWith('card:')) {
   byAccount.delete(existing.stableAccountId);
   existing.stableAccountId = identity.stableAccountId;
   byAccount.set(existing.stableAccountId, existing);
  }
 }

 const cards = entries
  .sort((a, b) => a.stableAccountId.localeCompare(b.stableAccountId))
  .map(card => ({
   ...card,
   syncedAt: card.syncedAt !== null ? new Date(card.syncedAt * 1000).toISOString() : null,
   sourceIds: [...card.sourceIds].sort()
  }));

 return deepFreeze({ cards, duplicateCount, droppedInvalidCount });
}

function addUniqueIndex(map, key, card) {
 if (!key) return;
 if (!map.has(key)) {
  map.set(key, card);
  return;
 }
 if (map.get(key) !== card) map.set(key, AMBIGUOUS);
}

const POSTING_LAG_SECONDS = 14 * 86400;

function resolveOfferCardIdentity(offer, indexes) {
 const { cardsBySourceId, byProfileSourceId, cardsByAccountId, byDescriptor, byIssuerLast4, byProfileLast4, byOpened, byLast4Opened } = indexes;
 const rawStableId = firstText(offer, ['stableAccountId'], 210).toLowerCase();
 if (rawStableId) {
  if (cardsByAccountId.has(rawStableId)) return cardsByAccountId.get(rawStableId);
  return normalizeAccountIdentity({
   stableAccountId: offer.stableAccountId,
   issuer: offer.issuer,
   bank: offer.bank,
   cardName: offer.cardName,
   card: offer.card,
   product: offer.product,
   profileId: offer.profileId,
   profile: offer.profile,
   last4: offer.last4
  });
 }
 const directAccountId = firstText(offer, ['accountId'], 128);
 if (directAccountId) {
  const key = `acct:${directAccountId.toLowerCase()}`;
  if (cardsByAccountId.has(key)) return cardsByAccountId.get(key);
  return normalizeAccountIdentity({
   accountId: offer.accountId,
   issuer: offer.issuer,
   bank: offer.bank,
   cardName: offer.cardName,
   card: offer.card,
   product: offer.product,
   profileId: offer.profileId,
   profile: offer.profile,
   last4: offer.last4
  });
 }
 const explicitProfile = normalizeToken(firstText(offer, ['profileId', 'profile'], 64));
 const profile = explicitProfile || 'p1';
 const refCardId = firstText(offer, ['cardId'], 128);
 if (refCardId) {
  const bySid = explicitProfile
   ? byProfileSourceId.get(`${explicitProfile}:${refCardId}`)
   : cardsBySourceId.get(refCardId);
  if (bySid === AMBIGUOUS) return null;
  if (bySid) return bySid;
  if (explicitProfile && cardsBySourceId.get(refCardId) === AMBIGUOUS) return null;
 }

 const issuer = normalizeToken(firstText(offer, ['issuer', 'bank'], 80));
 const cardName = normalizeToken(firstText(offer, ['cardName', 'card', 'product'], 120));
 const last4 = normalizeLast4(offer.last4);
 const openedDate = normalizeToken(firstText(offer, ['openedDate', 'approvalDate', 'approval_date'], 32));

 if (last4 && openedDate) {
  const exact = issuer
   ? byLast4Opened.get(`pi:${profile}:${issuer}:${last4}:${openedDate}`)
   : byLast4Opened.get(`p:${profile}:${last4}:${openedDate}`);
  if (exact === AMBIGUOUS) return null;
  if (exact) return exact;
 }
 if (last4) {
  const matched = issuer
   ? byIssuerLast4.get(`${profile}:${issuer}:${last4}`)
   : byProfileLast4.get(`${profile}:${last4}`);
  if (matched && matched !== AMBIGUOUS) return matched;
  if (matched === AMBIGUOUS && !openedDate) return null;
 }
 if (openedDate && (issuer || cardName)) {
  const matched = byOpened.get(`${profile}:${issuer}:${cardName}:${openedDate}`);
  if (matched === AMBIGUOUS) return null;
  if (matched && (!last4 || !matched.last4 || matched.last4 === last4)) return matched;
 }
 if (last4) {
  const matched = issuer
   ? byIssuerLast4.get(`${profile}:${issuer}:${last4}`)
   : byProfileLast4.get(`${profile}:${last4}`);
  if (matched === AMBIGUOUS) return null;
 }

 const hasExplicitDiscriminator = Boolean(refCardId || last4 || openedDate);
 if (!hasExplicitDiscriminator) {
  const matched = byDescriptor.get(`${profile}:${issuer}:${cardName}`);
  if (matched && matched !== AMBIGUOUS) return matched;
  return null;
 }

 // Never allow the offer's own id to masquerade as a card id.
 return normalizeAccountIdentity({
  stableAccountId: offer.stableAccountId,
  accountId: offer.accountId,
  cardId: offer.cardId,
  issuer: offer.issuer,
  bank: offer.bank,
  cardName: offer.cardName,
  card: offer.card,
  product: offer.product,
  profileId: offer.profileId,
  profile: offer.profile,
  last4: offer.last4,
  openedDate: offer.openedDate,
  approvalDate: offer.approvalDate,
  approval_date: offer.approval_date
 });
}

function normalizeOfferStatus(offer) {
 const raw = normalizeToken(firstText(offer, ['status'], 40));
 if (raw) return VALID_OFFER_STATUSES.has(raw) ? raw : 'unknown';
 if (safeDateText(offer, ['redeemedDate', 'redeemed_date'], 40)) return 'redeemed';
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
 const byProfileSourceId = new Map();
 const byDescriptor = new Map();
 const byIssuerLast4 = new Map();
 const byProfileLast4 = new Map();
 const byOpened = new Map();
 const byLast4Opened = new Map();

 for (const card of cards) {
  if (!card?.stableAccountId) continue;
  cardsByAccountId.set(card.stableAccountId, card);
  for (const sid of card.sourceIds || []) {
   addUniqueIndex(cardsBySourceId, sid, card);
   addUniqueIndex(byProfileSourceId, `${card.profileId}:${sid}`, card);
  }
  const issuer = normalizeToken(card.issuer);
  const cardName = normalizeToken(card.cardName);
  addUniqueIndex(byDescriptor, `${card.profileId}:${issuer}:${cardName}`, card);
  if (card.last4) {
   addUniqueIndex(byIssuerLast4, `${card.profileId}:${issuer}:${card.last4}`, card);
   addUniqueIndex(byProfileLast4, `${card.profileId}:${card.last4}`, card);
  }
  const opened = normalizeToken(card.openedDate || '');
  if (opened) {
   addUniqueIndex(byOpened, `${card.profileId}:${issuer}:${cardName}:${opened}`, card);
   if (card.last4) {
    addUniqueIndex(byLast4Opened, `pi:${card.profileId}:${issuer}:${card.last4}:${opened}`, card);
    addUniqueIndex(byLast4Opened, `p:${card.profileId}:${card.last4}:${opened}`, card);
   }
  }
 }
 const indexes = { cardsBySourceId, byProfileSourceId, cardsByAccountId, byDescriptor, byIssuerLast4, byProfileLast4, byOpened, byLast4Opened };

 const byEntitlement = new Map();
 const normalizedOffers = [];
 const termsBySourceOffer = new Map();
 let duplicateCount = 0;
 let droppedInvalidCount = 0;

 for (const raw of rawOffers) {
  if (!raw || typeof raw !== 'object' || recordHasPan(raw, OFFER_PAN_FIELDS)) {
   droppedInvalidCount++;
   continue;
  }
  const account = resolveOfferCardIdentity(raw, indexes);
  const promotionKey = normalizePromotionKey(raw);
  if (!account || !promotionKey) {
   droppedInvalidCount++;
   continue;
  }

  const sourceOfferId = firstText(raw, ['id', 'offerId'], 128);
  const { periodKey, startBound, endBound } = normalizeOfferWindow(raw);
  const sourceKey = sourceOfferId
   ? JSON.stringify([account.stableAccountId, sourceOfferId, periodKey, startBound, endBound])
   : null;
  if (sourceKey) {
   if (!termsBySourceOffer.has(sourceKey)) {
    termsBySourceOffer.set(sourceKey, {
     caps: new Set(), amounts: new Set(), minimums: new Set(), limits: new Set(), identities: new Set(),
     valueCents: null, minSpendCents: null, maxTimes: null
    });
   }
   const terms = termsBySourceOffer.get(sourceKey);
   const capMode = canonicalCapMode(raw.capMode);
   if (capMode !== 'unspecified') terms.caps.add(capMode);
   for (const [centsKey, dollarKey, knownValues, select] of [
    ['valueCents', 'value', terms.amounts, Math.min],
    ['minSpendCents', 'minSpend', terms.minimums, Math.max]
   ]) {
    if ([raw[centsKey], raw[dollarKey]].some(value => typeof value === 'number' && Number.isFinite(value) && value >= 0)) {
     const value = toCents(raw, centsKey, dollarKey);
     knownValues.add(value);
     terms[centsKey] = select(terms[centsKey] ?? value, value);
    }
   }
   const maxTimes = firstNonNegNumber(raw, ['maxTimes', 'max_times'], 0);
   if (maxTimes > 0) {
    terms.limits.add(maxTimes);
    terms.maxTimes = Math.max(terms.maxTimes ?? maxTimes, maxTimes);
   }
   terms.identities.add(normalizePromotionKey({
    ...raw, capMode: undefined, valueCents: 0, minSpendCents: 0, maxTimes: 0, max_times: 0
   }));
  }
  normalizedOffers.push({ raw, account, sourceOfferId, sourceKey });
 }

 for (const entry of normalizedOffers) {
  const { raw, account, sourceOfferId, sourceKey } = entry;
  const terms = termsBySourceOffer.get(sourceKey);
  const capConflict = terms && [terms.caps, terms.amounts, terms.minimums, terms.limits, terms.identities]
   .some(values => values.size > 1);
  const capMode = capConflict ? 'unspecified'
   : terms?.caps.size === 1 ? [...terms.caps][0] : canonicalCapMode(raw.capMode);
  const valueCents = terms?.valueCents ?? toCents(raw, 'valueCents', 'value');
  const minSpendCents = terms?.minSpendCents ?? toCents(raw, 'minSpendCents', 'minSpend');
  const maxTimes = terms?.maxTimes ?? firstNonNegNumber(raw, ['maxTimes', 'max_times'], 0);
  const promotionKey = capConflict ? `promo:conflict:${sourceKey}`
   : normalizePromotionKey({ ...raw, capMode, valueCents, minSpendCents, maxTimes });
  const entitlementId = `${account.stableAccountId}::${promotionKey}`;
  const cardPointersStatus = normalizeOfferStatus(raw);
  const syncedAt = firstTimestamp(raw, ['syncedAt', 'updatedAt', 'addedDate', 'added_date']);
  const redeemedDate = firstText(raw, ['redeemedDate', 'redeemed_date'], 40) || null;
  const periodStart = firstText(raw, ['periodStart'], 40) || null;
  const expiration = firstText(raw, ['expiration', 'expiresAt'], 40) || null;
  const periodKey = deriveOfferPeriodKey(raw) || null;
  const merchant = firstText(raw, ['merchant', 'program', 'title'], 120);
  const title = firstText(raw, ['title', 'benefit'], 160) || merchant;
  const cadence = canonicalCadence(firstText(raw, ['cadence'], 40));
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
    periodStart,
    expiration,
    valueCents,
    minSpendCents,
    cardPointersStatus,
    totalUsed,
    totalAvailable,
    maxTimes,
    capMode,
    ...(capConflict ? { capConflict: true } : {}),
    redeemedDate,
    syncedAt,
    sourceOfferIds: sourceOfferId ? [sourceOfferId] : []
   });
   continue;
  }

  duplicateCount++;
  if (capConflict) existing.capConflict = true;
  if (sourceOfferId && !existing.sourceOfferIds.includes(sourceOfferId)) {
   existing.sourceOfferIds.push(sourceOfferId);
  }
  const isFresher = syncedAt !== null && (existing.syncedAt === null || syncedAt >= existing.syncedAt);
  if (isFresher || (syncedAt === null && existing.syncedAt === null)) {
   existing.totalUsed = Math.max(existing.totalUsed, totalUsed);
   existing.totalAvailable = Math.max(existing.totalAvailable, totalAvailable);
  }
  if (isFresher) {
   existing.syncedAt = syncedAt;
   existing.cardPointersStatus = cardPointersStatus;
   if (redeemedDate) existing.redeemedDate = redeemedDate;
   if (periodStart) existing.periodStart = periodStart;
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

function rawRefText(record, field) {
 if (!record || typeof record !== 'object') return '';
 const val = record[field];
 if (typeof val !== 'string') return '';
 return val.trim();
}

function evidenceMatchesExplicitRefs(record, entitlement) {
 const refEnt = rawRefText(record, 'entitlementId');
 if (refEnt && refEnt !== entitlement.entitlementId) return false;
 const refPromo = rawRefText(record, 'promotionKey');
 if (refPromo && refPromo !== entitlement.promotionKey) return false;
 return true;
}

function evidenceAccountMatchStatus(record, entitlement, accountLast4Index) {
 const recProfile = normalizeToken(firstText(record, ['profileId', 'profile'], 64));
 if (recProfile && entitlement.profileId && recProfile !== entitlement.profileId) return 'none';
 const hasStable = Boolean(record.stableAccountId);
 const hasAccount = Boolean(record.accountId);
 const recordLast4 = normalizeLast4(record.last4);
 if (recordLast4 === null) return 'none';
 const recordIssuer = normalizeToken(firstText(record, ['issuer', 'bank'], 80));
 const hasAccountMeta = Boolean(recProfile || hasStable || hasAccount || recordLast4 || recordIssuer);

 if (hasStable && String(record.stableAccountId).trim().toLowerCase() !== entitlement.stableAccountId) return 'none';
 if (hasAccount && `acct:${String(record.accountId).trim().toLowerCase()}` !== entitlement.stableAccountId) return 'none';
 if (recordIssuer && recordIssuer !== normalizeToken(entitlement.issuer)) return 'none';
 if (recordLast4) {
  if (!entitlement.last4 || recordLast4 !== entitlement.last4) return 'none';
  if (!hasStable && !hasAccount && rawRefText(record, 'entitlementId') !== entitlement.entitlementId && accountLast4Index) {
   const key = recProfile
    ? (recordIssuer ? `pi:${recProfile}:${recordIssuer}:${recordLast4}` : `p:${recProfile}:${recordLast4}`)
    : (recordIssuer ? `i:${recordIssuer}:${recordLast4}` : `l:${recordLast4}`);
   const resolved = accountLast4Index.get(key);
   if (resolved === AMBIGUOUS) return 'ambiguous';
   if (resolved && resolved !== entitlement.stableAccountId) return 'none';
  }
 }

 if (rawRefText(record, 'entitlementId') === entitlement.entitlementId) return 'match';
 if (hasStable || hasAccount) return 'match';
 if (!hasAccountMeta) return 'none';
 return recordLast4 ? 'match' : 'none';
}

function evidenceMatchesAccount(record, entitlement, accountLast4Index) {
 return evidenceAccountMatchStatus(record, entitlement, accountLast4Index) === 'match';
}

function hasPhraseMatch(text, phrase) {
 if (!text || !phrase) return false;
 return (` ${text} `).includes(` ${phrase} `);
}

function evidenceMatchesMerchant(record, entitlement) {
 if (rawRefText(record, 'entitlementId') === entitlement.entitlementId || rawRefText(record, 'promotionKey') === entitlement.promotionKey) return true;
 const recMerchant = normalizeToken(firstText(record, ['merchant', 'program', 'description'], 160));
 if (!recMerchant) return false;
 const entMerchant = normalizeToken(entitlement.merchant);
 const entTitle = normalizeToken(entitlement.title);
 return [entMerchant, entTitle].some(term => term && (hasPhraseMatch(recMerchant, term) || hasPhraseMatch(term, recMerchant)));
}

function isFinancialCreditRecord(item) {
 const itemType = normalizeToken(firstText(item, ['type'], 40));
 return itemType === 'statement credit' || itemType === 'reimbursement' || itemType === 'credit' || item.isReimbursement === true;
}

function evidenceMatchesPeriod(record, entitlement, { isCredit = false } = {}) {
 const entPeriod = entitlement.periodKey;
 const explicitRecPeriod = firstText(record, ['periodKey'], 16);
 const recPeriod = deriveEvidencePeriod(record);
 const exactRefMatch =
  rawRefText(record, 'entitlementId') === entitlement.entitlementId ||
  (rawRefText(record, 'promotionKey') === entitlement.promotionKey && Boolean(entitlement.periodKey || entitlement.expiration));

 if (entPeriod && explicitRecPeriod && PERIOD_KEY_PATTERN.test(explicitRecPeriod)) {
  const periodOk = (entPeriod.length === 4 || entPeriod.length === 7)
   ? explicitRecPeriod.startsWith(entPeriod)
   : explicitRecPeriod === entPeriod;
  if (!periodOk) return false;
 }

 const hasExplicitBounds = Boolean(entitlement.periodStart || entitlement.expiration);
 const startSec = hasExplicitBounds ? parseBoundarySeconds(entitlement.periodStart, false) : null;
 const endSec = hasExplicitBounds ? parseBoundarySeconds(entitlement.expiration, true) : null;
 const qualifyingSec = isCredit ? firstTimestamp(record, ['qualifyingChargeAt', 'qualifyingChargeDate', 'chargeDate']) : null;
 const recSec = firstTimestamp(record, ['postedAt', 'observedAt']) ?? parseBoundarySeconds(recPeriod, false);
 const effectiveCreditEndSec = endSec !== null
  ? (isCredit && (qualifyingSec !== null || (entPeriod && explicitRecPeriod)) ? endSec + POSTING_LAG_SECONDS : endSec)
  : null;

 if (exactRefMatch) {
  if (entPeriod && recPeriod) {
   const periodOk = (entPeriod.length === 4 || entPeriod.length === 7)
    ? recPeriod.startsWith(entPeriod)
    : recPeriod === entPeriod;
   const lateCreditOk = isCredit && endSec !== null && recSec !== null && recSec >= endSec && recSec <= endSec + POSTING_LAG_SECONDS;
   if (!periodOk && !lateCreditOk) return false;
  }
  if (qualifyingSec !== null) {
   if (startSec !== null && qualifyingSec < startSec) return false;
   if (endSec !== null && qualifyingSec > endSec) return false;
  }
  if (recSec !== null) {
   if (startSec !== null && recSec < startSec) return false;
   if (effectiveCreditEndSec !== null && recSec > effectiveCreditEndSec) return false;
  }
  return true;
 }

 if (entPeriod) {
  if (!recPeriod) return false;
  const periodOk = (entPeriod.length === 4 || entPeriod.length === 7)
   ? recPeriod.startsWith(entPeriod)
   : recPeriod === entPeriod;
  if (!periodOk) return false;
 }

 if (hasExplicitBounds) {
  if (qualifyingSec !== null) {
   if (startSec !== null && qualifyingSec < startSec) return false;
   if (endSec !== null && qualifyingSec > endSec) return false;
  }
  if (recSec === null) {
   // Narrower date bounds require a concrete date when periodKey alone is insufficient.
   if (!entPeriod || startSec !== null) return false;
  } else {
   if (startSec !== null && recSec < startSec) return false;
   if (effectiveCreditEndSec !== null && recSec > effectiveCreditEndSec) return false;
  }
 }
 return true;
}

function isEntitlementExpired(entitlement, nowSeconds) {
 if (entitlement.cardPointersStatus === 'expired') return true;
 if (!entitlement.expiration || nowSeconds === null) return false;
 const expSeconds = parseBoundarySeconds(entitlement.expiration, true);
 return expSeconds !== null && expSeconds < nowSeconds;
}

export function reconcileEntitlements({
 entitlements = [],
 cards = [],
 financialEvidence = [],
 receiptEvidence = [],
 cardPointersFreshness,
 financialFreshness,
 now = defaultNow
} = {}) {
 const nowSeconds = toTimestampSeconds(typeof now === 'function' ? now() : now);
 const cpFreshness = cardPointersFreshness || evaluateSourceFreshness({ available: false, reason: 'missing_cardpointers_freshness' });
 const finFreshness = financialFreshness || evaluateSourceFreshness({ available: false, reason: 'financial_source_unavailable' });

 // Build uniqueness index across the full deduplicated wallet (cards + entitlements) for safe last4 resolution.
 const accountLast4Index = new Map();
 const seenAccounts = new Set();
 const indexAccount = acct => {
  if (!acct?.stableAccountId || seenAccounts.has(acct.stableAccountId)) return;
  seenAccounts.add(acct.stableAccountId);
  if (acct.last4) {
   const issuer = normalizeToken(acct.issuer);
   const profile = acct.profileId || 'p1';
   addUniqueIndex(accountLast4Index, `pi:${profile}:${issuer}:${acct.last4}`, acct.stableAccountId);
   addUniqueIndex(accountLast4Index, `p:${profile}:${acct.last4}`, acct.stableAccountId);
   addUniqueIndex(accountLast4Index, `i:${issuer}:${acct.last4}`, acct.stableAccountId);
   addUniqueIndex(accountLast4Index, `l:${acct.last4}`, acct.stableAccountId);
  }
 };
 for (const card of cards) indexAccount(card);
 for (const ent of entitlements) indexAccount(ent);

 const financialSourceOf = item => normalizeToken(firstText(item, ['source', 'provider'], 64)) || 'financial';
 const scopedTxKey = (accountId, sourceScope, evidenceId) => `${accountId}::${sourceScope}::${evidenceId}`;
 const resolveItemAccountScope = item => {
  if (item.stableAccountId) return String(item.stableAccountId).trim().toLowerCase();
  if (item.accountId) return `acct:${String(item.accountId).trim().toLowerCase()}`;
  const refEnt = rawRefText(item, 'entitlementId');
  if (refEnt) {
   const matchedEnt = entitlements.find(e => e.entitlementId === refEnt);
   if (matchedEnt) return matchedEnt.stableAccountId;
  }
  const recLast4 = normalizeLast4(item.last4);
  if (recLast4) {
   const recProfile = normalizeToken(firstText(item, ['profileId', 'profile'], 64));
   const recIssuer = normalizeToken(firstText(item, ['issuer', 'bank'], 80));
   const key = recProfile
    ? (recIssuer ? `pi:${recProfile}:${recIssuer}:${recLast4}` : `p:${recProfile}:${recLast4}`)
    : (recIssuer ? `i:${recIssuer}:${recLast4}` : `l:${recLast4}`);
   const resolved = accountLast4Index.get(key);
   if (resolved && resolved !== AMBIGUOUS) return resolved;
  }
  return null;
 };

 const isFutureItem = item => {
  if (nowSeconds === null) return false;
  const ts = firstTimestamp(item, ['postedAt', 'observedAt']);
  return ts !== null && ts > nowSeconds;
 };

 // Pre-scan reversed/void IDs scoped by canonical account + financial source so one card's reversal never cancels another card's local tx ID.
 const reversedScopedIds = new Set();
 const reversedUnscopedBySource = new Set();
 for (const item of financialEvidence) {
  if (!item || typeof item !== 'object') continue;
  const itemStatus = normalizeToken(firstText(item, ['status'], 32)) || 'unknown';
  const evidenceId = firstText(item, ['id', 'evidenceId'], 128);
  if (!evidenceId || (itemStatus !== 'reversed' && itemStatus !== 'void')) continue;
  const srcScope = financialSourceOf(item);
  const acctScope = resolveItemAccountScope(item);
  if (acctScope) reversedScopedIds.add(scopedTxKey(acctScope, srcScope, evidenceId));
  else reversedUnscopedBySource.add(`${srcScope}::${evidenceId}`);
 }

 const isReversedFor = (accountId, srcScope, evidenceId) =>
  Boolean(evidenceId && (reversedScopedIds.has(scopedTxKey(accountId, srcScope, evidenceId)) || reversedUnscopedBySource.has(`${srcScope}::${evidenceId}`)));

 // Pre-scan posted credit & charge scoped IDs, conflicting posted credit amounts, and candidate entitlements before allocation.
 const postedCreditScopedIds = new Set();
 const postedCreditAmountByScopedId = new Map();
 const conflictingCreditScopedIds = new Set();
 const postedChargeScopedIds = new Set();
 const creditCandidateEntIds = new Map();
 for (const item of financialEvidence) {
  if (!item || typeof item !== 'object' || isFutureItem(item)) continue;
  const itemStatus = normalizeToken(firstText(item, ['status'], 32)) || 'unknown';
  const isCredit = isFinancialCreditRecord(item);
  const evidenceId = firstText(item, ['id', 'evidenceId'], 128);
  if (itemStatus !== 'posted' || !evidenceId) continue;
  const srcScope = financialSourceOf(item);
  const amountCents = toCents(item, 'amountCents', 'amount');
  for (const ent of entitlements) {
   if (isReversedFor(ent.stableAccountId, srcScope, evidenceId)) continue;
   if (!evidenceMatchesExplicitRefs(item, ent) ||
       !evidenceMatchesAccount(item, ent, accountLast4Index) ||
       !evidenceMatchesMerchant(item, ent) ||
       !evidenceMatchesPeriod(item, ent, { isCredit })) {
    continue;
   }
   const key = scopedTxKey(ent.stableAccountId, srcScope, evidenceId);
   if (isCredit) {
    postedCreditScopedIds.add(key);
    const prevAmount = postedCreditAmountByScopedId.get(key);
    if (prevAmount !== undefined && prevAmount !== amountCents) {
     conflictingCreditScopedIds.add(key);
    } else {
     postedCreditAmountByScopedId.set(key, amountCents);
    }
    let candidates = creditCandidateEntIds.get(key);
    if (!candidates) {
     candidates = new Set();
     creditCandidateEntIds.set(key, candidates);
    }
    candidates.add(ent.entitlementId);
   } else {
    postedChargeScopedIds.add(key);
   }
  }
 }

 const consumedCreditIds = new Set();
 const reconciled = [];

 for (const ent of entitlements) {
  const evidence = [];
  const expired = isEntitlementExpired(ent, nowSeconds);

  const matchingCredits = [];
  const matchingCharges = [];
  const ambiguousCredits = [];
  const unidentifiedCredits = [];
  const unknownStatusCredits = [];
  const futureDatedEntries = [];

  for (const item of financialEvidence) {
   if (!item || typeof item !== 'object') continue;
   const isCredit = isFinancialCreditRecord(item);
   if (!evidenceMatchesExplicitRefs(item, ent) ||
       !evidenceMatchesMerchant(item, ent) ||
       !evidenceMatchesPeriod(item, ent, { isCredit })) {
    continue;
   }
   const acctMatch = evidenceAccountMatchStatus(item, ent, accountLast4Index);
   if (acctMatch === 'none') continue;

   const itemStatus = normalizeToken(firstText(item, ['status'], 32)) || 'unknown';
   const itemType = normalizeToken(firstText(item, ['type'], 40));
   const amountCents = toCents(item, 'amountCents', 'amount');
   const evidenceId = firstText(item, ['id', 'evidenceId'], 128);
   const srcScope = financialSourceOf(item);
   const scopedId = evidenceId ? scopedTxKey(ent.stableAccountId, srcScope, evidenceId) : '';
   const observedAt = safeDateText(item, ['postedAt', 'observedAt'], 40);

   if (itemStatus === 'reversed' || itemStatus === 'void' || isReversedFor(ent.stableAccountId, srcScope, evidenceId)) {
    if (acctMatch === 'match' && (itemStatus === 'reversed' || itemStatus === 'void')) {
     const reversedKind = Object.hasOwn(ALLOWED_REVERSED_KINDS, itemType)
      ? ALLOWED_REVERSED_KINDS[itemType]
      : 'transaction_reversed';
     evidence.push({
      source: 'financial',
      kind: reversedKind,
      verified: false,
      observedAt,
      amountCents,
      summary: 'Reversed financial entry excluded from verified redemption'
     });
    }
    continue;
   }

   if (acctMatch === 'ambiguous') {
    if (isCredit) {
     ambiguousCredits.push({ scopedId: scopedId || `ambig:${observedAt}:${amountCents}`, amountCents, observedAt });
    }
    continue;
   }

   if (isFutureItem(item)) {
    futureDatedEntries.push({ amountCents, observedAt });
    continue;
   }

   if (isCredit) {
    if (itemStatus === 'posted') {
     if (!evidenceId) {
      unidentifiedCredits.push({ amountCents, observedAt });
      continue;
     }
     const candidates = creditCandidateEntIds.get(scopedId);
     if (conflictingCreditScopedIds.has(scopedId) || (candidates && candidates.size > 1)) {
      ambiguousCredits.push({ scopedId, amountCents, observedAt });
      continue;
     }
     if (consumedCreditIds.has(scopedId)) continue;
    } else if (itemStatus === 'pending') {
     if (scopedId && postedCreditScopedIds.has(scopedId)) {
      // Pending copy superseded by a posted snapshot of the same transaction ID.
      continue;
     }
    } else {
     unknownStatusCredits.push({ amountCents, observedAt });
     continue;
    }
    matchingCredits.push({ itemStatus, amountCents, scopedId, observedAt });
   } else {
    if (itemStatus !== 'posted' && scopedId && postedChargeScopedIds.has(scopedId)) {
     // Pending charge snapshot superseded by a posted copy of the same transaction ID.
     continue;
    }
    matchingCharges.push({ itemStatus, amountCents, scopedId, observedAt });
   }
  }

  const matchingReceipts = [];
  for (const rec of receiptEvidence) {
   if (!rec || typeof rec !== 'object') continue;
   if (!evidenceMatchesExplicitRefs(rec, ent) || !evidenceMatchesMerchant(rec, ent) || !evidenceMatchesPeriod(rec, ent)) continue;
   // Receipts may omit card account info; if present, it must match this card.
   if ((rec.stableAccountId || rec.accountId || rec.last4 || rec.profileId || rec.profile) && !evidenceMatchesAccount(rec, ent, accountLast4Index)) continue;
   matchingReceipts.push(rec);
  }

  let postedCreditCents = 0;
  let pendingCreditCount = 0;
  const seenPendingCreditIds = new Set();
  for (const credit of matchingCredits) {
   if (credit.itemStatus === 'posted') {
    if (consumedCreditIds.has(credit.scopedId)) continue;
    postedCreditCents += credit.amountCents;
    consumedCreditIds.add(credit.scopedId);
    evidence.push({
     source: 'financial',
     kind: 'posted_statement_credit',
     verified: true,
     observedAt: credit.observedAt,
     amountCents: credit.amountCents,
     summary: 'Authoritative posted statement credit/reimbursement'
    });
   } else {
    if (credit.scopedId && seenPendingCreditIds.has(credit.scopedId)) continue;
    if (credit.scopedId) seenPendingCreditIds.add(credit.scopedId);
    pendingCreditCount++;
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

  const seenAmbiguousIds = new Set();
  for (const amb of ambiguousCredits) {
   if (seenAmbiguousIds.has(amb.scopedId)) continue;
   seenAmbiguousIds.add(amb.scopedId);
   evidence.push({
    source: 'financial',
    kind: 'ambiguous_statement_credit',
    verified: false,
    observedAt: amb.observedAt,
    amountCents: amb.amountCents,
    summary: 'Posted statement credit matched multiple candidate entitlements on the same account'
   });
  }

  for (const unk of unknownStatusCredits) {
   evidence.push({
    source: 'financial',
    kind: 'unknown_status_statement_credit',
    verified: false,
    observedAt: unk.observedAt,
    amountCents: unk.amountCents,
    summary: 'Statement credit missing explicit posted status; retained as unverified'
   });
  }

  for (const fut of futureDatedEntries) {
   evidence.push({
    source: 'financial',
    kind: 'future_dated_transaction',
    verified: false,
    observedAt: fut.observedAt,
    amountCents: fut.amountCents,
    summary: 'Future-dated financial entry excluded from posted verification'
   });
  }

  for (const unid of unidentifiedCredits) {
   evidence.push({
    source: 'financial',
    kind: 'unidentified_statement_credit',
    verified: false,
    observedAt: unid.observedAt,
    amountCents: unid.amountCents,
    summary: 'Posted statement credit missing stable transaction ID; retained as unverified'
   });
  }

  const dedupedCharges = [];
  const seenChargeScopedIds = new Set();
  for (const charge of matchingCharges) {
   const dedupeKey = charge.scopedId ? `${charge.itemStatus}::${charge.scopedId}` : '';
   if (dedupeKey && seenChargeScopedIds.has(dedupeKey)) continue;
   if (dedupeKey) seenChargeScopedIds.add(dedupeKey);
   dedupedCharges.push(charge);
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
    observedAt: safeDateText(rec, ['observedAt'], 40),
    amountCents: toCents(rec, 'amountCents', 'amount'),
    summary: 'Supplementary merchant receipt evidence'
   });
  }

  const cpSourceValid = cpFreshness.status === SOURCE_STATE.FRESH || cpFreshness.status === SOURCE_STATE.MANUAL;
  const cpReportsUnused = ent.cardPointersStatus === 'active' || ent.cardPointersStatus === 'snoozed';
  const conservativeZeroBalance = expired || ent.cardPointersStatus === 'redeemed' || ent.cardPointersStatus === 'unknown';
  const finAuthoritative = finFreshness.status === SOURCE_STATE.FRESH && finFreshness.authoritative === true;
  const useCount = Math.max(1, Math.trunc(ent.totalAvailable || 1), Math.trunc(ent.maxTimes || 0));
  const multiUseCapAmbiguous = useCount > 1 && ent.capMode !== 'per_use' && ent.capMode !== 'total';
  const entitlementAmountCents = useCount > 1 && ent.capMode === 'per_use'
   ? ent.valueCents * useCount
   : ent.valueCents;

  let status;
  let confidence;
  let redeemedAmountCents = 0;
  let remainingAmountCents;
  let partiallyRedeemed = false;
  let drift = 'none';
  let recommendedAction = 'none';

  const postedChargeCents = dedupedCharges
   .filter(c => c.itemStatus === 'posted')
   .reduce((sum, c) => sum + c.amountCents, 0);
  const pendingChargeCount = dedupedCharges.filter(c => c.itemStatus !== 'posted').length;
  const unreimbursedPostedChargeCents = Math.max(0, postedChargeCents - postedCreditCents);
  const receiptTotalCents = matchingReceipts.reduce((sum, r) => sum + toCents(r, 'amountCents', 'amount'), 0);
  const hasUnresolvedReceipts = matchingReceipts.length > 0 && (postedCreditCents === 0 || receiptTotalCents > postedCreditCents);

  const fullyReimbursed =
   !multiUseCapAmbiguous &&
   postedCreditCents > 0 &&
   (entitlementAmountCents === 0 || postedCreditCents >= entitlementAmountCents);
  const hasPendingOrUnresolved =
   pendingCreditCount > 0 ||
   pendingChargeCount > 0 ||
   unreimbursedPostedChargeCents > 0 ||
   hasUnresolvedReceipts ||
   ambiguousCredits.length > 0 ||
   unidentifiedCredits.length > 0 ||
   unknownStatusCredits.length > 0 ||
   futureDatedEntries.length > 0;

  if (ent.capConflict) {
   status = RECONCILIATION_STATUS.UNVERIFIED;
   confidence = CONFIDENCE_LEVEL.LOW;
   redeemedAmountCents = postedCreditCents;
   remainingAmountCents = 0;
   partiallyRedeemed = postedCreditCents > 0;
   drift = 'conflicting_cap_terms';
  } else if (fullyReimbursed) {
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
   remainingAmountCents = (conservativeZeroBalance || multiUseCapAmbiguous) ? 0 : Math.max(0, entitlementAmountCents - postedCreditCents);
   if (multiUseCapAmbiguous) {
    status = RECONCILIATION_STATUS.UNVERIFIED;
    confidence = CONFIDENCE_LEVEL.LOW;
    drift = 'multi_use_cap_unverified';
   } else if (hasPendingOrUnresolved) {
    status = RECONCILIATION_STATUS.UNVERIFIED;
    confidence = CONFIDENCE_LEVEL.LOW;
    drift = ambiguousCredits.length > 0 ? 'ambiguous_financial_match' : 'pending_reimbursement_confirmation';
   } else if (finAuthoritative && cpSourceValid && cpReportsUnused) {
    status = RECONCILIATION_STATUS.VERIFIED_UNUSED;
    confidence = CONFIDENCE_LEVEL.HIGH;
   } else if (cpSourceValid && cpReportsUnused) {
    status = RECONCILIATION_STATUS.LIKELY_UNUSED;
    confidence = CONFIDENCE_LEVEL.MEDIUM;
   } else {
    status = RECONCILIATION_STATUS.UNVERIFIED;
    confidence = CONFIDENCE_LEVEL.LOW;
   }
  } else if (hasPendingOrUnresolved) {
   // Charge, pending/ambiguous/unidentified credit, or receipt exists without verified redemption.
   status = RECONCILIATION_STATUS.UNVERIFIED;
   confidence = CONFIDENCE_LEVEL.LOW;
   remainingAmountCents = conservativeZeroBalance ? 0 : entitlementAmountCents;
   drift = ambiguousCredits.length > 0 ? 'ambiguous_financial_match' : 'pending_reimbursement_confirmation';
  } else if (ent.cardPointersStatus === 'redeemed') {
   status = RECONCILIATION_STATUS.UNVERIFIED;
   confidence = CONFIDENCE_LEVEL.LOW;
   remainingAmountCents = 0;
   drift = 'marked_redeemed_without_financial_evidence';
  } else if (ent.cardPointersStatus === 'unknown') {
   status = RECONCILIATION_STATUS.UNVERIFIED;
   confidence = CONFIDENCE_LEVEL.LOW;
   remainingAmountCents = 0;
   drift = 'unknown_cardpointers_status';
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
 let target = 'your CardPointers wallet and offers';
 if (entitlement && typeof entitlement === 'object') {
  const offerLabel = firstText(entitlement, ['title', 'merchant', 'entitlementId']);
  const cardLabel = firstText(entitlement, ['cardName', 'stableAccountId']);
  if (offerLabel && cardLabel && !hasPanLikeDigits(offerLabel) && !hasPanLikeDigits(cardLabel)) {
   target = `${offerLabel} on ${cardLabel}`;
  }
 }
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

 async function cancelBody(body) {
  try {
   if (typeof body?.cancel === 'function') await body.cancel();
  } catch {
   console.warn('CardPointers response body cancellation failed');
  }
 }

 async function readResponseJSON(response, abortPromise, checkActive) {
  if (typeof response?.body?.getReader !== 'function') return response.json();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  try {
   for (;;) {
    checkActive();
    const { done, value } = await Promise.race([reader.read(), abortPromise]);
    checkActive();
    if (done) break;
    text += decoder.decode(value, { stream: true });
   }
   return JSON.parse(text + decoder.decode());
  } catch (error) {
   void cancelBody(reader);
   throw error;
  } finally {
   reader.releaseLock();
  }
 }

 async function rpc(method, params = {}, signal, { deadlineSec = null, trackDispatch = false } = {}) {
  const deadlineMs = performance.now() + timeoutMs;
  let dispatched = false;
  const controller = new AbortController();
  let rejectAbort;
  const abortPromise = new Promise((_, reject) => { rejectAbort = reject; });
  const triggerAbort = reason => {
   if (controller.signal.aborted) return;
   controller.abort(reason);
   rejectAbort(reason);
  };
  const checkActive = () => {
   if (!controller.signal.aborted && performance.now() >= deadlineMs) triggerAbort(Error('timeout'));
   if (controller.signal.aborted) throw controller.signal.reason;
  };
  const unknownOutcome = () => trackDispatch && dispatched ? { outcomeUnknown: true } : {};
  const timer = setTimeout(() => triggerAbort(Error('timeout')), timeoutMs);
  const onAbort = () => triggerAbort(signal.reason || Error('aborted'));
  if (signal) {
   if (signal.aborted) {
    clearTimeout(timer);
    return { ok: false, reason: 'aborted', entitlementRequired: false };
   }
   signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
   let token;
   try {
    token = await Promise.race([Promise.resolve().then(() => getAccessToken()), abortPromise]);
   } catch {
    checkActive();
    return { ok: false, reason: 'missing_credentials', entitlementRequired: false };
   }
   checkActive();
   if (typeof token !== 'string' || !token.trim()) {
    return { ok: false, reason: 'missing_credentials', entitlementRequired: false };
   }
   if (deadlineSec !== null) {
    const currentSec = toTimestampSeconds(now());
    if (currentSec === null || deadlineSec <= currentSec) {
     return { ok: false, reason: 'consent_expired', entitlementRequired: false };
    }
   }
   checkActive();
   dispatched = true;
   const pendingFetch = Promise.resolve(fetchImpl(canonicalEndpoint, {
    method: 'POST',
    headers: {
     'content-type': 'application/json',
     authorization: `Bearer ${token.trim()}`
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: controller.signal
   })).then(response => {
    try {
     checkActive();
    } catch (error) {
     void cancelBody(response?.body);
     throw error;
    }
    return response;
   });
   const response = await Promise.race([pendingFetch, abortPromise]);
   try {
    checkActive();
   } catch (error) {
    void cancelBody(response?.body);
    throw error;
   }
   if (response.status === 401 || response.status === 403) {
    void cancelBody(response?.body);
    return { ok: false, reason: 'authentication_failed', statusCode: response.status, entitlementRequired: false };
   }
   if (!response.ok) {
    void cancelBody(response?.body);
    return {
     ok: false, reason: 'provider_http_error', statusCode: response.status, entitlementRequired: false,
     ...(response.status >= 500 && response.status < 600 ? unknownOutcome() : {})
    };
   }
   let payload;
   try {
    payload = await Promise.race([readResponseJSON(response, abortPromise, checkActive), abortPromise]);
   } catch {
    checkActive();
    return { ok: false, reason: 'invalid_provider_response', entitlementRequired: false, ...unknownOutcome() };
   }
   checkActive();
   if (!payload || typeof payload !== 'object') {
    return { ok: false, reason: 'invalid_provider_response', entitlementRequired: false, ...unknownOutcome() };
   }
   if (payload.error) {
    const code = Number(payload.error.code);
    if (code === -32001) {
     return { ok: false, reason: 'subscription_required', errorCode: code, entitlementRequired: true };
    }
    return { ok: false, reason: 'provider_rpc_error', errorCode: Number.isFinite(code) ? code : null, entitlementRequired: false };
   }
   if (!payload.result || typeof payload.result !== 'object') {
    return { ok: false, reason: 'invalid_provider_response', entitlementRequired: false, ...unknownOutcome() };
   }
   return { ok: true, result: payload.result };
  } catch {
   if (signal?.aborted) {
    return { ok: false, reason: 'aborted', entitlementRequired: false, ...unknownOutcome() };
   }
   if (!controller.signal.aborted && performance.now() >= deadlineMs) triggerAbort(Error('timeout'));
   return { ok: false, reason: controller.signal.aborted ? 'timeout' : 'network_error', entitlementRequired: false, ...unknownOutcome() };
  } finally {
   clearTimeout(timer);
   if (signal) signal.removeEventListener('abort', onAbort);
  }
 }

 function parseToolResult(result) {
  if (result.structuredContent && typeof result.structuredContent === 'object') {
   return result.structuredContent;
  }
  const text = result.content?.[0]?.text;
  if (typeof text !== 'string') return null;
  try {
   const parsed = JSON.parse(text);
   return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
   return null;
  }
 }

 async function callTool(name, args, signal, opts) {
  const res = await rpc('tools/call', { name, arguments: args }, signal, opts);
  if (!res.ok) return res;
  if (res.result.isError === true) {
   return { ok: false, reason: 'provider_tool_error', entitlementRequired: false };
  }
  const data = parseToolResult(res.result);
  if (!data) {
   return { ok: false, reason: 'invalid_provider_response', entitlementRequired: false, ...(opts?.trackDispatch ? { outcomeUnknown: true } : {}) };
  }
  return { ok: true, data };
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
   const tools = Array.isArray(res.result.tools) ? res.result.tools : [];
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
    callTool('list_my_cards', cardArgs, signal),
    callTool('list_my_offers', offerArgs, signal)
   ]);
   if (!cardsRes.ok) {
    return deepFreeze({ ok: false, source: 'cardpointers_mcp', reason: cardsRes.reason, entitlementRequired: Boolean(cardsRes.entitlementRequired), cards: [], offers: [], fetchedAt: null });
   }
   if (!offersRes.ok) {
    return deepFreeze({ ok: false, source: 'cardpointers_mcp', reason: offersRes.reason, entitlementRequired: Boolean(offersRes.entitlementRequired), cards: [], offers: [], fetchedAt: null });
   }
   if (!Array.isArray(cardsRes.data.cards) || !Array.isArray(offersRes.data.offers)) {
    return deepFreeze({ ok: false, source: 'cardpointers_mcp', reason: 'invalid_provider_response', entitlementRequired: false, cards: [], offers: [], fetchedAt: null });
   }
   const fetchedSec = toTimestampSeconds(now());
   return deepFreeze({
    ok: true,
    source: 'cardpointers_mcp',
    reason: null,
    entitlementRequired: false,
    cards: cardsRes.data.cards,
    offers: offersRes.data.offers,
    fetchedAt: fetchedSec !== null ? new Date(fetchedSec * 1000).toISOString() : null
   });
  },
  async updateRedemption({ entitlementId, offerId, stableAccountId, targetStatus, idempotencyKey, consentExpiresAt = null, signal } = {}) {
   if (!writeToolName) {
    return deepFreeze({ ok: false, outcome: WRITE_OUTCOME.MANUAL_REQUIRED, reason: 'no_official_write_tool' });
   }
   const caps = await this.discoverCapabilities({ signal });
   if (!caps.available || !caps.writeSupported) {
    return deepFreeze({ ok: false, outcome: WRITE_OUTCOME.MANUAL_REQUIRED, reason: caps.reason || 'no_official_write_tool' });
   }
   const deadlineSec = toTimestampSeconds(consentExpiresAt);
   const res = await callTool(
    writeToolName,
    { entitlementId, offerId: offerId || null, stableAccountId, status: targetStatus, idempotencyKey },
    signal,
    { deadlineSec, trackDispatch: true }
   );
   if (!res.ok) {
    if (res.reason === 'consent_expired') {
     return deepFreeze({ ok: false, outcome: WRITE_OUTCOME.DENIED, reason: 'consent_expired' });
    }
    return deepFreeze({ ok: false, outcome: WRITE_OUTCOME.FAILED, reason: res.reason, ...(res.outcomeUnknown ? { outcomeUnknown: true } : {}) });
   }
   if (res.data.ok === false || res.data.error) {
    return deepFreeze({ ok: false, outcome: WRITE_OUTCOME.FAILED, reason: 'provider_tool_error' });
   }
   const rawReceipt = res.data.receiptId !== undefined && res.data.receiptId !== null ? String(res.data.receiptId).trim() : '';
   const safeReceipt = rawReceipt && !hasPanLikeDigits(res.data.receiptId, 'id') && !hasPanLikeDigits(rawReceipt, 'id')
    ? rawReceipt
    : idempotencyKey;
   return deepFreeze({
    ok: true,
    outcome: WRITE_OUTCOME.UPDATED,
    reason: null,
    providerReceipt: safeReceipt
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
       cards: cardDedup.cards,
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
   let resolvedCards = Array.isArray(cards) ? deduplicateCards(cards).cards : [];
   let promotionGroups = [];
   if (!Array.isArray(resolvedEntitlements)) {
    const offerDedup = deduplicateOffers(offers, resolvedCards);
    resolvedEntitlements = offerDedup.entitlements;
    promotionGroups = offerDedup.promotionGroups;
   }
   const result = reconcileEntitlements({
    entitlements: resolvedEntitlements,
    cards: resolvedCards,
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
   if (!actor || typeof actor.id !== 'string' || !ID_PATTERN.test(actor.id) || hasPanLikeDigits(actor.id)) {
    return deepFreeze({ ok: false, outcome: WRITE_OUTCOME.DENIED, reason: 'invalid_actor' });
   }
   if (!entitlement || typeof entitlement.entitlementId !== 'string' || !entitlement.entitlementId ||
       typeof entitlement.stableAccountId !== 'string' || !entitlement.stableAccountId ||
       hasPanLikeDigits(entitlement.entitlementId) || hasPanLikeDigits(entitlement.stableAccountId)) {
    return deepFreeze({ ok: false, outcome: WRITE_OUTCOME.DENIED, reason: 'invalid_entitlement' });
   }
   if (!VALID_TARGET_STATUSES.has(targetStatus)) {
    return deepFreeze({ ok: false, outcome: WRITE_OUTCOME.DENIED, reason: 'invalid_target_status' });
   }
   if (typeof idempotencyKey !== 'string' || !ID_PATTERN.test(idempotencyKey) || hasPanLikeDigits(idempotencyKey)) {
    return deepFreeze({ ok: false, outcome: WRITE_OUTCOME.DENIED, reason: 'invalid_idempotency_key' });
   }

   // Capture an immutable snapshot of caller inputs before any async step.
   const rawOfferId = Array.isArray(entitlement.sourceOfferIds) && entitlement.sourceOfferIds.length > 0
    ? entitlement.sourceOfferIds[0]
    : (entitlement.offerId ?? null);
   if (rawOfferId !== null && (typeof rawOfferId !== 'string' || !ID_PATTERN.test(rawOfferId) || hasPanLikeDigits(rawOfferId))) {
    return deepFreeze({ ok: false, outcome: WRITE_OUTCOME.DENIED, reason: 'invalid_entitlement' });
   }
   const target = deepFreeze({
    actorId: actor.id,
    entitlementId: entitlement.entitlementId,
    stableAccountId: entitlement.stableAccountId,
    offerId: rawOfferId,
    targetStatus,
    idempotencyKey,
    title: firstText(entitlement, ['title'], 160),
    merchant: firstText(entitlement, ['merchant'], 120),
    cardName: firstText(entitlement, ['cardName'], 120)
   });
   const consentSnapshot = consent && typeof consent === 'object'
    ? {
       consentId: consent.consentId,
       actorId: consent.actorId,
       entitlementId: consent.entitlementId,
       stableAccountId: consent.stableAccountId,
       offerId: consent.offerId ?? null,
       targetStatus: consent.targetStatus,
       expiresAt: consent.expiresAt,
       confirmation: consent.confirmation
      }
    : null;

   if (!allowWrites) {
    return deepFreeze({
     ok: false,
     outcome: WRITE_OUTCOME.MANUAL_REQUIRED,
     reason: 'writes_disabled',
     manualFallback: buildManualFallback('writes_disabled', target)
    });
   }

   if (typeof adapter.updateRedemption !== 'function') {
    return deepFreeze({
     ok: false,
     outcome: WRITE_OUTCOME.MANUAL_REQUIRED,
     reason: 'unsupported_write_capability',
     manualFallback: buildManualFallback('unsupported_write_capability', target)
    });
   }

   const cap = await this.capabilities({ signal });
   if (!cap.writeSupported) {
    const reason = cap.reason || 'unsupported_write_capability';
    return deepFreeze({
     ok: false,
     outcome: WRITE_OUTCOME.MANUAL_REQUIRED,
     reason,
     manualFallback: buildManualFallback(reason, target)
    });
   }

   // Explicit, non-expired, exact-target user consent is required before any write.
   const isExpired = expiresSec => {
    const sec = toTimestampSeconds(now());
    return sec === null || expiresSec === null || expiresSec <= sec;
   };
   const consentExpiresSec = toTimestampSeconds(consentSnapshot?.expiresAt);
   if (!consentSnapshot || typeof consentSnapshot.consentId !== 'string' || !ID_PATTERN.test(consentSnapshot.consentId)) {
    return deepFreeze({ ok: false, outcome: WRITE_OUTCOME.DENIED, reason: 'consent_required' });
   }
   if (isExpired(consentExpiresSec)) {
    return deepFreeze({ ok: false, outcome: WRITE_OUTCOME.DENIED, reason: 'consent_expired' });
   }
   if (consentSnapshot.actorId !== target.actorId ||
       consentSnapshot.entitlementId !== target.entitlementId ||
       consentSnapshot.stableAccountId !== target.stableAccountId ||
       consentSnapshot.offerId !== target.offerId ||
       consentSnapshot.targetStatus !== target.targetStatus) {
    return deepFreeze({ ok: false, outcome: WRITE_OUTCOME.DENIED, reason: 'consent_mismatch' });
   }

   const consentDetails = deepFreeze({
    consentId: consentSnapshot.consentId,
    actorId: target.actorId,
    entitlementId: target.entitlementId,
    stableAccountId: target.stableAccountId,
    offerId: target.offerId,
    targetStatus: target.targetStatus,
    idempotencyKey: target.idempotencyKey,
    expiresAt: consentExpiresSec
   });

   let approved = false;
   try {
    approved = await verifyConsent(actor, consentDetails, consentSnapshot.confirmation) === true;
   } catch {
    approved = false;
   }
   if (!approved) {
    return deepFreeze({ ok: false, outcome: WRITE_OUTCOME.DENIED, reason: 'consent_denied' });
   }
   if (isExpired(consentExpiresSec)) {
    return deepFreeze({ ok: false, outcome: WRITE_OUTCOME.DENIED, reason: 'consent_expired' });
   }

   const fingerprint = JSON.stringify([target.actorId, target.entitlementId, target.stableAccountId, target.offerId, target.targetStatus]);

   const cached = completedReceipts.get(target.idempotencyKey);
   if (cached) {
    if (cached.fingerprint !== fingerprint) {
     return deepFreeze({ ok: false, outcome: WRITE_OUTCOME.CONFLICT, reason: 'idempotency_key_conflict' });
    }
    return deepFreeze({ ...cached.receipt, replayed: true });
   }

   const inflight = inflightWrites.get(target.idempotencyKey);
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
     manualFallback: buildManualFallback('receipt_capacity_exceeded', target)
    });
   }

   const writePromise = (async () => {
    // Yield once so inflightWrites.set completes even if adapter throws synchronously.
    await Promise.resolve();
    try {
     if (isExpired(consentExpiresSec)) {
      return deepFreeze({ ok: false, outcome: WRITE_OUTCOME.DENIED, reason: 'consent_expired' });
     }
     const res = (await adapter.updateRedemption({
      entitlementId: target.entitlementId,
      offerId: target.offerId,
      stableAccountId: target.stableAccountId,
      targetStatus: target.targetStatus,
      idempotencyKey: target.idempotencyKey,
      consentExpiresAt: consentExpiresSec,
      signal
     })) || {};
     if (res.outcome === WRITE_OUTCOME.DENIED) {
      return deepFreeze({
       ok: false,
       outcome: WRITE_OUTCOME.DENIED,
       reason: res.reason || 'consent_denied'
      });
     }
     if (res.outcome === WRITE_OUTCOME.MANUAL_REQUIRED) {
      const reason = res.reason || 'unsupported_write_capability';
      return deepFreeze({
       ok: false,
       outcome: WRITE_OUTCOME.MANUAL_REQUIRED,
       reason,
       manualFallback: buildManualFallback(reason, target)
      });
     }
     if (!res.ok) {
      const reason = res.reason || 'provider_write_failed';
      const receipt = deepFreeze({
       ok: false,
       outcome: WRITE_OUTCOME.FAILED,
       reason,
       ...(res.outcomeUnknown ? { outcomeUnknown: true } : {}),
       manualFallback: buildManualFallback(reason, target)
      });
      if (res.outcomeUnknown) completedReceipts.set(target.idempotencyKey, { fingerprint, receipt });
      return receipt;
     }
     const updatedSec = toTimestampSeconds(now()) ?? consentExpiresSec;
     const receipt = deepFreeze({
      ok: true,
      outcome: WRITE_OUTCOME.UPDATED,
      replayed: false,
      entitlementId: target.entitlementId,
      stableAccountId: target.stableAccountId,
      offerId: target.offerId,
      targetStatus: target.targetStatus,
      idempotencyKey: target.idempotencyKey,
      providerReceipt: res.providerReceipt || target.idempotencyKey,
      updatedAt: new Date(updatedSec * 1000).toISOString()
     });
     completedReceipts.set(target.idempotencyKey, { fingerprint, receipt });
     return receipt;
    } catch {
     return deepFreeze({
      ok: false,
      outcome: WRITE_OUTCOME.FAILED,
      reason: 'provider_write_exception',
      manualFallback: buildManualFallback('provider_write_exception', target)
     });
    } finally {
     inflightWrites.delete(target.idempotencyKey);
    }
   })();

   inflightWrites.set(target.idempotencyKey, { fingerprint, promise: writePromise });
   return writePromise;
  }
 });
}

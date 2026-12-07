// Unmounted, default-off synthetic outbound-call safety, approval and handoff
// workflow (Issue #105). Performs zero network or telephony calls. All owner
// identity and confirmation checks are supplied by a trusted host.
// Do NOT assume iPhone/iOS permits autonomous cellular call audio access.

export const CALL_MODES = Object.freeze({
 DIAL_HANDOFF: 'dial_handoff',
 HUMAN_ASSISTED_SHORTCUT: 'human_assisted_shortcut',
 AUTONOMOUS_TWO_WAY_AI: 'autonomous_two_way_ai'
});

export const USE_CASES = Object.freeze({
 PICKUP_ORDER_INQUIRY: 'pickup_order_inquiry',
 WARRANTY_SUPPORT: 'warranty_support',
 MEMBERSHIP_RECEIPT_INQUIRY: 'membership_receipt_inquiry'
});

export const COMMITMENT_TYPES = Object.freeze({
 PURCHASE_ORDER: 'purchase_order',
 REPAIR_AUTHORIZATION: 'repair_authorization',
 RETURN_OR_ACCOUNT_CHANGE: 'return_or_account_change',
 PAYMENT_SUBMISSION: 'payment_submission'
});

export const DEFAULT_DISCLOSURE_STATEMENT =
 'This call is assisted by an AI coordinator acting on behalf of the caller.';

export const IOS_CAPABILITIES = Object.freeze({
 tel_url_scheme: Object.freeze({
  dialHandoff: true,
  manualConfirmationRequired: true,
  twoWayAiAudio: false,
  ivrAutomation: false,
  zeroIncrementalCost: true
 }),
 ios_shortcuts: Object.freeze({
  dialHandoff: true,
  manualConfirmationRequired: true,
  twoWayAiAudio: false,
  ivrAutomation: false,
  zeroIncrementalCost: true
 }),
 ios_hold_assist: Object.freeze({
  dialHandoff: false,
  manualConfirmationRequired: true,
  twoWayAiAudio: false,
  ivrAutomation: false,
  zeroIncrementalCost: true
 }),
 ios_call_recording: Object.freeze({
  dialHandoff: false,
  manualConfirmationRequired: true,
  twoWayAiAudio: false,
  ivrAutomation: false,
  audibleAnnouncementBuiltIn: true,
  zeroIncrementalCost: true
 }),
 callkit_voip_backend: Object.freeze({
  dialHandoff: false,
  manualConfirmationRequired: false,
  twoWayAiAudio: false,
  ivrAutomation: false,
  requiresExternalPaidPstnProvider: true,
  zeroIncrementalCost: false
 })
});

const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const E164_PATTERN = /^\+[1-9]\d{6,14}$/;
const SHORTCUT_NAME_PATTERN = /^[A-Za-z0-9 _-]{1,64}$/;
const DEFAULT_SHORTCUT_NAME = 'FamilyHub Call Handoff';
const MIN_SENSITIVE_VALUE_LENGTH = 4;
const MAX_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;
const ALLOWED_MODES = new Set(Object.values(CALL_MODES));
const ALLOWED_USE_CASES = new Set(Object.values(USE_CASES));
const ALLOWED_COMMITMENTS = new Set(Object.values(COMMITMENT_TYPES));
const APPROVABLE_SENSITIVE_FIELDS = new Set(['membership_id', 'serial_number']);
const BLOCKED_SENSITIVE_FIELDS = new Set([
 'payment_details',
 'card_number',
 'card_no',
 'credit_card',
 'credit_card_number',
 'credit_card_no',
 'debit_card',
 'debit_card_number',
 'debit_card_no',
 'payment_card',
 'payment_card_number',
 'payment_card_no',
 'cvv',
 'cvc',
 'csc',
 'ssn',
 'social_security_number',
 'pin',
 'pin_code',
 'iban',
 'bank_account',
 'bank_account_number',
 'bank_account_no',
 'account_number',
 'account_no',
 'routing',
 'routing_number',
 'routing_no'
]);
const FAILED_PROVIDER_STATUSES = new Set(['no_answer', 'busy', 'voicemail', 'failed']);
const SUCCESS_PROVIDER_STATUSES = new Set(['handoff_ready', 'completed']);

const USE_CASE_ALTERNATIVES = Object.freeze({
 [USE_CASES.PICKUP_ORDER_INQUIRY]: Object.freeze([
  'Check merchant online ordering or web menu at $0 incremental cost',
  'Use iPhone dial_handoff or human_assisted_shortcut with owner-conducted call'
 ]),
 [USE_CASES.WARRANTY_SUPPORT]: Object.freeze([
  'Use manufacturer online warranty lookup or support chat/email at $0 incremental cost',
  'Use iPhone dial_handoff with iOS Hold Assist for human-conducted support call'
 ]),
 [USE_CASES.MEMBERSHIP_RECEIPT_INQUIRY]: Object.freeze([
  'Check Costco web/app Orders & Purchases -> In-Warehouse Receipts at $0 incremental cost',
  'Use iPhone dial_handoff with owner verification at the membership desk'
 ])
});

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const normalizeFieldKey = key =>
 typeof key === 'string'
  ? key
     .trim()
     .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
     .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
     .replace(/[\s-]+/g, '_')
     .replace(/_+/g, '_')
     .replace(/^_|_$/g, '')
     .toLowerCase()
  : '';

async function sha256Hex(value) {
 const bytes = new TextEncoder().encode(JSON.stringify(value));
 const hash = await crypto.subtle.digest('SHA-256', bytes);
 return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

const PAYMENT_CARD_PATTERN = /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/;
const LABELED_FINANCIAL_CREDENTIAL_PATTERN =
 /\b(?:(?:credit|debit|payment)\s+card(?:\s*(?:number|no|#))?|card(?:\s*(?:number|no|#))|routing(?:\s*(?:number|no|#))?|bank\s+account(?:\s*(?:number|no|#))?|account(?:\s*(?:number|no|#))|cvv|cvc|csc|ssn|pin|iban)\s*[:=#-]?\s*(?=[A-Za-z0-9\s-]*\d)[A-Za-z0-9][A-Za-z0-9\s-]{2,}/i;

export function redactSensitiveText(text, extraSecrets = []) {
 if (typeof text !== 'string') return '';
 let out = text;
 if (Array.isArray(extraSecrets)) {
  const secrets = [
   ...new Set(
    extraSecrets
     .filter(s => typeof s === 'string')
     .map(s => s.trim())
     .filter(s => s.length >= MIN_SENSITIVE_VALUE_LENGTH)
   )
  ].sort((a, b) => b.length - a.length);
  for (const secret of secrets) {
   out = out.replace(new RegExp(escapeRegex(secret), 'gi'), '[REDACTED]');
   const compactDigits = secret.replace(/[\s-]+/g, '');
   if (/^\d{4,}$/.test(compactDigits)) {
    const groupedPattern = `(?<!\\d)${compactDigits.split('').join('[\\s-]?')}(?!\\d)`;
    out = out.replace(new RegExp(groupedPattern, 'g'), '[REDACTED]');
   }
  }
 }
 // Payment card-like numbers (13-19 digits with optional spaces or hyphens).
 out = out.replace(new RegExp(PAYMENT_CARD_PATTERN.source, 'g'), '[REDACTED_PAYMENT]');
 // Labeled sensitive identifiers containing digits (membership, serial, card, account, routing, CVV, SSN, PIN).
 out = out.replace(
  /\b(membership(?:\s*(?:id|number|no|#))?|member(?:\s*(?:id|number|no|#))?|serial(?:\s*(?:number|no|#))?|s\/n|card(?:\s*(?:number|no|#))?|account(?:\s*(?:number|no|#))?|routing(?:\s*(?:number|no|#))?)\s*[:=#-]?\s*(?=[A-Za-z0-9-]*\d)[A-Za-z0-9][A-Za-z0-9-]{2,}/gi,
  '$1: [REDACTED]'
 );
 out = out.replace(
  /\b(cvv|cvc|ssn|pin)\s*[:=#-]?\s*\d[\d-]{2,}/gi,
  '$1: [REDACTED]'
 );
 return out;
}

export function sanitizePayload(value, extraSecrets = []) {
 if (typeof value === 'string') return redactSensitiveText(value, extraSecrets);
 if ((typeof value === 'number' && Number.isFinite(value)) || typeof value === 'bigint') {
  const asText = String(value);
  const redacted = redactSensitiveText(asText, extraSecrets);
  return redacted === asText ? value : redacted;
 }
 if (Array.isArray(value)) return value.map(item => sanitizePayload(item, extraSecrets));
 if (isPlainObject(value)) {
  const clean = {};
  for (const [key, entry] of Object.entries(value)) {
   const redactedKey = redactSensitiveText(key, extraSecrets);
   let targetKey = redactedKey;
   if (Object.hasOwn(clean, targetKey)) {
    let suffix = 2;
    while (Object.hasOwn(clean, `${redactedKey}_${suffix}`)) suffix++;
    targetKey = `${redactedKey}_${suffix}`;
   }
   const normalizedKey = normalizeFieldKey(key);
   if (BLOCKED_SENSITIVE_FIELDS.has(normalizedKey) || APPROVABLE_SENSITIVE_FIELDS.has(normalizedKey)) {
    clean[targetKey] = '[REDACTED]';
   } else {
    clean[targetKey] = sanitizePayload(entry, extraSecrets);
   }
  }
  return clean;
 }
 return value;
}

function deepFreeze(value) {
 if (value && typeof value === 'object' && !Object.isFrozen(value)) {
  Object.freeze(value);
  for (const entry of Object.values(value)) deepFreeze(entry);
 }
 return value;
}

function normalizeBusinessHours(hours) {
 if (!isPlainObject(hours)) {
  throw Error('Invalid business hours specification');
 }
 const { timezoneOffsetMinutes = 0, days, openMinute, closeMinute } = hours;
 if (
  !Number.isSafeInteger(timezoneOffsetMinutes) ||
  timezoneOffsetMinutes < -720 ||
  timezoneOffsetMinutes > 840 ||
  !Array.isArray(days) ||
  days.some(d => !Number.isSafeInteger(d) || d < 0 || d > 6) ||
  !Number.isSafeInteger(openMinute) ||
  !Number.isSafeInteger(closeMinute) ||
  openMinute < 0 ||
  openMinute >= 1440 ||
  closeMinute <= openMinute ||
  closeMinute > 1440
 ) {
  throw Error('Invalid business hours specification');
 }
 return Object.freeze({
  timezoneOffsetMinutes,
  days: Object.freeze([...new Set(days)].sort((a, b) => a - b)),
  openMinute,
  closeMinute
 });
}

export function isWithinBusinessHours(hours, timestampMs) {
 if (!Number.isFinite(timestampMs)) {
  throw Error('Invalid business hours specification');
 }
 const { timezoneOffsetMinutes, days, openMinute, closeMinute } = normalizeBusinessHours(hours);
 const daySet = new Set(days);
 const offsetMs = timezoneOffsetMinutes * 60 * 1000;
 const local = new Date(timestampMs + offsetMs);
 const localDay = local.getUTCDay();
 const localMinute = local.getUTCHours() * 60 + local.getUTCMinutes();
 if (daySet.has(localDay) && localMinute >= openMinute && localMinute < closeMinute) {
  return Object.freeze({ open: true, reason: null, nextOpenAt: null });
 }
 let nextOpenAt = null;
 if (daySet.size > 0) {
  const localMidnightMs =
   Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - offsetMs;
  for (let delta = 0; delta <= 7; delta++) {
   const candidateDay = (localDay + delta) % 7;
   if (!daySet.has(candidateDay)) continue;
   const candidateMs = localMidnightMs + delta * 86400000 + openMinute * 60000;
   if (candidateMs > timestampMs) {
    nextOpenAt = new Date(candidateMs).toISOString();
    break;
   }
  }
 }
 return Object.freeze({ open: false, reason: 'closed_hours', nextOpenAt });
}

export function buildDialHandoff({
 destinationName,
 destinationNumber,
 useCase,
 mode,
 brief,
 shortcutName = DEFAULT_SHORTCUT_NAME,
 disclosureStatement = DEFAULT_DISCLOSURE_STATEMENT,
 extraSecrets = []
} = {}) {
 if (
  typeof destinationName !== 'string' ||
  !destinationName.trim() ||
  destinationName.length > 120 ||
  typeof destinationNumber !== 'string' ||
  !E164_PATTERN.test(destinationNumber) ||
  !ALLOWED_USE_CASES.has(useCase) ||
  (mode !== CALL_MODES.DIAL_HANDOFF && mode !== CALL_MODES.HUMAN_ASSISTED_SHORTCUT) ||
  typeof brief !== 'string' ||
  !brief.trim() ||
  brief.length > 2000 ||
  typeof shortcutName !== 'string' ||
  !shortcutName.trim() ||
  !SHORTCUT_NAME_PATTERN.test(shortcutName) ||
  typeof disclosureStatement !== 'string' ||
  disclosureStatement.trim() !== DEFAULT_DISCLOSURE_STATEMENT
 ) {
  throw Error('Invalid dial handoff parameters');
 }
 if (redactSensitiveText(shortcutName, extraSecrets) !== shortcutName) {
  throw Error('Shortcut name must not contain sensitive information');
 }
 const redactedDestinationName = redactSensitiveText(destinationName.trim(), extraSecrets);
 const redactedDisclosure = redactSensitiveText(disclosureStatement.trim(), extraSecrets);
 const redactedBrief = redactSensitiveText(brief.trim(), extraSecrets);
 const telUrl = `tel:${destinationNumber}`;
 const shortcutText = `${redactedDestinationName} (${destinationNumber}) | ${redactedDisclosure} | ${redactedBrief}`;
 const shortcutUrl =
  mode === CALL_MODES.HUMAN_ASSISTED_SHORTCUT
   ? `shortcuts://run-shortcut?name=${encodeURIComponent(shortcutName)}&input=text&text=${encodeURIComponent(shortcutText)}`
   : null;
 return Object.freeze({
  mode,
  destinationName: redactedDestinationName,
  destinationNumber,
  useCase,
  telUrl,
  shortcutUrl,
  disclosureStatement: redactedDisclosure,
  redactedBrief,
  manualConfirmationRequired: true,
  twoWayAiAudioAvailable: false,
  incrementalCostUsd: 0
 });
}

function collectSecrets(sensitiveValues) {
 if (!isPlainObject(sensitiveValues)) return [];
 return Object.values(sensitiveValues)
  .filter(v => typeof v === 'string')
  .map(v => v.trim())
  .filter(v => v.length >= MIN_SENSITIVE_VALUE_LENGTH);
}

function defaultFollowUpsForUseCase(useCase, hasPendingCommitment) {
 if (useCase === USE_CASES.PICKUP_ORDER_INQUIRY) {
  return hasPendingCommitment
   ? [
      {
       action: 'request_owner_order_approval',
       reason: 'Explicit separate approval is required before placing a pickup food order.',
       requiresOwnerApproval: true
      }
     ]
   : [
      {
       action: 'review_quote_and_pickup_window',
       reason: 'Review quoted customization, price and pickup time before deciding to order.',
       requiresOwnerApproval: false
      }
     ];
 }
 if (useCase === USE_CASES.WARRANTY_SUPPORT) {
  return hasPendingCommitment
   ? [
      {
       action: 'request_owner_repair_authorization',
       reason: 'Explicit separate authorization is required before scheduling a repair or shipment.',
       requiresOwnerApproval: true
      }
     ]
   : [
      {
       action: 'review_warranty_troubleshooting_notes',
       reason: 'Review warranty eligibility and troubleshooting steps before authorizing repair.',
       requiresOwnerApproval: false
      }
     ];
 }
 return [
  {
   action: 'review_receipt_and_return_eligibility',
   reason: 'Confirm original purchase date/receipt and decide next return step.',
   requiresOwnerApproval: hasPendingCommitment
  }
 ];
}

export function createOutboundCallWorkflow({
 enabled = false,
 resolveOwner,
 verifyApproval,
 provider = null,
 now = () => Date.now(),
 maxRequests = 128
} = {}) {
 if (
  typeof enabled !== 'boolean' ||
  typeof resolveOwner !== 'function' ||
  typeof verifyApproval !== 'function' ||
  (provider !== null && (!isPlainObject(provider) || typeof provider.dispatch !== 'function')) ||
  typeof now !== 'function' ||
  !Number.isSafeInteger(maxRequests) ||
  maxRequests < 1 ||
  maxRequests > 1000
 ) {
  throw Error('Invalid outbound call workflow configuration');
 }

 const approvals = new Map();
 const commitmentApprovals = new Map();
 const pendingApprovalIds = new Set();
 const pendingCommitmentApprovalIds = new Set();
 const callReceipts = new Map();
 const callSecrets = new Map();
 const inFlightCalls = new Set();
 const commitmentReceipts = new Map();
 const inFlightCommitments = new Set();
 const auditLogs = new Map();

 async function requireOwner(session) {
  try {
   const actor = await resolveOwner(session);
   if (!actor || typeof actor.id !== 'string' || !ID_PATTERN.test(actor.id) || actor.role !== 'owner') {
    return null;
   }
   return actor;
  } catch {
   return null;
  }
 }

 function recordAudit(ownerId, entry, secrets = []) {
  let entries = auditLogs.get(ownerId);
  if (!entries) {
   entries = [];
   auditLogs.set(ownerId, entries);
  }
  if (entries.length >= maxRequests * 4) entries.shift();
  entries.push(deepFreeze({ ...sanitizePayload(entry, secrets), ownerId, recordedAt: now() }));
 }

 return Object.freeze({
  getCapabilities() {
   return Object.freeze({
    enabled,
    defaultOff: true,
    autonomousIphoneAudioSupported: false,
    zeroIncrementalCostDefault: true,
    paths: IOS_CAPABILITIES
   });
  },

  async approveCallScope(session, grant = {}) {
   const actor = await requireOwner(session);
   if (!actor) return { ok: false, code: 'unauthorized', error: 'Verified owner authorization is required.' };
   if (!isPlainObject(grant)) return { ok: false, code: 'invalid_input', error: 'Invalid approval grant.' };
   if (grant.allowPurchaseOrCommitment === true) {
    return {
     ok: false,
     code: 'commitment_requires_separate_approval',
     error: 'Call scope approvals cannot authorize purchases or commitments; use separate commitment approval.'
    };
   }
   if (grant.mode === CALL_MODES.AUTONOMOUS_TWO_WAY_AI) {
    return {
     ok: false,
     code: 'ios_audio_access_unsupported',
     error: 'iPhone cellular calls do not permit autonomous third-party two-way AI audio access.',
     alternatives: USE_CASE_ALTERNATIVES[grant.useCase] || []
    };
   }
   const timestamp = now();
   const {
    approvalId,
    destinationName,
    destinationNumber,
    useCase,
    mode,
    scopeSummary,
    shortcutName = DEFAULT_SHORTCUT_NAME,
    expiresAt,
    discloseAiIdentity,
    allowedSensitiveFields = [],
    recording = { enabled: false },
    confirmation
   } = grant;

   if (
    typeof approvalId !== 'string' ||
    !ID_PATTERN.test(approvalId) ||
    typeof destinationName !== 'string' ||
    !destinationName.trim() ||
    destinationName.length > 120 ||
    typeof destinationNumber !== 'string' ||
    !E164_PATTERN.test(destinationNumber) ||
    !ALLOWED_USE_CASES.has(useCase) ||
    !ALLOWED_MODES.has(mode) ||
    typeof scopeSummary !== 'string' ||
    !scopeSummary.trim() ||
    scopeSummary.length > 500 ||
    typeof shortcutName !== 'string' ||
    !shortcutName.trim() ||
    !SHORTCUT_NAME_PATTERN.test(shortcutName) ||
    redactSensitiveText(shortcutName) !== shortcutName ||
    !Number.isSafeInteger(timestamp) ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= timestamp ||
    expiresAt > timestamp + MAX_APPROVAL_TTL_MS ||
    !Array.isArray(allowedSensitiveFields) ||
    !isPlainObject(recording)
   ) {
    return { ok: false, code: 'invalid_input', error: 'Invalid call approval parameters.' };
   }

   if (discloseAiIdentity !== true) {
    return {
     ok: false,
     code: 'disclosure_required',
     error: 'AI identity disclosure must be explicitly enabled for outbound call assistance.'
    };
   }

   for (const field of allowedSensitiveFields) {
    if (BLOCKED_SENSITIVE_FIELDS.has(normalizeFieldKey(field))) {
     return {
      ok: false,
      code: 'payment_disclosure_blocked',
      error: 'Payment and financial credentials cannot be approved for outbound call disclosure.'
     };
    }
    if (!APPROVABLE_SENSITIVE_FIELDS.has(field)) {
     return {
      ok: false,
      code: 'invalid_sensitive_field',
      error: 'Unsupported sensitive field requested in call scope.'
     };
    }
   }

   const recordingEnabled = recording.enabled === true;
   let recordingPolicy;
   if (recordingEnabled) {
    if (
     recording.allPartyConsentConfirmed !== true ||
     recording.announcementRequired !== true ||
     typeof recording.jurisdictionNote !== 'string' ||
     !recording.jurisdictionNote.trim() ||
     recording.jurisdictionNote.length > 500
    ) {
     return {
      ok: false,
      code: 'recording_consent_required',
      error: 'Call recording is off by default and requires explicit all-party consent, announcement and jurisdiction confirmation.'
     };
    }
    recordingPolicy = Object.freeze({
     enabled: true,
     allPartyConsentConfirmed: true,
     announcementRequired: true,
     jurisdictionNote: redactSensitiveText(recording.jurisdictionNote.trim())
    });
   } else {
    recordingPolicy = Object.freeze({
     enabled: false,
     allPartyConsentConfirmed: false,
     announcementRequired: false,
     jurisdictionNote: null
    });
   }

   if (
    approvals.has(approvalId) ||
    commitmentApprovals.has(approvalId) ||
    pendingApprovalIds.has(approvalId) ||
    pendingCommitmentApprovalIds.has(approvalId)
   ) {
    return { ok: false, code: 'approval_replay', error: 'Approval ID has already been used.' };
   }
   if (approvals.size + pendingApprovalIds.size >= maxRequests) {
    return { ok: false, code: 'capacity_exceeded', error: 'Approval capacity limit reached.' };
   }

   const normalizedFields = [...new Set(allowedSensitiveFields)].sort();
   const exactDetails = Object.freeze({
    kind: 'call_scope',
    approvalId,
    destinationName: redactSensitiveText(destinationName.trim()),
    destinationNumber,
    useCase,
    mode,
    scopeSummary: redactSensitiveText(scopeSummary.trim()),
    shortcutName,
    discloseAiIdentity: true,
    allowedSensitiveFields: Object.freeze(normalizedFields),
    recording: recordingPolicy,
    expiresAt
   });

   pendingApprovalIds.add(approvalId);
   let confirmed = false;
   try {
    try {
     confirmed = (await verifyApproval(session, actor.id, exactDetails, confirmation)) === true;
    } catch {
     confirmed = false;
    }
    if (!confirmed) {
     return { ok: false, code: 'approval_confirmation_failed', error: 'Exact owner confirmation failed.' };
    }
    if (approvals.has(approvalId) || commitmentApprovals.has(approvalId)) {
     return { ok: false, code: 'approval_replay', error: 'Approval ID has already been used.' };
    }
    if (approvals.size >= maxRequests) {
     return { ok: false, code: 'capacity_exceeded', error: 'Approval capacity limit reached.' };
    }

    const record = {
     ...exactDetails,
     ownerId: actor.id,
     revoked: false,
     createdAt: timestamp
    };
    approvals.set(approvalId, record);
    recordAudit(actor.id, {
     event: 'call_scope_approved',
     approvalId,
     destinationName: record.destinationName,
     useCase,
     mode,
     recordingEnabled: recordingPolicy.enabled
    });
    return Object.freeze({ ok: true, approval: exactDetails });
   } finally {
    pendingApprovalIds.delete(approvalId);
   }
  },

  async executeCall(session, request = {}) {
   if (!enabled) {
    return {
     ok: false,
     code: 'feature_disabled',
     error: 'Outbound calling workflow is disabled by default.'
    };
   }
   const actor = await requireOwner(session);
   if (!actor) return { ok: false, code: 'unauthorized', error: 'Verified owner authorization is required.' };
   if (!isPlainObject(request)) return { ok: false, code: 'invalid_input', error: 'Invalid call request.' };

   const {
    requestId,
    approvalId,
    destinationName,
    destinationNumber,
    useCase,
    mode,
    brief,
    shortcutName = DEFAULT_SHORTCUT_NAME,
    discloseAiIdentity,
    disclosureStatement = DEFAULT_DISCLOSURE_STATEMENT,
    recording = { enabled: false },
    sensitiveValues = {},
    requestedCommitments = [],
    businessHours = null
   } = request;

   if (
    typeof requestId !== 'string' ||
    !ID_PATTERN.test(requestId) ||
    typeof approvalId !== 'string' ||
    !ID_PATTERN.test(approvalId) ||
    typeof destinationName !== 'string' ||
    !destinationName.trim() ||
    destinationName.length > 120 ||
    typeof destinationNumber !== 'string' ||
    !E164_PATTERN.test(destinationNumber) ||
    !ALLOWED_USE_CASES.has(useCase) ||
    !ALLOWED_MODES.has(mode) ||
    typeof brief !== 'string' ||
    !brief.trim() ||
    brief.length > 2000 ||
    typeof shortcutName !== 'string' ||
    !shortcutName.trim() ||
    !SHORTCUT_NAME_PATTERN.test(shortcutName) ||
    typeof disclosureStatement !== 'string' ||
    !isPlainObject(recording) ||
    !isPlainObject(sensitiveValues) ||
    !Array.isArray(requestedCommitments)
   ) {
    return { ok: false, code: 'invalid_input', error: 'Invalid call execution parameters.' };
   }

   if (mode === CALL_MODES.AUTONOMOUS_TWO_WAY_AI) {
    return {
     ok: false,
     code: 'ios_audio_access_unsupported',
     error: 'iPhone cellular calls do not permit autonomous third-party two-way AI audio access.',
     alternatives: USE_CASE_ALTERNATIVES[useCase]
    };
   }

   const secrets = collectSecrets(sensitiveValues);

   if (requestedCommitments.length > 0) {
    recordAudit(actor.id, { event: 'commitment_blocked_in_call', requestId, useCase, count: requestedCommitments.length }, secrets);
    return {
     ok: false,
     code: 'commitment_requires_separate_approval',
     error: 'Purchases and commitments are blocked during outbound calls without a separate exact commitment approval.'
    };
   }

   const normalizedSensitiveEntries = [];
   for (const [field, value] of Object.entries(sensitiveValues).sort(([a], [b]) => a.localeCompare(b))) {
    if (BLOCKED_SENSITIVE_FIELDS.has(normalizeFieldKey(field))) {
     return {
      ok: false,
      code: 'payment_disclosure_blocked',
      error: 'Payment and financial credentials cannot be disclosed in an outbound call.'
     };
    }
    if (typeof value !== 'string' || value.trim().length < MIN_SENSITIVE_VALUE_LENGTH) {
     return {
      ok: false,
      code: 'invalid_input',
      error: `Sensitive verification values must be strings of at least ${MIN_SENSITIVE_VALUE_LENGTH} characters.`
     };
    }
    const trimmedValue = value.trim();
    if (PAYMENT_CARD_PATTERN.test(trimmedValue) || LABELED_FINANCIAL_CREDENTIAL_PATTERN.test(trimmedValue)) {
     return {
      ok: false,
      code: 'payment_disclosure_blocked',
      error: 'Payment and financial credentials cannot be disclosed in an outbound call.'
     };
    }
    normalizedSensitiveEntries.push([field, trimmedValue]);
   }

   let normalizedHours = null;
   if (businessHours !== null) {
    try {
     normalizedHours = normalizeBusinessHours(businessHours);
    } catch {
     return { ok: false, code: 'invalid_input', error: 'Invalid business hours configuration.' };
    }
   }

   const wantsRecording = recording.enabled === true;
   const requestJurisdictionNote =
    recording.jurisdictionNote === undefined
     ? undefined
     : typeof recording.jurisdictionNote === 'string'
       ? recording.jurisdictionNote.trim()
       : null;

   const receiptKey = `${actor.id}:${requestId}`;
   const fingerprint = await sha256Hex({
    ownerId: actor.id,
    approvalId,
    destinationName: destinationName.trim(),
    destinationNumber,
    useCase,
    mode,
    brief: brief.trim(),
    shortcutName,
    discloseAiIdentity: discloseAiIdentity === true,
    disclosureStatement: disclosureStatement.trim(),
    recording: {
     enabled: wantsRecording,
     allPartyConsentConfirmed: recording.allPartyConsentConfirmed === true,
     announcementRequired: recording.announcementRequired === true,
     jurisdictionNote: requestJurisdictionNote ?? null
    },
    sensitiveValues: normalizedSensitiveEntries,
    businessHours: normalizedHours
   });

   if (inFlightCalls.has(receiptKey)) {
    return {
     ok: false,
     code: 'duplicate_in_flight',
     error: 'Call request is already in progress; do not double-dial.'
    };
   }
   const existing = callReceipts.get(receiptKey);
   if (existing) {
    if (existing.ownerId !== actor.id) {
     return { ok: false, code: 'unauthorized', error: 'Verified owner authorization is required.' };
    }
    if (existing.fingerprint !== fingerprint) {
     return {
      ok: false,
      code: 'idempotency_conflict',
      error: 'Request ID already used for a different call request.'
     };
    }
    return Object.freeze({ ...existing.response, idempotentReplay: true });
   }
   if (callReceipts.size + inFlightCalls.size >= maxRequests) {
    return { ok: false, code: 'capacity_exceeded', error: 'Call request capacity limit reached.' };
   }

   const approval = approvals.get(approvalId);
   const timestamp = now();
   if (!approval || approval.ownerId !== actor.id) {
    return { ok: false, code: 'approval_missing', error: 'Explicit per-destination call approval is required.' };
   }
   if (approval.revoked || approval.expiresAt <= timestamp) {
    return { ok: false, code: 'approval_expired', error: 'Call approval has expired or been revoked.' };
   }
   if (
    approval.destinationNumber !== destinationNumber ||
    approval.destinationName !== redactSensitiveText(destinationName.trim(), secrets) ||
    approval.useCase !== useCase ||
    approval.mode !== mode ||
    approval.shortcutName !== shortcutName ||
    redactSensitiveText(brief.trim(), secrets) !== approval.scopeSummary
   ) {
    return {
     ok: false,
     code: 'approval_mismatch',
     error: 'Call request does not match the approved destination, scope, shortcut or call mode.'
    };
   }

   if (discloseAiIdentity !== true || disclosureStatement.trim() !== DEFAULT_DISCLOSURE_STATEMENT) {
    return {
     ok: false,
     code: 'disclosure_required',
     error: 'Standard AI identity disclosure is required before initiating call handoff.'
    };
   }

   if (wantsRecording) {
    const jurisdictionMismatch =
     requestJurisdictionNote !== undefined &&
     (requestJurisdictionNote === null ||
      !requestJurisdictionNote ||
      redactSensitiveText(requestJurisdictionNote, secrets) !== approval.recording.jurisdictionNote);
    if (
     approval.recording.enabled !== true ||
     recording.allPartyConsentConfirmed !== true ||
     recording.announcementRequired !== true ||
     jurisdictionMismatch
    ) {
     return {
      ok: false,
      code: 'recording_consent_required',
      error: 'Call recording cannot be enabled without approved all-party consent, announcement and matching jurisdiction policy.'
     };
    }
   }

   const approvedFieldSet = new Set(approval.allowedSensitiveFields);
   const protectedVerificationFields = {};
   for (const [field, value] of normalizedSensitiveEntries) {
    if (!approvedFieldSet.has(field)) {
     return {
      ok: false,
      code: 'sensitive_field_not_approved',
      error: `Sensitive field "${field}" is not approved for this call scope.`
     };
    }
    protectedVerificationFields[field] = value;
   }

   const safeDestinationName = redactSensitiveText(approval.destinationName, secrets);

   if (normalizedHours !== null) {
    const hoursCheck = isWithinBusinessHours(normalizedHours, timestamp);
    if (!hoursCheck.open) {
     if (callReceipts.size + inFlightCalls.size >= maxRequests) {
      return { ok: false, code: 'capacity_exceeded', error: 'Call request capacity limit reached.' };
     }
     const closedResponse = deepFreeze({
      ok: false,
      code: 'closed_hours',
      error: 'Destination is currently outside business hours; no call was placed.',
      outcome: {
       requestId,
       status: 'closed_hours',
       destinationName: safeDestinationName,
       useCase,
       mode,
       nextOpenAt: hoursCheck.nextOpenAt,
       retryAutomatically: false,
       disclosureApplied: false,
       recordingApplied: false,
       summary: `${safeDestinationName} is currently closed.${hoursCheck.nextOpenAt ? ` Next open window: ${hoursCheck.nextOpenAt}.` : ''}`,
       followUpActions: [
        {
         action: 'schedule_retry_at_open',
         reason: hoursCheck.nextOpenAt
          ? `Retry with owner approval after ${hoursCheck.nextOpenAt}.`
          : 'Confirm destination operating hours before retrying.',
         requiresOwnerApproval: true
        },
        {
         action: 'check_online_alternative',
         reason: USE_CASE_ALTERNATIVES[useCase][0],
         requiresOwnerApproval: false
        }
       ]
      }
     });
     callReceipts.set(
      receiptKey,
      Object.freeze({ ownerId: actor.id, fingerprint, completed: false, response: closedResponse })
     );
     recordAudit(
      actor.id,
      { event: 'call_blocked_closed_hours', requestId, approvalId, useCase, nextOpenAt: hoursCheck.nextOpenAt },
      secrets
     );
     return closedResponse;
    }
   }

   if (!provider) {
    return {
     ok: false,
     code: 'provider_unavailable',
     error: 'No synthetic call handoff provider is configured.'
    };
   }

   let handoff;
   try {
    handoff = buildDialHandoff({
     destinationName: safeDestinationName,
     destinationNumber,
     useCase,
     mode,
     brief: approval.scopeSummary,
     shortcutName: approval.shortcutName,
     disclosureStatement,
     extraSecrets: secrets
    });
   } catch {
    return { ok: false, code: 'invalid_input', error: 'Invalid handoff brief or shortcut parameters.' };
   }

   if (inFlightCalls.has(receiptKey)) {
    return {
     ok: false,
     code: 'duplicate_in_flight',
     error: 'Call request is already in progress; do not double-dial.'
    };
   }
   if (callReceipts.size + inFlightCalls.size >= maxRequests) {
    return { ok: false, code: 'capacity_exceeded', error: 'Call request capacity limit reached.' };
   }

   inFlightCalls.add(receiptKey);
   try {
    const providerResult = await provider.dispatch(
     Object.freeze({
      ownerId: actor.id,
      ownerScopedCallId: receiptKey,
      requestId,
      approvalId,
      approvedScope: approval.scopeSummary,
      handoff,
      recording: wantsRecording
       ? approval.recording
       : Object.freeze({
          enabled: false,
          allPartyConsentConfirmed: false,
          announcementRequired: false,
          jurisdictionNote: null
         }),
      // Protected verification values are passed only when explicitly approved
      // and never written to handoff URLs, outcomes or audit logs.
      protectedVerificationFields: Object.freeze({ ...protectedVerificationFields, doNotLog: true })
     })
    );

    if (!isPlainObject(providerResult) || typeof providerResult.status !== 'string') {
     throw Error('Invalid provider response');
    }

    if (FAILED_PROVIDER_STATUSES.has(providerResult.status)) {
     const failedResponse = deepFreeze({
      ok: false,
      code: 'call_failed',
      error: `Synthetic call did not complete (${providerResult.status}). Do not auto-retry.`,
      outcome: {
       requestId,
       callId:
        typeof providerResult.callId === 'string'
         ? redactSensitiveText(providerResult.callId, secrets)
         : null,
       status: providerResult.status,
       destinationName: safeDestinationName,
       useCase,
       mode,
       retryAutomatically: false,
       disclosureApplied: true,
       recordingApplied: false,
       summary: redactSensitiveText(
        typeof providerResult.summary === 'string' && providerResult.summary.trim()
         ? providerResult.summary
         : `Call ended with status: ${providerResult.status}.`,
        secrets
       ),
       followUpActions: [
        {
         action: 'manual_retry_decision',
         reason: `Call ended with ${providerResult.status}; confirm with owner before trying again.`,
         requiresOwnerApproval: true
        },
        {
         action: 'check_online_alternative',
         reason: USE_CASE_ALTERNATIVES[useCase][0],
         requiresOwnerApproval: false
        }
       ]
      }
     });
     callReceipts.set(
      receiptKey,
      Object.freeze({ ownerId: actor.id, fingerprint, completed: false, response: failedResponse })
     );
     recordAudit(actor.id, { event: 'call_failed', requestId, approvalId, status: providerResult.status, useCase }, secrets);
     return failedResponse;
    }

    if (!SUCCESS_PROVIDER_STATUSES.has(providerResult.status)) {
     throw Error('Unsupported provider status');
    }

    const commitmentBlocked =
     providerResult.purchaseExecuted === true || Boolean(providerResult.attemptedCommitment);
    const pendingApproval = isPlainObject(providerResult.pendingApproval)
     ? sanitizePayload(providerResult.pendingApproval, secrets)
     : null;
    const rawFollowUps = Array.isArray(providerResult.followUpActions)
     ? sanitizePayload(providerResult.followUpActions, secrets)
     : defaultFollowUpsForUseCase(useCase, Boolean(pendingApproval) || commitmentBlocked);

    const safeCallId =
     typeof providerResult.callId === 'string'
      ? redactSensitiveText(providerResult.callId, secrets)
      : `syn-${requestId}`;

    const isCompleted = providerResult.status === 'completed';
    const outcome = deepFreeze({
     requestId,
     callId: safeCallId,
     status: providerResult.status,
     destinationName: safeDestinationName,
     useCase,
     mode,
     completedAt: new Date(now()).toISOString(),
     disclosureApplied: true,
     recordingApplied: wantsRecording,
     commitmentBlocked,
     handoff,
     summary: redactSensitiveText(
      typeof providerResult.summary === 'string' && providerResult.summary.trim()
       ? providerResult.summary
       : 'Synthetic dial handoff prepared and recorded.',
      secrets
     ),
     facts: sanitizePayload(isPlainObject(providerResult.facts) ? providerResult.facts : {}, secrets),
     pendingApproval,
     followUpActions: rawFollowUps
    });

    const response = deepFreeze({ ok: true, outcome });
    callReceipts.set(
     receiptKey,
     Object.freeze({ ownerId: actor.id, fingerprint, completed: isCompleted, response })
    );
    if (isCompleted && secrets.length > 0) {
     callSecrets.set(receiptKey, Object.freeze([...secrets]));
    }
    recordAudit(
     actor.id,
     {
      event: 'call_completed',
      requestId,
      approvalId,
      callId: outcome.callId,
      status: outcome.status,
      useCase,
      mode,
      recordingApplied: wantsRecording,
      commitmentBlocked,
      summary: outcome.summary
     },
     secrets
    );
    return response;
   } catch (err) {
    const isTimeout = err?.code === 'ETIMEDOUT' || /timeout|timed out/i.test(String(err?.message || ''));
    const status = isTimeout ? 'uncertain' : 'failed';
    const errorResponse = deepFreeze({
     ok: false,
     code: 'call_failed',
     error: 'Call handoff provider failed or timed out. Do not retry automatically.',
     outcome: {
      requestId,
      callId: null,
      status,
      destinationName: safeDestinationName,
      useCase,
      mode,
      retryAutomatically: false,
      disclosureApplied: true,
      recordingApplied: false,
      summary: isTimeout
       ? 'Call provider timed out; check device call log before retrying.'
       : 'Call provider rejected or failed to execute handoff.',
      followUpActions: [
       {
        action: 'verify_device_call_log',
        reason: 'Confirm whether the call started on iPhone before taking further action.',
        requiresOwnerApproval: true
       }
      ]
     }
    });
    callReceipts.set(
     receiptKey,
     Object.freeze({ ownerId: actor.id, fingerprint, completed: false, response: errorResponse })
    );
    recordAudit(actor.id, { event: 'call_provider_error', requestId, approvalId, status, useCase }, secrets);
    return errorResponse;
   } finally {
    inFlightCalls.delete(receiptKey);
   }
  },

  async approveCommitment(session, grant = {}) {
   const actor = await requireOwner(session);
   if (!actor) return { ok: false, code: 'unauthorized', error: 'Verified owner authorization is required.' };
   if (!isPlainObject(grant)) return { ok: false, code: 'invalid_input', error: 'Invalid commitment approval.' };
   const timestamp = now();
   const {
    commitmentApprovalId,
    sourceCallRequestId,
    commitmentType,
    summary,
    amountCents,
    terms,
    expiresAt,
    confirmation
   } = grant;

   if (
    typeof commitmentApprovalId !== 'string' ||
    !ID_PATTERN.test(commitmentApprovalId) ||
    typeof sourceCallRequestId !== 'string' ||
    !ID_PATTERN.test(sourceCallRequestId) ||
    !ALLOWED_COMMITMENTS.has(commitmentType) ||
    typeof summary !== 'string' ||
    !summary.trim() ||
    summary.length > 500 ||
    !Number.isSafeInteger(amountCents) ||
    amountCents < 0 ||
    typeof terms !== 'string' ||
    !terms.trim() ||
    terms.length > 1000 ||
    !Number.isSafeInteger(timestamp) ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= timestamp ||
    expiresAt > timestamp + MAX_APPROVAL_TTL_MS
   ) {
    return { ok: false, code: 'invalid_input', error: 'Invalid commitment approval parameters.' };
   }

   const sourceKey = `${actor.id}:${sourceCallRequestId}`;
   const sourceCall = callReceipts.get(sourceKey);
   if (!sourceCall || sourceCall.ownerId !== actor.id || sourceCall.completed !== true) {
    return {
     ok: false,
     code: 'source_call_not_found',
     error: 'Commitment approval must reference a completed prior call inquiry.'
    };
   }

   if (
    approvals.has(commitmentApprovalId) ||
    commitmentApprovals.has(commitmentApprovalId) ||
    pendingApprovalIds.has(commitmentApprovalId) ||
    pendingCommitmentApprovalIds.has(commitmentApprovalId)
   ) {
    return { ok: false, code: 'approval_replay', error: 'Commitment approval ID has already been used.' };
   }
   if (commitmentApprovals.size + pendingCommitmentApprovalIds.size >= maxRequests) {
    return { ok: false, code: 'capacity_exceeded', error: 'Commitment approval capacity reached.' };
   }

   const sourceSecrets = callSecrets.get(sourceKey) || [];
   const exactDetails = Object.freeze({
    kind: 'commitment',
    commitmentApprovalId,
    sourceCallRequestId,
    commitmentType,
    summary: redactSensitiveText(summary.trim(), sourceSecrets),
    amountCents,
    terms: redactSensitiveText(terms.trim(), sourceSecrets),
    expiresAt
   });

   pendingCommitmentApprovalIds.add(commitmentApprovalId);
   let confirmed = false;
   try {
    try {
     confirmed = (await verifyApproval(session, actor.id, exactDetails, confirmation)) === true;
    } catch {
     confirmed = false;
    }
    if (!confirmed) {
     return { ok: false, code: 'approval_confirmation_failed', error: 'Exact owner commitment confirmation failed.' };
    }
    if (approvals.has(commitmentApprovalId) || commitmentApprovals.has(commitmentApprovalId)) {
     return { ok: false, code: 'approval_replay', error: 'Commitment approval ID has already been used.' };
    }
    if (commitmentApprovals.size >= maxRequests) {
     return { ok: false, code: 'capacity_exceeded', error: 'Commitment approval capacity reached.' };
    }

    commitmentApprovals.set(commitmentApprovalId, {
     ...exactDetails,
     ownerId: actor.id,
     revoked: false,
     usedByRequestId: null
    });
    recordAudit(
     actor.id,
     {
      event: 'commitment_approved',
      commitmentApprovalId,
      sourceCallRequestId,
      commitmentType,
      amountCents
     },
     sourceSecrets
    );
    return Object.freeze({ ok: true, approval: exactDetails });
   } finally {
    pendingCommitmentApprovalIds.delete(commitmentApprovalId);
   }
  },

  async executeCommitment(session, request = {}) {
   if (!enabled) {
    return {
     ok: false,
     code: 'feature_disabled',
     error: 'Outbound calling workflow is disabled by default.'
    };
   }
   const actor = await requireOwner(session);
   if (!actor) return { ok: false, code: 'unauthorized', error: 'Verified owner authorization is required.' };
   if (!isPlainObject(request)) return { ok: false, code: 'invalid_input', error: 'Invalid commitment request.' };

   const { requestId, commitmentApprovalId, sourceCallRequestId, commitmentType, amountCents, terms } = request;
   if (
    typeof requestId !== 'string' ||
    !ID_PATTERN.test(requestId) ||
    typeof commitmentApprovalId !== 'string' ||
    !ID_PATTERN.test(commitmentApprovalId) ||
    typeof sourceCallRequestId !== 'string' ||
    !ID_PATTERN.test(sourceCallRequestId) ||
    !ALLOWED_COMMITMENTS.has(commitmentType) ||
    !Number.isSafeInteger(amountCents) ||
    amountCents < 0 ||
    typeof terms !== 'string' ||
    !terms.trim()
   ) {
    return { ok: false, code: 'invalid_input', error: 'Invalid commitment execution parameters.' };
   }

   const sourceKey = `${actor.id}:${sourceCallRequestId}`;
   const sourceSecrets = callSecrets.get(sourceKey) || [];
   const commitKey = `${actor.id}:${requestId}`;
   const fingerprint = await sha256Hex({
    ownerId: actor.id,
    commitmentApprovalId,
    sourceCallRequestId,
    commitmentType,
    amountCents,
    terms: terms.trim()
   });

   if (inFlightCommitments.has(commitKey)) {
    return { ok: false, code: 'duplicate_in_flight', error: 'Commitment request is already in progress.' };
   }
   const existing = commitmentReceipts.get(commitKey);
   if (existing) {
    if (existing.ownerId !== actor.id) {
     return { ok: false, code: 'unauthorized', error: 'Verified owner authorization is required.' };
    }
    if (existing.fingerprint !== fingerprint) {
     return { ok: false, code: 'idempotency_conflict', error: 'Request ID already used for another commitment.' };
    }
    return Object.freeze({ ...existing.response, idempotentReplay: true });
   }
   if (commitmentReceipts.size + inFlightCommitments.size >= maxRequests) {
    return { ok: false, code: 'capacity_exceeded', error: 'Commitment request capacity limit reached.' };
   }

   const approval = commitmentApprovals.get(commitmentApprovalId);
   const timestamp = now();
   if (!approval || approval.ownerId !== actor.id) {
    return {
     ok: false,
     code: 'commitment_approval_missing',
     error: 'Separate exact commitment approval is required before executing purchases or commitments.'
    };
   }
   if (approval.revoked || approval.expiresAt <= timestamp) {
    return { ok: false, code: 'approval_expired', error: 'Commitment approval has expired or been revoked.' };
   }
   if (approval.usedByRequestId !== null) {
    return { ok: false, code: 'approval_already_used', error: 'Commitment approval is single-use and already consumed.' };
   }
   if (
    approval.sourceCallRequestId !== sourceCallRequestId ||
    approval.commitmentType !== commitmentType ||
    approval.amountCents !== amountCents ||
    approval.terms !== redactSensitiveText(terms.trim(), sourceSecrets)
   ) {
    return {
     ok: false,
     code: 'commitment_mismatch',
     error: 'Commitment parameters do not match the exact approved amount or terms.'
    };
   }
   if (!provider || typeof provider.commit !== 'function') {
    return { ok: false, code: 'provider_unavailable', error: 'No synthetic commitment provider is configured.' };
   }

   approval.usedByRequestId = requestId;
   inFlightCommitments.add(commitKey);
   try {
    const providerResult = await provider.commit(
     Object.freeze({
      ownerId: actor.id,
      ownerScopedCommitmentId: commitKey,
      ownerScopedSourceCallId: sourceKey,
      requestId,
      commitmentApprovalId,
      sourceCallRequestId,
      commitmentType,
      amountCents,
      terms: approval.terms
     })
    );
    if (!isPlainObject(providerResult) || providerResult.status !== 'committed') {
     throw Error('Commitment rejected');
    }
    const response = deepFreeze({
     ok: true,
     commitment: {
      requestId,
      commitmentApprovalId,
      commitmentType,
      amountCents,
      status: 'committed',
      confirmationRef: redactSensitiveText(
       String(providerResult.confirmationRef || `syn-commit-${requestId}`),
       sourceSecrets
      ),
      summary: redactSensitiveText(String(providerResult.summary || approval.summary), sourceSecrets)
     }
    });
    commitmentReceipts.set(commitKey, Object.freeze({ ownerId: actor.id, fingerprint, response }));
    recordAudit(
     actor.id,
     { event: 'commitment_executed', requestId, commitmentApprovalId, commitmentType, amountCents },
     sourceSecrets
    );
    return response;
   } catch {
    const errorResponse = deepFreeze({
     ok: false,
     code: 'commitment_uncertain',
     error: 'Commitment result uncertain or rejected. Do not retry automatically; verify directly first.'
    });
    commitmentReceipts.set(commitKey, Object.freeze({ ownerId: actor.id, fingerprint, response: errorResponse }));
    recordAudit(
     actor.id,
     { event: 'commitment_failed', requestId, commitmentApprovalId, commitmentType },
     sourceSecrets
    );
    return errorResponse;
   } finally {
    inFlightCommitments.delete(commitKey);
   }
  },

  async revokeApproval(session, approvalId) {
   const actor = await requireOwner(session);
   if (!actor) return { ok: false, code: 'unauthorized', error: 'Verified owner authorization is required.' };
   if (typeof approvalId !== 'string' || !ID_PATTERN.test(approvalId)) {
    return { ok: false, code: 'invalid_input', error: 'Invalid approval ID.' };
   }
   const target = approvals.get(approvalId) || commitmentApprovals.get(approvalId);
   if (!target || target.ownerId !== actor.id || target.revoked) {
    return { ok: false, code: 'not_found', error: 'Active approval not found.' };
   }
   target.revoked = true;
   recordAudit(actor.id, { event: 'approval_revoked', approvalId });
   return { ok: true };
  },

  async getAuditLog(session) {
   const actor = await requireOwner(session);
   if (!actor) return { ok: false, code: 'unauthorized', error: 'Verified owner authorization is required.' };
   return { ok: true, entries: Object.freeze([...(auditLogs.get(actor.id) || [])]) };
  }
 });
}

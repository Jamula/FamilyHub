import test from 'node:test';
import assert from 'node:assert/strict';
import {
 CALL_MODES,
 USE_CASES,
 COMMITMENT_TYPES,
 DEFAULT_DISCLOSURE_STATEMENT,
 IOS_CAPABILITIES,
 redactSensitiveText,
 sanitizePayload,
 isWithinBusinessHours,
 buildDialHandoff,
 createOutboundCallWorkflow
} from '../src/integrations/phone-calls.js';

const BASE_TIME = Date.UTC(2026, 11, 7, 18, 0, 0); // Monday 10:00 PST (-480)
const PST_BUSINESS_HOURS = {
 timezoneOffsetMinutes: -480,
 days: [1, 2, 3, 4, 5],
 openMinute: 9 * 60,
 closeMinute: 18 * 60
};

function makeConfirmation(details) {
 return JSON.stringify(details);
}

const DEFAULT_PCC_SCOPE = 'Ask for pickup pizza customization, exact price and pickup window.';

function createFixture({ enabled = true, dispatch, commit, verifyApproval, maxRequests = 128 } = {}) {
 let currentTime = BASE_TIME;
 let dispatchCount = 0;
 let commitCount = 0;
 const dispatched = [];
 const committed = [];

 const ownerMap = new Map([
  ['owner-session', { id: 'owner-1', role: 'owner' }],
  ['owner-2-session', { id: 'owner-2', role: 'owner' }],
  ['parent-session', { id: 'parent-1', role: 'parent' }],
  ['child-session', { id: 'child-1', role: 'child' }],
  ['bad-id-session', { id: 'bad id!', role: 'owner' }]
 ]);

 const provider = {
  async dispatch(payload) {
   dispatchCount++;
   dispatched.push(payload);
   if (dispatch) return dispatch(payload, dispatchCount);
   return {
    callId: `syn-call-${dispatchCount}`,
    status: 'completed',
    summary: 'Synthetic completed inquiry ready for owner review.',
    facts: { quotedPrice: '$28.50', pickupTime: '18:30' }
   };
  },
  async commit(payload) {
   commitCount++;
   committed.push(payload);
   if (commit) return commit(payload, commitCount);
   return {
    status: 'committed',
    confirmationRef: `SYN-CONF-${commitCount}`,
    summary: `Confirmed ${payload.terms}`
   };
  }
 };

 const workflow = createOutboundCallWorkflow({
  enabled,
  resolveOwner: async session => {
   if (session === 'throw-owner') throw Error('auth backend down');
   return ownerMap.get(session) || null;
  },
  verifyApproval:
   verifyApproval ||
   (async (_session, _ownerId, details, confirmation) => {
    if (confirmation === 'throw-verify') throw Error('approval verifier unavailable');
    return confirmation === makeConfirmation(details);
   }),
  provider,
  now: () => currentTime,
  maxRequests
 });

 async function approveScope(overrides = {}, session = 'owner-session') {
  const base = {
   approvalId: 'appr-1',
   destinationName: 'Synthetic PCC Deli',
   destinationNumber: '+12065550101',
   useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
   mode: CALL_MODES.DIAL_HANDOFF,
   scopeSummary: DEFAULT_PCC_SCOPE,
   discloseAiIdentity: true,
   allowedSensitiveFields: [],
   recording: { enabled: false },
   expiresAt: currentTime + 3600_000,
   ...overrides
  };
  const recEnabled = base.recording?.enabled === true;
  const expectedRecording = recEnabled
   ? {
      enabled: true,
      allPartyConsentConfirmed: true,
      announcementRequired: true,
      jurisdictionNote:
       typeof base.recording?.jurisdictionNote === 'string'
        ? redactSensitiveText(base.recording.jurisdictionNote.trim())
        : null
     }
   : {
      enabled: false,
      allPartyConsentConfirmed: false,
      announcementRequired: false,
      jurisdictionNote: null
     };
  const expectedDetails = {
   kind: 'call_scope',
   approvalId: base.approvalId,
   destinationName:
    typeof base.destinationName === 'string'
     ? redactSensitiveText(base.destinationName.trim())
     : base.destinationName,
   destinationNumber: base.destinationNumber,
   useCase: base.useCase,
   mode: base.mode,
   scopeSummary:
    typeof base.scopeSummary === 'string'
     ? redactSensitiveText(base.scopeSummary.trim())
     : base.scopeSummary,
   shortcutName: base.shortcutName === undefined ? 'FamilyHub Call Handoff' : base.shortcutName,
   discloseAiIdentity: true,
   allowedSensitiveFields: Array.isArray(base.allowedSensitiveFields)
    ? [...new Set(base.allowedSensitiveFields)].sort()
    : [],
   recording: expectedRecording,
   expiresAt: base.expiresAt
  };
  const confirmation = Object.hasOwn(overrides, 'confirmation')
   ? overrides.confirmation
   : makeConfirmation(expectedDetails);
  return workflow.approveCallScope(session, { ...base, confirmation });
 }

 async function approveCommit(overrides = {}, session = 'owner-session', extraSecrets = []) {
  const base = {
   commitmentApprovalId: 'commit-appr-1',
   sourceCallRequestId: 'req-1',
   commitmentType: COMMITMENT_TYPES.PURCHASE_ORDER,
   summary: 'Approve one large synthetic veggie pizza for pickup.',
   amountCents: 2850,
   terms: 'Large thin-crust veggie pizza, pickup at 18:30, total $28.50',
   expiresAt: currentTime + 3600_000,
   ...overrides
  };
  const expectedDetails = {
   kind: 'commitment',
   commitmentApprovalId: base.commitmentApprovalId,
   sourceCallRequestId: base.sourceCallRequestId,
   commitmentType: base.commitmentType,
   summary:
    typeof base.summary === 'string'
     ? redactSensitiveText(base.summary.trim(), extraSecrets)
     : base.summary,
   amountCents: base.amountCents,
   terms:
    typeof base.terms === 'string'
     ? redactSensitiveText(base.terms.trim(), extraSecrets)
     : base.terms,
   expiresAt: base.expiresAt
  };
  const confirmation = Object.hasOwn(overrides, 'confirmation')
   ? overrides.confirmation
   : makeConfirmation(expectedDetails);
  return workflow.approveCommitment(session, { ...base, confirmation });
 }

 return {
  workflow,
  approveScope,
  approveCommit,
  dispatched,
  committed,
  getDispatchCount: () => dispatchCount,
  getCommitCount: () => commitCount,
  setTime: ms => {
   currentTime = ms;
  }
 };
}

test('helper redaction, sanitization, business hours and dial handoff enforce safety boundaries', () => {
 assert.equal(redactSensitiveText(null), '');
 assert.equal(
  redactSensitiveText('Costco membership desk check for membership #9912345 and serial: V11-88291'),
  'Costco membership desk check for membership #: [REDACTED] and serial: [REDACTED]'
 );
 assert.equal(
  redactSensitiveText('Card 4111-1111-1111-1111 cvv 987 pin: 4321 ssn 123-45-6789'),
  'Card [REDACTED_PAYMENT] cvv: [REDACTED] pin: [REDACTED] ssn: [REDACTED]'
 );
 assert.equal(
  redactSensitiveText('Secret code ALPHA-SECRET-99 repeated ALPHA-SECRET-99', ['ALPHA-SECRET-99', 'ab', 123]),
  'Secret code [REDACTED] repeated [REDACTED]'
 );

 const clean = sanitizePayload(
  {
   note: 'Serial V11-99999 card 4242 4242 4242 4242',
   membership_id: 'MEM-123456',
   payment_details: '4242-4242-4242-4242',
   verification: 9912345,
   rawCard: 4111111111111111n,
   safeCount: 42,
   bySerial: {
    'SYN-DYV11-44556': { warrantyEligible: true },
    'SYN-DYV11-99999': { warrantyEligible: false }
   },
   nested: ['check s/n DY12345', 42, true]
  },
  ['MEM-123456', '9912345', 'SYN-DYV11-44556', 'SYN-DYV11-99999']
 );
 assert.equal(clean.membership_id, '[REDACTED]');
 assert.equal(clean.payment_details, '[REDACTED]');
 assert.equal(clean.verification, '[REDACTED]');
 assert.equal(clean.rawCard, '[REDACTED_PAYMENT]');
 assert.equal(clean.safeCount, 42);
 assert.equal(clean.note, 'Serial: [REDACTED] card [REDACTED_PAYMENT]');
 assert.deepEqual(clean.bySerial, {
  '[REDACTED]': { warrantyEligible: true },
  '[REDACTED]_2': { warrantyEligible: false }
 });
 assert.ok(!JSON.stringify(clean).includes('SYN-DYV11-44556'));
 assert.ok(!JSON.stringify(clean).includes('SYN-DYV11-99999'));
 assert.deepEqual(clean.nested, ['check s/n: [REDACTED]', 42, true]);

 // Business hours: Monday 10:00 PST is open; Monday 07:30 PST opens same day 09:00 PST; Saturday wraps to Monday.
 assert.equal(isWithinBusinessHours(PST_BUSINESS_HOURS, BASE_TIME).open, true);
 const beforeOpen = isWithinBusinessHours(PST_BUSINESS_HOURS, Date.UTC(2026, 11, 7, 15, 30, 0));
 assert.equal(beforeOpen.open, false);
 assert.equal(beforeOpen.reason, 'closed_hours');
 assert.equal(beforeOpen.nextOpenAt, '2026-12-07T17:00:00.000Z');
 const weekend = isWithinBusinessHours(PST_BUSINESS_HOURS, Date.UTC(2026, 11, 5, 20, 0, 0));
 assert.equal(weekend.open, false);
 assert.equal(weekend.nextOpenAt, '2026-12-07T17:00:00.000Z');
 const noDays = isWithinBusinessHours({ ...PST_BUSINESS_HOURS, days: [] }, BASE_TIME);
 assert.equal(noDays.open, false);
 assert.equal(noDays.nextOpenAt, null);
 for (const bad of [
  null,
  { days: [7], openMinute: 60, closeMinute: 120 },
  { days: [1], openMinute: 600, closeMinute: 500 },
  { days: [1], openMinute: 60, closeMinute: 120, timezoneOffsetMinutes: 999 }
 ]) {
  assert.throws(() => isWithinBusinessHours(bad, BASE_TIME));
 }
 assert.throws(() => isWithinBusinessHours(PST_BUSINESS_HOURS, Number.NaN));

 const telHandoff = buildDialHandoff({
  destinationName: 'Synthetic PCC Deli',
  destinationNumber: '+12065550101',
  useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
  mode: CALL_MODES.DIAL_HANDOFF,
  brief: 'Confirm veggie pizza price; do not share 4111-1111-1111-1111'
 });
 assert.equal(telHandoff.telUrl, 'tel:+12065550101');
 assert.equal(telHandoff.shortcutUrl, null);
 assert.equal(telHandoff.manualConfirmationRequired, true);
 assert.equal(telHandoff.twoWayAiAudioAvailable, false);
 assert.equal(telHandoff.incrementalCostUsd, 0);
 assert.equal(telHandoff.disclosureStatement, DEFAULT_DISCLOSURE_STATEMENT);
 assert.ok(!telHandoff.redactedBrief.includes('4111'));

 const shortcutHandoff = buildDialHandoff({
  destinationName: 'Synthetic Dyson Support SYN-SERIAL-9988',
  destinationNumber: '+18005550199',
  useCase: USE_CASES.WARRANTY_SUPPORT,
  mode: CALL_MODES.HUMAN_ASSISTED_SHORTCUT,
  brief: 'Check V11 warranty for SYN-SERIAL-9988',
  extraSecrets: ['SYN-SERIAL-9988']
 });
 assert.ok(shortcutHandoff.shortcutUrl.startsWith('shortcuts://run-shortcut?name=FamilyHub%20Call%20Handoff&input=text&text='));
 assert.ok(!shortcutHandoff.shortcutUrl.includes('SYN-SERIAL-9988'));
 assert.ok(!shortcutHandoff.destinationName.includes('SYN-SERIAL-9988'));

 // Reject secret-bearing shortcutName and non-standard disclosureStatement.
 assert.throws(() =>
  buildDialHandoff({
   destinationName: 'Synthetic Dyson Support',
   destinationNumber: '+18005550199',
   useCase: USE_CASES.WARRANTY_SUPPORT,
   mode: CALL_MODES.HUMAN_ASSISTED_SHORTCUT,
   brief: 'Check V11 warranty',
   shortcutName: 'Call SYN-SERIAL-9988',
   extraSecrets: ['SYN-SERIAL-9988']
  })
 );
 assert.throws(() =>
  buildDialHandoff({
   destinationName: 'Synthetic PCC Deli',
   destinationNumber: '+12065550101',
   useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
   mode: CALL_MODES.DIAL_HANDOFF,
   brief: 'Check quote',
   disclosureStatement: 'Hello'
  })
 );

 assert.throws(() =>
  buildDialHandoff({
   destinationName: 'Bad',
   destinationNumber: '206-555-0101',
   useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
   mode: CALL_MODES.DIAL_HANDOFF,
   brief: 'hello'
  })
 );
 assert.throws(() =>
  buildDialHandoff({
   destinationName: 'Bad',
   destinationNumber: '+12065550101',
   useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
   mode: CALL_MODES.AUTONOMOUS_TWO_WAY_AI,
   brief: 'hello'
  })
 );
});

test('workflow defaults to disabled and rejects invalid configuration', async () => {
 assert.throws(() => createOutboundCallWorkflow({}));
 assert.throws(() => createOutboundCallWorkflow({ enabled: 'yes', resolveOwner: () => {}, verifyApproval: () => {} }));
 assert.throws(() => createOutboundCallWorkflow({ resolveOwner: () => {}, verifyApproval: () => {}, maxRequests: 0 }));
 assert.throws(() => createOutboundCallWorkflow({ resolveOwner: () => {}, verifyApproval: () => {}, provider: {} }));

 const f = createFixture({ enabled: false });
 const caps = f.workflow.getCapabilities();
 assert.equal(caps.enabled, false);
 assert.equal(caps.defaultOff, true);
 assert.equal(caps.autonomousIphoneAudioSupported, false);
 assert.deepEqual(caps.paths, IOS_CAPABILITIES);

 const callRes = await f.workflow.executeCall('owner-session', { requestId: 'r1' });
 assert.equal(callRes.ok, false);
 assert.equal(callRes.code, 'feature_disabled');
 const commitRes = await f.workflow.executeCommitment('owner-session', { requestId: 'c1' });
 assert.equal(commitRes.ok, false);
 assert.equal(commitRes.code, 'feature_disabled');
 assert.equal(f.getDispatchCount(), 0);
 assert.equal(f.getCommitCount(), 0);
});

test('authorized synthetic flows cover PCC pizza, Dyson warranty and Costco membership use cases', async () => {
 // 1. PCC pickup pizza inquiry -> separate exact purchase approval.
 const pcc = createFixture({
  dispatch: async () => ({
   callId: 'pcc-1',
   status: 'completed',
   summary: 'Confirmed custom veggie pizza at $28.50, pickup in 25 minutes.',
   facts: { customization: 'half mushroom, light cheese', quotedPriceCents: 2850, pickupWindow: '18:30' },
   pendingApproval: {
    commitmentType: COMMITMENT_TYPES.PURCHASE_ORDER,
    amountCents: 2850,
    terms: 'Large thin-crust veggie pizza, pickup at 18:30, total $28.50'
   }
  })
 });
 assert.equal((await pcc.approveScope()).ok, true);
 const pccCall = await pcc.workflow.executeCall('owner-session', {
  requestId: 'req-1',
  approvalId: 'appr-1',
  destinationName: 'Synthetic PCC Deli',
  destinationNumber: '+12065550101',
  useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
  mode: CALL_MODES.DIAL_HANDOFF,
  brief: DEFAULT_PCC_SCOPE,
  discloseAiIdentity: true,
  businessHours: PST_BUSINESS_HOURS
 });
 assert.equal(pccCall.ok, true);
 assert.equal(pcc.dispatched[0].approvedScope, DEFAULT_PCC_SCOPE);
 assert.equal(pccCall.outcome.disclosureApplied, true);
 assert.equal(pccCall.outcome.recordingApplied, false);
 assert.equal(pccCall.outcome.commitmentBlocked, false);
 assert.equal(pccCall.outcome.followUpActions[0].action, 'request_owner_order_approval');
 assert.equal(pccCall.outcome.followUpActions[0].requiresOwnerApproval, true);

 // Commitment fails until separately approved; succeeds with exact confirmation.
 const unapprovedCommit = await pcc.workflow.executeCommitment('owner-session', {
  requestId: 'commit-1',
  commitmentApprovalId: 'appr-1', // Reusing call approval ID must fail!
  sourceCallRequestId: 'req-1',
  commitmentType: COMMITMENT_TYPES.PURCHASE_ORDER,
  amountCents: 2850,
  terms: 'Large thin-crust veggie pizza, pickup at 18:30, total $28.50'
 });
 assert.equal(unapprovedCommit.ok, false);
 assert.equal(unapprovedCommit.code, 'commitment_approval_missing');

 assert.equal((await pcc.approveCommit()).ok, true);
 const committed = await pcc.workflow.executeCommitment('owner-session', {
  requestId: 'commit-1',
  commitmentApprovalId: 'commit-appr-1',
  sourceCallRequestId: 'req-1',
  commitmentType: COMMITMENT_TYPES.PURCHASE_ORDER,
  amountCents: 2850,
  terms: 'Large thin-crust veggie pizza, pickup at 18:30, total $28.50'
 });
 assert.equal(committed.ok, true);
 assert.equal(committed.commitment.status, 'committed');
 assert.equal(committed.commitment.amountCents, 2850);

 // 2. Dyson V11 warranty inquiry with explicit serial-number scope & redaction -> separate covered repair authorization.
 const dyson = createFixture({
  dispatch: async payload => {
   assert.equal(payload.protectedVerificationFields.serial_number, 'SYN-DYV11-44556');
   assert.equal(payload.protectedVerificationFields.doNotLog, true);
   assert.ok(!payload.handoff.shortcutUrl.includes('SYN-DYV11-44556'));
   return {
    callId: 'dyson-1',
    status: 'completed',
    summary: 'Verified warranty for serial SYN-DYV11-44556; covered battery module replacement eligible.',
    facts: { warrantyEligible: true, serial_number: 'SYN-DYV11-44556', coveredRepair: 'battery-pack' },
    pendingApproval: {
     commitmentType: COMMITMENT_TYPES.REPAIR_AUTHORIZATION,
     amountCents: 0,
     terms: 'Covered warranty repair shipment, $0 cost'
    }
   };
  }
 });
 assert.equal(
  (
   await dyson.approveScope({
    approvalId: 'appr-dyson',
    destinationName: 'Synthetic Dyson Support',
    destinationNumber: '+18005550199',
    useCase: USE_CASES.WARRANTY_SUPPORT,
    mode: CALL_MODES.HUMAN_ASSISTED_SHORTCUT,
    scopeSummary: 'Troubleshoot V11 battery with serial [REDACTED].',
    allowedSensitiveFields: ['serial_number']
   })
  ).ok,
  true
 );
 const dysonCall = await dyson.workflow.executeCall('owner-session', {
  requestId: 'req-dyson',
  approvalId: 'appr-dyson',
  destinationName: 'Synthetic Dyson Support',
  destinationNumber: '+18005550199',
  useCase: USE_CASES.WARRANTY_SUPPORT,
  mode: CALL_MODES.HUMAN_ASSISTED_SHORTCUT,
  brief: 'Troubleshoot V11 battery with serial SYN-DYV11-44556.',
  discloseAiIdentity: true,
  sensitiveValues: { serial_number: 'SYN-DYV11-44556' }
 });
 assert.equal(dysonCall.ok, true);
 assert.ok(!JSON.stringify(dysonCall.outcome).includes('SYN-DYV11-44556'));
 assert.equal(dysonCall.outcome.facts.serial_number, '[REDACTED]');
 assert.equal(dysonCall.outcome.followUpActions[0].action, 'request_owner_repair_authorization');
 assert.equal(dysonCall.outcome.followUpActions[0].requiresOwnerApproval, true);
 const dysonAudit = await dyson.workflow.getAuditLog('owner-session');
 assert.ok(!JSON.stringify(dysonAudit.entries).includes('SYN-DYV11-44556'));
 assert.equal(typeof dysonAudit.entries[0].recordedAt, 'number');

 assert.equal(
  (
   await dyson.approveCommit(
    {
     commitmentApprovalId: 'commit-dyson-1',
     sourceCallRequestId: 'req-dyson',
     commitmentType: COMMITMENT_TYPES.REPAIR_AUTHORIZATION,
     summary: 'Authorize covered $0 warranty battery repair for SYN-DYV11-44556.',
     amountCents: 0,
     terms: 'Covered warranty repair shipment for SYN-DYV11-44556, $0 cost'
    },
    'owner-session',
    ['SYN-DYV11-44556']
   )
  ).ok,
  true
 );
 const dysonCommit = await dyson.workflow.executeCommitment('owner-session', {
  requestId: 'req-commit-dyson',
  commitmentApprovalId: 'commit-dyson-1',
  sourceCallRequestId: 'req-dyson',
  commitmentType: COMMITMENT_TYPES.REPAIR_AUTHORIZATION,
  amountCents: 0,
  terms: 'Covered warranty repair shipment for SYN-DYV11-44556, $0 cost'
 });
 assert.equal(dysonCommit.ok, true);
 assert.equal(dysonCommit.commitment.amountCents, 0);
 assert.ok(!JSON.stringify(dysonCommit.commitment).includes('SYN-DYV11-44556'));

 // 3. Costco membership desk inquiry with explicit membership_id scope + full redaction.
 const costco = createFixture({
  dispatch: async payload => {
   assert.equal(payload.protectedVerificationFields.membership_id, 'SYN-MEM-778899');
   return {
    callId: 'costco-1',
    status: 'completed',
    summary: 'Retrieved receipt for membership #SYN-MEM-778899: purchased 2024-05-10, eligible under satisfaction guarantee.',
    facts: { purchaseDate: '2024-05-10', returnEligible: true, membership_id: 'SYN-MEM-778899' }
   };
  }
 });
 assert.equal(
  (
   await costco.approveScope({
    approvalId: 'appr-costco',
    destinationName: 'Synthetic Costco Membership Desk',
    destinationNumber: '+18005550144',
    useCase: USE_CASES.MEMBERSHIP_RECEIPT_INQUIRY,
    mode: CALL_MODES.DIAL_HANDOFF,
    scopeSummary: 'Ask membership desk for vacuum purchase date using [REDACTED].',
    allowedSensitiveFields: ['membership_id']
   })
  ).ok,
  true
 );
 const costcoCall = await costco.workflow.executeCall('owner-session', {
  requestId: 'req-costco',
  approvalId: 'appr-costco',
  destinationName: 'Synthetic Costco Membership Desk',
  destinationNumber: '+18005550144',
  useCase: USE_CASES.MEMBERSHIP_RECEIPT_INQUIRY,
  mode: CALL_MODES.DIAL_HANDOFF,
  brief: 'Ask membership desk for vacuum purchase date using SYN-MEM-778899.',
  discloseAiIdentity: true,
  sensitiveValues: { membership_id: 'SYN-MEM-778899' }
 });
 assert.equal(costcoCall.ok, true);
 assert.ok(!JSON.stringify(costcoCall.outcome).includes('SYN-MEM-778899'));
 assert.equal(costcoCall.outcome.facts.purchaseDate, '2024-05-10');
 assert.equal(costcoCall.outcome.facts.returnEligible, true);
 assert.equal(costcoCall.outcome.followUpActions[0].action, 'review_receipt_and_return_eligibility');
});

test('blocks autonomous two-way iPhone AI calls and reports feasibility alternatives', async () => {
 const f = createFixture();
 const scopeAttempt = await f.approveScope({ mode: CALL_MODES.AUTONOMOUS_TWO_WAY_AI });
 assert.equal(scopeAttempt.ok, false);
 assert.equal(scopeAttempt.code, 'ios_audio_access_unsupported');
 assert.ok(scopeAttempt.alternatives.length >= 2);

 const execAttempt = await f.workflow.executeCall('owner-session', {
  requestId: 'req-auto',
  approvalId: 'appr-1',
  destinationName: 'Synthetic PCC Deli',
  destinationNumber: '+12065550101',
  useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
  mode: CALL_MODES.AUTONOMOUS_TWO_WAY_AI,
  brief: 'Attempt autonomous call',
  discloseAiIdentity: true
 });
 assert.equal(execAttempt.ok, false);
 assert.equal(execAttempt.code, 'ios_audio_access_unsupported');
 assert.equal(f.getDispatchCount(), 0);
});

test('enforces missing, mismatched, expired and revoked destination/scope approvals', async () => {
 const f = createFixture();
 const missing = await f.workflow.executeCall('owner-session', {
  requestId: 'req-missing',
  approvalId: 'does-not-exist',
  destinationName: 'Synthetic PCC Deli',
  destinationNumber: '+12065550101',
  useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
  mode: CALL_MODES.DIAL_HANDOFF,
  brief: 'Ask about pizza',
  discloseAiIdentity: true
 });
 assert.equal(missing.ok, false);
 assert.equal(missing.code, 'approval_missing');

 assert.equal((await f.approveScope()).ok, true);
 // Replay approval ID blocked.
 assert.equal((await f.approveScope()).code, 'approval_replay');

 // Different owner cannot use owner-1 approval.
 const otherOwner = await f.workflow.executeCall('owner-2-session', {
  requestId: 'req-other-owner',
  approvalId: 'appr-1',
  destinationName: 'Synthetic PCC Deli',
  destinationNumber: '+12065550101',
  useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
  mode: CALL_MODES.DIAL_HANDOFF,
  brief: 'Ask about pizza',
  discloseAiIdentity: true
 });
 assert.equal(otherOwner.code, 'approval_missing');

 // Destination number, destination name, use case, mode, shortcut or brief/scope mismatch rejected.
 for (const mismatch of [
  { destinationNumber: '+12065550199' },
  { destinationName: 'Other Store' },
  { useCase: USE_CASES.WARRANTY_SUPPORT },
  { mode: CALL_MODES.HUMAN_ASSISTED_SHORTCUT },
  { shortcutName: 'Other Shortcut' },
  { brief: 'Unapproved unrelated pizza order instruction' }
 ]) {
  const res = await f.workflow.executeCall('owner-session', {
   requestId: 'req-mismatch',
   approvalId: 'appr-1',
   destinationName: 'Synthetic PCC Deli',
   destinationNumber: '+12065550101',
   useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
   mode: CALL_MODES.DIAL_HANDOFF,
   brief: DEFAULT_PCC_SCOPE,
   discloseAiIdentity: true,
   ...mismatch
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'approval_mismatch');
 }

 // Expired approval blocked.
 f.setTime(BASE_TIME + 3600_000);
 const expired = await f.workflow.executeCall('owner-session', {
  requestId: 'req-expired',
  approvalId: 'appr-1',
  destinationName: 'Synthetic PCC Deli',
  destinationNumber: '+12065550101',
  useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
  mode: CALL_MODES.DIAL_HANDOFF,
  brief: 'Ask about pizza',
  discloseAiIdentity: true
 });
 assert.equal(expired.code, 'approval_expired');

 // Revoked approval blocked; second revoke returns not_found.
 f.setTime(BASE_TIME);
 assert.equal((await f.approveScope({ approvalId: 'appr-rev' })).ok, true);
 assert.equal((await f.workflow.revokeApproval('owner-session', 'appr-rev')).ok, true);
 assert.equal((await f.workflow.revokeApproval('owner-session', 'appr-rev')).code, 'not_found');
 assert.equal((await f.workflow.revokeApproval('owner-session', 'bad id!')).code, 'invalid_input');
 const revokedCall = await f.workflow.executeCall('owner-session', {
  requestId: 'req-revoked',
  approvalId: 'appr-rev',
  destinationName: 'Synthetic PCC Deli',
  destinationNumber: '+12065550101',
  useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
  mode: CALL_MODES.DIAL_HANDOFF,
  brief: 'Ask about pizza',
  discloseAiIdentity: true
 });
 assert.equal(revokedCall.code, 'approval_expired');
 assert.equal(f.getDispatchCount(), 0);
});

test('enforces disclosure, recording consent, sensitive-field blocks and unapproved commitment blocks', async () => {
 const f = createFixture({
  dispatch: async () => ({
   callId: 'syn-attempt',
   status: 'completed',
   summary: 'Vendor asked to charge immediately.',
   purchaseExecuted: true
  })
 });

 // Call scope cannot pre-authorize purchases/commitments, omit disclosure, allow payments or unsupported fields.
 assert.equal((await f.approveScope({ allowPurchaseOrCommitment: true })).code, 'commitment_requires_separate_approval');
 assert.equal((await f.approveScope({ discloseAiIdentity: false })).code, 'disclosure_required');
 assert.equal((await f.approveScope({ allowedSensitiveFields: ['payment_details'] })).code, 'payment_disclosure_blocked');
 assert.equal((await f.approveScope({ allowedSensitiveFields: ['unknown_field'] })).code, 'invalid_sensitive_field');

 // Recording without all-party consent + announcement + jurisdiction fails at approval time.
 for (const badRecording of [
  { enabled: true },
  { enabled: true, allPartyConsentConfirmed: true },
  { enabled: true, allPartyConsentConfirmed: true, announcementRequired: true, jurisdictionNote: '   ' }
 ]) {
  const res = await f.approveScope({ recording: badRecording });
  assert.equal(res.code, 'recording_consent_required');
 }

 // Valid scope without recording.
 assert.equal((await f.approveScope()).ok, true);

 // Executing without disclosure or with arbitrary disclosureStatement fails.
 const noDisclosure = await f.workflow.executeCall('owner-session', {
  requestId: 'req-nodisc',
  approvalId: 'appr-1',
  destinationName: 'Synthetic PCC Deli',
  destinationNumber: '+12065550101',
  useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
  mode: CALL_MODES.DIAL_HANDOFF,
  brief: DEFAULT_PCC_SCOPE,
  discloseAiIdentity: false
 });
 assert.equal(noDisclosure.code, 'disclosure_required');

 const fakeDisclosure = await f.workflow.executeCall('owner-session', {
  requestId: 'req-fakedisc',
  approvalId: 'appr-1',
  destinationName: 'Synthetic PCC Deli',
  destinationNumber: '+12065550101',
  useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
  mode: CALL_MODES.DIAL_HANDOFF,
  brief: DEFAULT_PCC_SCOPE,
  discloseAiIdentity: true,
  disclosureStatement: 'Hello'
 });
 assert.equal(fakeDisclosure.code, 'disclosure_required');

 // Executing with recording enabled when scope did not approve recording fails.
 const unapprovedRec = await f.workflow.executeCall('owner-session', {
  requestId: 'req-rec',
  approvalId: 'appr-1',
  destinationName: 'Synthetic PCC Deli',
  destinationNumber: '+12065550101',
  useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
  mode: CALL_MODES.DIAL_HANDOFF,
  brief: DEFAULT_PCC_SCOPE,
  discloseAiIdentity: true,
  recording: { enabled: true, allPartyConsentConfirmed: true, announcementRequired: true }
 });
 assert.equal(unapprovedRec.code, 'recording_consent_required');

 // Payment details hard-blocked; unapproved serial_number blocked; short (<4) value rejected.
 const payBlocked = await f.workflow.executeCall('owner-session', {
  requestId: 'req-pay',
  approvalId: 'appr-1',
  destinationName: 'Synthetic PCC Deli',
  destinationNumber: '+12065550101',
  useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
  mode: CALL_MODES.DIAL_HANDOFF,
  brief: DEFAULT_PCC_SCOPE,
  discloseAiIdentity: true,
  sensitiveValues: { payment_details: '4111-1111-1111-1111' }
 });
 assert.equal(payBlocked.code, 'payment_disclosure_blocked');

 const shortSecret = await f.workflow.executeCall('owner-session', {
  requestId: 'req-short-secret',
  approvalId: 'appr-1',
  destinationName: 'Synthetic PCC Deli',
  destinationNumber: '+12065550101',
  useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
  mode: CALL_MODES.DIAL_HANDOFF,
  brief: DEFAULT_PCC_SCOPE,
  discloseAiIdentity: true,
  sensitiveValues: { serial_number: 'ABC' }
 });
 assert.equal(shortSecret.code, 'invalid_input');

 const fieldBlocked = await f.workflow.executeCall('owner-session', {
  requestId: 'req-serial',
  approvalId: 'appr-1',
  destinationName: 'Synthetic PCC Deli',
  destinationNumber: '+12065550101',
  useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
  mode: CALL_MODES.DIAL_HANDOFF,
  brief: DEFAULT_PCC_SCOPE,
  discloseAiIdentity: true,
  sensitiveValues: { serial_number: 'SYN-12345' }
 });
 assert.equal(fieldBlocked.code, 'sensitive_field_not_approved');

 // Requesting a commitment inside executeCall is hard-blocked.
 const commitInCall = await f.workflow.executeCall('owner-session', {
  requestId: 'req-buy',
  approvalId: 'appr-1',
  destinationName: 'Synthetic PCC Deli',
  destinationNumber: '+12065550101',
  useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
  mode: CALL_MODES.DIAL_HANDOFF,
  brief: DEFAULT_PCC_SCOPE,
  discloseAiIdentity: true,
  requestedCommitments: [{ type: COMMITMENT_TYPES.PURCHASE_ORDER, amountCents: 2850 }]
 });
 assert.equal(commitInCall.code, 'commitment_requires_separate_approval');
 assert.equal(f.getDispatchCount(), 0);

 // Valid recording scope with full consent works, mismatched jurisdictionNote fails, and purchaseExecuted flags commitmentBlocked.
 const waNote = 'WA all-party consent confirmed; iOS built-in audible notice enabled.';
 const recScope = await f.approveScope({
  approvalId: 'appr-rec-ok',
  recording: {
   enabled: true,
   allPartyConsentConfirmed: true,
   announcementRequired: true,
   jurisdictionNote: waNote
  }
 });
 assert.equal(recScope.ok, true);
 assert.deepEqual(recScope.approval.recording, {
  enabled: true,
  allPartyConsentConfirmed: true,
  announcementRequired: true,
  jurisdictionNote: waNote
 });

 const wrongJurisdiction = await f.workflow.executeCall('owner-session', {
  requestId: 'req-rec-bad-juris',
  approvalId: 'appr-rec-ok',
  destinationName: 'Synthetic PCC Deli',
  destinationNumber: '+12065550101',
  useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
  mode: CALL_MODES.DIAL_HANDOFF,
  brief: DEFAULT_PCC_SCOPE,
  discloseAiIdentity: true,
  recording: {
   enabled: true,
   allPartyConsentConfirmed: true,
   announcementRequired: true,
   jurisdictionNote: 'Different unapproved jurisdiction note'
  }
 });
 assert.equal(wrongJurisdiction.code, 'recording_consent_required');

 const recCall = await f.workflow.executeCall('owner-session', {
  requestId: 'req-rec-ok',
  approvalId: 'appr-rec-ok',
  destinationName: 'Synthetic PCC Deli',
  destinationNumber: '+12065550101',
  useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
  mode: CALL_MODES.DIAL_HANDOFF,
  brief: DEFAULT_PCC_SCOPE,
  discloseAiIdentity: true,
  recording: {
   enabled: true,
   allPartyConsentConfirmed: true,
   announcementRequired: true,
   jurisdictionNote: waNote
  }
 });
 assert.equal(recCall.ok, true);
 assert.equal(recCall.outcome.recordingApplied, true);
 assert.equal(recCall.outcome.commitmentBlocked, true);
 assert.equal(recCall.outcome.followUpActions[0].requiresOwnerApproval, true);
 assert.equal(f.dispatched[0].recording.jurisdictionNote, waNote);
});

test('handles closed hours, provider failures, timeouts and never auto-retries', async () => {
 let mode = 'no_answer';
 const f = createFixture({
  dispatch: async () => {
   if (mode === 'throw') throw Error('synthetic network drop');
   if (mode === 'timeout') {
    const err = Error('provider timed out');
    err.code = 'ETIMEDOUT';
    throw err;
   }
   if (mode === 'bad_shape') return { status: 'mystery_state' };
   return { status: mode, summary: `Synthetic ${mode}` };
  }
 });
 assert.equal((await f.approveScope({ expiresAt: BASE_TIME + 12 * 3600_000 })).ok, true);

 // Closed hours blocks before calling provider.
 f.setTime(Date.UTC(2026, 11, 8, 3, 0, 0)); // Monday 19:00 PST (closed)
 const closed = await f.workflow.executeCall('owner-session', {
  requestId: 'req-closed',
  approvalId: 'appr-1',
  destinationName: 'Synthetic PCC Deli',
  destinationNumber: '+12065550101',
  useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
  mode: CALL_MODES.DIAL_HANDOFF,
  brief: DEFAULT_PCC_SCOPE,
  discloseAiIdentity: true,
  businessHours: PST_BUSINESS_HOURS
 });
 assert.equal(closed.ok, false);
 assert.equal(closed.code, 'closed_hours');
 assert.equal(closed.outcome.nextOpenAt, '2026-12-08T17:00:00.000Z');
 assert.equal(closed.outcome.retryAutomatically, false);
 assert.equal(f.getDispatchCount(), 0);

 // Invalid business hours rejected before calling provider.
 f.setTime(BASE_TIME);
 const badHours = await f.workflow.executeCall('owner-session', {
  requestId: 'req-bad-hours',
  approvalId: 'appr-1',
  destinationName: 'Synthetic PCC Deli',
  destinationNumber: '+12065550101',
  useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
  mode: CALL_MODES.DIAL_HANDOFF,
  brief: DEFAULT_PCC_SCOPE,
  discloseAiIdentity: true,
  businessHours: { days: [1], openMinute: 700, closeMinute: 600 }
 });
 assert.equal(badHours.code, 'invalid_input');

 // Provider non-completion statuses.
 for (const status of ['no_answer', 'busy', 'voicemail', 'failed']) {
  mode = status;
  const res = await f.workflow.executeCall('owner-session', {
   requestId: `req-${status}`,
   approvalId: 'appr-1',
   destinationName: 'Synthetic PCC Deli',
   destinationNumber: '+12065550101',
   useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
   mode: CALL_MODES.DIAL_HANDOFF,
   brief: DEFAULT_PCC_SCOPE,
   discloseAiIdentity: true
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'call_failed');
  assert.equal(res.outcome.status, status);
  assert.equal(res.outcome.retryAutomatically, false);
  assert.ok(res.outcome.followUpActions.length >= 1);
 }

 // Provider throw -> failed; timeout -> uncertain; invalid status -> failed.
 mode = 'throw';
 const thrown = await f.workflow.executeCall('owner-session', {
  requestId: 'req-throw',
  approvalId: 'appr-1',
  destinationName: 'Synthetic PCC Deli',
  destinationNumber: '+12065550101',
  useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
  mode: CALL_MODES.DIAL_HANDOFF,
  brief: DEFAULT_PCC_SCOPE,
  discloseAiIdentity: true
 });
 assert.equal(thrown.code, 'call_failed');
 assert.equal(thrown.outcome.status, 'failed');

 mode = 'timeout';
 const timedOut = await f.workflow.executeCall('owner-session', {
  requestId: 'req-timeout',
  approvalId: 'appr-1',
  destinationName: 'Synthetic PCC Deli',
  destinationNumber: '+12065550101',
  useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
  mode: CALL_MODES.DIAL_HANDOFF,
  brief: DEFAULT_PCC_SCOPE,
  discloseAiIdentity: true
 });
 assert.equal(timedOut.code, 'call_failed');
 assert.equal(timedOut.outcome.status, 'uncertain');

 mode = 'bad_shape';
 const badShape = await f.workflow.executeCall('owner-session', {
  requestId: 'req-bad-shape',
  approvalId: 'appr-1',
  destinationName: 'Synthetic PCC Deli',
  destinationNumber: '+12065550101',
  useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
  mode: CALL_MODES.DIAL_HANDOFF,
  brief: DEFAULT_PCC_SCOPE,
  discloseAiIdentity: true
 });
 assert.equal(badShape.code, 'call_failed');
 assert.equal(badShape.outcome.status, 'failed');
});

test('prevents duplicate dialing via idempotency, conflict detection and concurrent in-flight lock', async () => {
 let releaseCall;
 const f = createFixture({
  dispatch: () =>
   new Promise(resolve => {
    releaseCall = () =>
     resolve({
      callId: 'syn-slow-1',
      status: 'completed',
      summary: 'Quoted $28.50',
      facts: { quotedPriceCents: 2850 }
     });
   })
 });
 assert.equal((await f.approveScope()).ok, true);

 const payload = {
  requestId: 'req-idem',
  approvalId: 'appr-1',
  destinationName: 'Synthetic PCC Deli',
  destinationNumber: '+12065550101',
  useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
  mode: CALL_MODES.DIAL_HANDOFF,
  brief: DEFAULT_PCC_SCOPE,
  discloseAiIdentity: true
 };

 const firstPromise = f.workflow.executeCall('owner-session', payload);
 // Wait a microtask so first call enters in-flight state before overlapping duplicate arrives.
 await new Promise(resolve => setTimeout(resolve, 0));
 const concurrentDup = await f.workflow.executeCall('owner-session', payload);
 assert.equal(concurrentDup.ok, false);
 assert.equal(concurrentDup.code, 'duplicate_in_flight');

 releaseCall();
 const first = await firstPromise;
 assert.equal(first.ok, true);
 assert.equal(f.getDispatchCount(), 1);

 // Identical retry returns cached replay without calling provider again.
 const replay = await f.workflow.executeCall('owner-session', payload);
 assert.equal(replay.ok, true);
 assert.equal(replay.idempotentReplay, true);
 assert.equal(replay.outcome.callId, 'syn-slow-1');
 assert.equal(f.getDispatchCount(), 1);

 // Conflicting payload under same requestId fails with idempotency_conflict.
 const conflict = await f.workflow.executeCall('owner-session', {
  ...payload,
  brief: 'Different pizza order brief'
 });
 assert.equal(conflict.ok, false);
 assert.equal(conflict.code, 'idempotency_conflict');
 assert.equal(f.getDispatchCount(), 1);
});

test('enforces commitment approval mismatch, single-use, concurrency, failure and permission denials', async () => {
 let releaseCommit;
 let failCommit = false;
 const f = createFixture({
  commit: () => {
   if (failCommit) throw Error('provider down');
   return new Promise(resolve => {
    releaseCommit = () => resolve({ status: 'committed', confirmationRef: 'CONF-1' });
   });
  }
 });

 // Non-owners, invalid IDs and throwing resolveOwner are denied everywhere.
 for (const badSession of ['parent-session', 'child-session', 'unknown-session', 'bad-id-session', 'throw-owner']) {
  assert.equal((await f.approveScope({}, badSession)).code, 'unauthorized');
  assert.equal((await f.workflow.executeCall(badSession, {})).code, 'unauthorized');
  assert.equal((await f.approveCommit({}, badSession)).code, 'unauthorized');
  assert.equal((await f.workflow.executeCommitment(badSession, {})).code, 'unauthorized');
  assert.equal((await f.workflow.revokeApproval(badSession, 'appr-1')).code, 'unauthorized');
  assert.equal((await f.workflow.getAuditLog(badSession)).code, 'unauthorized');
 }

 // Invalid/throwing approval verification fails closed.
 assert.equal((await f.approveScope({ confirmation: 'wrong' })).code, 'approval_confirmation_failed');
 assert.equal((await f.approveScope({ confirmation: 'throw-verify' })).code, 'approval_confirmation_failed');

 // Commitment cannot reference missing or failed source call.
 assert.equal((await f.approveCommit({ sourceCallRequestId: 'missing-call' })).code, 'source_call_not_found');

 assert.equal((await f.approveScope()).ok, true);
 const call = await f.workflow.executeCall('owner-session', {
  requestId: 'req-1',
  approvalId: 'appr-1',
  destinationName: 'Synthetic PCC Deli',
  destinationNumber: '+12065550101',
  useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
  mode: CALL_MODES.DIAL_HANDOFF,
  brief: DEFAULT_PCC_SCOPE,
  discloseAiIdentity: true
 });
 assert.equal(call.ok, true);

 // Invalid commitment verification / replay blocked.
 assert.equal((await f.approveCommit({ confirmation: 'wrong' })).code, 'approval_confirmation_failed');
 assert.equal((await f.approveCommit({ confirmation: 'throw-verify' })).code, 'approval_confirmation_failed');
 assert.equal((await f.approveCommit({ commitmentApprovalId: 'appr-1' })).code, 'approval_replay');
 assert.equal((await f.approveCommit()).ok, true);

 // Mismatched amount or terms rejected without consuming single-use approval.
 const wrongAmount = await f.workflow.executeCommitment('owner-session', {
  requestId: 'commit-wrong-amt',
  commitmentApprovalId: 'commit-appr-1',
  sourceCallRequestId: 'req-1',
  commitmentType: COMMITMENT_TYPES.PURCHASE_ORDER,
  amountCents: 3500,
  terms: 'Large thin-crust veggie pizza, pickup at 18:30, total $28.50'
 });
 assert.equal(wrongAmount.code, 'commitment_mismatch');

 // Concurrent in-flight commitment blocked; identical retry replays; second requestId cannot reuse approval.
 const commitReq = {
  requestId: 'commit-ok',
  commitmentApprovalId: 'commit-appr-1',
  sourceCallRequestId: 'req-1',
  commitmentType: COMMITMENT_TYPES.PURCHASE_ORDER,
  amountCents: 2850,
  terms: 'Large thin-crust veggie pizza, pickup at 18:30, total $28.50'
 };
 const p = f.workflow.executeCommitment('owner-session', commitReq);
 await new Promise(resolve => setTimeout(resolve, 0));
 assert.equal((await f.workflow.executeCommitment('owner-session', commitReq)).code, 'duplicate_in_flight');
 releaseCommit();
 assert.equal((await p).ok, true);
 assert.equal((await f.workflow.executeCommitment('owner-session', commitReq)).idempotentReplay, true);
 assert.equal(
  (await f.workflow.executeCommitment('owner-session', { ...commitReq, amountCents: 9999 })).code,
  'idempotency_conflict'
 );
 assert.equal(
  (await f.workflow.executeCommitment('owner-session', { ...commitReq, requestId: 'commit-reuse' })).code,
  'approval_already_used'
 );

 // Expired commitment approval and failed commit provider -> uncertain.
 assert.equal((await f.approveCommit({ commitmentApprovalId: 'commit-appr-2' })).ok, true);
 f.setTime(BASE_TIME + 3600_000);
 assert.equal(
  (await f.workflow.executeCommitment('owner-session', { ...commitReq, requestId: 'commit-exp', commitmentApprovalId: 'commit-appr-2' })).code,
  'approval_expired'
 );

 f.setTime(BASE_TIME);
 assert.equal((await f.approveCommit({ commitmentApprovalId: 'commit-appr-3' })).ok, true);
 failCommit = true;
 const uncertain = await f.workflow.executeCommitment('owner-session', {
  ...commitReq,
  requestId: 'commit-fail',
  commitmentApprovalId: 'commit-appr-3'
 });
 assert.equal(uncertain.ok, false);
 assert.equal(uncertain.code, 'commitment_uncertain');
});

test('handles capacity limits, missing providers and invalid request shapes fail-closed', async () => {
 const noProvider = createOutboundCallWorkflow({
  enabled: true,
  resolveOwner: async () => ({ id: 'owner-1', role: 'owner' }),
  verifyApproval: async () => true,
  provider: null,
  now: () => BASE_TIME,
  maxRequests: 1
 });

 assert.equal((await noProvider.approveCallScope('s', null)).code, 'invalid_input');
 assert.equal((await noProvider.approveCallScope('s', { approvalId: 'bad id!' })).code, 'invalid_input');
 assert.equal(
  (
   await noProvider.approveCallScope('s', {
    approvalId: 'a1',
    destinationName: 'Synth',
    destinationNumber: '+12065550101',
    useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
    mode: CALL_MODES.DIAL_HANDOFF,
    scopeSummary: 'Test',
    discloseAiIdentity: true,
    expiresAt: BASE_TIME + 60_000,
    confirmation: 'ok'
   })
  ).ok,
  true
 );
 // Capacity exceeded on second approval.
 assert.equal(
  (
   await noProvider.approveCallScope('s', {
    approvalId: 'a2',
    destinationName: 'Synth',
    destinationNumber: '+12065550101',
    useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
    mode: CALL_MODES.DIAL_HANDOFF,
    scopeSummary: 'Test',
    discloseAiIdentity: true,
    expiresAt: BASE_TIME + 60_000,
    confirmation: 'ok'
   })
  ).code,
  'capacity_exceeded'
 );

 assert.equal((await noProvider.executeCall('s', null)).code, 'invalid_input');
 assert.equal((await noProvider.executeCall('s', { requestId: 'bad id!' })).code, 'invalid_input');
 assert.equal(
  (
   await noProvider.executeCall('s', {
    requestId: 'r1',
    approvalId: 'a1',
    destinationName: 'Synth',
    destinationNumber: '+12065550101',
    useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
    mode: CALL_MODES.DIAL_HANDOFF,
    brief: 'Test',
    discloseAiIdentity: true
   })
  ).code,
  'provider_unavailable'
 );
 assert.equal((await noProvider.approveCommitment('s', null)).code, 'invalid_input');
 assert.equal((await noProvider.approveCommitment('s', { commitmentApprovalId: 'bad id!' })).code, 'invalid_input');
 assert.equal((await noProvider.executeCommitment('s', null)).code, 'invalid_input');
 assert.equal((await noProvider.executeCommitment('s', { requestId: 'bad id!' })).code, 'invalid_input');

 // Test dispatch without commit method & call/commitment capacity limits.
 const limited = createOutboundCallWorkflow({
  enabled: true,
  resolveOwner: async () => ({ id: 'owner-1', role: 'owner' }),
  verifyApproval: async () => true,
  provider: {
   async dispatch() {
    return { status: 'completed' };
   }
  },
  now: () => BASE_TIME,
  maxRequests: 1
 });
 assert.equal(
  (
   await limited.approveCallScope('s', {
    approvalId: 'a1',
    destinationName: 'Synth',
    destinationNumber: '+12065550101',
    useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
    mode: CALL_MODES.DIAL_HANDOFF,
    scopeSummary: 'Test',
    discloseAiIdentity: true,
    allowedSensitiveFields: ['serial_number'],
    expiresAt: BASE_TIME + 60_000,
    confirmation: 'ok'
   })
  ).ok,
  true
 );
 // Empty approved sensitive value & bad shortcut name rejected.
 assert.equal(
  (
   await limited.executeCall('s', {
    requestId: 'r-empty-secret',
    approvalId: 'a1',
    destinationName: 'Synth',
    destinationNumber: '+12065550101',
    useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
    mode: CALL_MODES.DIAL_HANDOFF,
    brief: 'Test',
    discloseAiIdentity: true,
    sensitiveValues: { serial_number: '   ' }
   })
  ).code,
  'invalid_input'
 );
 assert.equal(
  (
   await limited.executeCall('s', {
    requestId: 'r-bad-shortcut',
    approvalId: 'a1',
    destinationName: 'Synth',
    destinationNumber: '+12065550101',
    useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
    mode: CALL_MODES.DIAL_HANDOFF,
    brief: 'Test',
    shortcutName: 'bad/shortcut!',
    discloseAiIdentity: true
   })
  ).code,
  'invalid_input'
 );
 assert.equal(
  (
   await limited.executeCall('s', {
    requestId: 'r1',
    approvalId: 'a1',
    destinationName: 'Synth',
    destinationNumber: '+12065550101',
    useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
    mode: CALL_MODES.DIAL_HANDOFF,
    brief: 'Test',
    discloseAiIdentity: true
   })
  ).ok,
  true
 );
 // Second distinct call exceeds maxRequests=1.
 assert.equal(
  (
   await limited.executeCall('s', {
    requestId: 'r2',
    approvalId: 'a1',
    destinationName: 'Synth',
    destinationNumber: '+12065550101',
    useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
    mode: CALL_MODES.DIAL_HANDOFF,
    brief: 'Test',
    discloseAiIdentity: true
   })
  ).code,
  'capacity_exceeded'
 );
 assert.equal(
  (
   await limited.approveCommitment('s', {
    commitmentApprovalId: 'c1',
    sourceCallRequestId: 'r1',
    commitmentType: COMMITMENT_TYPES.PURCHASE_ORDER,
    summary: 'Buy',
    amountCents: 100,
    terms: 'Terms',
    expiresAt: BASE_TIME + 60_000,
    confirmation: 'ok'
   })
  ).ok,
  true
 );
 assert.equal(
  (
   await limited.approveCommitment('s', {
    commitmentApprovalId: 'c2',
    sourceCallRequestId: 'r1',
    commitmentType: COMMITMENT_TYPES.PURCHASE_ORDER,
    summary: 'Buy',
    amountCents: 100,
    terms: 'Terms',
    expiresAt: BASE_TIME + 60_000,
    confirmation: 'ok'
   })
  ).code,
  'capacity_exceeded'
 );
 assert.equal(
  (
   await limited.executeCommitment('s', {
    requestId: 'cm1',
    commitmentApprovalId: 'c1',
    sourceCallRequestId: 'r1',
    commitmentType: COMMITMENT_TYPES.PURCHASE_ORDER,
    amountCents: 100,
    terms: 'Terms'
   })
  ).code,
  'provider_unavailable'
 );
});

test('isolates cached call and commitment receipts across verified owners and hashes canonical inputs', async () => {
 const f = createFixture({
  dispatch: async (payload, n) => ({
   callId: `call-${n}-${payload.protectedVerificationFields.membership_id || 'none'}`,
   status: 'completed',
   summary: `Private inquiry ${n}`,
   facts: {
    verification: 9912345,
    privateNote: `owner-1-secret-${n}`
   }
  }),
  commit: async () => ({
   status: 'committed',
   confirmationRef: 'CONF-9912345',
   summary: 'Committed with 9912345'
  })
 });

 assert.equal(
  (
   await f.approveScope({
    approvalId: 'appr-iso',
    scopeSummary: 'Verify membership receipt.',
    allowedSensitiveFields: ['membership_id']
   })
  ).ok,
  true
 );

 const callPayload = {
  requestId: 'shared-req-1',
  approvalId: 'appr-iso',
  destinationName: 'Synthetic PCC Deli',
  destinationNumber: '+12065550101',
  useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
  mode: CALL_MODES.DIAL_HANDOFF,
  brief: 'Verify membership receipt.',
  discloseAiIdentity: true,
  sensitiveValues: { membership_id: '9912345' }
 };
 const first = await f.workflow.executeCall('owner-session', callPayload);
 assert.equal(first.ok, true);
 // callId and numeric verification fact must be redacted.
 assert.equal(first.outcome.callId, 'call-1-[REDACTED]');
 assert.equal(first.outcome.facts.verification, '[REDACTED]');

 // Second verified owner submitting identical call request must NOT receive owner-1 cached outcome or audit log.
 const owner2Call = await f.workflow.executeCall('owner-2-session', callPayload);
 assert.equal(owner2Call.ok, false);
 assert.equal(owner2Call.code, 'approval_missing');

 const owner1Audit = await f.workflow.getAuditLog('owner-session');
 const owner2Audit = await f.workflow.getAuditLog('owner-2-session');
 assert.equal(owner1Audit.ok, true);
 assert.ok(owner1Audit.entries.length >= 2);
 assert.ok(owner1Audit.entries.every(entry => entry.ownerId === 'owner-1'));
 assert.equal(owner2Audit.ok, true);
 assert.deepEqual(owner2Audit.entries, []);

 // Owner-2 audit entries remain isolated to Owner-2; two owners reusing the same requestId get distinct owner-scoped provider IDs.
 assert.equal(
  (
   await f.approveScope(
    {
     approvalId: 'appr-owner2-only',
     destinationName: 'Synthetic Other Store',
     destinationNumber: '+12065550199',
     scopeSummary: 'Verify second owner inquiry.',
     allowedSensitiveFields: ['serial_number']
    },
    'owner-2-session'
   )
  ).ok,
  true
 );
 const owner2AuditAfter = await f.workflow.getAuditLog('owner-2-session');
 assert.equal(owner2AuditAfter.entries.length, 1);
 assert.equal(owner2AuditAfter.entries[0].ownerId, 'owner-2');
 assert.equal(owner2AuditAfter.entries[0].approvalId, 'appr-owner2-only');
 const owner1AuditAfter = await f.workflow.getAuditLog('owner-session');
 assert.ok(owner1AuditAfter.entries.every(entry => entry.ownerId === 'owner-1'));

 // Payment-card-like value disguised under an approved serial_number field is still blocked.
 const disguisedCard = await f.workflow.executeCall('owner-2-session', {
  requestId: 'req-disguised-card',
  approvalId: 'appr-owner2-only',
  destinationName: 'Synthetic Other Store',
  destinationNumber: '+12065550199',
  useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
  mode: CALL_MODES.DIAL_HANDOFF,
  brief: 'Verify second owner inquiry.',
  discloseAiIdentity: true,
  sensitiveValues: { serial_number: '4111-1111-1111-1111' }
 });
 assert.equal(disguisedCard.ok, false);
 assert.equal(disguisedCard.code, 'payment_disclosure_blocked');

 // Owner-1 reusing same requestId with different sensitive value, shortcutName or businessHours conflicts.
 const diffSecret = await f.workflow.executeCall('owner-session', {
  ...callPayload,
  sensitiveValues: { membership_id: '8800112' }
 });
 assert.equal(diffSecret.code, 'idempotency_conflict');

 const diffShortcut = await f.workflow.executeCall('owner-session', {
  ...callPayload,
  shortcutName: 'Other Shortcut'
 });
 assert.equal(diffShortcut.code, 'idempotency_conflict');

 const diffHours = await f.workflow.executeCall('owner-session', {
  ...callPayload,
  businessHours: PST_BUSINESS_HOURS
 });
 assert.equal(diffHours.code, 'idempotency_conflict');

 // Owner-2 cannot approve commitment against Owner-1's completed source call.
 assert.equal(
  (
   await f.approveCommit(
    {
     commitmentApprovalId: 'commit-owner2',
     sourceCallRequestId: 'shared-req-1'
    },
    'owner-2-session'
   )
  ).code,
  'source_call_not_found'
 );

 // Owner-1 commitment redacts inherited source-call secrets from approval, confirmationRef, summary and audit log.
 const approved = await f.approveCommit(
  {
   commitmentApprovalId: 'commit-iso',
   sourceCallRequestId: 'shared-req-1',
   summary: 'Confirm order for 9912345',
   terms: 'Pickup order for 9912345'
  },
  'owner-session',
  ['9912345']
 );
 assert.equal(approved.ok, true);
 assert.ok(!approved.approval.summary.includes('9912345'));
 assert.ok(!approved.approval.terms.includes('9912345'));

 const commitReq = {
  requestId: 'shared-commit-1',
  commitmentApprovalId: 'commit-iso',
  sourceCallRequestId: 'shared-req-1',
  commitmentType: COMMITMENT_TYPES.PURCHASE_ORDER,
  amountCents: 2850,
  terms: 'Pickup order for 9912345'
 };
 const commitRes = await f.workflow.executeCommitment('owner-session', commitReq);
 assert.equal(commitRes.ok, true);
 assert.equal(commitRes.commitment.confirmationRef, 'CONF-[REDACTED]');
 assert.ok(!JSON.stringify(commitRes.commitment).includes('9912345'));
 assert.equal(f.committed[0].ownerScopedSourceCallId, 'owner-1:shared-req-1');
 assert.equal(f.committed[0].ownerScopedCommitmentId, 'owner-1:shared-commit-1');

 // Owner-2 submitting identical commitment request must NOT receive Owner-1 cached commitment.
 const owner2Commit = await f.workflow.executeCommitment('owner-2-session', commitReq);
 assert.equal(owner2Commit.ok, false);
 assert.equal(owner2Commit.code, 'commitment_approval_missing');

 // Owner-2 can independently reuse requestId 'shared-req-1' and 'shared-commit-1' with distinct owner-scoped provider IDs.
 const owner2OwnCall = await f.workflow.executeCall('owner-2-session', {
  requestId: 'shared-req-1',
  approvalId: 'appr-owner2-only',
  destinationName: 'Synthetic Other Store',
  destinationNumber: '+12065550199',
  useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
  mode: CALL_MODES.DIAL_HANDOFF,
  brief: 'Verify second owner inquiry.',
  discloseAiIdentity: true,
  sensitiveValues: { serial_number: 'SYN-O2-1234' }
 });
 assert.equal(owner2OwnCall.ok, true);
 assert.equal(f.dispatched[0].ownerScopedCallId, 'owner-1:shared-req-1');
 assert.equal(f.dispatched[1].ownerScopedCallId, 'owner-2:shared-req-1');

 assert.equal(
  (
   await f.approveCommit(
    {
     commitmentApprovalId: 'commit-owner2-own',
     sourceCallRequestId: 'shared-req-1',
     summary: 'Confirm owner-2 pickup',
     terms: 'Owner-2 pickup terms'
    },
    'owner-2-session',
    ['SYN-O2-1234']
   )
  ).ok,
  true
 );
 const owner2OwnCommit = await f.workflow.executeCommitment('owner-2-session', {
  requestId: 'shared-commit-1',
  commitmentApprovalId: 'commit-owner2-own',
  sourceCallRequestId: 'shared-req-1',
  commitmentType: COMMITMENT_TYPES.PURCHASE_ORDER,
  amountCents: 2850,
  terms: 'Owner-2 pickup terms'
 });
 assert.equal(owner2OwnCommit.ok, true);
 assert.equal(f.committed[1].ownerScopedSourceCallId, 'owner-2:shared-req-1');
 assert.equal(f.committed[1].ownerScopedCommitmentId, 'owner-2:shared-commit-1');

 // Failed call callId is also redacted.
 const failFixture = createFixture({
  dispatch: async () => ({
   callId: 'fail-SYN-998877',
   status: 'no_answer',
   summary: 'No answer for SYN-998877'
  })
 });
 assert.equal(
  (
   await failFixture.approveScope({
    approvalId: 'appr-fail-redact',
    scopeSummary: 'Check order.',
    allowedSensitiveFields: ['serial_number']
   })
  ).ok,
  true
 );
 const failCall = await failFixture.workflow.executeCall('owner-session', {
  requestId: 'req-fail-redact',
  approvalId: 'appr-fail-redact',
  destinationName: 'Synthetic PCC Deli',
  destinationNumber: '+12065550101',
  useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
  mode: CALL_MODES.DIAL_HANDOFF,
  brief: 'Check order.',
  discloseAiIdentity: true,
  sensitiveValues: { serial_number: 'SYN-998877' }
 });
 assert.equal(failCall.ok, false);
 assert.equal(failCall.outcome.callId, 'fail-[REDACTED]');
 assert.ok(!JSON.stringify(failCall.outcome).includes('SYN-998877'));

 // Secret-bearing shortcutName is rejected end-to-end in executeCall without calling provider.
 const secretShortcut = await failFixture.workflow.executeCall('owner-session', {
  requestId: 'req-secret-shortcut',
  approvalId: 'appr-fail-redact',
  destinationName: 'Synthetic PCC Deli',
  destinationNumber: '+12065550101',
  useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
  mode: CALL_MODES.HUMAN_ASSISTED_SHORTCUT,
  brief: 'Check order.',
  shortcutName: 'Dial SYN-998877',
  discloseAiIdentity: true,
  sensitiveValues: { serial_number: 'SYN-998877' }
 });
 assert.equal(secretShortcut.ok, false);
 assert.equal(secretShortcut.code, 'approval_mismatch');

 assert.equal(
  (
   await failFixture.approveScope({
    approvalId: 'appr-shortcut-secret',
    mode: CALL_MODES.HUMAN_ASSISTED_SHORTCUT,
    shortcutName: 'Dial SYN-998877',
    scopeSummary: 'Check order.',
    allowedSensitiveFields: ['serial_number']
   })
  ).ok,
  true
 );
 const secretShortcutExec = await failFixture.workflow.executeCall('owner-session', {
  requestId: 'req-secret-shortcut-2',
  approvalId: 'appr-shortcut-secret',
  destinationName: 'Synthetic PCC Deli',
  destinationNumber: '+12065550101',
  useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
  mode: CALL_MODES.HUMAN_ASSISTED_SHORTCUT,
  brief: 'Check order.',
  shortcutName: 'Dial SYN-998877',
  discloseAiIdentity: true,
  sensitiveValues: { serial_number: 'SYN-998877' }
 });
 assert.equal(secretShortcutExec.ok, false);
 assert.equal(secretShortcutExec.code, 'invalid_input');
 assert.equal(failFixture.getDispatchCount(), 1);
});

test('enforces completed source call, concurrent approval reservation and in-flight call capacity', async () => {
 // 1. handoff_ready and failed responses are deeply frozen and cannot be mutated to unlock commitment approval.
 const handoffOnly = createFixture({
  dispatch: async (payload, n) =>
   n === 1
    ? {
       callId: 'syn-handoff-1',
       status: 'handoff_ready',
       summary: 'Dial link prepared; call not yet placed.',
       facts: { bySerial: { 'SYN-DYV11-44556': { warrantyEligible: true } } }
      }
    : {
       callId: 'syn-fail-2',
       status: 'no_answer',
       summary: 'No answer.'
      }
 });
 assert.equal(
  (
   await handoffOnly.approveScope({
    allowedSensitiveFields: ['serial_number']
   })
  ).ok,
  true
 );
 const prepared = await handoffOnly.workflow.executeCall('owner-session', {
  requestId: 'req-1',
  approvalId: 'appr-1',
  destinationName: 'Synthetic PCC Deli',
  destinationNumber: '+12065550101',
  useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
  mode: CALL_MODES.DIAL_HANDOFF,
  brief: DEFAULT_PCC_SCOPE,
  discloseAiIdentity: true,
  sensitiveValues: { serial_number: 'SYN-DYV11-44556' }
 });
 assert.equal(prepared.ok, true);
 assert.equal(prepared.outcome.status, 'handoff_ready');
 assert.ok(!JSON.stringify(prepared.outcome.facts).includes('SYN-DYV11-44556'));
 assert.deepEqual(prepared.outcome.facts.bySerial, { '[REDACTED]': { warrantyEligible: true } });
 assert.throws(() => {
  prepared.outcome = { status: 'completed' };
 }, TypeError);
 assert.throws(() => {
  prepared.outcome.status = 'completed';
 }, TypeError);
 assert.equal((await handoffOnly.approveCommit({ sourceCallRequestId: 'req-1' })).code, 'source_call_not_found');

 const failed = await handoffOnly.workflow.executeCall('owner-session', {
  requestId: 'req-2',
  approvalId: 'appr-1',
  destinationName: 'Synthetic PCC Deli',
  destinationNumber: '+12065550101',
  useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
  mode: CALL_MODES.DIAL_HANDOFF,
  brief: DEFAULT_PCC_SCOPE,
  discloseAiIdentity: true
 });
 assert.equal(failed.ok, false);
 assert.throws(() => {
  failed.ok = true;
 }, TypeError);
 assert.throws(() => {
  failed.outcome = { status: 'completed' };
 }, TypeError);
 assert.equal((await handoffOnly.approveCommit({ sourceCallRequestId: 'req-2' })).code, 'source_call_not_found');

 // 2. Concurrent approveCommitment and approveCallScope cannot overwrite or collide across maps.
 const verifyResolvers = [];
 const raced = createFixture({
  verifyApproval: async (_session, _ownerId, details, confirmation) => {
   if (confirmation === 'defer') {
    return new Promise(resolve => {
     verifyResolvers.push(() => resolve(true));
    });
   }
   return confirmation === makeConfirmation(details);
  }
 });
 // Start first approveCallScope and pause during verifyApproval.
 const scopeP1 = raced.approveScope({ approvalId: 'race-scope', confirmation: 'defer' });
 await new Promise(resolve => setTimeout(resolve, 0));
 const scopeP2 = await raced.approveScope({ approvalId: 'race-scope', confirmation: 'defer' });
 assert.equal(scopeP2.code, 'approval_replay');
 verifyResolvers.shift()();
 assert.equal((await scopeP1).ok, true);

 // Execute completed call so commitment approval can be tested under concurrency.
 const doneCall = await raced.workflow.executeCall('owner-session', {
  requestId: 'req-race',
  approvalId: 'race-scope',
  destinationName: 'Synthetic PCC Deli',
  destinationNumber: '+12065550101',
  useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
  mode: CALL_MODES.DIAL_HANDOFF,
  brief: DEFAULT_PCC_SCOPE,
  discloseAiIdentity: true
 });
 assert.equal(doneCall.ok, true);

 // Concurrent approveCommitment with identical ID: second is rejected immediately so it can never reset usedByRequestId.
 const commitP1 = raced.approveCommit({
  commitmentApprovalId: 'race-commit',
  sourceCallRequestId: 'req-race',
  confirmation: 'defer'
 });
 await new Promise(resolve => setTimeout(resolve, 0));
 const commitP2 = await raced.approveCommit({
  commitmentApprovalId: 'race-commit',
  sourceCallRequestId: 'req-race',
  confirmation: 'defer'
 });
 assert.equal(commitP2.code, 'approval_replay');
 verifyResolvers.shift()();
 assert.equal((await commitP1).ok, true);

 // Call-scope approval cannot reuse an existing commitment approval ID.
 assert.equal((await raced.approveScope({ approvalId: 'race-commit' })).code, 'approval_replay');

 // Execute commitment once; second attempt with different requestId must fail with approval_already_used.
 const c1 = await raced.workflow.executeCommitment('owner-session', {
  requestId: 'exec-c1',
  commitmentApprovalId: 'race-commit',
  sourceCallRequestId: 'req-race',
  commitmentType: COMMITMENT_TYPES.PURCHASE_ORDER,
  amountCents: 2850,
  terms: 'Large thin-crust veggie pizza, pickup at 18:30, total $28.50'
 });
 assert.equal(c1.ok, true);
 const c2 = await raced.workflow.executeCommitment('owner-session', {
  requestId: 'exec-c2',
  commitmentApprovalId: 'race-commit',
  sourceCallRequestId: 'req-race',
  commitmentType: COMMITMENT_TYPES.PURCHASE_ORDER,
  amountCents: 2850,
  terms: 'Large thin-crust veggie pizza, pickup at 18:30, total $28.50'
 });
 assert.equal(c2.code, 'approval_already_used');
 assert.equal(raced.getCommitCount(), 1);

 // 3. In-flight calls count toward maxRequests capacity under concurrency.
 let releaseInFlight;
 const capped = createFixture({
  maxRequests: 1,
  dispatch: () =>
   new Promise(resolve => {
    releaseInFlight = () => resolve({ status: 'completed', callId: 'cap-1', summary: 'Done' });
   })
 });
 assert.equal((await capped.approveScope()).ok, true);
 const firstInFlight = capped.workflow.executeCall('owner-session', {
  requestId: 'cap-req-1',
  approvalId: 'appr-1',
  destinationName: 'Synthetic PCC Deli',
  destinationNumber: '+12065550101',
  useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
  mode: CALL_MODES.DIAL_HANDOFF,
  brief: DEFAULT_PCC_SCOPE,
  discloseAiIdentity: true
 });
 await new Promise(resolve => setTimeout(resolve, 0));
 const overflow = await capped.workflow.executeCall('owner-session', {
  requestId: 'cap-req-2',
  approvalId: 'appr-1',
  destinationName: 'Synthetic PCC Deli',
  destinationNumber: '+12065550101',
  useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
  mode: CALL_MODES.DIAL_HANDOFF,
  brief: DEFAULT_PCC_SCOPE,
  discloseAiIdentity: true
 });
 assert.equal(overflow.ok, false);
 assert.equal(overflow.code, 'capacity_exceeded');
 releaseInFlight();
 assert.equal((await firstInFlight).ok, true);
 assert.equal(capped.getDispatchCount(), 1);
});

test('redacts grouped numeric secrets and blocks labeled financial credentials in any verification field', async () => {
 // 1. Known numeric membership ID is redacted even when formatted with spaces or hyphens.
 assert.equal(
  redactSensitiveText('Membership number: 9912 3456 7890 verified', ['991234567890']),
  'Membership number: [REDACTED] verified'
 );
 assert.equal(
  redactSensitiveText('Verified 9912-3456-7890 at desk', ['991234567890']),
  'Verified [REDACTED] at desk'
 );

 const groupedFixture = createFixture({
  dispatch: async () => ({
   callId: 'syn-grouped-1',
   status: 'completed',
   summary: 'Membership number: 9912 3456 7890 matched; alt 9912-3456-7890.'
  })
 });
 assert.equal(
  (
   await groupedFixture.approveScope({
    approvalId: 'appr-grouped',
    scopeSummary: 'Verify membership.',
    allowedSensitiveFields: ['membership_id']
   })
  ).ok,
  true
 );
 const groupedRes = await groupedFixture.workflow.executeCall('owner-session', {
  requestId: 'req-grouped-1',
  approvalId: 'appr-grouped',
  destinationName: 'Synthetic PCC Deli',
  destinationNumber: '+12065550101',
  useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
  mode: CALL_MODES.DIAL_HANDOFF,
  brief: 'Verify membership.',
  discloseAiIdentity: true,
  sensitiveValues: { membership_id: '991234567890' }
 });
 assert.equal(groupedRes.ok, true);
 assert.doesNotMatch(groupedRes.outcome.summary, /9912|3456|7890/);
 const groupedAudit = await groupedFixture.workflow.getAuditLog('owner-session');
 assert.doesNotMatch(JSON.stringify(groupedAudit.entries), /9912|3456|7890/);

 // 2. Labeled financial credentials disguised inside an approved serial_number field are blocked before dispatch.
 const financeFixture = createFixture();
 assert.equal(
  (
   await financeFixture.approveScope({
    approvalId: 'appr-serial',
    scopeSummary: 'Verify warranty.',
    allowedSensitiveFields: ['serial_number']
   })
  ).ok,
  true
 );
 for (const [idx, disguised] of ['cvv: 123', 'cvc 4567', 'ssn: 123-45-6789', 'routing # 021000021', 'pin=9876'].entries()) {
  const blocked = await financeFixture.workflow.executeCall('owner-session', {
   requestId: `req-fin-${idx}`,
   approvalId: 'appr-serial',
   destinationName: 'Synthetic PCC Deli',
   destinationNumber: '+12065550101',
   useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
   mode: CALL_MODES.DIAL_HANDOFF,
   brief: 'Verify warranty.',
   discloseAiIdentity: true,
   sensitiveValues: { serial_number: disguised }
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'payment_disclosure_blocked');
 }
 assert.equal(financeFixture.getDispatchCount(), 0);
});

test('redacts and blocks structured financial credential keys across casings without breaking benign keys', async () => {
 const sanitized = sanitizePayload({
  cvc: '123',
  pin: 4321,
  ssn: '123-45-6789',
  csc: '456',
  iban: 'DE89370400440532013000',
  cardNumber: '4242',
  'card-number': '4111',
  routing: '021000021',
  routingNumber: '021000021',
  accountNumber: '987654321',
  bankAccount: '11223344',
  paymentDetails: 'visa',
  CVV: '789',
  PIN: 9876,
  serialNumber: 'SN-4455',
  membershipId: 'MEM-7788',
  pickupWindow: '18:30',
  shippingStatus: 'ready',
  toppings: 'pineapple, spinach',
  opinion: 'great'
 });
 for (const key of [
  'cvc',
  'pin',
  'ssn',
  'csc',
  'iban',
  'cardNumber',
  'card-number',
  'routing',
  'routingNumber',
  'accountNumber',
  'bankAccount',
  'paymentDetails',
  'CVV',
  'PIN',
  'serialNumber',
  'membershipId'
 ]) {
  assert.equal(sanitized[key], '[REDACTED]', `expected ${key} to be redacted`);
 }
 assert.equal(sanitized.pickupWindow, '18:30');
 assert.equal(sanitized.shippingStatus, 'ready');
 assert.equal(sanitized.toppings, 'pineapple, spinach');
 assert.equal(sanitized.opinion, 'great');

 // Provider facts containing structured financial credentials are redacted before caching and replay.
 const f = createFixture({
  dispatch: async () => ({
   callId: 'syn-struct-1',
   status: 'completed',
   summary: 'Confirmed pickup window.',
   facts: {
    cvc: '123',
    pin: 4321,
    ssn: '123-45-6789',
    routingNumber: '021000021',
    pickupWindow: '18:30'
   }
  })
 });

 for (const blockedField of ['cvc', 'PIN', 'ssn', 'cardNumber', 'routing-number', 'routing', 'iban']) {
  assert.equal((await f.approveScope({ allowedSensitiveFields: [blockedField] })).code, 'payment_disclosure_blocked');
 }
 assert.equal((await f.approveScope({ allowedSensitiveFields: [null] })).code, 'invalid_sensitive_field');
 assert.equal((await f.approveScope()).ok, true);

 for (const [idx, sensitiveValues] of [
  { cvc: '123' },
  { pin: 4321 },
  { ssn: '123-45-6789' },
  { cardNumber: '4242' }
 ].entries()) {
  const blocked = await f.workflow.executeCall('owner-session', {
   requestId: `req-struct-block-${idx}`,
   approvalId: 'appr-1',
   destinationName: 'Synthetic PCC Deli',
   destinationNumber: '+12065550101',
   useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
   mode: CALL_MODES.DIAL_HANDOFF,
   brief: DEFAULT_PCC_SCOPE,
   discloseAiIdentity: true,
   sensitiveValues
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'payment_disclosure_blocked');
 }
 assert.equal(f.getDispatchCount(), 0);

 const callReq = {
  requestId: 'req-struct-facts',
  approvalId: 'appr-1',
  destinationName: 'Synthetic PCC Deli',
  destinationNumber: '+12065550101',
  useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
  mode: CALL_MODES.DIAL_HANDOFF,
  brief: DEFAULT_PCC_SCOPE,
  discloseAiIdentity: true
 };
 const res = await f.workflow.executeCall('owner-session', callReq);
 const replay = await f.workflow.executeCall('owner-session', callReq);
 for (const result of [res, replay]) {
  assert.equal(result.ok, true);
  assert.deepEqual(result.outcome.facts, {
   cvc: '[REDACTED]',
   pin: '[REDACTED]',
   ssn: '[REDACTED]',
   routingNumber: '[REDACTED]',
   pickupWindow: '18:30'
  });
 }
 assert.equal(replay.idempotentReplay, true);
});

test('binds shortcutName to owner-confirmed call scope approval and rejects unapproved substitutions', async () => {
 const f = createFixture();

 for (const [idx, badShortcut] of [123, '   ', 'bad/shortcut!', 'Card 4111-1111-1111-1111'].entries()) {
  const res = await f.approveScope({
   approvalId: `appr-bad-sc-${idx}`,
   mode: CALL_MODES.HUMAN_ASSISTED_SHORTCUT,
   shortcutName: badShortcut
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'invalid_input');
 }

 const defaultScope = await f.approveScope({
  approvalId: 'appr-sc-default',
  mode: CALL_MODES.HUMAN_ASSISTED_SHORTCUT
 });
 assert.equal(defaultScope.ok, true);
 assert.equal(defaultScope.approval.shortcutName, 'FamilyHub Call Handoff');

 const substituted = await f.workflow.executeCall('owner-session', {
  requestId: 'req-sc-fresh-sub',
  approvalId: 'appr-sc-default',
  destinationName: 'Synthetic PCC Deli',
  destinationNumber: '+12065550101',
  useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
  mode: CALL_MODES.HUMAN_ASSISTED_SHORTCUT,
  brief: DEFAULT_PCC_SCOPE,
  shortcutName: 'Other Shortcut',
  discloseAiIdentity: true
 });
 assert.equal(substituted.ok, false);
 assert.equal(substituted.code, 'approval_mismatch');
 assert.equal(f.getDispatchCount(), 0);

 const customScope = await f.approveScope({
  approvalId: 'appr-sc-custom',
  mode: CALL_MODES.HUMAN_ASSISTED_SHORTCUT,
  shortcutName: 'FamilyHub Warranty Handoff'
 });
 assert.equal(customScope.ok, true);
 assert.equal(customScope.approval.shortcutName, 'FamilyHub Warranty Handoff');

 const omittedMismatch = await f.workflow.executeCall('owner-session', {
  requestId: 'req-sc-omit-mismatch',
  approvalId: 'appr-sc-custom',
  destinationName: 'Synthetic PCC Deli',
  destinationNumber: '+12065550101',
  useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
  mode: CALL_MODES.HUMAN_ASSISTED_SHORTCUT,
  brief: DEFAULT_PCC_SCOPE,
  discloseAiIdentity: true
 });
 assert.equal(omittedMismatch.ok, false);
 assert.equal(omittedMismatch.code, 'approval_mismatch');
 assert.equal(f.getDispatchCount(), 0);

 const matched = await f.workflow.executeCall('owner-session', {
  requestId: 'req-sc-custom-ok',
  approvalId: 'appr-sc-custom',
  destinationName: 'Synthetic PCC Deli',
  destinationNumber: '+12065550101',
  useCase: USE_CASES.PICKUP_ORDER_INQUIRY,
  mode: CALL_MODES.HUMAN_ASSISTED_SHORTCUT,
  brief: DEFAULT_PCC_SCOPE,
  shortcutName: 'FamilyHub Warranty Handoff',
  discloseAiIdentity: true
 });
 assert.equal(matched.ok, true);
 assert.ok(
  matched.outcome.handoff.shortcutUrl.startsWith(
   'shortcuts://run-shortcut?name=FamilyHub%20Warranty%20Handoff&input=text&text='
  )
 );
 assert.equal(f.getDispatchCount(), 1);
});

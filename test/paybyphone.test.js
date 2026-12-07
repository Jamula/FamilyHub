import test from 'node:test';
import assert from 'node:assert/strict';
import {
 createPayByPhoneAssistant,
 buildExpirationReminders,
 sanitizeAuditEntry
} from '../src/integrations/paybyphone.js';

const BASE_TIME=Date.UTC(2026,11,6,18,0,0);

const SAMPLE_ZONES=[
 {
  code:'50123',
  label:'Downtown Library Lot',
  region:'US',
  lat:47.6101,
  lon:-122.2015,
  maxStayMinutes:180,
  allowExtend:true,
  ratePerHourCents:400,
  serviceFeeCents:35,
  currency:'USD'
 },
 {
  code:'50124',
  label:'Library East Curb (No Extend)',
  region:'US',
  lat:47.6104,
  lon:-122.2012,
  maxStayMinutes:60,
  allowExtend:false,
  ratePerHourCents:500,
  serviceFeeCents:25,
  currency:'USD'
 },
 {
  code:'75001',
  label:'Paris Center Zone',
  region:'FR',
  lat:48.8566,
  lon:2.3522,
  maxStayMinutes:120,
  allowExtend:true,
  ratePerHourCents:600,
  serviceFeeCents:0,
  currency:'EUR'
 },
 {
  code:'8001',
  label:'Zurich Old Town',
  region:'CH',
  lat:47.3769,
  lon:8.5417,
  maxStayMinutes:120,
  allowExtend:true,
  ratePerHourCents:450,
  serviceFeeCents:0,
  currency:'CHF'
 }
];

const SAMPLE_VEHICLES=[
 {id:'tesla-y',label:'Family Model Y',plateHint:'***4821'},
 {id:'sedan-2',label:'Commuter Sedan',plateHint:'***9104'}
];

const SYNTHETIC_MEMBERS={
 'owner-1':{id:'owner-1',role:'owner',active:true},
 'parent-1':{id:'parent-1',role:'parent',active:true},
 'child-1':{id:'child-1',role:'child',active:true},
 'revoked-1':{id:'revoked-1',role:'parent',active:false}
};

function makeFixture({enabled=true,provider=null,onAudit=null,allowedRoles=['owner','parent'],startTime=BASE_TIME}={}){
 let clock=startTime;
 const members={...SYNTHETIC_MEMBERS};
 let memberLookupFails=false;
 const assistant=createPayByPhoneAssistant({
  enabled,
  allowedRoles,
  zones:SAMPLE_ZONES,
  vehicles:SAMPLE_VEHICLES,
  provider,
  onAudit,
  now:()=>clock,
  resolveMember:async id=>{
   if(memberLookupFails)throw Error('directory unavailable');
   return members[id]||null;
  }
 });
 return {
  assistant,
  advance(ms){clock+=ms;},
  now(){return clock;},
  setMember(id,value){members[id]=value;},
  failMemberLookup(flag){memberLookupFails=flag;}
 };
}

async function prepareAndConfirmStart(assistant,actor='owner-1',overrides={}){
 const prepared=await assistant.prepareConfirmation(actor,{
  operation:'start',
  zoneCode:'50123',
  vehicleId:'tesla-y',
  durationMinutes:60,
  zoneVerifiedByUser:true,
  vehicleVerifiedByUser:true,
  ...overrides
 });
 assert.equal(prepared.ok,true);
 return {
  prepared,
  confirmPayload(idempotencyKey='idem-start-0001',execOverrides={}){
   return {
    idempotencyKey,
    confirmationId:prepared.confirmationId,
    confirmationDigest:prepared.confirmationDigest,
    confirmExactCharge:true,
    confirmedDetails:{
     vehicleId:prepared.summary.vehicleId,
     zoneCode:prepared.summary.zoneCode,
     durationMinutes:prepared.summary.durationMinutes,
     totalCostCents:prepared.summary.totalCostCents,
     currency:prepared.summary.currency,
     sessionId:prepared.summary.sessionId
    },
    ...execOverrides
   };
  }
 };
}

test('validates configuration strictly and rejects invalid or sensitive definitions',()=>{
 assert.throws(()=>createPayByPhoneAssistant({}),/Invalid PayByPhone assistant configuration/);
 assert.throws(()=>createPayByPhoneAssistant({resolveMember:async()=>null,allowedRoles:['child']}),/Invalid PayByPhone assistant configuration/);
 assert.throws(()=>createPayByPhoneAssistant({resolveMember:async()=>null,confirmationTtlMs:1000}),/Invalid PayByPhone assistant configuration/);
 assert.throws(()=>createPayByPhoneAssistant({resolveMember:async()=>null,provider:{supportsDirectPayment:true}}),/Invalid PayByPhone provider configuration/);
 assert.throws(()=>createPayByPhoneAssistant({resolveMember:async()=>null,zones:[SAMPLE_ZONES[0],SAMPLE_ZONES[0]]}),/Duplicate PayByPhone zone code/);
 assert.throws(()=>createPayByPhoneAssistant({resolveMember:async()=>null,vehicles:[SAMPLE_VEHICLES[0],SAMPLE_VEHICLES[0]]}),/Duplicate PayByPhone vehicle ID/);
 assert.throws(()=>createPayByPhoneAssistant({resolveMember:async()=>null,zones:[{...SAMPLE_ZONES[0],region:'XX'}]}),/Invalid PayByPhone zone configuration/);
 assert.throws(()=>createPayByPhoneAssistant({resolveMember:async()=>null,vehicles:[{...SAMPLE_VEHICLES[0],secret:'nope'}]}),/Invalid PayByPhone vehicle configuration/);
 assert.throws(()=>buildExpirationReminders(null),/Invalid parking session/);
 assert.throws(()=>buildExpirationReminders({sessionId:'s1',zoneCode:'50123',vehicleId:'tesla-y',expiresAt:BASE_TIME+3600000},{room:'unknown'}),/Invalid reminder room/);
 assert.throws(()=>buildExpirationReminders({sessionId:'s1',zoneCode:'50123',vehicleId:'tesla-y',expiresAt:BASE_TIME+3600000},{leadMinutes:[0]}),/Invalid lead minutes/);
 assert.throws(()=>buildExpirationReminders({sessionId:'s1',zoneCode:'50123',vehicleId:'tesla-y',expiresAt:BASE_TIME+3600000},{now:NaN}),/Invalid clock value/);
});

test('module defaults to disabled and fails closed without invoking member lookup or provider',async()=>{
 let lookupCalls=0,providerCalls=0;
 const assistant=createPayByPhoneAssistant({
  zones:SAMPLE_ZONES,
  vehicles:SAMPLE_VEHICLES,
  resolveMember:async()=>{lookupCalls++;return SYNTHETIC_MEMBERS['owner-1'];},
  provider:{
   supportsDirectPayment:true,
   startSession:async()=>{providerCalls++;return {};},
   extendSession:async()=>{providerCalls++;return {};}
  }
 });
 assert.equal(assistant.enabled,false);
 const res1=await assistant.suggestZonesFromTeslaLocation('owner-1',{vehicleId:'tesla-y',lat:47.6101,lon:-122.2015,parkedAt:BASE_TIME});
 const res2=await assistant.prepareConfirmation('owner-1',{operation:'start',zoneCode:'50123',vehicleId:'tesla-y',durationMinutes:60,zoneVerifiedByUser:true,vehicleVerifiedByUser:true});
 const res3=await assistant.executeParkingAction('owner-1',{idempotencyKey:'idem-disabled-1'});
 const res4=await assistant.recordManualSession('owner-1',{zoneCode:'50123',vehicleId:'tesla-y',expiresAt:BASE_TIME+3600000});
 const res5=await assistant.getAuditLog('owner-1');
 for(const res of [res1,res2,res3,res4,res5])assert.equal(res.code,'disabled');
 assert.equal(lookupCalls,0);
 assert.equal(providerCalls,0);
});

test('enforces default-deny member authorization across roles, revoked users, and lookup errors',async()=>{
 const f=makeFixture();
 assert.equal((await f.assistant.prepareConfirmation('child-1',{operation:'start',zoneCode:'50123',vehicleId:'tesla-y',durationMinutes:30,zoneVerifiedByUser:true,vehicleVerifiedByUser:true})).code,'forbidden');
 assert.equal((await f.assistant.prepareConfirmation('revoked-1',{operation:'start',zoneCode:'50123',vehicleId:'tesla-y',durationMinutes:30,zoneVerifiedByUser:true,vehicleVerifiedByUser:true})).code,'forbidden');
 assert.equal((await f.assistant.prepareConfirmation('unknown-9',{operation:'start',zoneCode:'50123',vehicleId:'tesla-y',durationMinutes:30,zoneVerifiedByUser:true,vehicleVerifiedByUser:true})).code,'forbidden');
 assert.equal((await f.assistant.prepareConfirmation(null,{})).code,'forbidden');
 assert.equal((await f.assistant.getAuditLog('parent-1')).code,'forbidden');
 assert.equal((await f.assistant.getAuditLog({id:'owner-1'})).ok,true);

 // Parent is authorized for parking actions by default
 const parentPrep=await f.assistant.prepareConfirmation({id:'parent-1'},{operation:'start',zoneCode:'50123',vehicleId:'tesla-y',durationMinutes:30,zoneVerifiedByUser:true,vehicleVerifiedByUser:true});
 assert.equal(parentPrep.ok,true);

 // Directory outage fails closed
 f.failMemberLookup(true);
 assert.equal((await f.assistant.getSession('owner-1','missing')).code,'authorization_unavailable');
});

test('Tesla parked-location suggestion ranks nearby zones safely and never auto-charges',async()=>{
 const f=makeFixture();
 const ok=await f.assistant.suggestZonesFromTeslaLocation('owner-1',{
  vehicleId:'tesla-y',lat:47.61015,lon:-122.20145,parkedAt:BASE_TIME-30000,shiftState:'P',accuracyMeters:15
 });
 assert.equal(ok.ok,true);
 assert.equal(ok.requiresUserVerification,true);
 assert.equal(ok.autoChargeAllowed,false);
 assert.equal(ok.lowAccuracyWarning,false);
 assert.equal(ok.candidates.length,2);
 assert.equal(ok.candidates[0].zoneCode,'50123');
 assert.equal(ok.candidates[1].zoneCode,'50124');
 assert.ok(ok.candidates[0].distanceMeters<=ok.candidates[1].distanceMeters);

 // Low accuracy warning between 101m and 250m
 const warn=await f.assistant.suggestZonesFromTeslaLocation('owner-1',{
  vehicleId:'tesla-y',lat:47.61015,lon:-122.20145,parkedAt:BASE_TIME-1000,shiftState:'P',accuracyMeters:180
 });
 assert.equal(warn.ok,true);
 assert.equal(warn.lowAccuracyWarning,true);

 // Far away returns empty list rather than guessing
 const far=await f.assistant.suggestZonesFromTeslaLocation('owner-1',{
  vehicleId:'tesla-y',lat:37.7749,lon:-122.4194,parkedAt:BASE_TIME-1000,shiftState:'P',accuracyMeters:20
 });
 assert.equal(far.ok,true);
 assert.deepEqual(far.candidates,[]);

 // Rejections: missing/moving shiftState, stale snapshot, future timestamp, missing/bad accuracy, unknown vehicle
 assert.equal((await f.assistant.suggestZonesFromTeslaLocation('owner-1',{vehicleId:'tesla-y',lat:47.6101,lon:-122.2015,parkedAt:BASE_TIME,accuracyMeters:15})).code,'vehicle_not_parked');
 assert.equal((await f.assistant.suggestZonesFromTeslaLocation('owner-1',{vehicleId:'tesla-y',lat:47.6101,lon:-122.2015,parkedAt:BASE_TIME,shiftState:'D',accuracyMeters:15})).code,'vehicle_not_parked');
 assert.equal((await f.assistant.suggestZonesFromTeslaLocation('owner-1',{vehicleId:'tesla-y',lat:47.6101,lon:-122.2015,parkedAt:BASE_TIME-20*60*1000,shiftState:'P',accuracyMeters:15})).code,'location_stale');
 assert.equal((await f.assistant.suggestZonesFromTeslaLocation('owner-1',{vehicleId:'tesla-y',lat:47.6101,lon:-122.2015,parkedAt:BASE_TIME+120*1000,shiftState:'P',accuracyMeters:15})).code,'location_stale');
 assert.equal((await f.assistant.suggestZonesFromTeslaLocation('owner-1',{vehicleId:'tesla-y',lat:47.6101,lon:-122.2015,parkedAt:BASE_TIME,shiftState:'P'})).code,'invalid_location');
 assert.equal((await f.assistant.suggestZonesFromTeslaLocation('owner-1',{vehicleId:'tesla-y',lat:47.6101,lon:-122.2015,parkedAt:BASE_TIME,shiftState:'P',accuracyMeters:400})).code,'location_inaccurate');
 assert.equal((await f.assistant.suggestZonesFromTeslaLocation('owner-1',{vehicleId:'tesla-y',lat:47.6101,lon:-122.2015,parkedAt:BASE_TIME,shiftState:'P',accuracyMeters:-5})).code,'invalid_location');
 assert.equal((await f.assistant.suggestZonesFromTeslaLocation('owner-1',{vehicleId:'unknown-car',lat:47.6101,lon:-122.2015,parkedAt:BASE_TIME,shiftState:'P',accuracyMeters:15})).code,'invalid_location');
});

test('rejects unverified zones/vehicles, bad durations, missing confirmations, and mismatched costs',async()=>{
 const f=makeFixture();
 assert.equal((await f.assistant.prepareConfirmation('owner-1',{operation:'invalid'})).code,'invalid_request');
 assert.equal((await f.assistant.prepareConfirmation('owner-1',{operation:'start',zoneCode:'50123',vehicleId:'tesla-y',durationMinutes:60,zoneVerifiedByUser:false,vehicleVerifiedByUser:true})).code,'verification_required');
 assert.equal((await f.assistant.prepareConfirmation('owner-1',{operation:'start',zoneCode:'99999',vehicleId:'tesla-y',durationMinutes:60,zoneVerifiedByUser:true,vehicleVerifiedByUser:true})).code,'invalid_zone');
 assert.equal((await f.assistant.prepareConfirmation('owner-1',{operation:'start',zoneCode:'50123',vehicleId:'ghost',durationMinutes:60,zoneVerifiedByUser:true,vehicleVerifiedByUser:true})).code,'invalid_vehicle');
 assert.equal((await f.assistant.prepareConfirmation('owner-1',{operation:'start',zoneCode:'50123',vehicleId:'tesla-y',durationMinutes:3,zoneVerifiedByUser:true,vehicleVerifiedByUser:true})).code,'invalid_duration');
 assert.equal((await f.assistant.prepareConfirmation('owner-1',{operation:'start',zoneCode:'50123',vehicleId:'tesla-y',durationMinutes:240,zoneVerifiedByUser:true,vehicleVerifiedByUser:true})).code,'invalid_duration');

 const {prepared,confirmPayload}=await prepareAndConfirmStart(f.assistant);
 assert.equal(prepared.summary.totalCostCents,435);

 // Missing idempotency key, missing confirm flag, unknown confirmation, wrong member
 assert.equal((await f.assistant.executeParkingAction('owner-1',{idempotencyKey:'short'})).code,'invalid_idempotency_key');
 assert.equal((await f.assistant.executeParkingAction('owner-1',confirmPayload('idem-noconfirm-1',{confirmExactCharge:false}))).code,'confirmation_required');
 assert.equal((await f.assistant.executeParkingAction('owner-1',confirmPayload('idem-badid-1',{confirmationId:'missing-id'}))).code,'confirmation_required');
 assert.equal((await f.assistant.executeParkingAction('parent-1',confirmPayload('idem-wronguser-1'))).code,'confirmation_required');

 // Tampered total cost or zone fails closed
 assert.equal((await f.assistant.executeParkingAction('owner-1',confirmPayload('idem-tamper-cost',{
  confirmedDetails:{...confirmPayload().confirmedDetails,totalCostCents:100}
 }))).code,'confirmation_mismatch');
 assert.equal((await f.assistant.executeParkingAction('owner-1',confirmPayload('idem-tamper-zone',{
  confirmedDetails:{...confirmPayload().confirmedDetails,zoneCode:'50124'}
 }))).code,'confirmation_mismatch');

 // Expired confirmation fails closed
 f.advance(6*60*1000);
 assert.equal((await f.assistant.executeParkingAction('owner-1',confirmPayload('idem-expired-conf'))).code,'confirmation_expired');
});

test('falls back to regional official PayByPhone handoff when direct payments are unsupported',async()=>{
 const f=makeFixture({provider:null});
 const {confirmPayload}=await prepareAndConfirmStart(f.assistant,'owner-1',{zoneCode:'75001',durationMinutes:30});
 const first=await f.assistant.executeParkingAction('owner-1',confirmPayload('idem-handoff-fr-1'));
 assert.equal(first.ok,true);
 assert.equal(first.status,'handoff_required');
 assert.equal(first.directPaymentSupported,false);
 assert.equal(first.duplicate,false);
 assert.equal(first.handoff.url,'https://m.paybyphone.fr/');
 assert.equal(first.handoff.summary.estimatedTotalCostCents,300);
 assert.equal(first.handoff.summary.currency,'EUR');

 // Replay returns idempotent duplicate without error
 const replay=await f.assistant.executeParkingAction('owner-1',confirmPayload('idem-handoff-fr-1'));
 assert.equal(replay.ok,true);
 assert.equal(replay.duplicate,true);
 assert.equal(replay.status,'handoff_required');

 // Switzerland regional URL
 const chPrep=await prepareAndConfirmStart(f.assistant,'owner-1',{zoneCode:'8001',durationMinutes:60});
 const chExec=await f.assistant.executeParkingAction('owner-1',chPrep.confirmPayload('idem-handoff-ch-1'));
 assert.equal(chExec.handoff.url,'https://m.paybyphone.ch/');

 // Record manual session after official-app checkout to enable expiration reminders
 const manual=await f.assistant.recordManualSession('owner-1',{
  zoneCode:'75001',
  vehicleId:'tesla-y',
  expiresAt:f.now()+60*60*1000,
  totalCostCents:300,
  currency:'EUR'
 });
 assert.equal(manual.ok,true);
 assert.equal(manual.session.source,'manual_handoff');
 assert.equal(manual.reminders.length,2);
 assert.equal(manual.reminders[0].leadMinutes,15);
 assert.equal(manual.reminders[1].leadMinutes,5);
 assert.equal(manual.reminders[0].id,`paybyphone:${manual.session.sessionId}:${manual.session.expiresAt}:15m`);

 // Invalid manual session inputs rejected (including currency mismatch)
 assert.equal((await f.assistant.recordManualSession('owner-1',null)).code,'invalid_request');
 assert.equal((await f.assistant.recordManualSession('owner-1',{zoneCode:'bad',vehicleId:'tesla-y',expiresAt:f.now()+3600000})).code,'invalid_zone');
 assert.equal((await f.assistant.recordManualSession('owner-1',{zoneCode:'75001',vehicleId:'bad',expiresAt:f.now()+3600000})).code,'invalid_vehicle');
 assert.equal((await f.assistant.recordManualSession('owner-1',{zoneCode:'75001',vehicleId:'tesla-y',expiresAt:f.now()-1000})).code,'invalid_session_window');
 assert.equal((await f.assistant.recordManualSession('owner-1',{zoneCode:'75001',vehicleId:'tesla-y',expiresAt:f.now()+300*60*1000})).code,'invalid_duration');
 assert.equal((await f.assistant.recordManualSession('owner-1',{zoneCode:'75001',vehicleId:'tesla-y',expiresAt:f.now()+60*60*1000,totalCostCents:-1})).code,'invalid_amount');
 assert.equal((await f.assistant.recordManualSession('owner-1',{zoneCode:'75001',vehicleId:'tesla-y',expiresAt:f.now()+60*60*1000,totalCostCents:300,currency:'USD'})).code,'currency_mismatch');
});

test('direct provider start, extend, quote override, expired session rejection, and expiration reminders',async()=>{
 const calls=[];
 let quoteMode='ok';
 const provider={
  supportsDirectPayment:true,
  async quote(req){
   if(quoteMode==='throw')throw Error('upstream timeout');
   if(quoteMode==='invalid')return {totalCostCents:-5,currency:'USD'};
   if(quoteMode==='eur')return {totalCostCents:req.durationMinutes*10,currency:'EUR'};
   return {totalCostCents:req.durationMinutes*10,currency:'USD'};
  },
  async startSession(req){
   calls.push({op:'start',req});
   return {providerSessionId:'pbp-sess-1',startedAt:f.now(),expiresAt:f.now()+req.durationMinutes*60000};
  },
  async extendSession(req){
   calls.push({op:'extend',req});
   if(req.idempotencyKey==='idem-no-advance-1'){
    return {providerSessionId:'pbp-sess-same',expiresAt:startedExpiry};
   }
   return {providerSessionId:'pbp-sess-1-ext',expiresAt:f.now()+90*60000};
  }
 };
 let startedExpiry=0;
 const f=makeFixture({provider});

 // Quote error / invalid quote fails closed and provides handoff
 quoteMode='throw';
 const failedQuote=await f.assistant.prepareConfirmation('owner-1',{operation:'start',zoneCode:'50123',vehicleId:'tesla-y',durationMinutes:60,zoneVerifiedByUser:true,vehicleVerifiedByUser:true});
 assert.equal(failedQuote.code,'quote_unavailable');
 assert.equal(failedQuote.handoff.url,'https://m.paybyphone.com/');

 quoteMode='invalid';
 assert.equal((await f.assistant.prepareConfirmation('owner-1',{operation:'start',zoneCode:'50123',vehicleId:'tesla-y',durationMinutes:60,zoneVerifiedByUser:true,vehicleVerifiedByUser:true})).code,'quote_unavailable');

 // Normal start
 quoteMode='ok';
 const startPrep=await prepareAndConfirmStart(f.assistant,'owner-1',{durationMinutes:60});
 assert.equal(startPrep.prepared.summary.totalCostCents,600);
 const started=await f.assistant.executeParkingAction('owner-1',startPrep.confirmPayload('idem-direct-start-1'));
 assert.equal(started.ok,true);
 assert.equal(started.status,'confirmed');
 assert.equal(started.session.totalCostCents,600);
 assert.equal(started.reminders.length,2);
 startedExpiry=started.session.expiresAt;

 // Extension validations: non-extendable zone, missing session, mismatched zone/vehicle, max stay exceeded, currency mismatch
 assert.equal((await f.assistant.prepareConfirmation('owner-1',{operation:'extend',zoneCode:'50124',vehicleId:'tesla-y',durationMinutes:30,sessionId:started.session.sessionId,zoneVerifiedByUser:true,vehicleVerifiedByUser:true})).code,'extension_not_allowed');
 assert.equal((await f.assistant.prepareConfirmation('owner-1',{operation:'extend',zoneCode:'50123',vehicleId:'tesla-y',durationMinutes:30,sessionId:'missing',zoneVerifiedByUser:true,vehicleVerifiedByUser:true})).code,'session_not_found');
 assert.equal((await f.assistant.prepareConfirmation('owner-1',{operation:'extend',zoneCode:'50123',vehicleId:'sedan-2',durationMinutes:30,sessionId:started.session.sessionId,zoneVerifiedByUser:true,vehicleVerifiedByUser:true})).code,'session_mismatch');
 assert.equal((await f.assistant.prepareConfirmation('owner-1',{operation:'extend',zoneCode:'50123',vehicleId:'tesla-y',durationMinutes:150,sessionId:started.session.sessionId,zoneVerifiedByUser:true,vehicleVerifiedByUser:true})).code,'max_stay_exceeded');
 quoteMode='eur';
 assert.equal((await f.assistant.prepareConfirmation('owner-1',{operation:'extend',zoneCode:'50123',vehicleId:'tesla-y',durationMinutes:30,sessionId:started.session.sessionId,zoneVerifiedByUser:true,vehicleVerifiedByUser:true})).code,'currency_mismatch');
 quoteMode='ok';

 // Extension response that fails to advance current session expiration is treated as uncertain
 f.advance(30*60*1000);
 const noAdvPrep=await f.assistant.prepareConfirmation('owner-1',{
  operation:'extend',zoneCode:'50123',vehicleId:'tesla-y',durationMinutes:30,
  sessionId:started.session.sessionId,zoneVerifiedByUser:true,vehicleVerifiedByUser:true
 });
 const noAdvExec=await f.assistant.executeParkingAction('owner-1',{
  idempotencyKey:'idem-no-advance-1',
  confirmationId:noAdvPrep.confirmationId,
  confirmationDigest:noAdvPrep.confirmationDigest,
  confirmExactCharge:true,
  confirmedDetails:{
   vehicleId:'tesla-y',zoneCode:'50123',durationMinutes:30,
   totalCostCents:noAdvPrep.summary.totalCostCents,currency:'USD',sessionId:started.session.sessionId
  }
 });
 assert.equal(noAdvExec.ok,false);
 assert.equal(noAdvExec.code,'payment_uncertain');
 assert.equal((await f.assistant.getSession('owner-1',started.session.sessionId)).session.totalMinutes,60);
 assert.equal((await f.assistant.getSession('owner-1',started.session.sessionId)).session.reconciliationRequired,true);
 // Further extensions are blocked until the uncertain session is explicitly reconciled
 assert.equal((await f.assistant.prepareConfirmation('owner-1',{
  operation:'extend',zoneCode:'50123',vehicleId:'tesla-y',durationMinutes:60,
  sessionId:started.session.sessionId,zoneVerifiedByUser:true,vehicleVerifiedByUser:true
 })).code,'reconciliation_required');
 // Reconcile session back to verified original expiry via recordManualSession
 const reconciled=await f.assistant.recordManualSession('owner-1',{
  sessionId:started.session.sessionId,zoneCode:'50123',vehicleId:'tesla-y',
  startedAt:started.session.startedAt,expiresAt:started.session.expiresAt,
  totalCostCents:started.session.totalCostCents,currency:'USD'
 });
 assert.equal(reconciled.ok,true);
 assert.equal(reconciled.session.reconciliationRequired,false);

 // Valid extend after 30 minutes produces revisioned reminder IDs and returns superseded reminder IDs
 const extPrep=await f.assistant.prepareConfirmation('owner-1',{
  operation:'extend',zoneCode:'50123',vehicleId:'tesla-y',durationMinutes:60,
  sessionId:started.session.sessionId,zoneVerifiedByUser:true,vehicleVerifiedByUser:true
 });
 assert.equal(extPrep.ok,true);
 const extended=await f.assistant.executeParkingAction('owner-1',{
  idempotencyKey:'idem-direct-ext-1',
  confirmationId:extPrep.confirmationId,
  confirmationDigest:extPrep.confirmationDigest,
  confirmExactCharge:true,
  confirmedDetails:{
   vehicleId:'tesla-y',zoneCode:'50123',durationMinutes:60,
   totalCostCents:extPrep.summary.totalCostCents,currency:'USD',sessionId:started.session.sessionId
  }
 });
 assert.equal(extended.ok,true);
 assert.equal(extended.session.totalMinutes,120);
 assert.equal(extended.session.totalCostCents,1200);
 assert.deepEqual(extended.cancelledReminderIds,started.reminders.map(r=>r.id));
 assert.notEqual(extended.reminders[0].id,started.reminders[0].id);
 assert.equal(extended.reminders[0].id,`paybyphone:${started.session.sessionId}:${extended.session.expiresAt}:15m`);
 assert.equal(calls.length,3);

 // Active reminder listing
 const list1=await f.assistant.listExpirationReminders('owner-1',{leadMinutes:[15,5],room:'family'});
 assert.equal(list1.ok,true);
 assert.equal(list1.reminders.length,2);
 assert.equal(list1.reminders[0].room,'family');
 assert.equal((await f.assistant.listExpirationReminders('owner-1',{room:'invalid'})).code,'invalid_room');
 assert.equal((await f.assistant.listExpirationReminders('owner-1',{leadMinutes:[]})).code,'invalid_lead_minutes');

 // Session expiring between prepareConfirmation and executeParkingAction must fail closed
 f.advance(88*60*1000); // 2 minutes left
 const lateExtPrep=await f.assistant.prepareConfirmation('owner-1',{
  operation:'extend',zoneCode:'50123',vehicleId:'tesla-y',durationMinutes:30,
  sessionId:started.session.sessionId,zoneVerifiedByUser:true,vehicleVerifiedByUser:true
 });
 assert.equal(lateExtPrep.ok,true);
 f.advance(3*60*1000); // now expired
 const lateExtExec=await f.assistant.executeParkingAction('owner-1',{
  idempotencyKey:'idem-late-ext-1',
  confirmationId:lateExtPrep.confirmationId,
  confirmationDigest:lateExtPrep.confirmationDigest,
  confirmExactCharge:true,
  confirmedDetails:{
   vehicleId:'tesla-y',zoneCode:'50123',durationMinutes:30,
   totalCostCents:lateExtPrep.summary.totalCostCents,currency:'USD',sessionId:started.session.sessionId
  }
 });
 assert.equal(lateExtExec.code,'session_expired');
 assert.equal(calls.length,3);

 // Expired session cannot be prepared for extend and produces zero reminders
 assert.equal((await f.assistant.prepareConfirmation('owner-1',{
  operation:'extend',zoneCode:'50123',vehicleId:'tesla-y',durationMinutes:30,
  sessionId:started.session.sessionId,zoneVerifiedByUser:true,vehicleVerifiedByUser:true
 })).code,'session_expired');
 const afterExpiry=await f.assistant.getSession('owner-1',started.session.sessionId);
 assert.equal(afterExpiry.session.status,'expired');
 assert.equal(afterExpiry.session.remainingMinutes,0);
 assert.deepEqual((await f.assistant.listExpirationReminders('owner-1')).reminders,[]);
 assert.deepEqual(buildExpirationReminders(afterExpiry.session,{now:f.now()}),[]);
});

test('prevents duplicate payments under sequential replay, concurrent race, and provider failures',async()=>{
 let startCalls=0;
 let releaseFirst;
 let markFirstEntered;
 const firstEntered=new Promise(resolve=>{markFirstEntered=resolve;});
 const provider={
  supportsDirectPayment:true,
  async startSession(req){
   startCalls++;
   if(req.idempotencyKey==='idem-race-key'){
    markFirstEntered();
    await new Promise(resolve=>{releaseFirst=resolve;});
    return {providerSessionId:'pbp-race-1',expiresAt:f.now()+3600000};
   }
   if(req.idempotencyKey==='idem-declined-1'){
    const err=Error('Card declined 4111-1111-1111-1111');
    err.code='payment_declined';
    throw err;
   }
   if(req.idempotencyKey==='idem-timeout-1'){
    throw Error('network timeout Bearer secret-provider-token-999');
   }
   if(req.idempotencyKey==='idem-badresp-1'){
    return {providerSessionId:'bad',expiresAt:f.now()-1};
   }
   return {providerSessionId:'pbp-ok-1',expiresAt:f.now()+3600000};
  },
  async extendSession(){return {providerSessionId:'pbp-ext',expiresAt:f.now()+3600000};}
 };
 const f=makeFixture({provider});

 // 1. Concurrent calls with the same idempotencyKey invoke provider once
 const racePrep=await prepareAndConfirmStart(f.assistant);
 const p1=f.assistant.executeParkingAction('owner-1',racePrep.confirmPayload('idem-race-key'));
 await firstEntered;
 const p2=f.assistant.executeParkingAction('owner-1',racePrep.confirmPayload('idem-race-key'));
 // Different idempotencyKey reusing the same confirmationId is rejected immediately
 const p3=f.assistant.executeParkingAction('owner-1',racePrep.confirmPayload('idem-race-other'));
 await new Promise(resolve=>setImmediate(resolve));
 releaseFirst();
 const [r1,r2,r3]=await Promise.all([p1,p2,p3]);
 assert.equal(startCalls,1);
 assert.equal(r1.ok,true);
 assert.equal(r1.duplicate,false);
 assert.equal(r2.ok,true);
 assert.equal(r2.duplicate,true);
 assert.equal(r2.session.sessionId,r1.session.sessionId);
 assert.equal(r3.ok,false);
 assert.equal(r3.code,'duplicate_request');

 // Sequential replay and idempotency conflict
 const seqReplay=await f.assistant.executeParkingAction('owner-1',racePrep.confirmPayload('idem-race-key'));
 assert.equal(seqReplay.ok,true);
 assert.equal(seqReplay.duplicate,true);
 assert.equal(startCalls,1);
 assert.equal((await f.assistant.executeParkingAction('parent-1',racePrep.confirmPayload('idem-race-key'))).code,'idempotency_conflict');

 // 2. Definite payment failure -> blocks automatic retry, returns handoff, leaks no card digits
 const decPrep=await prepareAndConfirmStart(f.assistant);
 const dec=await f.assistant.executeParkingAction('owner-1',decPrep.confirmPayload('idem-declined-1'));
 assert.equal(dec.ok,false);
 assert.equal(dec.code,'payment_failed');
 assert.equal(dec.retryAllowed,false);
 assert.ok(dec.handoff.url.startsWith('https://m.paybyphone.'));
 assert.ok(!JSON.stringify(dec).includes('4111'));
 const decReplay=await f.assistant.executeParkingAction('owner-1',decPrep.confirmPayload('idem-declined-1'));
 assert.equal(decReplay.code,'duplicate_request');
 assert.equal(decReplay.duplicate,true);
 assert.equal(startCalls,2);

 // 3. Uncertain timeout -> payment_uncertain, blocks retry, leaks no bearer token
 const tPrep=await prepareAndConfirmStart(f.assistant);
 const uncertain=await f.assistant.executeParkingAction('owner-1',tPrep.confirmPayload('idem-timeout-1'));
 assert.equal(uncertain.ok,false);
 assert.equal(uncertain.code,'payment_uncertain');
 assert.equal(uncertain.retryAllowed,false);
 assert.ok(!JSON.stringify(uncertain).includes('secret-provider-token'));
 const uncertainReplay=await f.assistant.executeParkingAction('owner-1',tPrep.confirmPayload('idem-timeout-1'));
 assert.equal(uncertainReplay.code,'payment_uncertain');
 assert.equal(uncertainReplay.duplicate,true);
 assert.equal(startCalls,3);

 // 4. Uncertain start locks competing starts on the same vehicle/zone until reconciled; malformed provider response on another zone -> uncertain
 assert.equal((await f.assistant.prepareConfirmation('owner-1',{
  operation:'start',zoneCode:'50123',vehicleId:'tesla-y',durationMinutes:60,
  zoneVerifiedByUser:true,vehicleVerifiedByUser:true
 })).code,'reconciliation_required');
 const badPrep=await prepareAndConfirmStart(f.assistant,'owner-1',{zoneCode:'50124'});
 const badResp=await f.assistant.executeParkingAction('owner-1',badPrep.confirmPayload('idem-badresp-1'));
 assert.equal(badResp.code,'payment_uncertain');
 assert.equal(startCalls,4);
});

test('serializes concurrent extensions and revalidates cumulative maximum stay at execution time',async()=>{
 let extendCalls=0;
 let releaseFirstExtend;
 let markExtendEntered;
 const extendEntered=new Promise(resolve=>{markExtendEntered=resolve;});
 const provider={
  supportsDirectPayment:true,
  async startSession(req){
   return {providerSessionId:'pbp-max-1',startedAt:f.now(),expiresAt:f.now()+req.durationMinutes*60000};
  },
  async extendSession(req){
   extendCalls++;
   if(extendCalls===1){
    markExtendEntered();
    await new Promise(resolve=>{releaseFirstExtend=resolve;});
   }
   return {providerSessionId:`pbp-max-ext-${extendCalls}`,expiresAt:f.now()+(60+extendCalls*120)*60000};
  }
 };
 const f=makeFixture({provider});
 const startPrep=await prepareAndConfirmStart(f.assistant,'owner-1',{durationMinutes:60});
 const started=await f.assistant.executeParkingAction('owner-1',startPrep.confirmPayload('idem-ser-start-1'));
 const sid=started.session.sessionId;

 // Prepare two separate 120-minute extensions against the 60-minute session in a 180-minute zone
 const extA=await f.assistant.prepareConfirmation('owner-1',{
  operation:'extend',zoneCode:'50123',vehicleId:'tesla-y',durationMinutes:120,
  sessionId:sid,zoneVerifiedByUser:true,vehicleVerifiedByUser:true
 });
 const extB=await f.assistant.prepareConfirmation('owner-1',{
  operation:'extend',zoneCode:'50123',vehicleId:'tesla-y',durationMinutes:120,
  sessionId:sid,zoneVerifiedByUser:true,vehicleVerifiedByUser:true
 });
 assert.equal(extA.ok,true);
 assert.equal(extB.ok,true);

 const makeExec=(prep,key)=>({
  idempotencyKey:key,
  confirmationId:prep.confirmationId,
  confirmationDigest:prep.confirmationDigest,
  confirmExactCharge:true,
  confirmedDetails:{
   vehicleId:'tesla-y',zoneCode:'50123',durationMinutes:120,
   totalCostCents:prep.summary.totalCostCents,currency:'USD',sessionId:sid
  }
 });

 // Concurrent execution of extB while extA is in flight is rejected without invoking provider
 const execA=f.assistant.executeParkingAction('owner-1',makeExec(extA,'idem-ser-ext-a'));
 await extendEntered;
 const concurrentB=await f.assistant.executeParkingAction('owner-1',makeExec(extB,'idem-ser-ext-b-race'));
 assert.equal(concurrentB.ok,false);
 assert.equal(concurrentB.code,'extension_in_progress');
 assert.equal(extendCalls,1);

 releaseFirstExtend();
 const resultA=await execA;
 assert.equal(resultA.ok,true);
 assert.equal(resultA.session.totalMinutes,180);

 // Sequential execution of extB after extA completes fails cumulative max-stay revalidation
 const sequentialB=await f.assistant.executeParkingAction('owner-1',makeExec(extB,'idem-ser-ext-b-seq'));
 assert.equal(sequentialB.ok,false);
 assert.equal(sequentialB.code,'max_stay_exceeded');
 assert.equal(extendCalls,1);
 assert.equal((await f.assistant.getSession('owner-1',sid)).session.totalMinutes,180);
});

test('parses verified PayByPhone receipt emails while requiring sender auth, preserving symbols, and parsing totals',async()=>{
 const f=makeFixture();
 const verifiedAuth={dkimAligned:true,dmarcPass:true};

 // Prefers labeled Total paid over earlier Parking fee / Service fee lines and redacts card/token
 const ok=await f.assistant.parseReceiptEmail('owner-1',{
  from:'"PayByPhone Receipts" <receipts@notify.paybyphone.com>',
  emailVerification:{...verifiedAuth,verifiedDomain:'notify.paybyphone.com'},
  subject:'Your PayByPhone Parking Receipt',
  text:'Location: 50123\nDuration: 2 hours\nParking fee: $8.00\nService fee: $0.35\nTotal paid: $8.35 USD\nCard: 4111 1111 1111 1111\nAuthorization: Bearer tok_live_123456',
  receivedAt:BASE_TIME
 });
 assert.equal(ok.ok,true);
 assert.deepEqual(ok.expense,{
  vendor:'PayByPhone',
  senderVerified:true,
  zoneCode:'50123',
  amountCents:835,
  currency:'USD',
  durationMinutes:120,
  receivedAt:BASE_TIME
 });
 assert.ok(!JSON.stringify(ok).includes('4111'));
 assert.ok(!JSON.stringify(ok).includes('tok_live'));

 // Preserves currency symbols after punctuation (£ and €) and Canadian $ CAD
 const uk=await f.assistant.parseReceiptEmail('parent-1',{
  from:'receipts@paybyphone.co.uk',
  emailVerification:verifiedAuth,
  subject:'Parking receipt Zone #50124',
  text:'Total paid: £4.50 for 45 mins'
 });
 assert.equal(uk.ok,true);
 assert.equal(uk.expense.currency,'GBP');
 assert.equal(uk.expense.amountCents,450);
 assert.equal(uk.expense.durationMinutes,45);

 const eu=await f.assistant.parseReceiptEmail('owner-1',{
  from:'receipts@paybyphone.fr',
  emailVerification:verifiedAuth,
  subject:'Receipt Zone 75001',
  text:'Total: €8.35 for 60 minutes'
 });
 assert.equal(eu.ok,true);
 assert.equal(eu.expense.currency,'EUR');
 assert.equal(eu.expense.amountCents,835);

 const ca=await f.assistant.parseReceiptEmail('owner-1',{
  from:'receipts@paybyphone.com',
  emailVerification:verifiedAuth,
  subject:'Receipt Zone 50123',
  text:'Total paid: $6.25 CAD'
 });
 assert.equal(ca.ok,true);
 assert.equal(ca.expense.currency,'CAD');
 assert.equal(ca.expense.amountCents,625);

 // Rejects unauthenticated From header, mismatched verifiedDomain, spoofed senders, ambiguous/conflicting totals, and secrets
 assert.equal((await f.assistant.parseReceiptEmail('owner-1',{from:'receipts@paybyphone.com',subject:'Receipt',text:'Zone 50123 Total: $5.00'})).code,'unverified_sender');
 assert.equal((await f.assistant.parseReceiptEmail('owner-1',{from:'receipts@paybyphone.com',emailVerification:{dkimAligned:true,dmarcPass:false},subject:'Receipt',text:'Zone 50123 Total: $5.00'})).code,'unverified_sender');
 assert.equal((await f.assistant.parseReceiptEmail('owner-1',{from:'receipts@paybyphone.com',emailVerification:{dkimAligned:true,dmarcPass:true,verifiedDomain:'other.paybyphone.com'},subject:'Receipt',text:'Zone 50123 Total: $5.00'})).code,'unverified_sender');
 assert.equal((await f.assistant.parseReceiptEmail('owner-1',{from:'"receipts@paybyphone.com" <attacker@evil.example>',emailVerification:verifiedAuth,subject:'Receipt',text:'Zone 50123 Total: $5.00'})).code,'untrusted_sender');
 assert.equal((await f.assistant.parseReceiptEmail('owner-1',{from:'receipts@paybyphone.com.evil.example',emailVerification:verifiedAuth,subject:'Receipt',text:'Zone 50123 Total: $5.00'})).code,'untrusted_sender');
 assert.equal((await f.assistant.parseReceiptEmail('owner-1',{from:'receipts@paybyphone.com\r\nBcc: evil@example.com',emailVerification:verifiedAuth,subject:'Receipt',text:'Zone 50123 Total: $5.00'})).code,'untrusted_sender');
 assert.equal((await f.assistant.parseReceiptEmail('owner-1',{from:'receipts@paybyphone.com',emailVerification:verifiedAuth,subject:'Hello',text:'No pricing info here'})).code,'unparseable_receipt');
 assert.equal((await f.assistant.parseReceiptEmail('owner-1',{from:'receipts@paybyphone.com',emailVerification:verifiedAuth,subject:'Zone 50123',text:'Total: £8.35 USD'})).code,'unparseable_receipt');
 assert.equal((await f.assistant.parseReceiptEmail('owner-1',{from:'receipts@paybyphone.com',emailVerification:verifiedAuth,subject:'Zone 50123',text:'Total: $8.35\nPaid: $9.00'})).code,'unparseable_receipt');
 assert.equal((await f.assistant.parseReceiptEmail('owner-1',{from:'receipts@paybyphone.com',emailVerification:verifiedAuth,subject:'Zone 50123',text:'Total: 8.35'})).code,'unparseable_receipt');
 assert.equal((await f.assistant.parseReceiptEmail('owner-1',{from:'receipts@paybyphone.com',emailVerification:verifiedAuth,subject:'Receipt',text:'Zone 50123 Total: $5.00',password:'secret'})).code,'sensitive_data_rejected');
 assert.equal((await f.assistant.parseReceiptEmail('owner-1',null)).code,'invalid_receipt');
});

test('rejects card details and account secrets everywhere and keeps audit logs redacted and fail-safe',async()=>{
 const auditSink=[];
 let failAudit=false;
 const f=makeFixture({
  onAudit:async entry=>{
   if(failAudit)throw Error('audit sink down');
   auditSink.push(entry);
  }
 });

 // Reject sensitive keys and embedded PAN/Bearer values in inputs
 assert.equal((await f.assistant.prepareConfirmation('owner-1',{
  operation:'start',zoneCode:'50123',vehicleId:'tesla-y',durationMinutes:60,
  zoneVerifiedByUser:true,vehicleVerifiedByUser:true,cvv:'123'
 })).code,'sensitive_data_rejected');
 assert.equal((await f.assistant.prepareConfirmation('owner-1',{
  operation:'start',zoneCode:'50123',vehicleId:'tesla-y',durationMinutes:60,
  zoneVerifiedByUser:true,vehicleVerifiedByUser:true,note:'card 4242-4242-4242-4242'
 })).code,'sensitive_data_rejected');
 assert.equal((await f.assistant.suggestZonesFromTeslaLocation('owner-1',{
  vehicleId:'tesla-y',lat:47.6101,lon:-122.2015,parkedAt:BASE_TIME,extra:['Bearer abcdef123456']
 })).code,'sensitive_data_rejected');
 assert.equal((await f.assistant.recordManualSession('owner-1',{
  zoneCode:'50123',vehicleId:'tesla-y',expiresAt:BASE_TIME+3600000,accountPin:'9876'
 })).code,'sensitive_data_rejected');
 // Numeric card number in amount field is rejected and never retained
 assert.equal((await f.assistant.recordManualSession('owner-1',{
  zoneCode:'50123',vehicleId:'tesla-y',expiresAt:BASE_TIME+3600000,totalCostCents:4111111111111111
 })).code,'sensitive_data_rejected');

 // Failing audit callback must never break a valid operation
 failAudit=true;
 const prep=await prepareAndConfirmStart(f.assistant);
 const exec=await f.assistant.executeParkingAction('owner-1',prep.confirmPayload('idem-audit-resilient-1'));
 assert.equal(exec.ok,true);
 failAudit=false;

 // Verify audit log contains zero sensitive values
 const log=await f.assistant.getAuditLog('owner-1');
 assert.equal(log.ok,true);
 const serialized=JSON.stringify(log.entries);
 for(const forbidden of ['4111111111111111','4242','9876','abcdef123456','cvv','accountPin','password'])assert.ok(!serialized.includes(forbidden));

 // Direct sanitizeAuditEntry verification (numeric card numbers, 13-digit Luhn card, timestamps, non-object)
 const cleaned=sanitizeAuditEntry({
  action:'test',
  timestamp:BASE_TIME,
  cardNumber:'4111111111111111',
  cvv:'999',
  message:'Paid 4000000000006 with Bearer supersecret123',
  amount:4111111111111111,
  luhn13:4000000000006,
  totalCostCents:400,
  ok:true,
  ignored:null
 });
 assert.equal(cleaned.cardNumber,undefined);
 assert.equal(cleaned.cvv,undefined);
 assert.equal(cleaned.timestamp,BASE_TIME);
 assert.equal(cleaned.message,'Paid [REDACTED_CARD] with [REDACTED_TOKEN]');
 assert.equal(cleaned.amount,'[REDACTED_CARD]');
 assert.equal(cleaned.luhn13,'[REDACTED_CARD]');
 assert.equal(cleaned.totalCostCents,400);
 assert.equal(cleaned.ok,true);
 assert.deepEqual(sanitizeAuditEntry(null),{});
 assert.ok(auditSink.length>0);
});

test('review regressions: tariff cost cap, provider sensitivity & duration check, uncertain extension lockout, late-extend reminder cancellation, manual session update, and receipt edge cases',async()=>{
 // 1. Computed tariff exceeding MAX_PARKING_COST_CENTS is rejected in prepareConfirmation even without provider.quote.
 const priceyAssistant=createPayByPhoneAssistant({
  enabled:true,
  resolveMember:async id=>({id,role:'owner',active:true}),
  zones:[{code:'99999',label:'Expensive Lot',region:'US',lat:47.61,lon:-122.2,maxStayMinutes:240,allowExtend:true,ratePerHourCents:1000000,serviceFeeCents:0,currency:'USD'}],
  vehicles:[{id:'tesla-y',label:'Family EV',plateHint:'EV123'}],
  now:()=>BASE_TIME
 });
 assert.equal((await priceyAssistant.prepareConfirmation('owner-1',{
  operation:'start',zoneCode:'99999',vehicleId:'tesla-y',durationMinutes:120,
  zoneVerifiedByUser:true,vehicleVerifiedByUser:true
 })).code,'invalid_amount');

 // 2. Provider response with card-like providerSessionId, card-like startedAt, or short coverage window is treated as payment_uncertain and never cached.
 for(const badResp of [
  {providerSessionId:'4111111111111111',startedAt:BASE_TIME,expiresAt:BASE_TIME+3600000},
  {providerSessionId:'pbp-card-ts',startedAt:4111111111111111,expiresAt:BASE_TIME+3600000},
  {providerSessionId:'pbp-short-1m',startedAt:BASE_TIME,expiresAt:BASE_TIME+60000}
 ]){
  const badProvFix=makeFixture({
   provider:{
    supportsDirectPayment:true,
    async startSession(){return badResp;},
    async extendSession(){return badResp;}
   }
  });
  const prep=await prepareAndConfirmStart(badProvFix.assistant,'owner-1',{durationMinutes:60});
  const exec=await badProvFix.assistant.executeParkingAction('owner-1',prep.confirmPayload('idem-bad-prov-1'));
  assert.equal(exec.ok,false);
  assert.equal(exec.code,'payment_uncertain');
  assert.equal((await badProvFix.assistant.listExpirationReminders('owner-1')).reminders.length,0);
 }

 // 3. Uncertain extension invalidates other outstanding extension confirmations and blocks further extensions until reconciled.
 let extAttempt=0;
 const uncFix=makeFixture({
  provider:{
   supportsDirectPayment:true,
   async startSession(req){return {providerSessionId:'pbp-s1',startedAt:uncFix.now(),expiresAt:uncFix.now()+req.durationMinutes*60000};},
   async extendSession(req){
    extAttempt++;
    if(extAttempt===1)throw Error('network timeout');
    return {providerSessionId:'pbp-s1-ext',expiresAt:uncFix.now()+120*60000};
   }
  }
 });
 const sPrep=await prepareAndConfirmStart(uncFix.assistant,'owner-1',{durationMinutes:60});
 const sExec=await uncFix.assistant.executeParkingAction('owner-1',sPrep.confirmPayload('idem-s-unc-1'));
 const ePrep1=await uncFix.assistant.prepareConfirmation('owner-1',{
  operation:'extend',zoneCode:'50123',vehicleId:'tesla-y',durationMinutes:30,
  sessionId:sExec.session.sessionId,zoneVerifiedByUser:true,vehicleVerifiedByUser:true
 });
 const ePrep2=await uncFix.assistant.prepareConfirmation('owner-1',{
  operation:'extend',zoneCode:'50123',vehicleId:'tesla-y',durationMinutes:30,
  sessionId:sExec.session.sessionId,zoneVerifiedByUser:true,vehicleVerifiedByUser:true
 });
 const eExec1=await uncFix.assistant.executeParkingAction('owner-1',{
  idempotencyKey:'idem-ext-unc-1',confirmationId:ePrep1.confirmationId,confirmationDigest:ePrep1.confirmationDigest,
  confirmExactCharge:true,confirmedDetails:{vehicleId:'tesla-y',zoneCode:'50123',durationMinutes:30,totalCostCents:ePrep1.summary.totalCostCents,currency:'USD',sessionId:sExec.session.sessionId}
 });
 assert.equal(eExec1.code,'payment_uncertain');
 // Second pre-prepared confirmation is invalidated (cannot bypass uncertain lock with a new idempotency key)
 const eExec2=await uncFix.assistant.executeParkingAction('owner-1',{
  idempotencyKey:'idem-ext-unc-2',confirmationId:ePrep2.confirmationId,confirmationDigest:ePrep2.confirmationDigest,
  confirmExactCharge:true,confirmedDetails:{vehicleId:'tesla-y',zoneCode:'50123',durationMinutes:30,totalCostCents:ePrep2.summary.totalCostCents,currency:'USD',sessionId:sExec.session.sessionId}
 });
 assert.equal(eExec2.ok,false);
 assert.equal(extAttempt,1);

 // 4. Extending at minute 56 (past both default 15m and 5m reminder due times) + custom lead time still cancels ALL prior revision reminder IDs.
 const lateRemFix=makeFixture({
  provider:{
   supportsDirectPayment:true,
   async startSession(req){return {providerSessionId:'pbp-r1',startedAt:lateRemFix.now(),expiresAt:lateRemFix.now()+req.durationMinutes*60000};},
   async extendSession(req){return {providerSessionId:'pbp-r1-ext',expiresAt:BASE_TIME+120*60000};}
  }
 });
 const lrStartPrep=await prepareAndConfirmStart(lateRemFix.assistant,'owner-1',{durationMinutes:60});
 const lrStart=await lateRemFix.assistant.executeParkingAction('owner-1',lrStartPrep.confirmPayload('idem-lr-start-1'));
 const customList=await lateRemFix.assistant.listExpirationReminders('owner-1',{leadMinutes:[30,10],room:'family'});
 assert.equal(customList.reminders.length,2);
 lateRemFix.advance(56*60*1000);
 const lrExtPrep=await lateRemFix.assistant.prepareConfirmation('owner-1',{
  operation:'extend',zoneCode:'50123',vehicleId:'tesla-y',durationMinutes:60,
  sessionId:lrStart.session.sessionId,zoneVerifiedByUser:true,vehicleVerifiedByUser:true
 });
 const lrExt=await lateRemFix.assistant.executeParkingAction('owner-1',{
  idempotencyKey:'idem-lr-ext-1',confirmationId:lrExtPrep.confirmationId,confirmationDigest:lrExtPrep.confirmationDigest,
  confirmExactCharge:true,confirmedDetails:{vehicleId:'tesla-y',zoneCode:'50123',durationMinutes:60,totalCostCents:lrExtPrep.summary.totalCostCents,currency:'USD',sessionId:lrStart.session.sessionId}
 });
 assert.equal(lrExt.ok,true);
 for(const oldId of [...lrStart.reminders.map(r=>r.id),...customList.reminders.map(r=>r.id)]){
  assert.ok(lrExt.cancelledReminderIds.includes(oldId),`expected ${oldId} in cancelledReminderIds`);
 }

 // 5. recordManualSession supports updating an existing verified manual session and cancels superseded reminders.
 const manFix=makeFixture();
 const man1=await manFix.assistant.recordManualSession('owner-1',{
  zoneCode:'50123',vehicleId:'tesla-y',expiresAt:BASE_TIME+60*60000,totalCostCents:435,currency:'USD'
 });
 assert.equal(man1.ok,true);
 const manExt=await manFix.assistant.recordManualSession('owner-1',{
  sessionId:man1.session.sessionId,zoneCode:'50123',vehicleId:'tesla-y',expiresAt:BASE_TIME+120*60000,totalCostCents:835,currency:'USD'
 });
 assert.equal(manExt.ok,true);
 assert.equal(manExt.session.sessionId,man1.session.sessionId);
 assert.equal(manExt.session.totalMinutes,120);
 assert.deepEqual(manExt.cancelledReminderIds,man1.reminders.map(r=>r.id));
 // Another member cannot overwrite owner's manual session
 assert.equal((await manFix.assistant.recordManualSession('parent-1',{
  sessionId:man1.session.sessionId,zoneCode:'50123',vehicleId:'tesla-y',expiresAt:BASE_TIME+150*60000,totalCostCents:1000,currency:'USD'
 })).code,'forbidden');

 // 6. parseReceiptEmail: rejects card-like receivedAt, non-string verifiedDomain, ambiguous $ without currency context, and parses fractional/compound durations accurately.
 const rcptFix=makeFixture();
 const vAuth={dkimAligned:true,dmarcPass:true};
 assert.equal((await rcptFix.assistant.parseReceiptEmail('owner-1',{
  from:'receipts@paybyphone.com',emailVerification:vAuth,subject:'Zone 50123',text:'Total paid: $5.00 USD',receivedAt:4111111111111111
 })).code,'sensitive_data_rejected');
 assert.equal((await rcptFix.assistant.parseReceiptEmail('owner-1',{
  from:'receipts@paybyphone.com',emailVerification:{dkimAligned:true,dmarcPass:true,verifiedDomain:null},subject:'Zone 50123',text:'Total paid: $5.00 USD'
 })).code,'unverified_sender');
 assert.equal((await rcptFix.assistant.parseReceiptEmail('owner-1',{
  from:'receipts@paybyphone.com',emailVerification:{dkimAligned:true,dmarcPass:true,verifiedDomain:12345},subject:'Zone 50123',text:'Total paid: $5.00 USD'
 })).code,'unverified_sender');
 // Ambiguous $ for unknown zone without region/ISO fails closed; region:'CA' resolves CAD cleanly.
 assert.equal((await rcptFix.assistant.parseReceiptEmail('owner-1',{
  from:'receipts@paybyphone.com',emailVerification:vAuth,subject:'Zone 88888',text:'Total paid: $6.25'
 })).code,'unparseable_receipt');
 const caRegion=await rcptFix.assistant.parseReceiptEmail('owner-1',{
  from:'receipts@paybyphone.com',emailVerification:vAuth,region:'CA',subject:'Zone 88888',text:'Total paid: $6.25 for 1.5 hours'
 });
 assert.equal(caRegion.ok,true);
 assert.equal(caRegion.expense.currency,'CAD');
 assert.equal(caRegion.expense.durationMinutes,90);
 // Compound duration 1 hour 30 minutes -> 90 minutes (not 60); unsupported decimal minutes -> null.
 const compound=await rcptFix.assistant.parseReceiptEmail('owner-1',{
  from:'receipts@paybyphone.com',emailVerification:vAuth,subject:'Zone 50123',text:'Duration: 1 hour 30 minutes\nTotal paid: $6.00 USD'
 });
 assert.equal(compound.ok,true);
 assert.equal(compound.expense.durationMinutes,90);
 const unsupportedDur=await rcptFix.assistant.parseReceiptEmail('owner-1',{
  from:'receipts@paybyphone.com',emailVerification:vAuth,subject:'Zone 50123',text:'Duration: 1.5 minutes\nTotal paid: $1.00 USD'
 });
 assert.equal(unsupportedDur.ok,true);
 assert.equal(unsupportedDur.expense.durationMinutes,null);

 // 7. Round-3 regressions: digit-run confirmationDigest exemption, non-blocking stalled audit sink, future start rejection (provider & manual), manual update lock during in-flight extend, preserved cost on omitted totalCostCents, and Zone preferred over prose Location.
 // 14-minute start on 50123/tesla-y produces a digest with 15 consecutive digits — must NOT be rejected by sensitive scan.
 const digitDigestFix=makeFixture();
 const dPrep=await prepareAndConfirmStart(digitDigestFix.assistant,'owner-1',{durationMinutes:14});
 const dExec=await digitDigestFix.assistant.executeParkingAction('owner-1',dPrep.confirmPayload('idem-digit-digest-1'));
 assert.equal(dExec.ok,true);

 // Stalled onAudit promise does NOT block executeParkingAction or hold the extension lock.
 const stalledAuditFix=makeFixture({
  onAudit:()=>new Promise(()=>{}),
  provider:{
   supportsDirectPayment:true,
   async startSession(req){return {providerSessionId:'pbp-sa-1',startedAt:stalledAuditFix.now(),expiresAt:stalledAuditFix.now()+req.durationMinutes*60000};},
   async extendSession(req){return {providerSessionId:'pbp-sa-ext',expiresAt:stalledAuditFix.now()+120*60000};}
  }
 });
 const saPrep=await prepareAndConfirmStart(stalledAuditFix.assistant,'owner-1',{durationMinutes:60});
 const saStart=await stalledAuditFix.assistant.executeParkingAction('owner-1',saPrep.confirmPayload('idem-stalled-audit-1'));
 assert.equal(saStart.ok,true);

 // Future-dated provider startedAt (tomorrow) is rejected as payment_uncertain; future manual startedAt is rejected as invalid_session_window.
 const futureProvFix=makeFixture({
  provider:{
   supportsDirectPayment:true,
   async startSession(){return {providerSessionId:'pbp-fut',startedAt:BASE_TIME+24*3600000,expiresAt:BASE_TIME+25*3600000};},
   async extendSession(){return {providerSessionId:'pbp-fut',expiresAt:BASE_TIME+25*3600000};}
  }
 });
 const fpPrep=await prepareAndConfirmStart(futureProvFix.assistant,'owner-1',{durationMinutes:60});
 assert.equal((await futureProvFix.assistant.executeParkingAction('owner-1',fpPrep.confirmPayload('idem-fut-prov-1'))).code,'payment_uncertain');
 assert.equal((await manFix.assistant.recordManualSession('owner-1',{
  zoneCode:'50123',vehicleId:'tesla-y',startedAt:BASE_TIME+24*3600000,expiresAt:BASE_TIME+25*3600000
 })).code,'invalid_session_window');

 // Manual session update preserves recorded totalCostCents when omitted, and is rejected while an extension is in flight.
 const manCostPreserved=await manFix.assistant.recordManualSession('owner-1',{
  sessionId:man1.session.sessionId,zoneCode:'50123',vehicleId:'tesla-y',expiresAt:BASE_TIME+150*60000
 });
 assert.equal(manCostPreserved.ok,true);
 assert.equal(manCostPreserved.session.totalCostCents,835);

 let releaseInFlightExt;
 const lockFix=makeFixture({
  provider:{
   supportsDirectPayment:true,
   async startSession(req){return {providerSessionId:'pbp-lk',startedAt:lockFix.now(),expiresAt:lockFix.now()+req.durationMinutes*60000};},
   async extendSession(){
    await new Promise(r=>{releaseInFlightExt=r;});
    return {providerSessionId:'pbp-lk-ext',expiresAt:BASE_TIME+90*60000};
   }
  }
 });
 const lkStartPrep=await prepareAndConfirmStart(lockFix.assistant,'owner-1',{durationMinutes:60});
 const lkStart=await lockFix.assistant.executeParkingAction('owner-1',lkStartPrep.confirmPayload('idem-lk-start-1'));
 const lkExtPrep=await lockFix.assistant.prepareConfirmation('owner-1',{
  operation:'extend',zoneCode:'50123',vehicleId:'tesla-y',durationMinutes:30,
  sessionId:lkStart.session.sessionId,zoneVerifiedByUser:true,vehicleVerifiedByUser:true
 });
 const lkExtPromise=lockFix.assistant.executeParkingAction('owner-1',{
  idempotencyKey:'idem-lk-ext-1',confirmationId:lkExtPrep.confirmationId,confirmationDigest:lkExtPrep.confirmationDigest,
  confirmExactCharge:true,confirmedDetails:{vehicleId:'tesla-y',zoneCode:'50123',durationMinutes:30,totalCostCents:lkExtPrep.summary.totalCostCents,currency:'USD',sessionId:lkStart.session.sessionId}
 });
 const duringExt=await lockFix.assistant.recordManualSession('owner-1',{
  sessionId:lkStart.session.sessionId,zoneCode:'50123',vehicleId:'tesla-y',expiresAt:BASE_TIME+120*60000
 });
 assert.equal(duringExt.code,'extension_in_progress');
 releaseInFlightExt();
 assert.equal((await lkExtPromise).ok,true);

 // Receipt with prose "Location: Downtown Library Lot" before "Zone: 50123" extracts zoneCode '50123' (not 'Downtown').
 const proseLoc=await rcptFix.assistant.parseReceiptEmail('owner-1',{
  from:'receipts@paybyphone.com',emailVerification:vAuth,
  subject:'Parking Receipt',
  text:'Location: Downtown Library Lot\nZone: 50123\nTotal paid: $4.35 USD'
 });
 assert.equal(proseLoc.ok,true);
 assert.equal(proseLoc.expense.zoneCode,'50123');
 assert.equal((await rcptFix.assistant.parseReceiptEmail('owner-1',{
  from:'receipts@paybyphone.com',emailVerification:vAuth,
  subject:'Parking Receipt',
  text:'Location: Downtown Library Lot\nTotal paid: $4.35 USD'
 })).code,'unparseable_receipt');

 // 8. Round-4 regressions: whitespace/NBSP/newline PAN detection, uncertain start invalidating pre-prepared competing start, and stalled extendSession timeout releasing lock for reconciliation.
 assert.throws(()=>createPayByPhoneAssistant({
  enabled:true,
  resolveMember:async id=>({id,role:'owner',active:true}),
  zones:[{code:'50123',label:'Lot',region:'US',lat:47.61,lon:-122.2,maxStayMinutes:180,allowExtend:true,ratePerHourCents:400,currency:'USD'}],
  vehicles:[{id:'v-nbsp',label:'4111\u00A01111\n1111\t1111',plateHint:'EV1'}]
 }),/Invalid PayByPhone vehicle configuration/);
 const nbspAudit=sanitizeAuditEntry({action:'test',message:'PAN 4111\u00A01111\n1111\u00A01111 here'});
 assert.equal(nbspAudit.message,'PAN [REDACTED_CARD] here');

 // Pre-prepared second start confirmation is invalidated when first start becomes payment_uncertain; recordManualSession clears lock.
 let startAttempts=0;
 const uncStartFix=makeFixture({
  provider:{
   supportsDirectPayment:true,
   async startSession(){startAttempts++;throw Error('timeout after charge');},
   async extendSession(){return {};}
  }
 });
 const sp1=await prepareAndConfirmStart(uncStartFix.assistant,'owner-1',{durationMinutes:60});
 const sp2=await prepareAndConfirmStart(uncStartFix.assistant,'owner-1',{durationMinutes:60});
 assert.equal((await uncStartFix.assistant.executeParkingAction('owner-1',sp1.confirmPayload('idem-us-1'))).code,'payment_uncertain');
 assert.equal((await uncStartFix.assistant.executeParkingAction('owner-1',sp2.confirmPayload('idem-us-2'))).ok,false);
 assert.equal(startAttempts,1);
 assert.equal((await uncStartFix.assistant.recordManualSession('owner-1',{
  zoneCode:'50123',vehicleId:'tesla-y',expiresAt:BASE_TIME+60*60000
 })).ok,true);
 assert.equal((await uncStartFix.assistant.prepareConfirmation('owner-1',{
  operation:'start',zoneCode:'50123',vehicleId:'tesla-y',durationMinutes:30,
  zoneVerifiedByUser:true,vehicleVerifiedByUser:true
 })).ok,true);

 // Stalled extendSession that never settles times out into payment_uncertain, releases lock, and allows manual reconciliation without late overwrite.
 let resolveLateExt;
 const stallExtAssistant=createPayByPhoneAssistant({
  enabled:true,
  resolveMember:async id=>({id,role:'owner',active:true}),
  zones:[{code:'50123',label:'Lot',region:'US',lat:47.61,lon:-122.2,maxStayMinutes:180,allowExtend:true,ratePerHourCents:400,currency:'USD'}],
  vehicles:[{id:'tesla-y',label:'Family EV',plateHint:'EV123'}],
  providerTimeoutMs:25,
  now:()=>BASE_TIME,
  provider:{
   supportsDirectPayment:true,
   async startSession(req){return {providerSessionId:'pbp-st',startedAt:BASE_TIME,expiresAt:BASE_TIME+req.durationMinutes*60000};},
   extendSession(){return new Promise(resolve=>{resolveLateExt=resolve;});}
  }
 });
 const stStartPrep=await prepareAndConfirmStart(stallExtAssistant,'owner-1',{durationMinutes:60});
 const stStart=await stallExtAssistant.executeParkingAction('owner-1',stStartPrep.confirmPayload('idem-st-1'));
 const stExtPrep=await stallExtAssistant.prepareConfirmation('owner-1',{
  operation:'extend',zoneCode:'50123',vehicleId:'tesla-y',durationMinutes:30,
  sessionId:stStart.session.sessionId,zoneVerifiedByUser:true,vehicleVerifiedByUser:true
 });
 const stExt=await stallExtAssistant.executeParkingAction('owner-1',{
  idempotencyKey:'idem-st-ext-1',confirmationId:stExtPrep.confirmationId,confirmationDigest:stExtPrep.confirmationDigest,
  confirmExactCharge:true,confirmedDetails:{vehicleId:'tesla-y',zoneCode:'50123',durationMinutes:30,totalCostCents:stExtPrep.summary.totalCostCents,currency:'USD',sessionId:stStart.session.sessionId}
 });
 assert.equal(stExt.code,'payment_uncertain');
 // Lock was released so owner can reconcile directly to verified 120m expiry
 const recAfterTimeout=await stallExtAssistant.recordManualSession('owner-1',{
  sessionId:stStart.session.sessionId,zoneCode:'50123',vehicleId:'tesla-y',expiresAt:BASE_TIME+120*60000,totalCostCents:800,currency:'USD'
 });
 assert.equal(recAfterTimeout.ok,true);
 // Late resolution of the abandoned promise does not overwrite reconciled state
 resolveLateExt({providerSessionId:'pbp-late',expiresAt:BASE_TIME+90*60000});
 await new Promise(r=>setTimeout(r,10));
 assert.equal((await stallExtAssistant.getSession('owner-1',stStart.session.sessionId)).session.expiresAt,BASE_TIME+120*60000);
});

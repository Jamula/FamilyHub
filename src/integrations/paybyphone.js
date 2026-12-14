// Unmounted, default-off PayByPhone parking assistant module.
// Enforces default-deny member authorization, explicit exact confirmation,
// idempotent execution, safe Tesla parked-location suggestions, expiration
// reminders, official-app/mobile-web handoff, and zero secret/card logging.
// Do not mount or enable without explicit owner rollout approval.

const REGION_HANDOFF_URLS=Object.freeze({
 US:'https://m.paybyphone.com/',
 CA:'https://m.paybyphone.com/',
 UK:'https://m.paybyphone.com/',
 DE:'https://m.paybyphone.com/',
 IT:'https://m.paybyphone.com/',
 FR:'https://m.paybyphone.fr/',
 MC:'https://m.paybyphone.fr/',
 CH:'https://m.paybyphone.ch/'
});

const OFFICIAL_RECEIPT_DOMAINS=new Set([
 'paybyphone.com',
 'paybyphone.co.uk',
 'paybyphone.fr',
 'paybyphone.ch',
 'paybyphone.de',
 'paybyphone.it'
]);

const PERMITTED_CONFIG_ROLES=new Set(['owner','parent']);
const ID_PATTERN=/^[A-Za-z0-9_-]{1,64}$/;
const IDEMPOTENCY_PATTERN=/^[A-Za-z0-9_-]{8,128}$/;
const ZONE_PATTERN=/^[A-Za-z0-9-]{2,16}$/;
const CURRENCY_PATTERN=/^[A-Z]{3}$/;
const SENSITIVE_KEY_PATTERN=/(?:card|cvv|cvc|pass(?:word)?|secret|token|auth(?:orization)?|cookie|iban|routing|accountnumber|apikey|billing|expiry|expmonth|expyear|primaryaccountnumber|(?:^|[_-])(?:pan|pin)(?:$|[_-])|accountpin|userpin)/i;
const CARD_DIGITS_PATTERN=/(?<!\d)\d(?:[\s-]?\d){12,18}(?!\d)/g;
const BEARER_PATTERN=/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const EARTH_RADIUS_METERS=6371000;
const TIMESTAMP_KEYS=new Set(['timestamp','parkedAt','startedAt','expiresAt','receivedAt']);
const MAX_PARKING_COST_CENTS=1000000;
const DURATION_ROUNDING_TOLERANCE_MS=5*60*1000;
const MAX_CLOCK_SKEW_MS=5*60*1000;
const DEFAULT_REMINDER_LEADS=Object.freeze([15,5]);
const REGION_DOLLAR_CURRENCY=Object.freeze({US:'USD',CA:'CAD'});
const TOTAL_AMOUNT_PATTERN=/\b(?:total(?:\s+(?:paid|amount|charge|cost))?|amount\s+paid|paid)\s*[:=]?\s*(?:(USD|CAD|GBP|EUR|CHF)\s*)?([$£€])?\s*(\d{1,5}\.\d{2})(?![\d.])(?:\s*(USD|CAD|GBP|EUR|CHF)\b)?/gi;

function parseReceiptDurationMinutes(text){
 if(/\b\d{1,4}\.\d+\s*(?:minutes?|mins?)\b/i.test(text))return null;
 const values=new Set();
 let scrubbed=text.replace(/(?<![\d.])(\d{1,3})\s*(?:hours?|hrs?|h)\s*(?:and\s+)?(\d{1,3})\s*(?:minutes?|mins?|m)\b/gi,(_,h,m)=>{
  values.add(Number(h)*60+Number(m));
  return ' ';
 });
 scrubbed=scrubbed.replace(/(?<![\d.])(\d{1,3}\.\d{1,2})\s*(?:hours?|hrs?)\b/gi,(_,h)=>{
  values.add(Math.round(Number(h)*60));
  return ' ';
 });
 scrubbed=scrubbed.replace(/(?<![\d.])\d{1,3}\.\d{3,}\s*(?:hours?|hrs?)\b/gi,()=>'__UNSUPPORTED__');
 if(scrubbed.includes('__UNSUPPORTED__'))return null;
 for(const match of scrubbed.matchAll(/(?<![\d.])(\d{1,4})\s*(minutes?|mins?|hours?|hrs?)\b/gi)){
  const qty=Number(match[1]);
  values.add(/^h/i.test(match[2])?qty*60:qty);
 }
 if(values.size!==1)return null;
 return [...values][0];
}

const isPlainObject=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);

function passesLuhn(digits){
 let sum=0,dbl=false;
 for(let i=digits.length-1;i>=0;i--){
  let n=digits.charCodeAt(i)-48;
  if(dbl){n*=2;if(n>9)n-=9;}
  sum+=n;dbl=!dbl;
 }
 return sum%10===0;
}

function isCardLike(match){
 const digits=match.replace(/\D/g,'');
 return digits.length>=15&&digits.length<=19||digits.length>=13&&digits.length<=14&&passesLuhn(digits);
}

function isSensitiveNumber(value,key=''){
 if(typeof value!=='number'||!Number.isFinite(value)||!Number.isInteger(value))return false;
 const digits=String(Math.trunc(Math.abs(value)));
 if(digits.length>=15&&digits.length<=19)return true;
 if(TIMESTAMP_KEYS.has(key))return false;
 return digits.length>=13&&digits.length<=14&&passesLuhn(digits);
}

function redactSecrets(value){
 if(typeof value!=='string')return '';
 return value
  .replace(CARD_DIGITS_PATTERN,m=>isCardLike(m)?'[REDACTED_CARD]':m)
  .replace(BEARER_PATTERN,'[REDACTED_TOKEN]');
}

function sanitizeText(value){
 return redactSecrets(value).slice(0,240);
}

export function containsSensitiveData(value,depth=0,key=''){
 if(depth>5||value===null||value===undefined)return false;
 if(typeof value==='number')return isSensitiveNumber(value,key);
 if(typeof value==='string'){
  for(const match of value.matchAll(CARD_DIGITS_PATTERN))if(isCardLike(match[0]))return true;
  BEARER_PATTERN.lastIndex=0;
  return BEARER_PATTERN.test(value);
 }
 if(Array.isArray(value))return value.some(item=>containsSensitiveData(item,depth+1,key));
 if(typeof value==='object'){
  for(const [entryKey,entry] of Object.entries(value)){
   if(SENSITIVE_KEY_PATTERN.test(entryKey))return true;
   if(containsSensitiveData(entry,depth+1,entryKey))return true;
  }
 }
 return false;
}

function extractSenderDomain(fromHeader){
 const trimmed=fromHeader.trim();
 if(!trimmed||trimmed.length>320||/[\r\n]/.test(trimmed))return '';
 let address=trimmed;
 if(trimmed.includes('<')||trimmed.includes('>')){
  const angle=/^[^<>]*<([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+)>$/.exec(trimmed);
  if(!angle)return '';
  address=angle[1];
 }
 const bare=/^[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)$/.exec(address);
 return bare?bare[1].toLowerCase():'';
}

export function sanitizeAuditEntry(entry){
 const clean={};
 if(!isPlainObject(entry))return Object.freeze(clean);
 for(const [key,value] of Object.entries(entry)){
  if(SENSITIVE_KEY_PATTERN.test(key))continue;
  if(value===undefined||value===null)continue;
  if(typeof value==='string')clean[key]=sanitizeText(value);
  else if(typeof value==='number'&&Number.isFinite(value))clean[key]=isSensitiveNumber(value,key)?'[REDACTED_CARD]':value;
  else if(typeof value==='boolean')clean[key]=value;
 }
 return Object.freeze(clean);
}

async function sha256Hex(payload){
 const bytes=new TextEncoder().encode(JSON.stringify(payload));
 const buffer=await crypto.subtle.digest('SHA-256',bytes);
 return Array.from(new Uint8Array(buffer),b=>b.toString(16).padStart(2,'0')).join('');
}

function haversineMeters(lat1,lon1,lat2,lon2){
 const toRad=deg=>deg*Math.PI/180;
 const dLat=toRad(lat2-lat1),dLon=toRad(lon2-lon1);
 const a=Math.sin(dLat/2)**2+Math.cos(toRad(lat1))*Math.cos(toRad(lat2))*Math.sin(dLon/2)**2;
 return 2*EARTH_RADIUS_METERS*Math.asin(Math.min(1,Math.sqrt(a)));
}

function validateZone(zone){
 if(!isPlainObject(zone)||typeof zone.code!=='string'||!ZONE_PATTERN.test(zone.code)||
    typeof zone.label!=='string'||!zone.label.trim()||zone.label.length>120||
    typeof zone.region!=='string'||!Object.hasOwn(REGION_HANDOFF_URLS,zone.region)||
    typeof zone.lat!=='number'||!Number.isFinite(zone.lat)||zone.lat<-90||zone.lat>90||
    typeof zone.lon!=='number'||!Number.isFinite(zone.lon)||zone.lon<-180||zone.lon>180||
    !Number.isSafeInteger(zone.maxStayMinutes)||zone.maxStayMinutes<5||zone.maxStayMinutes>10080||
    typeof zone.allowExtend!=='boolean'||
    !Number.isSafeInteger(zone.ratePerHourCents)||zone.ratePerHourCents<0||
    (zone.serviceFeeCents!==undefined&&(!Number.isSafeInteger(zone.serviceFeeCents)||zone.serviceFeeCents<0))||
    typeof zone.currency!=='string'||!CURRENCY_PATTERN.test(zone.currency)||
    containsSensitiveData(zone))throw Error('Invalid PayByPhone zone configuration');
 return Object.freeze({
  code:zone.code,
  label:zone.label.trim(),
  region:zone.region,
  lat:zone.lat,
  lon:zone.lon,
  maxStayMinutes:zone.maxStayMinutes,
  allowExtend:zone.allowExtend,
  ratePerHourCents:zone.ratePerHourCents,
  serviceFeeCents:zone.serviceFeeCents||0,
  currency:zone.currency
 });
}

export function validateVehicle(vehicle){
 if(!isPlainObject(vehicle)||typeof vehicle.id!=='string'||!ID_PATTERN.test(vehicle.id)||
    typeof vehicle.label!=='string'||!vehicle.label.trim()||vehicle.label.length>80||
    typeof vehicle.plateHint!=='string'||!vehicle.plateHint.trim()||vehicle.plateHint.length>16||
    containsSensitiveData(vehicle))throw Error('Invalid PayByPhone vehicle configuration');
 return Object.freeze({
  id:vehicle.id,
  label:vehicle.label.trim(),
  plateHint:vehicle.plateHint.trim()
 });
}

export function buildHandoff({zone,vehicle,durationMinutes,operation,totalCostCents,currency}){
 const url=REGION_HANDOFF_URLS[zone.region];
 return Object.freeze({
  mode:'official_app_or_mobile_web',
  url,
  region:zone.region,
  instructions:`Open PayByPhone (${url}), verify zone ${zone.code} (${zone.label}) and vehicle ${vehicle.label} (${vehicle.plateHint}), ${operation==='extend'?'select the existing active session and add':'choose'} ${durationMinutes} minutes, and complete checkout directly in PayByPhone.`,
  summary:Object.freeze({
   operation,
   zoneCode:zone.code,
   zoneLabel:zone.label,
   vehicleId:vehicle.id,
   vehicleLabel:vehicle.label,
   plateHint:vehicle.plateHint,
   durationMinutes,
   estimatedTotalCostCents:totalCostCents,
   currency
  })
 });
}

export function buildExpirationReminders(session,{leadMinutes=[15,5],room='parents',now=Date.now()}={}){
 if(!isPlainObject(session)||typeof session.sessionId!=='string'||!ID_PATTERN.test(session.sessionId)||
    typeof session.zoneCode!=='string'||!ZONE_PATTERN.test(session.zoneCode)||
    typeof session.vehicleId!=='string'||!ID_PATTERN.test(session.vehicleId)||
    !Number.isSafeInteger(session.expiresAt))throw Error('Invalid parking session for reminders');
 if(!['family','parents'].includes(room))throw Error('Invalid reminder room');
 if(!Array.isArray(leadMinutes)||!leadMinutes.length||leadMinutes.some(m=>!Number.isSafeInteger(m)||m<=0||m>1440))throw Error('Invalid lead minutes');
 if(!Number.isSafeInteger(now))throw Error('Invalid clock value');
 if(session.expiresAt<=now)return Object.freeze([]);
 const uniqueLeads=[...new Set(leadMinutes)].sort((a,b)=>b-a);
 const items=[];
 for(const minutes of uniqueLeads){
  const due=session.expiresAt-minutes*60000;
  if(due<=now)continue;
  items.push(Object.freeze({
   id:`paybyphone:${session.sessionId}:${session.expiresAt}:${minutes}m`,
   room,
   sessionId:session.sessionId,
   zoneCode:session.zoneCode,
   vehicleId:session.vehicleId,
   leadMinutes:minutes,
   due,
   dueIso:new Date(due).toISOString(),
   content:`PayByPhone parking in zone ${session.zoneCode} (${session.vehicleLabel||session.vehicleId}) expires in ${minutes} minutes.`
  }));
 }
 return Object.freeze(items);
}

export function createPayByPhoneAssistant({
 enabled=false,
 resolveMember,
 allowedRoles=['owner','parent'],
 zones=[],
 vehicles=[],
 provider=null,
 onAudit=null,
 now=()=>Date.now(),
 confirmationTtlMs=5*60*1000,
 maxTeslaLocationAgeMs=10*60*1000,
 maxZoneSuggestionDistanceMeters=150,
 providerTimeoutMs=15000
}={}){
 if(typeof enabled!=='boolean'||typeof resolveMember!=='function'||typeof now!=='function'||
    (onAudit!==null&&typeof onAudit!=='function')||
    !Array.isArray(allowedRoles)||!allowedRoles.length||allowedRoles.some(r=>typeof r!=='string'||!PERMITTED_CONFIG_ROLES.has(r))||
    !Array.isArray(zones)||!Array.isArray(vehicles)||
    !Number.isSafeInteger(confirmationTtlMs)||confirmationTtlMs<10000||confirmationTtlMs>15*60*1000||
    !Number.isSafeInteger(maxTeslaLocationAgeMs)||maxTeslaLocationAgeMs<10000||maxTeslaLocationAgeMs>60*60*1000||
    !Number.isSafeInteger(providerTimeoutMs)||providerTimeoutMs<10||providerTimeoutMs>120000||
    !Number.isFinite(maxZoneSuggestionDistanceMeters)||maxZoneSuggestionDistanceMeters<=0||maxZoneSuggestionDistanceMeters>500)throw Error('Invalid PayByPhone assistant configuration');
 if(provider!==null){
  if(!isPlainObject(provider)||typeof provider.supportsDirectPayment!=='boolean'||
     (provider.quote!==undefined&&typeof provider.quote!=='function')||
     (provider.supportsDirectPayment&&(typeof provider.startSession!=='function'||typeof provider.extendSession!=='function')))throw Error('Invalid PayByPhone provider configuration');
 }

 const permittedRoles=new Set(allowedRoles);
 const zoneMap=new Map();
 for(const z of zones){
  const validated=validateZone(z);
  if(zoneMap.has(validated.code))throw Error('Duplicate PayByPhone zone code');
  zoneMap.set(validated.code,validated);
 }
 const vehicleMap=new Map();
 for(const v of vehicles){
  const validated=validateVehicle(v);
  if(vehicleMap.has(validated.id))throw Error('Duplicate PayByPhone vehicle ID');
  vehicleMap.set(validated.id,validated);
 }

 const confirmations=new Map();
 const idempotencyStore=new Map();
 const sessions=new Map();
 const sessionReminderIds=new Map();
 const inFlightSessionExtensions=new Set();
 const uncertainStarts=new Set();
 const auditLog=[];

 function startScopeKey(memberId,vehicleId,zoneCode){
  return `${memberId}:${vehicleId}:${zoneCode}`;
 }

 function invalidateStartConfirmations(memberId,vehicleId,zoneCode){
  for(const conf of confirmations.values()){
   if(!conf.used&&conf.payload.operation==='start'&&conf.payload.memberId===memberId&&conf.payload.vehicleId===vehicleId&&conf.payload.zoneCode===zoneCode){
    conf.used=true;
   }
  }
 }

 function runBoundedProviderCall(callFn){
  const controller=new AbortController();
  let timer;
  const timeoutPromise=new Promise((_,reject)=>{
   timer=setTimeout(()=>{
    controller.abort(Error('provider_timeout'));
    const err=Error('PayByPhone provider request timed out');
    err.code='provider_timeout';
    err.uncertain=true;
    reject(err);
   },providerTimeoutMs);
  });
  return Promise.race([
   Promise.resolve().then(()=>callFn(controller.signal)),
   timeoutPromise
  ]).finally(()=>{
   clearTimeout(timer);
  });
 }

 function recordSessionReminders(session,reminders){
  let set=sessionReminderIds.get(session.sessionId);
  if(!set){set=new Set();sessionReminderIds.set(session.sessionId,set);}
  for(const r of reminders)set.add(r.id);
 }

 function collectSupersededReminderIds(session){
  const ids=new Set(sessionReminderIds.get(session.sessionId)||[]);
  // Always include default revision reminder IDs even if due <= now, since delayed ticks may still emit them.
  for(const minutes of DEFAULT_REMINDER_LEADS){
   if(session.expiresAt-minutes*60000>session.startedAt){
    ids.add(`paybyphone:${session.sessionId}:${session.expiresAt}:${minutes}m`);
   }
  }
  return Object.freeze([...ids]);
 }

 function invalidateSessionExtensionConfirmations(sessionId){
  for(const conf of confirmations.values()){
   if(!conf.used&&conf.payload.operation==='extend'&&conf.payload.sessionId===sessionId){
    conf.used=true;
   }
  }
 }

 async function emitAudit(entry){
  const clean=sanitizeAuditEntry({timestamp:now(),...entry});
  auditLog.push(clean);
  if(auditLog.length>200)auditLog.shift();
  if(onAudit){
   // Non-blocking fail-safe audit delivery: stalled or failing audit sinks must never hold locks or block completion.
   Promise.resolve().then(()=>onAudit(clean)).catch(()=>{});
  }
 }

 async function authorize(actor,{ownerOnly=false}={}){
  if(!enabled){
   await emitAudit({action:'access_check',outcome:'denied',reason:'disabled'});
   return {ok:false,code:'disabled',error:'PayByPhone integration is disabled.'};
  }
  const memberId=typeof actor==='string'?actor:isPlainObject(actor)?actor.id:null;
  if(typeof memberId!=='string'||!ID_PATTERN.test(memberId)){
   await emitAudit({action:'access_check',outcome:'denied',reason:'unauthorized'});
   return {ok:false,code:'forbidden',error:'Member is not authorized for PayByPhone actions.'};
  }
  let resolved;
  try{resolved=await resolveMember(memberId);}catch{
   await emitAudit({action:'access_check',memberId,outcome:'denied',reason:'member_lookup_failed'});
   return {ok:false,code:'authorization_unavailable',error:'Member authorization check failed.'};
  }
  const allowed=resolved&&resolved.id===memberId&&resolved.active!==false&&
   (ownerOnly?resolved.role==='owner':permittedRoles.has(resolved.role));
  if(!allowed){
   await emitAudit({action:'access_check',memberId,outcome:'denied',reason:'forbidden_role'});
   return {ok:false,code:'forbidden',error:'Member is not authorized for PayByPhone actions.'};
  }
  return {ok:true,member:Object.freeze({id:resolved.id,role:resolved.role})};
 }

 async function rejectSensitive(action,memberId,input){
  if(!containsSensitiveData(input))return null;
  await emitAudit({action,memberId,outcome:'rejected',reason:'sensitive_data_rejected'});
  return {ok:false,code:'sensitive_data_rejected',error:'Payment card details and account secrets are not accepted.'};
 }

 function snapshotSession(session,currentTime){
  const expired=session.expiresAt<=currentTime;
  return Object.freeze({
   ...session,
   status:expired?'expired':'active',
   remainingMinutes:expired?0:Math.ceil((session.expiresAt-currentTime)/60000)
  });
 }

 return Object.freeze({
  enabled,
  directPaymentSupported:Boolean(provider?.supportsDirectPayment),

  async suggestZonesFromTeslaLocation(actor,location){
   const auth=await authorize(actor);
   if(!auth.ok)return auth;
   const sensitive=await rejectSensitive('tesla_zone_suggest',auth.member.id,location);
   if(sensitive)return sensitive;
   if(!isPlainObject(location)||typeof location.vehicleId!=='string'||!vehicleMap.has(location.vehicleId)||
      typeof location.lat!=='number'||!Number.isFinite(location.lat)||location.lat<-90||location.lat>90||
      typeof location.lon!=='number'||!Number.isFinite(location.lon)||location.lon<-180||location.lon>180||
      !Number.isSafeInteger(location.parkedAt)){
    await emitAudit({action:'tesla_zone_suggest',memberId:auth.member.id,outcome:'rejected',reason:'invalid_location'});
    return {ok:false,code:'invalid_location',error:'Valid Tesla vehicle ID, coordinates, and parked timestamp are required.'};
   }
   if(location.shiftState!=='P'){
    await emitAudit({action:'tesla_zone_suggest',memberId:auth.member.id,vehicleId:location.vehicleId,outcome:'rejected',reason:'vehicle_not_parked'});
    return {ok:false,code:'vehicle_not_parked',error:'Vehicle must explicitly report Park (P) before suggesting parking zones.'};
   }
   const currentTime=now();
   if(location.parkedAt>currentTime+60000||currentTime-location.parkedAt>maxTeslaLocationAgeMs){
    await emitAudit({action:'tesla_zone_suggest',memberId:auth.member.id,vehicleId:location.vehicleId,outcome:'rejected',reason:'location_stale'});
    return {ok:false,code:'location_stale',error:'Parked location snapshot is stale; verify the posted zone sign manually.'};
   }
   if(typeof location.accuracyMeters!=='number'||!Number.isFinite(location.accuracyMeters)||location.accuracyMeters<=0){
    await emitAudit({action:'tesla_zone_suggest',memberId:auth.member.id,vehicleId:location.vehicleId,outcome:'rejected',reason:'invalid_location'});
    return {ok:false,code:'invalid_location',error:'Valid positive GPS accuracyMeters is required for zone suggestions.'};
   }
   if(location.accuracyMeters>250){
    await emitAudit({action:'tesla_zone_suggest',memberId:auth.member.id,vehicleId:location.vehicleId,outcome:'rejected',reason:'location_inaccurate'});
    return {ok:false,code:'location_inaccurate',error:'GPS accuracy is too low for zone suggestions; read the posted parking sign.'};
   }
   const lowAccuracyWarning=location.accuracyMeters>100;
   const vehicle=vehicleMap.get(location.vehicleId);
   const candidates=[];
   for(const zone of zoneMap.values()){
    const distanceMeters=Math.round(haversineMeters(location.lat,location.lon,zone.lat,zone.lon));
    if(distanceMeters<=maxZoneSuggestionDistanceMeters){
     candidates.push(Object.freeze({
      zoneCode:zone.code,
      label:zone.label,
      region:zone.region,
      distanceMeters,
      maxStayMinutes:zone.maxStayMinutes,
      allowExtend:zone.allowExtend,
      ratePerHourCents:zone.ratePerHourCents,
      serviceFeeCents:zone.serviceFeeCents,
      currency:zone.currency
     }));
    }
   }
   candidates.sort((a,b)=>a.distanceMeters-b.distanceMeters||a.zoneCode.localeCompare(b.zoneCode));
   const top=Object.freeze(candidates.slice(0,3));
   await emitAudit({action:'tesla_zone_suggest',memberId:auth.member.id,vehicleId:vehicle.id,outcome:'succeeded',candidateCount:top.length});
   return Object.freeze({
    ok:true,
    vehicleId:vehicle.id,
    vehicleLabel:vehicle.label,
    plateHint:vehicle.plateHint,
    candidates:top,
    lowAccuracyWarning,
    requiresUserVerification:true,
    autoChargeAllowed:false,
    verificationNotice:'GPS suggestions may be inaccurate across streets or garages. Confirm the exact posted PayByPhone zone code and vehicle before starting or extending parking.'
   });
  },

  async prepareConfirmation(actor,request){
   const auth=await authorize(actor);
   if(!auth.ok)return auth;
   let scanInput=request;
   if(isPlainObject(request)&&typeof request.sessionId==='string'&&sessions.has(request.sessionId)){
    const {sessionId:_exempt,...rest}=request;
    scanInput=rest;
   }
   const sensitive=await rejectSensitive('prepare_confirmation',auth.member.id,scanInput);
   if(sensitive)return sensitive;
   if(!isPlainObject(request)||!['start','extend'].includes(request.operation)){
    return {ok:false,code:'invalid_request',error:'Operation must be start or extend.'};
   }
   if(request.zoneVerifiedByUser!==true||request.vehicleVerifiedByUser!==true){
    await emitAudit({action:'prepare_confirmation',memberId:auth.member.id,outcome:'rejected',reason:'verification_required'});
    return {ok:false,code:'verification_required',error:'Explicit user verification of the posted zone code and vehicle is required.'};
   }
   const zone=typeof request.zoneCode==='string'?zoneMap.get(request.zoneCode):null;
   if(!zone){
    await emitAudit({action:'prepare_confirmation',memberId:auth.member.id,outcome:'rejected',reason:'invalid_zone'});
    return {ok:false,code:'invalid_zone',error:'Parking zone code is unrecognized or unverified.'};
   }
   const vehicle=typeof request.vehicleId==='string'?vehicleMap.get(request.vehicleId):null;
   if(!vehicle){
    await emitAudit({action:'prepare_confirmation',memberId:auth.member.id,outcome:'rejected',reason:'invalid_vehicle'});
    return {ok:false,code:'invalid_vehicle',error:'Vehicle is not registered for PayByPhone assistance.'};
   }
   if(!Number.isSafeInteger(request.durationMinutes)||request.durationMinutes<5||request.durationMinutes>zone.maxStayMinutes){
    await emitAudit({action:'prepare_confirmation',memberId:auth.member.id,zoneCode:zone.code,vehicleId:vehicle.id,outcome:'rejected',reason:'invalid_duration'});
    return {ok:false,code:'invalid_duration',error:`Duration must be between 5 and ${zone.maxStayMinutes} minutes for zone ${zone.code}.`};
   }
   const currentTime=now();
   let sessionId=null;
   let existingSession=null;
   if(request.operation==='start'){
    if(uncertainStarts.has(startScopeKey(auth.member.id,vehicle.id,zone.code))){
     await emitAudit({action:'prepare_confirmation',memberId:auth.member.id,zoneCode:zone.code,vehicleId:vehicle.id,outcome:'rejected',reason:'reconciliation_required'});
     return {ok:false,code:'reconciliation_required',error:'Previous start attempt for this vehicle and zone is uncertain; reconcile directly in PayByPhone before starting again.'};
    }
   }
   if(request.operation==='extend'){
    if(!zone.allowExtend){
     await emitAudit({action:'prepare_confirmation',memberId:auth.member.id,zoneCode:zone.code,outcome:'rejected',reason:'extension_not_allowed'});
     return {ok:false,code:'extension_not_allowed',error:`Extensions are not allowed in zone ${zone.code}.`};
    }
    if(typeof request.sessionId!=='string'||!sessions.has(request.sessionId)){
     await emitAudit({action:'prepare_confirmation',memberId:auth.member.id,zoneCode:zone.code,outcome:'rejected',reason:'session_not_found'});
     return {ok:false,code:'session_not_found',error:'Active parking session was not found.'};
    }
    const existing=sessions.get(request.sessionId);
    if(existing.reconciliationRequired){
     await emitAudit({action:'prepare_confirmation',memberId:auth.member.id,sessionId:existing.sessionId,outcome:'rejected',reason:'reconciliation_required'});
     return {ok:false,code:'reconciliation_required',error:'Previous extension result is uncertain; reconcile this parking session before extending again.'};
    }
    if(existing.expiresAt<=currentTime){
     await emitAudit({action:'prepare_confirmation',memberId:auth.member.id,sessionId:existing.sessionId,outcome:'rejected',reason:'session_expired'});
     return {ok:false,code:'session_expired',error:'Expired parking sessions cannot be extended; start a new verified session instead.'};
    }
    if(existing.zoneCode!==zone.code||existing.vehicleId!==vehicle.id){
     await emitAudit({action:'prepare_confirmation',memberId:auth.member.id,sessionId:existing.sessionId,outcome:'rejected',reason:'session_mismatch'});
     return {ok:false,code:'session_mismatch',error:'Extension zone and vehicle must match the active parking session.'};
    }
    if(existing.totalMinutes+request.durationMinutes>zone.maxStayMinutes){
     await emitAudit({action:'prepare_confirmation',memberId:auth.member.id,sessionId:existing.sessionId,outcome:'rejected',reason:'max_stay_exceeded'});
     return {ok:false,code:'max_stay_exceeded',error:`Extension exceeds the ${zone.maxStayMinutes}-minute maximum stay for zone ${zone.code}.`};
    }
    sessionId=existing.sessionId;
    existingSession=existing;
   }

   let totalCostCents=Math.ceil((request.durationMinutes/60)*zone.ratePerHourCents)+zone.serviceFeeCents;
   let currency=zone.currency;
   if(provider?.supportsDirectPayment&&typeof provider.quote==='function'){
    try{
     const quoted=await provider.quote({operation:request.operation,zoneCode:zone.code,vehicleId:vehicle.id,durationMinutes:request.durationMinutes,sessionId});
     if(!isPlainObject(quoted)||!Number.isSafeInteger(quoted.totalCostCents)||quoted.totalCostCents<0||quoted.totalCostCents>MAX_PARKING_COST_CENTS||typeof quoted.currency!=='string'||!CURRENCY_PATTERN.test(quoted.currency)){
      throw Error('invalid quote');
     }
     totalCostCents=quoted.totalCostCents;
     currency=quoted.currency;
    }catch{
     await emitAudit({action:'prepare_confirmation',memberId:auth.member.id,zoneCode:zone.code,outcome:'failed',reason:'quote_unavailable'});
     return {ok:false,code:'quote_unavailable',error:'Unable to retrieve a verified parking cost quote from PayByPhone.',handoff:buildHandoff({zone,vehicle,durationMinutes:request.durationMinutes,operation:request.operation,totalCostCents,currency})};
    }
   }
   if(existingSession&&currency!==existingSession.currency){
    await emitAudit({action:'prepare_confirmation',memberId:auth.member.id,sessionId:existingSession.sessionId,zoneCode:zone.code,outcome:'rejected',reason:'currency_mismatch'});
    return {ok:false,code:'currency_mismatch',error:`Extension currency (${currency}) does not match the active session currency (${existingSession.currency}).`};
   }
   if(!Number.isSafeInteger(totalCostCents)||totalCostCents<0||totalCostCents>MAX_PARKING_COST_CENTS){
    await emitAudit({action:'prepare_confirmation',memberId:auth.member.id,zoneCode:zone.code,outcome:'rejected',reason:'invalid_amount'});
    return {ok:false,code:'invalid_amount',error:'Computed parking cost exceeds safety limits.'};
   }

   const canonicalPayload=Object.freeze({
    operation:request.operation,
    memberId:auth.member.id,
    vehicleId:vehicle.id,
    zoneCode:zone.code,
    durationMinutes:request.durationMinutes,
    totalCostCents,
    currency,
    sessionId
   });
   const confirmationDigest=await sha256Hex(canonicalPayload);
   const confirmationId=crypto.randomUUID();
   const expiresAt=currentTime+confirmationTtlMs;
   confirmations.set(confirmationId,{
    confirmationId,
    digest:confirmationDigest,
    payload:canonicalPayload,
    expiresAt,
    used:false
   });

   const handoff=buildHandoff({zone,vehicle,durationMinutes:request.durationMinutes,operation:request.operation,totalCostCents,currency});
   await emitAudit({
    action:'prepare_confirmation',
    memberId:auth.member.id,
    operation:request.operation,
    zoneCode:zone.code,
    vehicleId:vehicle.id,
    durationMinutes:request.durationMinutes,
    totalCostCents,
    currency,
    outcome:'prepared'
   });
   return Object.freeze({
    ok:true,
    confirmationId,
    confirmationDigest,
    expiresAt,
    directPaymentSupported:Boolean(provider?.supportsDirectPayment),
    summary:Object.freeze({
     operation:request.operation,
     vehicleId:vehicle.id,
     vehicleLabel:vehicle.label,
     plateHint:vehicle.plateHint,
     zoneCode:zone.code,
     zoneLabel:zone.label,
     durationMinutes:request.durationMinutes,
     totalCostCents,
     currency,
     sessionId
    }),
    handoff
   });
  },

  async executeParkingAction(actor,request){
   const auth=await authorize(actor);
   if(!auth.ok)return auth;
   // Exempt module-generated confirmationId, confirmationDigest, and sessionId only when they match
   // stored records for this member (UUIDs and SHA-256 hex digests can contain 13-19 digit runs).
   let scanInput=request;
   if(isPlainObject(request)){
    const storedConf=typeof request.confirmationId==='string'?confirmations.get(request.confirmationId):null;
    const storedIdem=typeof request.idempotencyKey==='string'?idempotencyStore.get(request.idempotencyKey):null;
    const validConf=storedConf&&storedConf.payload.memberId===auth.member.id;
    const validIdem=storedIdem&&storedIdem.memberId===auth.member.id;
    const exemptDigest=typeof request.confirmationDigest==='string'&&((validConf&&storedConf.digest===request.confirmationDigest)||(validIdem&&storedIdem.digest===request.confirmationDigest));
    const exemptConfId=Boolean(validConf);
    const exemptSessionId=isPlainObject(request.confirmedDetails)&&typeof request.confirmedDetails.sessionId==='string'&&sessions.has(request.confirmedDetails.sessionId);
    if(exemptDigest||exemptConfId||exemptSessionId){
     const copy={...request};
     if(exemptDigest)delete copy.confirmationDigest;
     if(exemptConfId)delete copy.confirmationId;
     if(exemptSessionId){
      const {sessionId:_s,...restDetails}=request.confirmedDetails;
      copy.confirmedDetails=restDetails;
     }
     scanInput=copy;
    }
   }
   const sensitive=await rejectSensitive('execute_parking',auth.member.id,scanInput);
   if(sensitive)return sensitive;
   if(!isPlainObject(request)||typeof request.idempotencyKey!=='string'||!IDEMPOTENCY_PATTERN.test(request.idempotencyKey)){
    return {ok:false,code:'invalid_idempotency_key',error:'A valid idempotency key (8-128 characters) is required.'};
   }
   const key=request.idempotencyKey;
   const existingRecord=idempotencyStore.get(key);
   if(existingRecord){
    if(existingRecord.memberId!==auth.member.id||(request.confirmationDigest&&existingRecord.digest!==request.confirmationDigest)){
     await emitAudit({action:'execute_parking',memberId:auth.member.id,outcome:'rejected',reason:'idempotency_conflict'});
     return {ok:false,code:'idempotency_conflict',error:'Idempotency key was already used for a different member or confirmation.'};
    }
    if(existingRecord.status==='in_flight'){
     const resolved=await existingRecord.promise;
     return Object.freeze({...resolved,duplicate:true});
    }
    if(existingRecord.status==='uncertain'){
     await emitAudit({action:'execute_parking',memberId:auth.member.id,outcome:'blocked',reason:'duplicate_uncertain'});
     return Object.freeze({ok:false,code:'payment_uncertain',duplicate:true,retryAllowed:false,error:'Previous payment attempt had an uncertain result; verify directly in PayByPhone before retrying.'});
    }
    if(existingRecord.status==='failed'){
     await emitAudit({action:'execute_parking',memberId:auth.member.id,outcome:'blocked',reason:'duplicate_failed'});
     return Object.freeze({ok:false,code:'duplicate_request',duplicate:true,retryAllowed:false,error:'This idempotency key already failed; inspect the failure and create a fresh confirmation if needed.'});
    }
    await emitAudit({action:'execute_parking',memberId:auth.member.id,outcome:'replayed',reason:'idempotent_replay'});
    return Object.freeze({...existingRecord.result,duplicate:true});
   }

   if(request.confirmExactCharge!==true||typeof request.confirmationId!=='string'||typeof request.confirmationDigest!=='string'||!isPlainObject(request.confirmedDetails)){
    await emitAudit({action:'execute_parking',memberId:auth.member.id,outcome:'rejected',reason:'confirmation_required'});
    return {ok:false,code:'confirmation_required',error:'Explicit confirmation of vehicle, zone, duration, and total cost is required before executing.'};
   }
   const pending=confirmations.get(request.confirmationId);
   if(!pending||pending.payload.memberId!==auth.member.id){
    await emitAudit({action:'execute_parking',memberId:auth.member.id,outcome:'rejected',reason:'confirmation_not_found'});
    return {ok:false,code:'confirmation_required',error:'Matching pending confirmation was not found.'};
   }
   const currentTime=now();
   if(pending.used){
    await emitAudit({action:'execute_parking',memberId:auth.member.id,outcome:'rejected',reason:'confirmation_already_used'});
    return {ok:false,code:'duplicate_request',error:'Confirmation has already been used.'};
   }
   if(pending.expiresAt<=currentTime){
    await emitAudit({action:'execute_parking',memberId:auth.member.id,outcome:'rejected',reason:'confirmation_expired'});
    return {ok:false,code:'confirmation_expired',error:'Confirmation expired; prepare a fresh parking confirmation.'};
   }
   const echoed=request.confirmedDetails;
   const detailsMatch=
    pending.digest===request.confirmationDigest&&
    echoed.vehicleId===pending.payload.vehicleId&&
    echoed.zoneCode===pending.payload.zoneCode&&
    echoed.durationMinutes===pending.payload.durationMinutes&&
    echoed.totalCostCents===pending.payload.totalCostCents&&
    echoed.currency===pending.payload.currency&&
    (echoed.sessionId??null)===pending.payload.sessionId;
   if(!detailsMatch){
    await emitAudit({action:'execute_parking',memberId:auth.member.id,outcome:'rejected',reason:'confirmation_mismatch'});
    return {ok:false,code:'confirmation_mismatch',error:'Confirmed vehicle, zone, duration, or total cost does not match the prepared quote.'};
   }

   const zone=zoneMap.get(pending.payload.zoneCode);
   const vehicle=vehicleMap.get(pending.payload.vehicleId);
   let targetSession=null;
   if(pending.payload.operation==='start'){
    if(uncertainStarts.has(startScopeKey(auth.member.id,vehicle.id,zone.code))){
     await emitAudit({action:'execute_parking',memberId:auth.member.id,zoneCode:zone.code,vehicleId:vehicle.id,outcome:'rejected',reason:'reconciliation_required'});
     return {ok:false,code:'reconciliation_required',error:'Previous start attempt for this vehicle and zone is uncertain; reconcile directly in PayByPhone before starting again.'};
    }
   }
   if(pending.payload.operation==='extend'){
    targetSession=sessions.get(pending.payload.sessionId);
    if(targetSession?.reconciliationRequired){
     await emitAudit({action:'execute_parking',memberId:auth.member.id,sessionId:targetSession.sessionId,outcome:'rejected',reason:'reconciliation_required'});
     return {ok:false,code:'reconciliation_required',error:'Previous extension result is uncertain; reconcile this parking session before extending again.'};
    }
    if(!targetSession||targetSession.expiresAt<=currentTime){
     await emitAudit({action:'execute_parking',memberId:auth.member.id,sessionId:pending.payload.sessionId,outcome:'rejected',reason:'session_expired'});
     return {ok:false,code:'session_expired',error:'Parking session expired before extension could be executed.'};
    }
    if(inFlightSessionExtensions.has(targetSession.sessionId)){
     await emitAudit({action:'execute_parking',memberId:auth.member.id,sessionId:targetSession.sessionId,outcome:'rejected',reason:'extension_in_progress'});
     return {ok:false,code:'extension_in_progress',error:'Another extension for this parking session is already in progress.'};
    }
    if(targetSession.totalMinutes+pending.payload.durationMinutes>zone.maxStayMinutes){
     await emitAudit({action:'execute_parking',memberId:auth.member.id,sessionId:targetSession.sessionId,outcome:'rejected',reason:'max_stay_exceeded'});
     return {ok:false,code:'max_stay_exceeded',error:`Extension exceeds the ${zone.maxStayMinutes}-minute maximum stay for zone ${zone.code}.`};
    }
    if(targetSession.currency!==pending.payload.currency){
     await emitAudit({action:'execute_parking',memberId:auth.member.id,sessionId:targetSession.sessionId,outcome:'rejected',reason:'currency_mismatch'});
     return {ok:false,code:'currency_mismatch',error:'Extension currency does not match the active parking session.'};
    }
   }

   const handoff=buildHandoff({
    zone,
    vehicle,
    durationMinutes:pending.payload.durationMinutes,
    operation:pending.payload.operation,
    totalCostCents:pending.payload.totalCostCents,
    currency:pending.payload.currency
   });

   // Claim confirmation and idempotency slot synchronously before any async provider work.
   pending.used=true;

   if(!provider||provider.supportsDirectPayment!==true){
    const result=Object.freeze({
     ok:true,
     status:'handoff_required',
     duplicate:false,
     directPaymentSupported:false,
     handoff
    });
    idempotencyStore.set(key,{status:'handoff_required',memberId:auth.member.id,digest:pending.digest,result});
    await emitAudit({
     action:'execute_parking',
     memberId:auth.member.id,
     operation:pending.payload.operation,
     zoneCode:zone.code,
     vehicleId:vehicle.id,
     durationMinutes:pending.payload.durationMinutes,
     totalCostCents:pending.payload.totalCostCents,
     currency:pending.payload.currency,
     outcome:'handoff_required'
    });
    return result;
   }

   if(targetSession)inFlightSessionExtensions.add(targetSession.sessionId);
   let resolveInFlight;
   const inFlightPromise=new Promise(resolve=>{resolveInFlight=resolve;});
   idempotencyStore.set(key,{status:'in_flight',memberId:auth.member.id,digest:pending.digest,promise:inFlightPromise});

   try{
    let providerResponse;
    if(pending.payload.operation==='start'){
     providerResponse=await runBoundedProviderCall(signal=>provider.startSession({
      idempotencyKey:key,
      memberId:auth.member.id,
      vehicleId:vehicle.id,
      zoneCode:zone.code,
      durationMinutes:pending.payload.durationMinutes,
      totalCostCents:pending.payload.totalCostCents,
      currency:pending.payload.currency,
      signal
     }));
    }else{
     providerResponse=await runBoundedProviderCall(signal=>provider.extendSession({
      idempotencyKey:key,
      memberId:auth.member.id,
      sessionId:targetSession.sessionId,
      providerSessionId:targetSession.providerSessionId,
      vehicleId:vehicle.id,
      zoneCode:zone.code,
      durationMinutes:pending.payload.durationMinutes,
      totalCostCents:pending.payload.totalCostCents,
      currency:pending.payload.currency,
      signal
     }));
    }
    const afterTime=now();
    const minExpectedExpiry=pending.payload.operation==='extend'?Math.max(afterTime,targetSession.expiresAt):afterTime;
    const responseStartedAt=providerResponse?.startedAt===undefined?afterTime:providerResponse.startedAt;
    const confirmedDurationMs=pending.payload.durationMinutes*60000;
    const baseWindowStart=pending.payload.operation==='extend'?targetSession.expiresAt:responseStartedAt;
    const grantedDurationMs=isPlainObject(providerResponse)&&Number.isSafeInteger(providerResponse.expiresAt)&&Number.isSafeInteger(baseWindowStart)
     ?providerResponse.expiresAt-baseWindowStart
     :-1;
    const durationConsistent=
     grantedDurationMs>=confirmedDurationMs-DURATION_ROUNDING_TOLERANCE_MS&&
     grantedDurationMs<=confirmedDurationMs+DURATION_ROUNDING_TOLERANCE_MS;
    const responseHasSensitive=isPlainObject(providerResponse)&&(
     containsSensitiveData(providerResponse.providerSessionId)||
     isSensitiveNumber(providerResponse.startedAt,'startedAt')||
     isSensitiveNumber(providerResponse.expiresAt,'expiresAt')
    );
    if(!isPlainObject(providerResponse)||responseHasSensitive||typeof providerResponse.providerSessionId!=='string'||!ID_PATTERN.test(providerResponse.providerSessionId)||
       !Number.isSafeInteger(responseStartedAt)||responseStartedAt<0||
       (pending.payload.operation==='start'&&responseStartedAt>afterTime+MAX_CLOCK_SKEW_MS)||
       !Number.isSafeInteger(providerResponse.expiresAt)||providerResponse.expiresAt<=minExpectedExpiry||!durationConsistent){
     const invalidErr=Error('Provider returned an invalid session confirmation');
     invalidErr.uncertain=true;
     throw invalidErr;
    }

    let updatedSession;
    let cancelledReminderIds=Object.freeze([]);
    if(pending.payload.operation==='start'){
     const sessionId=crypto.randomUUID();
     updatedSession={
      sessionId,
      providerSessionId:providerResponse.providerSessionId,
      memberId:auth.member.id,
      vehicleId:vehicle.id,
      vehicleLabel:vehicle.label,
      zoneCode:zone.code,
      zoneLabel:zone.label,
      startedAt:responseStartedAt,
      expiresAt:providerResponse.expiresAt,
      totalMinutes:pending.payload.durationMinutes,
      totalCostCents:pending.payload.totalCostCents,
      currency:pending.payload.currency,
      reconciliationRequired:false,
      source:'provider_api'
     };
     sessions.set(sessionId,updatedSession);
    }else{
     cancelledReminderIds=collectSupersededReminderIds(targetSession);
     sessionReminderIds.delete(targetSession.sessionId);
     updatedSession={
      ...targetSession,
      providerSessionId:providerResponse.providerSessionId,
      expiresAt:providerResponse.expiresAt,
      totalMinutes:targetSession.totalMinutes+pending.payload.durationMinutes,
      totalCostCents:targetSession.totalCostCents+pending.payload.totalCostCents,
      reconciliationRequired:false
     };
     sessions.set(targetSession.sessionId,updatedSession);
    }

    const sessionView=snapshotSession(updatedSession,afterTime);
    const reminders=buildExpirationReminders(updatedSession,{now:afterTime});
    recordSessionReminders(updatedSession,reminders);
    const result=Object.freeze({
     ok:true,
     status:'confirmed',
     duplicate:false,
     directPaymentSupported:true,
     session:sessionView,
     reminders,
     ...(pending.payload.operation==='extend'?{cancelledReminderIds}:{})
    });
    idempotencyStore.set(key,{status:'succeeded',memberId:auth.member.id,digest:pending.digest,result});
    await emitAudit({
     action:'execute_parking',
     memberId:auth.member.id,
     operation:pending.payload.operation,
     sessionId:updatedSession.sessionId,
     zoneCode:zone.code,
     vehicleId:vehicle.id,
     durationMinutes:pending.payload.durationMinutes,
     totalCostCents:pending.payload.totalCostCents,
     currency:pending.payload.currency,
     outcome:'confirmed'
    });
    resolveInFlight(result);
    return result;
   }catch(err){
    const definiteFailure=Boolean(err&&(err.definiteFailure===true||err.code==='payment_declined'||err.code==='zone_rejected'));
    const status=definiteFailure?'failed':'uncertain';
    const code=definiteFailure?'payment_failed':'payment_uncertain';
    const message=definiteFailure
     ?'PayByPhone declined the parking payment. No automatic retry was attempted.'
     :'PayByPhone result is uncertain. Do not retry automatically; verify active sessions directly in PayByPhone first.';
    const failureResult=Object.freeze({
     ok:false,
     code,
     duplicate:false,
     retryAllowed:false,
     error:message,
     handoff
    });
    idempotencyStore.set(key,{status,memberId:auth.member.id,digest:pending.digest,result:failureResult});
    if(status==='uncertain'){
     if(targetSession){
      sessions.set(targetSession.sessionId,{...targetSession,reconciliationRequired:true});
      invalidateSessionExtensionConfirmations(targetSession.sessionId);
     }else if(pending.payload.operation==='start'){
      uncertainStarts.add(startScopeKey(auth.member.id,vehicle.id,zone.code));
      invalidateStartConfirmations(auth.member.id,vehicle.id,zone.code);
     }
    }
    await emitAudit({
     action:'execute_parking',
     memberId:auth.member.id,
     operation:pending.payload.operation,
     zoneCode:zone.code,
     vehicleId:vehicle.id,
     outcome:status,
     reason:code
    });
    resolveInFlight(failureResult);
    return failureResult;
   }finally{
    if(targetSession)inFlightSessionExtensions.delete(targetSession.sessionId);
   }
  },

  async recordManualSession(actor,details){
   const auth=await authorize(actor);
   if(!auth.ok)return auth;
   let scanDetails=details;
   if(isPlainObject(details)&&typeof details.sessionId==='string'&&sessions.has(details.sessionId)){
    const {sessionId:_exempt,...rest}=details;
    scanDetails=rest;
   }
   const sensitive=await rejectSensitive('record_manual_session',auth.member.id,scanDetails);
   if(sensitive)return sensitive;
   if(!isPlainObject(details))return {ok:false,code:'invalid_request',error:'Session details are required.'};
   const zone=typeof details.zoneCode==='string'?zoneMap.get(details.zoneCode):null;
   if(!zone)return {ok:false,code:'invalid_zone',error:'Parking zone code is unrecognized.'};
   const vehicle=typeof details.vehicleId==='string'?vehicleMap.get(details.vehicleId):null;
   if(!vehicle)return {ok:false,code:'invalid_vehicle',error:'Vehicle is not registered.'};
   const currentTime=now();
   const startedAt=details.startedAt===undefined?currentTime:details.startedAt;
   if(!Number.isSafeInteger(startedAt)||startedAt<0||startedAt>currentTime+MAX_CLOCK_SKEW_MS||!Number.isSafeInteger(details.expiresAt)||details.expiresAt<=startedAt||details.expiresAt<=currentTime){
    return {ok:false,code:'invalid_session_window',error:'Manual session must have a non-future start time and a valid future expiration time.'};
   }
   let existing=null;
   if(details.sessionId!==undefined){
    if(typeof details.sessionId!=='string'||!sessions.has(details.sessionId)){
     return {ok:false,code:'session_not_found',error:'Existing parking session to update was not found.'};
    }
    existing=sessions.get(details.sessionId);
    if(existing.memberId!==auth.member.id){
     return {ok:false,code:'forbidden',error:'Only the session owner can update or reconcile this parking session.'};
    }
    if(inFlightSessionExtensions.has(existing.sessionId)){
     return {ok:false,code:'extension_in_progress',error:'Cannot update or reconcile a parking session while an extension is in progress.'};
    }
    if(existing.zoneCode!==zone.code||existing.vehicleId!==vehicle.id){
     return {ok:false,code:'session_mismatch',error:'Updated session zone and vehicle must match the existing parking session.'};
    }
    if(!existing.reconciliationRequired&&details.expiresAt<=existing.expiresAt){
     return {ok:false,code:'invalid_session_window',error:'Manual session extension must advance the existing expiration time.'};
    }
   }
   const resolvedStartedAt=existing?existing.startedAt:startedAt;
   const resolvedTotalMinutes=Math.ceil((details.expiresAt-resolvedStartedAt)/60000);
   if(resolvedTotalMinutes<=0||resolvedTotalMinutes>zone.maxStayMinutes){
    return {ok:false,code:'invalid_duration',error:`Recorded session exceeds zone ${zone.code} maximum stay.`};
   }
   const totalCostCents=details.totalCostCents===undefined?(existing?existing.totalCostCents:0):details.totalCostCents;
   const currency=details.currency===undefined?(existing?existing.currency:zone.currency):details.currency;
   if(!Number.isSafeInteger(totalCostCents)||totalCostCents<0||totalCostCents>MAX_PARKING_COST_CENTS||typeof currency!=='string'||!CURRENCY_PATTERN.test(currency)){
    return {ok:false,code:'invalid_amount',error:'Invalid parking cost or currency.'};
   }
   if(currency!==zone.currency){
    return {ok:false,code:'currency_mismatch',error:`Manual session currency (${currency}) must match zone ${zone.code} currency (${zone.currency}).`};
   }
   let cancelledReminderIds=Object.freeze([]);
   if(existing&&details.expiresAt!==existing.expiresAt){
    cancelledReminderIds=collectSupersededReminderIds(existing);
    sessionReminderIds.delete(existing.sessionId);
   }
   const sessionId=existing?existing.sessionId:crypto.randomUUID();
   const record={
    sessionId,
    providerSessionId:existing?existing.providerSessionId:null,
    memberId:auth.member.id,
    vehicleId:vehicle.id,
    vehicleLabel:vehicle.label,
    zoneCode:zone.code,
    zoneLabel:zone.label,
    startedAt:resolvedStartedAt,
    expiresAt:details.expiresAt,
    totalMinutes:resolvedTotalMinutes,
    totalCostCents,
    currency,
    reconciliationRequired:false,
    source:existing?existing.source:'manual_handoff'
   };
   sessions.set(sessionId,record);
   uncertainStarts.delete(startScopeKey(auth.member.id,vehicle.id,zone.code));
   const reminders=buildExpirationReminders(record,{now:currentTime});
   recordSessionReminders(record,reminders);
   await emitAudit({action:'record_manual_session',memberId:auth.member.id,sessionId,zoneCode:zone.code,vehicleId:vehicle.id,totalCostCents,currency,outcome:existing?'reconciled':'recorded'});
   return Object.freeze({
    ok:true,
    session:snapshotSession(record,currentTime),
    reminders,
    ...(existing?{cancelledReminderIds}:{})
   });
  },

  async getSession(actor,sessionId){
   const auth=await authorize(actor);
   if(!auth.ok)return auth;
   if(typeof sessionId!=='string'||!sessions.has(sessionId))return {ok:false,code:'session_not_found',error:'Parking session not found.'};
   return Object.freeze({ok:true,session:snapshotSession(sessions.get(sessionId),now())});
  },

  async listExpirationReminders(actor,{leadMinutes=[15,5],room='parents'}={}){
   const auth=await authorize(actor);
   if(!auth.ok)return auth;
   if(!['family','parents'].includes(room))return {ok:false,code:'invalid_room',error:'Reminder room must be family or parents.'};
   if(!Array.isArray(leadMinutes)||!leadMinutes.length||leadMinutes.some(m=>!Number.isSafeInteger(m)||m<=0||m>1440)){
    return {ok:false,code:'invalid_lead_minutes',error:'Lead minutes must be positive integers up to 1440.'};
   }
   const currentTime=now();
   const scheduled=[];
   for(const session of sessions.values()){
    if(session.expiresAt<=currentTime)continue;
    const built=buildExpirationReminders(session,{leadMinutes,room,now:currentTime});
    recordSessionReminders(session,built);
    scheduled.push(...built);
   }
   scheduled.sort((a,b)=>a.due-b.due||a.id.localeCompare(b.id));
   return Object.freeze({ok:true,reminders:Object.freeze(scheduled)});
  },

  async parseReceiptEmail(actor,email){
   const auth=await authorize(actor);
   if(!auth.ok)return auth;
   if(!isPlainObject(email)||typeof email.from!=='string'||typeof email.subject!=='string'||typeof email.text!=='string'||email.text.length>16384){
    return {ok:false,code:'invalid_receipt',error:'Email receipt requires from, subject, and bounded text fields.'};
   }
   if(Object.keys(email).some(k=>SENSITIVE_KEY_PATTERN.test(k))||isSensitiveNumber(email.receivedAt,'receivedAt')){
    await emitAudit({action:'parse_receipt',memberId:auth.member.id,outcome:'rejected',reason:'sensitive_data_rejected'});
    return {ok:false,code:'sensitive_data_rejected',error:'Payment card details and account secrets are not accepted.'};
   }
   if(email.receivedAt!==undefined&&(!Number.isSafeInteger(email.receivedAt)||email.receivedAt<0)){
    return {ok:false,code:'invalid_receipt',error:'Receipt receivedAt must be a valid non-negative integer timestamp.'};
   }
   const domain=extractSenderDomain(email.from);
   const validDomain=OFFICIAL_RECEIPT_DOMAINS.has(domain)||[...OFFICIAL_RECEIPT_DOMAINS].some(d=>domain.endsWith('.'+d));
   if(!validDomain){
    await emitAudit({action:'parse_receipt',memberId:auth.member.id,outcome:'rejected',reason:'untrusted_sender'});
    return {ok:false,code:'untrusted_sender',error:'Receipt sender is not an official PayByPhone domain.'};
   }
   const verification=email.emailVerification;
   const senderAuthenticated=isPlainObject(verification)&&verification.dkimAligned===true&&verification.dmarcPass===true&&
    (verification.verifiedDomain===undefined||(typeof verification.verifiedDomain==='string'&&verification.verifiedDomain.toLowerCase()===domain));
   if(!senderAuthenticated){
    await emitAudit({action:'parse_receipt',memberId:auth.member.id,outcome:'rejected',reason:'unverified_sender'});
    return {ok:false,code:'unverified_sender',error:'Receipt sender requires trusted aligned DKIM and DMARC verification.'};
   }
   const combined=redactSecrets(`${email.subject}\n${email.text}`);
   // Prefer explicitly labeled zone/code fields; accept bare "Location:" only when it matches a configured zone or contains digits (not a prose description).
   const explicitZoneMatch=/\b(?:zone(?:\s*(?:code|id|#))?|location\s*(?:code|id|#))\s*[:#]?\s*([A-Za-z0-9-]{2,16})\b/i.exec(combined);
   let resolvedZoneCode=explicitZoneMatch?explicitZoneMatch[1]:null;
   if(!resolvedZoneCode){
    for(const m of combined.matchAll(/\blocation\s*[:#]?\s*([A-Za-z0-9-]{2,16})\b/gi)){
     const tok=m[1];
     if(zoneMap.has(tok)||/\d/.test(tok)){
      resolvedZoneCode=tok;
      break;
     }
    }
   }
   const configuredZone=resolvedZoneCode?zoneMap.get(resolvedZoneCode):null;
   const trustedDollarCurrency=
    (typeof email.expectedCurrency==='string'&&['USD','CAD'].includes(email.expectedCurrency)?email.expectedCurrency:null)||
    (typeof email.region==='string'&&Object.hasOwn(REGION_DOLLAR_CURRENCY,email.region)?REGION_DOLLAR_CURRENCY[email.region]:null)||
    (configuredZone&&['USD','CAD'].includes(configuredZone.currency)?configuredZone.currency:null);
   const symbolCurrency={'£':'GBP','€':'EUR'};
   const symbolCompatible={'$':new Set(['USD','CAD']),'£':new Set(['GBP']),'€':new Set(['EUR'])};
   const amountMatches=[...combined.matchAll(TOTAL_AMOUNT_PATTERN)];
   let parsedAmount=null;
   for(const match of amountMatches){
    const isoCodes=[...new Set([match[1],match[4]].filter(Boolean).map(c=>c.toUpperCase()))];
    if(isoCodes.length>1){parsedAmount=null;break;}
    const iso=isoCodes[0]||null;
    const sym=match[2]||null;
    if(sym&&iso&&!symbolCompatible[sym].has(iso)){parsedAmount=null;break;}
    const resolvedCurrency=iso||(sym==='$'?trustedDollarCurrency:(sym?symbolCurrency[sym]:null));
    if(!resolvedCurrency){parsedAmount=null;break;}
    const candidate={amountCents:Math.round(Number(match[3])*100),currency:resolvedCurrency};
    if(parsedAmount&&(parsedAmount.amountCents!==candidate.amountCents||parsedAmount.currency!==candidate.currency)){
     parsedAmount=null;break;
    }
    parsedAmount=candidate;
   }
   if(!resolvedZoneCode||!parsedAmount){
    await emitAudit({action:'parse_receipt',memberId:auth.member.id,outcome:'rejected',reason:'unparseable_receipt'});
    return {ok:false,code:'unparseable_receipt',error:'Could not extract verified zone and total amount from receipt.'};
   }
   const {amountCents,currency}=parsedAmount;
   const durationMinutes=parseReceiptDurationMinutes(combined);
   const expense=Object.freeze({
    vendor:'PayByPhone',
    senderVerified:true,
    zoneCode:resolvedZoneCode,
    amountCents,
    currency,
    durationMinutes,
    receivedAt:Number.isSafeInteger(email.receivedAt)?email.receivedAt:now()
   });
   await emitAudit({action:'parse_receipt',memberId:auth.member.id,zoneCode:expense.zoneCode,totalCostCents:expense.amountCents,currency:expense.currency,outcome:'parsed'});
   return Object.freeze({ok:true,expense});
  },

  async getAuditLog(actor){
   const auth=await authorize(actor,{ownerOnly:true});
   if(!auth.ok)return auth;
   return Object.freeze({ok:true,entries:Object.freeze([...auditLog])});
  }
 });
}

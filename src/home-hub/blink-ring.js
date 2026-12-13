// Unmounted and off by default. Provider-neutral Blink and Ring integration
// boundary with explicit cloud/subscription limits, default-deny member/room
// authorization, owner-approved control, secret/media-free auditing, and
// single-use per-item consent before any camera media can reach an AI provider.
// Performs no vendor registration, network I/O, credential storage, or mounting.

export const PROVIDERS = Object.freeze({
 BLINK: 'blink',
 RING: 'ring'
});

export const ROUTES = Object.freeze({
 HOME_ASSISTANT: 'home_assistant',
 OFFICIAL_API: 'official_api'
});

export const CAPABILITIES = Object.freeze({
 STATUS_READ: 'status.read',
 EVENTS_READ: 'events.read',
 MEDIA_STILL: 'media.still',
 MEDIA_LIVE_VIEW: 'media.live_view',
 MEDIA_TWO_WAY_AUDIO: 'media.two_way_audio',
 MEDIA_RECORDING_PLAYBACK: 'media.recording_playback',
 CONTROL_ARM: 'control.arm',
 CONTROL_SIREN: 'control.siren',
 CONTROL_VOLUME: 'control.volume'
});

const CONTROL_CAPABILITIES = new Set([
 CAPABILITIES.CONTROL_ARM,
 CAPABILITIES.CONTROL_SIREN,
 CAPABILITIES.CONTROL_VOLUME
]);

const MEDIA_CAPABILITIES = new Set([
 CAPABILITIES.MEDIA_STILL,
 CAPABILITIES.MEDIA_LIVE_VIEW,
 CAPABILITIES.MEDIA_TWO_WAY_AUDIO,
 CAPABILITIES.MEDIA_RECORDING_PLAYBACK
]);

const ROLES = new Set(['owner', 'parent', 'child']);
const ROOMS = new Set(['family', 'parents']);
const ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

const HA_2026_11_RING_DOMAINS = Object.freeze({
 [CAPABILITIES.EVENTS_READ]: 'event',
 [CAPABILITIES.CONTROL_SIREN]: 'siren',
 [CAPABILITIES.CONTROL_VOLUME]: 'number'
});

const DEPRECATED_RING_DOMAINS = Object.freeze({
 [CAPABILITIES.EVENTS_READ]: Object.freeze(['binary_sensor']),
 [CAPABILITIES.CONTROL_SIREN]: Object.freeze(['switch']),
 [CAPABILITIES.CONTROL_VOLUME]: Object.freeze(['sensor'])
});

export const CAPABILITY_MATRIX = Object.freeze({
 [PROVIDERS.BLINK]: Object.freeze({
  [ROUTES.HOME_ASSISTANT]: Object.freeze({
   cloudDependent: true,
   pollingSensitive: true,
   capabilities: Object.freeze({
    [CAPABILITIES.STATUS_READ]: Object.freeze({
     supported: true,
     requiresSubscription: false,
     requiresApproval: false,
     mediaSensitive: false,
     note: 'Model-dependent polled metadata; HA excludes Blink Mini sensors and battery status. Exact-model support is not verified here.'
    }),
    [CAPABILITIES.EVENTS_READ]: Object.freeze({
     supported: true,
     requiresSubscription: false,
     requiresApproval: false,
     mediaSensitive: false,
     note: 'Model-dependent polled motion/arming metadata; HA Blink Mini sensor exclusions, camera updates, battery and cloud limits apply.'
    }),
    [CAPABILITIES.MEDIA_STILL]: Object.freeze({
     supported: true,
     requiresSubscription: false,
     requiresApproval: false,
     mediaSensitive: true,
     note: 'Polled still thumbnail; private and blocked from AI without per-use consent.'
    }),
    [CAPABILITIES.MEDIA_LIVE_VIEW]: Object.freeze({
     supported: false,
     reason: 'blink_live_view_unsupported',
     requiresSubscription: false,
     requiresApproval: false,
     mediaSensitive: true,
     note: 'Home Assistant Blink integration explicitly does not support live camera viewing.'
    }),
    [CAPABILITIES.MEDIA_TWO_WAY_AUDIO]: Object.freeze({
     supported: false,
     reason: 'blink_two_way_audio_unsupported',
     requiresSubscription: false,
     requiresApproval: false,
     mediaSensitive: true,
     note: 'Two-way audio is unsupported via Home Assistant Blink.'
    }),
    [CAPABILITIES.MEDIA_RECORDING_PLAYBACK]: Object.freeze({
     supported: false,
     reason: 'blink_recording_playback_unavailable',
     requiresSubscription: true,
     requiresApproval: false,
     mediaSensitive: true,
     note: 'Playback is denied by this boundary. HA documents clip-saving actions; exact-model storage and subscription requirements remain unverified.'
    }),
    [CAPABILITIES.CONTROL_ARM]: Object.freeze({
     supported: true,
     requiresSubscription: false,
     requiresApproval: true,
     mediaSensitive: false,
     requiresSyncModuleOrArmableGroup: true,
     note: 'System/group arm/disarm requires owner approval and verified pairing; HA cannot individually arm/disarm a paired Mini.'
    }),
    [CAPABILITIES.CONTROL_SIREN]: Object.freeze({
     supported: false,
     reason: 'capability_not_supported_by_provider',
     requiresSubscription: false,
     requiresApproval: true,
     mediaSensitive: false
    }),
    [CAPABILITIES.CONTROL_VOLUME]: Object.freeze({
     supported: false,
     reason: 'capability_not_supported_by_provider',
     requiresSubscription: false,
     requiresApproval: true,
     mediaSensitive: false
    })
   })
  }),
  [ROUTES.OFFICIAL_API]: Object.freeze({
   cloudDependent: true,
   pollingSensitive: true,
   ineligibleReason: 'blink_official_api_unavailable',
   capabilities: Object.freeze({})
  })
 }),
 [PROVIDERS.RING]: Object.freeze({
  [ROUTES.HOME_ASSISTANT]: Object.freeze({
   cloudDependent: true,
   pollingSensitive: true,
   minHomeAssistantVersion: '2026.11',
   capabilities: Object.freeze({
    [CAPABILITIES.STATUS_READ]: Object.freeze({
     supported: true,
     requiresSubscription: false,
     requiresApproval: false,
     mediaSensitive: false,
     note: 'Ring cloud metadata (battery, Wi-Fi, device health).'
    }),
    [CAPABILITIES.EVENTS_READ]: Object.freeze({
     supported: true,
     requiresSubscription: false,
     requiresApproval: false,
     mediaSensitive: false,
     haEntityDomain: 'event',
     note: 'HA 2026.11+ requires event entities for ding and motion (deprecated sensors removed).'
    }),
    [CAPABILITIES.MEDIA_STILL]: Object.freeze({
     supported: true,
     requiresSubscription: false,
     requiresApproval: false,
     mediaSensitive: true,
     note: 'Ring cloud still snapshot; private and blocked from AI without per-use consent.'
    }),
    [CAPABILITIES.MEDIA_LIVE_VIEW]: Object.freeze({
     supported: true,
     requiresSubscription: false,
     requiresApproval: false,
     mediaSensitive: true,
     note: 'Ring cloud live-view entity; this boundary returns private handles, denies two-way audio and blocks AI sharing by default.'
    }),
    [CAPABILITIES.MEDIA_TWO_WAY_AUDIO]: Object.freeze({
     supported: false,
     reason: 'ring_two_way_audio_unsupported',
     requiresSubscription: false,
     requiresApproval: false,
     mediaSensitive: true,
     note: 'Denied by this boundary; HA documents preview live-view talk with compatible devices, Labs and secure-client prerequisites.'
    }),
    [CAPABILITIES.MEDIA_RECORDING_PLAYBACK]: Object.freeze({
     supported: true,
     requiresSubscription: true,
     requiresApproval: false,
     mediaSensitive: true,
     note: 'Ring last_recording playback requires an active paid Ring subscription.'
    }),
    [CAPABILITIES.CONTROL_ARM]: Object.freeze({
     supported: false,
     reason: 'capability_not_supported_by_provider',
     requiresSubscription: false,
     requiresApproval: true,
     mediaSensitive: false
    }),
    [CAPABILITIES.CONTROL_SIREN]: Object.freeze({
     supported: true,
     requiresSubscription: false,
     requiresApproval: true,
     mediaSensitive: false,
     haEntityDomain: 'siren',
     note: 'HA 2026.11+ uses siren entity (replaces deprecated switch) with explicit owner approval.'
    }),
    [CAPABILITIES.CONTROL_VOLUME]: Object.freeze({
     supported: true,
     requiresSubscription: false,
     requiresApproval: true,
     mediaSensitive: false,
     haEntityDomain: 'number',
     note: 'HA 2026.11+ uses number entity (replaces deprecated volume sensor) with explicit owner approval.'
    })
   })
  }),
  [ROUTES.OFFICIAL_API]: Object.freeze({
   cloudDependent: true,
   pollingSensitive: false,
   // Stable policy denial, not a claim that Ring lacks public/private developer apps.
   ineligibleReason: 'ring_partner_api_ineligible',
   capabilities: Object.freeze({})
  })
 })
});

const SENSITIVE_KEY_PATTERN = /(secret|token|password|passwd|auth|cookie|credential|apikey|api_key|media|image|frame|base64|stream|recording|signedurl|signed_url|snapshot|video|audio|clip|payload|raw|url)/i;
const REDACT_VALUE_PATTERN = /(bearer\s+\S+|data:[^;\s]+;base64,[A-Za-z0-9+/=]+|https?:\/\/\S+)/gi;

function isPlainObject(value){
 return value!==null&&typeof value==='object'&&!Array.isArray(value);
}

function validId(value){
 return typeof value==='string'&&ID_PATTERN.test(value);
}

function snapshotMember(raw){
 if(!raw||typeof raw!=='object'||!validId(raw.id)||!ROLES.has(raw.role))return null;
 return Object.freeze({id:raw.id,role:raw.role});
}

function allowRoom(member,room){
 if(!member||!ROLES.has(member.role)||!ROOMS.has(room))return false;
 if(room==='family')return true;
 return member.role==='owner'||member.role==='parent';
}

function sanitizeString(value){
 return String(value).replace(REDACT_VALUE_PATTERN,'[redacted]').slice(0,200);
}

export function sanitizeAuditEntry(entry){
 const clean={};
 if(!isPlainObject(entry))return Object.freeze(clean);
 for(const [key,value] of Object.entries(entry)){
  if(SENSITIVE_KEY_PATTERN.test(key))continue;
  if(value===null||typeof value==='boolean'||typeof value==='number'){
   clean[key]=value;
  }else if(typeof value==='string'){
   clean[key]=sanitizeString(value);
  }
 }
 return Object.freeze(clean);
}

function stableSerialize(value){
 if(value===null||typeof value!=='object')return JSON.stringify(value);
 if(Array.isArray(value))return '['+value.map(stableSerialize).join(',')+']';
 const keys=Object.keys(value).sort();
 return '{'+keys.map(k=>JSON.stringify(k)+':'+stableSerialize(value[k])).join(',')+'}';
}

const INVALID_SNAPSHOT=Symbol('invalid_snapshot');

function cloneImmutableValue(value,seen){
 if(value===null||typeof value==='boolean'||typeof value==='string')return value;
 if(typeof value==='number')return Number.isFinite(value)?value:INVALID_SNAPSHOT;
 if(typeof value!=='object'||seen.has(value))return INVALID_SNAPSHOT;
 if(Array.isArray(value)){
  seen.add(value);
  const copy=[];
  for(let i=0;i<value.length;i++){
   const item=cloneImmutableValue(value[i],seen);
   if(item===INVALID_SNAPSHOT)return INVALID_SNAPSHOT;
   copy.push(item);
  }
  seen.delete(value);
  return Object.freeze(copy);
 }
 const proto=Object.getPrototypeOf(value);
 if(proto!==Object.prototype&&proto!==null)return INVALID_SNAPSHOT;
 seen.add(value);
 const copy={};
 for(const key of Object.keys(value)){
  const item=cloneImmutableValue(value[key],seen);
  if(item===INVALID_SNAPSHOT)return INVALID_SNAPSHOT;
  Object.defineProperty(copy,key,{value:item,enumerable:true,writable:false,configurable:false});
 }
 seen.delete(value);
 return Object.freeze(copy);
}

function snapshotControlParams(params){
 if(!isPlainObject(params))return INVALID_SNAPSHOT;
 return cloneImmutableValue(params,new Set());
}

function snapshotDevice(raw){
 if(!isPlainObject(raw))return null;
 let approvedCapabilities=null;
 if(Array.isArray(raw.approvedCapabilities)){
  approvedCapabilities=Object.freeze(raw.approvedCapabilities.filter(c=>typeof c==='string'));
 }else if(raw.approvedCapabilities instanceof Set){
  approvedCapabilities=Object.freeze(Array.from(raw.approvedCapabilities).filter(c=>typeof c==='string'));
 }
 let entityDomains;
 if(isPlainObject(raw.entityDomains)){
  const domains={};
  for(const key of Object.keys(raw.entityDomains)){
   if(typeof raw.entityDomains[key]==='string')domains[key]=raw.entityDomains[key];
  }
  entityDomains=Object.freeze(domains);
 }
 return Object.freeze({
  id:raw.id,
  provider:raw.provider,
  route:raw.route||ROUTES.HOME_ASSISTANT,
  room:raw.room,
  model:typeof raw.model==='string'?raw.model:undefined,
  subscriptionActive:raw.subscriptionActive===true,
  syncModulePaired:raw.syncModulePaired===true,
  armableGroup:raw.armableGroup===true,
  approvedCapabilities,
  entityDomains
 });
}

export function evaluateCapability({provider,route=ROUTES.HOME_ASSISTANT,capability,device={}}={}){
 if(typeof provider!=='string'||!Object.hasOwn(CAPABILITY_MATRIX,provider)){
  return Object.freeze({supported:false,code:'provider_unsupported',reason:'Unknown camera provider'});
 }
 const providerEntry=CAPABILITY_MATRIX[provider];
 if(typeof route!=='string'||!Object.hasOwn(providerEntry,route)){
  return Object.freeze({supported:false,code:'route_unsupported',reason:'Unsupported integration route'});
 }
 const routeEntry=providerEntry[route];
 if(routeEntry.ineligibleReason){
  return Object.freeze({
   supported:false,
   code:'route_ineligible',
   reason:routeEntry.ineligibleReason,
   cloudDependent:routeEntry.cloudDependent
  });
 }
 if(typeof capability!=='string'||!Object.hasOwn(routeEntry.capabilities,capability)){
  return Object.freeze({supported:false,code:'capability_unsupported',reason:'Unknown capability'});
 }
 const spec=routeEntry.capabilities[capability];
 if(!spec.supported){
  return Object.freeze({
   supported:false,
   code:'capability_unsupported',
   reason:spec.reason||'capability_unsupported',
   cloudDependent:routeEntry.cloudDependent,
   mediaSensitive:spec.mediaSensitive
  });
 }
 if(spec.requiresSubscription&&device?.subscriptionActive!==true){
  return Object.freeze({
   supported:false,
   code:'subscription_required',
   reason:`${provider}_subscription_required`,
   cloudDependent:routeEntry.cloudDependent,
   requiresSubscription:true,
   mediaSensitive:spec.mediaSensitive
  });
 }
 if(spec.requiresSyncModuleOrArmableGroup&&device?.syncModulePaired!==true&&device?.armableGroup!==true){
  return Object.freeze({
   supported:false,
   code:'device_pairing_required',
   reason:'blink_sync_module_pairing_required',
   cloudDependent:routeEntry.cloudDependent,
   requiresApproval:true
  });
 }
 if(provider===PROVIDERS.RING&&route===ROUTES.HOME_ASSISTANT&&Object.hasOwn(HA_2026_11_RING_DOMAINS,capability)){
  const expectedDomain=HA_2026_11_RING_DOMAINS[capability];
  const configuredDomain=isPlainObject(device?.entityDomains)&&Object.hasOwn(device.entityDomains,capability)?device.entityDomains[capability]:undefined;
  if(configuredDomain!==undefined&&configuredDomain!==expectedDomain){
   const deprecated=DEPRECATED_RING_DOMAINS[capability].includes(configuredDomain);
   return Object.freeze({
    supported:false,
    code:deprecated?'deprecated_entity_domain':'invalid_entity_domain',
    reason:`ring_ha_2026_11_requires_${expectedDomain}_entity`,
    expectedDomain,
    configuredDomain,
    cloudDependent:routeEntry.cloudDependent
   });
  }
 }
 return Object.freeze({
  supported:true,
  cloudDependent:routeEntry.cloudDependent,
  requiresSubscription:spec.requiresSubscription,
  requiresApproval:spec.requiresApproval,
  mediaSensitive:spec.mediaSensitive,
  haEntityDomain:spec.haEntityDomain||null
 });
}

function readRetryAfterHeader(headers){
 if(!headers||typeof headers!=='object')return undefined;
 if(typeof headers.get==='function')return headers.get('retry-after')??undefined;
 return headers['retry-after']??headers['Retry-After'];
}

function getRetryAfterMs(err,nowMs){
 if(!err||typeof err!=='object')return 0;
 if(Number.isFinite(err.retryAfterMs)&&err.retryAfterMs>0)return Math.ceil(err.retryAfterMs);
 const raw=err.retryAfter??readRetryAfterHeader(err.headers);
 if(raw===undefined||raw===null)return 0;
 const trimmed=typeof raw==='string'?raw.trim():raw;
 if(trimmed==='')return 0;
 const seconds=Number(trimmed);
 if(Number.isFinite(seconds)&&seconds>0)return Math.ceil(seconds*1000);
 if(typeof trimmed==='string'&&Number.isFinite(nowMs)){
  const parsedMs=Date.parse(trimmed);
  if(Number.isFinite(parsedMs)&&parsedMs>nowMs)return Math.ceil(parsedMs-nowMs);
 }
 return 0;
}

function isThrottledError(err,nowMs){
 if(!err||typeof err!=='object')return false;
 return Number(err.status??err.statusCode)===429||getRetryAfterMs(err,nowMs)>0;
}

function isRetryableError(err,nowMs){
 if(!err||typeof err!=='object')return false;
 const status=Number(err.status??err.statusCode);
 if(status===401||status===403||status===429||getRetryAfterMs(err,nowMs)>0)return false;
 if(err.retryable===true)return true;
 if(err.retryable===false)return false;
 if(status===408||(status>=500&&status<=599))return true;
 return err.name==='AbortError'||err.code==='ETIMEDOUT'||err.code==='ECONNRESET'||err.code==='PROVIDER_TIMEOUT';
}

function hasApprovedCapability(device,capability){
 const approved=device?.approvedCapabilities;
 return Array.isArray(approved)&&approved.includes(capability);
}

function evaluateFreshness(observedAt,nowMs,maxStaleMs){
 if(!Number.isFinite(observedAt)||observedAt>nowMs+5000){
  return Object.freeze({observedAt:null,ageMs:null,stale:true,freshness:'unknown'});
 }
 const ageMs=Math.max(0,nowMs-observedAt);
 const stale=ageMs>maxStaleMs;
 return Object.freeze({observedAt,ageMs,stale,freshness:stale?'stale':'fresh'});
}

function disabledResponse(){
 return Object.freeze({
  ok:false,
  code:'integration_disabled',
  error:'Blink and Ring integration is disabled'
 });
}

export function createBlinkRingHub({
 enabled=false,
 resolveMember,
 resolveDevice,
 resolvePolicy,
 providers={},
 verifyControlApproval,
 verifyAiMediaConsent,
 aiMediaSharingEnabled=false,
 audit,
 now=()=>Date.now(),
 maxStaleMs={},
 retryPolicy={},
 dedupeTtlMs=60_000
}={}){
 if(typeof enabled!=='boolean'||typeof aiMediaSharingEnabled!=='boolean'){
  throw Error('Invalid Blink/Ring hub configuration');
 }
 if(!enabled){
  return Object.freeze({
   enabled:false,
   capabilityMatrix:CAPABILITY_MATRIX,
   evaluateCapability,
   async queryStatus(){return disabledResponse();},
   async queryEvents(){return disabledResponse();},
   async requestMedia(){return disabledResponse();},
   async controlDevice(){return disabledResponse();},
   async reconcileControlRequest(){return disabledResponse();},
   async prepareMediaForAi(){return disabledResponse();}
  });
 }
 if(
  typeof resolveMember!=='function'||
  typeof resolveDevice!=='function'||
  typeof resolvePolicy!=='function'||
  !isPlainObject(providers)||
  typeof now!=='function'||
  !Number.isSafeInteger(dedupeTtlMs)||dedupeTtlMs<=0
 ){
  throw Error('Invalid Blink/Ring hub configuration');
 }
 if(verifyControlApproval!==undefined&&typeof verifyControlApproval!=='function'){
  throw Error('Invalid Blink/Ring hub configuration');
 }
 if(verifyAiMediaConsent!==undefined&&typeof verifyAiMediaConsent!=='function'){
  throw Error('Invalid Blink/Ring hub configuration');
 }
 if(audit!==undefined&&typeof audit!=='function'){
  throw Error('Invalid Blink/Ring hub configuration');
 }

 const staleLimits=Object.freeze({
  [PROVIDERS.BLINK]:Number.isSafeInteger(maxStaleMs.blink)&&maxStaleMs.blink>0?maxStaleMs.blink:300_000,
  [PROVIDERS.RING]:Number.isSafeInteger(maxStaleMs.ring)&&maxStaleMs.ring>0?maxStaleMs.ring:120_000
 });
 const maxAttempts=Number.isSafeInteger(retryPolicy.maxAttempts)&&retryPolicy.maxAttempts>=1&&retryPolicy.maxAttempts<=3?retryPolicy.maxAttempts:2;
 const minPollIntervalMs=Number.isSafeInteger(retryPolicy.minPollIntervalMs)&&retryPolicy.minPollIntervalMs>=0?retryPolicy.minPollIntervalMs:30_000;

 const statusCache=new Map();
 const eventsCache=new Map();
 const mediaCache=new Map();
 const readCooldowns=new Map();
 const inFlightReads=new Map();
 const seenEvents=new Map();
 const controlLedger=new Map();
 const inFlightControls=new Map();
 const usedAiConsents=new Map();
 const inFlightAiConsents=new Set();

 function emitAudit(entry){
  if(!audit)return;
  try{
   const result=audit(sanitizeAuditEntry({...entry,timestamp:now()}));
   if(result&&typeof result.catch==='function')result.catch(()=>{});
  }catch{
   // Fail-safe audit: logging failures must never fail or repeat an operation.
  }
 }

 function pruneMap(map,nowMs){
  for(const [key,record] of map.entries()){
   if(!record.uncertain&&record.expiresAt<=nowMs)map.delete(key);
  }
 }

 async function authorizeRequest({subject,room,deviceId,capability}){
  if(!validId(subject)||!ROOMS.has(room)||!validId(deviceId)||typeof capability!=='string'){
   emitAudit({action:capability||'unknown',outcome:'denied',code:'invalid_request',room:ROOMS.has(room)?room:'invalid'});
   return {ok:false,code:'invalid_request',error:'Invalid request parameters'};
  }
  let rawMember;
  try{
   rawMember=await resolveMember(subject);
  }catch{
   emitAudit({action:capability,outcome:'denied',code:'authorization_unavailable',room,deviceId});
   return {ok:false,code:'authorization_unavailable',error:'Member verification unavailable'};
  }
  const member=snapshotMember(rawMember);
  if(!member){
   emitAudit({action:capability,outcome:'denied',code:'authorization_denied',room,deviceId});
   return {ok:false,code:'authorization_denied',error:'Member not authorized'};
  }
  if(!allowRoom(member,room)){
   emitAudit({actorId:member.id,role:member.role,action:capability,outcome:'denied',code:'authorization_denied',room,deviceId});
   return {ok:false,code:'authorization_denied',error:'Room access denied'};
  }
  let rawDevice;
  try{
   rawDevice=await resolveDevice(deviceId);
  }catch{
   emitAudit({actorId:member.id,role:member.role,action:capability,outcome:'denied',code:'device_unavailable',room,deviceId});
   return {ok:false,code:'device_unavailable',error:'Device registry unavailable'};
  }
  const device=snapshotDevice(rawDevice);
  if(!device||device.id!==deviceId||!ROOMS.has(device.room)||device.room!==room){
   emitAudit({actorId:member.id,role:member.role,action:capability,outcome:'denied',code:'authorization_denied',room,deviceId});
   return {ok:false,code:'authorization_denied',error:'Device not available in this room'};
  }
  const route=device.route;
  const eligibility=evaluateCapability({provider:device.provider,route,capability,device});
  if(!eligibility.supported){
   emitAudit({actorId:member.id,role:member.role,provider:device.provider,route,action:capability,outcome:'denied',code:eligibility.code,reason:eligibility.reason,room,deviceId});
   return {ok:false,code:eligibility.code,reason:eligibility.reason,error:'Capability is not supported for this device'};
  }
  if(!hasApprovedCapability(device,capability)){
   emitAudit({actorId:member.id,role:member.role,provider:device.provider,route,action:capability,outcome:'denied',code:'capability_unapproved',room,deviceId});
   return {ok:false,code:'capability_unapproved',error:'Capability is not approved for this device'};
  }
  let policyAllowed=false;
  try{
   policyAllowed=await resolvePolicy({member,room,device,capability})===true;
  }catch{
   policyAllowed=false;
  }
  if(!policyAllowed){
   emitAudit({actorId:member.id,role:member.role,provider:device.provider,route,action:capability,outcome:'denied',code:'authorization_denied',room,deviceId});
   return {ok:false,code:'authorization_denied',error:'Capability access denied by policy'};
  }
  return {ok:true,member,device,route,eligibility};
 }

 function getActiveReadCooldown(deviceKey,nowMs){
  const entry=readCooldowns.get(deviceKey);
  if(!entry)return null;
  if(entry.until<=nowMs){
   readCooldowns.delete(deviceKey);
   return null;
  }
  return entry;
 }

 function recordReadFailure(deviceKey,nowMs,err){
  const throttled=isThrottledError(err,nowMs);
  const retryAfterMs=Math.max(minPollIntervalMs,getRetryAfterMs(err,nowMs));
  if(retryAfterMs>0){
   const until=nowMs+retryAfterMs;
   const existing=readCooldowns.get(deviceKey);
   readCooldowns.set(deviceKey,{
    until:existing?Math.max(existing.until,until):until,
    throttled:throttled||Boolean(existing?.throttled)
   });
  }
  return {
   code:throttled?'provider_throttled':'provider_unavailable',
   retryAfterMs
  };
 }

 function cooldownFailure({member,device,route,action,room,deviceId,cooldown,nowMs}){
  const retryAfterMs=Math.max(1,cooldown.until-nowMs);
  const code=cooldown.throttled?'provider_throttled':'provider_unavailable';
  emitAudit({actorId:member.id,provider:device.provider,route,action,outcome:'error',code,room,deviceId,attempts:0,retryAfterMs});
  return {
   ok:false,
   code,
   attempts:0,
   retryAfterMs,
   error:cooldown.throttled?'Provider read throttled; wait before polling again':'Provider device in failure cooldown; wait before polling again'
  };
 }

 async function callProviderWithRetry(adapter,method,args){
  let attempts=0,lastErr;
  while(attempts<maxAttempts){
   attempts++;
   try{
    const data=await adapter[method](args);
    return {ok:true,data,attempts};
   }catch(err){
    lastErr=err;
    if(!isRetryableError(err,now())||attempts>=maxAttempts)break;
   }
  }
  return {ok:false,attempts,error:lastErr};
 }

 async function queryStatus({subject,room,deviceId,rejectStale=false}={}){
  const auth=await authorizeRequest({subject,room,deviceId,capability:CAPABILITIES.STATUS_READ});
  if(!auth.ok)return auth;
  const {member,device,route}=auth;
  const adapter=providers[device.provider];
  if(!adapter||typeof adapter.getStatus!=='function'){
   emitAudit({actorId:member.id,provider:device.provider,route,action:CAPABILITIES.STATUS_READ,outcome:'error',code:'provider_unavailable',room,deviceId});
   return {ok:false,code:'provider_unavailable',error:'Provider adapter unavailable'};
  }
  const nowMs=now();
  const deviceKey=`${device.provider}:${deviceId}`;
  const cooldown=getActiveReadCooldown(deviceKey,nowMs);
  if(cooldown){
   return cooldownFailure({member,device,route,action:CAPABILITIES.STATUS_READ,room,deviceId,cooldown,nowMs});
  }
  const cached=statusCache.get(deviceKey);
  if(cached&&minPollIntervalMs>0&&(nowMs-cached.fetchedAt)<minPollIntervalMs){
   const freshness=evaluateFreshness(cached.observedAt,nowMs,staleLimits[device.provider]);
   if(rejectStale&&freshness.stale){
    emitAudit({actorId:member.id,provider:device.provider,route,action:CAPABILITIES.STATUS_READ,outcome:'denied',code:'stale_data',room,deviceId,stale:true});
    return {ok:false,code:'stale_data',error:'Polled device status is stale',freshness};
   }
   emitAudit({actorId:member.id,provider:device.provider,route,action:CAPABILITIES.STATUS_READ,outcome:'allowed',room,deviceId,cached:true,stale:freshness.stale});
   return Object.freeze({
    ok:true,
    provider:device.provider,
    route,
    deviceId,
    cloudDependent:true,
    polled:true,
    cached:true,
    attempts:0,
    ...freshness,
    status:cached.status
   });
  }

  const readKey=`status:${deviceKey}`;
  let pending=inFlightReads.get(readKey);
  if(!pending){
   pending=(async ()=>{
    const outcome=await callProviderWithRetry(adapter,'getStatus',{deviceId,device});
    const fetchedAt=now();
    if(!outcome.ok||!isPlainObject(outcome.data)){
     const failure=recordReadFailure(deviceKey,fetchedAt,outcome.error);
     return {ok:false,attempts:outcome.attempts,...failure};
    }
    const raw=outcome.data;
    const observedAt=Number.isFinite(raw.observedAt)?raw.observedAt:NaN;
    const safeStatus=Object.freeze({
     online:typeof raw.online==='boolean'?raw.online:null,
     armed:typeof raw.armed==='boolean'?raw.armed:null,
     batteryPercent:Number.isFinite(raw.batteryPercent)?raw.batteryPercent:null,
     wifiRssi:Number.isFinite(raw.wifiRssi)?raw.wifiRssi:null
    });
    statusCache.set(deviceKey,{fetchedAt,observedAt,status:safeStatus});
    return {ok:true,attempts:outcome.attempts,fetchedAt,observedAt,status:safeStatus};
   })().finally(()=>{
    inFlightReads.delete(readKey);
   });
   inFlightReads.set(readKey,pending);
  }
  const outcome=await pending;
  if(!outcome.ok){
   emitAudit({actorId:member.id,provider:device.provider,route,action:CAPABILITIES.STATUS_READ,outcome:'error',code:outcome.code,room,deviceId,attempts:outcome.attempts,retryAfterMs:outcome.retryAfterMs});
   return {
    ok:false,
    code:outcome.code,
    attempts:outcome.attempts,
    retryAfterMs:outcome.retryAfterMs,
    error:outcome.code==='provider_throttled'?'Provider read throttled; wait before polling again':'Unable to read device status from cloud provider'
   };
  }
  const freshness=evaluateFreshness(outcome.observedAt,outcome.fetchedAt,staleLimits[device.provider]);
  if(rejectStale&&freshness.stale){
   emitAudit({actorId:member.id,provider:device.provider,route,action:CAPABILITIES.STATUS_READ,outcome:'denied',code:'stale_data',room,deviceId,attempts:outcome.attempts,stale:true});
   return {ok:false,code:'stale_data',attempts:outcome.attempts,error:'Polled device status is stale',freshness};
  }
  emitAudit({actorId:member.id,provider:device.provider,route,action:CAPABILITIES.STATUS_READ,outcome:'allowed',room,deviceId,attempts:outcome.attempts,stale:freshness.stale});
  return Object.freeze({
   ok:true,
   provider:device.provider,
   route,
   deviceId,
   cloudDependent:true,
   polled:true,
   cached:false,
   attempts:outcome.attempts,
   ...freshness,
   status:outcome.status
  });
 }

 async function queryEvents({subject,room,deviceId}={}){
  const auth=await authorizeRequest({subject,room,deviceId,capability:CAPABILITIES.EVENTS_READ});
  if(!auth.ok)return auth;
  const {member,device,route}=auth;
  const adapter=providers[device.provider];
  if(!adapter||typeof adapter.getEvents!=='function'){
   emitAudit({actorId:member.id,provider:device.provider,route,action:CAPABILITIES.EVENTS_READ,outcome:'error',code:'provider_unavailable',room,deviceId});
   return {ok:false,code:'provider_unavailable',error:'Provider event adapter unavailable'};
  }
  const nowMs=now();
  const deviceKey=`${device.provider}:${deviceId}`;
  const cooldown=getActiveReadCooldown(deviceKey,nowMs);
  if(cooldown){
   return cooldownFailure({member,device,route,action:CAPABILITIES.EVENTS_READ,room,deviceId,cooldown,nowMs});
  }
  const cached=eventsCache.get(deviceKey);
  if(cached&&minPollIntervalMs>0&&(nowMs-cached.fetchedAt)<minPollIntervalMs){
   emitAudit({actorId:member.id,provider:device.provider,route,action:CAPABILITIES.EVENTS_READ,outcome:'allowed',room,deviceId,cached:true,attempts:0,eventCount:0,deduplicatedCount:cached.observedCount});
   return Object.freeze({
    ok:true,
    provider:device.provider,
    route,
    deviceId,
    cloudDependent:true,
    polled:true,
    cached:true,
    attempts:0,
    events:Object.freeze([]),
    deduplicatedCount:cached.observedCount
   });
  }

  const readKey=`events:${deviceKey}`;
  let pending=inFlightReads.get(readKey);
  if(!pending){
   pending=(async ()=>{
    const outcome=await callProviderWithRetry(adapter,'getEvents',{deviceId,device});
    const fetchedAt=now();
    if(!outcome.ok||!Array.isArray(outcome.data)){
     const failure=recordReadFailure(deviceKey,fetchedAt,outcome.error);
     return {ok:false,attempts:outcome.attempts,...failure};
    }
    pruneMap(seenEvents,fetchedAt);
    const freshEvents=[];
    let deduplicatedCount=0;
    for(const item of outcome.data){
     if(!isPlainObject(item)||typeof item.type!=='string'||!Number.isFinite(item.occurredAt))continue;
     if(device.provider===PROVIDERS.RING&&item.entityDomain&&item.entityDomain!=='event')continue;
     const dedupeKey=validId(item.eventId)
      ?`${device.provider}:${deviceId}:id:${item.eventId}`
      :`${device.provider}:${deviceId}:${item.type}:${item.occurredAt}`;
     if(seenEvents.has(dedupeKey)){
      deduplicatedCount++;
      continue;
     }
     seenEvents.set(dedupeKey,{expiresAt:fetchedAt+dedupeTtlMs});
     const freshness=evaluateFreshness(item.occurredAt,fetchedAt,staleLimits[device.provider]);
     freshEvents.push(Object.freeze({
      eventId:validId(item.eventId)?item.eventId:null,
      type:sanitizeString(item.type),
      entityDomain:device.provider===PROVIDERS.RING?'event':(typeof item.entityDomain==='string'?sanitizeString(item.entityDomain):null),
      ...freshness
     }));
    }
    const frozenEvents=Object.freeze(freshEvents);
    eventsCache.set(deviceKey,{fetchedAt,observedCount:frozenEvents.length+deduplicatedCount});
    return {ok:true,attempts:outcome.attempts,events:frozenEvents,deduplicatedCount};
   })().finally(()=>{
    inFlightReads.delete(readKey);
   });
   inFlightReads.set(readKey,pending);
  }
  const outcome=await pending;
  if(!outcome.ok){
   emitAudit({actorId:member.id,provider:device.provider,route,action:CAPABILITIES.EVENTS_READ,outcome:'error',code:outcome.code,room,deviceId,attempts:outcome.attempts,retryAfterMs:outcome.retryAfterMs});
   return {
    ok:false,
    code:outcome.code,
    attempts:outcome.attempts,
    retryAfterMs:outcome.retryAfterMs,
    error:outcome.code==='provider_throttled'?'Provider read throttled; wait before polling again':'Unable to read device events from cloud provider'
   };
  }
  emitAudit({actorId:member.id,provider:device.provider,route,action:CAPABILITIES.EVENTS_READ,outcome:'allowed',room,deviceId,cached:false,attempts:outcome.attempts,eventCount:outcome.events.length,deduplicatedCount:outcome.deduplicatedCount});
  return Object.freeze({
   ok:true,
   provider:device.provider,
   route,
   deviceId,
   cloudDependent:true,
   polled:true,
   cached:false,
   attempts:outcome.attempts,
   events:outcome.events,
   deduplicatedCount:outcome.deduplicatedCount
  });
 }

 async function requestMedia({subject,room,deviceId,capability}={}){
  if(!MEDIA_CAPABILITIES.has(capability)){
   emitAudit({action:capability||'unknown',outcome:'denied',code:'invalid_capability',room:ROOMS.has(room)?room:'invalid',deviceId:validId(deviceId)?deviceId:'invalid'});
   return {ok:false,code:'invalid_capability',error:'Not a media capability'};
  }
  const auth=await authorizeRequest({subject,room,deviceId,capability});
  if(!auth.ok)return auth;
  const {member,device,route}=auth;
  const adapter=providers[device.provider];
  if(!adapter||typeof adapter.getMedia!=='function'){
   emitAudit({actorId:member.id,provider:device.provider,route,action:capability,outcome:'error',code:'provider_unavailable',room,deviceId});
   return {ok:false,code:'provider_unavailable',error:'Provider media adapter unavailable'};
  }
  const nowMs=now();
  const deviceKey=`${device.provider}:${deviceId}`;
  const cooldown=getActiveReadCooldown(deviceKey,nowMs);
  if(cooldown){
   return cooldownFailure({member,device,route,action:capability,room,deviceId,cooldown,nowMs});
  }
  const mediaKey=`${deviceKey}:${capability}`;
  const cached=mediaCache.get(mediaKey);
  if(cached&&minPollIntervalMs>0&&(nowMs-cached.fetchedAt)<minPollIntervalMs){
   const freshness=evaluateFreshness(cached.capturedAt,nowMs,staleLimits[device.provider]);
   emitAudit({actorId:member.id,provider:device.provider,route,action:capability,outcome:'allowed',room,deviceId,cached:true,attempts:0,aiShareable:false});
   return Object.freeze({
    ok:true,
    provider:device.provider,
    route,
    deviceId,
    capability,
    mediaId:cached.mediaId,
    contentType:cached.contentType,
    privateOnly:true,
    aiShareable:false,
    cached:true,
    attempts:0,
    ...freshness
   });
  }

  const readKey=`media:${mediaKey}`;
  let pending=inFlightReads.get(readKey);
  if(!pending){
   pending=(async ()=>{
    const outcome=await callProviderWithRetry(adapter,'getMedia',{deviceId,device,capability});
    const fetchedAt=now();
    if(!outcome.ok||!isPlainObject(outcome.data)||!validId(outcome.data.mediaId)){
     const failure=recordReadFailure(deviceKey,fetchedAt,outcome.error);
     return {ok:false,attempts:outcome.attempts,...failure};
    }
    const mediaId=outcome.data.mediaId;
    const contentType=typeof outcome.data.contentType==='string'?sanitizeString(outcome.data.contentType):'application/octet-stream';
    const capturedAt=outcome.data.capturedAt;
    mediaCache.set(mediaKey,{fetchedAt,capturedAt,mediaId,contentType});
    return {ok:true,attempts:outcome.attempts,fetchedAt,capturedAt,mediaId,contentType};
   })().finally(()=>{
    inFlightReads.delete(readKey);
   });
   inFlightReads.set(readKey,pending);
  }
  const outcome=await pending;
  if(!outcome.ok){
   emitAudit({actorId:member.id,provider:device.provider,route,action:capability,outcome:'error',code:outcome.code,room,deviceId,attempts:outcome.attempts,retryAfterMs:outcome.retryAfterMs});
   return {
    ok:false,
    code:outcome.code,
    attempts:outcome.attempts,
    retryAfterMs:outcome.retryAfterMs,
    error:outcome.code==='provider_throttled'?'Provider read throttled; wait before polling again':'Unable to retrieve private camera media'
   };
  }
  const freshness=evaluateFreshness(outcome.capturedAt,outcome.fetchedAt,staleLimits[device.provider]);
  emitAudit({actorId:member.id,provider:device.provider,route,action:capability,outcome:'allowed',room,deviceId,cached:false,attempts:outcome.attempts,aiShareable:false});
  return Object.freeze({
   ok:true,
   provider:device.provider,
   route,
   deviceId,
   capability,
   mediaId:outcome.mediaId,
   contentType:outcome.contentType,
   privateOnly:true,
   aiShareable:false,
   cached:false,
   attempts:outcome.attempts,
   ...freshness
  });
 }

 async function controlDevice({subject,room,deviceId,capability,params={},requestId,approval}={}){
  if(!CONTROL_CAPABILITIES.has(capability)){
   emitAudit({action:capability||'unknown',outcome:'denied',code:'invalid_capability',room:ROOMS.has(room)?room:'invalid',deviceId:validId(deviceId)?deviceId:'invalid'});
   return {ok:false,code:'invalid_capability',error:'Not a control capability'};
  }
  const frozenParams=snapshotControlParams(params);
  if(!validId(requestId)||frozenParams===INVALID_SNAPSHOT){
   emitAudit({action:capability,outcome:'denied',code:'invalid_request',room:ROOMS.has(room)?room:'invalid',deviceId:validId(deviceId)?deviceId:'invalid'});
   return {ok:false,code:'invalid_request',error:'Valid requestId and JSON-safe params are required for device control'};
  }
  const approvalSnapshot=isPlainObject(approval)?Object.freeze({
   approvalId:approval.approvalId,
   expiresAt:approval.expiresAt,
   confirmation:approval.confirmation
  }):null;
  const auth=await authorizeRequest({subject,room,deviceId,capability});
  if(!auth.ok)return auth;
  const {member,device,route}=auth;
  if(member.role!=='owner'){
   emitAudit({actorId:member.id,role:member.role,provider:device.provider,route,action:capability,outcome:'denied',code:'authorization_denied',room,deviceId,requestId});
   return {ok:false,code:'authorization_denied',error:'Only an owner can execute device control'};
  }
  const fingerprint=stableSerialize({actorId:member.id,room,deviceId,capability,params:frozenParams});
  const nowMs=now();
  pruneMap(controlLedger,nowMs);

  const existing=controlLedger.get(requestId);
  if(existing){
   if(existing.fingerprint!==fingerprint){
    emitAudit({actorId:member.id,provider:device.provider,route,action:capability,outcome:'denied',code:'request_id_conflict',room,deviceId,requestId});
    return {ok:false,code:'request_id_conflict',error:'requestId was already used with different control parameters'};
   }
   emitAudit({actorId:member.id,provider:device.provider,route,action:capability,outcome:'deduplicated',room,deviceId,requestId});
   return Object.freeze({...existing.result,deduplicated:true});
  }

  const pending=inFlightControls.get(requestId);
  if(pending){
   if(pending.fingerprint!==fingerprint){
    emitAudit({actorId:member.id,provider:device.provider,route,action:capability,outcome:'denied',code:'request_id_conflict',room,deviceId,requestId});
    return {ok:false,code:'request_id_conflict',error:'requestId is already in flight with different control parameters'};
   }
   const shared=await pending.promise;
   return Object.freeze({...shared,deduplicated:true});
  }

  if(!verifyControlApproval||!approvalSnapshot||!validId(approvalSnapshot.approvalId)||!Number.isSafeInteger(approvalSnapshot.expiresAt)||approvalSnapshot.expiresAt<=nowMs){
   emitAudit({actorId:member.id,provider:device.provider,route,action:capability,outcome:'denied',code:'approval_required',room,deviceId,requestId});
   return {ok:false,code:'approval_required',error:'Explicit non-expired owner approval is required for device control'};
  }

  const approvalContext=Object.freeze({
   approvalId:approvalSnapshot.approvalId,
   actorId:member.id,
   room,
   deviceId,
   provider:device.provider,
   capability,
   params:frozenParams,
   requestId,
   expiresAt:approvalSnapshot.expiresAt,
   confirmation:approvalSnapshot.confirmation
  });

  // Register in-flight claim synchronously before awaiting approval/provider to
  // guarantee concurrent identical requestIds execute at most once.
  const execPromise=(async()=>{
   let approved=false;
   try{
    approved=await verifyControlApproval(approvalContext)===true;
   }catch{
    approved=false;
   }
   if(!approved){
    emitAudit({actorId:member.id,provider:device.provider,route,action:capability,outcome:'denied',code:'approval_denied',room,deviceId,requestId});
    return Object.freeze({ok:false,code:'approval_denied',error:'Control approval verification failed'});
   }
   if(approvalSnapshot.expiresAt<=now()){
    emitAudit({actorId:member.id,provider:device.provider,route,action:capability,outcome:'denied',code:'approval_expired',room,deviceId,requestId});
    return Object.freeze({ok:false,code:'approval_expired',error:'Control approval expired before execution'});
   }
   const adapter=providers[device.provider];
   if(!adapter||typeof adapter.control!=='function'){
    emitAudit({actorId:member.id,provider:device.provider,route,action:capability,outcome:'error',code:'provider_unavailable',room,deviceId,requestId});
    return Object.freeze({ok:false,code:'provider_unavailable',error:'Provider control adapter unavailable'});
   }
   try{
    const providerResult=await adapter.control({deviceId,device,capability,params:frozenParams,requestId});
    const result=Object.freeze({
     ok:true,
     provider:device.provider,
     route,
     deviceId,
     capability,
     requestId,
     deduplicated:false,
     state:typeof providerResult?.state==='string'?sanitizeString(providerResult.state):'executed'
    });
    controlLedger.set(requestId,{
     fingerprint,
     room,
     deviceId,
     provider:device.provider,
     route,
     capability,
     approvalExpiresAt:approvalSnapshot.expiresAt,
     uncertain:false,
     result,
     expiresAt:Math.max(approvalSnapshot.expiresAt,now()+dedupeTtlMs)
    });
    emitAudit({actorId:member.id,provider:device.provider,route,action:capability,outcome:'executed',room,deviceId,requestId});
    return result;
   }catch{
    const uncertain=Object.freeze({
     ok:false,
     code:'control_uncertain',
     requestId,
     deduplicated:false,
     error:'Control action outcome is uncertain; verify device state before retrying'
    });
    controlLedger.set(requestId,{
     fingerprint,
     room,
     deviceId,
     provider:device.provider,
     route,
     capability,
     approvalExpiresAt:approvalSnapshot.expiresAt,
     uncertain:true,
     result:uncertain,
     expiresAt:Infinity
    });
    emitAudit({actorId:member.id,provider:device.provider,route,action:capability,outcome:'uncertain',code:'control_uncertain',room,deviceId,requestId});
    return uncertain;
   }
  })().finally(()=>{
   inFlightControls.delete(requestId);
  });

  inFlightControls.set(requestId,{fingerprint,promise:execPromise});
  return execPromise;
 }

 async function reconcileControlRequest({subject,room,deviceId,requestId,verifiedState}={}){
  if(!validId(subject)||!ROOMS.has(room)||!validId(deviceId)||!validId(requestId)||typeof verifiedState!=='string'||!verifiedState.trim()||verifiedState.length>120){
   emitAudit({action:'control.reconcile',outcome:'denied',code:'invalid_request',room:ROOMS.has(room)?room:'invalid',deviceId:validId(deviceId)?deviceId:'invalid'});
   return {ok:false,code:'invalid_request',error:'Valid subject, room, deviceId, requestId, and verifiedState are required'};
  }
  let rawMember;
  try{
   rawMember=await resolveMember(subject);
  }catch{
   emitAudit({action:'control.reconcile',outcome:'denied',code:'authorization_unavailable',room,deviceId,requestId});
   return {ok:false,code:'authorization_unavailable',error:'Member verification unavailable'};
  }
  const member=snapshotMember(rawMember);
  if(!member||!allowRoom(member,room)||member.role!=='owner'){
   emitAudit({actorId:member?.id,role:member?.role,action:'control.reconcile',outcome:'denied',code:'authorization_denied',room,deviceId,requestId});
   return {ok:false,code:'authorization_denied',error:'Only an owner can reconcile uncertain device control outcomes'};
  }
  let rawDevice;
  try{
   rawDevice=await resolveDevice(deviceId);
  }catch{
   emitAudit({actorId:member.id,role:member.role,action:'control.reconcile',outcome:'denied',code:'device_unavailable',room,deviceId,requestId});
   return {ok:false,code:'device_unavailable',error:'Device registry unavailable'};
  }
  const device=snapshotDevice(rawDevice);
  if(!device||device.id!==deviceId||device.room!==room){
   emitAudit({actorId:member.id,role:member.role,action:'control.reconcile',outcome:'denied',code:'authorization_denied',room,deviceId,requestId});
   return {ok:false,code:'authorization_denied',error:'Device not available in this room'};
  }
  const preCheck=controlLedger.get(requestId);
  const policyCapability=preCheck&&preCheck.uncertain&&preCheck.deviceId===deviceId&&preCheck.room===room?preCheck.capability:'control.reconcile';
  let policyAllowed=false;
  try{
   policyAllowed=await resolvePolicy({member,room,device,capability:policyCapability})===true;
  }catch{
   policyAllowed=false;
  }
  if(!policyAllowed){
   emitAudit({actorId:member.id,role:member.role,provider:device.provider,route:device.route,action:'control.reconcile',outcome:'denied',code:'authorization_denied',room,deviceId,requestId});
   return {ok:false,code:'authorization_denied',error:'Reconciliation denied by policy'};
  }
  const existing=controlLedger.get(requestId);
  if(!existing||!existing.uncertain||existing.deviceId!==deviceId||existing.room!==room){
   emitAudit({actorId:member.id,provider:device.provider,action:'control.reconcile',outcome:'denied',code:'reconcile_not_found',room,deviceId,requestId});
   return {ok:false,code:'reconcile_not_found',error:'No uncertain control request found for this device and requestId'};
  }
  const nowMs=now();
  const reconciledResult=Object.freeze({
   ok:true,
   provider:existing.provider,
   route:existing.route,
   deviceId,
   capability:existing.capability,
   requestId,
   deduplicated:false,
   reconciled:true,
   state:sanitizeString(verifiedState.trim())
  });
  controlLedger.set(requestId,{
   ...existing,
   uncertain:false,
   result:reconciledResult,
   expiresAt:Math.max(existing.approvalExpiresAt,nowMs+dedupeTtlMs)
  });
  emitAudit({actorId:member.id,provider:existing.provider,route:existing.route,action:'control.reconcile',outcome:'reconciled',room,deviceId,requestId});
  return reconciledResult;
 }

 async function prepareMediaForAi({subject,room,deviceId,capability,mediaId,purpose,aiProvider,consent}={}){
  if(!MEDIA_CAPABILITIES.has(capability)||!validId(mediaId)||!validId(aiProvider)||typeof purpose!=='string'||!purpose.trim()||purpose.length>120){
   emitAudit({action:'ai.media.share',outcome:'denied',code:'invalid_request',room:ROOMS.has(room)?room:'invalid',deviceId:validId(deviceId)?deviceId:'invalid'});
   return {ok:false,code:'invalid_request',error:'Invalid AI media consent request'};
  }
  const trimmedPurpose=purpose.trim();
  const consentSnapshot=isPlainObject(consent)?Object.freeze({
   consentId:consent.consentId,
   deviceId:consent.deviceId,
   mediaId:consent.mediaId,
   purpose:consent.purpose,
   aiProvider:consent.aiProvider,
   singleUse:consent.singleUse,
   expiresAt:consent.expiresAt,
   confirmation:consent.confirmation
  }):null;
  const auth=await authorizeRequest({subject,room,deviceId,capability});
  if(!auth.ok)return auth;
  const {member,device,route}=auth;
  if(!aiMediaSharingEnabled||!verifyAiMediaConsent){
   emitAudit({actorId:member.id,provider:device.provider,route,action:'ai.media.share',outcome:'denied',code:'ai_media_blocked',room,deviceId,aiProvider});
   return {ok:false,code:'ai_media_blocked',error:'Camera media cannot be sent to AI providers without explicit per-use consent'};
  }
  const nowMs=now();
  pruneMap(usedAiConsents,nowMs);
  if(
   !consentSnapshot||
   !validId(consentSnapshot.consentId)||
   consentSnapshot.deviceId!==deviceId||
   consentSnapshot.mediaId!==mediaId||
   consentSnapshot.purpose!==trimmedPurpose||
   consentSnapshot.aiProvider!==aiProvider||
   consentSnapshot.singleUse!==true||
   !Number.isSafeInteger(consentSnapshot.expiresAt)||
   consentSnapshot.expiresAt<=nowMs
  ){
   emitAudit({actorId:member.id,provider:device.provider,route,action:'ai.media.share',outcome:'denied',code:'ai_media_consent_required',room,deviceId,aiProvider});
   return {ok:false,code:'ai_media_consent_required',error:'Valid single-use per-item consent is required before sending camera media to AI'};
  }
  if(usedAiConsents.has(consentSnapshot.consentId)||inFlightAiConsents.has(consentSnapshot.consentId)){
   emitAudit({actorId:member.id,provider:device.provider,route,action:'ai.media.share',outcome:'denied',code:'consent_replayed',room,deviceId,aiProvider});
   return {ok:false,code:'consent_replayed',error:'Per-use AI media consent cannot be reused'};
  }
  // Reserve consentId in flight before awaiting verifier so concurrent replay is
  // blocked, but release the reservation if verification fails or expires.
  inFlightAiConsents.add(consentSnapshot.consentId);
  try{
   let consented=false;
   try{
    consented=await verifyAiMediaConsent(Object.freeze({
     consentId:consentSnapshot.consentId,
     actorId:member.id,
     room,
     deviceId,
     provider:device.provider,
     capability,
     mediaId,
     purpose:trimmedPurpose,
     aiProvider,
     expiresAt:consentSnapshot.expiresAt,
     confirmation:consentSnapshot.confirmation
    }))===true;
   }catch{
    consented=false;
   }
   if(!consented){
    emitAudit({actorId:member.id,provider:device.provider,route,action:'ai.media.share',outcome:'denied',code:'ai_media_consent_denied',room,deviceId,aiProvider});
    return {ok:false,code:'ai_media_consent_denied',error:'Per-use AI media consent verification failed'};
   }
   const verifiedAt=now();
   if(consentSnapshot.expiresAt<=verifiedAt){
    emitAudit({actorId:member.id,provider:device.provider,route,action:'ai.media.share',outcome:'denied',code:'consent_expired',room,deviceId,aiProvider});
    return {ok:false,code:'consent_expired',error:'Per-use AI media consent expired before authorization completed'};
   }
   usedAiConsents.set(consentSnapshot.consentId,{expiresAt:Math.max(consentSnapshot.expiresAt,verifiedAt+dedupeTtlMs)});
  }finally{
   inFlightAiConsents.delete(consentSnapshot.consentId);
  }
  emitAudit({actorId:member.id,provider:device.provider,route,action:'ai.media.share',outcome:'allowed',room,deviceId,aiProvider});
  return Object.freeze({
   ok:true,
   provider:device.provider,
   route,
   deviceId,
   capability,
   mediaId,
   aiProvider,
   purpose:trimmedPurpose,
   consentId:consentSnapshot.consentId,
   singleUseConsumed:true
  });
 }

 return Object.freeze({
  enabled:true,
  capabilityMatrix:CAPABILITY_MATRIX,
  evaluateCapability,
  queryStatus,
  queryEvents,
  requestMedia,
  controlDevice,
  reconcileControlRequest,
  prepareMediaForAi
 });
}

// Unmounted and disabled by default. Provides a zero-dependency, least-privilege
// Uber & Uber Eats benefits reconciliation adapter with explicit unsupported-API
// reporting, authorized email receipt + manual balance fallback, and strict
// non-inference from absent credit-card charges.

export const UBER_CAPABILITIES = Object.freeze({
 directWalletBalance: 'unsupported',
 directCreditExpiry: 'unsupported',
 directEatsOrderHistory: 'unsupported',
 directMembershipCredits: 'unsupported',
 directTripHistoryMetadata: 'limited',
 businessReceipts: 'excluded',
 authorizedEmailReceipts: 'supported_fallback',
 postedStatementCredits: 'supported_fallback',
 manualBalanceConfirmation: 'supported_fallback'
});

export const BENEFIT_STATUSES = Object.freeze({
 VERIFIED_REDEEMED: 'verified_redeemed',
 VERIFIED_UNUSED: 'verified_unused',
 LIKELY_UNUSED: 'likely_unused',
 UNVERIFIED: 'unverified'
});

export const BENEFIT_KINDS = Object.freeze({
 UBER_CASH_CREDIT: 'uber_cash_credit',
 STATEMENT_CREDIT: 'statement_credit',
 MEMBERSHIP_CREDIT: 'membership_credit'
});

export const FUNDING_TYPES = Object.freeze({
 FULLY_WALLET_FUNDED: 'fully_wallet_funded',
 PARTIALLY_WALLET_FUNDED: 'partially_wallet_funded',
 CARD_FUNDED: 'card_funded',
 PROMO_OR_ZERO: 'promo_or_zero'
});

const VALID_KINDS = new Set(Object.values(BENEFIT_KINDS));
const VALID_PRODUCTS = new Set(['uber_rides', 'uber_eats', 'uber_one']);
const VALID_SETTLEMENTS = new Set(['statement_credit', 'uber_cash_credit']);
const VALID_RECEIPT_TYPES = new Set(['ride', 'eats_order', 'membership_charge', 'credit_grant']);
const SAFE_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const CURRENCY = /^[A-Z]{3}$/;
const DEFAULT_FRESHNESS_MS = 24 * 60 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 5000;
const MAX_TIMEOUT_MS = 30000;
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

function deepFreeze(value){
 if(value&&typeof value==='object'&&!Object.isFrozen(value)){
  Object.freeze(value);
  for(const item of Object.values(value))deepFreeze(item);
 }
 return value;
}

function isNonNegativeInt(n){return Number.isSafeInteger(n)&&n>=0;}
function isPositiveInt(n){return Number.isSafeInteger(n)&&n>0;}

function parseIsoMs(value){
 if(typeof value!=='string'||!value.trim())return null;
 const ms=Date.parse(value);
 return Number.isFinite(ms)?ms:null;
}

function evaluateFreshness(observedAt,nowMs,freshnessWindowMs){
 if(observedAt===null||observedAt===undefined){
  return Object.freeze({state:'unavailable',observedAt:null,ageMs:null});
 }
 const ms=parseIsoMs(observedAt);
 if(ms===null){
  return Object.freeze({state:'stale',observedAt:null,ageMs:null});
 }
 const ageMs=nowMs-ms;
 if(ageMs<-MAX_CLOCK_SKEW_MS||ageMs>freshnessWindowMs){
  return Object.freeze({state:'stale',observedAt:new Date(ms).toISOString(),ageMs});
 }
 return Object.freeze({state:'fresh',observedAt:new Date(ms).toISOString(),ageMs:Math.max(0,ageMs)});
}

export function classifyOrderFunding(record){
 if(!record||typeof record!=='object')throw Error('Invalid order record');
 const product=record.product??(record.type==='eats_order'?'uber_eats':record.type==='membership_charge'?'uber_one':'uber_rides');
 if(!VALID_PRODUCTS.has(product))throw Error('Invalid Uber product type');
 const totalCents=record.totalCents;
 const uberCashCents=record.uberCashCents??0;
 const cardChargedCents=record.cardChargedCents??0;
 const promoCents=record.promoCents??0;
 const currency=record.currency??'USD';
 if(!isNonNegativeInt(totalCents)||!isNonNegativeInt(uberCashCents)||!isNonNegativeInt(cardChargedCents)||!isNonNegativeInt(promoCents)){
  throw Error('Invalid monetary amount');
 }
 if(typeof currency!=='string'||!CURRENCY.test(currency))throw Error('Invalid currency');
 if(uberCashCents+cardChargedCents>totalCents)throw Error('Funding split exceeds order total');
 let fundingType;
 if(uberCashCents>0&&cardChargedCents===0)fundingType=FUNDING_TYPES.FULLY_WALLET_FUNDED;
 else if(uberCashCents>0&&cardChargedCents>0)fundingType=FUNDING_TYPES.PARTIALLY_WALLET_FUNDED;
 else if(uberCashCents===0&&cardChargedCents>0)fundingType=FUNDING_TYPES.CARD_FUNDED;
 else fundingType=FUNDING_TYPES.PROMO_OR_ZERO;
 return Object.freeze({
  product,
  currency,
  totalCents,
  uberCashCents,
  cardChargedCents,
  promoCents,
  fundingType,
  cardChargeExpected:cardChargedCents>0,
  reconcilesUberCash:uberCashCents>0,
  reconcilesStatementCredit:cardChargedCents>0
 });
}

function normalizeEntitlement(raw){
 if(!raw||typeof raw!=='object')throw Error('Invalid benefit entitlement');
 if(typeof raw.id!=='string'||!SAFE_ID.test(raw.id))throw Error('Invalid entitlement id');
 if(!VALID_KINDS.has(raw.kind))throw Error('Invalid benefit kind');
 if(!isPositiveInt(raw.amountCents))throw Error('Invalid entitlement amount');
 const currency=raw.currency??'USD';
 if(typeof currency!=='string'||!CURRENCY.test(currency))throw Error('Invalid entitlement currency');
 const periodStartMs=parseIsoMs(raw.periodStart);
 const expiresAtMs=parseIsoMs(raw.expiresAt);
 if(periodStartMs===null||expiresAtMs===null||expiresAtMs<=periodStartMs)throw Error('Invalid entitlement period');
 const settlementKind=raw.kind===BENEFIT_KINDS.MEMBERSHIP_CREDIT
  ?(raw.settlementKind??'statement_credit')
  :(raw.kind===BENEFIT_KINDS.UBER_CASH_CREDIT?'uber_cash_credit':'statement_credit');
 if(!VALID_SETTLEMENTS.has(settlementKind))throw Error('Invalid settlement kind');
 const cardSlotId=raw.cardSlotId===undefined?null:raw.cardSlotId;
 if(cardSlotId!==null&&(typeof cardSlotId!=='string'||!SAFE_ID.test(cardSlotId)))throw Error('Invalid card slot id');
 const label=typeof raw.label==='string'&&raw.label.trim()?raw.label.trim().slice(0,120):raw.kind;
 return Object.freeze({
  id:raw.id,
  kind:raw.kind,
  settlementKind,
  label,
  amountCents:raw.amountCents,
  currency,
  periodStart:new Date(periodStartMs).toISOString(),
  periodStartMs,
  expiresAt:new Date(expiresAtMs).toISOString(),
  expiresAtMs,
  cardSlotId
 });
}

function normalizeActivityRecord(raw,source){
 if(!raw||typeof raw!=='object')return null;
 const type=raw.type??(raw.product==='uber_eats'?'eats_order':raw.product==='uber_one'?'membership_charge':'ride');
 if(!VALID_RECEIPT_TYPES.has(type))return null;
 const occurredAtMs=parseIsoMs(raw.occurredAt);
 if(occurredAtMs===null)return null;
 if(raw.refunded===true||raw.status==='cancelled'||raw.status==='refunded')return null;
 let funding;
 try{
  funding=classifyOrderFunding({...raw,type});
 }catch{
  return null;
 }
 const rawId=typeof raw.id==='string'&&SAFE_ID.test(raw.id)?raw.id
  :(typeof raw.sourceReceiptId==='string'&&SAFE_ID.test(raw.sourceReceiptId)?raw.sourceReceiptId:null);
 const semanticKey=`${funding.product}:${occurredAtMs}:${funding.totalCents}:${funding.uberCashCents}:${funding.cardChargedCents}:${funding.currency}`;
 const entitlementId=typeof raw.entitlementId==='string'&&SAFE_ID.test(raw.entitlementId)?raw.entitlementId:null;
 const cardSlotId=typeof raw.cardSlotId==='string'&&SAFE_ID.test(raw.cardSlotId)?raw.cardSlotId:null;
 return Object.freeze({
  id:rawId??semanticKey,
  rawId,
  semanticKey,
  source,
  type,
  occurredAt:new Date(occurredAtMs).toISOString(),
  occurredAtMs,
  entitlementId,
  cardSlotId,
  ...funding
 });
}

function dedupeActivities(items){
 const seenIds=new Set();
 const seenSemantic=new Set();
 const out=[];
 for(const item of items){
  if((item.rawId&&seenIds.has(item.rawId))||seenSemantic.has(item.semanticKey))continue;
  if(item.rawId)seenIds.add(item.rawId);
  seenSemantic.add(item.semanticKey);
  out.push(item);
 }
 return out;
}

function normalizeStatementEntry(raw,kind){
 if(!raw||typeof raw!=='object')return null;
 if(raw.reversed===true||raw.status==='reversed'||raw.status==='pending_cancelled')return null;
 const postedAtMs=parseIsoMs(raw.postedAt??raw.occurredAt);
 if(postedAtMs===null||!isPositiveInt(raw.amountCents))return null;
 const currency=raw.currency??'USD';
 if(typeof currency!=='string'||!CURRENCY.test(currency))return null;
 const merchant=typeof raw.merchant==='string'?raw.merchant.toLowerCase():'';
 const product=raw.product&&VALID_PRODUCTS.has(raw.product)
  ?raw.product
  :(merchant.includes('uber one')||merchant.includes('uberone')?'uber_one'
   :(merchant.includes('eats')?'uber_eats'
    :(merchant.includes('uber')?'uber_rides':null)));
 if(!product)return null;
 const rawId=typeof raw.id==='string'&&SAFE_ID.test(raw.id)?raw.id:null;
 const cardSlotId=typeof raw.cardSlotId==='string'&&SAFE_ID.test(raw.cardSlotId)?raw.cardSlotId:null;
 const entitlementId=typeof raw.entitlementId==='string'&&SAFE_ID.test(raw.entitlementId)?raw.entitlementId:null;
 const dedupeKey=rawId??`${kind}:${product}:${postedAtMs}:${raw.amountCents}:${cardSlotId??''}:${currency}`;
 return Object.freeze({
  id:rawId??dedupeKey,
  dedupeKey,
  kind,
  product,
  postedAt:new Date(postedAtMs).toISOString(),
  postedAtMs,
  amountCents:raw.amountCents,
  currency,
  cardSlotId,
  entitlementId
 });
}

function dedupeBy(items,keyFn){
 const seen=new Set();
 const out=[];
 for(const item of items){
  const key=keyFn(item);
  if(seen.has(key))continue;
  seen.add(key);
  out.push(item);
 }
 return out;
}

async function runWithTimeout(fn,timeoutMs){
 const controller=new AbortController();
 let timer;
 const timeoutPromise=new Promise((_,reject)=>{
  timer=setTimeout(()=>{
   controller.abort();
   const err=new Error('Provider request timed out');
   err.code='provider_timeout';
   reject(err);
  },timeoutMs);
 });
 try{
  return await Promise.race([Promise.resolve().then(()=>fn(controller.signal)),timeoutPromise]);
 }finally{
  clearTimeout(timer);
 }
}

function safeErrorCode(error){
 if(error?.code==='provider_timeout')return 'provider_timeout';
 if(error?.code==='unauthorized'||error?.status===401||error?.status===403)return 'provider_unauthorized';
 return 'provider_error';
}

function stableManualFingerprint(payload){
 const balances=Object.keys(payload.entitlementBalances).sort().map(k=>[k,payload.entitlementBalances[k]]);
 const unused=[...payload.confirmedUnusedEntitlementIds].sort();
 const redeemed=[...payload.confirmedRedeemedEntitlementIds].sort();
 return JSON.stringify({
  uberCashBalanceCents:payload.uberCashBalanceCents,
  expiringCreditCents:payload.expiringCreditCents,
  expiresAt:payload.expiresAt,
  currency:payload.currency,
  entitlementBalances:balances,
  confirmedUnusedEntitlementIds:unused,
  confirmedRedeemedEntitlementIds:redeemed
 });
}

function validateManualPayload(raw,nowMs){
 if(!raw||typeof raw!=='object')return {ok:false,error:'Invalid manual confirmation payload'};
 if(raw.confirmManualBalance!==true)return {ok:false,error:'Explicit manual balance confirmation is required'};
 if(typeof raw.confirmationId!=='string'||!SAFE_ID.test(raw.confirmationId))return {ok:false,error:'Invalid confirmationId'};
 if(!isNonNegativeInt(raw.uberCashBalanceCents))return {ok:false,error:'Invalid uberCashBalanceCents'};
 const expiringCreditCents=raw.expiringCreditCents??0;
 if(!isNonNegativeInt(expiringCreditCents)||expiringCreditCents>raw.uberCashBalanceCents){
  return {ok:false,error:'Invalid expiringCreditCents'};
 }
 const currency=raw.currency??'USD';
 if(typeof currency!=='string'||!CURRENCY.test(currency))return {ok:false,error:'Invalid currency'};
 let expiresAt=null;
 if(raw.expiresAt!==undefined&&raw.expiresAt!==null){
  const ms=parseIsoMs(raw.expiresAt);
  if(ms===null)return {ok:false,error:'Invalid expiresAt'};
  expiresAt=new Date(ms).toISOString();
 }
 let confirmedAtMs=nowMs;
 if(raw.confirmedAt!==undefined&&raw.confirmedAt!==null){
  confirmedAtMs=parseIsoMs(raw.confirmedAt);
  if(confirmedAtMs===null||confirmedAtMs>nowMs+MAX_CLOCK_SKEW_MS)return {ok:false,error:'Invalid confirmedAt'};
 }
 const entitlementBalances={};
 if(raw.entitlementBalances!==undefined){
  if(!raw.entitlementBalances||typeof raw.entitlementBalances!=='object'||Array.isArray(raw.entitlementBalances)){
   return {ok:false,error:'Invalid entitlementBalances'};
  }
  for(const [id,amount] of Object.entries(raw.entitlementBalances)){
   if(!SAFE_ID.test(id)||!isNonNegativeInt(amount))return {ok:false,error:'Invalid entitlement balance entry'};
   entitlementBalances[id]=amount;
  }
 }
 const validateIdList=list=>{
  if(list===undefined)return [];
  if(!Array.isArray(list))return null;
  const out=[];
  for(const item of list){
   if(typeof item!=='string'||!SAFE_ID.test(item))return null;
   out.push(item);
  }
  return dedupeBy(out,x=>x);
 };
 const confirmedUnusedEntitlementIds=validateIdList(raw.confirmedUnusedEntitlementIds);
 const confirmedRedeemedEntitlementIds=validateIdList(raw.confirmedRedeemedEntitlementIds);
 if(!confirmedUnusedEntitlementIds||!confirmedRedeemedEntitlementIds){
  return {ok:false,error:'Invalid entitlement confirmation list'};
 }
 for(const id of confirmedUnusedEntitlementIds){
  if(confirmedRedeemedEntitlementIds.includes(id)){
   return {ok:false,error:'Conflicting manual confirmation for entitlement'};
  }
 }
 return {
  ok:true,
  value:Object.freeze({
   confirmationId:raw.confirmationId,
   confirmedAt:new Date(confirmedAtMs).toISOString(),
   uberCashBalanceCents:raw.uberCashBalanceCents,
   expiringCreditCents,
   expiresAt,
   currency,
   entitlementBalances:Object.freeze(entitlementBalances),
   confirmedUnusedEntitlementIds:Object.freeze(confirmedUnusedEntitlementIds),
   confirmedRedeemedEntitlementIds:Object.freeze(confirmedRedeemedEntitlementIds)
  })
 };
}

function matchesEntitlementScope(entry,entitlement){
 if(entry.currency!==entitlement.currency)return false;
 if(entry.entitlementId&&entry.entitlementId!==entitlement.id)return false;
 if(entitlement.cardSlotId&&entry.cardSlotId&&entry.cardSlotId!==entitlement.cardSlotId)return false;
 const ts=entry.occurredAtMs??entry.postedAtMs;
 return ts>=entitlement.periodStartMs&&ts<=entitlement.expiresAtMs;
}

function productMatchesBenefit(product,entitlement){
 if(entitlement.kind===BENEFIT_KINDS.MEMBERSHIP_CREDIT)return product==='uber_one';
 return product==='uber_rides'||product==='uber_eats';
}

export function createUberBenefitsAdapter({
 enabled=false,
 authorize,
 accountClient=null,
 receiptSource=null,
 statementSource=null,
 manualConfirmations=null,
 freshnessWindowMs=DEFAULT_FRESHNESS_MS,
 timeoutMs=DEFAULT_TIMEOUT_MS,
 now=()=>Date.now()
}={}){
 if(typeof enabled!=='boolean')throw Error('Invalid Uber benefits configuration');
 if(!enabled){
  const disabled=Object.freeze({ok:false,status:'disabled',code:'adapter_disabled',error:'Uber benefits adapter is disabled'});
  return Object.freeze({
   enabled:false,
   capabilities:UBER_CAPABILITIES,
   async inspectCapabilities(){return disabled;},
   async reconcile(){return disabled;},
   async recordManualConfirmation(){return disabled;}
  });
 }
 if(typeof authorize!=='function'||typeof now!=='function')throw Error('Invalid Uber benefits configuration');
 if(!isPositiveInt(freshnessWindowMs)||!isPositiveInt(timeoutMs)||timeoutMs>MAX_TIMEOUT_MS){
  throw Error('Invalid Uber benefits configuration');
 }
 if(accountClient!==null&&typeof accountClient!=='object')throw Error('Invalid Uber benefits configuration');
 if(receiptSource!==null&&typeof receiptSource.listReceipts!=='function')throw Error('Invalid Uber benefits configuration');
 if(statementSource!==null&&typeof statementSource.listTransactions!=='function')throw Error('Invalid Uber benefits configuration');
 if(manualConfirmations!==null&&typeof manualConfirmations.getLatest!=='function')throw Error('Invalid Uber benefits configuration');

 const inFlightConfirmations=new Map();
 const recordedFingerprints=new Map();

 async function checkAuth(principal,scope){
  try{
   const decision=await authorize(principal,scope);
   if(!decision||decision.allowed!==true||typeof decision.ownerId!=='string'||!SAFE_ID.test(decision.ownerId)){
    return {ok:false,ownerId:null};
   }
   return {ok:true,ownerId:decision.ownerId};
  }catch{
   return {ok:false,ownerId:null};
  }
 }

 return Object.freeze({
  enabled:true,
  capabilities:UBER_CAPABILITIES,

  async inspectCapabilities(principal){
   const auth=await checkAuth(principal,'benefits:uber:read');
   if(!auth.ok){
    return Object.freeze({ok:false,code:'unauthorized',error:'Owner authorization required'});
   }
   const hasSupportedDirectClient=!!(accountClient&&(typeof accountClient.getWalletSnapshot==='function'||typeof accountClient.getOrderHistory==='function'));
   return deepFreeze({
    ok:true,
    capabilities:UBER_CAPABILITIES,
    directApiConfigured:hasSupportedDirectClient,
    fallbacksConfigured:{
     emailReceipts:!!receiptSource,
     statementSync:!!statementSource,
     manualConfirmation:!!manualConfirmations
    },
    prohibitedMethods:['credential_scraping','session_cookie_replay','private_mobile_api']
   });
  },

  async recordManualConfirmation(principal,payload){
   const auth=await checkAuth(principal,'benefits:uber:manual_confirm');
   if(!auth.ok){
    return Object.freeze({ok:false,code:'unauthorized',error:'Owner authorization required'});
   }
   if(!manualConfirmations||typeof manualConfirmations.record!=='function'){
    return Object.freeze({ok:false,code:'manual_store_unavailable',error:'Manual confirmation storage is not configured'});
   }
   const nowMs=now();
   if(!Number.isSafeInteger(nowMs))return Object.freeze({ok:false,code:'invalid_clock',error:'Invalid clock'});
   const parsed=validateManualPayload(payload,nowMs);
   if(!parsed.ok)return Object.freeze({ok:false,code:'invalid_input',error:parsed.error});

   const key=`${auth.ownerId}:${parsed.value.confirmationId}`;
   const fingerprint=stableManualFingerprint(parsed.value);
   const prior=recordedFingerprints.get(key);
   if(prior){
    if(prior.fingerprint!==fingerprint){
     return Object.freeze({ok:false,code:'idempotency_conflict',error:'Confirmation ID already used with different values'});
    }
    return deepFreeze({ok:true,idempotentReplay:true,confirmation:prior.confirmation});
   }
   const pending=inFlightConfirmations.get(key);
   if(pending){
    if(pending.fingerprint!==fingerprint){
     return Object.freeze({ok:false,code:'idempotency_conflict',error:'Concurrent confirmation ID conflict'});
    }
    return pending.promise;
   }

   const recordPromise=(async()=>{
    try{
     const stored=await runWithTimeout(
      signal=>manualConfirmations.record({ownerId:auth.ownerId,confirmation:parsed.value,signal}),
      timeoutMs
     );
     const confirmation=stored&&typeof stored==='object'?{...parsed.value,...stored,confirmationId:parsed.value.confirmationId}:parsed.value;
     recordedFingerprints.set(key,{fingerprint,confirmation});
     return deepFreeze({ok:true,idempotentReplay:false,confirmation});
    }catch(error){
     return Object.freeze({ok:false,code:safeErrorCode(error),error:'Unable to record manual balance confirmation'});
    }finally{
     inFlightConfirmations.delete(key);
    }
   })();
   inFlightConfirmations.set(key,{fingerprint,promise:recordPromise});
   return recordPromise;
  },

  async reconcile(principal,{entitlements=[],statementSync=null}={}){
   const auth=await checkAuth(principal,'benefits:uber:read');
   if(!auth.ok){
    return Object.freeze({ok:false,code:'unauthorized',error:'Owner authorization required'});
   }
   const nowMs=now();
   if(!Number.isSafeInteger(nowMs)){
    return Object.freeze({ok:false,code:'invalid_clock',error:'Invalid clock'});
   }
   if(!Array.isArray(entitlements)){
    return Object.freeze({ok:false,code:'invalid_input',error:'Entitlements must be an array'});
   }
   let normalizedEntitlements;
   try{
    normalizedEntitlements=dedupeBy(entitlements.map(normalizeEntitlement),e=>e.id)
     .sort((a,b)=>a.expiresAtMs-b.expiresAtMs||a.id.localeCompare(b.id));
   }catch(error){
    return Object.freeze({ok:false,code:'invalid_input',error:error.message});
   }

   const windowSince=normalizedEntitlements.length
    ?new Date(Math.min(...normalizedEntitlements.map(e=>e.periodStartMs))).toISOString()
    :new Date(nowMs-31*DAY_MS).toISOString();
   const windowUntil=normalizedEntitlements.length
    ?new Date(Math.max(...normalizedEntitlements.map(e=>e.expiresAtMs),nowMs)).toISOString()
    :new Date(nowMs).toISOString();

   const [directResult,receiptResult,statementResult,manualResult]=await Promise.all([
    (async()=>{
     if(!accountClient){
      return {status:'unsupported',reason:'no_public_consumer_api',wallet:null,orders:[],membership:null,freshness:Object.freeze({state:'unsupported',observedAt:null,ageMs:null})};
     }
     try{
      const [wallet,history,membership]=await Promise.all([
       typeof accountClient.getWalletSnapshot==='function'
        ?runWithTimeout(signal=>accountClient.getWalletSnapshot({ownerId:auth.ownerId,signal}),timeoutMs)
        :Promise.resolve({supported:false,reason:'no_public_consumer_api'}),
       typeof accountClient.getOrderHistory==='function'
        ?runWithTimeout(signal=>accountClient.getOrderHistory({ownerId:auth.ownerId,since:windowSince,until:windowUntil,signal}),timeoutMs)
        :Promise.resolve({supported:false,reason:'no_public_consumer_api'}),
       typeof accountClient.getMembershipStatus==='function'
        ?runWithTimeout(signal=>accountClient.getMembershipStatus({ownerId:auth.ownerId,signal}),timeoutMs)
        :Promise.resolve({supported:false,reason:'no_public_consumer_api'})
      ]);
      const walletSupported=wallet?.supported===true;
      const historySupported=history?.supported===true;
      const membershipSupported=membership?.supported===true;
      if(!walletSupported&&!historySupported&&!membershipSupported){
       const reason=typeof wallet?.reason==='string'?wallet.reason:'no_public_consumer_api';
       return {status:'unsupported',reason,wallet:null,orders:[],membership:null,freshness:Object.freeze({state:'unsupported',observedAt:null,ageMs:null})};
      }
      const observedAt=wallet?.fetchedAt??history?.fetchedAt??membership?.fetchedAt??null;
      const freshness=evaluateFreshness(observedAt,nowMs,freshnessWindowMs);
      const orders=historySupported&&Array.isArray(history.orders)
       ?dedupeActivities(history.orders.map(o=>normalizeActivityRecord(o,'supported_api')).filter(Boolean))
       :[];
      return {
       status:'supported',
       reason:null,
       wallet:walletSupported?wallet:null,
       orders,
       membership:membershipSupported?membership:null,
       freshness
      };
     }catch(error){
      return {status:'error',reason:safeErrorCode(error),wallet:null,orders:[],membership:null,freshness:Object.freeze({state:'error',observedAt:null,ageMs:null})};
     }
    })(),
    (async()=>{
     if(!receiptSource){
      return {status:'unavailable',reason:'receipt_source_not_configured',complete:false,receipts:[],freshness:Object.freeze({state:'unavailable',observedAt:null,ageMs:null})};
     }
     try{
      const data=await runWithTimeout(signal=>receiptSource.listReceipts({ownerId:auth.ownerId,since:windowSince,until:windowUntil,signal}),timeoutMs);
      if(!data||typeof data!=='object'){
       return {status:'error',reason:'invalid_receipt_payload',complete:false,receipts:[],freshness:Object.freeze({state:'error',observedAt:null,ageMs:null})};
      }
      const freshness=evaluateFreshness(data.syncedAt,nowMs,freshnessWindowMs);
      const receipts=Array.isArray(data.receipts)
       ?dedupeActivities(data.receipts.map(r=>normalizeActivityRecord(r,'email_receipt')).filter(Boolean))
       :[];
      return {status:'ok',reason:null,complete:data.complete===true,receipts,freshness};
     }catch(error){
      return {status:'error',reason:safeErrorCode(error),complete:false,receipts:[],freshness:Object.freeze({state:'error',observedAt:null,ageMs:null})};
     }
    })(),
    (async()=>{
     if(statementSync&&typeof statementSync==='object'){
      const freshness=evaluateFreshness(statementSync.syncedAt,nowMs,freshnessWindowMs);
      const charges=Array.isArray(statementSync.charges)
       ?dedupeBy(statementSync.charges.map(c=>normalizeStatementEntry(c,'charge')).filter(Boolean),c=>c.dedupeKey)
       :[];
      const statementCredits=Array.isArray(statementSync.statementCredits)
       ?dedupeBy(statementSync.statementCredits.map(c=>normalizeStatementEntry(c,'statement_credit')).filter(Boolean),c=>c.dedupeKey)
       :[];
      return {status:'ok',reason:null,complete:statementSync.complete===true,charges,statementCredits,freshness};
     }
     if(!statementSource){
      return {status:'unavailable',reason:'statement_source_not_configured',complete:false,charges:[],statementCredits:[],freshness:Object.freeze({state:'unavailable',observedAt:null,ageMs:null})};
     }
     try{
      const data=await runWithTimeout(signal=>statementSource.listTransactions({ownerId:auth.ownerId,since:windowSince,until:windowUntil,signal}),timeoutMs);
      if(!data||typeof data!=='object'){
       return {status:'error',reason:'invalid_statement_payload',complete:false,charges:[],statementCredits:[],freshness:Object.freeze({state:'error',observedAt:null,ageMs:null})};
      }
      const freshness=evaluateFreshness(data.syncedAt,nowMs,freshnessWindowMs);
      const charges=Array.isArray(data.charges)
       ?dedupeBy(data.charges.map(c=>normalizeStatementEntry(c,'charge')).filter(Boolean),c=>c.dedupeKey)
       :[];
      const statementCredits=Array.isArray(data.statementCredits)
       ?dedupeBy(data.statementCredits.map(c=>normalizeStatementEntry(c,'statement_credit')).filter(Boolean),c=>c.dedupeKey)
       :[];
      return {status:'ok',reason:null,complete:data.complete===true,charges,statementCredits,freshness};
     }catch(error){
      return {status:'error',reason:safeErrorCode(error),complete:false,charges:[],statementCredits:[],freshness:Object.freeze({state:'error',observedAt:null,ageMs:null})};
     }
    })(),
    (async()=>{
     if(!manualConfirmations){
      return {status:'unavailable',reason:'manual_confirmation_not_configured',snapshot:null,freshness:Object.freeze({state:'unavailable',observedAt:null,ageMs:null})};
     }
     try{
      const snapshot=await runWithTimeout(signal=>manualConfirmations.getLatest({ownerId:auth.ownerId,signal}),timeoutMs);
      if(!snapshot)return {status:'unavailable',reason:'no_manual_confirmation',snapshot:null,freshness:Object.freeze({state:'unavailable',observedAt:null,ageMs:null})};
      const freshness=evaluateFreshness(snapshot.confirmedAt,nowMs,freshnessWindowMs);
      return {status:'ok',reason:null,snapshot,freshness};
     }catch(error){
      return {status:'error',reason:safeErrorCode(error),snapshot:null,freshness:Object.freeze({state:'error',observedAt:null,ageMs:null})};
     }
    })()
   ]);

   const sourceFreshness=Object.freeze({
    directApi:directResult.freshness,
    emailReceipts:receiptResult.freshness,
    statementSync:statementResult.freshness,
    manualConfirmation:manualResult.freshness
   });

   const allActivities=dedupeActivities([...directResult.orders,...receiptResult.receipts])
    .sort((a,b)=>a.occurredAtMs-b.occurredAtMs||a.id.localeCompare(b.id));

   const remainingUberCashByActivity=new Map();
   for(const act of allActivities){
    if(act.reconcilesUberCash)remainingUberCashByActivity.set(act.id,act.uberCashCents);
   }
   const remainingStatementCreditByEntry=new Map();
   for(const credit of statementResult.statementCredits){
    remainingStatementCreditByEntry.set(credit.id,credit.amountCents);
   }

   const directWalletFresh=directResult.wallet&&directResult.freshness.state==='fresh';
   const directWalletObservedMs=directWalletFresh?parseIsoMs(directResult.wallet.fetchedAt):null;
   let directPooledExpiringCents=0;
   const directExpiringById=new Map();
   if(directWalletFresh){
    if(Array.isArray(directResult.wallet.expiringCredits)){
     for(const item of directResult.wallet.expiringCredits){
      if(!item||!isNonNegativeInt(item.amountCents))continue;
      if(typeof item.entitlementId==='string'&&SAFE_ID.test(item.entitlementId)){
       directExpiringById.set(item.entitlementId,(directExpiringById.get(item.entitlementId)||0)+item.amountCents);
      }else{
       directPooledExpiringCents+=item.amountCents;
      }
     }
    }else if(isNonNegativeInt(directResult.wallet.uberCashBalanceCents)){
     directPooledExpiringCents=directResult.wallet.uberCashBalanceCents;
    }
   }

   const manualFresh=manualResult.snapshot&&manualResult.freshness.state==='fresh';
   const manualObservedMs=manualFresh?parseIsoMs(manualResult.snapshot.confirmedAt):null;
   const manualUnusedSet=new Set(Array.isArray(manualResult.snapshot?.confirmedUnusedEntitlementIds)?manualResult.snapshot.confirmedUnusedEntitlementIds:[]);
   const manualRedeemedSet=new Set(Array.isArray(manualResult.snapshot?.confirmedRedeemedEntitlementIds)?manualResult.snapshot.confirmedRedeemedEntitlementIds:[]);
   const manualBalances=manualResult.snapshot?.entitlementBalances&&typeof manualResult.snapshot.entitlementBalances==='object'
    ?manualResult.snapshot.entitlementBalances
    :{};
   let manualPooledExpiringCents=manualFresh&&isNonNegativeInt(manualResult.snapshot.expiringCreditCents)
    ?manualResult.snapshot.expiringCreditCents
    :0;

   // Track post-snapshot pooled Uber Cash spend so newer receipts supersede earlier balances.
   if(manualFresh&&manualObservedMs!==null){
    let postManualPool=0;
    for(const act of allActivities){
     if(act.reconcilesUberCash&&act.occurredAtMs>manualObservedMs)postManualPool+=act.uberCashCents;
    }
    manualPooledExpiringCents=Math.max(0,manualPooledExpiringCents-postManualPool);
   }
   if(directWalletFresh&&directWalletObservedMs!==null){
    let postDirectPool=0;
    for(const act of allActivities){
     if(act.reconcilesUberCash&&act.occurredAtMs>directWalletObservedMs)postDirectPool+=act.uberCashCents;
    }
    directPooledExpiringCents=Math.max(0,directPooledExpiringCents-postDirectPool);
   }

   const results=[];
   for(const ent of normalizedEntitlements){
    const reasons=[];
    const evidence=[];
    const expired=nowMs>=ent.expiresAtMs;
    const daysUntilExpiry=expired?0:Math.ceil((ent.expiresAtMs-nowMs)/DAY_MS);
    if(directResult.status==='unsupported')reasons.push('direct_api_unsupported');
    else if(directResult.status==='error')reasons.push(`direct_api_${directResult.reason}`);
    if(receiptResult.status==='error')reasons.push(`receipt_source_${receiptResult.reason}`);
    if(statementResult.status==='error')reasons.push(`statement_source_${statementResult.reason}`);
    if(manualResult.status==='error')reasons.push(`manual_source_${manualResult.reason}`);

    let redeemedCents=0;
    let uberCashRedeemedCents=0;
    let statementCreditRedeemedCents=0;
    let pendingChargeCents=0;
    let fullyWalletFundedOrders=0;
    let partiallyWalletFundedOrders=0;
    let cardFundedOrders=0;

    if(ent.settlementKind==='uber_cash_credit'){
     const eligible=allActivities.filter(a=>a.reconcilesUberCash&&productMatchesBenefit(a.product,ent)&&matchesEntitlementScope(a,ent));
     const ordered=[
      ...eligible.filter(a=>a.entitlementId===ent.id),
      ...eligible.filter(a=>a.entitlementId===null)
     ];
     let appliedAfterDirect=0;
     let appliedAfterManual=0;
     for(const act of ordered){
      if(redeemedCents>=ent.amountCents)break;
      const available=remainingUberCashByActivity.get(act.id)||0;
      if(available<=0)continue;
      const applied=Math.min(available,ent.amountCents-redeemedCents);
      remainingUberCashByActivity.set(act.id,available-applied);
      redeemedCents+=applied;
      uberCashRedeemedCents+=applied;
      if(directWalletObservedMs!==null&&act.occurredAtMs>directWalletObservedMs)appliedAfterDirect+=applied;
      if(manualObservedMs!==null&&act.occurredAtMs>manualObservedMs)appliedAfterManual+=applied;
      if(act.fundingType===FUNDING_TYPES.FULLY_WALLET_FUNDED){
       fullyWalletFundedOrders++;
       if(!reasons.includes('fully_wallet_funded_receipt'))reasons.push('fully_wallet_funded_receipt');
      }else if(act.fundingType===FUNDING_TYPES.PARTIALLY_WALLET_FUNDED){
       partiallyWalletFundedOrders++;
      }
      evidence.push(Object.freeze({
       source:act.source,
       referenceId:act.id,
       occurredAt:act.occurredAt,
       amountCents:applied,
       fundingType:act.fundingType,
       cardChargedCents:act.cardChargedCents
      }));
     }

     const remainingCents=ent.amountCents-redeemedCents;
     let status=BENEFIT_STATUSES.UNVERIFIED;

     if(remainingCents===0){
      status=BENEFIT_STATUSES.VERIFIED_REDEEMED;
      reasons.push('uber_cash_spend_verified');
     }else if(directWalletFresh){
      const explicitDirect=directExpiringById.has(ent.id)?directExpiringById.get(ent.id):null;
      if(explicitDirect!==null){
       const adjusted=Math.max(0,Math.min(ent.amountCents,explicitDirect)-appliedAfterDirect);
       if(adjusted===0){
        if(!expired){
         status=BENEFIT_STATUSES.VERIFIED_REDEEMED;
         redeemedCents=ent.amountCents;
         uberCashRedeemedCents=ent.amountCents;
         reasons.push('direct_wallet_balance_zero');
        }else{
         status=BENEFIT_STATUSES.UNVERIFIED;
         reasons.push('expired_zero_balance_ambiguous');
        }
       }else{
        status=BENEFIT_STATUSES.VERIFIED_UNUSED;
        if(adjusted<remainingCents){
         redeemedCents=ent.amountCents-adjusted;
         uberCashRedeemedCents=redeemedCents;
        }
        reasons.push('direct_wallet_balance_verified');
       }
       evidence.push(Object.freeze({source:'supported_api',referenceId:'wallet_snapshot',occurredAt:directResult.freshness.observedAt,amountCents:adjusted}));
      }else if(directPooledExpiringCents>=remainingCents){
       directPooledExpiringCents-=remainingCents;
       status=BENEFIT_STATUSES.VERIFIED_UNUSED;
       reasons.push('direct_wallet_balance_verified');
       evidence.push(Object.freeze({source:'supported_api',referenceId:'wallet_snapshot',occurredAt:directResult.freshness.observedAt,amountCents:remainingCents}));
      }else{
       status=BENEFIT_STATUSES.UNVERIFIED;
       reasons.push('direct_wallet_pool_insufficient_to_confirm_unused');
      }
     }else if(manualFresh){
      if(manualRedeemedSet.has(ent.id)){
       status=BENEFIT_STATUSES.VERIFIED_REDEEMED;
       redeemedCents=ent.amountCents;
       uberCashRedeemedCents=ent.amountCents;
       reasons.push('manual_redemption_confirmed');
       evidence.push(Object.freeze({source:'manual_confirmation',referenceId:manualResult.snapshot.confirmationId??'manual_latest',occurredAt:manualResult.freshness.observedAt,amountCents:0}));
      }else if(Object.hasOwn(manualBalances,ent.id)&&isNonNegativeInt(manualBalances[ent.id])){
       const adjusted=Math.max(0,Math.min(ent.amountCents,manualBalances[ent.id])-appliedAfterManual);
       if(adjusted===0){
        if(!expired){
         status=BENEFIT_STATUSES.VERIFIED_REDEEMED;
         redeemedCents=ent.amountCents;
         uberCashRedeemedCents=ent.amountCents;
         reasons.push('manual_balance_zero_confirmed');
        }else{
         status=BENEFIT_STATUSES.UNVERIFIED;
         reasons.push('expired_zero_balance_ambiguous');
        }
       }else{
        status=BENEFIT_STATUSES.VERIFIED_UNUSED;
        if(adjusted<remainingCents){
         redeemedCents=ent.amountCents-adjusted;
         uberCashRedeemedCents=redeemedCents;
        }
        reasons.push('manual_balance_confirmed');
       }
       evidence.push(Object.freeze({source:'manual_confirmation',referenceId:manualResult.snapshot.confirmationId??'manual_latest',occurredAt:manualResult.freshness.observedAt,amountCents:adjusted}));
      }else if(manualUnusedSet.has(ent.id)){
       status=BENEFIT_STATUSES.VERIFIED_UNUSED;
       reasons.push('manual_unused_confirmed');
       evidence.push(Object.freeze({source:'manual_confirmation',referenceId:manualResult.snapshot.confirmationId??'manual_latest',occurredAt:manualResult.freshness.observedAt,amountCents:remainingCents}));
      }else if(manualPooledExpiringCents>=remainingCents){
       manualPooledExpiringCents-=remainingCents;
       status=BENEFIT_STATUSES.VERIFIED_UNUSED;
       reasons.push('manual_balance_confirmed');
       evidence.push(Object.freeze({source:'manual_confirmation',referenceId:manualResult.snapshot.confirmationId??'manual_latest',occurredAt:manualResult.freshness.observedAt,amountCents:remainingCents}));
      }else if(manualResult.snapshot.expiringCreditCents===0&&manualResult.snapshot.uberCashBalanceCents===0&&!expired){
       status=BENEFIT_STATUSES.VERIFIED_REDEEMED;
       redeemedCents=ent.amountCents;
       uberCashRedeemedCents=ent.amountCents;
       reasons.push('manual_balance_zero_confirmed');
       evidence.push(Object.freeze({source:'manual_confirmation',referenceId:manualResult.snapshot.confirmationId??'manual_latest',occurredAt:manualResult.freshness.observedAt,amountCents:0}));
      }else{
       status=BENEFIT_STATUSES.UNVERIFIED;
       reasons.push('manual_balance_ambiguous');
      }
     }else{
      if(manualResult.freshness.state==='stale')reasons.push('stale_manual_confirmation');
      if(directResult.freshness.state==='stale')reasons.push('stale_direct_api');
      if(receiptResult.freshness.state==='fresh'&&receiptResult.complete){
       status=BENEFIT_STATUSES.LIKELY_UNUSED;
       reasons.push('fresh_receipt_sync_no_full_redemption');
      }else{
       if(receiptResult.freshness.state==='stale')reasons.push('stale_receipt_sync');
       if(statementResult.status==='ok'){
        reasons.push('absent_card_charge_not_proof_of_unused');
       }else{
        reasons.push('insufficient_wallet_evidence');
       }
       status=BENEFIT_STATUSES.UNVERIFIED;
      }
     }

     const finalRemainingCents=Math.max(0,ent.amountCents-redeemedCents);
     results.push(Object.freeze({
      entitlementId:ent.id,
      kind:ent.kind,
      settlementKind:ent.settlementKind,
      label:ent.label,
      currency:ent.currency,
      periodStart:ent.periodStart,
      expiresAt:ent.expiresAt,
      expired,
      daysUntilExpiry,
      status,
      amountCents:ent.amountCents,
      redeemedCents,
      remainingCents:finalRemainingCents,
      pendingChargeCents:0,
      partialRedemption:redeemedCents>0&&finalRemainingCents>0,
      fundingBreakdown:Object.freeze({
       uberCashRedeemedCents,
       statementCreditRedeemedCents:0,
       fullyWalletFundedOrders,
       partiallyWalletFundedOrders,
       cardFundedOrders
      }),
      evidence:Object.freeze(evidence),
      reasons:Object.freeze(dedupeBy(reasons,r=>r)),
      manualFallbackRecommended:directResult.status!=='supported'&&(status===BENEFIT_STATUSES.UNVERIFIED||manualResult.freshness.state!=='fresh')
     }));
    }else{
     const eligibleCredits=statementResult.statementCredits
      .filter(c=>productMatchesBenefit(c.product,ent)&&matchesEntitlementScope(c,ent));
     const orderedCredits=[
      ...eligibleCredits.filter(c=>c.entitlementId===ent.id),
      ...eligibleCredits.filter(c=>c.entitlementId===null)
     ];
     for(const credit of orderedCredits){
      if(redeemedCents>=ent.amountCents)break;
      const available=remainingStatementCreditByEntry.get(credit.id)||0;
      if(available<=0)continue;
      const applied=Math.min(available,ent.amountCents-redeemedCents);
      remainingStatementCreditByEntry.set(credit.id,available-applied);
      redeemedCents+=applied;
      statementCreditRedeemedCents+=applied;
      evidence.push(Object.freeze({
       source:'statement_credit',
       referenceId:credit.id,
       occurredAt:credit.postedAt,
       amountCents:applied,
       fundingType:FUNDING_TYPES.CARD_FUNDED
      }));
     }

     const matchingStatementCharges=statementResult.charges
      .filter(c=>productMatchesBenefit(c.product,ent)&&matchesEntitlementScope(c,ent));
     const matchingReceiptCharges=allActivities
      .filter(a=>a.reconcilesStatementCredit&&productMatchesBenefit(a.product,ent)&&matchesEntitlementScope(a,ent));
     cardFundedOrders=matchingStatementCharges.length+matchingReceiptCharges.filter(a=>a.fundingType===FUNDING_TYPES.CARD_FUNDED).length;
     partiallyWalletFundedOrders=matchingReceiptCharges.filter(a=>a.fundingType===FUNDING_TYPES.PARTIALLY_WALLET_FUNDED).length;

     const totalQualifyingChargeCents=Math.max(
      matchingStatementCharges.reduce((s,c)=>s+c.amountCents,0),
      matchingReceiptCharges.reduce((s,a)=>s+a.cardChargedCents,0)
     );
     if(totalQualifyingChargeCents>statementCreditRedeemedCents){
      pendingChargeCents=Math.min(ent.amountCents-statementCreditRedeemedCents,totalQualifyingChargeCents-statementCreditRedeemedCents);
     }

     const remainingCents=ent.amountCents-redeemedCents;
     let status=BENEFIT_STATUSES.UNVERIFIED;

     if(remainingCents===0){
      status=BENEFIT_STATUSES.VERIFIED_REDEEMED;
      reasons.push('statement_credit_posted');
     }else if(ent.kind===BENEFIT_KINDS.MEMBERSHIP_CREDIT&&directResult.membership&&directResult.freshness.state==='fresh'&&directResult.membership.active===true&&directResult.membership.fundedBy==='statement_credit'&&isPositiveInt(directResult.membership.billedAmountCents)){
      status=BENEFIT_STATUSES.UNVERIFIED;
      pendingChargeCents=Math.max(pendingChargeCents,Math.min(remainingCents,directResult.membership.billedAmountCents));
      reasons.push('membership_billed_credit_pending');
      evidence.push(Object.freeze({source:'supported_api',referenceId:'membership_status',occurredAt:directResult.freshness.observedAt,amountCents:pendingChargeCents}));
     }else if(pendingChargeCents>0){
      status=BENEFIT_STATUSES.UNVERIFIED;
      reasons.push('charge_posted_credit_pending');
      for(const ch of matchingStatementCharges){
       evidence.push(Object.freeze({source:'statement_charge',referenceId:ch.id,occurredAt:ch.postedAt,amountCents:ch.amountCents,fundingType:FUNDING_TYPES.CARD_FUNDED}));
      }
     }else if(manualFresh&&manualRedeemedSet.has(ent.id)){
      status=BENEFIT_STATUSES.VERIFIED_REDEEMED;
      redeemedCents=ent.amountCents;
      statementCreditRedeemedCents=ent.amountCents;
      reasons.push('manual_redemption_confirmed');
      evidence.push(Object.freeze({source:'manual_confirmation',referenceId:manualResult.snapshot.confirmationId??'manual_latest',occurredAt:manualResult.freshness.observedAt,amountCents:ent.amountCents}));
     }else if(manualFresh&&(manualUnusedSet.has(ent.id)||(Object.hasOwn(manualBalances,ent.id)&&manualBalances[ent.id]>0))){
      status=BENEFIT_STATUSES.VERIFIED_UNUSED;
      reasons.push('manual_unused_confirmed');
      evidence.push(Object.freeze({source:'manual_confirmation',referenceId:manualResult.snapshot.confirmationId??'manual_latest',occurredAt:manualResult.freshness.observedAt,amountCents:remainingCents}));
     }else if(statementResult.freshness.state==='fresh'&&statementResult.complete&&receiptResult.freshness.state==='fresh'&&receiptResult.complete){
      status=BENEFIT_STATUSES.LIKELY_UNUSED;
      reasons.push('corroborated_fresh_statement_and_receipts_no_charge');
     }else{
      if(manualResult.freshness.state==='stale')reasons.push('stale_manual_confirmation');
      if(statementResult.freshness.state==='stale')reasons.push('stale_statement_sync');
      if(receiptResult.freshness.state==='stale')reasons.push('stale_receipt_sync');
      if(statementResult.status==='ok'){
       reasons.push('absent_card_charge_not_proof_of_unused');
      }else{
       reasons.push('insufficient_statement_evidence');
      }
      status=BENEFIT_STATUSES.UNVERIFIED;
     }

     const finalRemainingCents=Math.max(0,ent.amountCents-redeemedCents);
     results.push(Object.freeze({
      entitlementId:ent.id,
      kind:ent.kind,
      settlementKind:ent.settlementKind,
      label:ent.label,
      currency:ent.currency,
      periodStart:ent.periodStart,
      expiresAt:ent.expiresAt,
      expired,
      daysUntilExpiry,
      status,
      amountCents:ent.amountCents,
      redeemedCents,
      remainingCents:finalRemainingCents,
      pendingChargeCents,
      partialRedemption:redeemedCents>0&&finalRemainingCents>0,
      fundingBreakdown:Object.freeze({
       uberCashRedeemedCents:0,
       statementCreditRedeemedCents,
       fullyWalletFundedOrders:0,
       partiallyWalletFundedOrders,
       cardFundedOrders
      }),
      evidence:Object.freeze(evidence),
      reasons:Object.freeze(dedupeBy(reasons,r=>r)),
      manualFallbackRecommended:status===BENEFIT_STATUSES.UNVERIFIED&&(manualResult.freshness.state!=='fresh')
     }));
    }
   }

   const summary=Object.freeze({
    totalEntitlements:results.length,
    verifiedRedeemed:results.filter(r=>r.status===BENEFIT_STATUSES.VERIFIED_REDEEMED).length,
    verifiedUnused:results.filter(r=>r.status===BENEFIT_STATUSES.VERIFIED_UNUSED).length,
    likelyUnused:results.filter(r=>r.status===BENEFIT_STATUSES.LIKELY_UNUSED).length,
    unverified:results.filter(r=>r.status===BENEFIT_STATUSES.UNVERIFIED).length,
    totalRemainingCents:results.reduce((s,r)=>s+r.remainingCents,0),
    totalRedeemedCents:results.reduce((s,r)=>s+r.redeemedCents,0)
   });

   return deepFreeze({
    ok:true,
    evaluatedAt:new Date(nowMs).toISOString(),
    directApiStatus:directResult.status,
    fallbackMode:directResult.status==='supported'?'supported_api_with_fallback':'receipts_and_manual',
    capabilities:UBER_CAPABILITIES,
    sourceFreshness,
    summary,
    entitlements:results
   });
  }
 });
}

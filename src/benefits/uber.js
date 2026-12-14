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
 PROMO_OR_ZERO: 'promo_or_zero',
 UNVERIFIED_FUNDING: 'unverified_funding'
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
const STATEMENT_CREDIT_POST_LAG_MS = 45 * DAY_MS;
const UNAVAILABLE_FRESHNESS = Object.freeze({ state: 'unavailable', observedAt: null, ageMs: null });
const UNSUPPORTED_FRESHNESS = Object.freeze({ state: 'unsupported', observedAt: null, ageMs: null });
const ERROR_FRESHNESS = Object.freeze({ state: 'error', observedAt: null, ageMs: null });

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
 if(record.type==='credit_grant')throw Error('Credit grants are not spending orders');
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
 const accountedCents=uberCashCents+cardChargedCents+promoCents;
 let fundingType;
 if(totalCents>0&&accountedCents<totalCents)fundingType=FUNDING_TYPES.UNVERIFIED_FUNDING;
 else if(uberCashCents>0&&cardChargedCents===0)fundingType=FUNDING_TYPES.FULLY_WALLET_FUNDED;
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
  cardChargeExpected:fundingType===FUNDING_TYPES.UNVERIFIED_FUNDING?(cardChargedCents>0?true:null):cardChargedCents>0,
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

function normalizeActivityRecord(raw,source,maxAllowedMs){
 if(!raw||typeof raw!=='object'||Array.isArray(raw))return {status:'invalid'};
 const type=raw.type??(raw.product==='uber_eats'?'eats_order':raw.product==='uber_one'?'membership_charge':'ride');
 if(!VALID_RECEIPT_TYPES.has(type))return {status:'invalid'};
 if(type==='credit_grant')return {status:'excluded'};
 const rawId=typeof raw.id==='string'&&SAFE_ID.test(raw.id)?raw.id
  :(typeof raw.sourceReceiptId==='string'&&SAFE_ID.test(raw.sourceReceiptId)?raw.sourceReceiptId:null);
 const accountId=typeof raw.accountId==='string'&&SAFE_ID.test(raw.accountId)?raw.accountId:null;
 const entitlementId=typeof raw.entitlementId==='string'&&SAFE_ID.test(raw.entitlementId)?raw.entitlementId:null;
 const cardSlotId=typeof raw.cardSlotId==='string'&&SAFE_ID.test(raw.cardSlotId)?raw.cardSlotId:null;
 const terminal=raw.refunded===true||raw.status==='cancelled'||raw.status==='refunded';
 const occurredAtMs=parseIsoMs(raw.occurredAt);
 if(occurredAtMs!==null&&occurredAtMs>maxAllowedMs)return {status:'invalid'};
 let funding=null;
 if(occurredAtMs!==null){
  try{
   funding=classifyOrderFunding({...raw,type});
  }catch{
   funding=null;
  }
 }
 if(!funding){
  if(terminal&&rawId){
   return {
    status:'ok',
    value:Object.freeze({id:rawId,rawId,semanticKey:null,source,type,terminal:true,accountId,entitlementId,cardSlotId})
   };
  }
  return {status:'invalid'};
 }
 const semanticKey=`${funding.product}:${occurredAtMs}:${funding.totalCents}:${funding.uberCashCents}:${funding.cardChargedCents}:${funding.currency}`;
 return {
  status:'ok',
  value:Object.freeze({
   id:rawId??`${semanticKey}:${accountId??''}:${cardSlotId??''}:${entitlementId??''}`,
   rawId,
   semanticKey,
   source,
   type,
   terminal,
   occurredAt:new Date(occurredAtMs).toISOString(),
   occurredAtMs,
   accountId,
   entitlementId,
   cardSlotId,
   ...funding
  })
 };
}

function parseActivityList(list,source,maxAllowedMs){
 const items=[];
 let hasInvalid=false;
 for(const raw of list){
  const parsed=normalizeActivityRecord(raw,source,maxAllowedMs);
  if(parsed.status==='ok')items.push(parsed.value);
  else if(parsed.status==='invalid')hasInvalid=true;
 }
 return {items,hasInvalid};
}

function identitiesCompatible(a,b){
 if(a.accountId&&b.accountId&&a.accountId!==b.accountId)return false;
 if(a.cardSlotId&&b.cardSlotId&&a.cardSlotId!==b.cardSlotId)return false;
 if(a.entitlementId&&b.entitlementId&&a.entitlementId!==b.entitlementId)return false;
 return true;
}

function sameSourceIdMatch(a,b){
 return a.source===b.source&&a.rawId!==null&&a.rawId===b.rawId&&identitiesCompatible(a,b);
}

function canMatchSemantically(a,b){
 if(!a.semanticKey||a.semanticKey!==b.semanticKey)return false;
 if(!identitiesCompatible(a,b))return false;
 return !(a.source===b.source&&a.rawId&&b.rawId&&a.rawId!==b.rawId);
}

function canonicalizeActivityGroup(items){
 const canonical=[];
 for(const item of items){
  // 1. Same-source rawId match scoped by compatible identity (deduplicates retries).
  let matchIdx=canonical.findIndex(entry=>entry.members.some(m=>sameSourceIdMatch(m,item)));
  // 2. Cross-source 1-to-1 semantic match (or ID-less same-source duplicate).
  if(matchIdx===-1&&item.semanticKey){
   matchIdx=canonical.findIndex(entry=>
    (!entry.matchedSources.has(item.source)||!item.rawId)&&
    canMatchSemantically(entry.record,item)
   );
  }
  if(matchIdx!==-1){
   const entry=canonical[matchIdx];
   entry.members.push({source:item.source,rawId:item.rawId,accountId:item.accountId,cardSlotId:item.cardSlotId,entitlementId:item.entitlementId});
   entry.matchedSources.add(item.source);
   // Preserve compatible identifiers supplied by either source.
   entry.record={
    ...entry.record,
    accountId:entry.record.accountId??item.accountId,
    cardSlotId:entry.record.cardSlotId??item.cardSlotId,
    entitlementId:entry.record.entitlementId??item.entitlementId
   };
   continue;
  }
  canonical.push({
   record:{...item},
   members:[{source:item.source,rawId:item.rawId,accountId:item.accountId,cardSlotId:item.cardSlotId,entitlementId:item.entitlementId}],
   matchedSources:new Set([item.source])
  });
 }
 return canonical;
}

function resolveActivities(items){
 const activeCanonical=canonicalizeActivityGroup(items.filter(i=>!i.terminal));
 const terminalCanonical=canonicalizeActivityGroup(items.filter(i=>i.terminal));
 const cancelled=new Set();

 // Match each canonical terminal update 1-to-1 against an uncancelled canonical order.
 for(const term of terminalCanonical){
  let targetIdx=activeCanonical.findIndex((order,idx)=>
   !cancelled.has(idx)&&
   order.members.some(om=>term.members.some(tm=>sameSourceIdMatch(om,tm)))
  );
  if(targetIdx===-1&&term.record.semanticKey){
   targetIdx=activeCanonical.findIndex((order,idx)=>
    !cancelled.has(idx)&&
    canMatchSemantically(term.record,order.record)
   );
  }
  if(targetIdx!==-1)cancelled.add(targetIdx);
 }

 const out=[];
 for(let i=0;i<activeCanonical.length;i++){
  if(!cancelled.has(i))out.push(Object.freeze(activeCanonical[i].record));
 }
 return out;
}

function normalizeStatementEntry(raw,kind,maxAllowedMs){
 if(!raw||typeof raw!=='object'||Array.isArray(raw))return {status:'invalid'};
 const rawId=typeof raw.id==='string'&&SAFE_ID.test(raw.id)?raw.id:null;
 const accountId=typeof raw.accountId==='string'&&SAFE_ID.test(raw.accountId)?raw.accountId:null;
 const cardSlotId=typeof raw.cardSlotId==='string'&&SAFE_ID.test(raw.cardSlotId)?raw.cardSlotId:null;
 const entitlementId=typeof raw.entitlementId==='string'&&SAFE_ID.test(raw.entitlementId)?raw.entitlementId:null;
 const terminal=raw.reversed===true||raw.status==='reversed'||raw.status==='pending_cancelled';
 if(!terminal&&(raw.pending===true||raw.status==='pending'))return {status:'excluded'};
 const postedAtMs=parseIsoMs(raw.postedAt??raw.occurredAt);
 if(postedAtMs!==null&&postedAtMs>maxAllowedMs)return {status:'invalid'};
 const currency=raw.currency??'USD';
 let product=null;
 let merchantExcluded=false;
 if(raw.product!==undefined&&raw.product!==null){
  if(typeof raw.product==='string'&&VALID_PRODUCTS.has(raw.product))product=raw.product;
 }else if(typeof raw.merchant==='string'&&raw.merchant.trim()){
  const merchant=raw.merchant.toLowerCase();
  if(!/\buber/.test(merchant))merchantExcluded=true;
  else if(/\buber\s*one\b/.test(merchant))product='uber_one';
  else if(/\b(?:uber[\s*.-]*)?eats\b/.test(merchant))product='uber_eats';
  else product='uber_rides';
 }
 if(merchantExcluded&&!terminal)return {status:'excluded'};
 if(postedAtMs===null||!isPositiveInt(raw.amountCents)||typeof currency!=='string'||!CURRENCY.test(currency)||!product){
  if(terminal&&rawId){
   return {
    status:'ok',
    value:Object.freeze({id:rawId,rawId,semanticKey:null,kind,terminal:true,accountId,cardSlotId,entitlementId})
   };
  }
  return {status:'invalid'};
 }
 const rawQualifyingMs=parseIsoMs(raw.qualifyingChargeAt??raw.chargePostedAt??(raw.postedAt&&raw.occurredAt?raw.occurredAt:null));
 const qualifyingChargeAtMs=rawQualifyingMs!==null&&rawQualifyingMs<=postedAtMs?rawQualifyingMs:null;
 const semanticKey=`${kind}:${product}:${postedAtMs}:${raw.amountCents}:${cardSlotId??''}:${currency}`;
 return {
  status:'ok',
  value:Object.freeze({
   id:rawId??`${semanticKey}:${accountId??''}:${entitlementId??''}`,
   rawId,
   semanticKey,
   kind,
   terminal,
   product,
   postedAt:new Date(postedAtMs).toISOString(),
   postedAtMs,
   qualifyingChargeAtMs,
   amountCents:raw.amountCents,
   currency,
   accountId,
   cardSlotId,
   entitlementId
  })
 };
}

function statementIdMatch(a,b){
 return a.rawId!==null&&a.rawId===b.rawId&&identitiesCompatible(a,b);
}

function statementSemanticMatch(a,b){
 if(!a.semanticKey||a.semanticKey!==b.semanticKey)return false;
 if(!identitiesCompatible(a,b))return false;
 return !(a.rawId&&b.rawId&&a.rawId!==b.rawId);
}

function canonicalizeStatementGroup(items){
 const canonical=[];
 for(const item of items){
  let matchIdx=canonical.findIndex(existing=>statementIdMatch(existing,item));
  if(matchIdx===-1&&!item.rawId&&item.semanticKey){
   matchIdx=canonical.findIndex(existing=>!existing.rawId&&statementSemanticMatch(existing,item));
  }
  if(matchIdx!==-1){
   const existing=canonical[matchIdx];
   canonical[matchIdx]=Object.freeze({
    ...existing,
    accountId:existing.accountId??item.accountId,
    cardSlotId:existing.cardSlotId??item.cardSlotId,
    entitlementId:existing.entitlementId??item.entitlementId
   });
   continue;
  }
  canonical.push(item);
 }
 return canonical;
}

function resolveStatementEntries(items){
 const active=canonicalizeStatementGroup(items.filter(i=>!i.terminal));
 const terminals=canonicalizeStatementGroup(items.filter(i=>i.terminal));
 const cancelled=new Set();

 for(const term of terminals){
  let targetIdx=active.findIndex((entry,idx)=>!cancelled.has(idx)&&statementIdMatch(entry,term));
  if(targetIdx===-1&&term.semanticKey){
   targetIdx=active.findIndex((entry,idx)=>!cancelled.has(idx)&&statementSemanticMatch(entry,term));
  }
  if(targetIdx!==-1)cancelled.add(targetIdx);
 }

 const out=[];
 for(let i=0;i<active.length;i++){
  if(!cancelled.has(i))out.push(active[i]);
 }
 return out;
}

function parseStatementList(list,kind,maxAllowedMs){
 const items=[];
 let hasInvalid=false;
 for(const raw of list){
  const parsed=normalizeStatementEntry(raw,kind,maxAllowedMs);
  if(parsed.status==='ok')items.push(parsed.value);
  else if(parsed.status==='invalid')hasInvalid=true;
 }
 return {items:resolveStatementEntries(items),hasInvalid};
}

function parseReceiptPayload(data,nowMs,freshnessWindowMs,maxAllowedMs){
 if(!data||typeof data!=='object'||Array.isArray(data)||!Array.isArray(data.receipts)){
  return {status:'error',reason:'invalid_receipt_payload',complete:false,hasMalformed:false,receipts:[],freshness:ERROR_FRESHNESS};
 }
 const freshness=evaluateFreshness(data.syncedAt,nowMs,freshnessWindowMs);
 const parsed=parseActivityList(data.receipts,'email_receipt',maxAllowedMs);
 return {
  status:'ok',
  reason:null,
  complete:data.complete===true&&!parsed.hasInvalid,
  hasMalformed:parsed.hasInvalid,
  receipts:parsed.items,
  freshness
 };
}

function parseStatementPayload(data,nowMs,freshnessWindowMs,maxAllowedMs){
 if(!data||typeof data!=='object'||Array.isArray(data)||!Array.isArray(data.charges)||!Array.isArray(data.statementCredits)){
  return {status:'error',reason:'invalid_statement_payload',complete:false,hasMalformed:false,charges:[],statementCredits:[],freshness:ERROR_FRESHNESS};
 }
 const freshness=evaluateFreshness(data.syncedAt,nowMs,freshnessWindowMs);
 const charges=parseStatementList(data.charges,'charge',maxAllowedMs);
 const statementCredits=parseStatementList(data.statementCredits,'statement_credit',maxAllowedMs);
 const hasMalformed=charges.hasInvalid||statementCredits.hasInvalid;
 return {
  status:'ok',
  reason:null,
  complete:data.complete===true&&!hasMalformed,
  hasMalformed,
  charges:charges.items,
  statementCredits:statementCredits.items.sort((a,b)=>a.postedAtMs-b.postedAtMs||a.id.localeCompare(b.id)),
  freshness
 };
}

async function fetchDirectCapability(fn,nowMs,freshnessWindowMs,timeoutMs){
 if(typeof fn!=='function'){
  return {status:'unsupported',reason:'no_public_consumer_api',data:null,freshness:UNSUPPORTED_FRESHNESS};
 }
 try{
  const data=await runWithTimeout(fn,timeoutMs);
  if(!data||typeof data!=='object'||Array.isArray(data)){
   return {status:'error',reason:'invalid_direct_payload',data:null,freshness:ERROR_FRESHNESS};
  }
  if(data.supported!==true){
   const reason=typeof data.reason==='string'?data.reason:'no_public_consumer_api';
   return {status:'unsupported',reason,data:null,freshness:UNSUPPORTED_FRESHNESS};
  }
  return {status:'supported',reason:null,data,freshness:evaluateFreshness(data.fetchedAt,nowMs,freshnessWindowMs)};
 }catch(error){
  return {status:'error',reason:safeErrorCode(error),data:null,freshness:ERROR_FRESHNESS};
 }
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

function matchesCardAndIdentity(entry,entitlement,{requireCardMatch}){
 if(entry.currency!==entitlement.currency)return false;
 if(entry.entitlementId&&entry.entitlementId!==entitlement.id)return false;
 if(entitlement.cardSlotId){
  if(entry.cardSlotId){
   if(entry.cardSlotId!==entitlement.cardSlotId)return false;
  }else if(requireCardMatch&&entry.entitlementId!==entitlement.id){
   return false;
  }
 }
 return true;
}

function matchesEntitlementScope(entry,entitlement){
 if(entitlement.settlementKind==='uber_cash_credit'){
  if(entry.currency!==entitlement.currency)return false;
  if(entry.entitlementId&&entry.entitlementId!==entitlement.id)return false;
 }else if(!matchesCardAndIdentity(entry,entitlement,{requireCardMatch:true})){
  return false;
 }
 const ts=entry.occurredAtMs??entry.postedAtMs;
 return ts>=entitlement.periodStartMs&&ts<=entitlement.expiresAtMs;
}

function matchesStatementCreditWindow(credit,entitlement,earliestQualifyingChargeMs){
 if(credit.postedAtMs<entitlement.periodStartMs)return false;
 if(credit.qualifyingChargeAtMs!==null){
  return credit.qualifyingChargeAtMs>=entitlement.periodStartMs&&credit.qualifyingChargeAtMs<=entitlement.expiresAtMs;
 }
 if(credit.entitlementId===entitlement.id)return true;
 if(credit.postedAtMs<=entitlement.expiresAtMs)return true;
 return earliestQualifyingChargeMs!==null&&
  credit.postedAtMs>=earliestQualifyingChargeMs&&
  credit.postedAtMs<=entitlement.expiresAtMs+STATEMENT_CREDIT_POST_LAG_MS;
}

function productMatchesBenefit(product,entitlement){
 if(entitlement.kind===BENEFIT_KINDS.MEMBERSHIP_CREDIT)return product==='uber_one';
 return product==='uber_rides'||product==='uber_eats';
}

function parseOptionalCurrency(raw,fallback='USD'){
 if(raw===undefined||raw===null)return fallback;
 return typeof raw==='string'&&CURRENCY.test(raw)?raw:null;
}

function isGrantWindowCompatible(grant,ent){
 if(grant.periodStartMs!==null&&(grant.periodStartMs<ent.periodStartMs||grant.periodStartMs>=ent.expiresAtMs))return false;
 if(grant.expiresAtMs!==null&&(grant.expiresAtMs<=ent.periodStartMs||grant.expiresAtMs>ent.expiresAtMs))return false;
 return true;
}

function dedupeQualifyingCharges(statementCharges,receiptCharges){
 const matchedStmt=new Set();
 let totalQualifyingChargeCents=0;
 let cardFundedOrders=0;
 let partiallyWalletFundedOrders=0;
 for(const rcpt of receiptCharges){
  const stmtIdx=statementCharges.findIndex((sc,idx)=>
   !matchedStmt.has(idx)&&
   sc.product===rcpt.product&&
   sc.currency===rcpt.currency&&
   sc.amountCents===rcpt.cardChargedCents&&
   identitiesCompatible(rcpt,sc)&&
   sc.postedAtMs>=rcpt.occurredAtMs-MAX_CLOCK_SKEW_MS&&
   sc.postedAtMs<=rcpt.occurredAtMs+7*DAY_MS
  );
  if(stmtIdx!==-1)matchedStmt.add(stmtIdx);
  totalQualifyingChargeCents+=rcpt.cardChargedCents;
  if(rcpt.fundingType===FUNDING_TYPES.PARTIALLY_WALLET_FUNDED)partiallyWalletFundedOrders++;
  else cardFundedOrders++;
 }
 for(let i=0;i<statementCharges.length;i++){
  if(matchedStmt.has(i))continue;
  totalQualifyingChargeCents+=statementCharges[i].amountCents;
  cardFundedOrders++;
 }
 return {totalQualifyingChargeCents,cardFundedOrders,partiallyWalletFundedOrders};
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
   const hasDirectClient=!!(accountClient&&(typeof accountClient.getWalletSnapshot==='function'||typeof accountClient.getOrderHistory==='function'||typeof accountClient.getMembershipStatus==='function'));
   return deepFreeze({
    ok:true,
    capabilities:UBER_CAPABILITIES,
    directApiConfigured:hasDirectClient,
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

   const key=JSON.stringify([auth.ownerId,parsed.value.confirmationId]);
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

   const maxActivityMs=nowMs+MAX_CLOCK_SKEW_MS;
   const windowSince=normalizedEntitlements.length
    ?new Date(Math.min(...normalizedEntitlements.map(e=>e.periodStartMs))).toISOString()
    :new Date(nowMs-31*DAY_MS).toISOString();
   const windowUntil=normalizedEntitlements.length
    ?new Date(Math.max(...normalizedEntitlements.map(e=>e.expiresAtMs),nowMs)).toISOString()
    :new Date(nowMs).toISOString();

   const [directResult,receiptResult,statementResult,manualResult]=await Promise.all([
    (async()=>{
     if(!accountClient){
      return {
       status:'unsupported',
       reason:'no_public_consumer_api',
       errorReasons:[],
       wallet:null,
       walletFreshness:UNSUPPORTED_FRESHNESS,
       orders:[],
       historyFreshness:UNSUPPORTED_FRESHNESS,
       membership:null,
       membershipFreshness:UNSUPPORTED_FRESHNESS,
       freshness:Object.freeze({
        state:'unsupported',
        observedAt:null,
        ageMs:null,
        capabilities:Object.freeze({
         wallet:UNSUPPORTED_FRESHNESS,
         orderHistory:UNSUPPORTED_FRESHNESS,
         membership:UNSUPPORTED_FRESHNESS
        })
       })
      };
     }
     const [walletCap,rawHistoryCap,membershipCap]=await Promise.all([
      fetchDirectCapability(
       typeof accountClient.getWalletSnapshot==='function'
        ?signal=>accountClient.getWalletSnapshot({ownerId:auth.ownerId,signal})
        :null,
       nowMs,freshnessWindowMs,timeoutMs
      ),
      fetchDirectCapability(
       typeof accountClient.getOrderHistory==='function'
        ?signal=>accountClient.getOrderHistory({ownerId:auth.ownerId,since:windowSince,until:windowUntil,signal})
        :null,
       nowMs,freshnessWindowMs,timeoutMs
      ),
      fetchDirectCapability(
       typeof accountClient.getMembershipStatus==='function'
        ?signal=>accountClient.getMembershipStatus({ownerId:auth.ownerId,signal})
        :null,
       nowMs,freshnessWindowMs,timeoutMs
      )
     ]);
     let historyCap=rawHistoryCap;
     let orders=[];
     if(rawHistoryCap.status==='supported'){
      if(!Array.isArray(rawHistoryCap.data.orders)){
       historyCap={status:'error',reason:'invalid_direct_payload',data:null,freshness:ERROR_FRESHNESS};
      }else{
       orders=parseActivityList(rawHistoryCap.data.orders,'supported_api',maxActivityMs).items;
      }
     }
     const caps=[walletCap,historyCap,membershipCap];
     const supportedCaps=caps.filter(c=>c.status==='supported');
     const errorReasons=dedupeBy(caps.filter(c=>c.status==='error').map(c=>c.reason),r=>r);
     const capabilityFreshness=Object.freeze({
      wallet:walletCap.freshness,
      orderHistory:historyCap.freshness,
      membership:membershipCap.freshness
     });
     if(supportedCaps.length===0){
      if(errorReasons.length>0){
       return {
        status:'error',
        reason:errorReasons[0],
        errorReasons,
        wallet:null,
        walletFreshness:walletCap.freshness,
        orders:[],
        historyFreshness:historyCap.freshness,
        membership:null,
        membershipFreshness:membershipCap.freshness,
        freshness:Object.freeze({state:'error',observedAt:null,ageMs:null,capabilities:capabilityFreshness})
       };
      }
      const reason=caps.find(c=>c.reason&&c.reason!=='no_public_consumer_api')?.reason??'no_public_consumer_api';
      return {
       status:'unsupported',
       reason,
       errorReasons:[],
       wallet:null,
       walletFreshness:walletCap.freshness,
       orders:[],
       historyFreshness:historyCap.freshness,
       membership:null,
       membershipFreshness:membershipCap.freshness,
       freshness:Object.freeze({state:'unsupported',observedAt:null,ageMs:null,capabilities:capabilityFreshness})
      };
     }
     let freshness;
     const staleCap=supportedCaps.find(c=>c.freshness.state==='stale');
     if(staleCap){
      freshness=Object.freeze({state:'stale',observedAt:staleCap.freshness.observedAt,ageMs:staleCap.freshness.ageMs,capabilities:capabilityFreshness});
     }else if(supportedCaps.some(c=>c.freshness.state==='unavailable')){
      freshness=Object.freeze({state:'unavailable',observedAt:null,ageMs:null,capabilities:capabilityFreshness});
     }else{
      const oldest=supportedCaps.reduce((a,b)=>b.freshness.ageMs>a.freshness.ageMs?b:a);
      freshness=Object.freeze({state:'fresh',observedAt:oldest.freshness.observedAt,ageMs:oldest.freshness.ageMs,capabilities:capabilityFreshness});
     }
     return {
      status:'supported',
      reason:null,
      errorReasons,
      wallet:walletCap.status==='supported'?walletCap.data:null,
      walletFreshness:walletCap.freshness,
      orders,
      historyFreshness:historyCap.freshness,
      membership:membershipCap.status==='supported'?membershipCap.data:null,
      membershipFreshness:membershipCap.freshness,
      freshness
     };
    })(),
    (async()=>{
     if(!receiptSource){
      return {status:'unavailable',reason:'receipt_source_not_configured',complete:false,hasMalformed:false,receipts:[],freshness:UNAVAILABLE_FRESHNESS};
     }
     try{
      const data=await runWithTimeout(signal=>receiptSource.listReceipts({ownerId:auth.ownerId,since:windowSince,until:windowUntil,signal}),timeoutMs);
      return parseReceiptPayload(data,nowMs,freshnessWindowMs,maxActivityMs);
     }catch(error){
      return {status:'error',reason:safeErrorCode(error),complete:false,hasMalformed:false,receipts:[],freshness:ERROR_FRESHNESS};
     }
    })(),
    (async()=>{
     if(statementSync!==null&&statementSync!==undefined){
      return parseStatementPayload(statementSync,nowMs,freshnessWindowMs,maxActivityMs);
     }
     if(!statementSource){
      return {status:'unavailable',reason:'statement_source_not_configured',complete:false,hasMalformed:false,charges:[],statementCredits:[],freshness:UNAVAILABLE_FRESHNESS};
     }
     try{
      const data=await runWithTimeout(signal=>statementSource.listTransactions({ownerId:auth.ownerId,since:windowSince,until:windowUntil,signal}),timeoutMs);
      return parseStatementPayload(data,nowMs,freshnessWindowMs,maxActivityMs);
     }catch(error){
      return {status:'error',reason:safeErrorCode(error),complete:false,hasMalformed:false,charges:[],statementCredits:[],freshness:ERROR_FRESHNESS};
     }
    })(),
    (async()=>{
     if(!manualConfirmations){
      return {status:'unavailable',reason:'manual_confirmation_not_configured',snapshot:null,freshness:UNAVAILABLE_FRESHNESS};
     }
     try{
      const snapshot=await runWithTimeout(signal=>manualConfirmations.getLatest({ownerId:auth.ownerId,signal}),timeoutMs);
      if(!snapshot)return {status:'unavailable',reason:'no_manual_confirmation',snapshot:null,freshness:UNAVAILABLE_FRESHNESS};
      const freshness=evaluateFreshness(snapshot.confirmedAt,nowMs,freshnessWindowMs);
      return {status:'ok',reason:null,snapshot,freshness};
     }catch(error){
      return {status:'error',reason:safeErrorCode(error),snapshot:null,freshness:ERROR_FRESHNESS};
     }
    })()
   ]);

   const sourceFreshness=Object.freeze({
    directApi:directResult.freshness,
    emailReceipts:receiptResult.freshness,
    statementSync:statementResult.freshness,
    manualConfirmation:manualResult.freshness
   });

   const allActivities=resolveActivities([...directResult.orders,...receiptResult.receipts])
    .sort((a,b)=>a.occurredAtMs-b.occurredAtMs||a.id.localeCompare(b.id));

   const remainingUberCashByActivity=new Map();
   for(const act of allActivities){
    if(act.reconcilesUberCash)remainingUberCashByActivity.set(act,act.uberCashCents);
   }
   const remainingStatementCreditByEntry=new Map();
   for(const credit of statementResult.statementCredits){
    remainingStatementCreditByEntry.set(credit,credit.amountCents);
   }

   const directWalletFresh=Boolean(directResult.wallet&&directResult.walletFreshness.state==='fresh');
   const directWalletObservedMs=directWalletFresh?parseIsoMs(directResult.walletFreshness.observedAt):null;
   const directWalletCurrency=directWalletFresh?parseOptionalCurrency(directResult.wallet.currency,'USD'):null;
   const directHasExpiringList=directWalletFresh&&Array.isArray(directResult.wallet.expiringCredits);
   const directExplicitGrantsById=new Map();
   const directPooledGrants=[];
   if(directHasExpiringList){
    for(const item of directResult.wallet.expiringCredits){
     if(!item||typeof item!=='object'||!isNonNegativeInt(item.amountCents))continue;
     const currency=parseOptionalCurrency(item.currency,directWalletCurrency);
     if(!currency)continue;
     const hasStart=item.periodStart!==undefined&&item.periodStart!==null;
     const hasEnd=item.expiresAt!==undefined&&item.expiresAt!==null;
     const periodStartMs=hasStart?parseIsoMs(item.periodStart):null;
     const expiresAtMs=hasEnd?parseIsoMs(item.expiresAt):null;
     if((hasStart&&periodStartMs===null)||(hasEnd&&expiresAtMs===null)||(periodStartMs!==null&&expiresAtMs!==null&&expiresAtMs<=periodStartMs)){
      continue;
     }
     const grant={amountCents:item.amountCents,remainingCents:item.amountCents,currency,periodStartMs,expiresAtMs};
     if(typeof item.entitlementId==='string'&&SAFE_ID.test(item.entitlementId)){
      const list=directExplicitGrantsById.get(item.entitlementId)||[];
      list.push(grant);
      directExplicitGrantsById.set(item.entitlementId,list);
     }else{
      directPooledGrants.push(grant);
     }
    }
    directPooledGrants.sort((a,b)=>(a.expiresAtMs??Infinity)-(b.expiresAtMs??Infinity));
   }

   const manualFresh=Boolean(manualResult.snapshot&&manualResult.freshness.state==='fresh');
   const manualObservedMs=manualFresh?parseIsoMs(manualResult.snapshot.confirmedAt):null;
   const manualCurrency=manualFresh?parseOptionalCurrency(manualResult.snapshot.currency,'USD'):null;
   const manualExpiresAtRaw=manualFresh?manualResult.snapshot.expiresAt:null;
   const manualHasExpiresAt=manualExpiresAtRaw!==undefined&&manualExpiresAtRaw!==null;
   const manualExpiresAtMs=manualHasExpiresAt?parseIsoMs(manualExpiresAtRaw):null;
   const manualExpiresAtInvalid=manualHasExpiresAt&&manualExpiresAtMs===null;
   const manualUnusedSet=new Set(Array.isArray(manualResult.snapshot?.confirmedUnusedEntitlementIds)?manualResult.snapshot.confirmedUnusedEntitlementIds:[]);
   const manualRedeemedSet=new Set(Array.isArray(manualResult.snapshot?.confirmedRedeemedEntitlementIds)?manualResult.snapshot.confirmedRedeemedEntitlementIds:[]);
   const manualBalances=manualResult.snapshot?.entitlementBalances&&typeof manualResult.snapshot.entitlementBalances==='object'
    ?manualResult.snapshot.entitlementBalances
    :{};

   const baseReasons=[];
   if(directResult.status==='unsupported')baseReasons.push('direct_api_unsupported');
   for(const errReason of directResult.errorReasons)baseReasons.push(`direct_api_${errReason}`);
   if(receiptResult.status==='error')baseReasons.push(`receipt_source_${receiptResult.reason}`);
   else if(receiptResult.hasMalformed)baseReasons.push('receipt_source_malformed_records');
   if(statementResult.status==='error')baseReasons.push(`statement_source_${statementResult.reason}`);
   else if(statementResult.hasMalformed)baseReasons.push('statement_source_malformed_records');
   if(manualResult.status==='error')baseReasons.push(`manual_source_${manualResult.reason}`);

   const uberCashEntitlements=normalizedEntitlements.filter(e=>e.settlementKind==='uber_cash_credit');
   const uberCashStateById=new Map();

   for(const ent of uberCashEntitlements){
    const expired=nowMs>=ent.expiresAtMs;
    const windowExplicitDirectGrants=(directExplicitGrantsById.get(ent.id)||[])
     .filter(g=>g.currency===ent.currency&&isGrantWindowCompatible(g,ent));
    const explicitDirectGrants=windowExplicitDirectGrants.filter(g=>g.expiresAtMs===null||g.expiresAtMs>nowMs);
    const hasExpiredExplicitDirect=windowExplicitDirectGrants.length>0&&explicitDirectGrants.length===0;
    const hasExplicitDirect=explicitDirectGrants.length>0;
    const explicitDirectCents=hasExplicitDirect?explicitDirectGrants.reduce((s,g)=>s+g.amountCents,0):null;
    const directHasCurrencyMatch=directHasExpiringList&&(
     hasExplicitDirect
     ||hasExpiredExplicitDirect
     ||directWalletCurrency===ent.currency
     ||directPooledGrants.some(g=>g.currency===ent.currency)
    );
    const directBeforePeriod=directWalletObservedMs!==null&&directWalletObservedMs<ent.periodStartMs;
    const directWithinPeriod=directWalletObservedMs!==null&&directWalletObservedMs>=ent.periodStartMs&&directWalletObservedMs<=ent.expiresAtMs;

    const manualCurrencyMatches=manualFresh&&manualCurrency===ent.currency;
    const manualBeforePeriod=manualObservedMs!==null&&manualObservedMs<ent.periodStartMs;
    const manualWithinPeriod=manualObservedMs!==null&&manualObservedMs>=ent.periodStartMs&&manualObservedMs<=ent.expiresAtMs;
    const manualExpiryCompatible=!manualExpiresAtInvalid&&isGrantWindowCompatible({periodStartMs:null,expiresAtMs:manualExpiresAtMs},ent);
    const hasManualRedeemed=manualCurrencyMatches&&!manualBeforePeriod&&manualRedeemedSet.has(ent.id);
    const hasManualBalance=manualCurrencyMatches&&!manualBeforePeriod&&!hasManualRedeemed&&Object.hasOwn(manualBalances,ent.id)&&isNonNegativeInt(manualBalances[ent.id]);
    const explicitManualCents=hasManualBalance?manualBalances[ent.id]:null;
    const hasManualUnused=manualCurrencyMatches&&!manualBeforePeriod&&!hasManualRedeemed&&!hasManualBalance&&manualUnusedSet.has(ent.id);

    const directEligible=directHasCurrencyMatch&&!directBeforePeriod;
    const manualEligible=manualCurrencyMatches&&!manualBeforePeriod;
    const manualHasExplicit=hasManualRedeemed||hasManualBalance||hasManualUnused;
    let activeSnapshotSource=null;
    let activeSnapshotMs=null;
    let confirmedBalanceAtSnapshot=null;
    let snapshotConflict=false;
    if(directEligible&&manualEligible){
     if(manualObservedMs>directWalletObservedMs){
      activeSnapshotSource='manual';
      activeSnapshotMs=manualObservedMs;
     }else if(directWalletObservedMs>manualObservedMs){
      activeSnapshotSource='direct';
      activeSnapshotMs=directWalletObservedMs;
     }else if(hasExplicitDirect&&manualHasExplicit){
      const directExplicit=Math.min(ent.amountCents,explicitDirectCents);
      const manualExplicit=hasManualRedeemed?0:(hasManualBalance?Math.min(ent.amountCents,explicitManualCents):null);
      if((manualExplicit!==null&&directExplicit!==manualExplicit)||(hasManualUnused&&directExplicit===0)){
       snapshotConflict=true;
      }else{
       activeSnapshotSource='direct';
       activeSnapshotMs=directWalletObservedMs;
      }
     }else if(manualHasExplicit&&!hasExplicitDirect&&!hasExpiredExplicitDirect){
      activeSnapshotSource='manual';
      activeSnapshotMs=manualObservedMs;
     }else{
      activeSnapshotSource='direct';
      activeSnapshotMs=directWalletObservedMs;
     }
    }else if(directEligible){
     activeSnapshotSource='direct';
     activeSnapshotMs=directWalletObservedMs;
    }else if(manualEligible){
     activeSnapshotSource='manual';
     activeSnapshotMs=manualObservedMs;
    }
    if(activeSnapshotSource==='direct'&&hasExplicitDirect){
     confirmedBalanceAtSnapshot=Math.min(ent.amountCents,explicitDirectCents);
    }else if(activeSnapshotSource==='manual'){
     if(hasManualRedeemed)confirmedBalanceAtSnapshot=0;
     else if(hasManualBalance)confirmedBalanceAtSnapshot=Math.min(ent.amountCents,explicitManualCents);
    }

    const eligible=allActivities.filter(a=>a.reconcilesUberCash&&productMatchesBenefit(a.product,ent)&&matchesEntitlementScope(a,ent));
    const ordered=[
     ...eligible.filter(a=>a.entitlementId===ent.id),
     ...eligible.filter(a=>a.entitlementId===null)
    ];

    uberCashStateById.set(ent.id,{
     ent,
     expired,
     hasExplicitDirect,
     hasExpiredExplicitDirect,
     explicitDirectCents,
     directHasCurrencyMatch,
     directBeforePeriod,
     directWithinPeriod,
     manualCurrencyMatches,
     manualBeforePeriod,
     manualWithinPeriod,
     manualExpiryCompatible,
     hasManualRedeemed,
     hasManualBalance,
     explicitManualCents,
     hasManualUnused,
     activeSnapshotSource,
     activeSnapshotMs,
     confirmedBalanceAtSnapshot,
     snapshotConflict,
     ordered,
     redeemedCents:0,
     preSnapshotRedeemedCents:0,
     uberCashRedeemedCents:0,
     appliedAfterDirect:0,
     appliedAfterManual:0,
     fullyWalletFundedOrders:0,
     partiallyWalletFundedOrders:0,
     evidence:[],
     reasons:[...baseReasons]
    });
   }

   const applyUberCashActivity=(state,act,applied)=>{
    remainingUberCashByActivity.set(act,(remainingUberCashByActivity.get(act)||0)-applied);
    state.redeemedCents+=applied;
    state.uberCashRedeemedCents+=applied;
    if(act.fundingType===FUNDING_TYPES.FULLY_WALLET_FUNDED){
     state.fullyWalletFundedOrders++;
     if(!state.reasons.includes('fully_wallet_funded_receipt'))state.reasons.push('fully_wallet_funded_receipt');
    }else if(act.fundingType===FUNDING_TYPES.PARTIALLY_WALLET_FUNDED){
     state.partiallyWalletFundedOrders++;
    }
    state.evidence.push(Object.freeze({
     source:act.source,
     referenceId:act.id,
     occurredAt:act.occurredAt,
     amountCents:applied,
     fundingType:act.fundingType,
     cardChargedCents:act.cardChargedCents
    }));
   };

   // Pass 1a: allocate pre-snapshot (or unsnapshotted) Uber Cash debits, capped by
   // amount minus confirmed snapshot balance so historical untagged receipts never
   // exhaust an entitlement confirmed still unused.
   for(const ent of uberCashEntitlements){
    const state=uberCashStateById.get(ent.id);
    const preCap=state.confirmedBalanceAtSnapshot!==null
     ?Math.max(0,ent.amountCents-state.confirmedBalanceAtSnapshot)
     :ent.amountCents;
    for(const act of state.ordered){
     if(state.activeSnapshotMs!==null&&act.occurredAtMs>state.activeSnapshotMs)continue;
     if(state.redeemedCents>=preCap)break;
     const available=remainingUberCashByActivity.get(act)||0;
     if(available<=0)continue;
     applyUberCashActivity(state,act,Math.min(available,preCap-state.redeemedCents));
    }
    state.preSnapshotRedeemedCents=state.redeemedCents;
   }

   // Pass 1b: allocate post-snapshot Uber Cash debits capped by confirmed remaining balances.
   const explicitDirectAppliedByActivity=new Map();
   for(const ent of uberCashEntitlements){
    const state=uberCashStateById.get(ent.id);
    if(state.activeSnapshotMs===null)continue;
    const remainingAfterPre=ent.amountCents-state.redeemedCents;
    if(remainingAfterPre<=0)continue;
    const postCap=state.confirmedBalanceAtSnapshot!==null
     ?Math.min(remainingAfterPre,state.confirmedBalanceAtSnapshot)
     :remainingAfterPre;
    if(postCap<=0)continue;
    let postApplied=0;
    for(const act of state.ordered){
     if(act.occurredAtMs<=state.activeSnapshotMs)continue;
     if(postApplied>=postCap)break;
     const available=remainingUberCashByActivity.get(act)||0;
     if(available<=0)continue;
     const applied=Math.min(available,postCap-postApplied);
     applyUberCashActivity(state,act,applied);
     postApplied+=applied;
     if(state.activeSnapshotSource==='direct'){
      state.appliedAfterDirect+=applied;
      if(state.hasExplicitDirect){
       explicitDirectAppliedByActivity.set(act,(explicitDirectAppliedByActivity.get(act)||0)+applied);
      }
     }else{
      state.appliedAfterManual+=applied;
      if(directWalletObservedMs!==null&&manualObservedMs===directWalletObservedMs&&(state.hasManualBalance||state.hasManualUnused)){
       explicitDirectAppliedByActivity.set(act,(explicitDirectAppliedByActivity.get(act)||0)+applied);
      }
     }
    }
   }

   // Deduct unreserved post-direct debits and simultaneous manual-confirmed explicit shares
   // from matching pooled direct grants so neither source double-counts the same pool.
   if(directHasExpiringList&&directWalletObservedMs!==null){
    if(manualObservedMs===directWalletObservedMs){
     for(const ent of uberCashEntitlements){
      const state=uberCashStateById.get(ent.id);
      if(state.activeSnapshotSource!=='manual'||state.expired||!state.manualWithinPeriod)continue;
      let reserve=0;
      if(state.hasManualBalance)reserve=Math.min(ent.amountCents,state.explicitManualCents);
      else if(state.hasManualUnused)reserve=Math.max(0,ent.amountCents-state.preSnapshotRedeemedCents);
      if(reserve<=0)continue;
      for(const grant of directPooledGrants){
       if(reserve<=0)break;
       if(grant.remainingCents<=0||grant.currency!==ent.currency||!isGrantWindowCompatible(grant,ent))continue;
       if(grant.expiresAtMs!==null&&grant.expiresAtMs<=nowMs)continue;
       const take=Math.min(grant.remainingCents,reserve);
       grant.remainingCents-=take;
       reserve-=take;
      }
     }
    }
    for(const act of allActivities){
     if(!act.reconcilesUberCash||act.occurredAtMs<=directWalletObservedMs)continue;
     let unreserved=act.uberCashCents-(explicitDirectAppliedByActivity.get(act)||0);
     if(unreserved<=0)continue;
     for(const grant of directPooledGrants){
      if(unreserved<=0)break;
      if(grant.remainingCents<=0||grant.currency!==act.currency)continue;
      if(grant.periodStartMs!==null&&act.occurredAtMs<grant.periodStartMs)continue;
      if(grant.expiresAtMs!==null&&act.occurredAtMs>grant.expiresAtMs)continue;
      const take=Math.min(grant.remainingCents,unreserved);
      grant.remainingCents-=take;
      unreserved-=take;
     }
    }
   }

   // Precompute statement/membership entitlement state and run two-pass credit allocation
   // so manual redemptions reserve before newer credits and late credits stay capped by
   // unreimbursed qualifying in-period charges.
   const statementEntitlements=normalizedEntitlements.filter(e=>e.settlementKind!=='uber_cash_credit');
   const statementStateById=new Map();
   for(const ent of statementEntitlements){
    const expired=nowMs>=ent.expiresAtMs;
    const matchingStatementCharges=statementResult.charges
     .filter(c=>productMatchesBenefit(c.product,ent)&&matchesEntitlementScope(c,ent));
    const matchingReceiptCharges=allActivities
     .filter(a=>a.reconcilesStatementCredit&&productMatchesBenefit(a.product,ent)&&matchesEntitlementScope(a,ent));
    const qualifyingChargeTimes=[
     ...matchingStatementCharges.map(c=>c.postedAtMs),
     ...matchingReceiptCharges.map(a=>a.occurredAtMs)
    ];
    const earliestQualifyingChargeMs=qualifyingChargeTimes.length?Math.min(...qualifyingChargeTimes):null;
    const {totalQualifyingChargeCents,cardFundedOrders,partiallyWalletFundedOrders}=dedupeQualifyingCharges(matchingStatementCharges,matchingReceiptCharges);
    const manualCurrencyMatches=manualFresh&&manualCurrency===ent.currency;
    const manualBeforePeriod=manualObservedMs!==null&&manualObservedMs<ent.periodStartMs;
    const manualWithinPeriod=manualObservedMs!==null&&manualObservedMs>=ent.periodStartMs&&manualObservedMs<=ent.expiresAtMs;
    const hasManualRedeemed=manualCurrencyMatches&&!manualBeforePeriod&&manualRedeemedSet.has(ent.id);
    const hasManualExplicitBalance=manualCurrencyMatches&&!manualBeforePeriod&&!hasManualRedeemed&&Object.hasOwn(manualBalances,ent.id)&&isNonNegativeInt(manualBalances[ent.id]);
    const confirmedBalanceAtManual=hasManualRedeemed
     ?0
     :(hasManualExplicitBalance?Math.min(ent.amountCents,manualBalances[ent.id]):null);

    statementStateById.set(ent.id,{
     ent,
     expired,
     matchingStatementCharges,
     matchingReceiptCharges,
     earliestQualifyingChargeMs,
     totalQualifyingChargeCents,
     cardFundedOrders,
     partiallyWalletFundedOrders,
     manualCurrencyMatches,
     manualBeforePeriod,
     manualWithinPeriod,
     hasManualRedeemed,
     hasManualExplicitBalance,
     confirmedBalanceAtManual,
     redeemedCents:0,
     statementCreditRedeemedCents:0,
     appliedCreditsAfterManual:0,
     ambiguousLateCredit:false,
     evidence:[],
     reasons:[...baseReasons]
    });
   }

   const isLateUnlinkedCredit=(credit,ent)=>
    credit.postedAtMs>ent.expiresAtMs&&credit.entitlementId!==ent.id&&credit.qualifyingChargeAtMs===null;

   const hasCompetingLaterInPeriodCharge=(credit,ent)=>
    statementEntitlements.some(other=>{
     if(other.id===ent.id||other.periodStartMs<=ent.expiresAtMs)return false;
     if(!productMatchesBenefit(credit.product,other)||!matchesCardAndIdentity(credit,other,{requireCardMatch:true}))return false;
     if(credit.postedAtMs<other.periodStartMs||credit.postedAtMs>other.expiresAtMs)return false;
     const otherState=statementStateById.get(other.id);
     return otherState.earliestQualifyingChargeMs!==null&&otherState.earliestQualifyingChargeMs<=credit.postedAtMs;
    });

   const applyStatementCredit=(state,credit,applied,isPostManual)=>{
    remainingStatementCreditByEntry.set(credit,(remainingStatementCreditByEntry.get(credit)||0)-applied);
    state.redeemedCents+=applied;
    state.statementCreditRedeemedCents+=applied;
    if(isPostManual)state.appliedCreditsAfterManual+=applied;
    state.evidence.push(Object.freeze({
     source:'statement_credit',
     referenceId:credit.id,
     occurredAt:credit.postedAt,
     amountCents:applied,
     fundingType:FUNDING_TYPES.CARD_FUNDED
    }));
   };

   const ambiguousCredits=new Set();

   const allocateStatementCreditsForPass=(pass)=>{
    for(const ent of statementEntitlements){
     const state=statementStateById.get(ent.id);
     const hasManualCap=state.confirmedBalanceAtManual!==null&&manualObservedMs!==null;
     if(pass==='post'&&!hasManualCap)continue;
     const eligibleCredits=statementResult.statementCredits
      .filter(c=>
       productMatchesBenefit(c.product,ent)&&
       matchesCardAndIdentity(c,ent,{requireCardMatch:true})&&
       matchesStatementCreditWindow(c,ent,state.earliestQualifyingChargeMs)
      );
     const orderedCredits=[
      ...eligibleCredits.filter(c=>c.entitlementId===ent.id),
      ...eligibleCredits.filter(c=>c.entitlementId===null)
     ];
     const passCap=pass==='pre'
      ?(hasManualCap?Math.max(0,ent.amountCents-state.confirmedBalanceAtManual):ent.amountCents)
      :Math.min(ent.amountCents-state.redeemedCents,state.confirmedBalanceAtManual);
     let passApplied=0;
     for(const credit of orderedCredits){
      const isPost=manualObservedMs!==null&&credit.postedAtMs>manualObservedMs;
      if(pass==='pre'&&hasManualCap&&isPost)continue;
      if(pass==='post'&&!isPost)continue;
      if(passApplied>=passCap||state.redeemedCents>=ent.amountCents)break;
      if(ambiguousCredits.has(credit)){
       state.ambiguousLateCredit=true;
       continue;
      }
      const available=remainingStatementCreditByEntry.get(credit)||0;
      if(available<=0)continue;
      let limit=Math.min(available,passCap-passApplied,ent.amountCents-state.redeemedCents);
      if(isLateUnlinkedCredit(credit,ent)){
       const unreimbursed=Math.max(0,state.totalQualifyingChargeCents-state.statementCreditRedeemedCents);
       if(unreimbursed<=0)continue;
       if(hasCompetingLaterInPeriodCharge(credit,ent)){
        ambiguousCredits.add(credit);
        state.ambiguousLateCredit=true;
        continue;
       }
       limit=Math.min(limit,unreimbursed);
      }
      if(limit<=0)continue;
      applyStatementCredit(state,credit,limit,isPost);
      passApplied+=limit;
     }
    }
   };

   allocateStatementCreditsForPass('pre');
   allocateStatementCreditsForPass('post');

   // Scoped direct membership billing (single-use, requires currency, billing period, and card/entitlement match).
   const directMembershipFresh=Boolean(
    directResult.membership&&
    directResult.membershipFreshness.state==='fresh'&&
    directResult.membership.active===true&&
    directResult.membership.fundedBy==='statement_credit'&&
    isPositiveInt(directResult.membership.billedAmountCents)
   );
   const membershipBillCurrency=directMembershipFresh?parseOptionalCurrency(directResult.membership.currency,'USD'):null;
   const membershipBilledAtMsRaw=directMembershipFresh?parseIsoMs(directResult.membership.billedAt??directResult.membership.billingCycleStart):null;
   const membershipBilledAtMs=membershipBilledAtMsRaw!==null&&membershipBilledAtMsRaw<=maxActivityMs?membershipBilledAtMsRaw:null;
   const membershipCardSlotId=directMembershipFresh&&typeof directResult.membership.cardSlotId==='string'&&SAFE_ID.test(directResult.membership.cardSlotId)
    ?directResult.membership.cardSlotId
    :null;
   const membershipEntitlementId=directMembershipFresh&&typeof directResult.membership.entitlementId==='string'&&SAFE_ID.test(directResult.membership.entitlementId)
    ?directResult.membership.entitlementId
    :null;
   let membershipBillConsumed=false;

   // Reserve explicit manual Uber Cash shares before allocating the residual pool,
   // preserving conservation when newer receipts apply to reserved entitlements.
   let manualResidualPool=0;
   if(manualFresh&&manualCurrency!==null){
    const manualExpiringTotal=isNonNegativeInt(manualResult.snapshot.expiringCreditCents)
     ?manualResult.snapshot.expiringCreditCents
     :0;
    let manualReservedTotal=0;
    let reservedPostManualSpend=0;
    const seenEntitlementIds=new Set(normalizedEntitlements.map(e=>e.id));
    for(const ent of uberCashEntitlements){
     const state=uberCashStateById.get(ent.id);
     if(!state.manualCurrencyMatches||state.manualBeforePeriod||state.expired||!state.manualWithinPeriod)continue;
     if(state.hasManualBalance){
      manualReservedTotal+=Math.min(ent.amountCents,state.explicitManualCents);
      reservedPostManualSpend+=state.appliedAfterManual;
     }else if(state.hasManualUnused){
      manualReservedTotal+=Math.max(0,ent.amountCents-state.preSnapshotRedeemedCents);
      reservedPostManualSpend+=state.appliedAfterManual;
     }else if(state.activeSnapshotSource==='direct'&&state.hasExplicitDirect&&manualObservedMs===directWalletObservedMs){
      manualReservedTotal+=Math.min(ent.amountCents,state.explicitDirectCents);
      reservedPostManualSpend+=state.appliedAfterDirect;
     }
    }
    for(const [id,bal] of Object.entries(manualBalances)){
     if(!seenEntitlementIds.has(id)&&isNonNegativeInt(bal))manualReservedTotal+=bal;
    }
    let totalPostManualSpend=0;
    if(manualObservedMs!==null&&!manualExpiresAtInvalid){
     for(const act of allActivities){
      if(!act.reconcilesUberCash||act.currency!==manualCurrency||act.occurredAtMs<=manualObservedMs)continue;
      if(manualExpiresAtMs!==null&&act.occurredAtMs>manualExpiresAtMs)continue;
      totalPostManualSpend+=act.uberCashCents;
     }
    }
    const unreservedPostManualSpend=Math.max(0,totalPostManualSpend-reservedPostManualSpend);
    manualResidualPool=Math.max(0,manualExpiringTotal-manualReservedTotal-unreservedPostManualSpend);
   }

   const results=[];
   for(const ent of normalizedEntitlements){
    const started=nowMs>=ent.periodStartMs;
    const expired=nowMs>=ent.expiresAtMs;
    const daysUntilExpiry=expired?0:Math.ceil((ent.expiresAtMs-nowMs)/DAY_MS);

    if(ent.settlementKind==='uber_cash_credit'){
     const state=uberCashStateById.get(ent.id);
     let {redeemedCents,uberCashRedeemedCents}=state;
     const {reasons,evidence,fullyWalletFundedOrders,partiallyWalletFundedOrders}=state;
     const remainingCents=ent.amountCents-redeemedCents;
     const hasUnverifiedFunding=allActivities.some(a=>
      a.fundingType===FUNDING_TYPES.UNVERIFIED_FUNDING&&
      productMatchesBenefit(a.product,ent)&&
      matchesEntitlementScope(a,ent)
     );
     let status;

     if(state.snapshotConflict){
      status=BENEFIT_STATUSES.UNVERIFIED;
      reasons.push('conflicting_wallet_snapshots');
     }else if(remainingCents===0){
      status=BENEFIT_STATUSES.VERIFIED_REDEEMED;
      reasons.push('uber_cash_spend_verified');
     }else if(state.activeSnapshotSource==='direct'||(state.directHasCurrencyMatch&&state.directBeforePeriod&&state.activeSnapshotSource===null)){
      if(state.directBeforePeriod){
       status=BENEFIT_STATUSES.UNVERIFIED;
       reasons.push('direct_wallet_snapshot_before_period');
      }else if(state.hasExpiredExplicitDirect){
       status=BENEFIT_STATUSES.UNVERIFIED;
       reasons.push('direct_wallet_grant_expired');
      }else if(state.hasExplicitDirect){
       const adjusted=Math.max(0,Math.min(ent.amountCents,state.explicitDirectCents)-state.appliedAfterDirect);
       if(adjusted===0){
        if(!expired&&state.directWithinPeriod){
         status=BENEFIT_STATUSES.VERIFIED_REDEEMED;
         redeemedCents=ent.amountCents;
         uberCashRedeemedCents=ent.amountCents;
         reasons.push('direct_wallet_balance_zero');
        }else{
         status=BENEFIT_STATUSES.UNVERIFIED;
         reasons.push('expired_zero_balance_ambiguous');
        }
       }else if(!expired&&state.directWithinPeriod){
        status=BENEFIT_STATUSES.VERIFIED_UNUSED;
        if(adjusted<remainingCents){
         redeemedCents=ent.amountCents-adjusted;
         uberCashRedeemedCents=redeemedCents;
        }
        reasons.push('direct_wallet_balance_verified');
       }else{
        status=BENEFIT_STATUSES.UNVERIFIED;
        reasons.push('direct_wallet_period_mismatch');
       }
       evidence.push(Object.freeze({source:'supported_api',referenceId:'wallet_snapshot',occurredAt:directResult.walletFreshness.observedAt,amountCents:Math.min(remainingCents,adjusted)}));
      }else if(!expired&&state.directWithinPeriod){
       const matchingGrants=directPooledGrants.filter(
        g=>g.remainingCents>0&&g.currency===ent.currency&&isGrantWindowCompatible(g,ent)&&(g.expiresAtMs===null||g.expiresAtMs>nowMs)
       );
       const availablePool=matchingGrants.reduce((s,g)=>s+g.remainingCents,0);
       if(availablePool>=remainingCents){
        let needed=remainingCents;
        for(const g of matchingGrants){
         if(needed<=0)break;
         const take=Math.min(g.remainingCents,needed);
         g.remainingCents-=take;
         needed-=take;
        }
        status=BENEFIT_STATUSES.VERIFIED_UNUSED;
        reasons.push('direct_wallet_balance_verified');
        evidence.push(Object.freeze({source:'supported_api',referenceId:'wallet_snapshot',occurredAt:directResult.walletFreshness.observedAt,amountCents:remainingCents}));
       }else{
        status=BENEFIT_STATUSES.UNVERIFIED;
        reasons.push('direct_wallet_pool_insufficient_to_confirm_unused');
       }
      }else{
       status=BENEFIT_STATUSES.UNVERIFIED;
       reasons.push('direct_wallet_period_mismatch');
      }
     }else if(state.activeSnapshotSource==='manual'||(state.manualCurrencyMatches&&state.manualBeforePeriod&&state.activeSnapshotSource===null)){
      if(directWalletFresh&&!directHasExpiringList)reasons.push('direct_wallet_expiring_grants_unavailable');
      else if(directHasExpiringList&&!state.directHasCurrencyMatch)reasons.push('direct_wallet_currency_mismatch');
      if(state.manualBeforePeriod){
       status=BENEFIT_STATUSES.UNVERIFIED;
       reasons.push('manual_snapshot_before_period');
      }else if(state.hasManualRedeemed){
       status=BENEFIT_STATUSES.VERIFIED_REDEEMED;
       redeemedCents=ent.amountCents;
       uberCashRedeemedCents=ent.amountCents;
       reasons.push('manual_redemption_confirmed');
       evidence.push(Object.freeze({source:'manual_confirmation',referenceId:manualResult.snapshot.confirmationId??'manual_latest',occurredAt:manualResult.freshness.observedAt,amountCents:0}));
      }else if(state.hasManualBalance){
       const adjusted=Math.max(0,Math.min(ent.amountCents,state.explicitManualCents)-state.appliedAfterManual);
       if(adjusted===0){
        if(!expired&&state.manualWithinPeriod){
         status=BENEFIT_STATUSES.VERIFIED_REDEEMED;
         redeemedCents=ent.amountCents;
         uberCashRedeemedCents=ent.amountCents;
         reasons.push('manual_balance_zero_confirmed');
        }else{
         status=BENEFIT_STATUSES.UNVERIFIED;
         reasons.push('expired_zero_balance_ambiguous');
        }
       }else if(!expired&&state.manualWithinPeriod){
        status=BENEFIT_STATUSES.VERIFIED_UNUSED;
        if(adjusted<remainingCents){
         redeemedCents=ent.amountCents-adjusted;
         uberCashRedeemedCents=redeemedCents;
        }
        reasons.push('manual_balance_confirmed');
       }else{
        status=BENEFIT_STATUSES.UNVERIFIED;
        reasons.push('manual_period_mismatch');
       }
       evidence.push(Object.freeze({source:'manual_confirmation',referenceId:manualResult.snapshot.confirmationId??'manual_latest',occurredAt:manualResult.freshness.observedAt,amountCents:Math.min(remainingCents,adjusted)}));
      }else if(state.hasManualUnused){
       if(!expired&&state.manualWithinPeriod){
        status=BENEFIT_STATUSES.VERIFIED_UNUSED;
        reasons.push('manual_unused_confirmed');
        evidence.push(Object.freeze({source:'manual_confirmation',referenceId:manualResult.snapshot.confirmationId??'manual_latest',occurredAt:manualResult.freshness.observedAt,amountCents:remainingCents}));
       }else{
        status=BENEFIT_STATUSES.UNVERIFIED;
        reasons.push('manual_period_mismatch');
       }
      }else if(!expired&&state.manualWithinPeriod&&state.manualExpiryCompatible&&manualResidualPool>=remainingCents){
       manualResidualPool-=remainingCents;
       status=BENEFIT_STATUSES.VERIFIED_UNUSED;
       reasons.push('manual_balance_confirmed');
       evidence.push(Object.freeze({source:'manual_confirmation',referenceId:manualResult.snapshot.confirmationId??'manual_latest',occurredAt:manualResult.freshness.observedAt,amountCents:remainingCents}));
      }else if(!expired&&state.manualWithinPeriod&&state.manualExpiryCompatible&&manualResult.snapshot.expiringCreditCents===0&&manualResult.snapshot.uberCashBalanceCents===0){
       status=BENEFIT_STATUSES.VERIFIED_REDEEMED;
       redeemedCents=ent.amountCents;
       uberCashRedeemedCents=ent.amountCents;
       reasons.push('manual_balance_zero_confirmed');
       evidence.push(Object.freeze({source:'manual_confirmation',referenceId:manualResult.snapshot.confirmationId??'manual_latest',occurredAt:manualResult.freshness.observedAt,amountCents:0}));
      }else{
       status=BENEFIT_STATUSES.UNVERIFIED;
       reasons.push(!state.manualWithinPeriod||!state.manualExpiryCompatible?'manual_period_mismatch':'manual_balance_ambiguous');
      }
     }else{
      if(directWalletFresh&&!directHasExpiringList)reasons.push('direct_wallet_expiring_grants_unavailable');
      else if(directHasExpiringList)reasons.push('direct_wallet_currency_mismatch');
      if(manualFresh)reasons.push('manual_currency_mismatch');
      if(manualResult.freshness.state==='stale')reasons.push('stale_manual_confirmation');
      if(directResult.walletFreshness.state==='stale')reasons.push('stale_direct_api');
      if(receiptResult.freshness.state==='fresh'&&receiptResult.complete&&!hasUnverifiedFunding&&started){
       status=BENEFIT_STATUSES.LIKELY_UNUSED;
       reasons.push('fresh_receipt_sync_no_full_redemption');
      }else{
       if(!started)reasons.push('entitlement_not_started');
       if(hasUnverifiedFunding)reasons.push('unverified_order_funding');
       if(receiptResult.freshness.state==='stale')reasons.push('stale_receipt_sync');
       if(statementResult.status==='ok'){
        reasons.push('absent_card_charge_not_proof_of_unused');
       }else if(!hasUnverifiedFunding&&started){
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
       cardFundedOrders:0
      }),
      evidence:Object.freeze(evidence),
      reasons:Object.freeze(dedupeBy(reasons,r=>r)),
      manualFallbackRecommended:directResult.status!=='supported'&&(status===BENEFIT_STATUSES.UNVERIFIED||manualResult.freshness.state!=='fresh')
     }));
    }else{
     const state=statementStateById.get(ent.id);
     const {reasons,evidence,matchingStatementCharges,totalQualifyingChargeCents,cardFundedOrders,partiallyWalletFundedOrders}=state;
     let {redeemedCents,statementCreditRedeemedCents}=state;
     const {manualCurrencyMatches,manualBeforePeriod,manualWithinPeriod,hasManualRedeemed,hasManualExplicitBalance,appliedCreditsAfterManual}=state;
     const adjustedManualBalance=hasManualExplicitBalance
      ?Math.max(0,Math.min(ent.amountCents,manualBalances[ent.id])-appliedCreditsAfterManual)
      :null;
     const creditOnlyRemainingCents=ent.amountCents-redeemedCents;
     let manualBalanceApplied=false;
     if(adjustedManualBalance!==null&&!expired&&manualWithinPeriod&&adjustedManualBalance<creditOnlyRemainingCents){
      redeemedCents=ent.amountCents-adjustedManualBalance;
      statementCreditRedeemedCents=redeemedCents;
      manualBalanceApplied=true;
     }

     let pendingChargeCents=0;
     if(totalQualifyingChargeCents>statementCreditRedeemedCents){
      pendingChargeCents=Math.min(ent.amountCents-statementCreditRedeemedCents,totalQualifyingChargeCents-statementCreditRedeemedCents);
     }

     const hasUnverifiedFunding=allActivities.some(a=>
      a.fundingType===FUNDING_TYPES.UNVERIFIED_FUNDING&&
      productMatchesBenefit(a.product,ent)&&
      matchesCardAndIdentity(a,ent,{requireCardMatch:false})&&
      a.occurredAtMs>=ent.periodStartMs&&a.occurredAtMs<=ent.expiresAtMs
     );

     const remainingCents=ent.amountCents-redeemedCents;
     const hasManualExplicitRef=manualFresh&&(manualRedeemedSet.has(ent.id)||manualUnusedSet.has(ent.id)||Object.hasOwn(manualBalances,ent.id));
     const membershipBillMatches=ent.kind===BENEFIT_KINDS.MEMBERSHIP_CREDIT&&
      directMembershipFresh&&
      !membershipBillConsumed&&
      membershipBillCurrency===ent.currency&&
      membershipBilledAtMs!==null&&
      membershipBilledAtMs>=ent.periodStartMs&&
      membershipBilledAtMs<=ent.expiresAtMs&&
      (!membershipEntitlementId||membershipEntitlementId===ent.id)&&
      (!ent.cardSlotId||membershipCardSlotId===ent.cardSlotId||membershipEntitlementId===ent.id);
     if(membershipBillMatches)membershipBillConsumed=true;
     let status;

     if(creditOnlyRemainingCents===0){
      status=BENEFIT_STATUSES.VERIFIED_REDEEMED;
      pendingChargeCents=0;
      reasons.push('statement_credit_posted');
     }else if(hasManualRedeemed){
      status=BENEFIT_STATUSES.VERIFIED_REDEEMED;
      redeemedCents=ent.amountCents;
      statementCreditRedeemedCents=ent.amountCents;
      pendingChargeCents=0;
      reasons.push('manual_redemption_confirmed');
      evidence.push(Object.freeze({source:'manual_confirmation',referenceId:manualResult.snapshot.confirmationId??'manual_latest',occurredAt:manualResult.freshness.observedAt,amountCents:ent.amountCents}));
     }else if(adjustedManualBalance===0&&!expired&&manualWithinPeriod){
      status=BENEFIT_STATUSES.VERIFIED_REDEEMED;
      redeemedCents=ent.amountCents;
      statementCreditRedeemedCents=ent.amountCents;
      pendingChargeCents=0;
      reasons.push('manual_balance_zero_confirmed');
      evidence.push(Object.freeze({source:'manual_confirmation',referenceId:manualResult.snapshot.confirmationId??'manual_latest',occurredAt:manualResult.freshness.observedAt,amountCents:0}));
     }else if(membershipBillMatches){
      status=BENEFIT_STATUSES.UNVERIFIED;
      pendingChargeCents=Math.max(pendingChargeCents,Math.min(remainingCents,directResult.membership.billedAmountCents));
      reasons.push('membership_billed_credit_pending');
      evidence.push(Object.freeze({source:'supported_api',referenceId:'membership_status',occurredAt:directResult.membershipFreshness.observedAt,amountCents:pendingChargeCents}));
     }else if(pendingChargeCents>0){
      status=BENEFIT_STATUSES.UNVERIFIED;
      reasons.push('charge_posted_credit_pending');
      if(state.ambiguousLateCredit)reasons.push('ambiguous_late_statement_credit');
      if(manualBalanceApplied){
       evidence.push(Object.freeze({source:'manual_confirmation',referenceId:manualResult.snapshot.confirmationId??'manual_latest',occurredAt:manualResult.freshness.observedAt,amountCents:adjustedManualBalance}));
      }
      for(const ch of matchingStatementCharges){
       evidence.push(Object.freeze({source:'statement_charge',referenceId:ch.id,occurredAt:ch.postedAt,amountCents:ch.amountCents,fundingType:FUNDING_TYPES.CARD_FUNDED}));
      }
     }else if(adjustedManualBalance!==null){
      if(adjustedManualBalance===0){
       status=BENEFIT_STATUSES.UNVERIFIED;
       reasons.push('expired_zero_balance_ambiguous');
      }else if(!expired&&manualWithinPeriod){
       status=BENEFIT_STATUSES.VERIFIED_UNUSED;
       reasons.push('manual_balance_confirmed');
      }else{
       status=BENEFIT_STATUSES.UNVERIFIED;
       reasons.push('manual_period_mismatch');
      }
      evidence.push(Object.freeze({source:'manual_confirmation',referenceId:manualResult.snapshot.confirmationId??'manual_latest',occurredAt:manualResult.freshness.observedAt,amountCents:Math.min(remainingCents,adjustedManualBalance)}));
     }else if(manualCurrencyMatches&&!manualBeforePeriod&&manualUnusedSet.has(ent.id)){
      if(!expired&&manualWithinPeriod){
       status=BENEFIT_STATUSES.VERIFIED_UNUSED;
       reasons.push('manual_unused_confirmed');
       evidence.push(Object.freeze({source:'manual_confirmation',referenceId:manualResult.snapshot.confirmationId??'manual_latest',occurredAt:manualResult.freshness.observedAt,amountCents:remainingCents}));
      }else{
       status=BENEFIT_STATUSES.UNVERIFIED;
       reasons.push('manual_period_mismatch');
      }
     }else if(statementResult.freshness.state==='fresh'&&statementResult.complete&&receiptResult.freshness.state==='fresh'&&receiptResult.complete&&!hasUnverifiedFunding&&started){
      if(hasManualExplicitRef&&!manualCurrencyMatches)reasons.push('manual_currency_mismatch');
      else if(hasManualExplicitRef&&manualBeforePeriod)reasons.push('manual_snapshot_before_period');
      status=BENEFIT_STATUSES.LIKELY_UNUSED;
      reasons.push('corroborated_fresh_statement_and_receipts_no_charge');
     }else{
      if(!started)reasons.push('entitlement_not_started');
      if(hasUnverifiedFunding)reasons.push('unverified_order_funding');
      if(state.ambiguousLateCredit)reasons.push('ambiguous_late_statement_credit');
      if(hasManualExplicitRef&&!manualCurrencyMatches)reasons.push('manual_currency_mismatch');
      else if(hasManualExplicitRef&&manualBeforePeriod)reasons.push('manual_snapshot_before_period');
      if(ent.kind===BENEFIT_KINDS.MEMBERSHIP_CREDIT&&directResult.membershipFreshness.state==='stale')reasons.push('stale_direct_api');
      if(manualResult.freshness.state==='stale')reasons.push('stale_manual_confirmation');
      if(statementResult.freshness.state==='stale')reasons.push('stale_statement_sync');
      if(receiptResult.freshness.state==='stale')reasons.push('stale_receipt_sync');
      if(statementResult.status==='ok'){
       reasons.push('absent_card_charge_not_proof_of_unused');
      }else if(!hasUnverifiedFunding&&started){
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

   const totalsByCurrency={};
   for(const r of results){
    if(!totalsByCurrency[r.currency]){
     totalsByCurrency[r.currency]={remainingCents:0,redeemedCents:0};
    }
    totalsByCurrency[r.currency].remainingCents+=r.remainingCents;
    totalsByCurrency[r.currency].redeemedCents+=r.redeemedCents;
   }
   const currencies=Object.keys(totalsByCurrency).sort();
   const orderedTotalsByCurrency={};
   for(const cur of currencies){
    orderedTotalsByCurrency[cur]=Object.freeze(totalsByCurrency[cur]);
   }
   const singleCurrency=currencies.length===1?currencies[0]:null;

   const summary=Object.freeze({
    totalEntitlements:results.length,
    verifiedRedeemed:results.filter(r=>r.status===BENEFIT_STATUSES.VERIFIED_REDEEMED).length,
    verifiedUnused:results.filter(r=>r.status===BENEFIT_STATUSES.VERIFIED_UNUSED).length,
    likelyUnused:results.filter(r=>r.status===BENEFIT_STATUSES.LIKELY_UNUSED).length,
    unverified:results.filter(r=>r.status===BENEFIT_STATUSES.UNVERIFIED).length,
    currency:singleCurrency,
    totalRemainingCents:currencies.length===0?0:(singleCurrency?orderedTotalsByCurrency[singleCurrency].remainingCents:null),
    totalRedeemedCents:currencies.length===0?0:(singleCurrency?orderedTotalsByCurrency[singleCurrency].redeemedCents:null),
    totalsByCurrency:Object.freeze(orderedTotalsByCurrency)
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

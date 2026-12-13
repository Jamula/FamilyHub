import {member} from '../policy.js';
import {buildHandoff,containsSensitiveData,validateVehicle} from './paybyphone.js';
import {listParking,saveParking,parkingReplay,cleanupParking} from './parking-store.js';
const json=(data,status=200)=>Response.json(data,{status,headers:{'cache-control':'no-store'}});
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const regions=new Set(['US','CA','UK','FR','CH','DE']);
const zoneFields=['code','label','region','currency','maxStayMinutes','allowExtend'];
const fields=['key','id','revision','zoneCode','vehicleId','durationMinutes','zoneVerifiedByUser','vehicleVerifiedByUser','startedAt','expiresAt','totalCostCents','currency','paymentConfirmed','confirmRoomVisibility'];
const error=message=>{throw Error(message);};
function exactKeys(value,allowed){
 if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(key=>!allowed.includes(key)))error('Unsupported parking fields.');
}
export function parkingCatalog(raw){
 if(typeof raw!=='string'||raw.length>20000)error('Parking catalog is not configured.');
 const config=JSON.parse(raw);exactKeys(config,['zones','vehicles']);
 if(!Array.isArray(config.zones)||!config.zones.length||config.zones.length>100||!Array.isArray(config.vehicles)||!config.vehicles.length||config.vehicles.length>10||containsSensitiveData(config))error('Invalid parking catalog.');
 const vehicles=config.vehicles.map(v=>{exactKeys(v,['id','label','plateHint']);return validateVehicle(v);});
 const zones=config.zones.map(z=>{
  exactKeys(z,zoneFields);
  if(typeof z.code!=='string'||!/^[A-Za-z0-9-]{2,16}$/.test(z.code)||typeof z.label!=='string'||!z.label.trim()||z.label.length>120||!regions.has(z.region)||typeof z.currency!=='string'||!/^[A-Z]{3}$/.test(z.currency)||!Number.isSafeInteger(z.maxStayMinutes)||z.maxStayMinutes<5||z.maxStayMinutes>10080||typeof z.allowExtend!=='boolean')error('Invalid configured parking zone.');
  return {...z,label:z.label.trim()};
 });
 if(new Set(zones.map(z=>z.code)).size!==zones.length||new Set(vehicles.map(v=>v.id)).size!==vehicles.length)error('Duplicate parking catalog entry.');
 return {zones,vehicles};
}
function selection(body,catalog){
 const zone=catalog.zones.find(z=>z.code===body.zoneCode),vehicle=catalog.vehicles.find(v=>v.id===body.vehicleId);
 if(!zone||!vehicle)error('Choose a configured zone and vehicle; verify the posted sign.');
 if(body.zoneVerifiedByUser!==true||body.vehicleVerifiedByUser!==true)error('Verify the posted zone and actual vehicle.');
 if(!Number.isSafeInteger(body.durationMinutes)||body.durationMinutes<5||body.durationMinutes>zone.maxStayMinutes)error('Duration exceeds the configured parking limits.');
 return {zone,vehicle};
}
function timestamp(value){
 if(typeof value!=='string'||! /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(value)||!Number.isSafeInteger(Date.parse(value)))error('Use an ISO date/time with an explicit timezone.');
 if(new Date(value.slice(0,10)+'T00:00:00Z').toISOString().slice(0,10)!==value.slice(0,10))error('Use a valid calendar date.');
 return Date.parse(value);
}
function configuredCatalog(env){
 try{return parkingCatalog(env.PARKING_CATALOG);}catch{return null;}
}
export async function parkingAPI(request,env,user,now=Date.now()){
 const known=member(user?.email);
 if(!known||known.id!==user.id||known.role!==user.role||known.role!=='owner'||user.active===false)return json({error:'Verified owner identity required.'},403);
 if(env.PARKING_ENABLED!=='true')return json({error:'Parking assistance is disabled.'},404);
 const path=new URL(request.url).pathname;
 if(!['/api/parking','/api/parking/config','/api/parking/prepare','/api/parking/record','/api/parking/extend','/api/parking/cancel'].includes(path))return json({error:'Not found'},404);
 if(request.method!=='GET'&&(request.method!=='POST'||request.headers.get('origin')!==new URL(request.url).origin))return json({error:'Origin rejected'},403);
 if(request.method==='GET'){
  if(path==='/api/parking/config'){
   const catalog=configuredCatalog(env);
   return catalog?json({...catalog,directPaymentSupported:false,reminderCadenceMinutes:15}):json({error:'Parking catalog unavailable. No action was performed.'},503);
  }
  if(path!=='/api/parking')return json({error:'Not found'},404);
  try{await cleanupParking(env.DB,now);return json({sessions:await listParking(env.DB,user.id,now)});}catch{return json({error:'Parking storage unavailable. Retry the same request; do not repeat checkout.'},503);}
 }
 if(!['/api/parking/prepare','/api/parking/record','/api/parking/extend','/api/parking/cancel'].includes(path))return json({error:'Not found'},404);
 if(request.headers.get('content-type')?.split(';',1)[0].trim().toLowerCase()!=='application/json')return json({error:'JSON required'},415);
 const raw=await request.text();if(raw.length>3000)return json({error:'Parking request too large.'},413);
 let body,selectionData,canonical;
 try{
  body=JSON.parse(raw);exactKeys(body,[...fields,'operation']);
  // Generated UUIDs are validated separately; the rest of the payload accepts no credentials.
  const {id,key,...details}=body;
  if(containsSensitiveData(details))error('Card details and account secrets are not accepted.');
  if(path==='/api/parking/prepare'){
   exactKeys(body,['zoneCode','vehicleId','durationMinutes','zoneVerifiedByUser','vehicleVerifiedByUser','operation']);
   const catalog=configuredCatalog(env);
   if(!catalog)return json({error:'Parking catalog unavailable. No action was performed.'},503);
   selectionData=selection(body,catalog);
   const operation=body.operation??'start';
   if(!['start','extend'].includes(operation)||operation==='extend'&&!selectionData.zone.allowExtend)error('Unsupported parking operation or extension not allowed.');
   const handoff=buildHandoff({...selectionData,durationMinutes:body.durationMinutes,operation,totalCostCents:null,currency:selectionData.zone.currency});
   return json({handoff,note:'Not paid or reserved by FamilyHub. Verify the exact final cost, vehicle, zone and duration in PayByPhone before paying.'});
  }
  if(typeof key!=='string'||typeof id!=='string'||!uuid.test(key)||!uuid.test(id))error('A request key and session UUID are required.');
  const action=path.split('/').at(-1);
  if(action==='cancel'){
   exactKeys(body,['key','id','revision']);
   if(!Number.isSafeInteger(body.revision)||body.revision<1)error('Refresh the session revision.');
   canonical={action,id,revision:body.revision};
  }else{
   exactKeys(body,action==='record'?fields.filter(f=>f!=='revision'):fields);
   if(typeof body.zoneCode!=='string'||typeof body.vehicleId!=='string'||body.zoneVerifiedByUser!==true||body.vehicleVerifiedByUser!==true)error('Verify the posted zone and actual vehicle.');
   if(!Number.isSafeInteger(body.durationMinutes)||body.durationMinutes<5||body.durationMinutes>10080)error('Duration exceeds the configured parking limits.');
   if(body.paymentConfirmed!==true||body.confirmRoomVisibility!==true)error('Confirm successful PayByPhone checkout and parents-room sharing.');
   const startedAt=timestamp(body.startedAt),expiresAt=timestamp(body.expiresAt);
   if(expiresAt<=startedAt||expiresAt-startedAt!==body.durationMinutes*60000)error('Enter the confirmed session window and total duration.');
   if(!Number.isSafeInteger(body.totalCostCents)||body.totalCostCents<0||body.totalCostCents>1000000||typeof body.currency!=='string'||!/^[A-Z]{3}$/.test(body.currency))error('Enter the actual cumulative paid total in minor units and the configured currency.');
   if(action==='extend'&&(!Number.isSafeInteger(body.revision)||body.revision<1))error('Extension not allowed or session revision missing.');
   canonical={action,id,revision:action==='record'?null:body.revision,vehicleId:body.vehicleId,zoneCode:body.zoneCode,startedAt,expiresAt,totalCostCents:body.totalCostCents,currency:body.currency};
  }
 }catch(e){return json({error:e instanceof SyntaxError?'Invalid JSON':e.message},400);}
 const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(canonical)));
 const digest=Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
 try{
  const previous=await parkingReplay(env.DB,user.id,body.key,digest);
  if(!previous&&canonical.action!=='cancel'){
   const catalog=configuredCatalog(env);
   if(!catalog)return json({error:'Parking catalog unavailable. No action was performed.'},503);
   try{
    selectionData=selection(body,catalog);
    if(body.currency!==selectionData.zone.currency)error('Enter the actual cumulative paid total in minor units and the configured currency.');
    if(canonical.action==='extend'&&!selectionData.zone.allowExtend)error('Extension not allowed or session revision missing.');
   }catch(e){return json({error:e.message},400);}
  }
  if(!previous&&canonical.action!=='cancel'&&(canonical.startedAt>now||canonical.startedAt<now-7*86400000||canonical.expiresAt<=now))return json({error:'Enter a recent, non-future start and a future expiry.'},400);
  const result=previous??await saveParking(env.DB,{...canonical,region:selectionData?.zone.region,owner:user.id,key:body.key,digest,now});
  return result.ok?json(result):json({error:result.error},result.status);
 }catch{return json({error:'Parking save is uncertain. Retry the identical request key and details; do not repeat PayByPhone checkout.'},503);}
}

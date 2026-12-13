const $=id=>document.getElementById(id);
let sessions=[],pending=null,busy=false,authorized=false,catalogReady=false;
const storageKey='familyhub-parking-pending';
const status=text=>{$('parking-status').textContent=text;};
function lock(){
 $('parking-selection').disabled=busy||!!pending||!authorized||!catalogReady;
 $('parking-report-fields').disabled=busy||!!pending||!authorized||!catalogReady;
 $('parking-refresh').disabled=busy;
 $('parking-retry').disabled=busy||!authorized;
 for(const button of $('parking-sessions').querySelectorAll('button'))button.disabled=busy||!!pending||!authorized;
 $('parking-recovery').hidden=!pending||!authorized;
 $('parking-pending').textContent=pending&&authorized?JSON.stringify(pending.body,null,2):'';
}
function resetAttestations(){
 $('parking-zone-verified').checked=false;$('parking-vehicle-verified').checked=false;$('parking-paid').checked=false;$('parking-consent').checked=false;
 $('parking-handoff').hidden=true;
}
function deny(){
 authorized=false;catalogReady=false;sessions=[];resetAttestations();
 $('parking-controls').hidden=true;
 for(const id of ['parking-sessions','parking-existing','parking-zone','parking-vehicle'])$(id).replaceChildren();
 $('parking-summary').textContent='';lock();
}
async function call(path,body){
 const response=await fetch('/api/parking'+path,{method:body?'POST':'GET',redirect:'manual',headers:body?{'content-type':'application/json'}:{},body:body?JSON.stringify(body):undefined});
 if(response.type==='opaqueredirect'||response.redirected||response.status>=300&&response.status<400||['text/html','application/xhtml+xml'].includes(response.headers.get('content-type')?.split(';',1)[0].trim().toLowerCase())){
  deny();const err=Error('Sign in to Family Hub again before using parking. The original recovery request is preserved in this tab.');err.status=401;throw err;
 }
 if([401,403,404].includes(response.status))deny();
 const data=await response.json();
 if(!response.ok){
  const err=Error(data.error||'Parking request failed.');err.status=response.status;throw err;
 }
 return data;
}
function selected(){
 return {zoneCode:$('parking-zone').value,vehicleId:$('parking-vehicle').value,durationMinutes:Number($('parking-duration').value),zoneVerifiedByUser:$('parking-zone-verified').checked,vehicleVerifiedByUser:$('parking-vehicle-verified').checked};
}
function render(){
 const host=$('parking-sessions'),select=$('parking-existing');
 host.replaceChildren();select.replaceChildren(new Option('Record new session',''));
 for(const session of sessions){
  const article=document.createElement('article'),description=document.createElement('p');
  const active=session.status==='active'&&session.expiresAt>Date.now();
  description.textContent=`${session.zoneCode} / ${session.vehicleId}: ${active?'active':session.status==='cancelled'?'cancelled':'expired'}, ${new Date(session.expiresAt).toISOString()}, reported paid ${session.totalCostCents} ${session.currency} minor units. User-reported, not provider-verified.`;
  article.append(description);
  if(active){
   select.append(new Option(`${session.zoneCode} / ${session.vehicleId} (revision ${session.revision})`,session.id));
   const cancel=document.createElement('button');cancel.type='button';cancel.textContent='Cancel Hub reminders (no refund)';
   cancel.onclick=()=>mutate('/cancel',{id:session.id,revision:session.revision});
   article.append(cancel);
  }
  host.append(article);
 }
 if(!sessions.length)host.textContent='No reported sessions.';
 lock();
}
async function refresh(){
 resetAttestations();catalogReady=false;lock();
 pending=JSON.parse(sessionStorage.getItem(storageKey)||'null');
 if(pending&&(!['/record','/extend','/cancel'].includes(pending.path)||!pending.body))throw Error('Invalid saved parking request. Clear this tab storage before saving.');
 sessions=(await call('')).sessions;
 authorized=true;
 $('parking-controls').hidden=false;render();
 let config;
 try{config=await call('/config');}catch(e){
  if(!authorized)throw e;
  status('Parking catalog unavailable: '+e.message+' Existing reminders can still be cancelled; new reports and handoffs are disabled.');
  return false;
 }
 $('parking-zone').replaceChildren(...config.zones.map(z=>new Option(`${z.code} - ${z.label} (${z.region})`,z.code)));
 $('parking-vehicle').replaceChildren(...config.vehicles.map(v=>new Option(`${v.label} (${v.plateHint})`,v.id)));
 catalogReady=true;lock();return true;
}
async function recover(){
 if(!pending||busy||!authorized)return;
 busy=true;lock();
 try{
  await call(pending.path,pending.body);
  sessionStorage.removeItem(storageKey);pending=null;
  $('parking-paid').checked=false;$('parking-consent').checked=false;
  status('Session saved. Reminders are best-effort; no payment was made by FamilyHub.');
  try{sessions=(await call('')).sessions;render();}catch(e){status('Session saved, but refresh failed: '+e.message);}
 }catch(e){
  if([400,409,413].includes(e.status)){
   sessionStorage.removeItem(storageKey);pending=null;
   $('parking-paid').checked=false;$('parking-consent').checked=false;
   status('Save rejected: '+e.message+' Refresh and review before making a new request.');
  }else status('Save not confirmed: '+e.message+' Keep this tab and retry the original save, not checkout.');
 }finally{busy=false;lock();}
}
async function mutate(path,body){
 if(busy||pending||!authorized||!catalogReady&&path!=='/cancel')return;
 pending={path,body:{...body,key:crypto.randomUUID()}};
 try{sessionStorage.setItem(storageKey,JSON.stringify(pending));}
 catch{pending=null;status('Cannot save a recovery key in this browser tab. No request was sent.');return;}
 await recover();
}
$('parking-prepare').onsubmit=async event=>{
 event.preventDefault();if(busy||pending||!authorized||!catalogReady)return;
 busy=true;lock();$('parking-handoff').hidden=true;
 try{
  const {handoff,note}=await call('/prepare',{...selected(),durationMinutes:Number($('parking-buy-minutes').value),operation:$('parking-extend-handoff').checked?'extend':'start'});
  $('parking-summary').textContent=`${handoff.instructions}\nFinal cost: unknown until official checkout.\n${note}`;
  if(!['https://m.paybyphone.com/','https://m.paybyphone.fr/','https://m.paybyphone.ch/'].includes(handoff.url))throw Error('Unsupported official handoff URL.');
  $('parking-open').href=handoff.url;$('parking-handoff').hidden=false;
  status('Review the details. Opening PayByPhone does not record payment or schedule reminders.');
 }catch(e){status(e.message);}finally{busy=false;lock();}
};
$('parking-report').onsubmit=async event=>{
 event.preventDefault();
 const existing=sessions.find(s=>s.id===$('parking-existing').value);
 await mutate(existing?'/extend':'/record',{...selected(),id:existing?.id||crypto.randomUUID(),...(existing?{revision:existing.revision}:{}),startedAt:$('parking-start').value,expiresAt:$('parking-expiry').value,totalCostCents:Number($('parking-amount').value),currency:$('parking-currency').value,paymentConfirmed:$('parking-paid').checked,confirmRoomVisibility:$('parking-consent').checked});
};
$('parking-existing').onchange=()=>{
 resetAttestations();
 const existing=sessions.find(s=>s.id===$('parking-existing').value);if(!existing)return;
 $('parking-zone').value=existing.zoneCode;$('parking-vehicle').value=existing.vehicleId;
 $('parking-start').value=new Date(existing.startedAt).toISOString();$('parking-currency').value=existing.currency;
};
for(const id of ['parking-zone','parking-vehicle','parking-buy-minutes','parking-extend-handoff','parking-duration','parking-start','parking-expiry','parking-amount','parking-currency'])$(id).oninput=$(id).onchange=()=>{
 $('parking-handoff').hidden=true;$('parking-paid').checked=false;
 if(id==='parking-zone')$('parking-zone-verified').checked=false;
 if(id==='parking-vehicle')$('parking-vehicle-verified').checked=false;
};
$('parking-retry').onclick=recover;
$('parking-refresh').onclick=async()=>{
 if(busy)return;busy=true;lock();
 try{if(await refresh())status('Only confirmed user-reported sessions are shown. Reminder delivery is best-effort.');}
 catch(e){status(e.message);}
 finally{busy=false;lock();}
};
await $('parking-refresh').onclick();

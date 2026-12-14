const $=id=>document.getElementById(id);let room='family',me,approxLocation=null,locationVersion=0,notificationRegistration='unknown',notificationEndpoint=null,notificationOperation=null,notificationVersion=0,notificationStatusVersion=0,drafts={family:'',parents:''},refreshVersion=0,switchingRoom=false,pendingActions=0,sessionLocked=false;
let privateVersion=0,recordListVersion=0,importVersion=0,importSnapshot=null,importPreparation=null,importMutations=0;const privateReadouts=[],recordVersions=new Map();
$('drive-status').setAttribute('role','status');
function invalidateImport(){
 ++importVersion;importSnapshot=null;importPreparation=null;$('import-consent').checked=false;$('import-consent').disabled=true;
}
invalidateImport();
$('drive-file').addEventListener('input',()=>{invalidateImport();if(!sessionLocked)$('drive-status').textContent='Finish entering the Drive file ID before confirming its private import.';});
$('drive-file').addEventListener('change',()=>{invalidateImport();return prepareImport();});
$('drive-file').addEventListener('blur',()=>prepareImport());
async function prepareImport(notice=''){
 if(sessionLocked||me?.role!=='owner'||importMutations)return;
 const fileId=$('drive-file').value.trim();
 if(importSnapshot?.fileId===fileId)return;
 if(importPreparation?.fileId===fileId)return importPreparation.promise;
 invalidateImport();const version=importVersion;
 const status=text=>{$('drive-status').textContent=(notice?notice+' ':'')+text;};
 if(!fileId){status('Enter a Drive file ID before confirming its private import.');return;}
 status('Checking this document before import confirmation...');
 const promise=(async()=>{
  try{
   const snapshot=await call('google/import-generation&fileId='+encodeURIComponent(fileId));
   if(sessionLocked||version!==importVersion||fileId!==$('drive-file').value.trim()||importMutations)return;
   if(snapshot?.fileId!==fileId||!Number.isSafeInteger(snapshot.generation)||snapshot.generation<0)throw Error('No matching current import snapshot was returned.');
   importSnapshot={fileId,generation:snapshot.generation};$('import-consent').checked=false;$('import-consent').disabled=false;
   status('Ready for a fresh confirmation to import this document privately.');
  }catch(error){
   if(sessionLocked||version!==importVersion||fileId!==$('drive-file').value.trim())return;
   status('Import confirmation unavailable: '+error.message+' Leave the file field to check again.');
  }finally{if(version===importVersion)importPreparation=null;}
 })();
 importPreparation={fileId,promise};return promise;
}
function clearPrivate({selection=false,question=false}={}){
 ++privateVersion;$('private-ai-consent').checked=false;$('private-answer').replaceChildren();
 for(const readout of privateReadouts)readout.textContent='';privateReadouts.length=0;
 if(selection)$('private-record').value='';if(question)$('private-question').value='';
}
function clearRecordList(){
 ++recordListVersion;recordVersions.clear();clearPrivate({selection:true});$('record-results').replaceChildren();$('private-record').replaceChildren(new Option('Choose an imported record',''));$('private-record').value='';
}
$('private-record').addEventListener('change',()=>clearPrivate());
$('private-question').addEventListener('input',()=>clearPrivate());
// Replace the legacy static notice before owner reminder controls become visible.
const reminderNotice=$('reminders')?.querySelector?.('p');
if(reminderNotice)reminderNotice.textContent='Reminders appear in the selected room. Subscribed members of that room may also receive a generic push alert without private details. No email is sent. Due reminders are checked every 15 minutes when the scheduled trigger is configured, and whenever someone opens a room.';
$('reminder-create').textContent='Schedule reminder';
const calendarZone=new Intl.DateTimeFormat('en-US',{timeZone:'America/Los_Angeles',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
function calendarBoundary(value){if(!/^\d{4}-\d{2}-\d{2}$/.test(value))throw Error('Choose valid start and end dates.');const [year,month,day]=value.split('-').map(Number),target=Date.UTC(year,month-1,day),date=new Date(target);if(date.getUTCFullYear()!==year||date.getUTCMonth()!==month-1||date.getUTCDate()!==day)throw Error('Choose valid start and end dates.');let instant=target;for(let i=0;i<3;i++){const parts=Object.fromEntries(calendarZone.formatToParts(new Date(instant)).filter(p=>p.type!=='literal').map(p=>[p.type,Number(p.value)])),local=Date.UTC(parts.year,parts.month-1,parts.day,parts.hour,parts.minute,parts.second),adjustment=target-local;instant+=adjustment;if(!adjustment)break;}return new Date(instant).toISOString();}
const sessionNotice='Your sign-in changed or expired. Reload this page to verify your account. If you submitted an external action, check its result before retrying.';
function lockSession(){
 if(sessionLocked)return;sessionLocked=true;++refreshVersion;++locationVersion;invalidateNotification();invalidateImport();clearRecordList();clearPrivate({question:true});me=undefined;room='family';drafts={family:'',parents:''};approxLocation=null;
 const panel=document.createElement('main');panel.className='app-shell';const heading=document.createElement('h1');heading.textContent='Verify your sign-in';
 const notice=document.createElement('p');notice.id='error';notice.textContent=sessionNotice;
 const reload=document.createElement('button');reload.type='button';reload.textContent='Reload and verify account';reload.onclick=()=>window.location.reload();
 panel.append(heading,notice,reload);document.body.replaceChildren(panel);
}
async function sameVerifiedIdentity(){
 try{
  const r=await fetch('/api/me',{method:'GET',credentials:'same-origin',cache:'no-store',redirect:'manual'});
  if(sessionLocked||r.type==='opaqueredirect'||r.status!==200||!r.headers.get('content-type')?.includes('application/json')){await r.body?.cancel().catch(()=>{});return false;}
  const current=await r.json();
  return !sessionLocked&&current?.id===me?.id&&current?.role===me?.role;
 }catch{return false;}
}
async function call(path,body,requestRoom=room){
 if(sessionLocked)throw Error(sessionNotice);
 const r=await fetch('/api/'+path.split('&')[0]+(path==='me'?'':'?room='+requestRoom+(path.includes('&')?'&'+path.split('&').slice(1).join('&'):'')),{method:body?'POST':'GET',credentials:'same-origin',cache:'no-store',redirect:'manual',headers:body?{'content-type':'application/json'}:{},body:body?JSON.stringify(body):undefined});
 if(sessionLocked)throw Error(sessionNotice);
 if(r.type==='opaqueredirect'||r.status===401||r.status>=300&&r.status<400||r.redirected||r.headers.get('content-type')?.includes('text/html')){await r.body?.cancel().catch(()=>{});lockSession();throw Error(sessionNotice);}
 if(r.status===403&&path!=='me'&&!await sameVerifiedIdentity()){lockSession();throw Error(sessionNotice);}
 if(sessionLocked)throw Error(sessionNotice);
 const data=await r.json();if(sessionLocked)throw Error(sessionNotice);if(!r.ok)throw Object.assign(Error(data.error||'Request failed'),{ownershipConflict:data.ownershipConflict===true});return data;
}
function p(text){const el=document.createElement('p');el.textContent=text;return el;}
async function loadRoom(targetRoom){
 const [messages,approvals,briefs,notices]=await Promise.all(['messages','approvals','briefs','notifications'].map(path=>call(path,undefined,targetRoom)));
 return {messages,approvals,briefs,notices};
}
function renderRoom({messages,approvals,briefs,notices}){$('briefs').replaceChildren();for(const b of briefs){const details=document.createElement('details');const summary=document.createElement('summary');summary.textContent=b.title+' · approved reference';details.append(summary,p(b.content),p(b.provenance));$('briefs').append(details);}$('notices').replaceChildren();for(const n of notices)$('notices').append(p(n.content));$('messages').replaceChildren();const earlier=document.createElement('details');const earlierTitle=document.createElement('summary');earlierTitle.textContent='Earlier messages ('+Math.max(0,messages.length-2)+')';earlier.append(earlierTitle);if(messages.length>2)$('messages').append(earlier);messages.forEach((m,i)=>{const a=document.createElement('article');a.dataset.user=String(m.author!=='Coordinator');const n=document.createElement('strong');n.textContent=m.author;a.append(n,p(m.content));(i<messages.length-2?earlier:$('messages')).append(a);});if(!messages.length)$('messages').append(p('Start with a question or an idea.'));$('room-note').textContent=room==='family'?'Everyone in Family can see this conversation.':'Only Cyrus and Anhaita can see this conversation.';$('approvals').replaceChildren();for(const a of approvals){const div=document.createElement('article');div.append(p(a.author+' · '+a.state),p(a.proposal));if(me.role==='owner'&&a.state==='pending')for(const state of ['approved','rejected']){const b=document.createElement('button');b.textContent=state;b.onclick=()=>act(async()=>{await call('approve',{id:a.id,state});await refresh();});div.append(b);} $('approvals').append(div);}for(const r of ['family','parents'])$(r).setAttribute('aria-pressed',String(room===r));}
async function refresh(){
 if(switchingRoom)return false;
 const targetRoom=room,version=++refreshVersion;
 let snapshot;try{snapshot=await loadRoom(targetRoom);}catch(error){if(sessionLocked)throw error;if(version!==refreshVersion||targetRoom!==room)return false;throw error;}
 if(version!==refreshVersion||targetRoom!==room||switchingRoom)return false;
 renderRoom(snapshot);return true;
}
async function switchRoom(nextRoom){
 if(nextRoom===room||switchingRoom)return;
 switchingRoom=true;++refreshVersion;
 try{
  const snapshot=await loadRoom(nextRoom);
  // Commit audience, draft and rendered conversation together, only after all reads succeed.
  drafts[room]=$('content').value;room=nextRoom;$('content').value=drafts[room]||'';
  $('attach-location').checked=false;clearPrivate({question:true});
  renderRoom(snapshot);
 }finally{switchingRoom=false;}
}
const notificationButtonIds=['enable-notifications','disable-notifications','test-notifications'];
function actionButtons(buttons=document.querySelectorAll('button')){buttons.forEach(b=>b.disabled=pendingActions>0||!!notificationOperation&&notificationButtonIds.includes(b.id));}
async function act(fn){if(sessionLocked)return;pendingActions++;$('error').textContent='';document.querySelectorAll('button').forEach(b=>b.disabled=true);try{await fn();}catch(e){$('error').textContent=sessionLocked?sessionNotice:e.message;}finally{pendingActions--;actionButtons();}}
for(const r of ['family','parents'])$(r).onclick=()=>act(()=>switchRoom(r));
$('content').addEventListener('input',()=>{drafts[room]=$('content').value;});
$('compose').onsubmit=e=>{e.preventDefault();act(async()=>{try{const content=$('content').value+($('attach-location').checked&&approxLocation?'\nApproximate current location (shared explicitly for this request): '+approxLocation:'');await call('chat',{content});$('attach-location').checked=false;$('content').value='';drafts[room]='';}finally{await refresh();}});};
$('propose').onclick=()=>act(async()=>{const content=$('content').value.trim();if(!content)throw Error('Describe the exact proposed action.');await call('propose',{content});$('content').value='';drafts[room]='';await refresh();});
act(async()=>{me=await call('me');$('identity').textContent='Welcome, '+me.name+' · '+me.role;$('parents').hidden=me.role==='child';$('status').textContent=me.aiEnabled?'Your coordinator is ready.':'Coordinator activation pending.';await refresh();if(me.role==='owner'){$('google').hidden=false;$('actions').hidden=false;$('reminders').hidden=false;$('advanced-tab').hidden=false;document.querySelectorAll('[data-owner]').forEach(e=>e.hidden=false);try{await googleStatus();}catch(error){if(sessionLocked)throw error;$('error').textContent=error.message;}await listActions();await listReminders();}});

async function googleConnectionStatus(){const state=await call('google/status');$('google-state').textContent=state.connected?('Google connected · '+((state.scopes||'').includes('gmail.send')?'calendar/email permissions granted':'read only')):'Google '+(state.configured?'ready to authorize':'setup pending');$('google-connect').disabled=!state.configured;$('google-disconnect').disabled=!state.connected;}
async function googleStatus(){try{await googleConnectionStatus();}catch(error){if(sessionLocked)throw error;$('google-state').textContent='Google connection status unverified. Reload to check.';await recoverRecordList(error);}await listRecords();}
$('google-connect').onclick=()=>act(async()=>{const r=await call('google/connect',{});window.location.assign(r.authorizationUrl);});
$('google-disconnect').onclick=()=>act(async()=>{invalidateImport();++importMutations;clearRecordList();try{try{await call('google/disconnect',{});}catch(error){if(sessionLocked)throw error;try{await googleConnectionStatus();}catch(statusError){if(sessionLocked)throw statusError;$('google-state').textContent='Google connection status unverified. Reload to check.';error=Error(error.message+' Connection status refresh failed: '+statusError.message+'.');}await recoverRecordList(error);}await googleStatus();}finally{--importMutations;await prepareImport();}});
$('google-calendar').onclick=()=>act(async()=>{const start=$('calendar-start').value,end=$('calendar-end').value;if(!start||!end)throw Error('Choose start and end dates.');const r=await call('google/calendar&start='+encodeURIComponent(calendarBoundary(start))+'&end='+encodeURIComponent(calendarBoundary(end)));$('calendar-results').replaceChildren();for(const e of r.events)$('calendar-results').append(p((e.start.dateTime||e.start.date)+' · '+e.summary));if(!r.events.length)$('calendar-results').append(p('No events in this window.'));if(r.moreAvailable)$('calendar-results').append(p('More events exist; shorten the date window.'));});
$('google-import').onclick=()=>act(async()=>{
 const confirmed=$('import-consent').checked&&!$('import-consent').disabled,fileId=$('drive-file').value.trim(),snapshot=importSnapshot;
 invalidateImport();++importMutations;
 try{
  if(!confirmed)throw Error('Confirm this document’s private import first.');
  if(!snapshot||snapshot.fileId!==fileId)throw Error('Wait for this document’s current import snapshot, then confirm again.');
  clearRecordList();try{await call('google/import',{fileId,expectedGeneration:snapshot.generation,confirmPrivateImport:true});}catch(error){await recoverRecordList(error);}await listRecords();
 }finally{--importMutations;await prepareImport();}
});

async function recoverRecordList(error){
 if(sessionLocked)throw error;
 try{await listRecords();}catch(refreshError){if(sessionLocked)throw refreshError;throw Error(error.message+' Record list refresh failed: '+refreshError.message+'. Reload before another action.');}
 throw error;
}
async function listRecords(){
 clearRecordList();const version=recordListVersion,rows=await call('google/records');if(sessionLocked||version!==recordListVersion)return;
 $('record-results').append(p('Hub copies remain after disconnect. You can delete them here even when Google is disabled; the Google source stays unchanged.'));
 for(const row of rows){
  recordVersions.set(row.id,row.source_modified);
  const title=row.title+' (source: '+row.source_id+')';
  $('private-record').append(new Option(title,row.id));
  const button=document.createElement('button');button.type='button';button.textContent='Read privately: '+title;
  button.onclick=()=>act(async()=>{const generation=privateVersion,r=await call('google/record&id='+encodeURIComponent(row.id));if(generation!==privateVersion||sessionLocked)return;const text=p(r.content);text.style.whiteSpace='pre-wrap';privateReadouts.push(text);$('record-results').append(text);});
  const label=document.createElement('label'),check=document.createElement('input');check.type='checkbox';
  label.append(check,document.createTextNode(' Delete only the Hub copy of '+title+'. Leave the Google source unchanged.'));
  const remove=document.createElement('button');remove.type='button';remove.textContent='Delete Hub copy: '+title;
  remove.onclick=()=>act(async()=>{
   $('drive-status').textContent='';
   const confirmed=check.checked;check.checked=false;if(!confirmed)throw Error('Confirm deleting this record’s Hub copy first.');
   invalidateImport();++importMutations;clearPrivate({selection:true});let notice='';
   try{
    try{await call('google/delete',{recordId:row.id,confirmPrivateDelete:true});}catch(error){await recoverRecordList(Error(error.message+' Deletion was not confirmed.'));}
    clearRecordList();notice='Hub copy deleted. The Google source is unchanged.';$('drive-status').textContent=notice;
    try{await listRecords();}catch(error){if(sessionLocked)throw error;throw Error('Hub copy deleted, but the record list could not refresh. Reload before another action.');}
   }finally{--importMutations;await prepareImport(notice);}
  });
  $('record-results').append(button,label,remove);
 }
}

$('google-verify').onclick=()=>act(async()=>{const r=await call('google/verify');$('drive-status').textContent=r.foldersChecked+' folders verified. '+r.note;});

$('authorize-actions').onclick=()=>act(async()=>{const r=await call('google/connect',{actions:true});window.location.assign(r.authorizationUrl);});
$('action-propose').onclick=()=>act(async()=>{const kind=$('action-kind').value;const payload=kind==='calendar'?{title:$('action-title').value,description:$('action-body').value,start:$('action-start').value,end:$('action-end').value,confirmFamilyVisibility:$('family-visibility').checked}:{subject:$('action-title').value,body:$('action-body').value,to:[...document.querySelectorAll('.recipient:checked')].map(e=>e.value)};await call('actions/propose',{kind,payload});await listActions();});
async function listActions(){const rows=await call('actions');$('action-list').replaceChildren();for(const a of rows){const box=document.createElement('article');box.append(p(a.kind+' · '+a.state+' · expires '+new Date(a.expires).toLocaleString()));const content=document.createElement('pre');content.style.whiteSpace='pre-wrap';content.textContent=JSON.stringify(JSON.parse(a.payload),null,2);box.append(content);if(a.state==='pending'){const label=document.createElement('label');const check=document.createElement('input');check.type='checkbox';label.append(check,document.createTextNode(' I approve this exact action and its recipients/visibility.'));const b=document.createElement('button');b.type='button';b.textContent='Approve and execute exact action';b.onclick=()=>act(async()=>{if(!check.checked)throw Error('Review and confirm this exact action first.');try{await call('actions/execute',{id:a.id,digest:a.digest,confirmExactAction:true});}finally{await listActions();}});box.append(label,b);}$('action-list').append(box);}}

$('private-ask').onclick=()=>act(async()=>{
 const confirmed=$('private-ai-consent').checked,recordId=$('private-record').value,sourceModified=recordVersions.get(recordId),question=$('private-question').value.trim();
 $('private-ai-consent').checked=false;$('private-answer').replaceChildren();const generation=++privateVersion;
 if(!confirmed)throw Error('Confirm sending this selected document and question to Cloudflare AI.');
 if(!recordId||!question)throw Error('Choose a record and enter a question.');
 if(typeof sourceModified!=='string'||!sourceModified)throw Error('Refresh or reimport the selected record before confirming a question.');
 const r=await call('private-ai',{recordId,sourceModified,question,confirmPrivateAI:true});if(generation!==privateVersion||sessionLocked)return;
 $('private-answer').append(p(r.answer),p('Source: '+r.source.title+' · modified '+r.source.modified+' · https://drive.google.com/file/d/'+r.source.id+'/view'),p(r.note));
});
$('reminder-create').onclick=()=>act(async()=>{await call('reminders',{room:$('reminder-room').value,content:$('reminder-content').value,due:$('reminder-due').value,confirmRoomVisibility:$('reminder-consent').checked});$('reminder-content').value='';$('reminder-consent').checked=false;await listReminders();});
async function listReminders(){const rows=await call('reminders');$('reminder-list').replaceChildren();for(const r of rows){const box=document.createElement('article');box.append(p(r.content),p(r.room+' · '+new Date(r.due).toLocaleString()+' · '+r.state));if(r.state==='pending'){const b=document.createElement('button');b.type='button';b.textContent='Cancel reminder';b.onclick=()=>act(async()=>{await call('reminders/cancel',{id:r.id});await listReminders();});box.append(b);}$('reminder-list').append(box);}}

function showView(view){if(view==='advanced'&&me?.role!=='owner')return;for(const key of ['chat','planner','settings','advanced'])$('view-'+key).hidden=key!==view;document.querySelectorAll('[data-view]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.view===view)));if(view!=='advanced')clearPrivate({question:true});if(view==='settings')refreshNotificationStatus(true);if(view==='chat'||view==='planner')refresh().catch(e=>{$('error').textContent=e.message;});}
document.querySelectorAll('[data-view]').forEach(b=>b.onclick=()=>showView(b.dataset.view));
$('enable-location').onclick=()=>{const version=++locationVersion;return deviceAct('enable-location',async()=>{approxLocation=null;$('attach-location').checked=false;$('location-attach-label').hidden=true;if(sessionLocked)throw Error(sessionNotice);if(!navigator.geolocation)throw Error('This browser does not support location.');$('location-state').textContent='Waiting for this device’s permission…';await new Promise((resolve,reject)=>navigator.geolocation.getCurrentPosition(pos=>{if(sessionLocked||version!==locationVersion){resolve();return;}approxLocation=pos.coords.latitude.toFixed(2)+', '+pos.coords.longitude.toFixed(2)+' (approximate; measured '+new Date().toLocaleTimeString()+')';$('location-state').textContent='Location ready. Approximate coordinates stay on this page until you attach them to a message.';$('location-attach-label').hidden=false;resolve();},err=>{if(sessionLocked||version!==locationVersion){resolve();return;}$('location-state').textContent=err.code===1?'Location permission is blocked. Allow location in this site’s browser settings to try again.':'Location unavailable. Try again when your device has a signal.';reject(Error('Location was not obtained.'));},{enableHighAccuracy:false,maximumAge:60000,timeout:10000}));},()=>version===locationVersion);};
$('clear-location').onclick=()=>{++locationVersion;approxLocation=null;$('attach-location').checked=false;$('location-attach-label').hidden=true;$('enable-location').disabled=pendingActions>0;$('location-state').textContent='Location cleared from this page. Browser permission can be revoked in site settings.';};
function decodeKey(value){return Uint8Array.from(atob(value.replace(/-/g,'+').replace(/_/g,'/')+'='.repeat((4-value.length%4)%4)),c=>c.charCodeAt(0));}
async function thisSubscription(){const registration=await navigator.serviceWorker.getRegistration('/');return registration?await registration.pushManager.getSubscription():null;}
function invalidateNotification(){++notificationVersion;notificationRegistration='unknown';notificationEndpoint=null;return notificationVersion;}
const notificationChannel='BroadcastChannel'in window?new window.BroadcastChannel('hub-notification-state'):null;
if(notificationChannel)notificationChannel.onmessage=event=>{if(!sessionLocked&&event.data==='changed'){invalidateNotification();refreshNotificationStatus();}};
function refreshNotificationStatus(invalidate=false){if(sessionLocked)return;if(invalidate&&!notificationOperation)invalidateNotification();const version=notificationVersion;notificationStatus().catch(()=>{if(!sessionLocked&&version===notificationVersion)$('notification-state').textContent='Device notification status unavailable.';});}
async function notificationStatus(){const version=notificationVersion,statusVersion=++notificationStatusVersion;if(sessionLocked)return;if(!('Notification'in window)||!('serviceWorker'in navigator)||!('PushManager'in window)){$('notification-state').textContent='Push notifications are not supported in this browser. On iPhone/iPad, open the installed Home Screen app.';return;}const sub=Notification.permission==='granted'&&await thisSubscription();if(sessionLocked||version!==notificationVersion||statusVersion!==notificationStatusVersion)return;const verified=sub&&sub.endpoint===notificationEndpoint;$('notification-state').textContent=Notification.permission==='denied'?'Notifications are blocked in this browser’s site settings.':!sub?'Notifications are off on this device.':verified&&notificationRegistration==='enabled'?'Notifications enabled on this device.':verified&&notificationRegistration==='disabled'?'Hub notifications are off; browser subscription cleanup is incomplete.':'Browser subscription exists. Enable notifications to verify registration for this account.';}
function notificationAct(fn){
 if(notificationOperation)return notificationOperation;
 $('enable-notifications').disabled=true;$('disable-notifications').disabled=true;$('test-notifications').disabled=true;
 // Invoke immediately so permission is requested in the original user gesture.
 notificationOperation=deviceAct('enable-notifications',fn).finally(()=>{notificationOperation=null;if(!sessionLocked){actionButtons(notificationButtonIds.map($));notificationChannel?.postMessage('changed');}});
 return notificationOperation;
}
$('enable-notifications').onclick=()=>notificationAct(async()=>{const version=invalidateNotification();notificationChannel?.postMessage('changed');try{if(!('Notification'in window)||!('serviceWorker'in navigator)||!('PushManager'in window))throw Error('This browser does not support push notifications here.');$('notification-state').textContent='Waiting for the browser’s notification permission prompt…';const permission=await Notification.requestPermission();if(permission!=='granted')throw Error('Allow notifications in this site’s browser settings to enable them.');const config=await call('push/config');const registration=await navigator.serviceWorker.register('/sw.js',{scope:'/'});await navigator.serviceWorker.ready;const sub=await registration.pushManager.getSubscription()||await registration.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:decodeKey(config.publicKey)});const endpoint=sub.endpoint;await call('push/subscribe',{endpoint,confirmNotifications:true});if(!sessionLocked&&version===notificationVersion){notificationEndpoint=endpoint;notificationRegistration='enabled';}}finally{await notificationStatus();}});
async function disableNotifications(){
 const version=invalidateNotification();notificationChannel?.postMessage('changed');
 try{
  const sub=await thisSubscription();if(!sub)return;
  let conflict;
  try{await call('push/disable',{endpoint:sub.endpoint});if(!sessionLocked&&version===notificationVersion){notificationRegistration='disabled';notificationEndpoint=sub.endpoint;}}catch(error){if(!error.ownershipConflict)throw error;conflict=error;}
  try{if(!await sub.unsubscribe())throw Error('Browser unsubscribe returned false');}catch{throw conflict||Error(version===notificationVersion&&notificationRegistration==='disabled'?'Hub notifications are off, but browser subscription cleanup failed. Try disabling again.':'Browser subscription cleanup failed; Hub registration is unverified. Try disabling again.');}
 }finally{await notificationStatus();}
}
$('disable-notifications').onclick=()=>notificationOperation?notificationOperation.then(()=>notificationAct(disableNotifications)):notificationAct(disableNotifications);
$('test-notifications').onclick=()=>{if(notificationOperation)return;const version=notificationVersion;return act(async()=>{const sub=await thisSubscription();if(sessionLocked||version!==notificationVersion||notificationOperation)return;if(!sub||notificationRegistration!=='enabled'||sub.endpoint!==notificationEndpoint)throw Error('Enable notifications for this device first.');const r=await call('push/test',{endpoint:sub.endpoint});if(!sessionLocked&&version===notificationVersion&&!notificationOperation)$('notification-state').textContent=r.accepted?'Test alert accepted by your browser’s push service. Check your device notifications.':'Test alert was not accepted.';});};
refreshNotificationStatus();
setInterval(async()=>{if(!me||pendingActions||switchingRoom||document.visibilityState!=='visible'||$('view-chat').hidden&&$('view-planner').hidden)return;try{await refresh();}catch{}},60000);
document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible')refreshNotificationStatus(true);if(me&&!pendingActions&&!switchingRoom&&document.visibilityState==='visible'&&(!$('view-chat').hidden||!$('view-planner').hidden))refresh().catch(e=>{$('error').textContent=e.message;});});

async function deviceAct(id,fn,current=()=>true){if(sessionLocked)return;const button=$(id);button.disabled=true;$('error').textContent='';try{await fn();}catch(e){if(!sessionLocked&&current())$('error').textContent=e.message;}finally{if(!sessionLocked&&current())button.disabled=false;}}


const accessCheckLink=document.createElement('a');accessCheckLink.href='/access-check.html';accessCheckLink.textContent='Check my access';$('view-settings').append(accessCheckLink);

// Load daily task intake without adding private configuration to generated markup.
if(document.head){const tasksModule=document.createElement('script');tasksModule.type='module';tasksModule.src='/tasks.js';document.head.append(tasksModule);}
if(document.head){const benefitsModule=document.createElement('script');benefitsModule.type='module';benefitsModule.src='/benefits.js';document.head.append(benefitsModule);}
document.addEventListener('hub-session-locked',lockSession);

// Prepare an explicit coordinator draft; the user still reviews and sends it.
document.addEventListener('task-compose',event=>act(async()=>{
 const target=event.detail?.room,content=event.detail?.content;
 if(!['family','parents'].includes(target)||typeof content!=='string'||!content.trim()||content.length>4000)throw Error('Shorten this task handoff before opening it in Chat.');
 if(!me||target==='parents'&&me.role==='child')throw Error('This conversation is unavailable to your account.');
 if((target===room?$('content').value:drafts[target]||'').trim())throw Error('Finish or clear the existing draft in that conversation before opening a task.');
 await switchRoom(target);if(sessionLocked)throw Error(sessionNotice);
 $('content').value=content;drafts[target]=content;showView('chat');
}));

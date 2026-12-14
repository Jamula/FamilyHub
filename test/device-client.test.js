import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
const app=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
const html=await readFile(new URL('../public/index.html',import.meta.url),'utf8');
const settle=async()=>{for(let i=0;i<10;i++)await new Promise(r=>setImmediate(r));};
async function device({permission='default',supported=true,locationError,subscribeError=false,deferredLocation=false,missingLocation=false,failure,unsubscribeResult=true,deferredStages=[],ownershipConflict=false,channels,existingSubscription=false}={}){
 const elements={},all=[],requests=[],geoCalls=[],registrations=[],events=[],positions=[],listeners={},hubEndpoints=channels?.hubEndpoints??new Set();let active=existingSubscription;
 class Element{
  constructor(tag='div'){this.tag=tag;this.children=[];this.dataset={};this.style={};this.value='';this.checked=false;this.hidden=false;this.disabled=false;this.events={};this._text='';all.push(this);}
  set id(id){this._id=id;elements[id]=this;}get id(){return this._id;}
  set textContent(v){this._text=String(v);this.children=[];}get textContent(){return this._text+this.children.map(c=>typeof c==='string'?c:c.textContent).join(' ');}
  append(...c){this.children.push(...c);}replaceChildren(...c){this._text='';this.children=[...c];}setAttribute(){}addEventListener(n,fn){this.events[n]=fn;}
 }
 for(const m of html.matchAll(/<([\w-]+)\b([^>]*\bid="([^"]+)"[^>]*)>/g)){const e=new Element(m[1]);e.hidden=/\bhidden\b/.test(m[2]);e.id=m[3];}
 const tabs=['chat','planner','settings','advanced'].map(view=>{const e=new Element('button');e.dataset.view=view;return e;});
 const body=new Element('body');body.append(...Object.values(elements));
 const document={body,visibilityState:'visible',getElementById(id){const find=node=>node.id===id?node:node.children?.map(find).find(Boolean);return find(body)??null;},createElement:tag=>new Element(tag),createTextNode:s=>String(s),querySelectorAll:s=>s==='button'?all.filter(e=>e.tag==='button'):s==='[data-view]'?tabs:[],addEventListener(name,fn){listeners[name]=fn;}};
 const fail=stage=>{if(failure===stage)throw Error('Synthetic '+stage+' failure');};
 const gates=new Map(),wait=stage=>deferredStages.includes(stage)?new Promise(resolve=>gates.set(stage,resolve)):Promise.resolve();
 const subscription={endpoint:'https://wns2.notify.windows.com/synthetic-device',async unsubscribe(){events.push('browser-unsubscribe');fail('unsubscribe');if(unsubscribeResult)active=false;return unsubscribeResult;}};
 let currentSubscription=subscription;
 const registration={pushManager:{async getSubscription(){return active?currentSubscription:null;},async subscribe(options){events.push('browser-subscribe');await wait('browser-subscribe');fail('browser-subscribe');assert.equal(options.userVisibleOnly,true);active=true;return currentSubscription;}}};
 const notification={permission,async requestPermission(){events.push('permission');await wait('permission');return notification.permission;}};
 const navigator={geolocation:{getCurrentPosition(ok,fail,options){geoCalls.push(options);positions.push({ok,fail});if(deferredLocation)return;if(locationError)fail({code:locationError});else ok({coords:{latitude:12.34567,longitude:-98.76543}});}}};
 if(missingLocation)delete navigator.geolocation;
 const window={location:{reload(){}}};
 if(channels)window.BroadcastChannel=channels.Channel;
 if(supported){window.Notification=notification;window.PushManager=class{};navigator.serviceWorker={ready:wait('ready').then(()=>registration),async getRegistration(){return active?registration:null;},async register(path,options){events.push('browser-register');await wait('register');fail('register');registrations.push({path,options});return registration;}};}
 const fetch=async(path,options={})=>{
  const req={path,body:options.body?JSON.parse(options.body):undefined};requests.push(req);const route=path.split('?')[0];
  if(route==='/api/me')return Response.json({id:'iyanah',name:'Synthetic child',role:'child',aiEnabled:true});
  if(route==='/api/push/config'){await wait('config');fail('config');return Response.json({configured:true,publicKey:'BA'});}
  if(route==='/api/push/subscribe'){await wait('subscribe');if(subscribeError)return Response.json({error:'Disable the previous account first'},{status:409});hubEndpoints.add(req.body.endpoint);return Response.json({enabled:true});}
  if(route==='/api/push/disable'){events.push('server-disable');await wait('disable');fail('disable');if(ownershipConflict)return Response.json({error:'Disable notifications for the previous signed-in account first',disabled:false,ownershipConflict:true},{status:409});hubEndpoints.delete(req.body.endpoint);fail('disable-response');return Response.json({disabled:true});}
  if(route==='/api/push/test'){await wait('test');return Response.json({accepted:true});}
  if(route==='/api/chat')await wait('chat');
  return Response.json([]);
 };
 const context=vm.createContext({document,window,navigator,Notification:notification,fetch,Intl,Date,URL,Uint8Array,atob,setInterval(){},Option:class extends Element{}});
 vm.runInContext(app,context,{filename:fileURLToPath(new URL('../public/app.js',import.meta.url))});await settle();
 return {elements,requests,geoCalls,registrations,events,notification,positions,hubEndpoints,defer(stage){deferredStages.push(stage);},release(stage){gates.get(stage)();},replaceSubscription(){currentSubscription={...subscription,endpoint:'https://wns2.notify.windows.com/replaced-device'};},removeSubscription(){active=false;},recover(){failure=undefined;subscribeError=false;unsubscribeResult=true;},lock(){listeners['hub-session-locked']();},async settings(){tabs.find(tab=>tab.dataset.view==='settings').onclick();await settle();},async visible(){document.visibilityState='visible';listeners.visibilitychange();await settle();},async status(){await vm.runInContext('notificationStatus()',context);},async click(id){await elements[id].onclick();await settle();},async send(content,attach){elements.content.value=content;elements['attach-location'].checked=attach;elements.compose.onsubmit({preventDefault(){}});await settle();}};
}
test('location is never acquired in the background and attaches rounded coordinates only by selection',async()=>{
 const d=await device();assert.equal(d.geoCalls.length,0);const beforeLocation=d.requests.length;await d.click('enable-location');assert.equal(d.requests.length,beforeLocation);assert.equal(d.geoCalls.length,1);assert.equal(d.geoCalls[0].enableHighAccuracy,false);assert.equal(d.geoCalls[0].timeout,10000);assert.equal(d.geoCalls[0].maximumAge,60000);
 await d.send('No location selected',false);assert.equal(d.requests.findLast(r=>r.path.startsWith('/api/chat')).body.content,'No location selected');
 await d.send('Selected this time',true);const text=d.requests.findLast(r=>r.path.startsWith('/api/chat')).body.content;assert.match(text,/12\.35, -98\.77/);assert.doesNotMatch(text,/12\.34567|98\.76543/);assert.equal(d.elements['attach-location'].checked,false);
 await d.send('Next message',false);assert.equal(d.requests.findLast(r=>r.path.startsWith('/api/chat')).body.content,'Next message');
 await d.click('clear-location');await d.send('After clearing',true);assert.equal(d.requests.findLast(r=>r.path.startsWith('/api/chat')).body.content,'After clearing');assert.equal(d.elements['location-attach-label'].hidden,true);assert.equal(d.geoCalls.length,1);
});
test('opening Settings clears private input and refreshes notification verification',async()=>{
 const d=await device({permission:'granted'});await d.click('enable-notifications');
 assert.match(d.elements['notification-state'].textContent,/Notifications enabled/);
 d.elements['private-question'].value='Synthetic question';d.elements['private-ai-consent'].checked=true;d.elements['private-answer'].textContent='Synthetic answer';
 await d.settings();
 assert.equal(d.elements['private-question'].value,'');assert.equal(d.elements['private-ai-consent'].checked,false);assert.equal(d.elements['private-answer'].textContent,'');
 assert.match(d.elements['notification-state'].textContent,/verify registration/);
});
test('denied or unavailable location sends no coordinates and permits a normal message',async()=>{
 for(const code of [1,2,3]){const d=await device({locationError:code});await d.click('enable-location');assert.match(d.elements['location-state'].textContent,code===1?/blocked/:/unavailable/);assert.match(d.elements.error.textContent,/not obtained/);await d.send('Synthetic message',true);assert.equal(d.requests.findLast(r=>r.path.startsWith('/api/chat')).body.content,'Synthetic message');}
});
test('unsupported or denied notifications never register a device or send a test',async()=>{
 for(const options of [{supported:false},{permission:'denied'},{permission:'default'}]){const d=await device(options);assert.equal(d.requests.some(r=>r.path.includes('/push/')),false);await d.click('enable-notifications');assert.equal(d.registrations.length,0);assert.equal(d.requests.some(r=>r.path.includes('/push/')),false);await d.click('test-notifications');assert.equal(d.requests.some(r=>r.path.includes('/push/test')),false);}
});
test('notification permission precedes registration; test is explicit and disable removes both registrations',async()=>{
 const d=await device({permission:'granted'});assert.equal(d.events.length,0);await d.click('enable-notifications');assert.equal(d.events[0],'permission');assert.ok(d.events.includes('browser-register'));assert.ok(d.events.indexOf('permission')<d.events.indexOf('browser-register'));assert.equal(d.registrations[0].path,'/sw.js');assert.equal(d.registrations[0].options.scope,'/');
 const sub=d.requests.find(r=>r.path.includes('/push/subscribe'));assert.equal(sub.body.confirmNotifications,true);assert.deepEqual(Object.keys(sub.body).sort(),['confirmNotifications','endpoint']);assert.equal(d.requests.some(r=>r.path.includes('/push/test')),false);
 await d.click('test-notifications');assert.equal(d.requests.filter(r=>r.path.includes('/push/test')).length,1);assert.match(d.elements['notification-state'].textContent,/accepted/);
 await d.click('disable-notifications');assert.ok(d.events.includes('server-disable'));assert.ok(d.events.includes('browser-unsubscribe'));assert.ok(d.events.indexOf('server-disable')<d.events.indexOf('browser-unsubscribe'));assert.match(d.elements['notification-state'].textContent,/off/);
});
test('rejected shared-device subscription cannot claim enabled or send an automatic test',async()=>{
 const d=await device({permission:'granted',subscribeError:true});await d.click('enable-notifications');assert.match(d.elements.error.textContent,/previous account/);assert.doesNotMatch(d.elements['notification-state'].textContent,/enabled on this device/);assert.equal(d.requests.some(r=>r.path.includes('/push/test')),false);
});
test('clear invalidates both late location success and error callbacks',async()=>{
 for(const outcome of ['ok','fail']){
  const d=await device({deferredLocation:true});const pending=d.click('enable-location');await d.click('clear-location');
  if(outcome==='ok')d.positions[0].ok({coords:{latitude:12.34567,longitude:-98.76543}});else d.positions[0].fail({code:1});
  await pending;assert.match(d.elements['location-state'].textContent,/cleared/);assert.equal(d.elements['location-attach-label'].hidden,true);assert.equal(d.elements.error.textContent,'');
  await d.send('After pending clear',true);assert.equal(d.requests.findLast(r=>r.path.startsWith('/api/chat')).body.content,'After pending clear');
 }
});
test('failed reacquisition removes the previously attachable location',async()=>{
 for(const code of [1,2,3]){
  const d=await device({deferredLocation:true});let pending=d.click('enable-location');d.positions[0].ok({coords:{latitude:12.34567,longitude:-98.76543}});await pending;
  d.elements['attach-location'].checked=true;pending=d.click('enable-location');d.positions[1].fail({code});await pending;
  assert.equal(d.elements['attach-location'].checked,false);assert.equal(d.elements['location-attach-label'].hidden,true);
  await d.send('After failed reacquisition',true);assert.equal(d.requests.findLast(r=>r.path.startsWith('/api/chat')).body.content,'After failed reacquisition');
 }
});
test('session invalidation prevents a late location callback from reviving temporary state',async()=>{
 for(const outcome of ['ok','fail']){
  const d=await device({deferredLocation:true});const pending=d.click('enable-location');d.lock();
  if(outcome==='ok')d.positions[0].ok({coords:{latitude:12.34567,longitude:-98.76543}});else d.positions[0].fail({code:1});
  await pending;assert.doesNotMatch(d.elements['location-state'].textContent,/Location ready/);assert.equal(d.elements['location-attach-label'].hidden,true);assert.match(d.elements.error.textContent,/sign-in changed or expired/);
 }
});
test('a cleared acquisition cannot overwrite a newer explicit location',async()=>{
 const d=await device({deferredLocation:true});const old=d.click('enable-location');await d.click('clear-location');const current=d.click('enable-location');d.positions[1].ok({coords:{latitude:23.45678,longitude:-87.65432}});await current;d.positions[0].ok({coords:{latitude:12.34567,longitude:-98.76543}});await old;
 await d.send('New acquisition only',true);const text=d.requests.findLast(r=>r.path.startsWith('/api/chat')).body.content;assert.match(text,/23\.46, -87\.65/);assert.doesNotMatch(text,/12\.35|98\.77/);
});
test('missing geolocation leaves ordinary chat usable without coordinates',async()=>{
 const d=await device({missingLocation:true});await d.click('enable-location');assert.match(d.elements.error.textContent,/does not support location/);await d.send('No geolocation',true);assert.equal(d.requests.findLast(r=>r.path.startsWith('/api/chat')).body.content,'No geolocation');
});
test('partial subscribe failures never become enabled after a status refresh',async()=>{
 for(const options of [{failure:'config'},{failure:'register'},{failure:'browser-subscribe'},{subscribeError:true}]){
  const d=await device({permission:'granted',...options});await d.click('enable-notifications');await d.status();
  assert.doesNotMatch(d.elements['notification-state'].textContent,/Notifications enabled/);assert.match(d.elements.error.textContent,options.subscribeError?/previous account/:new RegExp('Synthetic '+options.failure+' failure'));assert.equal(d.requests.some(r=>r.path.includes('/push/test')),false);
  d.recover();await d.click('enable-notifications');assert.match(d.elements['notification-state'].textContent,/Notifications enabled/);assert.equal(d.requests.some(r=>r.path.includes('/push/test')),false);
 }
});
test('browser unsubscribe rejection or false result reports server disable and incomplete cleanup',async()=>{
 for(const options of [{failure:'unsubscribe'},{unsubscribeResult:false}]){
  const d=await device({permission:'granted',...options});await d.click('enable-notifications');await d.click('disable-notifications');
  assert.match(d.elements['notification-state'].textContent,/off.*browser.*cleanup/i);assert.match(d.elements.error.textContent,/browser/i);await d.status();assert.doesNotMatch(d.elements['notification-state'].textContent,/Notifications enabled/);
  await d.click('test-notifications');assert.equal(d.requests.some(r=>r.path.includes('/push/test')),false);
  d.recover();await d.click('disable-notifications');assert.match(d.elements['notification-state'].textContent,/Notifications are off on this device/);assert.equal(d.elements.error.textContent,'');
 }
});
test('server disable failure preserves browser subscription but invalidates verified Hub status',async()=>{
 for(const failure of ['disable','disable-response']){
  const d=await device({permission:'granted',failure});await d.click('enable-notifications');assert.equal(d.hubEndpoints.size,1);await d.click('disable-notifications');
  assert.match(d.elements.error.textContent,new RegExp(failure+' failure'));assert.equal(d.hubEndpoints.size,failure==='disable'?1:0);assert.equal(d.events.includes('browser-unsubscribe'),false);await d.status();
  assert.match(d.elements['notification-state'].textContent,/verify registration/);assert.doesNotMatch(d.elements['notification-state'].textContent,/Notifications enabled|Hub notifications are off/);
  d.recover();await d.click('enable-notifications');assert.match(d.elements['notification-state'].textContent,/Notifications enabled/);assert.equal(d.hubEndpoints.size,1);
 }
});
test('test after a successful disable does not contact the test endpoint',async()=>{
 const d=await device({permission:'granted'});await d.click('enable-notifications');await d.click('disable-notifications');await d.click('test-notifications');assert.equal(d.requests.some(r=>r.path.includes('/push/test')),false);assert.match(d.elements.error.textContent,/Enable notifications/);
});
test('clear immediately permits reacquisition and stale callbacks cannot unlock the newer request',async()=>{
 for(const outcome of ['ok','fail','rejected']){
  const d=await device({deferredLocation:true});const old=d.click('enable-location');if(outcome==='rejected')d.positions[0].fail({code:1});await d.click('clear-location');
  assert.equal(d.elements['enable-location'].disabled,false);const current=d.click('enable-location');assert.equal(d.elements['enable-location'].disabled,true);
  if(outcome==='ok')d.positions[0].ok({coords:{latitude:12,longitude:34}});else if(outcome==='fail')d.positions[0].fail({code:1});
  await old;assert.equal(d.elements['enable-location'].disabled,true);assert.match(d.elements['location-state'].textContent,/Waiting/);assert.equal(d.elements.error.textContent,'');
  d.positions[1].ok({coords:{latitude:23,longitude:45}});await current;assert.equal(d.elements['enable-location'].disabled,false);assert.match(d.elements['location-state'].textContent,/Location ready/);
 }
});
test('registration response verifies only its submitted endpoint after another tab replaces the subscription',async()=>{
 const d=await device({permission:'granted',deferredStages:['subscribe']});const pending=d.click('enable-notifications');await settle();
 assert.match(d.requests.find(r=>r.path.includes('/push/subscribe')).body.endpoint,/synthetic-device$/);d.replaceSubscription();d.release('subscribe');await pending;await d.status();
 assert.match(d.elements['notification-state'].textContent,/verify registration/);assert.doesNotMatch(d.elements['notification-state'].textContent,/Notifications enabled/);
});
test('disable serializes after pending enable without delaying the permission gesture',async()=>{
 for(const stage of ['permission','config','register','ready','browser-subscribe','subscribe'])for(const cleanupFails of [false,true]){
  const d=await device({permission:'granted',deferredStages:[stage],...(cleanupFails?{failure:'unsubscribe'}:{})});
  const enabling=d.click('enable-notifications');assert.equal(d.events[0],'permission');await settle();
  assert.equal(d.elements['disable-notifications'].disabled,true);const disabling=d.click('disable-notifications');await settle();assert.equal(d.events.includes('server-disable'),false);
  d.release(stage);await Promise.all([enabling,disabling]);assert.ok(d.events.includes('server-disable'));assert.ok(d.events.includes('browser-unsubscribe'));await d.status();
  assert.match(d.elements['notification-state'].textContent,cleanupFails?/Hub notifications are off.*cleanup/:/Notifications are off on this device/);assert.doesNotMatch(d.elements['notification-state'].textContent,/Notifications enabled/);
  assert.equal(d.elements['enable-notifications'].disabled,false);assert.equal(d.elements['disable-notifications'].disabled,false);
 }
});
test('wrong-owner disable revokes the browser subscription or stays unverified when cleanup fails',async()=>{
 for(const options of [{},{failure:'unsubscribe'},{unsubscribeResult:false}]){
  const d=await device({permission:'granted',ownershipConflict:true,...options});await d.click('enable-notifications');await d.click('disable-notifications');await d.status();
  assert.ok(d.events.includes('browser-unsubscribe'));
  if(Object.keys(options).length){assert.match(d.elements['notification-state'].textContent,/verify registration/);assert.match(d.elements.error.textContent,/previous signed-in account/);assert.doesNotMatch(d.elements['notification-state'].textContent,/Notifications enabled|Hub notifications are off/);}
  else{assert.match(d.elements['notification-state'].textContent,/Notifications are off on this device/);assert.equal(d.elements.error.textContent,'');}
 }
});
test('enable cannot start a second lifecycle operation while disable is pending',async()=>{
 const d=await device({permission:'granted',deferredStages:['disable']});await d.click('enable-notifications');const disabling=d.click('disable-notifications');await settle();
 assert.equal(d.elements['enable-notifications'].disabled,true);assert.equal(d.elements['disable-notifications'].disabled,true);
 const enabling=d.click('enable-notifications');assert.equal(d.events.filter(event=>event==='permission').length,1);d.release('disable');await Promise.all([disabling,enabling]);
 assert.match(d.elements['notification-state'].textContent,/Notifications are off on this device/);assert.equal(d.hubEndpoints.size,0);
 await d.click('enable-notifications');assert.equal(d.events.filter(event=>event==='permission').length,2);assert.match(d.elements['notification-state'].textContent,/Notifications enabled/);
});
function notificationTabs(){
 const peers=[],messages=[];
 return {messages,hubEndpoints:new Set(),Channel:class{
  constructor(name){this.name=name;peers.push(this);}
  postMessage(data){messages.push(data);for(const peer of peers)if(peer!==this&&peer.name===this.name)queueMicrotask(()=>peer.onmessage?.({data}));}
 }};
}
test('another tab lifecycle invalidates cached notification state without sharing device data',async()=>{
 const channels=notificationTabs(),first=await device({permission:'granted',failure:'unsubscribe',channels});
 await first.click('enable-notifications');await first.click('disable-notifications');assert.match(first.elements['notification-state'].textContent,/Hub notifications are off/);
 const second=await device({permission:'granted',channels});await second.click('enable-notifications');await settle();
 assert.equal(first.hubEndpoints.has('https://wns2.notify.windows.com/synthetic-device'),true);
 assert.match(first.elements['notification-state'].textContent,/verify registration/);assert.doesNotMatch(first.elements['notification-state'].textContent,/Hub notifications are off|Notifications enabled/);
 assert.ok(channels.messages.length>0);assert.ok(channels.messages.every(message=>message==='changed'));assert.equal(first.requests.some(request=>request.path.includes('/push/test')),false);
});
test('late lifecycle responses cannot restore verification invalidated by another tab',async()=>{
 for(const stage of ['subscribe','disable']){
  const channels=notificationTabs(),first=await device({permission:'granted',failure:'unsubscribe',channels});
  if(stage==='disable')await first.click('enable-notifications');
  first.defer(stage);const pending=first.click(stage==='subscribe'?'enable-notifications':'disable-notifications');await settle();
  const second=await device({permission:'granted',channels});await second.click('enable-notifications');first.release(stage);await pending;
  assert.match(first.elements['notification-state'].textContent,/verify registration/);
  if(stage==='disable'){assert.match(first.elements.error.textContent,/unverified/);assert.doesNotMatch(first.elements.error.textContent,/Hub notifications are off/);}
 }
});
test('Settings and visibility refresh changed subscriptions even without cross-tab messaging',async()=>{
 for(const event of ['settings','visible'])for(const change of ['replaceSubscription','removeSubscription','revoke']){
  const d=await device({permission:'granted'});await d.click('enable-notifications');
  if(change==='revoke')d.notification.permission='denied';else d[change]();
  await d[event]();assert.match(d.elements['notification-state'].textContent,change==='revoke'?/blocked/:change==='removeSubscription'?/Notifications are off/:/verify registration/);
  assert.equal(d.events.filter(item=>item==='permission').length,1);assert.equal(d.requests.some(request=>request.path.includes('/push/test')),false);
 }
});
test('ordinary action cleanup keeps notification lifecycle controls disabled',async()=>{
 for(const action of ['chat','test'])for(const stage of ['permission','disable']){
  const d=await device({permission:'granted',deferredStages:[action]});
  if(action==='test'||stage==='disable')await d.click('enable-notifications');
  d.defer(stage);
  const ordinary=action==='chat'?d.send('Synthetic overlapping chat',false):d.click('test-notifications');
  await settle();
  const lifecycle=d.click(stage==='permission'?'enable-notifications':'disable-notifications');await settle();
  d.release(action);await ordinary;await settle();
  assert.equal(d.elements['enable-notifications'].disabled,true);assert.equal(d.elements['disable-notifications'].disabled,true);
  d.release(stage);await lifecycle;
 }
});
test('notification cleanup leaves an unrelated pending location permission disabled',async()=>{
 const d=await device({permission:'granted',deferredLocation:true});const location=d.click('enable-location');
 await d.click('enable-notifications');assert.equal(d.elements['enable-location'].disabled,true);assert.equal(d.elements['test-notifications'].disabled,false);
 d.positions[0].ok({coords:{latitude:12.34567,longitude:-98.76543}});await location;assert.equal(d.elements['enable-location'].disabled,false);
});
test('test alerts cannot start during a lifecycle operation or overwrite a later disable',async()=>{
 for(const stage of ['permission','disable']){
  const d=await device({permission:'granted',deferredStages:[stage]});
  if(stage==='disable')await d.click('enable-notifications');
  const lifecycle=d.click(stage==='permission'?'enable-notifications':'disable-notifications');await settle();
  await d.click('test-notifications');assert.equal(d.requests.some(request=>request.path.includes('/push/test')),false);
  d.release(stage);await lifecycle;assert.match(d.elements['notification-state'].textContent,stage==='disable'?/Notifications are off/:/Notifications enabled/);
 }
 const d=await device({permission:'granted',deferredStages:['test']});await d.click('enable-notifications');const testing=d.click('test-notifications');await settle();
 await d.click('disable-notifications');d.release('test');await testing;assert.match(d.elements['notification-state'].textContent,/Notifications are off/);
});
test('a subscription found after reload requires explicit verification before a test alert',async()=>{
 const d=await device({permission:'granted',existingSubscription:true});assert.match(d.elements['notification-state'].textContent,/verify registration/);
 await d.click('test-notifications');assert.equal(d.requests.some(request=>request.path.includes('/push/test')),false);assert.match(d.elements.error.textContent,/Enable notifications/);
 await d.click('enable-notifications');await d.click('test-notifications');assert.equal(d.requests.filter(request=>request.path.includes('/push/test')).length,1);assert.match(d.elements['notification-state'].textContent,/accepted/);
});
test('failed or invalidated verification and replacement endpoints cannot send a test alert',async()=>{
 for(const scenario of ['subscribe','disable','disable-response','settings','replacement']){
  const d=await device({permission:'granted',subscribeError:scenario==='subscribe',failure:scenario.startsWith('disable')?scenario:undefined});
  await d.click('enable-notifications');
  if(scenario.startsWith('disable'))await d.click('disable-notifications');
  if(scenario==='settings')await d.settings();
  if(scenario==='replacement')d.replaceSubscription();
  await d.click('test-notifications');assert.equal(d.requests.some(request=>request.path.includes('/push/test')),false);assert.match(d.elements.error.textContent,/Enable notifications/);assert.doesNotMatch(d.elements['notification-state'].textContent,/Test alert accepted/);
 }
});

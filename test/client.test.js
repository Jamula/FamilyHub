import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
const appFile=fileURLToPath(new URL('../public/app.js',import.meta.url));

const app=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
const html=await readFile(new URL('../public/index.html',import.meta.url),'utf8');
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function deferred(){let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};}
async function client(person={name:'Owner',role:'owner',aiEnabled:true},initialIntercept=null){
 const all=[],elements={},listeners={},intervals=[],requests=[];
 class Element{
  constructor(tag='div'){this.tag=tag;this.children=[];this.dataset={};this.style={};this.attributes={};this.events={};this.value='';this.checked=false;this.disabled=false;this.hidden=false;this._text='';all.push(this);}
  set id(value){this._id=value;elements[value]=this;}get id(){return this._id;}
  set textContent(value){this._text=String(value);this.children=[];}
  get textContent(){return this._text+this.children.map(x=>typeof x==='string'?x:x.textContent).join(' ');}
  append(...children){this.children.push(...children);}
  replaceChildren(...children){this._text='';this.children=[...children];}
  setAttribute(name,value){this.attributes[name]=value;}
  addEventListener(name,fn){this.events[name]=fn;}
 }
 for(const match of html.matchAll(/<([\w-]+)\b([^>]*\bid="([^"]+)"[^>]*)>/g)){const el=new Element(match[1]);el.hidden=/\bhidden\b/.test(match[2]);elements[match[3]]=el;}
 const reminderNotice=new Element('p');reminderNotice.textContent=html.match(/<section id="reminders"[^>]*><p>([^<]*)<\/p>/)[1];elements.reminders.append(reminderNotice);elements.reminders.querySelector=selector=>selector==='p'?reminderNotice:null;
 const tabs=['chat','planner','settings','advanced'].map(view=>{const el=new Element('button');el.dataset.view=view;return el;});
 const body=new Element('body');body.append(...Object.values(elements));
 const document={body,visibilityState:'visible',getElementById:id=>elements[id],createElement:tag=>new Element(tag),createTextNode:text=>String(text),querySelectorAll:selector=>selector==='button'?all.filter(e=>e.tag==='button'):selector==='[data-view]'?tabs:[],addEventListener:(name,fn)=>{listeners[name]=fn;}};
 let intercept=null,currentPerson=person,messages={family:[{author:'Family',content:'Family current'}],parents:[{author:'Parent',content:'Parents current'}]},approvals={family:[],parents:[]};
 const response=value=>new Response(JSON.stringify(value),{headers:{'content-type':'application/json'}});
 const sandbox={document,window:{location:{reload(){}}},navigator:{},Intl,Date,URL,Option:class extends Element{constructor(text,value){super('option');this.textContent=text;this.value=value;}},setInterval:fn=>{intervals.push(fn);},fetch:async(url,options={})=>{
  const u=new URL(url,'https://hub.test'),entry={path:u.pathname,room:u.searchParams.get('room'),fileId:u.searchParams.get('fileId'),body:options.body?JSON.parse(options.body):undefined,options};requests.push(entry);
  const overridden=await intercept?.(entry)||await initialIntercept?.(entry);if(overridden)return overridden;
  const route=u.pathname.slice(5);return response(route==='me'?currentPerson:route==='google/status'?{configured:false,connected:false}:route==='messages'?messages[entry.room]:route==='approvals'?approvals[entry.room]:[]);
 }};
 vm.runInNewContext(app+'\n;globalThis.hooks={refresh,calendarBoundary,listRecords,getRoom:()=>room};',sandbox,{filename:appFile});
 for(let i=0;i<8;i++)await tick();
 return {elements,reminderNotice,document,tabs,listeners,intervals,requests,response,messages,approvals,hooks:sandbox.hooks,setIntercept(fn){intercept=fn;},setPerson(value){currentPerson=value;},draft(text){elements.content.value=text;elements.content.events.input();},switchRoom:room=>elements[room].onclick()};
}

test('failed switch retains the displayed room, draft and submission audience',async()=>{
 const c=await client();await c.switchRoom('parents');c.draft('Private follow-up');
 c.setIntercept(r=>{if(r.room==='family'&&r.path==='/api/messages')throw Error('offline');});
 await c.switchRoom('family');assert.equal(c.hooks.getRoom(),'parents');assert.equal(c.elements.content.value,'Private follow-up');assert.match(c.elements.messages.textContent,/Parents current/);
 c.setIntercept(null);await c.elements.propose.onclick();const post=c.requests.findLast(r=>r.path==='/api/propose');assert.equal(post.room,'parents');assert.equal(post.body.content,'Private follow-up');
});
test('drafts stay in their own room when switching both ways',async()=>{
 const c=await client();c.draft('Family draft');await c.switchRoom('parents');assert.equal(c.elements.content.value,'');c.draft('Private draft');await c.switchRoom('family');assert.equal(c.elements.content.value,'Family draft');await c.switchRoom('parents');assert.equal(c.elements.content.value,'Private draft');
});
test('slow private refresh cannot appear after switching to Family',async()=>{
 const c=await client();await c.switchRoom('parents');const gate=deferred();let held=false;
 c.setIntercept(r=>{if(!held&&r.room==='parents'&&r.path==='/api/messages'){held=true;return gate.promise;}});
 const oldRefresh=c.hooks.refresh();await tick();await c.switchRoom('family');gate.resolve(c.response([{author:'Parent',content:'Parents stale secret'}]));await oldRefresh;
 assert.equal(c.hooks.getRoom(),'family');assert.match(c.elements.messages.textContent,/Family current/);assert.doesNotMatch(c.elements.messages.textContent,/Parents stale secret/);
});
test('out-of-order refreshes cannot replace newer messages in the same room',async()=>{
 const c=await client(),gate=deferred();let held=false;
 c.setIntercept(r=>{if(!held&&r.path==='/api/messages'){held=true;return gate.promise;}});
 const first=c.hooks.refresh();await tick();c.messages.family=[{author:'Family',content:'Newest message'}];await c.hooks.refresh();gate.resolve(c.response([{author:'Family',content:'Old message'}]));await first;assert.match(c.elements.messages.textContent,/Newest message/);
});
test('visible-room polling refreshes remote messages and approvals without clearing draft',async()=>{
 const c=await client();c.draft('Unsent local draft');c.messages.family=[{author:'Other',content:'Incoming message'}];c.approvals.family=[{id:'remote',author:'Other',state:'pending',proposal:'Incoming approval'}];
 await c.intervals[0]();assert.match(c.elements.messages.textContent,/Incoming message/);assert.match(c.elements.approvals.textContent,/Incoming approval/);assert.equal(c.elements.content.value,'Unsent local draft');
});
test('owner calendar boundaries account for winter, summer and both DST transitions',async()=>{
 const {calendarBoundary:boundary}= (await client()).hooks;
 assert.equal(boundary('2026-07-01'),'2026-07-01T07:00:00.000Z');assert.equal(boundary('2026-12-24'),'2026-12-24T08:00:00.000Z');
 assert.equal(Date.parse(boundary('2026-03-09'))-Date.parse(boundary('2026-03-08')),23*3600000);assert.equal(Date.parse(boundary('2026-11-02'))-Date.parse(boundary('2026-11-01')),25*3600000);assert.throws(()=>boundary('2026-02-30'));
});

test('parent and child views hide owner controls and cannot open Advanced',async()=>{
 for(const role of ['parent','child']){
  const c=await client({name:'Synthetic member',role,aiEnabled:true});
  assert.equal(c.elements.parents.hidden,role==='child');
  for(const id of ['advanced-tab','google','actions','reminders'])assert.equal(c.elements[id].hidden,true,id);
  assert.equal(c.requests.some(r=>['/api/google/status','/api/actions','/api/reminders'].includes(r.path)),false);
  c.tabs.find(t=>t.dataset.view==='advanced').onclick();assert.equal(c.elements['view-advanced'].hidden,true);
  c.approvals.family=[{id:'synthetic',author:'Member',proposal:'Synthetic decision',state:'pending'}];await c.hooks.refresh();
  assert.equal(c.elements.approvals.children[0].children.filter(e=>e.tag==='button').length,0);
 }
});
test('authentication denial or a login HTML response removes private UI and blocks stale requests',async()=>{
 for(const response of [()=>Response.json({error:'Sign in again'},{status:401}),()=>new Response('<html>Access login</html>',{headers:{'content-type':'text/html'}}),()=>({type:'opaqueredirect',status:0,redirected:false,headers:new Headers(),body:null,json(){throw Error('opaque redirect body must not be read');}})]){
  const c=await client();await c.switchRoom('parents');c.draft('Unsent private fixture');
  c.elements['private-answer'].textContent='Private answer fixture';
  c.setIntercept(r=>r.path==='/api/messages'?response():null);
  await assert.rejects(c.hooks.refresh());
  assert.doesNotMatch(c.document.body.textContent,/Parents current|Unsent private fixture|Private answer fixture/);
  assert.match(c.document.body.textContent,/Reload/);
  const before=c.requests.length;await assert.rejects(c.hooks.refresh());assert.equal(c.requests.length,before);
 }
});
test('a room authorization 403 is an ordinary denial and does not lock or erase the session',async()=>{
 const c=await client();await c.switchRoom('parents');c.draft('Keep this private draft');
 c.setIntercept(r=>r.path==='/api/messages'&&r.room==='parents'?Response.json({error:'Room access denied'},{status:403}):null);
 await assert.rejects(c.hooks.refresh(),/Room access denied/);
 assert.match(c.document.body.textContent,/Welcome, Owner/);assert.doesNotMatch(c.document.body.textContent,/Verify your sign-in/);
 assert.equal(c.hooks.getRoom(),'parents');assert.equal(c.elements.content.value,'Keep this private draft');
 const request=c.requests.find(r=>r.path==='/api/messages'&&r.room==='parents');
 assert.equal(request.options.credentials,'same-origin');assert.equal(request.options.cache,'no-store');assert.equal(request.options.redirect,'manual');
});
test('a 403 revalidates identity and locks private UI when an adult session changes to a child',async()=>{
 const c=await client();await c.switchRoom('parents');c.draft('Adult private draft fixture');
 c.elements.messages.append('Adult conversation fixture');
 c.setPerson({id:'child-id',name:'Child',role:'child',aiEnabled:true});
 c.setIntercept(r=>r.path==='/api/messages'&&r.room==='parents'?Response.json({error:'Room access denied'},{status:403}):null);
 await assert.rejects(c.hooks.refresh(),/sign-in changed or expired/i);
 assert.doesNotMatch(c.document.body.textContent,/Parents current|Adult private draft fixture|Adult conversation fixture/);
 assert.match(c.document.body.textContent,/Reload and verify account/);
 assert.equal(c.requests.filter(r=>r.path==='/api/me').length,2);
 const before=c.requests.length;await assert.rejects(c.hooks.refresh());assert.equal(c.requests.length,before);
});
test('a late private response cannot repopulate a page after session lock',async()=>{
 const c=await client();await c.switchRoom('parents');const gate=deferred();let held=false;
 c.setIntercept(r=>{if(r.path!=='/api/messages')return null;if(!held){held=true;return gate.promise;}return Response.json({error:'Session changed'},{status:401});});
 const old=c.hooks.refresh();await tick();await assert.rejects(c.hooks.refresh());
 gate.resolve(c.response([{author:'Parent',content:'Late private fixture'}]));await old.catch(()=>{});
 assert.doesNotMatch(c.document.body.textContent,/Late private fixture|Parents current/);assert.match(c.document.body.textContent,/Reload/);
});
test('ordinary service failure preserves a private draft for the same session',async()=>{
 const c=await client();await c.switchRoom('parents');c.draft('Retry draft fixture');
 c.setIntercept(r=>r.path==='/api/messages'?Response.json({error:'Temporarily unavailable'},{status:503}):null);
 await assert.rejects(c.hooks.refresh());assert.equal(c.elements.content.value,'Retry draft fixture');assert.match(c.elements.messages.textContent,/Parents current/);
});

test('coordinator task drafts use the matching room, preserve prior drafts and never auto-send',async()=>{
 const c=await client();c.draft('Family draft');await c.listeners['task-compose']({detail:{room:'parents',content:'Reviewed synthetic task handoff'}});assert.equal(c.hooks.getRoom(),'parents');assert.equal(c.elements.content.value,'Reviewed synthetic task handoff');assert.equal(c.requests.some(r=>r.path==='/api/chat'),false);await c.switchRoom('family');assert.equal(c.elements.content.value,'Family draft');await c.listeners['task-compose']({detail:{room:'family',content:'Must not overwrite'}});assert.equal(c.elements.content.value,'Family draft');
});
test('failed coordinator-room switch leaves the existing audience and draft intact',async()=>{
 const c=await client();c.draft('Keep Family draft');c.setIntercept(r=>{if(r.room==='parents')throw Error('offline');});await c.listeners['task-compose']({detail:{room:'parents',content:'Private task'}});assert.equal(c.hooks.getRoom(),'family');assert.equal(c.elements.content.value,'Keep Family draft');assert.equal(c.requests.some(r=>r.path==='/api/chat'),false);
});

test('reminder scheduling explains the selected-room audience and generic push before submission',async()=>{
 const c=await client();
 assert.match(c.reminderNotice.textContent,/generic push alert/i);
 assert.match(c.reminderNotice.textContent,/selected room/i);
 assert.match(c.reminderNotice.textContent,/No email/i);
 assert.doesNotMatch(c.reminderNotice.textContent,/do not send.*push/i);
 assert.equal(c.elements['reminder-create'].textContent,'Schedule reminder');
 assert.equal(c.requests.some(r=>r.path==='/api/reminders'&&r.body),false);
});

function descendants(element){return [element,...element.children.filter(x=>typeof x!=='string').flatMap(descendants)];}
function buttonNamed(c,label){const found=descendants(c.elements['record-results']).find(el=>el.tag==='button'&&(el.textContent===label||el.textContent.startsWith(label+' (source: ')));assert.ok(found,'Missing observable control: '+label);return found;}
async function changeInput(c,id,value,event='input'){const el=c.elements[id];el.value=value;await (el.events[event]||el['on'+event])?.({target:el});}
async function privateClient(connected=true,initialIntercept=null){
 let rows=[{id:'record-blue',title:'Synthetic blue project',source_id:'synthetic-blue-source',source_modified:'version-1'},{id:'record-green',title:'Synthetic green project',source_id:'synthetic-green-source',source_modified:'green-version-1'}];
 const c=await client(undefined,r=>{
  const overridden=initialIntercept?.(r);if(overridden)return overridden;
  if(r.path==='/api/google/status')return Response.json({configured:connected,connected});
  if(r.path==='/api/google/import-generation')return Response.json({fileId:r.fileId,generation:0});
  if(r.path==='/api/google/records')return Response.json(rows);
  if(r.path==='/api/private-ai')return Response.json({answer:'Synthetic private answer',source:{title:'Synthetic blue project',id:'synthetic-source',modified:'version-1'},note:'Owner only'});
  if(r.path==='/api/google/record')return Response.json({content:'Synthetic private record text'});
  if(r.path==='/api/google/delete'){rows=rows.filter(row=>row.id!==r.body.recordId);return Response.json({deleted:true});}
  if(r.path==='/api/google/disconnect')return Response.json({disconnected:true});
 });
 c.tabs.find(t=>t.dataset.view==='advanced').onclick();
 return c;
}
async function prepareQuestion(c){await changeInput(c,'private-record','record-blue','change');await changeInput(c,'private-question','When is the blue project due?');c.elements['private-ai-consent'].checked=true;}
async function prepareImportConfirmation(c,fileId='synthetic-blue-source'){
 await changeInput(c,'drive-file',fileId);await changeInput(c,'drive-file',fileId,'change');
 assert.equal(c.elements['import-consent'].disabled,false);c.elements['import-consent'].checked=true;
}
function deletionControls(c,title='Synthetic blue project'){
 const button=buttonNamed(c,'Delete Hub copy: '+title);
 const label=descendants(c.elements['record-results']).find(el=>el.tag==='label'&&el.textContent.includes(title)&&descendants(el).some(child=>child.tag==='input'&&child.type==='checkbox'));
 assert.ok(label,'Explicit per-record confirmation must identify the Hub copy title');
 return {button,check:descendants(label).find(el=>el.tag==='input'&&el.type==='checkbox')};
}

for(const [caseId,id,value,event] of [['record-selection','private-record','record-green','change'],['question-edit','private-question','What about the green project?','input']]){
 test('private AI input changes invalidate consent and prevent dispatch: '+caseId,async()=>{
  const c=await privateClient();await prepareQuestion(c);c.elements['private-answer'].textContent='Obsolete private answer';
  await changeInput(c,id,value,event);
  assert.equal(c.elements['private-ai-consent'].checked,false);assert.equal(c.elements['private-answer'].textContent,'');
  await c.elements['private-ask'].onclick();assert.equal(c.requests.filter(r=>r.path==='/api/private-ai').length,0);
 });
}
test('private AI consumes consent on validation failure and requires a fresh check for retry',async()=>{
 const c=await privateClient();await prepareQuestion(c);c.elements['private-question'].value=' ';
 await c.elements['private-ask'].onclick();assert.equal(c.elements['private-ai-consent'].checked,false);assert.equal(c.requests.filter(r=>r.path==='/api/private-ai').length,0);
 await changeInput(c,'private-question','When is the blue project due?');await c.elements['private-ask'].onclick();assert.equal(c.requests.filter(r=>r.path==='/api/private-ai').length,0);
 c.elements['private-ai-consent'].checked=true;await c.elements['private-ask'].onclick();
 const requests=c.requests.filter(r=>r.path==='/api/private-ai');assert.equal(requests.length,1);assert.deepEqual(requests[0].body,{recordId:'record-blue',sourceModified:'version-1',question:'When is the blue project due?',confirmPrivateAI:true});
 assert.equal(c.elements['private-ai-consent'].checked,false);assert.match(c.elements['private-answer'].textContent,/Synthetic private answer/);
 await c.elements['private-ask'].onclick();assert.equal(c.requests.filter(r=>r.path==='/api/private-ai').length,1);
});
test('private AI snapshots the confirmed pair and consumes consent before awaiting a response',async()=>{
 const c=await privateClient(),gate=deferred();await prepareQuestion(c);
 c.setIntercept(r=>r.path==='/api/private-ai'?gate.promise:null);
 const pending=c.elements['private-ask'].onclick();await tick();
 assert.equal(c.elements['private-ai-consent'].checked,false);
 const sent=c.requests.filter(r=>r.path==='/api/private-ai');assert.equal(sent.length,1);
 assert.deepEqual(sent[0].body,{recordId:'record-blue',sourceModified:'version-1',question:'When is the blue project due?',confirmPrivateAI:true});
 await changeInput(c,'private-record','record-green','change');await changeInput(c,'private-question','Replacement question?');
 gate.resolve(c.response({answer:'Obsolete answer',source:{title:'Synthetic',id:'synthetic-source',modified:'v1'},note:'Owner only'}));await pending;
 assert.equal(c.elements['private-answer'].textContent,'');assert.equal(c.requests.filter(r=>r.path==='/api/private-ai').length,1);
});
test('private AI refuses a record whose listed source version is missing',async()=>{
 const c=await privateClient();
 c.setIntercept(r=>r.path==='/api/google/records'?c.response([{id:'record-blue',title:'Synthetic blue project',source_id:'synthetic-blue-source'}]):null);
 await c.hooks.listRecords();await prepareQuestion(c);await c.elements['private-ask'].onclick();
 assert.equal(c.requests.some(r=>r.path==='/api/private-ai'),false);assert.equal(c.elements['private-ai-consent'].checked,false);assert.match(c.elements.error.textContent,/Refresh or reimport/);
});
for(const [caseId,status] of [['provider-unavailable',503],['quota-exhausted',429]]){
 test('private AI failures consume consent without automatic retry: '+caseId,async()=>{
  const c=await privateClient();await prepareQuestion(c);
  c.setIntercept(r=>r.path==='/api/private-ai'?Response.json({error:'Synthetic service denial'},{status}):null);
  await c.elements['private-ask'].onclick();assert.equal(c.elements['private-ai-consent'].checked,false);assert.match(c.elements.error.textContent,/Synthetic service denial/);
  await c.elements['private-ask'].onclick();assert.equal(c.requests.filter(r=>r.path==='/api/private-ai').length,1);
 });
}
test('record-list refresh and leaving private view clear consent and private output',async()=>{
 const c=await privateClient();await prepareQuestion(c);c.elements['private-answer'].textContent='Obsolete private answer';
 await c.hooks.listRecords();assert.equal(c.elements['private-ai-consent'].checked,false);assert.equal(c.elements['private-record'].value,'');assert.equal(c.elements['private-answer'].textContent,'');
 await prepareQuestion(c);c.elements['private-answer'].textContent='Another obsolete private answer';
 c.tabs.find(t=>t.dataset.view==='settings').onclick();assert.equal(c.elements['private-ai-consent'].checked,false);assert.equal(c.elements['private-answer'].textContent,'');
});
test('owner can discover offline records and must confirm each Hub-copy deletion separately',async()=>{
 const c=await privateClient(false);
 assert.equal(c.requests.filter(r=>r.path==='/api/google/records').length,1);
 const blue=deletionControls(c),green=deletionControls(c,'Synthetic green project');
 await blue.button.onclick();assert.equal(c.requests.filter(r=>r.path==='/api/google/delete').length,0);
 green.check.checked=true;await blue.button.onclick();assert.equal(c.requests.filter(r=>r.path==='/api/google/delete').length,0);
 await prepareQuestion(c);c.elements['private-answer'].textContent='Obsolete private answer';
 blue.check.checked=true;await blue.button.onclick();
 const deleted=c.requests.filter(r=>r.path==='/api/google/delete');assert.equal(deleted.length,1);assert.deepEqual(deleted[0].body,{recordId:'record-blue',confirmPrivateDelete:true});
 assert.equal(c.elements['private-record'].value,'');assert.equal(c.elements['private-ai-consent'].checked,false);assert.equal(c.elements['private-answer'].textContent,'');
 assert.equal(descendants(c.elements['record-results']).some(el=>el.tag==='button'&&el.textContent.startsWith('Read privately: Synthetic blue project')),false);
 buttonNamed(c,'Read privately: Synthetic green project');
 assert.equal(c.requests.some(r=>r.path==='/api/google/disconnect'),false);
});
test('successful deletion followed by list failure does not offer a duplicate delete',async()=>{
 const c=await privateClient(),controls=deletionControls(c);controls.check.checked=true;
 c.setIntercept(r=>r.path==='/api/google/delete'?Response.json({deleted:true}):r.path==='/api/google/records'?Response.json({error:'Synthetic refresh failure'},{status:503}):null);
 await controls.button.onclick();
 const notices=descendants(c.document.body).filter(el=>!['button','label','input','option'].includes(el.tag)).map(el=>el._text).join(' ');
 assert.match(notices,/deleted|removed/i);
 assert.match(c.document.body.textContent,/refresh|reload/i);
 assert.equal(descendants(c.elements['record-results']).some(el=>el.tag==='button'&&el.textContent.startsWith('Read privately: Synthetic blue project')),false);
});
test('deletion completion is announced through an initialized status role',async()=>{
 const c=await privateClient(),controls=deletionControls(c);
 assert.equal(c.elements['drive-status'].attributes.role,'status');
 controls.check.checked=true;await controls.button.onclick();assert.match(c.elements['drive-status'].textContent,/Hub copy deleted/);
});
test('failed deletion preserves the record and reports failure instead of success',async()=>{
 const c=await privateClient(),controls=deletionControls(c);controls.check.checked=true;
 c.setIntercept(r=>r.path==='/api/google/delete'?Response.json({error:'Synthetic deletion failure'},{status:502}):null);
 await controls.button.onclick();assert.match(c.elements.error.textContent,/Synthetic deletion failure/);buttonNamed(c,'Read privately: Synthetic blue project');
});
test('failed disconnect restores owner cleanup without restoring private output',async()=>{
 const c=await privateClient();await prepareQuestion(c);await buttonNamed(c,'Read privately: Synthetic blue project').onclick();
 c.setIntercept(r=>r.path==='/api/google/disconnect'?Response.json({error:'Synthetic disconnect failure'},{status:502}):null);
 await c.elements['google-disconnect'].onclick();
 assert.match(c.elements.error.textContent,/Synthetic disconnect failure/);deletionControls(c);
 assert.doesNotMatch(c.document.body.textContent,/Synthetic private record text/);assert.equal(c.elements['private-ai-consent'].checked,false);
});
for(const stage of ['initialization','successful-disconnect'])for(const status of [502,401])test('status failure preserves independent cleanup or locks the session: '+stage+' '+status,async()=>{
 const intercept=r=>r.path==='/api/google/status'?Response.json({error:'Synthetic connection status failure'},{status}):null;
 const c=await privateClient(true,stage==='initialization'?intercept:null);
 if(stage==='successful-disconnect'){c.setIntercept(intercept);await c.elements['google-disconnect'].onclick();}
 assert.equal(c.requests.filter(r=>r.path==='/api/google/records').length,(stage==='initialization'?0:1)+(status===401?0:1));
 if(status===401){
  assert.match(c.document.body.textContent,/Verify your sign-in/);
  assert.doesNotMatch(c.document.body.textContent,/Synthetic blue project/);
 }else{
  deletionControls(c);assert.match(c.elements['google-state'].textContent,/unverified/i);
  assert.match(c.elements.error.textContent,/Synthetic connection status failure/);
 }
});
test('status and metadata failures report both errors without stale cleanup controls',async()=>{
 const c=await privateClient();c.setIntercept(r=>r.path==='/api/google/status'?Response.json({error:'Synthetic status unavailable'},{status:502}):r.path==='/api/google/records'?Response.json({error:'Synthetic metadata unavailable'},{status:502}):null);
 await c.elements['google-disconnect'].onclick();
 assert.match(c.elements.error.textContent,/Synthetic status unavailable.*Synthetic metadata unavailable/);
 assert.match(c.elements['google-state'].textContent,/unverified/i);
 assert.equal(descendants(c.elements['record-results']).some(e=>e.tag==='button'),false);
});
for(const outcome of ['retained','lost-response','success'])test('disconnect consumes import confirmation and obtains a fresh snapshot: '+outcome,async()=>{
 const c=await privateClient();await prepareImportConfirmation(c);
 c.setIntercept(r=>{
  if(r.path==='/api/google/disconnect'){
   if(outcome==='lost-response')throw Error('Synthetic disconnect response lost');
   return outcome==='retained'?Response.json({error:'Synthetic revocation failure'},{status:502}):Response.json({disconnected:true});
  }
  if(r.path==='/api/google/import-generation')return Response.json({fileId:r.fileId,generation:7});
 });
 await c.elements['google-disconnect'].onclick();
 assert.equal(c.elements['import-consent'].checked,false);
 assert.equal(c.requests.filter(r=>r.path==='/api/google/import-generation').length,2);
 await c.elements['google-import'].onclick();
 assert.equal(c.requests.filter(r=>r.path==='/api/google/import').length,0);
});
test('late pre-disconnect preflight cannot replace the fresh post-disconnect snapshot',async()=>{
 const c=await privateClient(),old=deferred();let lookups=0;
 c.setIntercept(r=>{
  if(r.path==='/api/google/import-generation')return ++lookups===1?old.promise:Response.json({fileId:r.fileId,generation:9});
  if(r.path==='/api/google/disconnect')return Response.json({error:'Synthetic revocation failure'},{status:502});
  if(r.path==='/api/google/import')return Response.json({imported:true});
 });
 await changeInput(c,'drive-file','synthetic-blue-source');
 const pending=changeInput(c,'drive-file','synthetic-blue-source','change');await tick();
 await c.elements['google-disconnect'].onclick();
 old.resolve(Response.json({fileId:'synthetic-blue-source',generation:0}));await pending;
 assert.equal(lookups,2);assert.equal(c.elements['import-consent'].checked,false);
 c.elements['import-consent'].checked=true;await c.elements['google-import'].onclick();
 assert.equal(c.requests.find(r=>r.path==='/api/google/import').body.expectedGeneration,9);
});
for(const statusFails of [false,true])test('uncertain disconnect refreshes metadata and connection status without retry: '+(statusFails?'status-unavailable':'committed'),async()=>{
 const c=await privateClient();
 c.setIntercept(r=>{
  if(r.path==='/api/google/disconnect')throw Error('Synthetic lost disconnect response');
  if(r.path==='/api/google/status'){if(statusFails)throw Error('Synthetic status unavailable');return Response.json({configured:true,connected:false});}
 });
 await c.elements['google-disconnect'].onclick();
 assert.equal(c.requests.filter(r=>r.path==='/api/google/disconnect').length,1);
 assert.equal(c.requests.filter(r=>r.path==='/api/google/status').length,2);
 assert.equal(c.requests.filter(r=>r.path==='/api/google/records').length,2);
 assert.match(c.elements.error.textContent,/Synthetic lost disconnect response/);deletionControls(c);
 assert.doesNotMatch(c.elements['google-state'].textContent,/Google connected/);
 assert.match(c.elements['google-state'].textContent,statusFails?/unverified/i:/ready to authorize/);
 if(statusFails)assert.match(c.elements.error.textContent,/Synthetic status unavailable/);
});
test('import preflight waits for a finished file edit and deduplicates change and blur',async()=>{
 const c=await privateClient(),gate=deferred();
 assert.equal(c.elements['import-consent'].disabled,true);
 c.setIntercept(r=>r.path==='/api/google/import-generation'?gate.promise:null);
 await changeInput(c,'drive-file','synthetic-b');await changeInput(c,'drive-file','synthetic-blue-source');
 assert.equal(c.requests.some(r=>r.path==='/api/google/import-generation'),false);
 const pending=changeInput(c,'drive-file','synthetic-blue-source','change');await tick();
 const blur=changeInput(c,'drive-file','synthetic-blue-source','blur');await tick();
 assert.equal(c.requests.filter(r=>r.path==='/api/google/import-generation').length,1);
 assert.equal(c.elements['import-consent'].disabled,true);assert.match(c.elements['drive-status'].textContent,/Checking/);
 gate.resolve(c.response({fileId:'synthetic-blue-source',generation:7}));await Promise.all([pending,blur]);
 assert.equal(c.elements['import-consent'].disabled,false);assert.equal(c.elements['import-consent'].checked,false);assert.match(c.elements['drive-status'].textContent,/fresh confirmation/);
 c.elements['import-consent'].checked=true;await changeInput(c,'drive-file','synthetic-blue-source','blur');
 assert.equal(c.elements['import-consent'].checked,true);assert.equal(c.requests.filter(r=>r.path==='/api/google/import-generation').length,1);
 c.setIntercept(null);await changeInput(c,'drive-file','synthetic-blue-source','change');
 assert.equal(c.elements['import-consent'].checked,false);assert.equal(c.requests.filter(r=>r.path==='/api/google/import-generation').length,2);
 await changeInput(c,'drive-file','synthetic-green-source');
 assert.equal(c.elements['import-consent'].checked,false);assert.equal(c.elements['import-consent'].disabled,true);
 await changeInput(c,'drive-file','','change');assert.match(c.elements['drive-status'].textContent,/Enter a Drive file ID/);
 assert.equal(c.requests.filter(r=>r.path==='/api/google/import-generation').length,2);
});
for(const stage of ['not-prepared','pending','changed-without-event'])test('import refuses consent without a matching ready preflight: '+stage,async()=>{
 const c=await privateClient(),gate=deferred();let preparation;
 if(stage==='changed-without-event'){
  await prepareImportConfirmation(c);c.elements['drive-file'].value='synthetic-green-source';
 }else{
  await changeInput(c,'drive-file','synthetic-blue-source');
  if(stage==='pending'){c.setIntercept(r=>r.path==='/api/google/import-generation'?gate.promise:null);preparation=changeInput(c,'drive-file','synthetic-blue-source','change');await tick();}
 }
 c.elements['import-consent'].checked=true;
 const attempt=c.elements['google-import'].onclick();await tick();
 assert.equal(c.requests.some(r=>r.path==='/api/google/import'),false);assert.equal(c.elements['import-consent'].checked,false);
 gate.resolve(c.response({fileId:'synthetic-blue-source',generation:0}));await preparation;await attempt;
 assert.match(c.elements.error.textContent,/Confirm|current import snapshot/);
});
for(const [kind,snapshot] of [['missing',{}],['mismatched',{fileId:'synthetic-green-source',generation:0}],['negative',{fileId:'synthetic-blue-source',generation:-1}],['non-integer',{fileId:'synthetic-blue-source',generation:0.5}],['string',{fileId:'synthetic-blue-source',generation:'0'}]]){
 test('import preflight rejects invalid generation snapshots: '+kind,async()=>{
  const c=await privateClient();c.setIntercept(r=>r.path==='/api/google/import-generation'?c.response(snapshot):null);
  await changeInput(c,'drive-file','synthetic-blue-source','change');
  assert.equal(c.elements['import-consent'].disabled,true);assert.match(c.elements['drive-status'].textContent,/No matching current import snapshot/);
  c.elements['import-consent'].checked=true;await c.elements['google-import'].onclick();
  assert.equal(c.requests.some(r=>r.path==='/api/google/import'),false);assert.equal(c.elements['import-consent'].checked,false);
  c.setIntercept(null);await changeInput(c,'drive-file','synthetic-blue-source','blur');assert.equal(c.elements['import-consent'].disabled,false);assert.equal(c.elements['import-consent'].checked,false);
 });
}
for(const outcome of ['success','failure'])test('stale import preflight cannot replace a newer snapshot: '+outcome,async()=>{
 const c=await privateClient(),gate=deferred();
 c.setIntercept(async r=>{if(r.path==='/api/google/import-generation'&&r.fileId==='synthetic-blue-source'){await gate.promise;if(outcome==='failure')throw Error('Synthetic stale preflight failure');return c.response({fileId:r.fileId,generation:3});}});
 const pending=changeInput(c,'drive-file','synthetic-blue-source','change');await tick();
 await prepareImportConfirmation(c,'synthetic-green-source');const status=c.elements['drive-status'].textContent;
 gate.resolve();await pending;
 assert.equal(c.elements['import-consent'].checked,true);assert.equal(c.elements['import-consent'].disabled,false);assert.equal(c.elements['drive-status'].textContent,status);
 await c.elements['google-import'].onclick();
 assert.deepEqual(c.requests.find(r=>r.path==='/api/google/import').body,{fileId:'synthetic-green-source',expectedGeneration:0,confirmPrivateImport:true});
});
for(const outcome of ['success','failure'])test('late import preflight cannot unlock confirmation after a session lock: '+outcome,async()=>{
 const c=await privateClient(),gate=deferred();
 c.setIntercept(async r=>{if(r.path==='/api/google/import-generation'){await gate.promise;if(outcome==='failure')throw Error('Synthetic late preflight failure');return c.response({fileId:r.fileId,generation:0});}});
 const pending=changeInput(c,'drive-file','synthetic-blue-source','change');await tick();
 c.listeners['hub-session-locked']();gate.resolve();await pending;
 assert.equal(c.elements['import-consent'].disabled,true);assert.equal(c.elements['import-consent'].checked,false);assert.match(c.elements.error.textContent,/sign-in changed or expired/);
 const before=c.requests.length;await c.elements['google-import'].onclick();assert.equal(c.requests.length,before);
});
test('generation conflict retains the pre-confirmation generation and requires a newly checked confirmation',async()=>{
 const c=await privateClient();await prepareImportConfirmation(c);let generation=9;
 c.setIntercept(r=>{
  if(r.path==='/api/google/import-generation')return c.response({fileId:r.fileId,generation});
  if(r.path==='/api/google/import')return r.body.expectedGeneration!==generation?Response.json({error:'Synthetic generation changed; confirm a new import.'},{status:409}):c.response({imported:true});
 });
 await c.elements['google-import'].onclick();
 assert.equal(c.requests.find(r=>r.path==='/api/google/import').body.expectedGeneration,0);assert.match(c.elements.error.textContent,/generation changed/);
 assert.equal(c.elements['import-consent'].checked,false);assert.equal(c.elements['import-consent'].disabled,false);
 await c.elements['google-import'].onclick();assert.equal(c.requests.filter(r=>r.path==='/api/google/import').length,1);
 c.elements['import-consent'].checked=true;await c.elements['google-import'].onclick();
 assert.deepEqual(c.requests.filter(r=>r.path==='/api/google/import').map(r=>r.body.expectedGeneration),[0,9]);
});
test('failed post-import preflight keeps confirmation unavailable without retrying the import',async()=>{
 const c=await privateClient();await prepareImportConfirmation(c);
 c.setIntercept(r=>{if(r.path==='/api/google/import')throw Error('Synthetic uncertain import');if(r.path==='/api/google/import-generation')throw Error('Synthetic preflight unavailable');});
 await c.elements['google-import'].onclick();
 assert.equal(c.requests.filter(r=>r.path==='/api/google/import').length,1);assert.equal(c.elements['import-consent'].disabled,true);assert.equal(c.elements['import-consent'].checked,false);
 assert.match(c.elements.error.textContent,/uncertain import/);assert.match(c.elements['drive-status'].textContent,/preflight unavailable/);
 c.setIntercept(null);await changeInput(c,'drive-file','synthetic-blue-source','blur');
 assert.equal(c.elements['import-consent'].disabled,false);assert.equal(c.elements['import-consent'].checked,false);assert.equal(c.requests.filter(r=>r.path==='/api/google/import').length,1);
});
test('editing the file during an import cannot prepare consent until that mutation settles',async()=>{
 const c=await privateClient(),gate=deferred();await prepareImportConfirmation(c);
 c.setIntercept(r=>r.path==='/api/google/import'?gate.promise:null);
 const pending=c.elements['google-import'].onclick();await tick();
 await changeInput(c,'drive-file','synthetic-green-source');await changeInput(c,'drive-file','synthetic-green-source','change');
 assert.equal(c.requests.filter(r=>r.path==='/api/google/import-generation').length,1);assert.equal(c.elements['import-consent'].disabled,true);
 gate.resolve(c.response({imported:true}));await pending;
 assert.equal(c.requests.find(r=>r.path==='/api/google/import').body.fileId,'synthetic-blue-source');
 assert.equal(c.requests.findLast(r=>r.path==='/api/google/import-generation').fileId,'synthetic-green-source');assert.equal(c.elements['import-consent'].disabled,false);assert.equal(c.elements['import-consent'].checked,false);
});
test('confirmed deletion invalidates an outstanding preflight before obtaining its replacement',async()=>{
 const c=await privateClient(),controls=deletionControls(c),snapshot=deferred(),deletion=deferred();
 c.setIntercept(r=>r.path==='/api/google/import-generation'?snapshot.promise:r.path==='/api/google/delete'?deletion.promise:null);
 const preparation=changeInput(c,'drive-file','synthetic-blue-source','change');await tick();
 controls.check.checked=true;const pending=controls.button.onclick();await tick();
 snapshot.resolve(c.response({fileId:'synthetic-blue-source',generation:0}));await preparation;
 assert.equal(c.elements['import-consent'].disabled,true);assert.equal(c.elements['import-consent'].checked,false);
 c.setIntercept(r=>r.path==='/api/google/import-generation'?c.response({fileId:r.fileId,generation:1}):null);
 deletion.resolve(c.response({deleted:true}));await pending;
 assert.equal(c.requests.filter(r=>r.path==='/api/google/import-generation').length,2);assert.equal(c.elements['import-consent'].disabled,false);assert.equal(c.elements['import-consent'].checked,false);
 c.elements['import-consent'].checked=true;await c.elements['google-import'].onclick();
 assert.equal(c.requests.find(r=>r.path==='/api/google/import').body.expectedGeneration,1);
});
for(const outcome of ['success','lost-response','conflict','refresh-failed'])test('import consumes confirmation and clears private state before dispatch: '+outcome,async()=>{
 const c=await privateClient(),gate=deferred();await prepareQuestion(c);
 await buttonNamed(c,'Read privately: Synthetic blue project').onclick();c.elements['private-answer'].textContent='Obsolete synthetic answer';
 await prepareImportConfirmation(c);
 c.setIntercept(async r=>{
  if(r.path==='/api/google/import'){
   await gate.promise;
   if(['lost-response','refresh-failed'].includes(outcome))throw Error('Synthetic lost import response');
   return outcome==='conflict'?Response.json({error:'Confirm a new import before retrying.'},{status:409}):Response.json({imported:true});
  }
  if(r.path==='/api/google/records'){
   if(outcome==='refresh-failed')throw Error('Synthetic metadata unavailable');
   return Response.json([{id:'record-blue',title:'Synthetic blue project',source_id:'synthetic-blue-source',source_modified:'version-2'}]);
  }
 });
 const pending=c.elements['google-import'].onclick();await tick();
 assert.equal(c.elements['import-consent'].checked,false);assert.equal(c.elements['import-consent'].disabled,true);assert.equal(c.elements['private-ai-consent'].checked,false);assert.equal(c.elements['private-record'].value,'');
 assert.deepEqual(c.requests.find(r=>r.path==='/api/google/import').body,{fileId:'synthetic-blue-source',expectedGeneration:0,confirmPrivateImport:true});
 assert.doesNotMatch(c.document.body.textContent,/Obsolete synthetic answer|Synthetic private record text/);
 gate.resolve();await pending;
 assert.equal(c.requests.filter(r=>r.path==='/api/google/import-generation').length,2);
 assert.equal(c.elements['import-consent'].disabled,false);assert.equal(c.elements['import-consent'].checked,false);
 assert.equal(c.requests.filter(r=>r.path==='/api/google/records').length,2);
 if(outcome==='success')assert.equal(c.elements.error.textContent,'');
 else assert.match(c.elements.error.textContent,outcome==='conflict'?/Confirm a new import/:/Synthetic lost import response/);
 if(outcome==='refresh-failed')assert.match(c.elements.error.textContent,/metadata unavailable.*Reload/);
 await c.elements['google-import'].onclick();assert.equal(c.requests.filter(r=>r.path==='/api/google/import').length,1);
 if(outcome==='refresh-failed')assert.equal(c.elements['record-results'].textContent,'');
 else{
  await prepareQuestion(c);await c.elements['private-ask'].onclick();
  assert.equal(c.requests.findLast(r=>r.path==='/api/private-ai').body.sourceModified,'version-2');
 }
});
for(const uncertain of [false,true])test('confirmed deletion consumes any pending import confirmation: '+(uncertain?'uncertain':'success'),async()=>{
 const c=await privateClient(),controls=deletionControls(c),gate=deferred();controls.check.checked=true;
 await prepareImportConfirmation(c);
 c.setIntercept(async r=>{if(r.path==='/api/google/delete'){await gate.promise;if(uncertain)throw Error('Synthetic uncertain deletion');return Response.json({deleted:true});}});
 const pending=controls.button.onclick();await tick();assert.equal(c.elements['import-consent'].checked,false);assert.equal(c.elements['import-consent'].disabled,true);
 await changeInput(c,'drive-file','synthetic-blue-source','blur');assert.equal(c.requests.filter(r=>r.path==='/api/google/import-generation').length,1);
 gate.resolve();await pending;
 assert.equal(c.requests.filter(r=>r.path==='/api/google/import-generation').length,2);assert.equal(c.elements['import-consent'].disabled,false);assert.equal(c.elements['import-consent'].checked,false);
 await c.elements['google-import'].onclick();
 assert.equal(c.requests.filter(r=>r.path==='/api/google/import').length,0);
});
for(const locked of [false,true])test('owner initialization isolates cleanup-list failure: '+(locked?'session-locked':'service-failure'),async()=>{
 const c=await client(undefined,r=>{
  if(r.path==='/api/google/records')return Response.json({error:'Synthetic metadata list unavailable'},{status:locked?401:502});
  if(r.path==='/api/actions')return Response.json([{kind:'calendar',state:'expired',expires:0,payload:'{}'}]);
  if(r.path==='/api/reminders')return Response.json([{content:'Synthetic unrelated reminder',room:'family',due:'2026-01-01T00:00:00Z',state:'sent'}]);
 });
 if(locked){
  assert.match(c.elements.error.textContent,/sign-in changed or expired/);
  assert.equal(c.requests.some(r=>['/api/actions','/api/reminders'].includes(r.path)),false);
 }else{
  assert.match(c.elements.error.textContent,/Synthetic metadata list unavailable/);
  assert.match(c.elements['action-list'].textContent,/calendar.*expired/);assert.match(c.elements['reminder-list'].textContent,/Synthetic unrelated reminder/);
 }
});
for(const refreshFails of [false,true])test('uncertain deletion refreshes or removes stale controls: '+(refreshFails?'refresh-failed':'committed'),async()=>{
 const c=await privateClient(),controls=deletionControls(c);controls.check.checked=true;
 c.setIntercept(r=>{
  if(r.path==='/api/google/delete')throw Error('Synthetic lost deletion response');
  if(r.path==='/api/google/records')return refreshFails?Response.json({error:'Synthetic refresh failure'},{status:503}):Response.json([{id:'record-green',title:'Synthetic green project',source_id:'synthetic-green-source'}]);
  return null;
 });
 await controls.button.onclick();
 assert.match(c.elements.error.textContent,/Synthetic lost deletion response/);
 assert.equal(descendants(c.elements['record-results']).some(el=>el.tag==='button'&&el.textContent.startsWith('Read privately: Synthetic blue project')),false);
 if(refreshFails)assert.match(c.elements.error.textContent,/reload/i);else buttonNamed(c,'Read privately: Synthetic green project');
 assert.equal(c.requests.filter(r=>r.path==='/api/google/delete').length,1);
});
test('same-named deletion confirmations distinguish their source without sharing it',async()=>{
 const c=await privateClient();c.setIntercept(r=>r.path==='/api/google/records'?Response.json([{id:'record-blue',title:'Synthetic duplicate',source_id:'synthetic-blue-source'},{id:'record-green',title:'Synthetic duplicate',source_id:'synthetic-green-source'}]):null);
 await c.hooks.listRecords();
 for(const source of ['synthetic-blue-source','synthetic-green-source']){
  const labels=descendants(c.elements['record-results']).filter(el=>el.tag==='label'&&el.textContent.includes('Synthetic duplicate')&&el.textContent.includes(source));assert.equal(labels.length,1);
  const buttons=descendants(c.elements['record-results']).filter(el=>el.tag==='button'&&el.textContent.startsWith('Delete Hub copy: ')&&el.textContent.includes(source));assert.equal(buttons.length,1);
 }
 assert.equal(c.requests.some(r=>['/api/chat','/api/propose'].includes(r.path)),false);
});
test('crafted source-like titles cannot collide with deletion labels',async()=>{
 const c=await privateClient(),rows=[{id:'first',title:'Plan',source_id:'synthetic-first-source'},{id:'second',title:'Plan',source_id:'synthetic-second-source'},{id:'third',title:'Plan (source: synthetic-first-source)',source_id:'synthetic-third-source'}];
 c.setIntercept(r=>r.path==='/api/google/records'?Response.json(rows):null);await c.hooks.listRecords();
 const controls=descendants(c.elements['record-results']),buttons=controls.filter(el=>el.tag==='button'&&el.textContent.startsWith('Delete Hub copy: ')),labels=controls.filter(el=>el.tag==='label');
 assert.equal(buttons.length,3);assert.equal(new Set(buttons.map(el=>el.textContent)).size,3);
 assert.equal(new Set(labels.map(el=>el.textContent)).size,3);
 for(const row of rows)assert.ok(buttons.some(el=>el.textContent==='Delete Hub copy: '+row.title+' (source: '+row.source_id+')'));
});
test('session lock during deletion refresh preserves the sign-in notice',async()=>{
 const c=await privateClient(),controls=deletionControls(c);controls.check.checked=true;
 c.setIntercept(r=>r.path==='/api/google/records'?Response.json({error:'Synthetic expired sign-in'},{status:401}):null);
 await controls.button.onclick();assert.match(c.elements.error.textContent,/sign-in changed or expired/);
 assert.doesNotMatch(c.elements.error.textContent,/record list could not refresh/);
});
for(const stage of ['delete','metadata-refresh'])test('late network rejection cannot overwrite a locked session notice: '+stage,async()=>{
 const c=await privateClient(),controls=deletionControls(c),gate=deferred();controls.check.checked=true;
 c.setIntercept(async r=>{if(r.path===(stage==='delete'?'/api/google/delete':'/api/google/records')){await gate.promise;throw Error('Synthetic stale network failure');}});
 const pending=controls.button.onclick();await tick();c.listeners['hub-session-locked']();gate.resolve();await pending;
 assert.match(c.elements.error.textContent,/sign-in changed or expired/);assert.doesNotMatch(c.elements.error.textContent,/Synthetic stale network failure/);
});

for(const operation of ['read','ai'])for(const invalidation of ['question','selection','list','view','delete','disconnect','lock']){
 test('late private '+operation+' response stays cleared after '+invalidation,async()=>{
  const c=await privateClient(),gate=deferred();await prepareQuestion(c);
  const readButton=buttonNamed(c,'Read privately: Synthetic blue project');
  let controls;if(invalidation==='delete')controls=deletionControls(c);
  c.setIntercept(r=>{
   if(r.path===(operation==='ai'?'/api/private-ai':'/api/google/record'))return gate.promise;
   if(r.path==='/api/google/records')return Response.json(invalidation==='delete'?[]:[{id:'record-blue',title:'Synthetic blue project',source_id:'synthetic-blue-source'}]);
   if(r.path==='/api/google/delete')return Response.json({deleted:true});
   if(r.path==='/api/google/disconnect')return Response.json({disconnected:true});
   if(r.path==='/api/google/status')return Response.json({configured:false,connected:false});
   return null;
  });
  const pending=operation==='ai'?c.elements['private-ask'].onclick():readButton.onclick();await tick();
  if(invalidation==='question')await changeInput(c,'private-question','A replacement question?');
  if(invalidation==='selection')await changeInput(c,'private-record','record-green','change');
  if(invalidation==='list')await c.hooks.listRecords();
  if(invalidation==='view')c.tabs.find(t=>t.dataset.view==='settings').onclick();
  if(invalidation==='delete'){controls.check.checked=true;await controls.button.onclick();}
  if(invalidation==='disconnect')await c.elements['google-disconnect'].onclick();
  if(invalidation==='lock')c.listeners['hub-session-locked']();
  gate.resolve(operation==='ai'?c.response({answer:'Late synthetic secret answer',source:{title:'Synthetic',id:'synthetic-source',modified:'v1'},note:'Owner only'}):c.response({content:'Late synthetic secret record'}));
  await pending;
  assert.doesNotMatch(c.document.body.textContent,/Late synthetic secret/);
  if(invalidation!=='lock')assert.equal(c.elements['private-ai-consent'].checked,false);
  assert.equal(c.requests.some(r=>['/api/chat','/api/propose'].includes(r.path)),false);
 });
}
test('disconnect clears previously rendered private content and selection without deleting Hub copies',async()=>{
 const c=await privateClient();await prepareQuestion(c);await buttonNamed(c,'Read privately: Synthetic blue project').onclick();await c.elements['private-ask'].onclick();assert.match(c.elements['record-results'].textContent,/Synthetic private record text/);
 c.elements['private-ai-consent'].checked=true;await c.elements['google-disconnect'].onclick();
 assert.doesNotMatch(c.document.body.textContent,/Synthetic private record text|Synthetic private answer/);assert.equal(c.elements['private-record'].value,'');assert.equal(c.elements['private-ai-consent'].checked,false);
 assert.equal(c.requests.some(r=>r.path==='/api/google/delete'),false);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {catalog,now,report} from './parking-fixture.js';
const source=readFileSync(new URL('../public/parking.js',import.meta.url),'utf8');
const storageKey='familyhub-parking-pending';
const saved=()=>({id:crypto.randomUUID(),zoneCode:'50123',vehicleId:'sedan',status:'active',revision:3,startedAt:now,expiresAt:now+3600000,totalCostCents:450,currency:'USD'});
async function client({storage=new Map(),intercept,sessions=[]}={}){
 const elements={},requests=[],all=[];
 class Element{
  constructor(tag='div',text=''){this.tag=tag;this.children=[];this.value='';this._text=text;this.hidden=false;this.disabled=false;this.checked=false;all.push(this);}
  set innerHTML(_){throw Error('Unsafe HTML assignment');}
  set textContent(value){this._text=String(value);this.children=[];}
  get textContent(){return this._text+this.children.map(c=>c.textContent).join(' ');}
  append(...children){this.children.push(...children);}
  replaceChildren(...children){this._text='';this.children=children;if(this.tag==='select')this.value=children[0]?.value??'';}
  querySelectorAll(tag){return this.children.flatMap(c=>[...(c.tag===tag?[c]:[]),...c.querySelectorAll(tag)]);}
 }
 const ids=[...readFileSync(new URL('../public/parking.html',import.meta.url),'utf8').matchAll(/id="([^"]+)"/g)].map(m=>m[1]);
 for(const id of ids)elements[id]=new Element();
 for(const id of ['parking-zone','parking-vehicle','parking-existing'])elements[id].tag='select';
 for(const id of ['parking-controls','parking-handoff','parking-recovery'])elements[id].hidden=true;
 class Clock extends Date{static now(){return now;}}
 const sandbox={document:{getElementById:id=>{assert.ok(elements[id],`Declared DOM element ${id}`);return elements[id];},createElement:tag=>new Element(tag)},
  Option:function(text,value){const option=new Element('option',text);option.value=value;return option;},
  Date:Clock,crypto,sessionStorage:{getItem:key=>storage.get(key)??null,setItem:(key,value)=>storage.set(key,value),removeItem:key=>storage.delete(key)},
  fetch:async(path,options={})=>{
   assert.ok(path.startsWith('/api/parking'),'No external provider fetch');
   const req={path,method:options.method,body:options.body?JSON.parse(options.body):undefined};requests.push(req);
   const custom=await intercept?.(req);if(custom)return custom;
   if(path.endsWith('/config'))return Response.json(catalog);
   if(path.endsWith('/prepare'))return Response.json({handoff:{url:'https://m.paybyphone.com/',instructions:'Verify the posted sign and vehicle'},note:'Not paid or reserved'});
   if(options.body)return Response.json({ok:true});
   return Response.json({sessions});
  }};
 await vm.runInNewContext('(async()=>{'+source+'\n})()',sandbox);
 function fill(){
  const body=report();
  for(const [id,value] of Object.entries({'parking-zone':body.zoneCode,'parking-vehicle':body.vehicleId,'parking-buy-minutes':'60','parking-duration':'60','parking-start':body.startedAt,'parking-expiry':body.expiresAt,'parking-amount':'450','parking-currency':'USD'}))elements[id].value=value;
  for(const id of ['parking-zone-verified','parking-vehicle-verified','parking-paid','parking-consent'])elements[id].checked=true;
 }
 fill();
 return {elements,requests,all,storage,fill,intercept:fn=>{intercept=fn;},
  submit:()=>elements['parking-report'].onsubmit({preventDefault(){}}),
  prepare:()=>elements['parking-prepare'].onsubmit({preventDefault(){}})};
}
test('parking UI reviews official handoff without recording charging or trusting arbitrary provider links',async()=>{
 const c=await client();await c.prepare();
 assert.equal(c.requests.filter(r=>r.body).length,1);assert.equal(c.requests.at(-1).path,'/api/parking/prepare');
 assert.equal(c.elements['parking-open'].href,'https://m.paybyphone.com/');
 assert.equal(c.elements['parking-handoff'].hidden,false);assert.match(c.elements['parking-summary'].textContent,/Final cost: unknown/);
 assert.match(c.elements['parking-status'].textContent,/does not record payment or schedule reminders/);
 assert.equal(c.storage.size,0);
 c.intercept(r=>r.path.endsWith('/prepare')?Response.json({handoff:{url:'https://evil.synthetic.test/',instructions:'Untrusted'},note:''}):undefined);
 await c.prepare();assert.equal(c.elements['parking-handoff'].hidden,true);assert.match(c.elements['parking-status'].textContent,/Unsupported official handoff/);
});
test('parking UI uncertain save locks changed drafts and retries the exact original payload after reload',async()=>{
 const storage=new Map(),c=await client({storage});c.intercept(r=>{if(r.path.endsWith('/record'))throw Error('lost response');});
 await c.submit();const original=c.requests.at(-1).body;
 assert.match(c.elements['parking-status'].textContent,/Save not confirmed/);
 assert.equal(c.elements['parking-recovery'].hidden,false);assert.equal(c.elements['parking-selection'].disabled,true);
 c.elements['parking-amount'].value='999';const count=c.requests.length;await c.submit();await c.prepare();assert.equal(c.requests.length,count);
 const reloaded=await client({storage});
 assert.equal(reloaded.requests.some(r=>r.body),false,'Reload never automatically writes');
 assert.equal(reloaded.elements['parking-report-fields'].disabled,true);
 reloaded.elements['parking-amount'].value='777';await reloaded.submit();assert.equal(reloaded.requests.some(r=>r.body),false);
 await reloaded.elements['parking-retry'].onclick();
 assert.deepEqual(reloaded.requests.find(r=>r.body).body,original);
 assert.equal(storage.size,0);assert.equal(reloaded.elements['parking-recovery'].hidden,true);
 assert.equal(reloaded.elements['parking-paid'].checked,false);assert.equal(reloaded.elements['parking-consent'].checked,false);
 assert.match(reloaded.elements['parking-status'].textContent,/Session saved.*no payment was made/);
});
test('parking UI definitive rejection releases pending save but requires renewed payment and room consent',async()=>{
 for(const status of [400,409]){
  const c=await client();c.intercept(r=>r.body?Response.json({error:'Refresh and review'},{status}):undefined);
  await c.submit();assert.equal(c.storage.size,0);assert.equal(c.elements['parking-report-fields'].disabled,false);
  assert.equal(c.elements['parking-paid'].checked,false);assert.equal(c.elements['parking-consent'].checked,false);
  assert.match(c.elements['parking-status'].textContent,/Save rejected/);
 }
});
test('parking UI handles unavailable and denied states without rendering private sessions or sending writes',async()=>{
 for(const status of [401,403,404,503]){
  const c=await client({intercept:()=>Response.json({error:'Unavailable synthetic parking'},{status})});
  assert.equal(c.elements['parking-controls'].hidden,true);assert.match(c.elements['parking-status'].textContent,/Unavailable synthetic parking/);
  await c.submit();await c.prepare();assert.equal(c.requests.some(r=>r.body),false);
 }
 const c=await client({sessions:[saved()]});c.intercept(()=>Response.json({error:'Permission revoked'},{status:403}));
 await c.elements['parking-refresh'].onclick();
 assert.equal(c.elements['parking-controls'].hidden,true);assert.equal(c.elements['parking-sessions'].children.length,0);
 const count=c.requests.length;await c.submit();assert.equal(c.requests.length,count);
});
test('parking UI renders hostile session metadata as text and exposes revision-specific extend and cancel',async()=>{
 const session={...saved(),zoneCode:'<img src=x onerror=alert(1)>'},c=await client({sessions:[session]});
 assert.match(c.elements['parking-sessions'].textContent,/<img src=x onerror=alert\(1\)>/);
 assert.equal(c.all.some(e=>e.tag==='img'),false);
 c.elements['parking-existing'].value=session.id;c.elements['parking-existing'].onchange();
 assert.equal(c.elements['parking-start'].value,new Date(now).toISOString());
 assert.equal(c.elements['parking-zone-verified'].checked,false);assert.equal(c.elements['parking-paid'].checked,false);assert.equal(c.elements['parking-consent'].checked,false);
 await c.submit();const extension=c.requests.find(r=>r.path.endsWith('/extend'));
 assert.equal(extension.body.id,session.id);assert.equal(extension.body.revision,3);
 const button=c.all.find(e=>e.tag==='button'&&e.textContent.startsWith('Cancel Hub'));await button.onclick();
 const cancellation=c.requests.find(r=>r.path.endsWith('/cancel'));
 assert.deepEqual(Object.keys(cancellation.body).sort(),['id','key','revision']);
 assert.equal(cancellation.body.id,session.id);assert.equal(cancellation.body.revision,3);
});
test('parking UI selection and amount edits invalidate prior handoff and payment attestation',async()=>{
 const c=await client();
 for(const id of ['parking-zone','parking-vehicle','parking-buy-minutes','parking-extend-handoff','parking-duration','parking-start','parking-expiry','parking-amount','parking-currency']){
  c.fill();c.elements['parking-handoff'].hidden=false;c.elements[id].oninput();
  assert.equal(c.elements['parking-handoff'].hidden,true);assert.equal(c.elements['parking-paid'].checked,false);
  if(id==='parking-zone')assert.equal(c.elements['parking-zone-verified'].checked,false);
  if(id==='parking-vehicle')assert.equal(c.elements['parking-vehicle-verified'].checked,false);
 }
});
test('parking UI storage failure sends no report and saved refresh failure never repeats checkout',async()=>{
 const c=await client();
 c.storage.set=()=>{throw Error('Storage disabled');};await c.submit();
 assert.equal(c.requests.some(r=>r.body),false);assert.match(c.elements['parking-status'].textContent,/No request was sent/);
 const d=await client();d.intercept(r=>r.path==='/api/parking'?Response.json({error:'read unavailable'},{status:503}):undefined);
 await d.submit();assert.match(d.elements['parking-status'].textContent,/Session saved, but refresh failed/);
 assert.equal(d.storage.size,0);assert.equal(d.requests.filter(r=>r.body).length,1);
});
test('parking UI refresh never reuses physical verification or payment attestation for a changed selection',async()=>{
 const c=await client();c.elements['parking-zone'].value='50124';
 c.elements['parking-zone-verified'].checked=true;c.elements['parking-paid'].checked=true;
 c.elements['parking-handoff'].hidden=false;
 await c.elements['parking-refresh'].onclick();
 assert.equal(c.elements['parking-zone'].value,'50123');
 assert.equal(c.elements['parking-zone-verified'].checked,false);
 assert.equal(c.elements['parking-paid'].checked,false);
 assert.equal(c.elements['parking-handoff'].hidden,true);
});
test('parking UI buys added extension minutes but reports the cumulative session duration',async()=>{
 const session=saved(),c=await client({sessions:[session]});
 c.elements['parking-buy-minutes'].value='30';c.elements['parking-duration'].value='90';
 c.elements['parking-extend-handoff'].checked=true;
 c.elements['parking-expiry'].value=new Date(now+5400000).toISOString();
 await c.prepare();
 const prepare=c.requests.find(r=>r.path.endsWith('/prepare'));
 assert.equal(prepare.body.durationMinutes,30);assert.equal(prepare.body.operation,'extend');
 assert.equal(c.requests.filter(r=>r.body).length,1);assert.equal(c.storage.size,0);
 c.elements['parking-existing'].value=session.id;
 await c.submit();
 const extension=c.requests.find(r=>r.path.endsWith('/extend'));
 assert.equal(extension.body.durationMinutes,90);assert.equal(extension.body.id,session.id);assert.equal(extension.body.revision,3);
 assert.equal(extension.body.expiresAt,new Date(now+5400000).toISOString());
 assert.equal(Object.hasOwn(extension.body,'operation'),false);
 const start=await client();start.elements['parking-buy-minutes'].value='15';start.elements['parking-duration'].value='60';
 await start.prepare();assert.equal(start.requests.at(-1).body.durationMinutes,15);assert.equal(start.requests.at(-1).body.operation,'start');
});
test('parking UI malformed denial removes prior session data before parsing and prevents further writes',async()=>{
 const c=await client({sessions:[saved()]});
 assert.equal(c.elements['parking-sessions'].children.length,1);
 c.intercept(()=>new Response('<html>denied</html>',{status:403,headers:{'content-type':'text/html'}}));
 await c.elements['parking-refresh'].onclick();
 assert.equal(c.elements['parking-controls'].hidden,true);assert.equal(c.elements['parking-sessions'].children.length,0);
 assert.equal(c.elements['parking-recovery'].hidden,true);
 const before=c.requests.length;await c.submit();await c.prepare();assert.equal(c.requests.length,before);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {createPrivateAiFeedback} from '../../../src/integrations/feedback/private-intake.js';
const id='12345678-1234-4123-8123-123456789abc';
const args={id,title:'Synthetic report',details:'A fictional button did not respond',confirmation:'exact-consent'};
const actor={id:'fictional-child',email:'child@example.invalid',role:'child'};
function fixture(){
 let active=true,consent=true,calls=[];const receipts=new Map();
 const gateway=createPrivateAiFeedback({enabled:true,resolvePrincipal:async c=>active&&c==='verified-client'?actor:null,
 verifyConsent:async(c,u,p,confirmation)=>consent&&c==='verified-client'&&u===actor&&confirmation===args.confirmation&&p.id===id&&p.title===args.title&&p.details===args.details,
 save:async(request,_env,user,send)=>{const body=await request.json();calls.push({path:new URL(request.url).pathname,body,user});assert.throws(()=>send());if(!receipts.has(body.id))receipts.set(body.id,{id:body.id,state:'pending'});return Response.json(receipts.get(body.id));}});
 return {gateway,calls,receipts,revoke:()=>{active=false;},withdraw:()=>{consent=false;}};
}
test('private text intake uses verified reporter, fixed submit route and stable retry ID',async()=>{
 const f=fixture(),a=await f.gateway.submit('verified-client',args,{}),b=await f.gateway.submit('verified-client',args,{});
 assert.deepEqual(a,{ok:true,receipt:{id,state:'pending'}});assert.deepEqual(b,a);assert.equal(f.receipts.size,1);
 assert.deepEqual(f.calls[0],{path:'/api/feedback/submit',body:{id,title:args.title,details:args.details,confirmPrivateFeedback:true,includeContext:false,includeName:false},user:actor});
 f.revoke();assert.equal((await f.gateway.submit('verified-client',args,{})).ok,false);assert.equal(f.calls.length,2);
});
test('default-off, missing consent, spoofed identity, altered payload and unsupported screenshots fail before storage',async()=>{
 const f=fixture(),off=createPrivateAiFeedback({resolvePrincipal(){throw Error('must not call');}});
 assert.equal((await off.submit('verified-client',args,{})).ok,false);
 for(const a of [{...args,role:'owner'},{...args,screenshot:{}},{...args,details:'changed'},{...args,confirmation:''},{...args,id:'bad'}])assert.equal((await f.gateway.submit('verified-client',a,{})).ok,false);
 assert.equal((await f.gateway.submit('forged-client',args,{})).ok,false);
 f.withdraw();assert.equal((await f.gateway.submit('verified-client',args,{})).ok,false);assert.equal(f.calls.length,0);
});
test('storage exceptions, invalid acknowledgements and quota denial preserve retry guidance and expose no diagnostics',async()=>{
 for(const save of [async()=>{throw Error('private synthetic secret');},async()=>Response.json({id:'wrong',state:'pending'}),async()=>Response.json({error:'private detail'},{status:429})]){
  const gateway=createPrivateAiFeedback({enabled:true,resolvePrincipal:async()=>actor,verifyConsent:async()=>true,save});
  const result=await gateway.submit('verified-client',args,{});
  assert.deepEqual(result,{ok:false,error:'Private feedback unavailable; preserve the draft and submission ID'});
 }
});

test('submission ID conflicts request fresh consent without leaking ownership or retrying blindly',async()=>{
 let calls=0;const gateway=createPrivateAiFeedback({enabled:true,resolvePrincipal:async()=>actor,verifyConsent:async()=>true,save:async()=>{calls++;return Response.json({error:'private reporter details'},{status:409});}});
 const result=await gateway.submit('verified-client',args,{});
 assert.deepEqual(result,{ok:false,error:'Submission ID conflict; review the existing submission if authorized, or obtain fresh consent for a new submission ID'});
 assert.equal(calls,1);
});

test('persisted report survives lost or malformed acknowledgement and a freshly consented same-ID retry',async()=>{
 for(const failure of ['lost','malformed']){
  const reports=new Map();let consent='first-consent',checks=0,writes=0,attempts=0;
  const gateway=createPrivateAiFeedback({enabled:true,resolvePrincipal:async()=>actor,
   verifyConsent:async(_context,user,payload,confirmation)=>{
    checks++;
    return user===actor&&confirmation===consent&&payload.id===id&&payload.title===args.title&&payload.details===args.details;
   },
   save:async(request,_env,user)=>{
    assert.equal(user,actor);const payload=await request.json();attempts++;
    if(!reports.has(payload.id)){writes++;reports.set(payload.id,{id:payload.id,state:'pending'});}
    if(attempts===1){
     if(failure==='lost')throw Error('synthetic lost acknowledgement');
     return Response.json({id:payload.id,state:'invalid'});
    }
    return Response.json(reports.get(payload.id));
   }});
  const first=await gateway.submit('verified-client',{...args,confirmation:'first-consent'},{});
  assert.deepEqual(first,{ok:false,error:'Private feedback unavailable; preserve the draft and submission ID'});
  assert.equal(reports.size,1);assert.equal(writes,1);
  consent='fresh-consent';
  assert.equal((await gateway.submit('verified-client',{...args,confirmation:'first-consent'},{})).ok,false);
  assert.equal(attempts,1);
  const retry=await gateway.submit('verified-client',{...args,confirmation:'fresh-consent'},{});
  assert.deepEqual(retry,{ok:true,receipt:reports.get(id)});
  assert.equal(checks,3);assert.equal(attempts,2);assert.equal(writes,1);assert.equal(reports.size,1);
 }
});

test('receipt status is default-off and accepts only a bounded ID before resolving identity',async()=>{
 let calls=0;
 const off=createPrivateAiFeedback();
 assert.deepEqual(await off.status(null,{id},{}),{ok:false,error:'Private feedback unavailable; preserve the draft and submission ID'});
 const gateway=createPrivateAiFeedback({enabled:true,resolvePrincipal:async()=>{calls++;return actor;},verifyConsent:async()=>{throw Error('Read must not request write consent');}});
 for(const args of [null,[],{}, {id:123},{id:'invalid'},{id,role:'owner'}]){
  assert.deepEqual(await gateway.status('verified-client',args,{}),{ok:false,error:'Invalid private feedback request'});
 }
 assert.equal(calls,0);
});
test('receipt status authenticates every lookup and exposes only the matching receipt, not private response fields',async()=>{
 let active=true,reads=0;
 const gateway=createPrivateAiFeedback({enabled:true,resolvePrincipal:async context=>active&&context==='verified-client'?actor:null,
  verifyConsent:async()=>{throw Error('No submission consent needed to read');},
  save:async(request,env,user,send)=>{
   reads++;assert.equal(request.method,'GET');assert.equal(request.url,'https://private-feedback.invalid/api/feedback/report?id='+id);
   assert.equal(request.body,null);assert.equal(user,actor);assert.deepEqual(env,{synthetic:true});assert.throws(()=>send());
   return Response.json({id,state:'pending',title:'Private text',details:'Private details',reporter:'Private name',hasScreenshot:true,issueUrl:'restricted'});
  }});
 assert.deepEqual(await gateway.status('verified-client',{id},{synthetic:true}),{ok:true,receipt:{id,state:'pending'}});
 active=false;
 assert.deepEqual(await gateway.status('verified-client',{id},{}),{ok:false,error:'Private feedback not authorized'});
 assert.equal(reads,1);
});
test('receipt status fails safely on unavailable records, invalid acknowledgements and service exceptions',async()=>{
 const unavailable={ok:false,error:'Private feedback unavailable; preserve the draft and submission ID'};
 for(const save of [
  async()=>Response.json({error:'private'},{status:404}),
  async()=>Response.json({error:'private'},{status:503}),
  async()=>Response.json({id:'wrong',state:'pending'}),
  async()=>Response.json({id,state:'invalid'}),
  async()=>new Response('not json'),
  async()=>{throw Error('private service diagnostic');}
 ]){
  const gateway=createPrivateAiFeedback({enabled:true,resolvePrincipal:async()=>actor,verifyConsent:async()=>true,save});
  assert.deepEqual(await gateway.status('verified-client',{id},{}),unavailable);
 }
 const denied=createPrivateAiFeedback({enabled:true,resolvePrincipal:async()=>actor,verifyConsent:async()=>true,save:async()=>new Response(null,{status:403})});
 assert.deepEqual(await denied.status('verified-client',{id},{}),{ok:false,error:'Private feedback not authorized'});
});
test('invalid host identities and rejected authorization or consent cannot reach the feedback service',async()=>{
 let saves=0;
 const save=async()=>{saves++;throw Error('must not save');};
 for(const user of [null,{}, {...actor,id:3},{...actor,id:''},{...actor,email:3},{...actor,email:''},{...actor,role:'admin'}]){
  const gateway=createPrivateAiFeedback({enabled:true,resolvePrincipal:async()=>user,verifyConsent:async()=>true,save});
  assert.deepEqual(await gateway.submit('verified-client',args,{}),{ok:false,error:'Private feedback not authorized'});
  assert.deepEqual(await gateway.status('verified-client',{id},{}),{ok:false,error:'Private feedback not authorized'});
 }
 for(const stage of ['resolve','consent']){
  const gateway=createPrivateAiFeedback({enabled:true,resolvePrincipal:async()=>{if(stage==='resolve')throw Error('private auth failure');return actor;},
   verifyConsent:async()=>{throw Error('private consent failure');},save});
  assert.equal((await gateway.submit('verified-client',args,{})).ok,false);
  if(stage==='resolve')assert.equal((await gateway.status('verified-client',{id},{})).ok,false);
 }
 assert.equal(saves,0);
});
test('configuration and malformed submissions fail closed before host callbacks',async()=>{
 assert.throws(()=>createPrivateAiFeedback({enabled:'true'}));
 for(const config of [{},{resolvePrincipal:()=>actor},{resolvePrincipal:()=>actor,verifyConsent:true},{resolvePrincipal:()=>actor,verifyConsent:()=>true,save:true}]){
  assert.throws(()=>createPrivateAiFeedback({enabled:true,...config}));
 }
 let calls=0;const gateway=createPrivateAiFeedback({enabled:true,resolvePrincipal:async()=>{calls++;return actor;},verifyConsent:async()=>true});
 for(const value of [null,[],{}, {...args,id:3},{...args,title:3},{...args,title:' '},{...args,title:'x'.repeat(121)},
  {...args,details:3},{...args,details:' '},{...args,details:'x'.repeat(3001)},{...args,confirmation:3},{...args,confirmation:'x'.repeat(2049)}]){
  assert.deepEqual(await gateway.submit('verified-client',value,{}),{ok:false,error:'Invalid private feedback request'});
 }
 assert.equal(calls,0);
});

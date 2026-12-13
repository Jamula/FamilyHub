import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,readFileSync,readdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createPrivateAiFeedback} from '../../../src/integrations/feedback/private-intake.js';
import {feedbackAPI} from '../../../src/feedback.js';
import {people,member} from '../../../src/policy.js';
import {open} from '../../../src/vault.js';

// The real service requires directory members. Resolve its static roles locally;
// all stored content, client grants, consent, keys and provider responses are synthetic.
const actor=member(Object.values(people).find(p=>p.role==='child').email);
const other=member(Object.values(people).find(p=>p.role==='parent').email);
const owner=member(Object.values(people).find(p=>p.role==='owner').email);
const noProvider=()=>{throw Error('Unexpected provider request');};
function fixture(t){
 const folder=mkdtempSync(join(tmpdir(),'feedback-intake-')),path=join(folder,'feedback.sqlite');
 let sql=new DatabaseSync(path),active=true,consent='synthetic-consent',saveFailure=null;
 t.after(()=>{sql.close();rmSync(folder,{recursive:true});});
 for(const name of readdirSync(new URL('../../../migrations/',import.meta.url)).sort())sql.exec(readFileSync(new URL('../../../migrations/'+name,import.meta.url),'utf8'));
 const DB={prepare(query){const bound=(args=[])=>({first:async()=>sql.prepare(query).get(...args)??null,all:async()=>({results:sql.prepare(query).all(...args)}),run:async()=>sql.prepare(query).run(...args)});return {...bound(),bind:(...args)=>bound(args)};}};
 const env={DB,FEEDBACK_ENABLED:'true',GOOGLE_VAULT_KEY:btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))};
 const draft={id:crypto.randomUUID(),title:'Synthetic button failure',details:'A fictional control did not respond',confirmation:consent};
 const calls=[];
 const gateway=createPrivateAiFeedback({enabled:true,
  resolvePrincipal:async context=>active?({'synthetic-client':actor,'other-client':other,'owner-client':owner}[context]??null):null,
  verifyConsent:async(context,user,payload,confirmation)=>context==='synthetic-client'&&user.id===actor.id&&consent!==null&&confirmation===consent&&payload.id===draft.id&&payload.title===draft.title&&payload.details===draft.details,
  save:async(request,bindings,user,send)=>{
   calls.push({method:request.method,path:new URL(request.url).pathname});
   const response=await feedbackAPI(request,bindings,user,send);
   if(request.method==='POST'&&response.ok&&saveFailure){
    const failure=saveFailure;saveFailure=null;
    if(failure==='lost')throw Error('synthetic lost acknowledgement');
    return Response.json({id:draft.id,state:'invalid'});
   }
   return response;
  }});
 return {gateway,env,draft,calls,get sql(){return sql;},reopen(){sql.close();sql=new DatabaseSync(path);},
  revoke(){active=false;},withdraw(){consent=null;},renew(){consent='renewed-consent';return consent;},failNext(value){saveFailure=value;},
  api(route,body,user=owner,send=noProvider){
   const origin='https://hub.test';
   return feedbackAPI(new Request(origin+'/api/feedback/'+route,body===undefined?{}:{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify(body)}),env,user,send);
  }};
}
test('real private service encrypts text-only intake and preserves one receipt across concurrent retries and reopen',async t=>{
 const f=fixture(t),results=await Promise.all(Array.from({length:4},()=>f.gateway.submit('synthetic-client',f.draft,f.env)));
 const expected={ok:true,receipt:{id:f.draft.id,state:'pending'}};
 for(const value of results)assert.deepEqual(value,expected);
 assert.equal(f.sql.prepare('SELECT count(*) AS n FROM feedback').get().n,1);
 const row=f.sql.prepare('SELECT * FROM feedback').get();
 assert.equal(row.reporter_id,actor.id);assert.equal(row.screenshot,null);assert.equal(row.payload.includes(f.draft.details),false);
 const payload=await open(f.env,row.payload,'feedback:'+actor.email+':'+f.draft.id);
 assert.equal(payload.details,f.draft.details);assert.equal(payload.context,'unspecified');assert.equal(payload.includeName,false);
 assert.equal(payload.screenshot,undefined);assert.equal(payload.relatedRequestId,null);
 f.reopen();
 assert.deepEqual(await f.gateway.status('synthetic-client',{id:f.draft.id},f.env),expected);
 assert.deepEqual(await f.gateway.submit('synthetic-client',f.draft,f.env),expected);
 const before=f.sql.prepare('SELECT * FROM feedback').get();
 assert.deepEqual(await f.gateway.status('owner-client',{id:f.draft.id},f.env),expected);
 const unavailable=await f.gateway.status('other-client',{id:f.draft.id},f.env);
 assert.deepEqual(unavailable,await f.gateway.status('other-client',{id:crypto.randomUUID()},f.env));
 assert.equal(unavailable.ok,false);
 assert.deepEqual(f.sql.prepare('SELECT * FROM feedback').get(),before);
 f.revoke();const calls=f.calls.length;
 assert.equal((await f.gateway.status('synthetic-client',{id:f.draft.id},f.env)).ok,false);
 assert.equal((await f.gateway.submit('synthetic-client',f.draft,f.env)).ok,false);assert.equal(f.calls.length,calls);
});
test('lost and malformed save acknowledgements recover read-only after reopen without new consent or duplicate writes',async t=>{
 for(const failure of ['lost','malformed'])await t.test(failure,async t=>{
  const f=fixture(t);f.failNext(failure);
  assert.deepEqual(await f.gateway.submit('synthetic-client',f.draft,f.env),{ok:false,error:'Private feedback unavailable; preserve the draft and submission ID'});
  f.withdraw();f.reopen();
  assert.deepEqual(await f.gateway.status('synthetic-client',{id:f.draft.id},f.env),{ok:true,receipt:{id:f.draft.id,state:'pending'}});
  assert.equal((await f.gateway.submit('synthetic-client',f.draft,f.env)).ok,false);
  assert.equal(f.calls.filter(c=>c.method==='POST').length,1);
  const confirmation=f.renew();
  assert.equal((await f.gateway.submit('synthetic-client',{...f.draft,confirmation},f.env)).ok,true);
  assert.equal(f.sql.prepare('SELECT count(*) AS n FROM feedback').get().n,1);
  assert.deepEqual(f.calls.map(c=>c.path),['/api/feedback/submit','/api/feedback/report','/api/feedback/submit']);
 });
});
test('withdrawn or changed consent and spoofed inputs cannot write; service conflicts do not expose another reporter',async t=>{
 const f=fixture(t);
 for(const args of [{...f.draft,details:'Changed text'},{...f.draft,id:crypto.randomUUID()},{...f.draft,confirmation:'forged'},
  {...f.draft,reporter:'forged'},{...f.draft,role:'owner'},{...f.draft,screenshot:null},{...f.draft,includeContext:true},{...f.draft,confirmPublicIssue:true}]){
  assert.equal((await f.gateway.submit('synthetic-client',args,f.env)).ok,false);
 }
 assert.equal((await f.gateway.submit('unverified-client',f.draft,f.env)).ok,false);
 f.withdraw();assert.equal((await f.gateway.submit('synthetic-client',f.draft,f.env)).ok,false);assert.equal(f.calls.length,0);
 const confirmation=f.renew();
 assert.equal((await f.gateway.submit('synthetic-client',{...f.draft,confirmation},f.env)).ok,true);
 const direct={id:f.draft.id,title:f.draft.title,details:f.draft.details,confirmPrivateFeedback:true};
 for(const [user,body] of [[actor,{...direct,details:'Changed'}],[other,direct]]){
  assert.equal((await f.api('submit',body,user)).status,409);
 }
 assert.equal(f.sql.prepare('SELECT count(*) AS n FROM feedback').get().n,1);
});
test('real encryption, storage, disabled intake and quota failures never produce a success receipt',async t=>{
 for(const failure of ['key','storage','disabled','quota','invalid-member'])await t.test(failure,async t=>{
  const f=fixture(t);
  if(failure==='key')f.env.GOOGLE_VAULT_KEY='invalid';
  if(failure==='storage')f.env.DB={prepare(){throw Error('synthetic private storage diagnostic');}};
  if(failure==='disabled')f.env.FEEDBACK_ENABLED='false';
  if(failure==='quota'){
   for(let i=0;i<5;i++)assert.equal((await f.api('submit',{id:crypto.randomUUID(),title:'Synthetic quota',details:'Synthetic only',confirmPrivateFeedback:true},actor)).status,200);
  }
  const gateway=failure==='invalid-member'?createPrivateAiFeedback({enabled:true,resolvePrincipal:async()=>({id:'synthetic-nonmember',email:'synthetic@example.invalid',role:'owner'}),verifyConsent:async()=>true}):f.gateway;
  const result=await gateway.submit('synthetic-client',f.draft,f.env);
  assert.equal(result.ok,false);assert.equal(JSON.stringify(result).includes('diagnostic'),false);
  assert.equal(f.sql.prepare('SELECT count(*) AS n FROM feedback').get().n,failure==='quota'?5:0);
 });
});
test('AI intake cannot publish; existing owner exact-preview and uncertain-publication recovery stay separate',async t=>{
 const f=fixture(t);await f.gateway.submit('synthetic-client',f.draft,f.env);
 const id=f.draft.id,review={id,publicTitle:'Sanitized synthetic @title',publicDetails:'Reviewed <text>'};
 assert.equal((await f.api('preview',review,actor)).status,403);
 const preview=await (await f.api('preview',review)).json(),text=JSON.stringify(preview.payload);
 for(const value of [actor.email,f.draft.details,'@title','<text>'])assert.equal(text.includes(value),false);
 f.env.GITHUB_FEEDBACK_TOKEN='synthetic-never-live';
 const approval={...review,digest:preview.digest,confirmPublicIssue:true};
 assert.equal((await f.api('publish',{...approval,publicDetails:'Changed'},owner)).status,400);
 let publications=0;
 assert.equal((await f.api('publish',approval,owner,async()=>{publications++;throw Error('synthetic timeout');})).status,502);
 assert.equal((await f.api('publish',approval)).status,409);
 assert.deepEqual(await f.gateway.status('synthetic-client',{id},f.env),{ok:true,receipt:{id,state:'uncertain'}});
 const reconcile={id,issueNumber:73,confirmExistingIssue:true};
 const read=async(url,init)=>{
  assert.equal(url,'https://api.github.com/repos/Jamula/FamilyHub/issues/73');assert.equal(init.method,'GET');assert.equal(init.body,undefined);
  return Response.json({...preview.payload,number:73,html_url:'https://github.com/Jamula/FamilyHub/issues/73'});
 };
 assert.equal((await f.api('reconcile',reconcile,owner,read)).status,200);
 assert.equal((await f.api('reconcile',reconcile)).status,200);
 assert.equal(publications,1);
 assert.deepEqual(await f.gateway.status('synthetic-client',{id},f.env),{ok:true,receipt:{id,state:'published'}});
});

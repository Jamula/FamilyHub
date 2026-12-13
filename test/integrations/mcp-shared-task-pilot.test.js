import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Worker} from 'node:worker_threads';
import {generateKeyPair,SignJWT} from 'jose';
import {createMcpResourceBoundary} from '../../src/integrations/mcp-resource.js';
import {createMcpTaskGateway} from '../../src/integrations/mcp-task-gateway.js';

// Test-only storage/consent model, not a Hub write backend or production schema.
// No real OAuth issuer, account, provider, source fetch or outbound request.
const resource='https://synthetic.example/mcp',issuer='https://issuer.synthetic.example/';
const protocol='2026-07-28',meta={
 'io.modelcontextprotocol/protocolVersion':protocol,
 'io.modelcontextprotocol/clientCapabilities':{}
};
const unavailable=()=>({ok:false,error:'Task unavailable'});
const proposed=(requestId='synthetic-plan-1',expectedVersion=1,taskId='synthetic-family')=>({
 taskId,requestId,expectedVersion,result:{
  summary:'Consider the fictional public park.',
  sourceReferences:[{url:'https://public.example/park',title:'Fictional public park'}],
  uncertainties:['Opening times need confirmation.']
 }
});
function open(path){
 const db=new DatabaseSync(path);db.exec('PRAGMA busy_timeout=5000');return db;
}
// Shared by the request backend and independent SQLite worker connections.
// No asynchronous operation may run between BEGIN and COMMIT/ROLLBACK.
function persistProposal(db,member,args,{failAfterWrite=false,failAfterReceipt=false,afterWrite}={}){
 db.exec('BEGIN IMMEDIATE');
 try{
  const task=db.prepare('SELECT * FROM tasks WHERE id=?').get(args.taskId);
  const permitted=task&&(task.room==='family'||['owner','parent'].includes(member.role))&&
   db.prepare('SELECT 1 FROM assignments WHERE task_id=? AND member_id=?').get(task.id,member.id);
  if(!permitted){db.exec('ROLLBACK');return {ok:false,error:'Task unavailable'};}
  const canonical=JSON.stringify([args.taskId,args.expectedVersion,args.result.summary,
   args.result.sourceReferences.map(source=>[source.url,source.title]),args.result.uncertainties]);
  const key=[member.id,'task_propose',task.room,args.requestId];
  const existing=db.prepare('SELECT canonical,receipt FROM receipts WHERE member_id=? AND operation=? AND audience=? AND request_id=?').get(...key);
  if(existing){
   db.exec('COMMIT');
   return existing.canonical===canonical?{ok:true,receipt:JSON.parse(existing.receipt)}:{ok:false,error:'Idempotency conflict'};
  }
  if(task.version!==args.expectedVersion){db.exec('ROLLBACK');return {ok:false,error:'Version conflict',version:task.version};}
  const receipt={requestId:args.requestId,taskId:task.id,version:task.version+1,by:member.id,
   clientId:member.clientId,audience:task.room,status:'draft',createdAt:new Date().toISOString(),result:args.result};
  const updated=db.prepare('UPDATE tasks SET version=version+1,proposal=? WHERE id=? AND version=?')
   .run(JSON.stringify(receipt),task.id,args.expectedVersion);
  if(updated.changes!==1)throw Error('Synthetic concurrent update');
  afterWrite?.();
  if(failAfterWrite)throw Error('Sensitive synthetic storage diagnostics after update');
  db.prepare('INSERT INTO receipts VALUES(?,?,?,?,?,?)').run(...key,canonical,JSON.stringify(receipt));
  if(failAfterReceipt)throw Error('Sensitive synthetic storage diagnostics after receipt');
  db.exec('COMMIT');
  return {ok:true,receipt};
 }catch(error){db.exec('ROLLBACK');throw error;}
}
async function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'family-mcp-pilot-')),path=join(dir,'synthetic.sqlite');
 let sql=open(path);
 t.after(()=>{sql.close();rmSync(dir,{recursive:true});});
 sql.exec(`CREATE TABLE tasks(id TEXT PRIMARY KEY,room TEXT,title TEXT,version INTEGER,proposal TEXT);
  CREATE TABLE assignments(task_id TEXT,member_id TEXT,PRIMARY KEY(task_id,member_id));
  CREATE TABLE receipts(member_id TEXT,operation TEXT,audience TEXT,request_id TEXT,canonical TEXT,receipt TEXT,
   PRIMARY KEY(member_id,operation,audience,request_id));`);
 for(const [id,room] of [['synthetic-family','family'],['synthetic-parents','parents']]){
  sql.prepare('INSERT INTO tasks VALUES(?,?,?,1,NULL)').run(id,room,'Choose a fictional park');
  for(const member of ['fictional-parent','fictional-child-a','fictional-child-b']){
   sql.prepare('INSERT INTO assignments VALUES(?,?)').run(id,member);
  }
 }
 const {privateKey,publicKey}=await generateKeyPair('ES256');
 const members=new Map([
  ['fictional-parent',{id:'fictional-parent',role:'parent'}],
  ['fictional-child-a',{id:'fictional-child-a',role:'child'}],
  ['fictional-child-b',{id:'fictional-child-b',role:'child'}]
 ]);
 const clients=new Map([
  ['fictional-parent',new Set(['parent-test'])],
  ['fictional-child-a',new Set(['client-one'])],
  ['fictional-child-b',new Set(['client-two'])]
 ]);
 const consents=new Set();
 for(const [member,connections] of clients)for(const client of connections){
  for(const task of ['synthetic-family','synthetic-parents'])consents.add(JSON.stringify([member,client,task]));
 }
 let failAfterWrite=false,failAfterReceipt=false,loseResponse=false,denyProvider=false,beforeOperation=null;
 function current(member,taskId){
  const person=members.get(member.id),task=sql.prepare('SELECT * FROM tasks WHERE id=?').get(taskId);
  return person&&clients.get(person.id)?.has(member.clientId)&&consents.has(JSON.stringify([person.id,member.clientId,taskId]))&&
   task&&(task.room==='family'||['owner','parent'].includes(person.role))&&
   sql.prepare('SELECT 1 FROM assignments WHERE task_id=? AND member_id=?').get(taskId,person.id)?{...person,clientId:member.clientId}:null;
 }
 const backend={
  async read(member,{taskId}){
   beforeOperation?.();
   if(!current(member,taskId))return unavailable();
   const task=sql.prepare('SELECT * FROM tasks WHERE id=?').get(taskId);
   return {ok:true,task:{...task,proposal:task.proposal?JSON.parse(task.proposal):null},synthetic:true};
  },
  async propose(member,args){
   beforeOperation?.();
   const person=current(member,args.taskId);
   if(!person)return unavailable();
   const saved=persistProposal(sql,person,args,{failAfterWrite,failAfterReceipt});
   if(loseResponse)throw Error('Sensitive synthetic response lost after commit');
   return saved;
  }
 };
 const boundary=createMcpResourceBoundary({
  resource,issuer,verificationKey:publicKey,
  resolveMember:async sub=>{if(denyProvider)throw Error('Sensitive synthetic identity provider denial');return members.get(sub)||null;},
  resolveClient:async(memberId,clientId)=>clients.get(memberId)?.has(clientId)===true
 });
 const gateway=createMcpTaskGateway({resource,boundary,backend});
 const token=(sub='fictional-child-a',clientId='client-one',scope='tasks:read tasks:write',audience=resource)=>
  new SignJWT({scope,client_id:clientId,role:'owner',room:'parents'})
   .setProtectedHeader({alg:'ES256',typ:'at+jwt'}).setIssuer(issuer)
   .setAudience(audience).setSubject(sub).setIssuedAt().setExpirationTime('5m').sign(privateKey);
 async function invoke(bearer,name,args){
  const response=await gateway.handle(new Request(resource,{method:'POST',headers:{
   authorization:'Bearer '+bearer,'content-type':'application/json',
   'mcp-protocol-version':protocol,'mcp-method':'tools/call','mcp-name':name
  },body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{_meta:meta,name,arguments:args}})}));
  const body=response.headers.get('content-type')?.includes('application/json')?await response.json():null;
  return {status:response.status,body,value:body?.result?.structuredContent};
 }
 return {
  path,token,invoke,clients,members,consents,
  snapshot:()=>({tasks:sql.prepare('SELECT * FROM tasks ORDER BY id').all(),receipts:sql.prepare('SELECT * FROM receipts ORDER BY member_id,request_id').all()}),
  reopen(){sql.close();sql=open(path);},
  unassign(member,task='synthetic-family'){sql.prepare('DELETE FROM assignments WHERE member_id=? AND task_id=?').run(member,task);},
  changeRoom(room){sql.prepare('UPDATE tasks SET room=? WHERE id=?').run(room,'synthetic-family');},
  fault(point){failAfterWrite=point==='update';failAfterReceipt=point==='receipt';loseResponse=point==='response';denyProvider=point==='provider';},
  beforeOperation(callback){beforeOperation=callback;}
 };
}
test('separately authenticated assigned clients retrieve persisted sources and provenance after reopening',async t=>{
 const f=await fixture(t),first=await f.token(),second=await f.token('fictional-child-b','client-two','tasks:read');
 assert.equal((await f.invoke(first,'task_read',{taskId:'synthetic-family'})).value.task.version,1);
 const args=proposed(),saved=await f.invoke(first,'task_propose',args);
 assert.equal(saved.status,200);assert.equal(saved.body.result.isError,false);
 const receipt=saved.value.receipt;
 assert.deepEqual(receipt,{requestId:args.requestId,taskId:args.taskId,version:2,by:'fictional-child-a',
  clientId:'client-one',audience:'family',status:'draft',createdAt:receipt.createdAt,result:args.result});
 assert.match(receipt.createdAt,/^\d{4}-\d{2}-\d{2}T/);
 f.reopen();
 const readback=await f.invoke(second,'task_read',{taskId:'synthetic-family'});
 assert.equal(readback.status,200);
 assert.deepEqual(readback.value.task.proposal,receipt);
 assert.equal(readback.value.task.version,2);
 const replay=await f.invoke(first,'task_propose',args);
 assert.deepEqual(replay.value.receipt,receipt);
 assert.equal(f.snapshot().receipts.length,1);
});
test('canonical replay returns one immutable receipt while altered or stale proposals preserve state',async t=>{
 const f=await fixture(t),token=await f.token(),args=proposed();
 const saved=await f.invoke(token,'task_propose',args),original=f.snapshot();
 const reordered={...args,result:{uncertainties:args.result.uncertainties,
  sourceReferences:args.result.sourceReferences.map(({url,title})=>({title,url})),summary:args.result.summary}};
 assert.deepEqual((await f.invoke(token,'task_propose',reordered)).value.receipt,saved.value.receipt);
 for(const altered of [
  {...args,expectedVersion:2},
  {...args,result:{...args.result,summary:'Changed summary'}},
  {...args,result:{...args.result,sourceReferences:[{url:'https://public.example/other',title:'Different source'}]}},
  {...args,result:{...args.result,uncertainties:[]}}
 ])assert.equal((await f.invoke(token,'task_propose',altered)).value.error,'Idempotency conflict');
 assert.equal((await f.invoke(token,'task_propose',proposed('another-request'))).value.error,'Version conflict');
 assert.deepEqual(f.snapshot(),original);
});
test('current consent, role and assignment are checked before reads and receipt replay',async t=>{
 for(const denial of ['consent','assignment','audience','role']){
  await t.test(denial,async t=>{
   const f=await fixture(t),bearer=await f.token(),args=proposed();
   assert.equal((await f.invoke(bearer,'task_propose',args)).value.ok,true);
   const second=await f.token('fictional-child-b','client-two');
   assert.equal((await f.invoke(second,'task_propose',args)).value.error,'Version conflict');
   if(denial==='consent')f.consents.delete(JSON.stringify(['fictional-child-a','client-one',args.taskId]));
   if(denial==='assignment')f.unassign('fictional-child-a');
   if(denial==='audience')f.changeRoom('parents');
   if(denial==='role'){
    f.changeRoom('parents');f.members.set('fictional-child-a',{id:'fictional-child-a',role:'parent'});
    assert.equal((await f.invoke(bearer,'task_read',{taskId:args.taskId})).value.ok,true);
    f.members.set('fictional-child-a',{id:'fictional-child-a',role:'child'});
   }
   const original=f.snapshot();
   for(const [name,input] of [['task_read',{taskId:args.taskId}],['task_propose',args]]){
    const denied=await f.invoke(bearer,name,input);
    assert.deepEqual(denied.value,unavailable());
    assert.equal(denied.body.result.isError,true);
   }
   assert.deepEqual(f.snapshot(),original);
  });
 }
});
test('revoked member or client and wrong audience or scope cannot disclose receipts or mutate state',async t=>{
 const f=await fixture(t),bearer=await f.token(),args=proposed();
 assert.equal((await f.invoke(bearer,'task_propose',args)).value.ok,true);
 const original=f.snapshot();
 assert.equal((await f.invoke(await f.token('fictional-child-a','client-one','tasks:read'),'task_propose',args)).status,403);
 assert.equal((await f.invoke(await f.token('fictional-child-a','client-one',undefined,'https://wrong.example/mcp'),'task_propose',args)).status,401);
 f.clients.get('fictional-child-a').delete('client-one');
 for(const name of ['task_read','task_propose']){
  const denied=await f.invoke(bearer,name,name==='task_read'?{taskId:args.taskId}:args);
  assert.equal(denied.status,401);assert.equal(denied.body,null);
 }
 f.clients.get('fictional-child-a').add('client-one');f.members.delete('fictional-child-a');
 const denied=await f.invoke(bearer,'task_propose',args);
 assert.equal(denied.status,401);assert.equal(denied.body,null);
 assert.deepEqual(f.snapshot(),original);
});
test('backend rechecks consent if it changes after token verification',async t=>{
 const f=await fixture(t),bearer=await f.token(),args=proposed(),original=f.snapshot();
 f.beforeOperation(()=>f.consents.clear());
 assert.deepEqual((await f.invoke(bearer,'task_propose',args)).value,unavailable());
 assert.deepEqual(f.snapshot(),original);
});
test('private-room and forged arguments cannot turn a draft into approval or an external action',async t=>{
 const f=await fixture(t),bearer=await f.token(),original=f.snapshot();
 for(const name of ['task_read','task_propose']){
  assert.deepEqual((await f.invoke(bearer,name,name==='task_read'?{taskId:'synthetic-parents'}:proposed('private',1,'synthetic-parents'))).value,unavailable());
 }
 const adult=await f.token('fictional-parent','parent-test','tasks:read');
 assert.equal((await f.invoke(adult,'task_read',{taskId:'synthetic-parents'})).value.task.room,'parents');
 for(const [name,args] of [
  ['send_email',{to:'synthetic'}],['task_propose',{...proposed(),by:'fictional-parent'}],
  ['task_propose',{...proposed(),audience:'parents'}],
  ['task_propose',{...proposed(),result:{...proposed().result,approval:'approved'}}],
  ['task_propose',{...proposed(),expectedVersion:'1'}]
 ])assert.equal((await f.invoke(bearer,name,args)).status,400);
 assert.deepEqual(f.snapshot(),original);
});
test('provider and transactional storage failures retain the submitted draft for safe same-key recovery',async t=>{
 for(const point of ['provider','update','receipt']){
  await t.test(point,async t=>{
   const f=await fixture(t),bearer=await f.token(),draft=proposed(),original=f.snapshot();
   f.fault(point);
   const failed=await f.invoke(bearer,'task_propose',draft);
   assert.equal(failed.status,point==='provider'?401:503);
   assert.ok(!JSON.stringify(failed.body).includes('Sensitive synthetic'));
   f.reopen();assert.deepEqual(f.snapshot(),original);
   f.fault(null);
   const recovered=await f.invoke(bearer,'task_propose',draft);
   assert.equal(recovered.value.ok,true);
   assert.deepEqual(recovered.value.receipt.result,draft.result);
   assert.equal(recovered.value.receipt.requestId,draft.requestId);
   assert.equal(f.snapshot().receipts.length,1);
  });
 }
});
test('lost response after commit reconciles the original draft and key across database reopening',async t=>{
 const f=await fixture(t),bearer=await f.token(),draft=proposed();
 f.fault('response');
 const lost=await f.invoke(bearer,'task_propose',draft);
 assert.equal(lost.status,503);
 assert.equal(lost.body.error.message,'Task operation unavailable');
 f.reopen();const committed=f.snapshot();
 assert.equal(committed.receipts.length,1);
 f.fault(null);
 const replay=await f.invoke(bearer,'task_propose',draft);
 assert.deepEqual(replay.value.receipt,JSON.parse(committed.receipts[0].receipt));
 assert.deepEqual(f.snapshot(),committed);
});
test('competing authenticated requests yield one draft and one stale version without duplicate receipts',async t=>{
 const f=await fixture(t),one=await f.token(),two=await f.token('fictional-child-b','client-two');
 const responses=await Promise.all([
  f.invoke(one,'task_propose',proposed('request-one')),
  f.invoke(two,'task_propose',proposed('request-two'))
 ]);
 assert.equal(responses.filter(r=>r.value.ok).length,1);
 assert.equal(responses.filter(r=>r.value.error==='Version conflict').length,1);
 assert.equal(f.snapshot().receipts.length,1);
 assert.equal(f.snapshot().tasks.find(task=>task.id==='synthetic-family').version,2);
});
test('independent SQLite worker connections atomically serialize competing writes and duplicate retries',{timeout:15000},async t=>{
 for(const duplicate of [false,true]){
  await t.test(duplicate?'same-key retries':'competing versions',async t=>{
   const signal=new SharedArrayBuffer(12),gate=new Int32Array(signal),workers=[];
   t.after(async()=>{
    Atomics.store(gate,1,1);Atomics.notify(gate,1);
    Atomics.store(gate,2,1);Atomics.notify(gate,2);
    await Promise.all(workers.map(worker=>worker.terminate()));
   });
   const f=await fixture(t);let blocked=false;
   // Only an observed SQLITE_BUSY releases the first writer's open transaction.
   const results=await Promise.all(Array.from({length:2},(_,i)=>{
    const worker=new Worker(`
     const {workerData,parentPort}=require('node:worker_threads');
     const {DatabaseSync}=require('node:sqlite');
     const persistProposal=${persistProposal.toString()};
     const db=new DatabaseSync(workerData.path),gate=new Int32Array(workerData.signal);
     db.exec('PRAGMA busy_timeout=0');
     try{
      let result;
      if(workerData.index===0){
       result=persistProposal(db,workerData.member,workerData.args,{afterWrite(){
        Atomics.store(gate,0,1);Atomics.notify(gate,0);
        Atomics.wait(gate,1,0);
       }});
       Atomics.store(gate,2,1);Atomics.notify(gate,2);
      }else{
       Atomics.wait(gate,0,0);
       let busy=false;
       try{persistProposal(db,workerData.member,workerData.args);}
       catch(error){if(error.errcode!==5)throw error;busy=true;}
       if(!busy)throw Error('Second writer was not blocked by the open transaction');
       parentPort.postMessage({blocked:true});
       Atomics.wait(gate,2,0);
       result=persistProposal(db,workerData.member,workerData.args);
      }
      parentPort.postMessage({result});
     }
     finally{db.close();}
    `,{eval:true,workerData:{path:f.path,signal,index:i,
     member:{id:'fictional-child-a',role:'child',clientId:'client-one'},
     args:proposed(duplicate?'same-key':`request-${i}`)}});
    workers.push(worker);
    return new Promise((resolve,reject)=>{
     let value;
     worker.on('message',message=>{
      if(message.blocked){
       blocked=true;
       Atomics.store(gate,1,1);Atomics.notify(gate,1);
      }else value=message.result;
     });
     worker.on('error',reject);
     worker.on('exit',code=>{
      if(code!==0||!value)reject(Error(`Synthetic worker exited ${code} without a successful response`));
      else resolve(value);
     });
    });
   }));
   assert.equal(blocked,true);
   assert.equal(results.filter(r=>r.ok).length,duplicate?2:1);
   if(duplicate)assert.deepEqual(results[0].receipt,results[1].receipt);
   else assert.equal(results.filter(r=>r.error==='Version conflict').length,1);
   assert.equal(f.snapshot().receipts.length,1);
   assert.equal(f.snapshot().tasks.find(task=>task.id==='synthetic-family').version,2);
  });
 }
});

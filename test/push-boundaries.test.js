import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,readdirSync} from 'node:fs';
import {generateKeyPair,exportJWK} from 'jose';
import {pushAPI,publishNotices} from '../src/push.js';
import {open} from '../src/google.js';
import {people} from '../src/policy.js';
import {fixture as parkingFixture,owner,report,request} from './parking-fixture.js';
import {parkingAPI} from '../src/integrations/parking-api.js';
import {deliverParking} from '../src/integrations/parking-store.js';
import {deliverDue} from '../src/reminders.js';
import {api} from '../src/worker.js';
import {releaseFor} from '../src/release.js';
const endpoint='https://wns2.notify.windows.com/synthetic-device';
const person=id=>({...people[id],email:people[id].email});
const req=(path,body)=>new Request('https://hub.test/api/push/'+path,{method:'POST',headers:{origin:'https://hub.test','content-type':'application/json'},body:JSON.stringify(body)});
async function fixture(){
 const sql=new DatabaseSync(':memory:');for(const name of readdirSync(new URL('../migrations/',import.meta.url)).sort())sql.exec(readFileSync(new URL('../migrations/'+name,import.meta.url),'utf8'));
 const DB={prepare(query){const bound=(args=[])=>({query,args,first:async()=>sql.prepare(query).get(...args)??null,all:async()=>({results:sql.prepare(query).all(...args)}),run:async()=>sql.prepare(query).run(...args)});return {...bound(),bind:(...args)=>bound(args)};}};
 const {privateKey}=await generateKeyPair('ES256',{extractable:true});return {sql,env:{DB,GOOGLE_VAULT_KEY:btoa('z'.repeat(32)),PUSH_VAPID_JWK:JSON.stringify(await exportJWK(privateKey))}};
}
test('device subscription requires opt-in, encrypts endpoint, and cannot transfer between accounts',async()=>{
 const {sql,env}=await fixture();try{
  const owner=person('cyrus'),child=person('iyanah');assert.equal((await pushAPI(req('subscribe',{endpoint}),env,owner)).status,400);assert.equal(sql.prepare('SELECT count(*) AS n FROM push_devices').get().n,0);
  assert.equal((await pushAPI(req('subscribe',{endpoint,confirmNotifications:true}),env,owner)).status,200);const row=sql.prepare('SELECT * FROM push_devices').get();assert.deepEqual(Object.keys(JSON.parse(row.endpoint)).sort(),['data','iv']);assert.notEqual(row.endpoint,JSON.stringify({endpoint}));assert.equal((await open(env,row.endpoint,'push:'+owner.email+':'+row.id)).endpoint,endpoint);
  assert.equal((await pushAPI(req('subscribe',{endpoint,confirmNotifications:true}),env,child)).status,409);const wrongOwner=await pushAPI(req('disable',{endpoint}),env,child);assert.equal(wrongOwner.status,409);assert.deepEqual(await wrongOwner.json(),{error:'Disable notifications for the previous signed-in account first',disabled:false,ownershipConflict:true});assert.equal(sql.prepare('SELECT count(*) AS n FROM push_devices').get().n,1);
  assert.equal((await pushAPI(req('test',{endpoint}),env,child)).status,429);assert.equal((await pushAPI(req('disable',{endpoint}),env,owner)).status,200);assert.equal(sql.prepare('SELECT count(*) AS n FROM push_devices').get().n,0);
  assert.equal((await pushAPI(req('subscribe',{endpoint,confirmNotifications:true}),env,child)).status,200);assert.equal(sql.prepare('SELECT owner FROM push_devices').get().owner,child.email);
 }finally{sql.close();}
});
test('five-device cap allows renewal of an existing device and rejects a sixth',async()=>{
 const {sql,env}=await fixture();try{const user=person('aarish');for(let i=0;i<5;i++)assert.equal((await pushAPI(req('subscribe',{endpoint:endpoint+i,confirmNotifications:true}),env,user)).status,200);assert.equal((await pushAPI(req('subscribe',{endpoint:endpoint+0,confirmNotifications:true}),env,user)).status,200);assert.equal((await pushAPI(req('subscribe',{endpoint:endpoint+5,confirmNotifications:true}),env,user)).status,409);assert.equal(sql.prepare('SELECT count(*) AS n FROM push_devices').get().n,5);}finally{sql.close();}
});
test('concurrent cron runs deliver each eligible generic notice once and never send Parents to children',async()=>{
 const {sql,env}=await fixture(),original=globalThis.fetch;let sends=0;try{
  for(const id of ['cyrus','anhaita','iyanah','aarish'])assert.equal((await pushAPI(req('subscribe',{endpoint:endpoint+id,confirmNotifications:true}),env,person(id))).status,200);
  for(const room of ['family','parents'])sql.prepare('INSERT INTO notifications(id,room,content) VALUES(?,?,?)').run(room,room,'Synthetic private content must not leave server');
  globalThis.fetch=async(_url,init)=>{sends++;assert.equal(init.body.byteLength,0);assert.equal(init.redirect,'manual');return new Response(null,{status:201});};
  await Promise.all([publishNotices(env),publishNotices(env)]);await publishNotices(env);assert.equal(sends,6);const deliveries=sql.prepare('SELECT notice,device,state FROM push_deliveries').all();assert.equal(deliveries.length,6);assert.ok(deliveries.every(d=>d.state==='accepted'));
  assert.equal(sql.prepare('SELECT count(*) AS n FROM push_deliveries p JOIN push_devices d ON p.device=d.id WHERE p.notice=? AND d.owner IN (?,?)').get('parents',people.iyanah.email,people.aarish.email).n,0);
 }finally{globalThis.fetch=original;sql.close();}
});
test('failed and retired push endpoints are not retried or exposed',async()=>{
 for(const status of [404,410,500]){const {sql,env}=await fixture(),original=globalThis.fetch;let sends=0;try{
  await pushAPI(req('subscribe',{endpoint,confirmNotifications:true}),env,person('cyrus'));sql.prepare('INSERT INTO notifications(id,room,content) VALUES(?,?,?)').run('notice','parents','Synthetic private');
  globalThis.fetch=async()=>{sends++;return new Response(null,{status});};await publishNotices(env);await publishNotices(env);assert.equal(sends,1);assert.equal(sql.prepare('SELECT state FROM push_deliveries').get().state,'failed');assert.equal(sql.prepare('SELECT count(*) AS n FROM push_devices').get().n,status===404||status===410?0:1);
 }finally{globalThis.fetch=original;sql.close();}}
});
test('concurrent accounts cannot overwrite the winning endpoint encryption',async()=>{
 const {sql,env}=await fixture();try{
  const users=[person('cyrus'),person('iyanah')];
  const responses=await Promise.all(users.map(user=>pushAPI(req('subscribe',{endpoint,confirmNotifications:true}),env,user)));
  assert.deepEqual(responses.map(r=>r.status).sort(),[200,409]);
  const row=sql.prepare('SELECT * FROM push_devices').get();assert.equal(row.owner,users[responses.findIndex(r=>r.status===200)].email);
  assert.equal((await open(env,row.endpoint,'push:'+row.owner+':'+row.id)).endpoint,endpoint);assert.equal(sql.prepare('SELECT count(*) AS n FROM push_devices').get().n,1);
 }finally{sql.close();}
});
test('concurrent device creation enforces five slots while permitting renewal at the cap',async()=>{
 for(const initial of [0,4,5]){
  const {sql,env}=await fixture();try{
   const user=person('aarish');for(let i=0;i<initial;i++)await pushAPI(req('subscribe',{endpoint:endpoint+i,confirmNotifications:true}),env,user);
   const attempts=Array.from({length:6},(_,i)=>({endpoint:endpoint+(initial+i)})),gate=Promise.withResolvers();
   const pending=attempts.map((attempt,i)=>{
    const request=req('subscribe',{endpoint:attempt.endpoint,confirmNotifications:true});
    if(initial===0&&i===0){
     const readBody=request.text.bind(request);request.text=async()=>{await gate.promise;return readBody();};
    }
    return pushAPI(request,env,user);
   });
   if(initial===0)await Promise.all(pending.slice(1)).finally(gate.resolve);
   const responses=await Promise.all(pending);
   assert.equal(responses.filter(r=>r.status===200).length,5-initial);assert.equal(responses.filter(r=>r.status===409).length,initial+1);assert.equal(sql.prepare('SELECT count(*) AS n FROM push_devices').get().n,5);
   if(initial===0)assert.equal(responses[0].status,409,'The first attempted endpoint loses admission');
   const renewal=initial===5?endpoint+0:attempts[responses.findIndex(r=>r.status===200)].endpoint;
   assert.equal((await pushAPI(req('subscribe',{endpoint:renewal,confirmNotifications:true}),env,user)).status,200);assert.equal(sql.prepare('SELECT count(*) AS n FROM push_devices').get().n,5);
  }finally{sql.close();}
 }
});
test('disabled device cannot send a test or receive a later notice',async()=>{
 const {sql,env}=await fixture(),original=globalThis.fetch;let sends=0;try{
  const user=person('cyrus');await pushAPI(req('subscribe',{endpoint,confirmNotifications:true}),env,user);await pushAPI(req('disable',{endpoint}),env,user);
  globalThis.fetch=async()=>{sends++;return new Response(null,{status:201});};
  assert.equal((await pushAPI(req('test',{endpoint}),env,user)).status,429);sql.prepare('INSERT INTO notifications(id,room,content) VALUES(?,?,?)').run('after-disable','family','Synthetic notice');await publishNotices(env);assert.equal(sends,0);assert.equal(sql.prepare('SELECT count(*) AS n FROM push_devices').get().n,0);
 }finally{globalThis.fetch=original;sql.close();}
});
test('push setup and malformed requests stop before database access',async()=>{
 const user=person('iyanah'),env={PUSH_VAPID_JWK:'configured',get DB(){assert.fail('Rejected request must not access storage');}};
 assert.equal((await pushAPI(new Request('https://hub.test/api/push/config'),{},user)).status,503);
 const invalid=[
  [new Request('https://hub.test/api/push/subscribe'),403],
  [new Request('https://hub.test/api/push/subscribe',{method:'POST',headers:{origin:'https://hub.test'}}),415],
  [new Request('https://hub.test/api/push/subscribe',{method:'POST',headers:{origin:'https://hub.test','content-type':'application/json'},body:'x'.repeat(3501)}),413],
  [new Request('https://hub.test/api/push/subscribe',{method:'POST',headers:{origin:'https://hub.test','content-type':'application/json'},body:'{'}),400],
  [req('subscribe',{endpoint:'https://untrusted.test/device',confirmNotifications:true}),400],
  [req('unknown',{endpoint}),404]
 ];
 for(const [request,status] of invalid)assert.equal((await pushAPI(request,env,user)).status,status);
});
test('explicit push tests distinguish provider acceptance from failure and enforce cooldown',async()=>{
 const {sql,env}=await fixture(),original=globalThis.fetch;try{
  const user=person('iyanah'),config=await (await pushAPI(new Request('https://hub.test/api/push/config'),env,user)).json();assert.equal(config.configured,true);assert.match(config.publicKey,/^B[A-Za-z0-9_-]{86}$/);
  await pushAPI(req('subscribe',{endpoint,confirmNotifications:true}),env,user);
  for(const status of [201,503]){
   sql.prepare('UPDATE push_devices SET last_test=0').run();let sends=0;
   globalThis.fetch=async(url,init)=>{sends++;assert.equal(url,endpoint);assert.equal(init.body.byteLength,0);return new Response(null,{status});};
   const response=await pushAPI(req('test',{endpoint}),env,user);assert.equal(response.status,status===201?200:502);assert.deepEqual(await response.json(),{accepted:status===201,status});
   assert.equal((await pushAPI(req('test',{endpoint}),env,user)).status,429);assert.equal(sends,1);
  }
 }finally{globalThis.fetch=original;sql.close();}
});

async function parkingPushFixture(t,options){
 const f=parkingFixture(t,options),{privateKey}=await generateKeyPair('ES256',{extractable:true});
 Object.assign(f.env,{GOOGLE_VAULT_KEY:btoa('s'.repeat(32)),PUSH_VAPID_JWK:JSON.stringify(await exportJWK(privateKey))});
 assert.equal((await pushAPI(req('subscribe',{endpoint,confirmNotifications:true}),f.env,owner)).status,200);
 return f;
}
const liveReport=time=>({...report(),startedAt:new Date(time).toISOString(),expiresAt:new Date(time+3600000).toISOString()});

test('parking delivery cleanup and missing-schema failures preserve ordinary notification API and push',async t=>{
 for(const failure of ['delivery','cleanup','missing-schema'])for(const telemetry of [undefined,'false','true']){
  const f=await parkingPushFixture(t,{parking:failure!=='missing-schema'}),time=Date.now();
  const privateError='PRIVATE_PARKING_EXCEPTION private-owner@synthetic.test plate-SECRET';
  f.sql.prepare('INSERT INTO reminders(id,owner,room,content,due) VALUES(?,?,?,?,?)').run('ordinary',owner.email,'family','Synthetic ordinary reminder',time);
  let parkingFailures=0;
  f.env.DB=f.adapter({beforeBatch(statements){
   const selected=failure==='delivery'?statements.some(s=>s.query.startsWith('INSERT OR IGNORE INTO notifications')&&s.query.includes('parking_reminders')):
    failure==='cleanup'&&statements.some(s=>s.query.includes("CASE WHEN state='cancelled' THEN updated ELSE expires END"));
   if(selected){parkingFailures++;throw Error(privateError);}
  }});
  Object.assign(f.env,{TELEMETRY_ENABLED:telemetry,TELEMETRY_RELEASE:'abcdef0'});
  await deliverDue(f.env,time);
  assert.deepEqual(f.rows('notifications').map(n=>({id:n.id,room:n.room,content:n.content})),[{id:'reminder:ordinary',room:'family',content:'Synthetic ordinary reminder'}]);
  assert.equal(f.rows('reminders')[0].state,'delivered');
  if(failure!=='missing-schema')assert.equal(parkingFailures,1);
  const events=f.rows('diagnostics');assert.equal(events.length,telemetry==='true'?1:0);
  if(telemetry==='true'){
   const event=events[0];
   assert.deepEqual(Object.keys(event).sort(),['id','created','route','method','status','duration_ms','category','release'].sort());
   assert.match(event.id,/^[a-f0-9-]{36}$/);assert.equal(event.created,time);
   assert.equal(event.route,'job/parking-reminders');assert.equal(event.method,'SCHEDULED');
   assert.equal(event.status,503);assert.equal(event.category,'scheduled_error');assert.equal(event.release,releaseFor(f.env));
   assert.ok(Number.isInteger(event.duration_ms)&&event.duration_ms>=0&&event.duration_ms<=600000);
   assert.doesNotMatch(JSON.stringify(event),/PRIVATE_PARKING_EXCEPTION|private-owner|plate-SECRET|Synthetic ordinary/);
  }else assert.equal(f.queries.some(q=>q.includes('diagnostics')),false,'Opt-out never touches diagnostic storage');
  const response=await api(new Request('https://hub.synthetic.test/api/notifications?room=family'),f.env,owner,{});
  assert.equal(response.status,200);assert.deepEqual((await response.json()).map(n=>n.id),['reminder:ordinary']);
  const original=globalThis.fetch;let sends=0;
  try{
   globalThis.fetch=async(url,init)=>{sends++;assert.equal(url,endpoint);assert.equal(init.body.byteLength,0);assert.equal(init.redirect,'manual');return new Response(null,{status:201});};
   await publishNotices(f.env);await publishNotices(f.env);
  }finally{globalThis.fetch=original;}
  assert.equal(sends,1);assert.deepEqual(f.rows('push_deliveries').map(d=>({notice:d.notice,state:d.state})),[{notice:'reminder:ordinary',state:'accepted'}]);
 }
});

test('parking isolation does not swallow an ordinary reminder batch failure',async t=>{
 const f=parkingFixture(t),time=Date.now();
 f.sql.prepare('INSERT INTO reminders(id,owner,room,content,due) VALUES(?,?,?,?,?)').run('ordinary',owner.email,'family','Synthetic reminder',time);
 const env={...f.env,TELEMETRY_ENABLED:'true',DB:f.adapter({beforeBatch(statements){
  if(statements[0].query.includes('FROM reminders WHERE'))throw Error('synthetic ordinary batch failure');
 }})};
 await assert.rejects(deliverDue(env,time),/synthetic ordinary batch failure/);
 assert.equal(f.count('notifications'),0);assert.equal(f.rows('reminders')[0].state,'pending');
 assert.equal(f.count('diagnostics'),0);
 assert.equal(f.queries.some(q=>q.includes('FROM parking_reminders')),false);
});

test('selected parking pushes cannot recreate claims after cancellation extension deletion expiry or disable',async t=>{
 for(const invalidation of ['cancel','extend','notification-deletion','session-deletion','reminder-deletion','cancelled-state','revision','expiry','disable']){
  const f=await parkingPushFixture(t),time=Date.now(),body=liveReport(time);
  assert.equal((await parkingAPI(request('/record',body),f.env,owner,time)).status,200);
  await deliverParking(f.env,time+45*60000);
  const notice=f.rows('notifications')[0].id;let selected=false,selectionError;
  f.env.DB=f.adapter({async afterAll({query,results}){
   if(!query.includes('FROM push_devices d JOIN notifications')||!query.includes('parking_reminders'))return;
   try{
   assert.equal(selected,false);selected=true;
   assert.deepEqual(results.map(r=>r.notice),[notice],'Candidate snapshot must contain the old parking notice');
   if(invalidation==='cancel'||invalidation==='extend'){
    const payload=invalidation==='cancel'?{id:body.id,key:crypto.randomUUID(),revision:1}:
     {...body,key:crypto.randomUUID(),revision:1,durationMinutes:90,expiresAt:new Date(time+5400000).toISOString(),totalCostCents:600};
    assert.equal((await parkingAPI(request('/'+invalidation,payload),{...f.env,DB:f.adapter()},owner,time+46*60000)).status,200);
   }else if(invalidation==='notification-deletion')f.sql.prepare('DELETE FROM notifications WHERE id=?').run(notice);
   else if(invalidation==='session-deletion'){
    f.sql.prepare('DELETE FROM parking_reminders WHERE session=?').run(body.id);
    f.sql.prepare('DELETE FROM parking_requests WHERE session=?').run(body.id);
    f.sql.prepare('DELETE FROM parking_sessions WHERE id=?').run(body.id);
   }else if(invalidation==='reminder-deletion')f.sql.prepare('DELETE FROM parking_reminders WHERE session=?').run(body.id);
   else if(invalidation==='cancelled-state')f.sql.prepare("UPDATE parking_sessions SET state='cancelled' WHERE id=?").run(body.id);
   else if(invalidation==='revision')f.sql.prepare('UPDATE parking_sessions SET revision=2 WHERE id=?').run(body.id);
   else if(invalidation==='expiry')f.sql.prepare('UPDATE parking_sessions SET expires=? WHERE id=?').run(Date.now()-1,body.id);
   else f.env.PARKING_ENABLED='false';
   }catch(error){selectionError=error;throw error;}
  }});
  const original=globalThis.fetch;let sends=0;
  try{globalThis.fetch=async()=>{sends++;return new Response(null,{status:201});};await publishNotices(f.env);}
  finally{globalThis.fetch=original;}
  assert.ifError(selectionError);
  assert.equal(selected,true,invalidation);assert.equal(sends,0,invalidation);assert.equal(f.count('push_deliveries'),0,invalidation);
 }
});

test('selected deleted ordinary notifications cannot recreate a push claim',async t=>{
 const f=await parkingPushFixture(t);
 f.sql.prepare('INSERT INTO notifications(id,room,content) VALUES(?,?,?)').run('ordinary','family','Synthetic ordinary');
 let selected=false;
 f.env.DB=f.adapter({afterAll({query,results}){
  if(query.includes('FROM push_devices d JOIN notifications')&&!query.includes('parking_reminders')){
   selected=true;assert.deepEqual(results.map(r=>r.notice),['ordinary']);
   f.sql.prepare('DELETE FROM notifications WHERE id=?').run('ordinary');
  }
 }});
 const original=globalThis.fetch;let sends=0;
 try{globalThis.fetch=async()=>{sends++;return new Response(null,{status:201});};await publishNotices(f.env);}
 finally{globalThis.fetch=original;}
 assert.equal(selected,true);assert.equal(sends,0);assert.equal(f.count('push_deliveries'),0);
});

test('current parking and ordinary generic pushes remain concurrent deduplicated wakeups',async t=>{
 const f=await parkingPushFixture(t),time=Date.now(),body=liveReport(time);
 assert.equal((await parkingAPI(request('/record',body),f.env,owner,time)).status,200);await deliverParking(f.env,time+45*60000);
 const parking=f.rows('notifications')[0].id;
 f.sql.prepare('INSERT INTO notifications(id,room,content) VALUES(?,?,?)').run('ordinary','family','Synthetic private ordinary');
 const original=globalThis.fetch;let sends=0;
 try{
  globalThis.fetch=async(url,init)=>{sends++;assert.equal(url,endpoint);assert.equal(init.body.byteLength,0);assert.equal(init.redirect,'manual');return new Response(null,{status:201});};
  await Promise.all([publishNotices(f.env),publishNotices({...f.env,DB:f.adapter()})]);await publishNotices(f.env);
 }finally{globalThis.fetch=original;}
 assert.equal(sends,2);assert.deepEqual(f.rows('push_deliveries').map(d=>({notice:d.notice,state:d.state})).sort((a,b)=>a.notice.localeCompare(b.notice)),
  [{notice:'ordinary',state:'accepted'},{notice:parking,state:'accepted'}].sort((a,b)=>a.notice.localeCompare(b.notice)));
});

test('default-off push before parking migration skips stale parking without querying parking schema',async t=>{
 const f=await parkingPushFixture(t,{parking:false});delete f.env.PARKING_ENABLED;
 for(const id of ['ordinary','reminder:parking:old'])f.sql.prepare('INSERT INTO notifications(id,room,content) VALUES(?,?,?)').run(id,'parents','Synthetic');
 const original=globalThis.fetch;let sends=0;
 try{globalThis.fetch=async()=>{sends++;return new Response(null,{status:201});};await publishNotices(f.env);}
 finally{globalThis.fetch=original;}
 assert.equal(sends,1);assert.deepEqual(f.rows('push_deliveries').map(d=>d.notice),['ordinary']);
 assert.equal(f.queries.some(q=>/\bparking_(sessions|reminders|requests)\b/.test(q)),false);
});

test('expired and disabled parking backlogs cannot starve newer ordinary pushes',async t=>{
 for(const enabled of ['true','false']){
  const f=await parkingPushFixture(t),time=Date.now();
  f.sql.exec("UPDATE push_devices SET created=datetime('now','-2 minutes')");
  for(let i=0;i<4;i++){
   const started=time-(5-i)*3600000,body=liveReport(started);
   assert.equal((await parkingAPI(request('/record',body),f.env,owner,started)).status,200);
  }
  f.sql.exec("INSERT INTO notifications(id,room,content,created) SELECT 'reminder:'||id,'parents','Synthetic stale parking',datetime('now','-1 minute') FROM parking_reminders");
  assert.equal(f.count('notifications'),8);
  f.sql.prepare('INSERT INTO notifications(id,room,content) VALUES(?,?,?)').run('ordinary-newer','family','Synthetic newer ordinary');
  f.env.PARKING_ENABLED=enabled;
  const original=globalThis.fetch;let sends=0;
  try{
   globalThis.fetch=async()=>{sends++;return new Response(null,{status:201});};
   await publishNotices(f.env);await publishNotices(f.env);
  }finally{globalThis.fetch=original;}
  assert.equal(sends,1,enabled);
  assert.deepEqual(f.rows('push_deliveries').map(d=>({notice:d.notice,state:d.state})),[{notice:'ordinary-newer',state:'accepted'}]);
  assert.equal(f.count('notifications'),9,'Progress does not depend on parking cleanup');
 }
});

test('parking selection and claim failures do not abort ordinary push publication',async t=>{
 for(const failure of ['missing-schema','selection','claim'])for(const telemetry of ['false','true']){
  const f=await parkingPushFixture(t,{parking:failure!=='missing-schema'}),time=Date.now();
  f.sql.exec("UPDATE push_devices SET created=datetime('now','-2 minutes')");
  if(failure==='missing-schema'){
   f.sql.prepare("INSERT INTO notifications(id,room,content,created) VALUES(?,?,?,datetime('now','-1 minute'))").run('reminder:parking:old','parents','Synthetic old parking');
  }else{
   assert.equal((await parkingAPI(request('/record',liveReport(time)),f.env,owner,time)).status,200);
   await deliverParking(f.env,time+45*60000);
   f.sql.exec("UPDATE notifications SET created=datetime('now','-1 minute')");
  }
  f.sql.prepare('INSERT INTO notifications(id,room,content) VALUES(?,?,?)').run('ordinary','family','Synthetic ordinary');
  Object.assign(f.env,{TELEMETRY_ENABLED:telemetry,TELEMETRY_RELEASE:'abcdef0'});
  const privateError='PRIVATE_PUSH_PARKING_ERROR parking-owner@synthetic.test';
  let faulted=0;
  const adapter=f.adapter({afterAll({query}){
   if(failure==='selection'&&query.includes('FROM push_devices d JOIN notifications')&&query.includes('parking_reminders')){
    faulted++;throw Error(privateError);
   }
  }});
  f.env.DB={...adapter,prepare(query){
   const statement=adapter.prepare(query);
   if(failure!=='claim'||!query.startsWith('INSERT OR IGNORE INTO push_deliveries')||!query.includes('parking_reminders'))return statement;
   return {...statement,bind(...args){return {...statement.bind(...args),async first(){faulted++;throw Error(privateError);}};}};
  }};
  const original=globalThis.fetch;let sends=0;
  try{
   globalThis.fetch=async()=>{sends++;return new Response(null,{status:201});};
   await publishNotices(f.env);
  }finally{globalThis.fetch=original;}
  if(failure!=='missing-schema')assert.equal(faulted,1,failure);
  assert.equal(sends,1,failure);
  assert.deepEqual(f.rows('push_deliveries').map(d=>({notice:d.notice,state:d.state})),[{notice:'ordinary',state:'accepted'}]);
  const diagnostics=f.rows('diagnostics');assert.equal(diagnostics.length,telemetry==='true'?1:0);
  if(telemetry==='true'){
   assert.equal(diagnostics[0].route,'job/reminders-and-push');assert.equal(diagnostics[0].category,'scheduled_error');
   assert.equal(diagnostics[0].status,503);assert.doesNotMatch(JSON.stringify(diagnostics),/PRIVATE_PUSH_PARKING_ERROR|parking-owner/);
  }else assert.equal(f.queries.some(q=>q.includes('diagnostics')),false);
 }
});

test('ordinary-first push batches retain eight-job limit and use remaining capacity for parking',async t=>{
 for(const count of [0,1,7,8,9]){
  const f=await parkingPushFixture(t),time=Date.now();
  assert.equal((await parkingAPI(request('/record',liveReport(time)),f.env,owner,time)).status,200);
  await deliverParking(f.env,time+45*60000);
  const parking=f.rows('notifications')[0].id;
  for(let i=0;i<count;i++)f.sql.prepare('INSERT INTO notifications(id,room,content) VALUES(?,?,?)').run('ordinary-'+i,'family','Synthetic ordinary');
  const original=globalThis.fetch;let sends=0;
  try{
   globalThis.fetch=async()=>{sends++;return new Response(null,{status:201});};
   await publishNotices(f.env);
   assert.equal(sends,Math.min(8,count+1));
   assert.equal(f.rows('push_deliveries').filter(d=>d.notice.startsWith('ordinary-')).length,Math.min(8,count));
   assert.equal(f.rows('push_deliveries').some(d=>d.notice===parking),count<8);
   await publishNotices(f.env);await publishNotices(f.env);
  }finally{globalThis.fetch=original;}
  assert.equal(sends,count+1);assert.equal(f.count('push_deliveries'),count+1);
  assert.ok(f.rows('push_deliveries').every(d=>d.state==='accepted'));
 }
});

test('ordinary push selection claim and state storage failures still propagate',async t=>{
 for(const failure of ['selection','claim','state']){
  const f=await parkingPushFixture(t),error=Error('Synthetic ordinary push storage failure');
  f.sql.prepare('INSERT INTO notifications(id,room,content) VALUES(?,?,?)').run('ordinary','family','Synthetic ordinary');
  const adapter=f.adapter();
  f.env.TELEMETRY_ENABLED='true';
  f.env.DB={...adapter,prepare(query){
   const statement=adapter.prepare(query),method=failure==='selection'?'all':failure==='claim'?'first':'run';
   const target=failure==='selection'?query.includes('FROM push_devices d JOIN notifications'):
    failure==='claim'?query.startsWith('INSERT OR IGNORE INTO push_deliveries'):query.startsWith('UPDATE push_deliveries SET state=');
   if(!target||query.includes('parking_reminders'))return statement;
   return {...statement,bind(...args){return {...statement.bind(...args),[method]:async()=>{throw error;}};}};
  }};
  const original=globalThis.fetch;let sends=0;
  try{
   globalThis.fetch=async()=>{sends++;return new Response(null,{status:201});};
   await assert.rejects(publishNotices(f.env),caught=>caught===error);
  }finally{globalThis.fetch=original;}
  assert.equal(sends,failure==='state'?1:0,failure);
  assert.equal(f.count('diagnostics'),0);
  assert.equal(f.queries.some(q=>q.includes('parking_reminders')),false);
 }
});

test('ordinary candidates invalidated before claim still consume the eight-job budget',async t=>{
 const f=await parkingPushFixture(t),time=Date.now();
 assert.equal((await parkingAPI(request('/record',liveReport(time)),f.env,owner,time)).status,200);
 await deliverParking(f.env,time+45*60000);
 const parking=f.rows('notifications')[0].id;
 for(let i=0;i<8;i++)f.sql.prepare('INSERT INTO notifications(id,room,content) VALUES(?,?,?)').run('ordinary-'+i,'family','Synthetic ordinary');
 let selected=false;
 f.env.DB=f.adapter({afterAll({query,results}){
  if(!query.includes('FROM push_devices d JOIN notifications')||query.includes('parking_reminders')||!results.length)return;
  assert.equal(selected,false);selected=true;
  assert.equal(results.length,8);assert.ok(results.every(d=>d.notice.startsWith('ordinary-')));
  f.sql.exec("DELETE FROM notifications WHERE id LIKE 'ordinary-%'");
 }});
 const original=globalThis.fetch;let sends=0;
 try{
  globalThis.fetch=async()=>{sends++;return new Response(null,{status:201});};
  await publishNotices(f.env);
  assert.equal(selected,true);assert.equal(sends,0);assert.equal(f.count('push_deliveries'),0);
  await publishNotices(f.env);
 }finally{globalThis.fetch=original;}
 assert.equal(sends,1);assert.deepEqual(f.rows('push_deliveries').map(d=>({notice:d.notice,state:d.state})),[{notice:parking,state:'accepted'}]);
});

test('network rejection is recorded once and does not replay an ambiguous provider attempt',async t=>{
 const {sql,env}=await fixture();t.after(()=>sql.close());
 await pushAPI(req('subscribe',{endpoint,confirmNotifications:true}),env,person('cyrus'));
 sql.prepare('INSERT INTO notifications(id,room,content) VALUES(?,?,?)').run('notice','parents','Synthetic');
 let sends=0;
 t.mock.method(globalThis,'fetch',async()=>{sends++;throw Error('synthetic network response lost');});
 await publishNotices(env);await publishNotices(env);
 assert.equal(sends,1);
 assert.equal(sql.prepare('SELECT state FROM push_deliveries').get().state,'failed');
 assert.equal(sql.prepare('SELECT count(*) AS n FROM notifications').get().n,1);
});
test('lost completion persistence leaves a durable claim and never repeats an accepted push',async t=>{
 const {sql,env}=await fixture();t.after(()=>sql.close());
 await pushAPI(req('subscribe',{endpoint,confirmNotifications:true}),env,person('cyrus'));
 sql.prepare('INSERT INTO notifications(id,room,content) VALUES(?,?,?)').run('notice','parents','Synthetic');
 const prepare=env.DB.prepare;let loseCompletion=true,sends=0;
 env.DB.prepare=query=>{
  if(query.startsWith('UPDATE push_deliveries')&&loseCompletion){
   loseCompletion=false;return {bind:()=>({async run(){throw Error('synthetic completion write lost');}})};
  }
  return prepare(query);
 };
 t.mock.method(globalThis,'fetch',async()=>{sends++;return new Response(null,{status:201});});
 await assert.rejects(publishNotices(env),/synthetic completion write lost/);
 assert.equal(sql.prepare('SELECT state FROM push_deliveries').get().state,'claimed');
 await publishNotices(env);await publishNotices(env);
 assert.equal(sends,1);
 assert.equal(sql.prepare('SELECT count(*) AS n FROM notifications').get().n,1);
});
test('later invocations drain eligible work beyond the batch cap without replaying earlier attempts',async t=>{
 const {sql,env}=await fixture();t.after(()=>sql.close());
 await pushAPI(req('subscribe',{endpoint,confirmNotifications:true}),env,person('cyrus'));
 for(let i=0;i<10;i++)sql.prepare('INSERT INTO notifications(id,room,content) VALUES(?,?,?)').run('notice-'+i,'parents','Synthetic');
 let sends=0;t.mock.method(globalThis,'fetch',async()=>{sends++;return new Response(null,{status:201});});
 await publishNotices(env);assert.equal(sends,8);
 await publishNotices(env);assert.equal(sends,10);
 await publishNotices(env);assert.equal(sends,10);
 assert.equal(sql.prepare("SELECT count(*) AS n FROM push_deliveries WHERE state='accepted'").get().n,10);
});

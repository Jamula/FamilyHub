import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,readdirSync} from 'node:fs';
import {deliverDue} from '../src/reminders.js';
import worker,{api} from '../src/worker.js';
import {pushAPI} from '../src/push.js';
import {people} from '../src/policy.js';
import {generateKeyPair,exportJWK} from 'jose';

function fixture(t){
 const sql=new DatabaseSync(':memory:');
 t.after(()=>sql.close());
 for(const name of readdirSync(new URL('../migrations/',import.meta.url)).sort())sql.exec(readFileSync(new URL('../migrations/'+name,import.meta.url),'utf8'));
 let failSecond=false,inFlight=0,maxInFlight=0,transactionsStarted=0;
 const DB={prepare(query){
  const bound=(args=[])=>({query,args,first:async()=>sql.prepare(query).get(...args)??null,all:async()=>({results:sql.prepare(query).all(...args)}),run:async()=>sql.prepare(query).run(...args)});
  return {...bound(),bind:(...args)=>bound(args)};
 },async batch(statements){
  inFlight++;maxInFlight=Math.max(maxInFlight,inFlight);
  // Model the asynchronous D1 request boundary before the atomic transaction.
  await new Promise(resolve=>setImmediate(resolve));
  transactionsStarted++;sql.exec('BEGIN IMMEDIATE');
  try{for(const [i,s]of statements.entries()){if(failSecond&&i===1)throw Error('synthetic transaction failure');sql.prepare(s.query).run(...s.args);}sql.exec('COMMIT');}
  catch(error){sql.exec('ROLLBACK');throw error;}
  finally{inFlight--;}
 }};
 const put=(id,room,due,state='pending')=>sql.prepare('INSERT INTO reminders(id,owner,room,content,due,state) VALUES(?,?,?,?,?,?)').run(id,'owner@synthetic.test',room,'Synthetic '+id,due,state);
 return {sql,env:{DB},put,fail(value){failSecond=value;},stats(){return {inFlight,maxInFlight,transactionsStarted};}};
}
test('overlapping and repeated reminder ticks deliver due rooms once without early or cancelled delivery',async t=>{
 const f=fixture(t),now=Date.UTC(2026,9,25,12);
 f.put('family-due','family',now);f.put('parents-due','parents',now-1);f.put('future','family',now+1000);f.put('cancelled','parents',now-1000,'cancelled');
 const ticks=[deliverDue(f.env,now),deliverDue(f.env,now)];
 assert.deepEqual(f.stats(),{inFlight:2,maxInFlight:2,transactionsStarted:0},'Both batch requests must be pending before either transaction starts');
 await Promise.all(ticks);
 assert.deepEqual(f.stats(),{inFlight:0,maxInFlight:2,transactionsStarted:2});
 await deliverDue(f.env,now);
 const notices=()=>f.sql.prepare('SELECT id,room,content FROM notifications ORDER BY id').all().map(r=>({...r}));
 assert.deepEqual(notices(),[
  {id:'reminder:family-due',room:'family',content:'Synthetic family-due'},
  {id:'reminder:parents-due',room:'parents',content:'Synthetic parents-due'}
 ]);
 const states=Object.fromEntries(f.sql.prepare('SELECT id,state FROM reminders').all().map(r=>[r.id,r.state]));
 assert.deepEqual(states,{'family-due':'delivered','parents-due':'delivered',future:'pending',cancelled:'cancelled'});
 await deliverDue(f.env,now+1000);await deliverDue(f.env,now+1000);
 assert.equal(notices().length,3);assert.equal(f.sql.prepare('SELECT count(*) AS n FROM notifications WHERE id=?').get('reminder:cancelled').n,0);
});
test('failed reminder transaction leaves work pending and retry commits one matching notice',async t=>{
 const f=fixture(t),now=Date.UTC(2026,9,25,12);f.put('retry','parents',now);f.fail(true);
 await assert.rejects(deliverDue(f.env,now),/synthetic transaction failure/);
 assert.equal(f.sql.prepare('SELECT count(*) AS n FROM notifications').get().n,0);
 assert.equal(f.sql.prepare('SELECT state FROM reminders WHERE id=?').get('retry').state,'pending');
 f.fail(false);await deliverDue(f.env,now);await deliverDue(f.env,now);
 assert.equal(f.sql.prepare('SELECT count(*) AS n FROM notifications').get().n,1);
 assert.equal(f.sql.prepare('SELECT state FROM reminders WHERE id=?').get('retry').state,'delivered');
});
function scheduled(env){
 let pending;
 return worker.scheduled({},env,{waitUntil(promise){assert.equal(pending,undefined);pending=promise;}}).then(()=>{
  assert.ok(pending,'the scheduler must register its background work');
  return pending;
 });
}
test('scheduled entry point delivers without opening the Hub and isolates push audiences across overlapping ticks',async t=>{
 const f=fixture(t),now=Date.now();t.mock.timers.enable({apis:['Date'],now});
 const {privateKey}=await generateKeyPair('ES256',{extractable:true});
 Object.assign(f.env,{GOOGLE_VAULT_KEY:btoa('s'.repeat(32)),PUSH_VAPID_JWK:JSON.stringify(await exportJWK(privateKey))});
 for(const id of ['cyrus','anhaita','iyanah']){
  const response=await pushAPI(new Request('https://hub.test/api/push/subscribe',{method:'POST',headers:{origin:'https://hub.test','content-type':'application/json'},body:JSON.stringify({endpoint:'https://fcm.googleapis.com/fcm/send/synthetic-'+id,confirmNotifications:true})}),f.env,people[id]);
  assert.equal(response.status,200);
 }
 f.put('family-due','family',now);f.put('parents-due','parents',now-1);
 f.put('future','family',now+1000);f.put('cancelled','parents',now-1,'cancelled');
 const sends=[];
 t.mock.method(globalThis,'fetch',async(url,init)=>{
  assert.match(url,/^https:\/\/fcm\.googleapis\.com\/fcm\/send\/synthetic-/);
  assert.equal(init.body.byteLength,0);assert.equal(init.redirect,'manual');
  sends.push(url);return new Response(null,{status:201});
 });
 const ticks=[scheduled(f.env),scheduled(f.env)];
 assert.equal(sends.length,0,'push cannot precede the reminder transaction');
 await Promise.all(ticks);await scheduled(f.env);
 assert.equal(f.stats().maxInFlight,2);
 assert.equal(sends.length,5);
 assert.equal(sends.filter(url=>url.endsWith('synthetic-iyanah')).length,1);
 assert.deepEqual(f.sql.prepare('SELECT id,room,content FROM notifications ORDER BY id').all().map(row=>({...row})),[
  {id:'reminder:family-due',room:'family',content:'Synthetic family-due'},
  {id:'reminder:parents-due',room:'parents',content:'Synthetic parents-due'}
 ]);
 assert.equal(f.sql.prepare("SELECT count(*) AS n FROM push_deliveries WHERE state='accepted'").get().n,5);
 t.mock.timers.tick(1000);await scheduled(f.env);await scheduled(f.env);
 assert.equal(sends.length,8);
 assert.equal(f.sql.prepare("SELECT state FROM reminders WHERE id='cancelled'").get().state,'cancelled');
 const parentRead=await api(new Request('https://hub.test/api/notifications?room=parents'),f.env,people.anhaita);
 assert.equal(parentRead.status,200);
 assert.deepEqual((await parentRead.json()).map(row=>row.id),['reminder:parents-due']);
 assert.equal((await api(new Request('https://hub.test/api/notifications?room=parents'),f.env,people.iyanah)).status,403);
 assert.equal(sends.length,8,'reading a room must not replay push delivery');
});
test('scheduled transaction failure rejects background work without push and a later tick recovers once',async t=>{
 const f=fixture(t),now=Date.now();f.put('retry','parents',now);f.fail(true);
 f.env.PUSH_VAPID_JWK='configured';
 t.mock.method(globalThis,'fetch',async()=>assert.fail('no provider request is allowed'));
 await assert.rejects(scheduled(f.env),/^Error: Scheduled Hub job failed\. Reference: [a-f0-9-]+$/);
 assert.equal(f.sql.prepare('SELECT count(*) AS n FROM notifications').get().n,0);
 assert.equal(f.sql.prepare("SELECT state FROM reminders WHERE id='retry'").get().state,'pending');
 f.fail(false);await scheduled(f.env);await scheduled(f.env);
 assert.equal(f.sql.prepare('SELECT count(*) AS n FROM notifications').get().n,1);
 assert.equal(f.sql.prepare("SELECT state FROM reminders WHERE id='retry'").get().state,'delivered');
});

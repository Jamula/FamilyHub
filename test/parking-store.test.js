import test from 'node:test';
import assert from 'node:assert/strict';
import {parkingAPI} from '../src/integrations/parking-api.js';
import {cleanupParking,deliverParking,listParking} from '../src/integrations/parking-store.js';
import {deliverDue} from '../src/reminders.js';
import {fixture,now,owner,report,request} from './parking-fixture.js';
const save=(f,body,time=now,path='/record',env=f.env)=>parkingAPI(request(path,body),env,owner,time);
const extension=body=>({...body,key:crypto.randomUUID(),revision:1,durationMinutes:90,expiresAt:new Date(now+5400000).toISOString(),totalCostCents:600});
const cancel=(f,body,revision=1,time=now)=>save(f,{id:body.id,key:crypto.randomUUID(),revision},time,'/cancel');

test('parking concurrent identical starts replay once and conflicting payloads cannot overwrite',async t=>{
 const f=fixture(t),body=report();
 const results=await Promise.all([save(f,body),save(f,body,now,'/record',{...f.env,DB:f.adapter()})]);
 assert.deepEqual(results.map(r=>r.status),[200,200]);
 assert.equal(f.count('parking_requests'),1);assert.equal(f.count('parking_sessions'),1);assert.equal(f.count('parking_reminders'),2);
 const data=await Promise.all(results.map(r=>r.json()));
 assert.deepEqual(data.map(r=>r.replayed).sort(),[false,true]);
 const conflict=await save(f,{...body,totalCostCents:900});
 assert.equal(conflict.status,409);assert.equal(f.rows('parking_sessions')[0].amount,450);
 const replay=await (await save(f,body)).json();assert.equal(replay.replayed,true);assert.equal(replay.session.revision,1);
});
test('parking simultaneous conflicting same-key payloads commit one exact winner',async t=>{
 const f=fixture(t),body=report(),changed={...body,totalCostCents:700};
 const results=await Promise.all([save(f,body),save(f,changed,now,'/record',{...f.env,DB:f.adapter()})]);
 assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
 const winner=await results.find(r=>r.status===200).json();
 assert.equal(f.rows('parking_sessions')[0].amount,winner.session.totalCostCents);
 assert.equal(f.count('parking_requests'),1);assert.equal(f.count('parking_reminders'),2);
});
test('parking repeated concurrent extension replays one revision even after response loss and expiry',async t=>{
 const f=fixture(t),body=report();await save(f,body);
 const next=extension(body);f.loseResponse();
 assert.equal((await save(f,next,now,'/extend')).status,503);
 const results=await Promise.all([save(f,next,now+7200000,'/extend'),save(f,next,now+7200000,'/extend',{...f.env,DB:f.adapter()})]);
 assert.deepEqual(results.map(r=>r.status),[200,200]);
 for(const r of results){const data=await r.json();assert.equal(data.replayed,true);assert.equal(data.session.revision,2);assert.equal(data.session.totalCostCents,600);}
 assert.equal(f.rows('parking_sessions')[0].revision,2);assert.equal(f.count('parking_requests'),2);
});
test('parking independent adapters enforce one active vehicle for competing durable request keys',async t=>{
 const f=fixture(t),a=report(),b=report();
 const results=await Promise.all([save(f,a),save(f,b,now,'/record',{...f.env,DB:f.adapter()})]);
 assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
 assert.equal(f.count('parking_sessions'),1);assert.equal(f.count('parking_requests'),1);
 assert.equal((await save(f,report(),now+3600000)).status,400,'Expired report cannot be introduced');
 const later={...report(),startedAt:new Date(now+3600000).toISOString(),expiresAt:new Date(now+7200000).toISOString()};
 assert.equal((await save(f,later,now+3600000)).status,200,'Expired parking no longer blocks the vehicle');
 assert.equal((await listParking(f.env.DB,owner.id,now+3600000)).filter(s=>s.status==='active').length,1);
});
test('parking concurrent extensions require current revision and preserve one cumulative result',async t=>{
 const f=fixture(t),body=report();assert.equal((await save(f,body)).status,200);
 const a=extension(body),b={...extension(body),durationMinutes:120,expiresAt:new Date(now+7200000).toISOString(),totalCostCents:800};
 const results=await Promise.all([save(f,a,now,'/extend'),save(f,b,now,'/extend',{...f.env,DB:f.adapter()})]);
 assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
 const row=f.rows('parking_sessions')[0];assert.equal(row.revision,2);
 assert.ok(row.expires===now+5400000&&row.amount===600||row.expires===now+7200000&&row.amount===800);
 assert.equal(f.rows('parking_reminders').filter(r=>r.revision===1&&r.state==='pending').length,0);
 assert.equal(f.rows('parking_reminders').filter(r=>r.revision===2&&r.state==='pending').length,2);
});
test('parking extension rejects expired changed identity shorter windows and reduced cumulative payment',async t=>{
 const f=fixture(t),body=report();await save(f,body);
 for(const delta of [
  {totalCostCents:449},{durationMinutes:60,expiresAt:body.expiresAt},
  {startedAt:new Date(now-60000).toISOString(),expiresAt:new Date(now+5340000).toISOString()},
  {zoneCode:'50124',durationMinutes:60,expiresAt:body.expiresAt},{revision:2},{id:crypto.randomUUID()}
 ])assert.equal((await save(f,{...extension(body),...delta},now,'/extend')).status,delta.zoneCode?400:409);
 assert.equal((await save(f,extension(body),now+3600000,'/extend')).status,409);
 assert.equal(f.rows('parking_sessions')[0].revision,1);assert.equal(f.count('parking_requests'),1);
});
test('parking due delivery is current-revision parents-only best-effort and never early or expired',async t=>{
 const f=fixture(t),body=report();await save(f,body);
 await deliverDue(f.env,now+45*60000-1);assert.equal(f.count('notifications'),0);
 await Promise.all([deliverDue(f.env,now+45*60000),deliverDue({...f.env,DB:f.adapter()},now+45*60000)]);
 assert.equal(f.count('notifications'),1);
 const notice=f.rows('notifications')[0];assert.equal(notice.room,'parents');assert.match(notice.content,/User-reported.*Check PayByPhone/);
 assert.ok(notice.id.startsWith('reminder:parking:'));
 await deliverDue(f.env,now+55*60000);assert.equal(f.count('notifications'),2);
 await deliverDue(f.env,now+60*60000);assert.equal(f.count('notifications'),0);
 assert.equal(f.rows('parking_reminders').filter(r=>r.state==='pending').length,0);
});
test('parking extension removes old notices and suppresses stale revision reminders',async t=>{
 const f=fixture(t),body=report();await save(f,body);await deliverParking(f.env,now+45*60000);
 assert.equal(f.count('notifications'),1);
 f.sql.prepare('INSERT INTO push_deliveries(notice,device,state) VALUES(?,?,?)').run(f.rows('notifications')[0].id,'synthetic-device','pending');
 assert.equal((await save(f,extension(body),now+46*60000,'/extend')).status,200);
 assert.equal(f.count('notifications'),0);
 assert.equal(f.count('push_deliveries'),0);
 await deliverParking(f.env,now+55*60000);assert.equal(f.count('notifications'),0);
 await deliverParking(f.env,now+75*60000);
 assert.equal(f.count('notifications'),1);assert.match(f.rows('notifications')[0].id,/:2:15$/);
});
test('parking first late tick suppresses both expired warnings and five-minute sessions omit early leads',async t=>{
 const f=fixture(t),body=report();await save(f,body);
 await deliverDue(f.env,now+3600000);assert.equal(f.count('notifications'),0);
 assert.deepEqual(f.rows('parking_reminders').map(r=>r.state),['cancelled','cancelled']);
 const later={...report(),durationMinutes:5,startedAt:new Date(now+3600000).toISOString(),expiresAt:new Date(now+3900000).toISOString()};
 assert.equal((await save(f,later,now+3600000)).status,200);
 assert.equal(f.rows('parking_reminders').filter(r=>r.session===later.id).length,0);
});
test('parking cancel races delivery in either ordering without surviving notices or duplicate cancellation',async t=>{
 for(const cancelFirst of [true,false]){
  const f=fixture(t),body=report();await save(f,body);
  const cancellation={id:body.id,key:crypto.randomUUID(),revision:1};
  const jobs=cancelFirst?
   [save(f,cancellation,now+45*60000,'/cancel'),deliverParking({...f.env,DB:f.adapter()},now+45*60000)]:
   [deliverParking({...f.env,DB:f.adapter()},now+45*60000),save(f,cancellation,now+45*60000,'/cancel')];
  await Promise.all(jobs);
  assert.equal(f.count('notifications'),0);assert.equal(f.count('push_deliveries'),0);
  assert.equal(f.rows('parking_sessions')[0].state,'cancelled');assert.equal(f.rows('parking_sessions')[0].revision,2);
  const replay=await (await save(f,cancellation,now+7200000,'/cancel')).json();assert.equal(replay.replayed,true);
  assert.equal((await cancel(f,body)).status,409);
  await deliverDue(f.env,now+55*60000);assert.equal(f.count('notifications'),0);
 }
});
test('parking delivery transaction rolls back notices and reminder states together then retries once',async t=>{
 const f=fixture(t),body=report();await save(f,body);f.failAt(1);
 await assert.rejects(deliverParking(f.env,now+45*60000),/synthetic storage failure/);
 assert.equal(f.count('notifications'),0);assert.equal(f.rows('parking_reminders').filter(r=>r.state==='pending').length,2);
 f.failAt(-1);await deliverParking(f.env,now+45*60000);await deliverParking(f.env,now+45*60000);
 assert.equal(f.count('notifications'),1);assert.equal(f.rows('parking_reminders').filter(r=>r.state==='delivered').length,1);
});
test('parking feature-off purges parking notices without parking schema and preserves ordinary reminders',async t=>{
 const f=fixture(t,{parking:false});
 f.sql.prepare("INSERT INTO notifications(id,room,content) VALUES(?,?,?)").run('reminder:parking:disabled','parents','Old parking');
 f.sql.prepare("INSERT INTO notifications(id,room,content) VALUES(?,?,?)").run('ordinary','family','Keep');
 f.sql.prepare("INSERT INTO reminders(id,owner,room,content,due) VALUES(?,?,?,?,?)").run('normal',owner.email,'family','Normal reminder',now);
 await deliverDue({...f.env,PARKING_ENABLED:'false'},now);
 assert.deepEqual(f.rows('notifications').map(r=>r.id).sort(),['ordinary','reminder:normal']);
 assert.equal(f.queries.some(q=>/\bparking_(sessions|requests|reminders)\b/.test(q)),false);
});
test('parking retention uses strict thirty-day boundary and deletes only linked parking metadata',async t=>{
 const f=fixture(t),body=report();await save(f,body);await deliverParking(f.env,now+45*60000);
 f.sql.prepare('INSERT INTO push_deliveries(notice,device,state) VALUES(?,?,?)').run(f.rows('notifications')[0].id,'synthetic-device','pending');
 f.sql.prepare('INSERT INTO push_deliveries(notice,device,state) VALUES(?,?,?)').run('unrelated','synthetic-device','pending');
 f.sql.prepare("INSERT INTO notifications(id,room,content) VALUES(?,?,?)").run('unrelated','family','Keep');
 const expiry=now+3600000,cutoff=expiry+30*86400000;
 await cleanupParking(f.env.DB,cutoff);assert.equal(f.count('parking_sessions'),1);
 await cleanupParking(f.env.DB,cutoff+1);
 for(const table of ['parking_sessions','parking_requests','parking_reminders'])assert.equal(f.count(table),0);
 assert.deepEqual(f.rows('notifications').map(r=>r.id),['unrelated']);
 assert.deepEqual(f.rows('push_deliveries').map(r=>r.notice),['unrelated']);
});
test('parking cancelled retention uses cancellation update time and preserves the exact thirty-day boundary',async t=>{
 const f=fixture(t),body=report();
 assert.equal((await save(f,body)).status,200);
 // Cancel after the original expiry so using expiry instead of updated would
 // incorrectly remove this session before the cancellation-retention boundary.
 const cancelledAt=now+7200000,boundary=cancelledAt+30*86400000;
 assert.equal((await cancel(f,body,1,cancelledAt)).status,200);
 assert.equal(f.rows('parking_sessions')[0].updated,cancelledAt);
 for(const instant of [boundary-1,boundary]){
  await cleanupParking(f.env.DB,instant);
  assert.equal(f.count('parking_sessions'),1);
  assert.equal(f.count('parking_requests'),2);
  assert.equal(f.count('parking_reminders'),2);
 }
 await cleanupParking(f.env.DB,boundary+1);
 for(const table of ['parking_sessions','parking_requests','parking_reminders'])assert.equal(f.count(table),0);
});

test('parking exact extension and cancellation replay after commit between replay and stale-session reads',async t=>{
 for(const action of ['extend','cancel']){
  const f=fixture(t),body=report();assert.equal((await save(f,body)).status,200);
  const next=action==='extend'?extension(body):{id:body.id,key:crypto.randomUUID(),revision:1};
  let misses=0,winner,staleRevision;
  const DB=f.adapter({async afterFirst({query,row}){
   if(query==='SELECT digest,result FROM parking_requests WHERE owner=? AND key=?'&&!row&&++misses===2){
    // The API and saveParking have both missed replay. Commit the identical
    // request before this caller is allowed to read the session revision.
    const response=await save(f,next,now,'/'+action);
    assert.equal(response.status,200);winner=await response.json();
   }
   if(query==='SELECT * FROM parking_sessions WHERE id=? AND owner=?')staleRevision=row?.revision;
  }});
  const retry=await save(f,next,now,'/'+action,{...f.env,DB});
  assert.equal(staleRevision,2,'Competing commit must precede the stale-session read');
  assert.equal(retry.status,200);
  const replay=await retry.json();assert.equal(replay.replayed,true);assert.deepEqual(replay.session,winner.session);
  assert.equal(f.count('parking_requests'),2);assert.equal(f.rows('parking_sessions')[0].revision,2);
  assert.equal(f.rows('parking_sessions')[0].state,action==='cancel'?'cancelled':'active');
  assert.equal(f.rows('parking_reminders').filter(r=>r.revision===2).length,action==='extend'?2:0);
  assert.equal((await save(f,{...next,key:crypto.randomUUID()},now,'/'+action)).status,409);
  assert.equal((await save(f,{...next,revision:2},now,'/'+action)).status,409);
  assert.equal(f.count('parking_requests'),2);
 }
});

test('parking paused extension cannot revive an expired session beside its replacement',async t=>{
 const f=fixture(t),body=report();assert.equal((await save(f,body)).status,200);
 const original={...f.rows('parking_sessions')[0]},originalReminders=f.rows('parking_reminders');
 const replacement={...report(),startedAt:new Date(now+3600000).toISOString(),expiresAt:new Date(now+7200000).toISOString()};
 let paused=false;
 const DB=f.adapter({async afterFirst({query,row}){
  if(query==='SELECT * FROM parking_sessions WHERE id=? AND owner=?'&&!paused){
   paused=true;assert.equal(row.revision,1);assert.equal(row.state,'active');assert.equal(row.expires,now+3600000);
   assert.equal((await save(f,replacement,now+3600000)).status,200);
  }
 }});
 const response=await save(f,extension(body),now+59*60000,'/extend',{...f.env,DB});
 assert.equal(paused,true);assert.equal(response.status,409);
 assert.deepEqual(f.rows('parking_sessions').find(s=>s.id===body.id),original);
 assert.deepEqual(f.rows('parking_reminders').filter(r=>r.session===body.id),originalReminders);
 assert.equal(f.count('parking_requests'),2,'Only the original and replacement records committed');
 const active=(await listParking(f.env.DB,owner.id,now+3600000)).filter(s=>s.status==='active');
 assert.deepEqual(active.map(s=>s.id),[replacement.id]);
 assert.equal(f.rows('parking_reminders').filter(r=>r.session===replacement.id&&r.state==='pending').length,2);
});

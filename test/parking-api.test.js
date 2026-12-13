import test from 'node:test';
import assert from 'node:assert/strict';
import {parkingAPI,parkingCatalog} from '../src/integrations/parking-api.js';
import {api} from '../src/worker.js';
import {people} from '../src/policy.js';
import {fixture,now,owner,catalog,selection,report,request} from './parking-fixture.js';

test('parking owner verification rejects unknown forged revoked parent and child identities before storage',async()=>{
 const env={PARKING_ENABLED:'true',get DB(){throw Error('storage must not be accessed');}};
 for(const user of [null,{id:'stranger',email:'unknown@synthetic.test',role:'owner'},
  {...owner,id:'forged'},{...owner,role:'parent'},{...owner,active:false},people.anhaita,people.iyanah]){
  assert.equal((await parkingAPI(request('/config'),env,user,now)).status,403);
 }
});
test('parking default-off unknown routes and worker routing do not access parking schema',async()=>{
 const env={get DB(){throw Error('storage must not be accessed');}};
 for(const flag of [undefined,'false',true])assert.equal((await parkingAPI(request(),Object.assign(Object.create(env),{PARKING_ENABLED:flag}),owner,now)).status,404);
 const enabled={PARKING_ENABLED:'true',get DB(){throw Error('storage must not be accessed');}};
 assert.equal((await parkingAPI(request('/pay'),enabled,owner,now)).status,404);
 assert.equal((await api(request('/config'),enabled,owner,{})).status,503);
 assert.equal((await api(request('/config'),{},owner,{})).status,404);
});
test('parking HTTP rejects cross-origin media size malformed JSON and unsupported fields without writes',async t=>{
 const f=fixture(t);
 const cases=[
  ['origin',request('/record',report(),{headers:{origin:'https://evil.synthetic.test','content-type':'application/json'}}),403],
  ['media',request('/record',report(),{headers:{origin:'https://hub.synthetic.test','content-type':'text/plain'}}),415],
  ['deceptive-media',request('/record',report(),{headers:{origin:'https://hub.synthetic.test','content-type':'application/jsonp'}}),415],
  ['size',request('/record',report(),{body:' '.repeat(3001)}),413],
  ['json',request('/record',report(),{body:'{'}),400],
  ['field',request('/record',{...report(),cardNumber:'4111111111111111'}),400],
  ['array',request('/record',[]),400],
  ['method',request('/record',undefined,{method:'DELETE'}),403]
 ];
 for(const [label,req,status] of cases)assert.equal((await parkingAPI(req,f.env,owner,now)).status,status,label);
 assert.equal(f.count('parking_sessions'),0);assert.equal(f.count('parking_requests'),0);
});
test('parking catalog rejects duplicate invalid unconfigured and credential-bearing metadata',()=>{
 assert.equal(parkingCatalog(JSON.stringify(catalog)).zones[0].code,'50123');
 for(const change of [
  c=>{c.zones.push(c.zones[0]);},c=>{c.vehicles.push(c.vehicles[0]);},
  c=>{c.zones[0].maxStayMinutes=4;},c=>{c.zones[0].region='XX';},
  c=>{c.zones[0].currency='usd';},c=>{c.zones[0].allowExtend='true';},
  c=>{c.vehicles=[];},c=>{c.zones[0].password='secret';}
 ]){
  const c=structuredClone(catalog);change(c);assert.throws(()=>parkingCatalog(JSON.stringify(c)));
 }
 assert.throws(()=>parkingCatalog(undefined));assert.throws(()=>parkingCatalog('{'));
});
test('parking prepare returns only official unpaid handoff with physical verification and bounded duration',async t=>{
 const f=fixture(t);
 const config=await (await parkingAPI(request('/config'),f.env,owner,now)).json();
 assert.equal(config.directPaymentSupported,false);assert.equal(config.reminderCadenceMinutes,15);
 for(const durationMinutes of [5,180]){
  const response=await parkingAPI(request('/prepare',{...selection(),durationMinutes}),f.env,owner,now);
  assert.equal(response.status,200);const body=await response.json();
  assert.equal(body.handoff.url,'https://m.paybyphone.com/');assert.match(body.note,/Not paid or reserved/);
 }
 for(const delta of [{zoneCode:'unknown'},{vehicleId:'unknown'},{zoneVerifiedByUser:false},{vehicleVerifiedByUser:false},
  {durationMinutes:4},{durationMinutes:181},{durationMinutes:5.5},{paymentConfirmed:true}]){
  assert.equal((await parkingAPI(request('/prepare',{...selection(),...delta}),f.env,owner,now)).status,400);
 }
 assert.deepEqual(f.queries,[],'Prepare and config never even prepare SQL');
 assert.equal(f.count('parking_sessions'),0);
});
test('parking prepare distinguishes default start from added extension minutes and rejects unsupported operations',async t=>{
 const f=fixture(t);
 const start=await (await parkingAPI(request('/prepare',selection()),f.env,owner,now)).json();
 assert.equal(start.handoff.summary.operation,'start');assert.match(start.handoff.instructions,/choose 60 minutes/);
 const response=await parkingAPI(request('/prepare',{...selection(),durationMinutes:30,operation:'extend'}),f.env,owner,now);
 assert.equal(response.status,200);const data=await response.json();
 assert.equal(data.handoff.summary.operation,'extend');assert.equal(data.handoff.summary.durationMinutes,30);
 assert.equal(data.handoff.summary.estimatedTotalCostCents,null);
 assert.match(data.handoff.instructions,/select the existing active session and add 30 minutes/);
 for(const operation of ['pay','refund',1,false,{},[]]){
  assert.equal((await parkingAPI(request('/prepare',{...selection(),operation}),f.env,owner,now)).status,400);
 }
 assert.equal((await parkingAPI(request('/prepare',{...selection(),zoneCode:'50124',operation:'extend'}),f.env,owner,now)).status,400);
 assert.deepEqual(f.queries,[]);
});
test('parking record requires string UUIDs rather than array-coercible request or session IDs',async t=>{
 const f=fixture(t),body=report();
 for(const delta of [{id:[body.id]},{key:[body.key]},{id:{value:body.id}},{key:123},{id:null}]){
  assert.equal((await parkingAPI(request('/record',{...body,...delta}),f.env,owner,now)).status,400);
 }
 assert.deepEqual(f.queries,[]);assert.equal(f.count('parking_requests'),0);
});
test('parking report requires paid and sharing consent and validates amounts timezone and session window',async t=>{
 const f=fixture(t);
 const invalid=[
  {paymentConfirmed:false},{confirmRoomVisibility:false},{paymentConfirmed:'true'},
  {totalCostCents:-1},{totalCostCents:1.5},{totalCostCents:1000001},{currency:'EUR'},
  {startedAt:'2026-12-12T20:00:00'},{startedAt:'2026-02-30T20:00:00Z'},
  {expiresAt:new Date(now).toISOString()},{startedAt:new Date(now+60000).toISOString(),expiresAt:new Date(now+3660000).toISOString()},
  {expiresAt:new Date(now+3600001).toISOString()},{revision:1},{key:'not-a-uuid'}
 ];
 for(const delta of invalid)assert.equal((await parkingAPI(request('/record',{...report(),...delta}),f.env,owner,now)).status,400);
 assert.equal(f.count('parking_sessions'),0);
 const body={...report(),startedAt:'2026-12-12T12:00:00-08:00',expiresAt:'2026-12-12T13:00:00-08:00',totalCostCents:0};
 const response=await parkingAPI(request('/record',body),f.env,owner,now);
 assert.equal(response.status,200);const saved=(await response.json()).session;
 assert.equal(saved.startedAt,now);assert.equal(saved.expiresAt,now+3600000);assert.equal(saved.totalCostCents,0);assert.equal(saved.source,'user_reported');
});
test('parking API replays lost response after expiry and rejects changed same-key details',async t=>{
 const f=fixture(t),body=report();f.loseResponse();
 assert.equal((await parkingAPI(request('/record',body),f.env,owner,now)).status,503);
 assert.equal(f.count('parking_sessions'),1);
 const replay=await parkingAPI(request('/record',body),f.env,owner,now+7200000);
 assert.equal(replay.status,200);const result=await replay.json();
 assert.equal(result.replayed,true);assert.equal(result.session.id,body.id);assert.equal(result.session.revision,1);
 assert.equal((await parkingAPI(request('/record',{...body,totalCostCents:451}),f.env,owner,now)).status,409);
 assert.equal(f.count('parking_sessions'),1);assert.equal(f.count('parking_requests'),1);
});
test('parking list reports active expired and cancelled state and storage outage without leaking other owners',async t=>{
 const f=fixture(t),body=report();
 await parkingAPI(request('/record',body),f.env,owner,now);
 let response=await parkingAPI(request(),f.env,owner,now);
 assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'no-store');
 let sessions=(await response.json()).sessions;
 assert.equal(sessions.length,1);assert.equal(sessions[0].status,'active');assert.equal(sessions[0].id,body.id);
 response=await parkingAPI(request(),f.env,owner,now+3600000);
 assert.equal((await response.json()).sessions[0].status,'expired');
 await parkingAPI(request('/cancel',{id:body.id,key:crypto.randomUUID(),revision:1}),f.env,owner,now+3600000);
 response=await parkingAPI(request(),f.env,owner,now+3600000);
 assert.equal((await response.json()).sessions[0].status,'cancelled');
 f.sql.prepare('UPDATE parking_sessions SET owner=?').run('another-synthetic-owner');
 response=await parkingAPI(request(),f.env,owner,now+3600000);
 assert.deepEqual((await response.json()).sessions,[]);
 f.failAt(0);response=await parkingAPI(request(),f.env,owner,now);
 assert.equal(response.status,503);assert.match((await response.json()).error,/storage unavailable/);
});
test('parking API rolls back storage failures and allows identical retry without another checkout',async t=>{
 const f=fixture(t),body=report();f.failAt(2);
 assert.equal((await parkingAPI(request('/record',body),f.env,owner,now)).status,503);
 for(const table of ['parking_sessions','parking_requests','parking_reminders'])assert.equal(f.count(table),0);
 f.failAt(-1);
 assert.equal((await parkingAPI(request('/record',body),f.env,owner,now)).status,200);
 assert.equal(f.count('parking_sessions'),1);assert.equal(f.count('parking_reminders'),2);
});

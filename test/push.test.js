import test from 'node:test';import assert from 'node:assert/strict';
import {generateKeyPair,exportJWK,jwtVerify} from 'jose';
import {validEndpoint,sendPush,publicKey,pushAPI,publishNotices} from '../src/push.js';
import {people} from '../src/policy.js';
import {DatabaseSync} from 'node:sqlite';
test('push endpoint allowlist rejects redirects, local networks and fake suffixes',()=>{
 for(const e of ['https://fcm.googleapis.com/fcm/send/test','https://updates.push.services.mozilla.com/wpush/v2/test','https://web.push.apple.com/test','https://wns2.notify.windows.com/test'])assert.equal(validEndpoint(e),true);
 for(const e of ['http://fcm.googleapis.com/test','https://localhost/test','https://127.0.0.1/test','https://fcm.googleapis.com.evil.test/test','https://user:pass@fcm.googleapis.com/test','https://fcm.googleapis.com:444/test'])assert.equal(validEndpoint(e),false);
});
test('push signs only generic empty wakeup, audience constrained and no redirect',async()=>{
 const {privateKey,publicKey:verifyKey}=await generateKeyPair('ES256',{extractable:true});const env={PUSH_VAPID_JWK:JSON.stringify(await exportJWK(privateKey))};assert.equal(publicKey(env).length,87);
 const original=globalThis.fetch;
 try{globalThis.fetch=async(url,init)=>{assert.equal(url,'https://fcm.googleapis.com/fcm/send/synthetic');assert.equal(init.redirect,'manual');assert.equal(init.body.byteLength,0);const token=init.headers.Authorization.split('t=')[1].split(',')[0];const {payload}=await jwtVerify(token,verifyKey,{audience:'https://fcm.googleapis.com'});assert.equal(payload.sub,'https://jamula-family-coordinator.cyrus-7cd.workers.dev');assert.ok(payload.exp<=Date.now()/1000+3601);return new Response(null,{status:201});};assert.equal(await sendPush(env,'https://fcm.googleapis.com/fcm/send/synthetic'),201);}finally{globalThis.fetch=original;}
});
test('push rejects unknown members and cross-origin writes before storage',async()=>{
 assert.equal((await pushAPI(new Request('https://hub.test/api/push/config'),{}, {email:'unknown@synthetic.test'})).status,403);
 assert.equal((await pushAPI(new Request('https://hub.test/api/push/subscribe',{method:'POST',headers:{origin:'https://evil.test'}}),{PUSH_VAPID_JWK:'configured'},people.iyanah)).status,403);
});
test('revoked or child parent-room subscription never receives a push',async()=>{
 let deleted=0;const env={PUSH_VAPID_JWK:'configured',DB:{prepare(sql){return {bind:()=>({all:async()=>({results:[{id:'synthetic',owner:people.iyanah.email,room:'parents',notice:'n'}]}),run:async()=>{deleted++;}})};}}};
 await publishNotices(env);assert.equal(deleted,1);
});
test('disable preserves a different owners registration and reports an ownership conflict',async()=>{
 const db=new DatabaseSync(':memory:');
 try{
  db.exec('CREATE TABLE push_devices(id TEXT PRIMARY KEY,owner TEXT NOT NULL)');
  const endpoint='https://wns2.notify.windows.com/synthetic-shared-device',id=Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(endpoint))).toString('base64url');
  db.prepare('INSERT INTO push_devices VALUES (?,?)').run(id,people.iyanah.email);
  const env={PUSH_VAPID_JWK:'configured',DB:{prepare(sql){return {bind(...args){const statement=db.prepare(sql);return {async run(){return statement.run(...args);},async first(){return statement.get(...args)??null;}};}};}}};
  const request=()=>new Request('https://hub.test/api/push/disable',{method:'POST',headers:{origin:'https://hub.test','content-type':'application/json'},body:JSON.stringify({endpoint})});
  const other=Object.values(people).find(person=>person.email!==people.iyanah.email);
  const refused=await pushAPI(request(),env,other);assert.equal(refused.status,409);assert.deepEqual(await refused.json(),{error:'Disable notifications for the previous signed-in account first',disabled:false,ownershipConflict:true});
  assert.equal(db.prepare('SELECT owner FROM push_devices WHERE id=?').get(id).owner,people.iyanah.email);
  for(let i=0;i<2;i++){const removed=await pushAPI(request(),env,people.iyanah);assert.equal(removed.status,200);assert.deepEqual(await removed.json(),{disabled:true});assert.equal(db.prepare('SELECT count(*) AS count FROM push_devices').get().count,0);}
 }finally{db.close();}
});

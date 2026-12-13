import test from 'node:test';import assert from 'node:assert/strict';
import {seal,open,googleRoleAllowed,insideRoots,googleAPI,SCOPES,accessToken} from '../src/google.js';
import {privateAI} from '../src/private-ai.js';
const owner={email:'cjamula@gmail.com',role:'owner'};
test('Google connection is Cyrus only; parents do not inherit owner credentials',()=>{assert.equal(googleRoleAllowed(owner),true);for(const u of [{email:'anhaita.jamula@gmail.com',role:'parent'},{email:'iyanah.j11@gmail.com',role:'child'},{email:'other@gmail.com',role:'owner'}])assert.equal(googleRoleAllowed(u),false);});
test('tokens encrypted and bound to owner; tampering rejected',async()=>{const env={GOOGLE_VAULT_KEY:btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))};const sealed=await seal(env,{refresh_token:'synthetic-secret'},'google:owner');assert.ok(!sealed.includes('synthetic-secret'));assert.deepEqual(await open(env,sealed,'google:owner'),{refresh_token:'synthetic-secret'});await assert.rejects(open(env,sealed,'google:child'));const corrupt=JSON.parse(sealed);corrupt.data=btoa('tampered');await assert.rejects(open(env,JSON.stringify(corrupt),'google:owner'));});
test('child routes fail before any database or network access',async()=>{for(const path of ['status','calendar','records','record','connect','callback','import','disconnect']){const r=await googleAPI(new Request('https://hub.test/api/google/'+path),{}, {email:'iyanah.j11@gmail.com',role:'child'});assert.equal(r.status,403);}});
test('missing secrets fail closed without accessing Google',async()=>{const r=await googleAPI(new Request('https://hub.test/api/google/connect',{method:'POST'}),{},owner);assert.equal(r.status,503);});
test('approved ancestry, unrelated and cyclic ancestry',async()=>{assert.equal(await insideRoots('',{parents:['1kMxJUnAfzL1ezaVJLHjUxjDwE1i3B9Dp']}),true);assert.equal(await insideRoots('',{parents:['loop']},async()=>({parents:['loop']})),false);assert.equal(await insideRoots('',{parents:['other']},async()=>({parents:[]})),false);});
test('no email or mutation scopes',()=>{assert.ok(SCOPES.every(s=>!s.includes('gmail')));assert.ok(SCOPES.filter(s=>s.startsWith('https:')).every(s=>s.endsWith('readonly')));});
async function credentials(t,expires){
 const env={GOOGLE_ENABLED:'true',GOOGLE_CLIENT_ID:'synthetic-client',GOOGLE_CLIENT_SECRET:'synthetic-client-secret',GOOGLE_VAULT_KEY:btoa('s'.repeat(32))};
 let stored=await seal(env,{access_token:'synthetic-current',refresh_token:'synthetic-refresh-secret',expires},'google:'+owner.email),writes=0,failWrite=false;
 env.DB={prepare(query){return {bind:(...args)=>({
  async first(){assert.match(query,/SELECT credentials FROM google_connections/);assert.equal(args[0],owner.email);return {credentials:stored};},
  async run(){assert.match(query,/UPDATE google_connections/);assert.equal(args[1],owner.email);if(failWrite)throw Error('synthetic credential persistence failed');stored=args[0];writes++;}
 })};}};
 return {env,get stored(){return stored;},get writes(){return writes;},failWrite(){failWrite=true;}};
}
test('fresh credentials bypass Google while near-expiry renewal persists and is reused without new scopes',async t=>{
 const now=Date.UTC(2026,0,1);t.mock.timers.enable({apis:['Date'],now});
 const fresh=await credentials(t,now+61000);
 let requests=0;
 t.mock.method(globalThis,'fetch',async(url,init)=>{
  requests++;assert.equal(url,'https://oauth2.googleapis.com/token');assert.equal(init.redirect,'manual');
  assert.equal(init.body.get('grant_type'),'refresh_token');assert.equal(init.body.get('refresh_token'),'synthetic-refresh-secret');
  assert.equal(init.body.has('scope'),false);
  return Response.json({access_token:'synthetic-renewed',expires_in:3600});
 });
 assert.equal(await accessToken(fresh.env,owner),'synthetic-current');assert.equal(requests,0);assert.equal(fresh.writes,0);
 t.mock.timers.tick(2000);
 assert.equal(await accessToken(fresh.env,owner),'synthetic-renewed');
 assert.equal(await accessToken(fresh.env,owner),'synthetic-renewed');assert.equal(requests,1);assert.equal(fresh.writes,1);
 assert.deepEqual(await open(fresh.env,fresh.stored,'google:'+owner.email),{access_token:'synthetic-renewed',refresh_token:'synthetic-refresh-secret',expires:now+2000+3600000});
});
test('revoked authorization gives owner reconnect guidance without credentials or downstream requests',async t=>{
 const f=await credentials(t,0),before=f.stored;let requests=0;
 t.mock.method(globalThis,'fetch',async(url)=>{
  requests++;assert.equal(url,'https://oauth2.googleapis.com/token');
  return Response.json({error:'invalid_grant',error_description:'synthetic-refresh-secret synthetic-client-secret private-provider-detail'},{status:400});
 });
 const response=await googleAPI(new Request('https://hub.test/api/google/verify'),f.env,owner);
 assert.equal(response.status,502);const body=await response.text();assert.match(body,/Reconnect Google/);
 for(const value of ['synthetic-refresh-secret','synthetic-client-secret','private-provider-detail'])assert.equal(body.includes(value),false);
 assert.equal(requests,1);assert.equal(f.writes,0);assert.equal(f.stored,before);
});
test('private AI retains safe reconnect guidance when selected-record access cannot renew Google',async t=>{
 const f=await credentials(t,0);Object.assign(f.env,{AI_ENABLED:'true',AI:{run(){assert.fail('no model call after revoked authorization');}}});
 t.mock.method(globalThis,'fetch',async()=>Response.json({error:'invalid_grant',error_description:'synthetic-refresh-secret'},{status:400}));
 const request=new Request('https://hub.test/api/private-ai',{method:'POST',headers:{origin:'https://hub.test','content-type':'application/json'},body:JSON.stringify({recordId:'synthetic-record',question:'When?',confirmPrivateAI:true})});
 const response=await privateAI(request.clone(),f.env,owner,async(env,user)=>{await accessToken(env,user);assert.fail('no record read after failed renewal');});
 assert.equal(response.status,409);const body=await response.text();assert.match(body,/Reconnect Google/);assert.equal(body.includes('synthetic-refresh-secret'),false);assert.equal(f.writes,0);
 for(const failure of [null,Error('synthetic private record detail'),Object.assign(Error('synthetic private record detail'),{safeGoogle:true})]){
  const unavailable=await privateAI(request.clone(),f.env,owner,async()=>{throw failure;});
  assert.equal(unavailable.status,409);const error=await unavailable.text();assert.match(error,/Recheck or reimport first/);assert.equal(error.includes('synthetic private record detail'),false);
 }
});
test('invalid renewal responses and provider failures never replace credentials or leak provider details',async t=>{
 for(const value of [{access_token:'',expires_in:3600},{access_token:'   ',expires_in:3600},{access_token:42,expires_in:3600},{access_token:'synthetic-next',expires_in:0},{access_token:'synthetic-next',expires_in:'3600'},null]){
  const f=await credentials(t,0),before=f.stored;
  t.mock.method(globalThis,'fetch',async()=>Response.json(value));
  await assert.rejects(accessToken(f.env,owner));
  assert.equal(f.writes,0);assert.equal(f.stored,before);t.mock.restoreAll();
 }
 for(const failure of ['network','http','invalid-json']){
  const f=await credentials(t,0),before=f.stored;
  t.mock.method(globalThis,'fetch',async()=>{
   if(failure==='network')throw Error('synthetic-refresh-secret');
   if(failure==='http')return Response.json({error:{errors:[{reason:'synthetic-refresh-secret'}]},error_description:'private-provider-detail'},{status:503});
   return new Response('synthetic-refresh-secret',{headers:{'content-type':'application/json'}});
  });
  const response=await googleAPI(new Request('https://hub.test/api/google/verify'),f.env,owner);
  assert.equal(response.status,502);const body=await response.text();
  assert.equal(body.includes('synthetic-refresh-secret'),false);assert.equal(body.includes('private-provider-detail'),false);
  assert.equal(f.writes,0);assert.equal(f.stored,before);t.mock.restoreAll();
 }
});
test('failed credential persistence does not return the new token or overwrite the stored authorization',async t=>{
 const f=await credentials(t,0),before=f.stored;f.failWrite();
 t.mock.method(globalThis,'fetch',async()=>Response.json({access_token:'synthetic-next',expires_in:3600}));
 await assert.rejects(accessToken(f.env,owner),/synthetic credential persistence failed/);
 assert.equal(f.writes,0);assert.equal(f.stored,before);
});

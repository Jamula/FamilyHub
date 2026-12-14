import test from 'node:test';import assert from 'node:assert/strict';
import {seal,open,googleRoleAllowed,insideRoots,googleAPI,SCOPES,accessToken} from '../src/google.js';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,readdirSync} from 'node:fs';
import {member,people} from '../src/policy.js';
import {privateAI} from '../src/private-ai.js';
import {instrumentRequest} from '../src/telemetry.js';
const owner={email:'cjamula@gmail.com',role:'owner'};
test('Google connection is Cyrus only; parents do not inherit owner credentials',()=>{assert.equal(googleRoleAllowed(owner),true);for(const u of [{email:'anhaita.jamula@gmail.com',role:'parent'},{email:'iyanah.j11@gmail.com',role:'child'},{email:'other@gmail.com',role:'owner'}])assert.equal(googleRoleAllowed(u),false);});
test('tokens encrypted and bound to owner; tampering rejected',async()=>{const env={GOOGLE_VAULT_KEY:btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))};const sealed=await seal(env,{refresh_token:'synthetic-secret'},'google:owner');assert.ok(!sealed.includes('synthetic-secret'));assert.deepEqual(await open(env,sealed,'google:owner'),{refresh_token:'synthetic-secret'});await assert.rejects(open(env,sealed,'google:child'));const corrupt=JSON.parse(sealed);corrupt.data=btoa('tampered');await assert.rejects(open(env,JSON.stringify(corrupt),'google:owner'));});
test('child routes fail before any database or network access',async()=>{for(const path of ['status','calendar','records','record','connect','callback','import','import-generation','disconnect']){const r=await googleAPI(new Request('https://hub.test/api/google/'+path),{}, {email:'iyanah.j11@gmail.com',role:'child'});assert.equal(r.status,403);}});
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
 const request=new Request('https://hub.test/api/private-ai',{method:'POST',headers:{origin:'https://hub.test','content-type':'application/json'},body:JSON.stringify({recordId:'synthetic-record',sourceModified:'synthetic-version-1',question:'When?',confirmPrivateAI:true})});
 const response=await privateAI(request.clone(),f.env,owner,async(env,user)=>{await accessToken(env,user);assert.fail('no record read after failed renewal');});
 assert.equal(response.status,409);const body=await response.text();assert.match(body,/Reconnect Google/);assert.equal(body.includes('synthetic-refresh-secret'),false);assert.equal(f.writes,0);
 for(const failure of [null,Error('synthetic private record detail'),Object.assign(Error('synthetic private record detail'),{safeGoogle:true})]){
  const unavailable=await privateAI(request.clone(),f.env,owner,async()=>{throw failure;});
  assert.equal(unavailable.status,409);const error=await unavailable.text();assert.match(error,/Reload the page.*reimport.*confirm/i);assert.equal(error.includes('synthetic private record detail'),false);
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

// Use the existing policy/root configuration only to route synthetic provider fixtures.
const recordOwner=member(people.cyrus.email);
const approvedRoot=JSON.parse(readFileSync(new URL('../src/google.js',import.meta.url),'utf8').match(/const ROOTS=(\[[^;]+\])/)[1].replaceAll("'",'"'))[0];
const sourceId='synthetic-source-01',recordText='Synthetic record: the blue project is due on Monday.';
const privatePost=(path,body,headers={})=>new Request('https://hub.test/api/'+path,{method:'POST',headers:{origin:'https://hub.test','content-type':'application/json',...headers},body:JSON.stringify(body)});
async function recordFixture(t){
 const sql=new DatabaseSync(':memory:');
 for(const name of readdirSync(new URL('../migrations/',import.meta.url)).sort())sql.exec(readFileSync(new URL('../migrations/'+name,import.meta.url),'utf8'));
 const statements=[],network=[],aiCalls=[];
 const DB={prepare(query){
  statements.push(query);
  const bound=(args=[])=>({query,args,bind:(...next)=>bound(next),first:async()=>sql.prepare(query).get(...args)??null,all:async()=>({results:sql.prepare(query).all(...args)}),run:async()=>{const result=sql.prepare(query).run(...args);return {...result,success:true,meta:{changes:Number(result.changes)}};}});
  return bound();
 },async batch(items){sql.exec('BEGIN');try{const results=items.map(s=>sql.prepare(s.query).run(...s.args));sql.exec('COMMIT');return results;}catch(error){sql.exec('ROLLBACK');throw error;}}};
 const env={DB,GOOGLE_ENABLED:'true',GOOGLE_CLIENT_ID:'synthetic-client',GOOGLE_CLIENT_SECRET:'synthetic-secret',GOOGLE_VAULT_KEY:btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))),AI_ENABLED:'true',AI:{async run(_model,prompt){aiCalls.push(prompt);return {response:'Synthetic answer: Monday.'};}}};
 sql.prepare('INSERT INTO google_connections(owner,credentials,scopes) VALUES(?,?,?)').run(recordOwner.email,await seal(env,{access_token:'synthetic-token',expires:Date.now()+3600000},'google:'+recordOwner.email),'synthetic-readonly');
 const file={id:sourceId,name:'Synthetic blue project',mimeType:'text/plain',parents:[approvedRoot],modifiedTime:'synthetic-version-1',version:'1',capabilities:{canDownload:true}};
 const state={downloaded:false,metadata:()=>({...file}),parent:()=>({parents:[]}),content:recordText};
 const original=globalThis.fetch;
 globalThis.fetch=async(url,options={})=>{
  const parsed=new URL(url);network.push({url:parsed,options});
  if(parsed.searchParams.get('alt')==='media'||parsed.pathname.endsWith('/export')){state.downloaded=true;await state.download?.();return new Response(state.content);}
  const id=decodeURIComponent(parsed.pathname.split('/').at(-1)),value=await (id===sourceId?state.metadata():state.parent(id));
  return value instanceof Response?value:Response.json(value);
 };
 t.after(()=>{
  globalThis.fetch=original;sql.close();
  for(const {url,options} of network){
   assert.equal(url.origin,'https://www.googleapis.com');assert.equal(options.redirect,'manual');assert.equal(options.headers.authorization,'Bearer synthetic-token');
   assert.ok(!options.method||options.method==='GET','Google source must never be mutated');
  }
 });
 const seed=async(id='selected-record',email=recordOwner.email,source=sourceId)=>{
  const ciphertext=await seal(env,{content:recordText,sourceVersion:file.version},'record:'+email+':'+source);
  sql.prepare('INSERT INTO private_records(id,owner,source_id,title,encrypted_content,source_modified) VALUES(?,?,?,?,?,?)').run(id,email,source,'Synthetic blue project',ciphertext,file.modifiedTime);return ciphertext;
 };
 const preflight=()=>googleAPI(new Request('https://hub.test/api/google/import-generation?fileId='+sourceId),env,recordOwner);
 return {sql,env,statements,network,aiCalls,file,state,seed,preflight,import:async()=>{const snapshot=await preflight();assert.equal(snapshot.status,200);const {generation:expectedGeneration}=await snapshot.json();return googleAPI(privatePost('google/import',{fileId:sourceId,expectedGeneration,confirmPrivateImport:true}),env,recordOwner);},read:id=>googleAPI(new Request('https://hub.test/api/google/record?id='+id),env,recordOwner),ask:(id,sourceModified='synthetic-version-1')=>privateAI(privatePost('private-ai',{recordId:id,sourceModified,question:'When is the blue project due?',confirmPrivateAI:true}),env,recordOwner),delete:(id,environment=env)=>googleAPI(privatePost('google/delete',{recordId:id,confirmPrivateDelete:true}),environment,recordOwner)};
}

test('import generation preflight is owner-scoped and retains no new identifiers or provider activity',async t=>{
 const f=await recordFixture(t);
 f.sql.prepare('INSERT INTO private_record_generations(owner,source_id,generation) VALUES(?,?,?)').run('synthetic-other-owner',sourceId,9);
 const before=f.sql.prepare('SELECT * FROM private_record_generations').all();
 for(const environment of [f.env,{DB:f.env.DB,GOOGLE_ENABLED:'false'}]){
  for(const id of [sourceId,'x'.repeat(10),'x'.repeat(150)]){
   const response=await googleAPI(new Request('https://hub.test/api/google/import-generation?fileId='+id),environment,recordOwner);
   assert.equal(response.status,200);assert.deepEqual(await response.json(),{fileId:id,generation:0});assert.equal(response.headers.get('cache-control'),'no-store');
  }
 }
 assert.deepEqual(f.sql.prepare('SELECT * FROM private_record_generations').all(),before);
 assert.equal(f.sql.prepare('SELECT count(*) AS n FROM private_records').get().n,0);
 assert.ok(f.statements.every(query=>query.startsWith('SELECT ')));assert.equal(f.network.length,0);
 for(const user of [{...recordOwner,role:'parent'},{...recordOwner,email:'synthetic-other-owner'}]){
  const before=f.statements.length;
  assert.equal((await googleAPI(new Request('https://hub.test/api/google/import-generation?fileId='+sourceId),f.env,user)).status,403);
  assert.equal(f.statements.length,before);
 }
});
test('import and generation preflight reject invalid source IDs before storage or providers',async t=>{
 const f=await recordFixture(t),before=f.statements.length;
 for(const id of [undefined,'','x'.repeat(9),'x'.repeat(151),'invalid/source',{},42]){
  const query=id===undefined?'':'?fileId='+encodeURIComponent(id);
  assert.equal((await googleAPI(new Request('https://hub.test/api/google/import-generation'+query),f.env,recordOwner)).status,400);
  assert.equal((await googleAPI(privatePost('google/import',{fileId:id,expectedGeneration:0,confirmPrivateImport:true}),f.env,recordOwner)).status,400);
 }
 assert.equal(f.statements.length,before);assert.equal(f.network.length,0);
});
test('import requires a safe nonnegative pre-confirmation generation before storage or providers',async t=>{
 const f=await recordFixture(t),before=f.statements.length;
 for(const expectedGeneration of [undefined,null,false,true,'0',-1,0.5,Number.MAX_SAFE_INTEGER+1,{},[]]){
  const response=await googleAPI(privatePost('google/import',{fileId:sourceId,expectedGeneration,confirmPrivateImport:true}),f.env,recordOwner);
  assert.equal(response.status,400);
 }
 assert.equal(f.statements.length,before);assert.equal(f.network.length,0);
});
test('stale confirmation is rejected before providers and a new preflight permits import after deletion',async t=>{
 const f=await recordFixture(t);await f.seed();
 const snapshot=await f.preflight();assert.deepEqual(await snapshot.json(),{fileId:sourceId,generation:0});
 assert.equal((await f.delete('selected-record')).status,200);
 for(const expectedGeneration of [0,2,Number.MAX_SAFE_INTEGER]){
  const stale=await googleAPI(privatePost('google/import',{fileId:sourceId,expectedGeneration,confirmPrivateImport:true}),f.env,recordOwner);
  assert.equal(stale.status,409);
 }
 assert.equal(f.network.length,0);assert.equal(f.state.downloaded,false);
 assert.equal(f.sql.prepare('SELECT count(*) AS n FROM private_records').get().n,0);
 const fresh=await f.preflight();assert.deepEqual(await fresh.json(),{fileId:sourceId,generation:1});
 assert.equal((await f.import()).status,200);assert.equal(f.sql.prepare('SELECT count(*) AS n FROM private_records').get().n,1);
 assert.equal(f.sql.prepare('SELECT generation FROM private_record_generations').get().generation,1);
});
for(const state of ['connected','disabled'])test('generation lookup failure reports a safe Hub snapshot error before providers or writes: '+state,async t=>{
 const f=await recordFixture(t);await f.seed();const before=f.sql.prepare('SELECT * FROM private_records').all();
 f.env.DB.prepare=()=>{throw Error('synthetic generation lookup failure');};
 const env=state==='disabled'?{DB:f.env.DB,GOOGLE_ENABLED:'false'}:f.env;
 const responses=[await googleAPI(new Request('https://hub.test/api/google/import-generation?fileId='+sourceId),env,recordOwner)];
 if(state==='connected')responses.push(await googleAPI(privatePost('google/import',{fileId:sourceId,expectedGeneration:0,confirmPrivateImport:true}),env,recordOwner));
 for(const response of responses){
  assert.equal(response.status,502);
  assert.deepEqual(await response.json(),{error:'Hub import snapshot could not be loaded. Reload the page before confirming another import.'});
 }
 assert.deepEqual(f.sql.prepare('SELECT * FROM private_records').all(),before);
 assert.equal(f.sql.prepare('SELECT count(*) AS n FROM private_record_generations').get().n,0);assert.equal(f.network.length,0);
});

for(const [caseId,mime,endpoint] of [['plain-text','text/plain','media'],['google-doc','application/vnd.google-apps.document','export']]){
 test('private lifecycle encrypts imports and sends only the selected source: '+caseId,async t=>{
  const f=await recordFixture(t);f.file.mimeType=mime;await f.seed('unselected-record',recordOwner.email,'unselected-source');
  assert.equal((await f.import()).status,200);
  const row=f.sql.prepare('SELECT * FROM private_records WHERE source_id=?').get(sourceId);
  assert.equal(row.owner,recordOwner.email);assert.equal(row.title,'Synthetic blue project');assert.equal(row.source_modified,'synthetic-version-1');
  assert.equal(row.encrypted_content.includes(recordText),false);assert.deepEqual(await open(f.env,row.encrypted_content,'record:'+recordOwner.email+':'+sourceId),{content:recordText,sourceVersion:'1'});
  assert.ok(f.network.filter(r=>r.url.searchParams.has('fields')).every(r=>r.url.searchParams.get('fields').split(',').includes('version')));
  assert.equal(f.network.some(r=>endpoint==='export'?r.url.pathname.endsWith('/export'):r.url.searchParams.get('alt')==='media'),true);
  const read=await f.read(row.id);assert.equal(read.status,200);assert.equal((await read.json()).content,recordText);assert.equal(f.aiCalls.length,0);
  const answer=await f.ask(row.id);assert.equal(answer.status,200);assert.equal((await answer.json()).answer,'Synthetic answer: Monday.');
  assert.equal(f.aiCalls.length,1);const submitted=JSON.parse(f.aiCalls[0].messages[1].content);
  assert.deepEqual(submitted,{question:'When is the blue project due?',document:{title:'Synthetic blue project',sourceId,modified:'synthetic-version-1',content:recordText}});
  assert.equal(JSON.stringify(f.aiCalls).includes('unselected-source'),false);
  for(const table of ['messages','notifications','diagnostics'])assert.equal(f.sql.prepare('SELECT count(*) AS n FROM '+table).get().n,0);
 });
}

const sourceDenials=[
 {id:'moved',patch:{parents:['synthetic-outside-root']}},
 {id:'cyclic',patch:{parents:['synthetic-loop']},parent:()=>({parents:['synthetic-loop']})},
 {id:'trashed',patch:{trashed:true}},
 {id:'changed-version',patch:{modifiedTime:'synthetic-version-2'}},
 {id:'missing-version',patch:{modifiedTime:undefined}},
 {id:'empty-version',patch:{modifiedTime:''}},
 {id:'download-denied',patch:{capabilities:{canDownload:false}}},
 {id:'missing-capabilities',patch:{capabilities:undefined}},
 {id:'missing-download-permission',patch:{capabilities:{}}},
 {id:'nonboolean-download-permission',patch:{capabilities:{canDownload:'true'}}},
 {id:'shortcut',patch:{mimeType:'application/vnd.google-apps.shortcut',shortcutDetails:{targetId:'synthetic-target'}}},
 {id:'unsupported-mime',patch:{mimeType:'application/pdf'}},
 {id:'missing-mime',patch:{mimeType:undefined}},
 {id:'permission-removed',response:()=>Response.json({error:{status:'PERMISSION_DENIED'}},{status:403})}
];
for(const scenario of sourceDenials){
 test('source validation blocks private reads and AI dispatch: '+scenario.id,async t=>{
  const f=await recordFixture(t);await f.seed();f.state.metadata=()=>scenario.response?.()||({...f.file,...scenario.patch});if(scenario.parent)f.state.parent=scenario.parent;
  const read=await f.read('selected-record');assert.notEqual(read.status,200);const payload=await read.json();assert.equal(JSON.stringify(payload).includes(recordText),false);
  if(scenario.id==='changed-version')assert.match(payload.error,/Source changed; reimport first/);
  if(['missing-mime','download-denied'].includes(scenario.id))assert.match(payload.error,/Source no longer accessible/);
  assert.equal((await f.ask('selected-record')).status,409);assert.equal(f.aiCalls.length,0);assert.equal(f.sql.prepare('SELECT count(*) AS n FROM usage').get().n,0);
 });
}
for(const scenario of sourceDenials.filter(s=>s.id!=='changed-version')){
 test('import rejects invalid source metadata before downloading: '+scenario.id,async t=>{
  const f=await recordFixture(t);f.state.metadata=()=>scenario.response?.()||({...f.file,...scenario.patch});if(scenario.parent)f.state.parent=scenario.parent;
  assert.notEqual((await f.import()).status,200);assert.equal(f.state.downloaded,false);assert.equal(f.sql.prepare('SELECT count(*) AS n FROM private_records').get().n,0);
  assert.equal(f.sql.prepare('SELECT count(*) AS n FROM private_record_generations').get().n,0);
 });
}
for(const scenario of [...sourceDenials.filter(s=>!['changed-version'].includes(s.id)),{id:'changed-version',patch:{modifiedTime:'synthetic-version-2'}},{id:'ancestor-moved',patch:{parents:['synthetic-parent']},parent:downloaded=>({parents:downloaded?['synthetic-outside-root']:[approvedRoot]})}]){
 test('import revalidates after download without persisting stale content: '+scenario.id,async t=>{
  const f=await recordFixture(t);
  f.state.metadata=()=>f.state.downloaded?(scenario.response?.()||({...f.file,...scenario.patch})):({...f.file,...(scenario.id==='ancestor-moved'?scenario.patch:{})});
  if(scenario.id==='ancestor-moved')f.state.parent=()=>scenario.parent(f.state.downloaded);
  else if(scenario.parent)f.state.parent=scenario.parent;
  const r=await f.import();assert.notEqual(r.status,200);assert.equal(f.state.downloaded,true);assert.equal(f.sql.prepare('SELECT count(*) AS n FROM private_records').get().n,0);
 });
}
test('failed reimport preserves the previously encrypted Hub copy',async t=>{
 const f=await recordFixture(t),ciphertext=await f.seed();
 f.state.content='Synthetic replacement must not be stored';f.state.metadata=()=>({...f.file,modifiedTime:f.state.downloaded?'synthetic-version-3':'synthetic-version-2'});
 assert.notEqual((await f.import()).status,200);
 const rows=f.sql.prepare('SELECT * FROM private_records').all();assert.equal(rows.length,1);assert.equal(rows[0].encrypted_content,ciphertext);assert.equal(rows[0].source_modified,'synthetic-version-1');
});
test('private AI rejects a reimported revision until consent includes the newly listed version',async t=>{
 const f=await recordFixture(t);await f.seed();
 const listed=await googleAPI(new Request('https://hub.test/api/google/records'),f.env,recordOwner),[selected]=await listed.json();
 f.file.modifiedTime='synthetic-version-2';f.state.content='Synthetic replacement: the project is due on Friday.';
 assert.equal((await f.import()).status,200);
 assert.notEqual(f.sql.prepare('SELECT id FROM private_records').get().id,selected.id);
 const stale=await f.ask(selected.id,selected.source_modified);
 assert.equal(stale.status,409);assert.match((await stale.json()).error,/changed.*confirm/i);
 assert.equal(f.aiCalls.length,0);assert.equal(f.sql.prepare('SELECT count(*) AS n FROM usage').get().n,0);
 const refreshed=await googleAPI(new Request('https://hub.test/api/google/records'),f.env,recordOwner),[current]=await refreshed.json();
 assert.equal((await f.ask(current.id,current.source_modified)).status,200);
 assert.equal(f.aiCalls.length,1);
 const sent=JSON.parse(f.aiCalls[0].messages[1].content);
 assert.equal(sent.document.modified,'synthetic-version-2');assert.equal(sent.document.content,f.state.content);
});
for(const version of ['1','9007199254740993'])test('every successful replacement invalidates the old Hub ID even with the same timestamp: '+version,async t=>{
 const f=await recordFixture(t);await f.seed();
 const [selected]=await (await googleAPI(new Request('https://hub.test/api/google/records'),f.env,recordOwner)).json();
 f.file.version=version;f.state.content='Synthetic replacement with a restored timestamp.';
 assert.equal((await f.import()).status,200);
 const row=f.sql.prepare('SELECT * FROM private_records').get();
 assert.notEqual(row.id,selected.id);assert.equal(row.source_modified,selected.source_modified);
 const stale=await f.ask(selected.id,selected.source_modified);
 assert.equal(stale.status,409);assert.match((await stale.json()).error,/Reload the page.*confirm/i);
 assert.equal(f.aiCalls.length,0);assert.equal(f.sql.prepare('SELECT count(*) AS n FROM usage').get().n,0);
 const [current]=await (await googleAPI(new Request('https://hub.test/api/google/records'),f.env,recordOwner)).json();
 assert.equal((await f.ask(current.id,current.source_modified)).status,200);
 assert.equal(JSON.parse(f.aiCalls[0].messages[1].content).document.content,f.state.content);
});
test('Drive version changes invalidate retained content even when modifiedTime is restored',async t=>{
 const f=await recordFixture(t);await f.seed();f.file.version='2';
 assert.notEqual((await f.read('selected-record')).status,200);
 assert.equal((await f.ask('selected-record')).status,409);
 assert.equal(f.aiCalls.length,0);assert.equal(f.sql.prepare('SELECT count(*) AS n FROM usage').get().n,0);
 assert.equal(f.state.downloaded,false);
});
test('Drive version changes during download preserve the old Hub copy despite an unchanged timestamp',async t=>{
 const f=await recordFixture(t);await f.seed();const before=f.sql.prepare('SELECT * FROM private_records').all();
 f.state.metadata=()=>({...f.file,version:f.state.downloaded?'2':'1'});
 assert.equal((await f.import()).status,409);
 assert.deepEqual(f.sql.prepare('SELECT * FROM private_records').all(),before);
});
for(const version of [undefined,'',1,'1.5'])test('missing or malformed Drive version denies content and import: '+String(version),async t=>{
 const f=await recordFixture(t);await f.seed();f.file.version=version;
 assert.notEqual((await f.read('selected-record')).status,200);
 assert.equal((await f.ask('selected-record')).status,409);
 assert.equal((await f.import()).status,409);
 assert.equal(f.aiCalls.length,0);assert.equal(f.state.downloaded,false);
 assert.equal(f.sql.prepare('SELECT count(*) AS n FROM usage').get().n,0);
});
test('legacy copies without an encrypted Drive version require reimport but remain available for cleanup',async t=>{
 const f=await recordFixture(t);await f.seed();
 f.sql.prepare('UPDATE private_records SET encrypted_content=?').run(await seal(f.env,{content:recordText},'record:'+recordOwner.email+':'+sourceId));
 const read=await f.read('selected-record');assert.notEqual(read.status,200);assert.match((await read.json()).error,/reimport/i);
 assert.equal((await f.ask('selected-record')).status,409);assert.equal(f.aiCalls.length,0);
 assert.equal((await googleAPI(new Request('https://hub.test/api/google/records'),f.env,recordOwner)).status,200);
 assert.equal((await f.delete('selected-record',{DB:f.env.DB,GOOGLE_ENABLED:'false'})).status,200);
});
for(const change of ['reimport','delete'])test('stale private-read IDs report safe reload guidance without Google access: '+change,async t=>{
 const f=await recordFixture(t);await f.seed();
 assert.equal((await (change==='reimport'?f.import():f.delete('selected-record'))).status,200);
 const requests=f.network.length,response=await f.read('selected-record');
 assert.equal(response.status,502);
 assert.deepEqual(await response.json(),{error:'Hub copy unavailable. Reload the page to review current copies before reading again.'});
 assert.equal(f.network.length,requests);assert.equal(f.aiCalls.length,0);
});
test('import accepts the exact byte limit and rejects the next byte',async t=>{
 const f=await recordFixture(t);f.state.content='x'.repeat(64000);assert.equal((await f.import()).status,200);
 const before=f.sql.prepare('SELECT encrypted_content FROM private_records').get().encrypted_content;
 f.state.content+='x';assert.equal((await f.import()).status,413);assert.equal(f.sql.prepare('SELECT encrypted_content FROM private_records').get().encrypted_content,before);
});
for(const caseId of ['wrong-owner-aad','wrong-source-aad','tampered-ciphertext','wrong-row-owner','disabled-google']){
 test('private records fail closed before AI for '+caseId,async t=>{
  const f=await recordFixture(t);await f.seed();
  if(caseId==='wrong-row-owner')f.sql.prepare('UPDATE private_records SET owner=?').run(member(people.anhaita.email).email);
  else if(caseId==='disabled-google')f.env.GOOGLE_ENABLED='false';
  else{
   const aad=caseId==='wrong-owner-aad'?'record:synthetic-other-owner:'+sourceId:'record:'+recordOwner.email+':synthetic-other-source';
   let encrypted=await seal(f.env,{content:recordText,sourceVersion:f.file.version},aad);
   if(caseId==='tampered-ciphertext'){const value=JSON.parse(await seal(f.env,{content:recordText,sourceVersion:f.file.version},'record:'+recordOwner.email+':'+sourceId));const bytes=Uint8Array.from(atob(value.data),c=>c.charCodeAt(0));bytes[0]^=1;value.data=btoa(String.fromCharCode(...bytes));encrypted=JSON.stringify(value);}
   f.sql.prepare('UPDATE private_records SET encrypted_content=?').run(encrypted);
  }
  assert.notEqual((await f.read('selected-record')).status,200);assert.equal((await f.ask('selected-record')).status,caseId==='disabled-google'?503:409);assert.equal(f.aiCalls.length,0);
  if(['wrong-row-owner','disabled-google'].includes(caseId))assert.equal(f.network.length,0);
 });
}
test('every non-owner member is denied lifecycle routes before storage or providers',async()=>{
 let accesses=0;const env={DB:{prepare(){accesses++;throw Error('must not access storage');}},AI:{run(){accesses++;}}};
 for(const person of Object.values(people).filter(p=>p.role!=='owner')){
  const user=member(person.email);
  for(const route of ['records','record','import','delete','disconnect']){
   const request=['records','record'].includes(route)?new Request('https://hub.test/api/google/'+route):privatePost('google/'+route,{recordId:'selected-record',confirmPrivateDelete:true});
   assert.equal((await googleAPI(request,env,user)).status,403);
  }
  assert.equal((await privateAI(privatePost('private-ai',{recordId:'selected-record',question:'Synthetic?',confirmPrivateAI:true}),env,user)).status,403);
 }
 assert.equal(accesses,0);
});

test('owner can list metadata and delete only the Hub copy with Google disabled',async t=>{
 const f=await recordFixture(t);await f.seed();await f.seed('unrelated-record',recordOwner.email,'unrelated-source');await f.seed('other-owner-record',member(people.anhaita.email).email,'another-source');
 const offline={DB:f.env.DB,GOOGLE_ENABLED:'false'};
 const list=await googleAPI(new Request('https://hub.test/api/google/records'),offline,recordOwner);assert.equal(list.status,200);
 const rows=await list.json();assert.deepEqual(rows.map(r=>r.id).sort(),['selected-record','unrelated-record']);assert.equal(JSON.stringify(rows).includes('encrypted_content'),false);assert.equal(JSON.stringify(rows).includes(recordText),false);
 assert.equal((await f.delete('selected-record',offline)).status,200);
 assert.deepEqual(f.sql.prepare('SELECT id FROM private_records ORDER BY id').all().map(r=>r.id),['other-owner-record','unrelated-record']);
 assert.equal(f.sql.prepare('SELECT count(*) AS n FROM google_connections').get().n,1);assert.equal(f.network.length,0);
 assert.equal((await f.delete('selected-record',offline)).status,404);assert.equal((await f.delete('other-owner-record',offline)).status,404);
 const deletes=f.statements.filter(s=>/DELETE FROM private_records/i.test(s));assert.ok(deletes.length>0);for(const statement of deletes)assert.match(statement,/WHERE\b(?=[\s\S]*\bid\s*=\s*\?)(?=[\s\S]*\bowner\s*=\s*\?)/i);
});
test('disconnected owners can list and delete retained Hub copies without Google calls',async t=>{
 const f=await recordFixture(t);await f.seed();f.sql.exec('DELETE FROM google_connections');
 assert.equal((await f.import()).status,502);assert.equal(f.sql.prepare('SELECT count(*) AS n FROM private_record_generations').get().n,0);
 const list=await googleAPI(new Request('https://hub.test/api/google/records'),f.env,recordOwner);
 assert.equal(list.status,200);assert.deepEqual((await list.json()).map(row=>row.id),['selected-record']);
 assert.equal((await f.delete('selected-record')).status,200);assert.equal(f.sql.prepare('SELECT count(*) AS n FROM private_records').get().n,0);assert.equal(f.network.length,0);
});
test('concurrent deletes report one success and prevent subsequent reads and AI',async t=>{
 const f=await recordFixture(t);await f.seed();
 const results=await Promise.all([f.delete('selected-record'),f.delete('selected-record')]);assert.deepEqual(results.map(r=>r.status).sort(),[200,404]);
 assert.notEqual((await f.read('selected-record')).status,200);assert.equal((await f.ask('selected-record')).status,409);assert.equal(f.network.length,0);assert.equal(f.aiCalls.length,0);
});
for(const caseId of ['existing-copy','concurrent-first-imports'])test('deletion fences an in-flight import: '+caseId,{timeout:10000},async t=>{
 const existing=caseId==='existing-copy',concurrent=caseId==='concurrent-first-imports';
 const f=await recordFixture(t);if(existing)await f.seed();
 let signal,release,downloads=0;const downloading=new Promise(resolve=>{signal=resolve;}),gate=new Promise(resolve=>{release=resolve;});
 t.after(()=>release());
 f.state.download=async()=>{if(++downloads===(concurrent?2:1)){signal();await gate;}};
 const attempts=concurrent?[f.import(),f.import()]:[f.import()];await downloading;
 if(concurrent)assert.equal((await Promise.race(attempts)).status,200);
 const row=f.sql.prepare('SELECT id FROM private_records WHERE owner=? AND source_id=?').get(recordOwner.email,sourceId);
 assert.ok(row);
 assert.equal((await f.delete(row.id)).status,200);
 release();assert.deepEqual((await Promise.all(attempts)).map(r=>r.status).sort(),concurrent?[200,409]:[409]);
 assert.equal(f.sql.prepare('SELECT count(*) AS n FROM private_records').get().n,0);assert.equal(f.aiCalls.length,0);
 assert.equal((await f.import()).status,200);assert.equal(f.sql.prepare('SELECT count(*) AS n FROM private_records').get().n,1);
});
test('deletion fences imports waiting on initial source metadata',{timeout:10000},async t=>{
 const f=await recordFixture(t);await f.seed();let signal,release;
 const started=new Promise(resolve=>{signal=resolve;}),gate=new Promise(resolve=>{release=resolve;});t.after(()=>release());
 f.state.metadata=async()=>{signal();await gate;return {...f.file};};
 const pending=f.import();await started;assert.equal((await f.delete('selected-record')).status,200);
 release();assert.equal((await pending).status,409);assert.equal(f.sql.prepare('SELECT count(*) AS n FROM private_records').get().n,0);
});
test('repeated deletion increments generation and fences an import from the previous generation',{timeout:10000},async t=>{
 const f=await recordFixture(t);await f.seed();
 assert.equal((await f.delete('selected-record')).status,200);
 assert.equal(f.sql.prepare('SELECT generation FROM private_record_generations').get().generation,1);
 assert.equal((await f.import()).status,200);
 const {id}=f.sql.prepare('SELECT id FROM private_records').get();let signal,release;
 const started=new Promise(resolve=>{signal=resolve;}),gate=new Promise(resolve=>{release=resolve;});t.after(()=>release());
 f.state.metadata=async()=>{signal();await gate;return {...f.file};};
 const pending=f.import();await started;
 assert.equal((await f.delete(id)).status,200);
 assert.equal(f.sql.prepare('SELECT generation FROM private_record_generations').get().generation,2);
 release();assert.equal((await pending).status,409);
 assert.equal(f.sql.prepare('SELECT count(*) AS n FROM private_records').get().n,0);assert.equal(f.aiCalls.length,0);
});
test('failed reimport preserves legacy ciphertext with no source version',async t=>{
 const f=await recordFixture(t),ciphertext=await f.seed();f.sql.exec('UPDATE private_records SET source_modified=NULL');
 f.state.download=()=>{throw Error('synthetic download failure');};
 assert.equal((await f.import()).status,502);
 assert.equal(f.sql.prepare('SELECT encrypted_content FROM private_records').get()?.encrypted_content,ciphertext);
});
test('a failed first import cannot cancel another active import',{timeout:10000},async t=>{
 const f=await recordFixture(t);let downloads=0,signal,release,fail;
 const started=new Promise(resolve=>{signal=resolve;}),gate=new Promise(resolve=>{release=resolve;}),failure=new Promise(resolve=>{fail=resolve;});t.after(()=>{fail();release();});
 f.state.download=async()=>{if(++downloads===1){await failure;throw Error('synthetic download failure');}signal();await gate;};
 const attempts=[f.import(),f.import()];await started;fail();assert.equal((await Promise.race(attempts)).status,502);
 release();assert.deepEqual((await Promise.all(attempts)).map(r=>r.status).sort(),[200,502]);
 const row=f.sql.prepare('SELECT encrypted_content FROM private_records').get();
 assert.deepEqual(await open(f.env,row.encrypted_content,'record:'+recordOwner.email+':'+sourceId),{content:recordText,sourceVersion:'1'});
});
const invalidDeletes=[
 {id:'cross-origin',body:{recordId:'selected-record',confirmPrivateDelete:true},headers:{origin:'https://other.test'},status:403},
 {id:'wrong-content-type',body:{recordId:'selected-record',confirmPrivateDelete:true},headers:{'content-type':'text/plain'},status:415},
 {id:'missing-confirmation',body:{recordId:'selected-record'},status:400},
 {id:'false-confirmation',body:{recordId:'selected-record',confirmPrivateDelete:false},status:400},
 {id:'nonboolean-confirmation',body:{recordId:'selected-record',confirmPrivateDelete:'true'},status:400},
 {id:'missing-id',body:{confirmPrivateDelete:true},status:400},
 {id:'empty-id',body:{recordId:'',confirmPrivateDelete:true},status:400},
 {id:'object-id',body:{recordId:{id:'selected-record'},confirmPrivateDelete:true},status:400},
 {id:'invalid-id-characters',body:{recordId:'selected/record',confirmPrivateDelete:true},status:400},
 {id:'oversized-id',body:{recordId:'x'.repeat(151),confirmPrivateDelete:true},status:400},
 {id:'null-body',body:null,status:400},
 {id:'array-body',body:[],status:400},
 {id:'primitive-body',body:true,status:400}
];
for(const scenario of invalidDeletes)test('delete rejects invalid requests without removing records: '+scenario.id,async t=>{
 const f=await recordFixture(t);await f.seed();
 for(const environment of [f.env,{DB:f.env.DB,GOOGLE_ENABLED:'false'}]){
  const r=await googleAPI(privatePost('google/delete',scenario.body,scenario.headers),environment,recordOwner);
  assert.equal(r.status,scenario.status);assert.equal(f.sql.prepare('SELECT count(*) AS n FROM private_records').get().n,1);assert.equal(f.network.length,0);
 }
});
test('delete rejects malformed JSON and oversized bodies without removing records',async t=>{
 const f=await recordFixture(t);await f.seed();
 for(const [body,status] of [['{bad',400],[JSON.stringify({padding:'x'.repeat(2100)}),413]]){
  const request=new Request('https://hub.test/api/google/delete',{method:'POST',headers:{origin:'https://hub.test','content-type':'application/json'},body});
  assert.equal((await googleAPI(request,f.env,recordOwner)).status,status);
 }
 assert.equal(f.sql.prepare('SELECT count(*) AS n FROM private_records').get().n,1);assert.equal(f.network.length,0);
});
for(const state of ['connected','disconnected','disabled'])test('record listing storage failure reports a safe Hub metadata error: '+state,async t=>{
 const f=await recordFixture(t);await f.seed();
 if(state==='disconnected')f.sql.exec('DELETE FROM google_connections');
 const prepare=f.env.DB.prepare;
 f.env.DB.prepare=query=>{if(/SELECT .* FROM private_records /i.test(query))throw Error('Synthetic private storage detail: '+recordText);return prepare(query);};
 const env=state==='disabled'?{DB:f.env.DB,GOOGLE_ENABLED:'false'}:f.env;
 const response=await googleAPI(new Request('https://hub.test/api/google/records?room=family'),env,recordOwner);
 assert.equal(response.status,502);
 assert.deepEqual(await response.json(),{error:'Hub record metadata could not be loaded. Refresh the record list before retrying.'});
 assert.equal(f.network.length,0);assert.equal(f.aiCalls.length,0);assert.equal(f.sql.prepare('SELECT count(*) AS n FROM private_records').get().n,1);
});
test('storage failures never report import or deletion success',async t=>{
 const f=await recordFixture(t);await f.seed();const original=f.env.DB.prepare;
 f.env.DB.prepare=query=>{if(/(?:DELETE FROM|INSERT INTO) private_records/i.test(query))throw Error('synthetic storage failure');return original(query);};
 assert.equal((await f.import()).status,502);const deletion=await f.delete('selected-record');assert.equal(deletion.status,502);
 const error=(await deletion.json()).error;assert.match(error,/deletion could not be confirmed.*Refresh the record list/);assert.doesNotMatch(error,/Google connection check/);
 assert.equal(f.sql.prepare('SELECT count(*) AS n FROM private_records').get().n,1);
});
test('generation storage failure rolls back deletion atomically',async t=>{
 const f=await recordFixture(t),ciphertext=await f.seed();
 f.sql.prepare('INSERT INTO private_record_generations(owner,source_id) VALUES(?,?)').run(recordOwner.email,sourceId);
 f.sql.exec("CREATE TRIGGER synthetic_generation_failure BEFORE UPDATE ON private_record_generations BEGIN SELECT RAISE(ABORT,'synthetic generation failure'); END");
 assert.equal((await f.delete('selected-record')).status,502);
 assert.equal(f.sql.prepare('SELECT encrypted_content FROM private_records').get().encrypted_content,ciphertext);
 assert.equal(f.sql.prepare('SELECT generation FROM private_record_generations').get().generation,0);assert.equal(f.network.length,0);
});
for(const existing of [false,true])test('failed import write preserves retained content: '+(existing?'existing-copy':'first-import'),async t=>{
 const f=await recordFixture(t),ciphertext=existing?await f.seed():null,prepare=f.env.DB.prepare;
 f.env.DB.prepare=query=>{if(query.startsWith('INSERT INTO private_records'))throw Error('synthetic write failure');return prepare(query);};
 assert.equal((await f.import()).status,502);
 const rows=f.sql.prepare('SELECT encrypted_content FROM private_records').all();
 assert.equal(rows.length,existing?1:0);if(existing)assert.equal(rows[0].encrypted_content,ciphertext);
});
test('source rejection persists only safe diagnostics and never shared private content',async t=>{
 const f=await recordFixture(t);await f.seed();f.env.TELEMETRY_ENABLED='true';f.file.trashed=true;
 const question='Synthetic private question marker',pending=[];
 const request=privatePost('private-ai',{recordId:'selected-record',sourceModified:'synthetic-version-1',question,confirmPrivateAI:true});
 const response=await instrumentRequest(request,f.env,{waitUntil:promise=>pending.push(promise)},()=>privateAI(request,f.env,recordOwner));
 assert.equal(response.status,409);await Promise.all(pending);assert.equal(f.aiCalls.length,0);
 const diagnostics=f.sql.prepare('SELECT * FROM diagnostics').all();assert.equal(diagnostics.length,1);assert.equal(diagnostics[0].route,'/api/private-ai');
 for(const secret of [recordText,question,'Synthetic blue project','selected-record',sourceId])assert.equal(JSON.stringify(diagnostics).includes(secret),false);
 for(const table of ['messages','notifications'])assert.equal(f.sql.prepare('SELECT count(*) AS n FROM '+table).get().n,0);
});

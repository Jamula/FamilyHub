import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPair,SignJWT} from 'jose';
import {createMcpResourceBoundary} from '../src/integrations/mcp-resource.js';
import {createMcpTaskGateway} from '../src/integrations/mcp-task-gateway.js';
const resource='https://fixture.example/mcp',issuer='https://issuer.example/';
const meta={'io.modelcontextprotocol/protocolVersion':'2026-07-28','io.modelcontextprotocol/clientCapabilities':{}};
const jwt=(key,sub,scope='tasks:read tasks:write')=>new SignJWT({scope}).setProtectedHeader({alg:'ES256',typ:'at+jwt'}).setIssuer(issuer).setAudience(resource).setSubject(sub).setIssuedAt().setExpirationTime('5m').sign(key);
const makeRequest=(bearer,method,name,args)=>new Request(resource,{method:'POST',headers:{authorization:bearer?'Bearer '+bearer:'',
 'content-type':'application/json','mcp-protocol-version':'2026-07-28','mcp-method':method,...(name?{'mcp-name':name}:{})},
 body:JSON.stringify({jsonrpc:'2.0',id:1,method,params:name?{_meta:meta,name,arguments:args}:{_meta:meta}})});
const proposal=()=>({taskId:'fictional-task',requestId:'request-1',expectedVersion:1,result:{
 summary:'Consider a fictional public park.',sourceReferences:[{url:'https://public.example/park',title:'Fictional park'}],uncertainties:['Opening hours need confirmation.']
}});
async function fixture(){
 const {publicKey,privateKey}=await generateKeyPair('ES256');let current=true,calls=[];
 const boundary=createMcpResourceBoundary({resource,issuer,verificationKey:publicKey,resolveMember:async sub=>current&&sub==='fictional-child'?{id:sub,role:'child'}:null});
 const backend={read:async(member,args)=>{calls.push({member,args});return {ok:true,taskId:args.taskId,version:1};},
  propose:async(member,args)=>{calls.push({member,args});return {ok:true,receipt:'fictional'};}};
 const gateway=createMcpTaskGateway({resource,boundary,backend});return {gateway,privateKey,calls,revoke:()=>{current=false;}};
}
test('metadata is public; discovery and task reads require a verified current member',async()=>{
 const f=await fixture();const m=await f.gateway.handle(new Request('https://fixture.example/.well-known/oauth-protected-resource/mcp'));
 assert.equal((await m.json()).resource,resource);
 assert.equal((await f.gateway.handle(makeRequest(null,'tools/list'))).status,401);
 const signed=await jwt(f.privateKey,'fictional-child');const list=await f.gateway.handle(makeRequest(signed,'tools/list'));
 assert.deepEqual((await list.json()).result.tools.map(x=>x.name),['task_read','task_propose']);
 const result=await f.gateway.handle(makeRequest(signed,'tools/call','task_read',{taskId:'fictional-task'}));
 assert.equal((await result.json()).result.structuredContent.taskId,'fictional-task');
 assert.deepEqual(f.calls[0].member,{id:'fictional-child',role:'child'});
 f.revoke();assert.equal((await f.gateway.handle(makeRequest(signed,'tools/call','task_read',{taskId:'fictional-task'}))).status,401);assert.equal(f.calls.length,1);
});
test('writes require write scope and pass only verified identity and exact args to backend',async()=>{
 const f=await fixture(),args=proposal();
 assert.equal((await f.gateway.handle(makeRequest(await jwt(f.privateKey,'fictional-child','tasks:read'),'tools/call','task_propose',args))).status,403);
 assert.equal(f.calls.length,0);
 const signed=await jwt(f.privateKey,'fictional-child');
 assert.equal((await f.gateway.handle(makeRequest(signed,'tools/call','task_propose',{...args,role:'owner'}))).status,400);
 assert.equal(f.calls.length,0);
 const value=await f.gateway.handle(makeRequest(signed,'tools/call','task_propose',args));assert.equal((await value.json()).result.structuredContent.receipt,'fictional');
 assert.deepEqual(f.calls[0],{member:{id:'fictional-child',role:'child'},args});
});
test('sourced proposal boundaries and discovery describe the same bounded envelope',async()=>{
 const f=await fixture(),signed=await jwt(f.privateKey,'fictional-child');
 const list=await (await f.gateway.handle(makeRequest(signed,'tools/list'))).json();
 const tool=list.result.tools.find(t=>t.name==='task_propose');
 assert.deepEqual(tool.inputSchema.required,['taskId','requestId','expectedVersion','result']);
 assert.equal(tool.inputSchema.properties.result.properties.sourceReferences.maxItems,5);
 const args=proposal();
 args.result.summary='s'.repeat(1000);
 args.result.sourceReferences=Array.from({length:5},(_,i)=>({url:`https://public.example/${i}`,title:'t'.repeat(140)}));
 args.result.uncertainties=Array(5).fill('u'.repeat(200));
 assert.equal((await f.gateway.handle(makeRequest(signed,'tools/call','task_propose',args))).status,200);
 const longest=proposal();longest.result.sourceReferences[0].url='https://public.example/'+'x'.repeat(977);
 assert.equal(longest.result.sourceReferences[0].url.length,1000);
 assert.equal((await f.gateway.handle(makeRequest(signed,'tools/call','task_propose',longest))).status,200);
 const minimal=proposal();minimal.result.uncertainties=[];
 assert.equal((await f.gateway.handle(makeRequest(signed,'tools/call','task_propose',minimal))).status,200);
 assert.deepEqual(f.calls.map(c=>c.args),[args,longest,minimal]);
});
test('non-BMP text matches schema code-point limits without bypassing field bounds',async()=>{
 const f=await fixture(),signed=await jwt(f.privateKey,'fictional-child');
 for(const [field,limit,set] of [
  ['summary',1000,(result,value)=>{result.summary=value;}],
  ['title',140,(result,value)=>{result.sourceReferences[0].title=value;}],
  ['uncertainty',200,(result,value)=>{result.uncertainties=[value];}],
  ['url',1000,(result,value)=>{result.sourceReferences[0].url=value;}]
 ]){
  for(const extra of [0,1]){
   const args=proposal(),prefix=field==='url'?'https://public.example/':'';
   set(args.result,prefix+'\u{1f333}'.repeat(limit-prefix.length+extra));
   const request=makeRequest(signed,'tools/call','task_propose',args);
   assert.ok((await request.clone().arrayBuffer()).byteLength<8192,field);
   const before=f.calls.length,response=await f.gateway.handle(request);
   assert.equal(response.status,extra?400:200,`${field}: ${limit+extra} code points`);
   assert.equal(f.calls.length,before+(extra?0:1),field);
   if(!extra)assert.deepEqual(f.calls.at(-1).args,args);
  }
 }
});
test('discovery does not impose an RFC URI format on accepted WHATWG source URLs',async()=>{
 const f=await fixture(),signed=await jwt(f.privateKey,'fictional-child');
 const list=await (await f.gateway.handle(makeRequest(signed,'tools/list'))).json();
 const tool=list.result.tools.find(t=>t.name==='task_propose');
 assert.equal(Object.hasOwn(tool.inputSchema.properties.result.properties.sourceReferences.items.properties.url,'format'),false);
 for(const url of ['https://public.example/\u{1f333}','https://public.example/%ZZ']){
  const args=proposal();args.result.sourceReferences[0].url=url;
  const response=await f.gateway.handle(makeRequest(signed,'tools/call','task_propose',args));
  assert.equal(response.status,200);
  assert.equal(f.calls.at(-1).args.result.sourceReferences[0].url,url);
 }
});
test('discovery exposes source URL restrictions while runtime checks remaining WHATWG validity',async()=>{
 const f=await fixture(),signed=await jwt(f.privateKey,'fictional-child');
 const list=await (await f.gateway.handle(makeRequest(signed,'tools/list'))).json();
 const tool=list.result.tools.find(t=>t.name==='task_propose');
 const urlSchema=tool.inputSchema.properties.result.properties.sourceReferences.items.properties.url;
 const matchesSchema=url=>new RegExp(urlSchema.pattern,'u').test(url)&&!new RegExp(urlSchema.not.pattern,'u').test(url);
 for(const [url,allowed] of [
  ['https://',false],['https://?query',false],
  ['https://user:password@public.example/',false],['https://user@public.example/',false],
  ['https://:password@public.example/',false],['https://user:@public.example/',false],
  ['https://public.example/a b',false],['https://public.exa\nmple/',false],
  ['https://public.example/\n',false],['https://public.example/\r',false],
  ['https://public.example\\path',false],['https://public.example/\u{1f333}',true],
  ['https://public.example/%ZZ',true],['https://public.example/path@label',true],
  ['https://@public.example/',true],['https://:@public.example/',true],
  ['https:////public.example/path',true]
 ]){
  assert.equal(matchesSchema(url),allowed,url);
  const args=proposal();args.result.sourceReferences[0].url=url;
  const before=f.calls.length,response=await f.gateway.handle(makeRequest(signed,'tools/call','task_propose',args));
  assert.equal(response.status,allowed?200:400,url);
  assert.equal(f.calls.length,before+(allowed?1:0),url);
 }
 assert.match(urlSchema.description,/WHATWG URL parsing/);
 for(const url of ['https://[invalid]/','https://public.example:99999/']){
  assert.equal(matchesSchema(url),true,url);
  const args=proposal();args.result.sourceReferences[0].url=url;
  const before=f.calls.length,response=await f.gateway.handle(makeRequest(signed,'tools/call','task_propose',args));
  assert.equal(response.status,400,url);
  assert.equal(f.calls.length,before,url);
 }
});
test('invalid sourced results and legacy choices are rejected before backend dispatch',async()=>{
 const f=await fixture(),signed=await jwt(f.privateKey,'fictional-child'),valid=proposal().result;
 const results=[
  null,[],{}, {...valid,summary:0},{...valid,summary:' '},{...valid,summary:'s'.repeat(1001)},
  {...valid,sourceReferences:[]},{...valid,sourceReferences:{}},{...valid,sourceReferences:Array(6).fill(valid.sourceReferences[0])},
  ...[null,[],{url:'https://public.example/'},{url:3,title:'Title'},{url:'not a URL',title:'Title'},
   {url:'http://public.example/',title:'Title'},{url:'https://',title:'Title'},
   {url:'https://user:password@public.example/',title:'Title'},{url:'https://public.example/ ',title:'Title'},
   {url:'https://public.exa\nmple/',title:'Title'},{url:'https://public.example\\park',title:'Title'},
   {url:'https://public.example/'+'x'.repeat(1000),title:'Title'},
   {url:'https://public.example/',title:' '},{url:'https://public.example/',title:'t'.repeat(141)},
   {...valid.sourceReferences[0],permission:'approved'}].map(source=>({...valid,sourceReferences:[source]})),
  {...valid,uncertainties:null},{...valid,uncertainties:Array(6).fill('note')},
  {...valid,uncertainties:['']},{...valid,uncertainties:[7]},{...valid,uncertainties:['u'.repeat(201)]},
  {...valid,author:'owner'},{...valid,privateContent:'not allowed'}
 ];
 for(const result of results){
  const response=await f.gateway.handle(makeRequest(signed,'tools/call','task_propose',{...proposal(),result}));
  assert.equal(response.status,400,JSON.stringify(result));
  assert.equal((await response.json()).error.message,'Invalid arguments');
 }
 const {result,...legacy}=proposal();
 assert.equal((await f.gateway.handle(makeRequest(signed,'tools/call','task_propose',{...legacy,option:'park-a'}))).status,400);
 assert.equal(f.calls.length,0);
});
test('combined valid field limits cannot bypass the 8 KiB request cap',async()=>{
 const f=await fixture(),signed=await jwt(f.privateKey,'fictional-child'),args=proposal();
 args.result.summary='\u2603'.repeat(1000);
 args.result.sourceReferences=Array(5).fill({url:'https://public.example/'+'x'.repeat(977),title:'t'.repeat(140)});
 args.result.uncertainties=Array(5).fill('u'.repeat(200));
 assert.equal((await f.gateway.handle(makeRequest(signed,'tools/call','task_propose',args))).status,400);
 assert.equal(f.calls.length,0);
});
test('wrong resource, malformed JSON, oversized body and forged token fail before backend',async()=>{
 const f=await fixture(),other=await generateKeyPair('ES256');
 assert.equal((await f.gateway.handle(new Request('https://elsewhere.example/mcp',{method:'POST'}))).status,404);
 assert.equal((await f.gateway.handle(new Request(resource,{method:'POST',headers:{'content-type':'application/json'},body:'x'.repeat(8193)}))).status,400);
 assert.equal((await f.gateway.handle(makeRequest(await jwt(other.privateKey,'fictional-child'),'tools/call','task_read',{taskId:'x'}))).status,401);
 assert.equal(f.calls.length,0);
});
test('backend failures produce sanitized errors without exposing internal details',async()=>{
 const f=await fixture();const boundary={metadata:()=>new Response(),authorize:async()=>({member:{id:'fictional',role:'parent'},scope:'tasks:read'})};
 const gateway=createMcpTaskGateway({resource,boundary,backend:{read:async()=>{throw Error('private synthetic diagnostics');},propose:async()=>({ok:true})}});
 const r=await gateway.handle(makeRequest('synthetic','tools/call','task_read',{taskId:'t'}));assert.equal(r.status,503);assert.ok(!(await r.text()).includes('private synthetic'));
});
test('oversized unfinished stream returns promptly and cancels without backend access',async()=>{
 const f=await fixture();let cancelled=false;
 const stream=new ReadableStream({start(c){c.enqueue(new Uint8Array(8193));},cancel(){cancelled=true;}});
 const req=new Request(resource,{method:'POST',headers:{'content-type':'application/json'},body:stream,duplex:'half'});
 const response=await f.gateway.handle(req);assert.equal(response.status,400);assert.equal(cancelled,true);assert.equal(f.calls.length,0);
});
test('encoded MCP names work and invalid names are rejected before storage',async()=>{
 const f=await fixture(),signed=await jwt(f.privateKey,'fictional-child');
 const req=makeRequest(signed,'tools/call','task_read',{taskId:'t'});req.headers.set('mcp-name','=?base64?dGFza19yZWFk?=');
 assert.equal((await f.gateway.handle(req)).status,200);assert.equal(f.calls.length,1);
 const wrong=makeRequest(signed,'tools/call','task_read',{taskId:'t'});wrong.headers.set('mcp-name','task_propose');
 assert.equal((await f.gateway.handle(wrong)).status,400);assert.equal(f.calls.length,1);
});

test('read-only backend advertises no writes and rejects direct writes before dispatch',async()=>{
 const calls=[];const boundary={metadata:()=>new Response(),authorize:async(_request,scope)=>({member:{id:'fictional',role:'child'},scope})};
 const gateway=createMcpTaskGateway({resource,boundary,backend:{read:async(m,a)=>{calls.push([m,a]);return {ok:true};}}});
 const list=await gateway.handle(makeRequest('synthetic','tools/list'));
 assert.deepEqual((await list.json()).result.tools.map(t=>t.name),['task_read']);
 const attempt=await gateway.handle(makeRequest('synthetic','tools/call','task_propose',proposal()));
 assert.equal(attempt.status,400);assert.equal(calls.length,0);
 const read=await gateway.handle(makeRequest('synthetic','tools/call','task_read',{taskId:'a'}));
 assert.equal((await read.json()).result.structuredContent.ok,true);assert.equal(calls.length,1);
 assert.throws(()=>createMcpTaskGateway({resource,boundary,backend:{read:async()=>({ok:true}),propose:null}}));
});

test('untrusted browser origins are rejected before authorization, body reads or task dispatch',async()=>{
 let authorizations=0,bodyReads=0;
 const boundary={metadata:()=>new Response(),authorize:async(_request,scope)=>{
  authorizations++;return {member:{id:'fictional',role:'child'},scope};
 }};
 const gateway=createMcpTaskGateway({resource,boundary,backend:{read:async()=>({ok:true})}});
 for(const origin of ['https://untrusted.example','null','https://fixture.example.evil.test','http://fixture.example','https://fixture.example:8443','https://fixture.example/','https://fixture.example https://untrusted.example']){
  const req=makeRequest('synthetic','tools/call','task_read',{taskId:'t'});
  req.headers.set('origin',origin);
  const getReader=req.body.getReader.bind(req.body);
  req.body.getReader=()=>{bodyReads++;return getReader();};
  const response=await gateway.handle(req);
  assert.equal(response.status,403,origin);
  assert.equal(response.headers.get('cache-control'),'no-store');
 }
 assert.equal(authorizations,0);assert.equal(bodyReads,0);
 for(const origin of [undefined,'https://fixture.example']){
  const req=makeRequest('synthetic','tools/call','task_read',{taskId:'t'});
  if(origin!==undefined)req.headers.set('origin',origin);
  assert.equal((await gateway.handle(req)).status,200);
 }
 assert.equal(authorizations,2);
});

test('preflight and duplicate Origin cannot authorize a cross-origin browser write',async()=>{
 let authorized=0,called=0;
 const boundary={metadata:()=>Response.json({resource}),authorize:async(_request,scope)=>{
  authorized++;return {member:{id:'fictional',role:'child'},scope};
 }};
 const gateway=createMcpTaskGateway({resource,boundary,backend:{read:async()=>{
  called++;return {ok:true};
 }}});
 const preflight=new Request(resource,{method:'OPTIONS',headers:{
  origin:'https://untrusted.example','access-control-request-method':'POST'
 }});
 const preflightResult=await gateway.handle(preflight);
 assert.equal(preflightResult.status,405);
 assert.equal(preflightResult.headers.get('access-control-allow-origin'),null);
 const mixed=makeRequest('synthetic','tools/call','task_read',{taskId:'t'});
 mixed.headers.set('origin','https://fixture.example');
 mixed.headers.append('origin','https://untrusted.example');
 assert.equal((await gateway.handle(mixed)).status,403);
 const trailingDot=makeRequest('synthetic','tools/call','task_read',{taskId:'t'});
 trailingDot.headers.set('origin','https://fixture.example.');
 assert.equal((await gateway.handle(trailingDot)).status,403);
 const badJson=new Request(resource,{method:'POST',headers:{
  origin:'https://untrusted.example','content-type':'text/plain'
 },body:'not a JSON request'});
 assert.equal((await gateway.handle(badJson)).status,403);
 assert.equal(authorized,0);
 assert.equal(called,0);
 // Public OAuth resource metadata is not task data and never authorizes a caller.
 const metadata=await gateway.handle(new Request('https://fixture.example/.well-known/oauth-protected-resource/mcp',{
  headers:{origin:'https://untrusted.example'}
 }));
 assert.equal(metadata.status,200);
 assert.equal(authorized,0);
});

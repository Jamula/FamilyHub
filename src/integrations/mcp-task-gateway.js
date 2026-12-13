// Unmounted MCP integration boundary. All storage and current-member checks are
// supplied by a trusted host; never use client-provided identity or room claims.
// A real deployment additionally needs an OAuth issuer, secure runtime config,
// durable task store and independently reviewed rollout.
const prefix='io.modelcontextprotocol/';
const protocol='2026-07-28';
const info={name:'family-task-gateway',version:'0.1.0'};
const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const exact=(x,keys)=>object(x)&&Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k));
const requestId=/^[A-Za-z0-9_-]{1,64}$/;
const methods={
 task_read:{scope:'tasks:read',keys:['taskId'],readOnly:true},
 task_propose:{scope:'tasks:write',keys:['taskId','requestId','expectedVersion','result'],readOnly:false}
};
const schema=properties=>({type:'object',properties,required:Object.keys(properties),additionalProperties:false});
const textSchema=maxLength=>({type:'string',minLength:1,maxLength,pattern:'\\S'});
const sourceUrlSchema={
 type:'string',minLength:1,maxLength:1000,
 pattern:'^https:///*[^/?#\\u0000-\\u0020\\\\]+(?:[/?#][^\\u0000-\\u0020\\\\]*)?(?![\\s\\S])',
 not:{pattern:'^https:///*(?:[^/?#@:]+(?::[^/?#@]*)?|:[^/?#@]+)@'},
 description:'Absolute HTTPS URL with a nonempty host, no username or password, and no ASCII control characters, spaces or backslashes. The server additionally uses WHATWG URL parsing to validate the host and port and reject any parsed credentials. Unicode paths and percent text are accepted without canonicalization; matching this schema alone does not establish a valid or accessible source.'
};
const proposalSchema=schema({
 summary:textSchema(1000),
 sourceReferences:{type:'array',minItems:1,maxItems:5,items:schema({url:sourceUrlSchema,title:textSchema(140)})},
 uncertainties:{type:'array',maxItems:5,items:textSchema(200)}
});
const text=(value,max)=>typeof value==='string'&&[...value].length<=max&&value.trim().length>0;
function validSourceReference(reference){
 if(!exact(reference,['url','title'])||!text(reference.title,140)||!text(reference.url,1000)||!reference.url.startsWith('https://')||/[\u0000-\u0020\\]/.test(reference.url))return false;
 // Syntax only: the trusted backend must establish source suitability/access.
 try{const url=new URL(reference.url);return url.protocol==='https:'&&!url.username&&!url.password;}catch{return false;}
}
function validProposal(value){
 return exact(value,['summary','sourceReferences','uncertainties'])&&text(value.summary,1000)&&
  Array.isArray(value.sourceReferences)&&value.sourceReferences.length>=1&&value.sourceReferences.length<=5&&value.sourceReferences.every(validSourceReference)&&
  Array.isArray(value.uncertainties)&&value.uncertainties.length<=5&&value.uncertainties.every(note=>text(note,200));
}
const tools=[
 {name:'task_read',description:'Read an assigned task permitted for the authenticated member.',inputSchema:schema({taskId:{type:'string',pattern:'^[A-Za-z0-9_-]{1,64}$'}}),annotations:{readOnlyHint:true,destructiveHint:false}},
 {name:'task_propose',description:'Save a sourced draft for an assigned task; does not approve or send an external action. Source access must be verified by the host.',inputSchema:schema({taskId:{type:'string',pattern:'^[A-Za-z0-9_-]{1,64}$'},requestId:{type:'string',pattern:'^[A-Za-z0-9_-]{1,64}$'},expectedVersion:{type:'integer',minimum:0},result:proposalSchema}),annotations:{readOnlyHint:false,destructiveHint:false}}
];
const result=value=>({resultType:'complete',_meta:{[prefix+'serverInfo']:info},...value});
const json=(payload,status=200,headers={})=>Response.json(payload,{status,headers:{'cache-control':'no-store',...headers}});
const error=(id,code,message,status=400)=>json({jsonrpc:'2.0',id,error:{code,message}},status);
async function boundedBody(request){
 if(!request.body)throw Error('missing body');
 const reader=request.body.getReader();let size=0;const chunks=[];
 try{
  for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;
   if(size>8192){void reader.cancel().catch(()=>{});throw Error('too large');}chunks.push(value);}
 }finally{reader.releaseLock();}
 const bytes=new Uint8Array(size);let pos=0;for(const c of chunks){bytes.set(c,pos);pos+=c.byteLength;}
 return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
}
function headerMatches(header,name){
 if(header===name)return true;
 const encoded=btoa(String.fromCharCode(...new TextEncoder().encode(name)));
 return header===`=?base64?${encoded}?=`;
}
export function createMcpTaskGateway({resource,boundary,backend}={}){
 let url;try{url=new URL(resource);}catch{throw Error('Invalid MCP gateway configuration');}
 if(url.protocol!=='https:'||url.username||url.password||url.pathname!=='/mcp'||url.href!==resource||url.search||url.hash||
    !boundary||typeof boundary.metadata!=='function'||typeof boundary.authorize!=='function'||
    !backend||typeof backend.read!=='function'||(backend.propose!==undefined&&typeof backend.propose!=='function'))throw Error('Invalid MCP gateway configuration');
 const metadata=url.origin+'/.well-known/oauth-protected-resource/mcp';
 const writable=typeof backend.propose==='function';
 return Object.freeze({async handle(request){
  if(request.url===metadata&&request.method==='GET')return boundary.metadata();
  if(request.url!==resource)return error(null,-32600,'Not found',404);
  if(request.method!=='POST')return error(null,-32600,'Method not allowed',405);
  // Native clients may omit Origin. Browser requests must originate from this
  // exact resource origin; reject before consuming a body or invoking auth.
  const origin=request.headers.get('origin');
  if(origin!==null&&origin!==url.origin)return error(null,-32600,'Origin rejected',403);
  if(!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers.get('content-type')||''))return error(null,-32600,'JSON required',415);
  let rpc;try{rpc=await boundedBody(request);}catch{return error(null,-32700,'Invalid or oversized JSON',400);}
  if(!object(rpc)||rpc.jsonrpc!=='2.0'||typeof rpc.method!=='string'||!Object.hasOwn(rpc,'id')||
     !(typeof rpc.id==='string'||Number.isSafeInteger(rpc.id))||!object(rpc.params))return error(null,-32600,'Invalid request');
  const id=rpc.id,meta=rpc.params._meta;
  if(!object(meta)||meta[prefix+'protocolVersion']!==protocol||!object(meta[prefix+'clientCapabilities'])||
     request.headers.get('mcp-protocol-version')!==protocol||request.headers.get('mcp-method')!==rpc.method)return error(id,-32602,'Invalid metadata');
  const discovery=rpc.method==='server/discover'||rpc.method==='tools/list';
  let spec;
  if(discovery){if(!exact(rpc.params,['_meta']))return error(id,-32602,'Invalid parameters');spec={scope:'tasks:read'};}
  else{
   if(rpc.method!=='tools/call'||!exact(rpc.params,['_meta','name','arguments'])||typeof rpc.params.name!=='string'||
      !Object.hasOwn(methods,rpc.params.name)||(!writable&&rpc.params.name==='task_propose')||!headerMatches(request.headers.get('mcp-name'),rpc.params.name))return error(id,-32602,'Invalid tool');
   spec=methods[rpc.params.name];const args=rpc.params.arguments;
   if(!exact(args,spec.keys)||typeof args.taskId!=='string'||!requestId.test(args.taskId)||
      (spec.scope==='tasks:write'&&(!requestId.test(args.requestId||'')||typeof args.requestId!=='string'||
       !Number.isSafeInteger(args.expectedVersion)||args.expectedVersion<0||!validProposal(args.result))))return error(id,-32602,'Invalid arguments');
  }
  let authorization;try{authorization=await boundary.authorize(request,spec.scope);}catch{return error(id,-32603,'Authorization unavailable',503);}
  if(authorization?.response)return authorization.response;
  if(!authorization?.member||typeof authorization.member.id!=='string'||!['owner','parent','child'].includes(authorization.member.role)||authorization.scope!==spec.scope)return error(id,-32603,'Authorization unavailable',503);
  if(rpc.method==='server/discover')return json({jsonrpc:'2.0',id,result:result({supportedVersions:[protocol],capabilities:{tools:{}},instructions:'Task proposals require separate approval for external actions.'})});
  if(rpc.method==='tools/list')return json({jsonrpc:'2.0',id,result:result({tools:writable?tools:tools.filter(tool=>tool.name==='task_read')})});
  try{
   // Backend must perform current per-task audience checks and atomic replay/
   // version handling; verified identity is passed separately from arguments.
   const value=await (spec.scope==='tasks:read'?backend.read(authorization.member,rpc.params.arguments):backend.propose(authorization.member,rpc.params.arguments));
   if(!object(value))throw Error('invalid backend response');
   return json({jsonrpc:'2.0',id,result:result({content:[{type:'text',text:JSON.stringify(value)}],structuredContent:value,isError:value.ok!==true})});
  }catch{return error(id,-32603,'Task operation unavailable',503);}
 }});
}

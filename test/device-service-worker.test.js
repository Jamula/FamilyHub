import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
const source=await readFile(new URL('../public/sw.js',import.meta.url),'utf8');
const options={filename:fileURLToPath(new URL('../public/sw.js',import.meta.url))};
test('service worker ignores unexpected push data and preserves generic notification presentation',async()=>{
 const handlers={},shown=[];
 vm.runInNewContext(source,{self:{addEventListener:(name,fn)=>handlers[name]=fn,registration:{async showNotification(...args){shown.push(args);}}}},options);
 for(const data of [undefined,{json(){throw Error('Payload must not be read');},text(){throw Error('Payload must not be read');}}]){
  let pending;handlers.push({data,waitUntil(p){pending=p;}});await pending;
 }
 assert.deepEqual(JSON.parse(JSON.stringify(shown)),Array.from({length:2},()=>['Family Hub',{body:'There is a new update in your hub. Sign in to view it.',tag:'family-hub-update',renotify:false,data:{url:'/'}}]));
});
test('notification click focuses a same-origin window or opens the hub root',async()=>{
 for(const sameOrigin of [false,true]){
  const handlers={},opened=[];let closed=0,focused=0,pending;
  const clients={async matchAll(options){assert.deepEqual(JSON.parse(JSON.stringify(options)),{type:'window',includeUncontrolled:true});return [{url:'https://other.test/',async focus(){assert.fail('Must not focus another origin');}},...(sameOrigin?[{url:'https://hub.test/chat',async focus(){focused++;}}]:[])];},async openWindow(url){opened.push(url);}};
  vm.runInNewContext(source,{self:{addEventListener:(name,fn)=>handlers[name]=fn,location:{origin:'https://hub.test'}},clients,URL},options);
  handlers.notificationclick({notification:{close(){closed++;}},waitUntil(p){pending=p;}});await pending;assert.equal(closed,1);assert.equal(focused,sameOrigin?1:0);assert.deepEqual(opened,sameOrigin?[]:['/']);
 }
});

import {DatabaseSync} from 'node:sqlite';
import {readFileSync,readdirSync} from 'node:fs';
import {people} from '../src/policy.js';
export const now=Date.UTC(2026,11,12,20);
export const owner={...people.cyrus,signInEmail:'parking-owner@synthetic.test'};
export const catalog={
 zones:[{code:'50123',label:'Synthetic lot',region:'US',currency:'USD',maxStayMinutes:180,allowExtend:true},
  {code:'50124',label:'No extension',region:'US',currency:'USD',maxStayMinutes:60,allowExtend:false}],
 vehicles:[{id:'sedan',label:'Synthetic sedan',plateHint:'***1234'}]
};
export const selection=()=>({zoneCode:'50123',vehicleId:'sedan',durationMinutes:60,zoneVerifiedByUser:true,vehicleVerifiedByUser:true});
export const report=()=>({...selection(),id:crypto.randomUUID(),key:crypto.randomUUID(),startedAt:new Date(now).toISOString(),expiresAt:new Date(now+3600000).toISOString(),totalCostCents:450,currency:'USD',paymentConfirmed:true,confirmRoomVisibility:true});
export function fixture(t,{parking=true}={}){
 const sql=new DatabaseSync(':memory:');t.after(()=>sql.close());
 sql.exec('PRAGMA foreign_keys=ON');
 for(const name of readdirSync(new URL('../migrations/',import.meta.url)).sort()){
  if(parking||name!=='0010_parking.sql')sql.exec(readFileSync(new URL('../migrations/'+name,import.meta.url),'utf8'));
 }
 let failAt=-1,loseResponse=false;
 const queries=[];
 function adapter({afterFirst,afterAll,beforeBatch}={}){
  return {prepare(query){
   queries.push(query);
   const statement=args=>({query,args,bind:(...next)=>statement(next),
    async first(){const row=sql.prepare(query).get(...args)??null;await afterFirst?.({query,args,row});return row;},
    async all(){const results=sql.prepare(query).all(...args);await afterAll?.({query,args,results});return {results};},
    async run(){return sql.prepare(query).run(...args);}});
   return statement([]);
  },async batch(statements){
   await beforeBatch?.(statements);
   await new Promise(resolve=>setImmediate(resolve));
   sql.exec('BEGIN IMMEDIATE');
   try{
    for(const [index,s] of statements.entries()){
     if(index===failAt)throw Error('synthetic storage failure');
     sql.prepare(s.query).run(...s.args);
    }
    sql.exec('COMMIT');
   }catch(error){sql.exec('ROLLBACK');throw error;}
   if(loseResponse){loseResponse=false;throw Error('synthetic lost response after commit');}
   return [];
  }};
 }
 const env={DB:adapter(),PARKING_ENABLED:'true',PARKING_CATALOG:JSON.stringify(catalog)};
 return {sql,env,adapter,queries,failAt(index){failAt=index;},loseResponse(){loseResponse=true;},
  count(table){return sql.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;},
  rows(table){return sql.prepare(`SELECT * FROM ${table}`).all().map(row=>({...row}));}};
}
export function request(path='',body,options={}){
 return new Request('https://hub.synthetic.test/api/parking'+path,{
  method:body===undefined?'GET':'POST',
  headers:{origin:'https://hub.synthetic.test','content-type':'application/json',...options.headers},
  ...(body===undefined?{}:{body:JSON.stringify(body)}),...options
 });
}

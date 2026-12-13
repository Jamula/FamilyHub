const retentionMs=30*86400000;
const noticeIds="SELECT 'reminder:'||id FROM parking_reminders WHERE session=?";
export function sessionView(row,now=Date.now()){
 return {id:row.id,vehicleId:row.vehicle,zoneCode:row.zone,region:row.region,startedAt:row.started,expiresAt:row.expires,totalCostCents:row.amount,currency:row.currency,revision:row.revision,status:row.state==='cancelled'?'cancelled':row.expires<=now?'expired':'active',source:'user_reported'};
}
export async function parkingReplay(DB,owner,key,digest){
 const row=await DB.prepare('SELECT digest,result FROM parking_requests WHERE owner=? AND key=?').bind(owner,key).first();
 if(!row)return null;
 return row.digest===digest?{ok:true,replayed:true,session:JSON.parse(row.result)}:{ok:false,error:'Request key already used for different details. Recover the original request.',status:409};
}
export async function listParking(DB,owner,now){
 const rows=await DB.prepare('SELECT * FROM parking_sessions WHERE owner=? ORDER BY updated DESC,id LIMIT 100').bind(owner).all();
 return rows.results.map(row=>sessionView(row,now));
}
export async function saveParking(DB,{owner,key,digest,action,id,revision,vehicleId,zoneCode,region,startedAt,expiresAt,totalCostCents,currency,now}){
 const previous=await parkingReplay(DB,owner,key,digest);
 if(previous)return previous;
 const existing=action==='record'?null:await DB.prepare('SELECT * FROM parking_sessions WHERE id=? AND owner=?').bind(id,owner).first();
 if(action!=='record'&&(!existing||existing.revision!==revision||existing.state!=='active'||action==='extend'&&existing.expires<=now)){
  return await parkingReplay(DB,owner,key,digest)??{ok:false,status:409,error:'Session changed, expired, or unavailable. Refresh before deciding.'};
 }
 if(action==='extend'&&(existing.vehicle!==vehicleId||existing.zone!==zoneCode||existing.region!==region||existing.started!==startedAt||existing.currency!==currency||expiresAt<=existing.expires||totalCostCents<existing.amount)){
  return await parkingReplay(DB,owner,key,digest)??{ok:false,status:409,error:'An extension must preserve the session and advance its expiry and cumulative paid total.'};
 }
 const next=action==='cancel'?{...existing,state:'cancelled',revision:revision+1,updated:now}:
  {id,owner,vehicle:vehicleId,zone:zoneCode,region,started:startedAt,expires:expiresAt,amount:totalCostCents,currency,state:'active',revision:action==='record'?1:revision+1,updated:now};
 const result=sessionView(next,now),execution=crypto.randomUUID();
 const statement=(q,...args)=>DB.prepare(q).bind(...args);
 // Only the transaction that inserts this execution token may mutate the session.
 const guard='EXISTS(SELECT 1 FROM parking_requests WHERE owner=? AND key=? AND execution=?)';
 const guardArgs=[owner,key,execution];
 const eligible=action==='record'?
  "NOT EXISTS(SELECT 1 FROM parking_sessions WHERE id=? OR (owner=? AND vehicle=? AND state='active' AND expires>?)) AND (SELECT count(*) FROM parking_sessions WHERE owner=?)<100":
  "EXISTS(SELECT 1 FROM parking_sessions WHERE id=? AND owner=? AND revision=? AND state='active'"+(action==='extend'?" AND expires>?) AND NOT EXISTS(SELECT 1 FROM parking_sessions WHERE id<>? AND owner=? AND vehicle=? AND state='active' AND expires>?)":')');
 const eligibleArgs=action==='record'?[id,owner,vehicleId,now,owner]:[id,owner,revision,...(action==='extend'?[now,id,owner,vehicleId,now]:[])];
 const statements=[statement(`INSERT OR IGNORE INTO parking_requests(owner,key,digest,execution,session,result,created) SELECT ?,?,?,?,?,?,? WHERE ${eligible}`,owner,key,digest,execution,id,JSON.stringify(result),now,...eligibleArgs)];
 if(action==='record'){
  statements.push(statement(`INSERT INTO parking_sessions(id,owner,vehicle,zone,region,started,expires,amount,currency,state,revision,updated) SELECT ?,?,?,?,?,?,?,?,?,?,?,? WHERE ${guard}`,next.id,next.owner,next.vehicle,next.zone,next.region,next.started,next.expires,next.amount,next.currency,next.state,next.revision,next.updated,...guardArgs));
 }else{
  statements.push(statement(`UPDATE parking_sessions SET expires=?,amount=?,state=?,revision=?,updated=? WHERE id=? AND owner=? AND revision=? AND ${guard}`,next.expires,next.amount,next.state,next.revision,now,id,owner,revision,...guardArgs));
  statements.push(statement(`UPDATE parking_reminders SET state='cancelled' WHERE session=? AND state='pending' AND ${guard}`,id,...guardArgs));
  statements.push(statement(`DELETE FROM push_deliveries WHERE notice IN (${noticeIds}) AND ${guard}`,id,...guardArgs));
  statements.push(statement(`DELETE FROM notifications WHERE id IN (${noticeIds}) AND ${guard}`,id,...guardArgs));
 }
 if(action!=='cancel')for(const lead of [15,5]){
  const due=expiresAt-lead*60000;
  if(due>now)statements.push(statement(`INSERT INTO parking_reminders(id,session,revision,due,state) SELECT ?,?,?,?,'pending' WHERE ${guard}`,`parking:${id}:${next.revision}:${lead}`,id,next.revision,due,...guardArgs));
 }
 await DB.batch(statements);
 const saved=await DB.prepare('SELECT digest,result,execution FROM parking_requests WHERE owner=? AND key=?').bind(owner,key).first();
 if(saved)return saved.digest===digest?{ok:true,replayed:saved.execution!==execution,session:JSON.parse(saved.result)}:{ok:false,status:409,error:'Request key already used for different details. Recover the original request.'};
 return {ok:false,status:409,error:'Session changed, vehicle already has active parking, or the 100-session limit was reached. Refresh before deciding.'};
}
export async function deliverParking(env,now){
 if(env.PARKING_ENABLED!=='true')return;
 const DB=env.DB;
 await DB.batch([
  DB.prepare("INSERT OR IGNORE INTO notifications(id,room,content) SELECT 'reminder:'||r.id,'parents','User-reported PayByPhone parking expiry: '||strftime('%Y-%m-%dT%H:%M:%SZ',s.expires/1000,'unixepoch')||'. Check PayByPhone for the actual session status.' FROM parking_reminders r JOIN parking_sessions s ON s.id=r.session AND s.revision=r.revision WHERE r.state='pending' AND r.due<=? AND s.state='active' AND s.expires>?").bind(now,now),
  DB.prepare("UPDATE parking_reminders SET state=CASE WHEN EXISTS(SELECT 1 FROM notifications n WHERE n.id='reminder:'||parking_reminders.id) THEN 'delivered' ELSE 'cancelled' END WHERE state='pending' AND due<=?").bind(now),
  DB.prepare("DELETE FROM push_deliveries WHERE notice IN (SELECT 'reminder:'||r.id FROM parking_reminders r JOIN parking_sessions s ON s.id=r.session WHERE s.expires<=? OR s.state='cancelled' OR s.revision<>r.revision)").bind(now),
  DB.prepare("DELETE FROM notifications WHERE id IN (SELECT 'reminder:'||r.id FROM parking_reminders r JOIN parking_sessions s ON s.id=r.session WHERE s.expires<=? OR s.state='cancelled' OR s.revision<>r.revision)").bind(now)
 ]);
 await cleanupParking(DB,now);
}
export async function cleanupParking(DB,now){
 const expired="SELECT id FROM parking_sessions WHERE (CASE WHEN state='cancelled' THEN updated ELSE expires END)<? ORDER BY updated,id LIMIT 100";
 const cutoff=now-retentionMs;
 const linked=`SELECT 'reminder:'||id FROM parking_reminders WHERE session IN (${expired})`;
 await DB.batch([
  DB.prepare(`DELETE FROM push_deliveries WHERE notice IN (${linked})`).bind(cutoff),
  DB.prepare(`DELETE FROM notifications WHERE id IN (${linked})`).bind(cutoff),
  DB.prepare(`DELETE FROM parking_reminders WHERE session IN (${expired})`).bind(cutoff),
  DB.prepare(`DELETE FROM parking_requests WHERE session IN (${expired})`).bind(cutoff),
  DB.prepare(`DELETE FROM parking_sessions WHERE id IN (${expired})`).bind(cutoff)
 ]);
}

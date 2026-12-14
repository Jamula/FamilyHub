import {seal, open} from '../vault.js';
import {BenefitsError, emptyState, identifier} from './composition.js';

function assertResult(result) {
 if (!result || result.success !== true || !Number.isInteger(result.meta?.changes)) throw new BenefitsError('benefits_storage_unavailable', 503);
 return result.meta.changes;
}
export async function digest(value) {
 const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)));
 return Array.from(new Uint8Array(bytes), x => x.toString(16).padStart(2, '0')).join('');
}
export function createBenefitsStore(env) {
 const db = env.DB;
 const aad = (owner, version) => `benefits:state:${owner}:${version}`;
 return {
  async load(owner) {
   identifier(owner);
   const row = await db.prepare('SELECT version,ciphertext FROM benefits_state WHERE owner_id=?').bind(owner).first();
   return row ? {version: row.version, state: await open(env, row.ciphertext, aad(owner, row.version))} : {version: 0, state: emptyState()};
  },
  async receipt(owner, requestId) {
   const row = await db.prepare('SELECT ciphertext FROM benefits_requests WHERE owner_id=? AND request_id=?').bind(owner, requestId).first();
   return row ? open(env, row.ciphertext, `benefits:request:${owner}:${requestId}`) : null;
  },
  async save(owner, expectedVersion, state, requestId, fingerprint) {
   const existing = await this.receipt(owner, requestId);
   if (existing) {
    if (existing.fingerprint !== fingerprint) throw new BenefitsError('request_conflict', 409);
    return {version: existing.version, replayed: true};
   }
   const nextVersion = expectedVersion + 1;
   const encrypted = await seal(env, state, aad(owner, nextVersion));
   const initial = await seal(env, emptyState(), aad(owner, 0));
   const receipt = await seal(env, {fingerprint, version: nextVersion}, `benefits:request:${owner}:${requestId}`);
   const results = await db.batch([
    db.prepare('INSERT OR IGNORE INTO benefits_state(owner_id,version,ciphertext) VALUES(?,0,?)').bind(owner, initial),
    db.prepare(`UPDATE benefits_state SET version=?,ciphertext=?,last_request=?,reminders_enabled=?
     WHERE owner_id=? AND version=? AND NOT EXISTS(SELECT 1 FROM benefits_requests WHERE owner_id=? AND request_id=?)`).bind(nextVersion, encrypted, requestId, state.settings.enabled ? 1 : 0, owner, expectedVersion, owner, requestId),
    db.prepare(`INSERT OR IGNORE INTO benefits_requests(owner_id,request_id,ciphertext)
     SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM benefits_state WHERE owner_id=? AND version=? AND last_request=?)`).bind(owner, requestId, receipt, owner, nextVersion, requestId)
   ]);
   for (const result of results) assertResult(result);
   const saved = await this.receipt(owner, requestId);
   if (saved?.fingerprint !== fingerprint) throw new BenefitsError('version_conflict', 409);
   return {version: saved.version, replayed: assertResult(results[1]) === 0};
  },
  async reminderOwners() {
   const result = await db.prepare('SELECT owner_id FROM benefits_state WHERE reminders_enabled=1').all();
   if (result.success !== true || !Array.isArray(result.results)) throw new BenefitsError('benefits_storage_unavailable', 503);
   return result.results.map(row => row.owner_id);
  },
  async addNotice(owner, version, noticeId, nowIso) {
   const result = await db.prepare(`INSERT OR IGNORE INTO benefits_notices(owner_id,notice_id,created)
    SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM benefits_state WHERE owner_id=? AND version=? AND reminders_enabled=1)`).bind(owner, noticeId, nowIso, owner, version).run();
   return assertResult(result) === 1;
  },
  async notices(owner) {
   const result = await db.prepare('SELECT notice_id,created,acknowledged FROM benefits_notices WHERE owner_id=? ORDER BY acknowledged ASC,created DESC,notice_id ASC LIMIT 100').bind(owner).all();
   if (result.success !== true || !Array.isArray(result.results)) throw new BenefitsError('benefits_storage_unavailable', 503);
   return result.results.map(row => ({id: row.notice_id, created: row.created, acknowledged: row.acknowledged === 1, message: 'A private benefits review is ready. Check existing plans; no purchase is necessary.'}));
  },
  async acknowledge(owner, noticeId) {
   assertResult(await db.prepare('UPDATE benefits_notices SET acknowledged=1 WHERE owner_id=? AND notice_id=?').bind(owner, noticeId).run());
  }
 };
}

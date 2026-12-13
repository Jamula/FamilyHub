import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {emptyState} from '../src/benefits/composition.js';
import {createBenefitsStore} from '../src/benefits/storage.js';
import {fixture, wrapDatabase, OWNER} from './benefits-fixtures.js';

test('additive migration resumes partial application and is repeatable without replacing existing state', t => {
 const {db} = fixture(t);
 db.exec("INSERT INTO benefits_state(owner_id,version,ciphertext) VALUES('synthetic-owner',3,'synthetic-ciphertext'); DROP TABLE benefits_requests; DROP TABLE benefits_notices;");
 const migration = readFileSync(new URL('../migrations/0010_benefits.sql', import.meta.url), 'utf8');
 db.exec(migration); db.exec(migration);
 assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'benefits_%' ORDER BY name").all().map(row => row.name), ['benefits_notices', 'benefits_requests', 'benefits_state']);
 assert.equal(db.prepare('SELECT version FROM benefits_state').get().version, 3);
 assert.equal(db.prepare('SELECT ciphertext FROM benefits_state').get().ciphertext, 'synthetic-ciphertext');
});
test('private state and request receipts are encrypted, owner/version bound, and survive another connection', async t => {
 const {db, connect, env, store} = fixture(t);
 assert.equal((await store.load(OWNER.id)).version, 0);
 const state = {...emptyState(), secretMarker: 'synthetic-financial-label'};
 assert.deepEqual(await store.save(OWNER.id, 0, state, 'request-one', 'synthetic-digest'), {version: 1, replayed: false});
 const secondDb = connect();
 const second = createBenefitsStore({...env, DB: wrapDatabase(secondDb)});
 assert.equal((await second.load(OWNER.id)).state.secretMarker, 'synthetic-financial-label');
 assert.equal((await second.load('another-owner')).version, 0);
 const row = db.prepare('SELECT * FROM benefits_state').get();
 assert.doesNotMatch(row.ciphertext, /synthetic-financial-label/);
 assert.doesNotMatch(db.prepare('SELECT ciphertext FROM benefits_requests').get().ciphertext, /synthetic-digest/);
 assert.equal((await second.save(OWNER.id, 0, state, 'request-one', 'synthetic-digest')).replayed, true);
 await assert.rejects(second.save(OWNER.id, 1, state, 'request-one', 'different-digest'), /request_conflict/);
 await assert.rejects(second.save(OWNER.id, 0, state, 'request-two', 'other-digest'), /version_conflict/);
 assert.equal((await second.load(OWNER.id)).version, 1);
 db.prepare('UPDATE benefits_state SET version=2 WHERE owner_id=?').run(OWNER.id);
 await assert.rejects(store.load(OWNER.id));
});
test('optimistic concurrency has one winner and failed receipt insertion rolls back the state change', async t => {
 const {db, env, store} = fixture(t);
 const second = createBenefitsStore(env);
 // Both services prepare encryption concurrently; serialize actual SQLite transactions as D1 does.
 const results = await Promise.allSettled([
  store.save(OWNER.id, 0, emptyState(), 'request-one', 'first'),
  second.save(OWNER.id, 0, emptyState(), 'request-two', 'second')
 ]);
 assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
 assert.equal(db.prepare('SELECT count(*) AS n FROM benefits_requests').get().n, 1);
 const before = (await store.load(OWNER.id)).version;
 db.exec("CREATE TRIGGER fail_request BEFORE INSERT ON benefits_requests BEGIN SELECT RAISE(ABORT,'synthetic storage fault'); END;");
 await assert.rejects(store.save(OWNER.id, before, {...emptyState(), profile: {synthetic: true}}, 'request-fault', 'fault'));
 assert.equal((await store.load(OWNER.id)).version, before);
});
test('private notice insertion rechecks opt-in and snapshot version atomically and never exposes financial text', async t => {
 const {env, store} = fixture(t);
 const state = emptyState(); state.settings.enabled = true;
 await store.save(OWNER.id, 0, state, 'settings-one', 'settings');
 assert.deepEqual(await store.reminderOwners(), [OWNER.id]);
 assert.equal(await store.addNotice(OWNER.id, 0, 'old-version', '2026-12-28T00:00:00Z'), false);
 assert.equal(await store.addNotice(OWNER.id, 1, 'notice-one', '2026-12-28T00:00:00Z'), true);
 const second = createBenefitsStore(env);
 assert.equal(await second.addNotice(OWNER.id, 1, 'notice-one', '2026-12-28T00:00:00Z'), false);
 let notices = await store.notices(OWNER.id);
 assert.equal(notices.length, 1); assert.match(notices[0].message, /no purchase/i); assert.equal(notices[0].acknowledged, false);
 assert.deepEqual(await store.notices('another-owner'), []);
 await store.acknowledge('another-owner', 'notice-one');
 assert.equal((await store.notices(OWNER.id))[0].acknowledged, false);
 await store.acknowledge(OWNER.id, 'notice-one');
 assert.equal((await store.notices(OWNER.id))[0].acknowledged, true);
 state.settings.enabled = false;
 await store.save(OWNER.id, 1, state, 'settings-two', 'off');
 assert.deepEqual(await store.reminderOwners(), []);
 assert.equal(await store.addNotice(OWNER.id, 2, 'after-revoke', '2026-12-28T00:00:00Z'), false);
});
test('unavailable vault, missing schema, and malformed D1 responses fail closed', async t => {
 const {env, store} = fixture(t);
 await assert.rejects(createBenefitsStore({...env, GOOGLE_VAULT_KEY: ''}).save(OWNER.id, 0, emptyState(), 'request', 'fp'), /Vault not configured/);
 const db = new DatabaseSync(':memory:'); t.after(() => db.close());
 await assert.rejects(createBenefitsStore({...env, DB: wrapDatabase(db)}).load(OWNER.id));
 const malformed = createBenefitsStore({...env, DB: {prepare() { return {bind() { return {run: async () => ({success: true}), all: async () => ({success: true})}; }, all: async () => ({success: true})}; }}});
 await assert.rejects(malformed.addNotice(OWNER.id, 0, 'notice', 'now'), /storage_unavailable/);
 await assert.rejects(malformed.reminderOwners(), /storage_unavailable/);
 await assert.rejects(malformed.notices(OWNER.id), /storage_unavailable/);
 await assert.rejects(store.load('../owner'), /invalid_identifier/);
});

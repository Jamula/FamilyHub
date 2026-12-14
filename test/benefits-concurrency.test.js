import test from 'node:test';
import assert from 'node:assert/strict';
import {Worker} from 'node:worker_threads';
import {fixture, OWNER} from './benefits-fixtures.js';

test('separate Worker-like processes racing an initial save have one durable winner', {timeout: 20000}, async t => {
 const workers = [];
 t.after(async () => { await Promise.all(workers.map(worker => worker.terminate())); });
 const {path, db} = fixture(t);
 const gate = new Int32Array(new SharedArrayBuffer(4));
 const storageUrl = new URL('../src/benefits/storage.js', import.meta.url).href;
 const compositionUrl = new URL('../src/benefits/composition.js', import.meta.url).href;
 const fixturesUrl = new URL('./benefits-fixtures.js', import.meta.url).href;
 const code = `import {parentPort,workerData} from 'node:worker_threads';
 import {DatabaseSync} from 'node:sqlite';
 import {createBenefitsStore} from ${JSON.stringify(storageUrl)};
 import {emptyState} from ${JSON.stringify(compositionUrl)};
 import {wrapDatabase} from ${JSON.stringify(fixturesUrl)};
 const db=new DatabaseSync(workerData.path);db.exec('PRAGMA busy_timeout=5000');
 const store=createBenefitsStore({DB:wrapDatabase(db),GOOGLE_VAULT_KEY:btoa('x'.repeat(32))});
 parentPort.postMessage('ready');Atomics.wait(new Int32Array(workerData.gate),0,0);
 let result;try{result=await store.save(workerData.owner,0,emptyState(),workerData.id,workerData.id);}
 catch(error){result={code:error.code};}finally{db.close();}
 parentPort.postMessage(result);`;
 workers.push(...['first', 'second'].map(id => new Worker(code, {eval: true, workerData: {path, owner: OWNER.id, id, gate: gate.buffer}})));
 const exits = workers.map(worker => new Promise(resolve => worker.once('exit', resolve)));
 let ready = 0;
 const outcomes = workers.map(worker => new Promise((resolve, reject) => {
  worker.on('error', reject);
  worker.on('message', value => {
   if (value === 'ready') { if (++ready === 2) { Atomics.store(gate, 0, 1); Atomics.notify(gate, 0, 2); } }
   else resolve(value);
  });
 }));
 const results = await Promise.all(outcomes);
 await Promise.all(exits);
 assert.equal(results.filter(result => result.version === 1).length, 1);
 assert.equal(results.filter(result => result.code === 'version_conflict').length, 1);
 assert.equal(db.prepare('SELECT version FROM benefits_state').get().version, 1);
 assert.equal(db.prepare('SELECT count(*) AS n FROM benefits_requests').get().n, 1);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {CommandFailure} from '../scripts/ci-phase.mjs';
import {executeContinuousIntegration, runContinuousIntegration} from '../scripts/ci.mjs';

const pin = process.versions.node;
const workflow = 'jobs:\n  validate:\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version-file: .nvmrc\n';
function files(overrides = {}) {
 const base = {
  'package.json': JSON.stringify({version: '0.1.0', engines: {node: `>=${pin} <27`}}),
  'package-lock.json': JSON.stringify({version: '0.1.0', packages: {'': {version: '0.1.0', engines: {node: `>=${pin} <27`}}}}),
  'VERSION': '0.1.0\n',
  '.nvmrc': pin + '\n',
  '.github/workflows/validate.yml': workflow,
  'wrangler.jsonc': JSON.stringify({
   name: 'jamula-family-coordinator', workers_dev: true, preview_urls: false,
   assets: {run_worker_first: true}, keep_vars: true,
   d1_databases: [{database_id: 'd5437b6e-54ca-44b1-860d-e27c9064fb2b'}],
   vars: {ACCESS_TEAM_DOMAIN: 'https://synthetic.cloudflareaccess.com', ACCESS_AUD: 'a'.repeat(31)}
  })
 };
 return {...base, ...overrides};
}
function harness({env = {}, argv = ['node', 'scripts/ci.mjs'], contents = files(), listings = {src: ['worker.js', 'notes.txt'], public: ['app.js'], scripts: ['ci.mjs'], test: ['example.test.js']}} = {}) {
 const calls = [], phases = [], logs = [];
 const readFile = async path => {
  if (!Object.hasOwn(contents, path)) throw new Error('synthetic missing ' + path);
  return contents[path];
 };
 const readdir = async folder => listings[folder] ?? [];
 const run = (command, args) => { calls.push([command, args]); };
 const timed = async (name, fn) => { phases.push(name); return fn(); };
 const log = message => logs.push(message);
 return {calls, phases, logs, options: {readFile, readdir, run, timed, argv, env, execPath: 'node-test', log}};
}

test('validation runs syntax checks, tests, and the dry-run build without coverage unless requested', async () => {
 const plain = harness();
 const covered = harness({env: {GITHUB_ACTIONS: 'true'}, argv: ['node', 'scripts/ci.mjs', '--coverage']});
 await Promise.all([runContinuousIntegration(plain.options), runContinuousIntegration(covered.options)]);
 assert.deepEqual(plain.phases, ['syntax', 'tests', 'asset generation and dry-run build']);
 assert.deepEqual(plain.calls.filter(call => call[0] === 'npm'), [['npm', ['test']], ['npm', ['run', 'build']]]);
 assert.deepEqual(plain.calls.filter(call => call[1][0] === '--check').map(call => call[1][1]), ['src/worker.js', 'public/app.js', 'scripts/ci.mjs', 'test/example.test.js']);
 assert.equal(plain.logs.at(-1), 'Validation passed. No live deployment, Google call or database mutation was performed.');
 assert.deepEqual(covered.phases, ['syntax', 'tests and coverage', 'asset generation and dry-run build']);
 assert.deepEqual(covered.calls.filter(call => call[0] === 'npm'), [['npm', ['run', 'test:coverage']], ['npm', ['run', 'build']]]);
});

test('argv coverage flag selects the coverage command without GitHub Actions', async () => {
 const local = harness({argv: ['node', 'scripts/ci.mjs', '--coverage']});
 await runContinuousIntegration(local.options);
 assert.equal(local.phases[1], 'tests and coverage');
 assert.deepEqual(local.calls.find(call => call[0] === 'npm'), ['npm', ['run', 'test:coverage']]);
});

test('invalid configuration and missing inputs fail before any command', async () => {
 const renamed = harness({contents: files({'wrangler.jsonc': files()['wrangler.jsonc'].replace('jamula-family-coordinator', 'other-worker')})});
 await assert.rejects(() => runContinuousIntegration(renamed.options), /jamula-family-coordinator/);
 assert.equal(renamed.calls.length, 0);
 const broken = harness();
 broken.options.readFile = async () => { throw new Error('synthetic unreadable manifest'); };
 await assert.rejects(() => runContinuousIntegration(broken.options), /synthetic unreadable manifest/);
 assert.equal(broken.calls.length, 0);
});

test('command failures set the process exit code and unexpected faults propagate', async () => {
 const previous = process.exitCode;
 const errors = [];
 const original = console.error;
 console.error = message => errors.push(message);
 try {
  const failed = harness();
  failed.options.run = () => { throw new CommandFailure('npm', {status: 3, error: {code: 'ENOENT', message: 'synthetic spawn failure'}}); };
  await executeContinuousIntegration(failed.options);
  assert.equal(process.exitCode, 3);
  assert.match(errors.at(-1), /synthetic spawn failure/);
  const fault = harness();
  fault.options.run = () => { throw new Error('synthetic disk fault'); };
  await assert.rejects(() => executeContinuousIntegration(fault.options), /synthetic disk fault/);
 } finally {
  console.error = original;
  process.exitCode = previous;
 }
});

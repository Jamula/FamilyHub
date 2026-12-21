import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, writeFile, readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {buildAssets} from '../scripts/build-assets.mjs';

const checkoutAssetsUrl = new URL('../src/assets.js', import.meta.url);
const publicFiles = ['benefits.js', 'tasks.js', 'guide.html', 'feedback-capture.js', 'access-check.html', 'access-check.js', 'index.html', 'app.js', 'feedback.js', 'browser-errors.js', 'style.css', 'sw.js', 'manifest.webmanifest', 'icon.svg', 'benefits.html', 'private-benefits.js', 'benefits.css', 'parking.html', 'parking.js'];

function rootUrl(dir) {
 const suffix = dir.endsWith(path.sep) ? dir : dir + path.sep;
 return pathToFileURL(suffix);
}
async function fixture(marker) {
 const dir = await mkdtemp(path.join(tmpdir(), 'hub-assets-'));
 await writeFile(path.join(dir, 'package.json'), '{"type":"module"}\n');
 await mkdir(path.join(dir, 'src'), {recursive: true});
 await mkdir(path.join(dir, 'public'), {recursive: true});
 await mkdir(path.join(dir, 'node_modules', 'html2canvas', 'dist'), {recursive: true});
 await writeFile(path.join(dir, 'node_modules', 'html2canvas', 'dist', 'html2canvas.esm.js'), 'export default ' + JSON.stringify(marker + '-canvas'));
 await writeFile(path.join(dir, 'node_modules', 'html2canvas', 'LICENSE'), marker + '-license');
 for (const file of publicFiles) await writeFile(path.join(dir, 'public', file), marker + ':' + file);
 return dir;
}

test('importing the asset builder does not change the existing asset module', () => {
 const before = readFileSync(checkoutAssetsUrl);
 const builderUrl = new URL('../scripts/build-assets.mjs', import.meta.url).href;
 const imported = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(builderUrl)});`], {
  cwd: fileURLToPath(new URL('..', import.meta.url)),
  encoding: 'utf8',
  timeout: 20000
 });
 assert.ifError(imported.error);
 assert.equal(imported.status, 0, imported.stderr);
 assert.deepEqual(readFileSync(checkoutAssetsUrl), before);
});

test('asset generation copies vendor files and serves only declared public routes', async () => {
 const [left, right] = await Promise.all([fixture('left'), fixture('right')]);
 const checkoutBefore = readFileSync(checkoutAssetsUrl);
 await Promise.all([
  buildAssets({root: rootUrl(left), writeVersion: async () => 'left-version'}),
  buildAssets({root: rootUrl(right), writeVersion: async () => 'right-version'})
 ]);
 const leftModule = await import(pathToFileURL(path.join(left, 'src', 'assets.js')).href);
 const rightModule = await import(pathToFileURL(path.join(right, 'src', 'assets.js')).href);
 const benefits = leftModule.asset({url: 'http://hub.test/benefits.js'});
 assert.equal(benefits.headers.get('content-type'), 'text/javascript');
 assert.equal(await benefits.text(), 'left:benefits.js');
 assert.equal((await rightModule.asset({url: 'http://hub.test/benefits.js'}).text()), 'right:benefits.js');
 const license = leftModule.asset({url: 'http://hub.test/vendor/html2canvas-LICENSE.txt'});
 assert.equal(license.headers.get('content-type'), 'text/plain');
 assert.equal(await license.text(), 'left-license');
 const canvas = await leftModule.asset({url: 'http://hub.test/vendor/html2canvas.esm.js'}).text();
 assert.match(canvas, /left-canvas/);
 assert.equal(leftModule.asset({url: 'http://hub.test/missing'}).status, 404);
 assert.equal(await readFile(path.join(left, 'public', 'vendor', 'html2canvas-LICENSE.txt'), 'utf8'), 'left-license');
 assert.deepEqual(readFileSync(checkoutAssetsUrl), checkoutBefore);
});

test('copy and public-read failures reject before writing the asset module', async () => {
 const writes = [];
 await assert.rejects(() => buildAssets({
  writeVersion: async () => {},
  makeDir: async () => {},
  copy: async () => { throw new Error('synthetic copy failure'); },
  read: async () => 'unused',
  write: async () => writes.push('assets')
 }), /synthetic copy failure/);
 await assert.rejects(() => buildAssets({
  writeVersion: async () => {},
  makeDir: async () => {},
  copy: async () => {},
  read: async url => { if (String(url).includes('parking.js')) throw new Error('synthetic missing public file'); return 'body'; },
  write: async () => writes.push('assets')
 }), /synthetic missing public file/);
 assert.deepEqual(writes, []);
});

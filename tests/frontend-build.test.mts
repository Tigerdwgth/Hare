// The build that `npm test` shares between the browser tests: made once, never older than the sources, gone afterwards.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { SharedPage } from './helpers/frontend-build.mts';
import { stopChild } from './helpers/stop-child.mts';

function workspace(t: TestContext) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-build-test-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A small frontend that takes one file from outside its own directory, like the real one. */
function smallFrontend(t: TestContext, config = '') {
  const dir = workspace(t), root = path.join(dir, 'frontend');
  const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text); };
  write('frontend/index.html', '<script type="module" src="/src/main.js"></script>');
  write('frontend/src/main.js', "import { shared } from '../../lib/shared.js'; document.title = 'first ' + shared;");
  write('frontend/vite.config.js', config || 'export default {};');
  write('frontend/node_modules/.package-lock.json', '{}');
  write('lib/shared.js', "export const shared = 'outside one';");
  // What is saved in the millisecond a build starts counts as saved during it
  const save = async (file: string, text: string) => { write(file, text); await sleep(20); };
  const script = (dist: string) => fs.readdirSync(path.join(dist, 'assets')).map(name => fs.readFileSync(path.join(dist, 'assets', name), 'utf8')).join('');
  return { page: new SharedPage(path.join(dir, 'builds'), root), save, script, builds: () => fs.readdirSync(path.join(dir, 'builds')).length };
}

test('everybody who asks gets one build until a source changes, inside the frontend or outside it', async t => {
  const { page, save, script, builds } = smallFrontend(t);
  await sleep(20);
  const [first, ...others] = await Promise.all([page.dist(), page.dist(), page.dist()]);
  assert.deepEqual([...others, await page.dist()], [first, first, first]);
  assert.equal(builds(), 1);
  assert.match(script(first), /outside one/);

  await save('lib/shared.js', "export const shared = 'outside two';");
  const second = await page.dist();
  assert.match(script(second), /outside two/);
  assert.match(script(first), /outside one/, 'a test that already serves the older build keeps it');

  await save('frontend/src/main.js', "document.title = 'second';");
  assert.match(script(await page.dist()), /second/);
  await save('frontend/node_modules/.package-lock.json', '{"packages":{}}');
  await page.dist();
  assert.equal(builds(), 4);
  await page.dist();
  assert.equal(builds(), 4);
});

test('a source saved while the page is being built is not missed', async t => {
  // The first build has read main.js when this configuration saves a new version of it.
  const { page, script, builds } = smallFrontend(t, `import fs from 'node:fs';
    const main = new URL('./src/main.js', import.meta.url);
    export default { plugins: [{ name: 'save', buildEnd() {
      if (!fs.readFileSync(main, 'utf8').includes('saved')) fs.writeFileSync(main, "document.title = 'saved later';");
    } }] };`);
  assert.match(script(await page.dist()), /saved later/);
  assert.equal(builds(), 2);
});

test('npm test passes the result on and leaves nothing behind, finished or interrupted', async t => {
  const dir = workspace(t), temp = path.join(dir, 'tmp');
  fs.mkdirSync(temp);
  const run = (body: string) => {
    fs.writeFileSync(path.join(dir, 'sample.test.mjs'), `import { test } from 'node:test'; import fs from 'node:fs'; ${body}`);
    const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: temp };
    delete env.NODE_TEST_CONTEXT;
    const child = spawn(process.execPath, [path.join(import.meta.dirname, 'run.mts'), path.join(dir, 'sample.test.mjs')], { env, stdio: 'ignore' });
    t.after(() => stopChild(child));
    return child;
  };
  assert.deepEqual(await once(run(`test('shared', () => { if (!process.env.HARE_TEST_FRONTEND) throw new Error('no shared build'); });`), 'close'), [0, null]);
  assert.deepEqual(await once(run(`test('red', () => { throw new Error('red'); });`), 'close'), [1, null]);
  assert.deepEqual(fs.readdirSync(temp), []);

  const started = path.join(dir, 'started');
  const interrupted = run(`test('long', async () => { fs.writeFileSync(${JSON.stringify(started)}, ''); await new Promise(r => setTimeout(r, 60000)); });`);
  await t.waitFor(() => assert.ok(fs.existsSync(started)), { timeout: 20000 });
  interrupted.kill('SIGTERM');
  const [code] = await once(interrupted, 'close');
  assert.notEqual(code, 0);
  assert.deepEqual(fs.readdirSync(temp), []);
});

test('Ctrl-C in the middle of the shared build leaves nothing behind', async t => {
  // This checkout's run.mts next to a small page. esbuild passes code above 1 MB on in files in the temporary directory. The real
  // build keeps its process busy for seconds while such files exist; this configuration does the same once there is one.
  const dir = workspace(t), temp = path.join(dir, 'tmp'), root = path.join(dir, 'packages/server/frontend');
  fs.mkdirSync(temp);
  fs.mkdirSync(root, { recursive: true });
  fs.cpSync(import.meta.dirname, path.join(dir, 'tests'), { recursive: true, filter: file => !file.endsWith('.test.mts') });
  fs.symlinkSync(path.join(import.meta.dirname, '../packages/server/frontend/node_modules'), path.join(root, 'node_modules'));
  fs.writeFileSync(path.join(root, 'package.json'), '{}');
  fs.writeFileSync(path.join(root, 'index.html'), '<script type="module" src="./main.js"></script>');
  fs.writeFileSync(path.join(root, 'main.js'), Array.from({ length: 20000 }, (_, i) =>
    `globalThis.entry${i} = function (first, second) { return first * ${i} + second.length; };`).join('\n'));
  fs.writeFileSync(path.join(root, 'vite.config.mjs'), `import fs from 'node:fs'; import os from 'node:os';
    const stayBusy = () => {
      if (!fs.readdirSync(os.tmpdir()).some(name => name.startsWith('esbuild-'))) return setImmediate(stayBusy);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
    };
    export default { plugins: [{ name: 'busy', renderStart: stayBusy }] };`);
  const sample = path.join(dir, 'sample.test.mjs');
  fs.writeFileSync(sample, `import { test } from 'node:test'; test('page', async () => { await fetch(process.env.HARE_TEST_FRONTEND); });`);

  const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: temp };
  delete env.NODE_TEST_CONTEXT;
  // Ctrl-C reaches every process of the terminal's foreground group
  const child = spawn(process.execPath, [path.join(dir, 'tests/run.mts'), sample], { env, stdio: 'ignore', detached: true });
  t.after(() => stopChild(child));
  const closed = once(child, 'close');
  const written = () => (fs.readdirSync(temp, { recursive: true }) as string[]).filter(file => path.basename(file).startsWith('esbuild-'));
  await t.waitFor(() => assert.equal(written().length, 1), { timeout: 20000 });
  process.kill(-child.pid!, 'SIGINT');
  const [code] = await closed;
  assert.notEqual(code, 0);
  assert.deepEqual(fs.readdirSync(temp), []);
});

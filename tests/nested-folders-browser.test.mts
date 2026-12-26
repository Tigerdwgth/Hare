import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import taskRelay from '../packages/server/tests/helpers/task-relay.js';
import cdp from '../website/tools/demo-screenshots/cdp.js';
import { eventually } from './helpers/eventually.mts';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { serveFrontend } from './helpers/serve-frontend.mts';

const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const NAMES = ['robots', 'training', 'sim', 'night'];

test('folders nest from the sidebar row, stay indented at every width and move by menu', {
  skip: !existsSync(chrome) && 'Chrome unavailable',
}, async t => {
  const cleanup = new FixtureCleanup();
  t.after(() => cleanup.close());
  const h = await taskRelay.startTaskRelay({ users: [['alice', 'password']], machines: ['workbox'] });
  cleanup.defer(() => h.stop());
  await serveFrontend(h.server, h.dataDir);
  await h.machine('workbox', [taskRelay.S('notes')]);
  h.owners.setOwner('workbox', 'notes', 'alice');
  const browser = await cdp.launch();
  cleanup.defer(() => browser.close());
  const page = await browser.newPage({ width: 1300, height: 900, scale: 1, signal: t.signal });
  const origin = `http://127.0.0.1:${h.port}`;
  const open = async (width: number) => {
    await page.goto(origin + '/favicon-32.png', 0);
    await page.evaluate(`Object.assign(localStorage, ${JSON.stringify({ token: h.jwts.alice, 'hare:locale': 'en', 'sidebar-width': String(width) })}); true`);
    await page.goto(origin + '/', 0);
  };
  const row = (name: string) => `.folder-row[aria-label="Folder ${name}"]`;
  const box = (selector: string) => page.evaluate(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`) as Promise<{ x: number; y: number; width: number; height: number }>;
  // Layout height: unlike a bounding box, it ignores the scaling of the expand animation
  const height = (selector: string) => page.evaluate(`document.querySelector(${JSON.stringify(selector)}).offsetHeight`);
  const hover = async (selector: string) => {
    const r = await box(selector);
    await page.s('Input.dispatchMouseEvent', { type: 'mouseMoved', x: r.x + r.width / 2, y: r.y + r.height / 2 });
  };
  const nameDraft = async (name: string) => {
    await page.waitForEl('.folder-draft input');
    await page.s('Input.insertText', { text: name });
    for (const type of ['keyDown', 'keyUp']) await page.s('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await page.waitForEl(row(name));
  };
  const indents = async (names: string[]) => Promise.all(names.map(async name => (await box(row(name) + ' .folder-name')).x));

  await open(240);
  await page.waitForEl('.sidebar-create-actions [aria-label="New folder"]');
  await page.clickEl('.sidebar-create-actions [aria-label="New folder"]');
  await nameDraft(NAMES[0]);
  for (const [i, name] of NAMES.slice(1).entries()) {
    const parent = row(NAMES[i]);
    const before = await height(parent);
    await hover(parent);
    await eventually(t, async () => assert.equal(await page.evaluate(`getComputedStyle(document.querySelector(${JSON.stringify(parent + ' .folder-add')})).opacity`), '1'));
    assert.equal(await height(parent), before, 'pointing at a row does not move the rows below it');
    await page.clickEl(parent + ' .folder-add');
    await nameDraft(name);
  }
  if (process.env.SHOTS) { await hover(row('sim')); await page.shot(path.join(process.env.SHOTS, 'folders-240.png')); }

  for (const width of [400, 240, 200]) {
    await open(width);
    await page.waitForEl(row('night'));
    const x = await indents(NAMES);
    for (let i = 1; i < x.length; i++) assert.ok(x[i] - x[i - 1] >= 4, `level ${i + 1} is not indented at ${width}px: ${x}`);
    if (process.env.SHOTS) await page.shot(path.join(process.env.SHOTS, `folders-${width}-all.png`));
  }

  const menu = async (name: string) => {
    await page.evaluate(`document.querySelector(${JSON.stringify(row(name))}).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 60, clientY: 200 }))`);
    await page.waitForEl('.hare-pop > [role=menuitem]');   // the first menu loads its code once the list is up
  };
  await menu('night');
  await page.clickEl('.hare-pop > [role=menuitem]', 'Move to folder');
  if (process.env.SHOTS) await page.shot(path.join(process.env.SHOTS, 'folders-menu.png'));
  await page.clickEl('.hare-submenu [role=menuitem]', 'robots');
  await eventually(t, async () => { const [training, night] = await indents(['training', 'night']); assert.equal(night, training); });
  await menu('night');
  await page.clickEl('.hare-pop > [role=menuitem]', 'Move to top level');
  await eventually(t, async () => { const [robots, night] = await indents(['robots', 'night']); assert.equal(night, robots); });
});

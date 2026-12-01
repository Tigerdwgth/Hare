// Real relay setup, real desktop/mobile menus and drag events. Run against demo-env.js.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { launch, sleep } = require('./cdp.js');
const WebSocket = require('../../../node_modules/ws');
const [demo, output] = process.argv.slice(2);
const { port, token } = JSON.parse(fs.readFileSync(path.join(demo, 'state.json'), 'utf8'));
const base = `http://127.0.0.1:${port}`;
const setup = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
let tree: { id: string; name: string; parentId: string | null; pinnedOrder?: number }[] = [];
setup.on('message', (raw: Buffer) => { const m = JSON.parse(raw.toString()); if (m.type === 'project_folders') tree = m.folders; });
await new Promise<void>((resolve, reject) => {
  const initial = (raw: Buffer) => { if (JSON.parse(raw.toString()).type === 'project_folders') { setup.off('message', initial); resolve(); } };
  setup.on('message', initial); setup.once('error', reject);
});
async function edit(message: object) {
  const received = new Promise<void>((resolve, reject) => {
    function onMessage(raw: Buffer) {
      const m = JSON.parse(raw.toString());
      if (m.type === 'folder_error') { setup.off('message', onMessage); reject(new Error(m.error)); }
      if (m.type === 'project_folders') { setup.off('message', onMessage); resolve(); }
    }
    setup.on('message', onMessage);
  });
  setup.send(JSON.stringify(message)); await received;
}
for (const [name, parent] of [['Project', null], ['Nested', 'Project'], ['Child', 'Nested'], ['Other', null]] as const) {
  await edit({ type: 'create_folder', name, parentId: parent === null ? null : tree.find(f => f.name === parent)!.id });
}
const id = (name: string) => tree.find(f => f.name === name)!.id;
setup.send(JSON.stringify({ type: 'move_session', machineId: 'workbox', sessionId: 'docs-site', folderId: id('Child') }));
setup.send(JSON.stringify({ type: 'pin_session', machineId: 'workbox', sessionId: 'notes', pinned: true }));
const browser = await launch();
fs.mkdirSync(output, { recursive: true });
try {
  const page = await browser.newPage({ width: 1360, height: 850, scale: 2 });
  await page.goto(`${base}/favicon-32.png`);
  await page.evaluate(`localStorage.setItem('token',${JSON.stringify(token)});localStorage.setItem('theme','dark');localStorage.setItem('hare:locale','zh-CN')`);
  await page.goto(base, 4000);
  const folder = (name: string) => `.folder-row[aria-label="文件夹 ${name}"]`;
  async function wait(page: any, expression: string) {
    for (let i = 0; i < 100; i++) { if (await page.evaluate(expression)) return; await sleep(100); }
    throw new Error(`UI did not reach ${expression}`);
  }
  async function menu(name: string, label: string) {
    await page.evaluate(`document.querySelector(${JSON.stringify(folder(name))}).dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:120,clientY:150}))`);
    await page.evaluate(`(() => { const item=[...document.querySelectorAll('.hare-pop > div')].find(e=>e.textContent===${JSON.stringify(label)}); if(!item)throw new Error('Missing folder action'); item.click(); })()`);
  }
  const pinNames = `(() => { const b=document.querySelector('.pinned-toggle'); return [...document.getElementById(b.getAttribute('aria-controls')).querySelectorAll('.folder-row')].map(e=>e.getAttribute('aria-label')); })()`;
  await menu('Nested', '置顶文件夹');
  await wait(page, `${pinNames}.includes('文件夹 Nested')`);
  await menu('Other', '置顶文件夹');
  await wait(page, `${pinNames}.includes('文件夹 Other')`);
  assert.equal(await page.evaluate(`document.querySelectorAll(${JSON.stringify(folder('Nested'))}).length`), 1);
  await page.shot(path.join(output, 'pin-desktop.png'));
  const mobile = await browser.newPage({ width: 390, height: 780, scale: 3, mobile: true });
  await mobile.goto(`${base}/m`, 4000);
  await mobile.evaluate(`([...document.querySelectorAll('button[aria-expanded="true"]')].find(e=>e.textContent.includes('问题等你回答'))).click(); document.querySelector('[aria-label="收起置顶"]').parentElement.scrollTop=0`);
  await mobile.shot(path.join(output, 'pin-mobile.png'));
  // Mobile move-up changes pin order on the already-open desktop.
  await mobile.evaluate(`([...document.querySelectorAll('button')].find(e=>e.getAttribute('aria-label')?.includes('Other')&&e.getAttribute('aria-label')?.includes('操作'))).click()`);
  await mobile.evaluate(`([...document.querySelectorAll('button')].find(e=>e.textContent==='上移')).click()`);
  await wait(page, `${pinNames}[0]==='文件夹 Other'`);
  await mobile.evaluate(`document.querySelector('[aria-label="收起置顶"]').parentElement.scrollTop=0`);
  await mobile.shot(path.join(output, 'pin-mobile-reordered.png'));
  // Drag Nested above Other; then reload to verify persisted order.
  const point = async (name: string) => page.evaluate(`(() => { const r=document.querySelector(${JSON.stringify(folder(name))}).getBoundingClientRect();return {x:r.left+40,y:r.top+5}; })()`);
  const from = await point('Nested');
  await page.s('Input.dispatchMouseEvent', { type: 'mousePressed', ...from, button: 'left', buttons: 1, clickCount: 1 });
  await page.s('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y: from.y + 8, button: 'left', buttons: 1 });
  await sleep(200);
  const to = await point('Other');
  await page.s('Input.dispatchMouseEvent', { type: 'mouseMoved', ...to, button: 'left', buttons: 1 });
  await sleep(200);
  await page.s('Input.dispatchMouseEvent', { type: 'mouseReleased', ...to, button: 'left', buttons: 0, clickCount: 1 });
  await wait(page, `${pinNames}[0]==='文件夹 Nested'`);
  await page.goto(base, 3000);
  assert.equal(await page.evaluate(`${pinNames}[0]`), '文件夹 Nested');
  await page.shot(path.join(output, 'pin-desktop-reordered.png'));
  await menu('Nested', '取消置顶文件夹');
  await wait(page, `!${pinNames}.includes('文件夹 Nested')`);
  assert.equal(await page.evaluate(`document.querySelector(${JSON.stringify(folder('Project'))}).parentElement.contains(document.querySelector(${JSON.stringify(folder('Nested'))}))`), true);
  await page.shot(path.join(output, 'pin-unpinned.png'));
  assert.equal(page.logs.filter((e: any) => e.type === 'exception').length, 0);
  assert.equal(mobile.logs.filter((e: any) => e.type === 'exception').length, 0);
  console.log('Nested folder pin, subtree, mobile order, desktop drag, reload and original parent restoration verified.');
} finally { setup.close(); await browser.close(); }

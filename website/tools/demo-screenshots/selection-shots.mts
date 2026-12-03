// Real browser + demo relay/daemons: machine selection belongs to each operation.
// Run after shots.js (which answers the demo question).
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { launch, sleep } = require('./cdp.js');
const [demo, out] = process.argv.slice(2);
const { port, token } = JSON.parse(fs.readFileSync(path.join(demo, 'state.json'), 'utf8'));
const base = `http://127.0.0.1:${port}`;
fs.mkdirSync(out, { recursive: true });
const browser = await launch();
try {
  const p = await browser.newPage({ width: 1360, height: 850, scale: 2 });
  await p.goto(base + '/favicon-32.png', 200);
  await p.evaluate(`localStorage.setItem('token', ${JSON.stringify(token)}); localStorage.setItem('theme', 'dark'); localStorage.setItem('hare:locale', 'zh-CN'); localStorage.removeItem('fileBrowserMachine')`);
  await p.goto(base + '/?open=workbox%3A%3Ashop-api', 6000);
  assert.equal(await p.evaluate('document.querySelectorAll("select").length'), 0);
  assert.deepEqual(await p.evaluate('[...document.querySelectorAll(".tab-btn")].map(b => b.title)'), ['会话 6', '目录']);
  await p.shot(path.join(out, 'desktop-after.png'));
  const choose = async (page, id) => {
    await page.evaluate(`(() => { const el = (document.querySelector('[role="dialog"]') || document).querySelector('select[aria-label="选择开发机"]'); el.value = ${JSON.stringify(id)}; el.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await sleep(250);
  };
  const selected = page => page.evaluate('(document.querySelector(\'[role="dialog"]\') || document).querySelector(\'select[aria-label="选择开发机"]\').value');
  const cwd = page => page.evaluate('document.querySelector(\'input[placeholder="/home/you/project"]\').value');
  const tab = async (name) => {
    await p.evaluate(`(() => { const el = [...document.querySelectorAll('button.tab-btn')].find(e => e.textContent.startsWith(${JSON.stringify(name)})); if (!el) throw Error('missing tab'); el.click(); })()`);
    await sleep(600);
  };
  await p.clickEl('button[aria-label="新建"]');
  const launchMachines = await p.evaluate('[...document.querySelectorAll("select option")].map(e=>e.value)');
  assert.deepEqual([...launchMachines].sort(), ['gpubox1', 'workbox']);
  const [defaultMachine, otherMachine] = launchMachines;
  assert.equal(await selected(p), defaultMachine);
  const defaultDir = await cwd(p);
  await choose(p, otherMachine);
  assert.ok((await cwd(p)).includes(otherMachine));
  await p.shot(path.join(out, 'new-session.png'));
  await p.clickEl('[role="dialog"] button', '取消');
  await p.clickEl('button[aria-label="新建"]');
  assert.equal(await selected(p), defaultMachine);
  assert.equal(await cwd(p), defaultDir);
  await p.clickEl('[role="dialog"] button', '取消');
  await tab('目录');
  await choose(p, 'workbox');
  await sleep(1200);
  const recent = await p.evaluate('[...document.querySelectorAll(".recent-tag")].map(b => b.title)');
  assert.ok(recent.includes(path.join(demo, 'workbox', 'alice', 'shop')));
  assert.ok(recent.every(dir => dir.startsWith(path.join(demo, 'workbox') + path.sep)));
  await p.shot(path.join(out, 'files-machine.png'));
  await tab('会话');
  await tab('目录');
  assert.equal(await selected(p), 'workbox');
  await p.goto(base + '/', 3500);
  await tab('目录');
  assert.equal(await selected(p), 'workbox');
  await p.clickEl('button[aria-label="新建"]');
  assert.equal(await selected(p), defaultMachine);
  await p.clickEl('[role="dialog"] button', '取消');
  await p.close();

  const m = await browser.newPage({ width: 390, height: 780, scale: 3, mobile: true });
  await m.goto(base + '/m', 5000);
  assert.equal(await m.evaluate('document.querySelectorAll("select").length'), 0);
  assert.ok(await m.evaluate('document.body.textContent.includes("shop-api") && document.body.textContent.includes("train-rover")'));
  await m.shot(path.join(out, 'mobile-all-machines.png'));
  const search = async (text: string) => {
    await m.evaluate(`document.querySelector('input[type=search]').focus()`);
    await m.s('Input.dispatchKeyEvent', {type:'keyDown',key:'a',code:'KeyA',modifiers:2,windowsVirtualKeyCode:65});
    await m.s('Input.dispatchKeyEvent', {type:'keyUp',key:'a',code:'KeyA',modifiers:2,windowsVirtualKeyCode:65});
    await m.s('Input.insertText', {text});
  };
  await search('idempotency');
  await m.waitForEl('input[type=search]');
  assert.equal(await m.evaluate('document.querySelectorAll(\'button[aria-label="会话操作"],section[aria-label="历史"]\').length'), 0);
  await search('notes');
  await m.waitForEl('button[aria-label="notes"]');
  assert.equal(await m.evaluate('document.querySelectorAll(\'button[aria-label="会话操作"]\').length'), 1);
  await m.clickEl('button', '新建');
  assert.equal(await selected(m), defaultMachine);
  await choose(m, otherMachine);
  assert.ok((await cwd(m)).includes(otherMachine));
  await m.shot(path.join(out, 'mobile-new-session.png'));
  await m.clickEl('button', '取消');
  await m.clickEl('button[aria-label="开发机负载"]');
  await m.shot(path.join(out, 'mobile-load.png'));
  await m.close();
  console.log('Verified per-machine launch directories, persistent Files selection and the mobile list and launch form.');
} finally {
  await browser.close();
}

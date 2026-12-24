// Run after shots.js against demo-env.js (or its local frontend proxy).
// Uses real browser drag events and the demo relay's public APIs.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { launch, sleep } = require('./cdp.js');
const [demo, output] = process.argv.slice(2);
const { port, token } = JSON.parse(fs.readFileSync(path.join(demo, 'state.json'), 'utf8'));
const base = `http://127.0.0.1:${port}`;
const browser = await launch();
fs.mkdirSync(output, { recursive: true });
try {
  const page = await browser.newPage({ width: 1360, height: 850, scale: 2 });
  await page.goto(`${base}/favicon-32.png`);
  await page.evaluate(`localStorage.setItem('token', ${JSON.stringify(token)}); localStorage.setItem('theme','dark'); localStorage.setItem('hare:locale','zh-CN')`);
  await page.goto(`${base}/?open=workbox::shop-api`, 5000);
  assert.equal(await page.evaluate(`document.querySelectorAll('.machine-toggle').length`), 0);
  assert.equal(await page.evaluate(`document.querySelectorAll('.unfiled-list .sess-machine').length`), 6);
  await page.shot(path.join(output, 'desktop-after.png'));
  await page.clickEl('[aria-label="新建文件夹"]');
  await wait(`document.querySelector('.folder-row') !== null`);
  // Locate the row by its exact displayed name, then drag the row itself.
  const row = `[...document.querySelectorAll('.sess-item')].find(e => [...e.querySelectorAll('span')].some(s => s.textContent === 'docs-site'))`;
  await drag(row, `document.querySelector('.folder-row')`);
  await wait(`document.querySelector('.folder-node .sess-item') !== null`);
  await page.shot(path.join(output, 'drag-filed.png'));
  await drag(`document.querySelector('.folder-node .sess-item')`, `document.querySelector('.unfiled-title')`, true);
  await wait(`document.querySelectorAll('.folder-node .sess-item').length === 0 && document.querySelectorAll('.unfiled-list .sess-item').length === 6`);
  await page.shot(path.join(output, 'drag-unfiled.png'));
  // Verify the move reached the relay: a reload must keep the folder empty.
  await page.goto(base, 3000);
  assert.equal(await page.evaluate(`document.querySelectorAll('.folder-node .sess-item').length`), 0);

  await post('/api/admin/users', { username: 'bob', password: 'demo-password' });
  await post('/api/session-owners', { machineId: 'workbox', sessionId: 'docs-site', owner: 'bob' });
  await post('/api/session-owners', { machineId: 'gpubox1', sessionId: 'eval-nightly', owner: 'bob' });
  await page.clickEl('button[aria-label="设置"]');
  await wait(`!!document.querySelector('[role=dialog] [role=tab]')`);
  await page.clickEl('[role=dialog] [role=tab]', '管理');
  await page.clickEl('[data-setting=sessions-shown] [data-value=true]');
  await page.clickEl('[role=dialog] button', '关闭');
  await wait(`document.querySelectorAll('.owner-toggle').length === 2`);
  assert.deepEqual(await page.evaluate(`(() => {
    const button=[...document.querySelectorAll('.owner-toggle')].find(e=>e.textContent.includes('bob'));
    return [...document.getElementById(button.getAttribute('aria-controls')).querySelectorAll('.sess-machine')].map(e=>e.textContent).sort();
  })()`), ['gpubox1', 'workbox']);
  assert.equal(await page.evaluate(`document.querySelectorAll('.machine-toggle').length`), 0);
  await page.shot(path.join(output, 'desktop-admin.png'));
  const mobile = await browser.newPage({ width: 390, height: 780, scale: 3, mobile: true });
  await mobile.goto(`${base}/m`, 5000);
  await mobile.shot(path.join(output, 'mobile-admin.png'));
  // Restore demo ownership so this script does not change subsequent website shots.
  await post('/api/session-owners', { machineId: 'workbox', sessionId: 'docs-site', owner: 'alice' });
  await post('/api/session-owners', { machineId: 'gpubox1', sessionId: 'eval-nightly', owner: 'alice' });
  assert.equal(page.logs.filter(e => e.type === 'exception').length, 0);
  assert.equal(mobile.logs.filter(e => e.type === 'exception').length, 0);
  console.log('Flat list, real drag out, persisted move, and cross-machine owner group verified.');

  async function wait(expression: string) {
    for (let i = 0; i < 100; i++) { if (await page.evaluate(expression)) return; await sleep(100); }
    throw new Error(`UI did not reach: ${expression}`);
  }
  async function point(expression: string) {
    return page.evaluate(`(() => { const el=${expression}; if(!el) throw new Error('Missing drag target'); el.scrollIntoView({block:'nearest'}); const r=el.getBoundingClientRect(); return {x:r.left+r.width/2,y:r.top+r.height/2}; })()`);
  }
  async function drag(source: string, target: string, capture = false) {
    const from = await point(source);
    await page.s('Input.dispatchMouseEvent', { type: 'mousePressed', ...from, button: 'left', buttons: 1, clickCount: 1 });
    await page.s('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y: from.y + 8, button: 'left', buttons: 1 });
    await sleep(200);
    const to = await point(target);
    await page.s('Input.dispatchMouseEvent', { type: 'mouseMoved', ...to, button: 'left', buttons: 1 });
    await sleep(200);
    if (capture) {
      assert.equal(await page.evaluate(`!!document.querySelector('.project-unfile')`), true);
      await page.shot(path.join(output, 'drag-in-progress.png'));
    }
    await page.s('Input.dispatchMouseEvent', { type: 'mouseReleased', ...to, button: 'left', buttons: 0, clickCount: 1 });
    await sleep(250);
  }
  async function post(url: string, body: object) {
    const res = await fetch(base + url, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(res.ok, true, `${url}: ${await res.text()}`);
  }
} finally { await browser.close(); }

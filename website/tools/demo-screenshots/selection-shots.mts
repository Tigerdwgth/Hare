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
  await p.evaluate(`localStorage.setItem('token', ${JSON.stringify(token)}); localStorage.setItem('theme', 'dark'); localStorage.setItem('hare:locale', 'zh-CN'); localStorage.removeItem('preferredMachine'); localStorage.removeItem('fileBrowserMachine')`);
  await p.goto(base + '/?open=workbox%3A%3Ashop-api', 6000);
  assert.equal(await p.evaluate('document.querySelectorAll("select").length'), 0);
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
  assert.deepEqual((await p.evaluate('[...document.querySelectorAll("select option")].map(e=>e.value)')).sort(), ['gpubox1', 'workbox']);
  assert.equal(await selected(p), 'workbox');
  await choose(p, 'gpubox1');
  const gpuDir = await cwd(p);
  assert.ok(gpuDir.includes('gpubox1'));
  await p.shot(path.join(out, 'new-session.png'));
  await p.clickEl('[role="dialog"] button', '取消');
  await p.clickEl('button[aria-label="新建"]');
  assert.equal(await selected(p), 'gpubox1');
  assert.equal(await cwd(p), gpuDir);
  await p.clickEl('[role="dialog"] button', '取消');
  await tab('目录');
  await choose(p, 'workbox');
  await sleep(1200);
  await p.shot(path.join(out, 'files-machine.png'));
  assert.equal(await p.evaluate('localStorage.getItem("preferredMachine")'), 'gpubox1');
  await tab('历史');
  assert.equal(await p.evaluate('document.querySelectorAll(".hist-item").length'), 2);
  assert.deepEqual((await p.evaluate('[...document.querySelectorAll(".hist-item span[title]")].map(e=>e.title)')).sort(), ['gpubox1', 'workbox']);
  await p.shot(path.join(out, 'history-all.png'));
  await p.clickEl('button.mach-chip[title="gpubox1"]');
  assert.equal(await p.evaluate('document.querySelectorAll(".hist-item").length'), 1);
  await p.shot(path.join(out, 'history-filter.png'));
  // Existing demo tmux session: restoring attaches to it, never starts a real agent.
  await p.clickEl('button[title="claude --resume eval-nightly"]');
  await sleep(1400);
  assert.ok(await p.evaluate('JSON.parse(localStorage.getItem("openTerminals")).some(t=>t.machineId==="gpubox1" && t.sessionId==="eval-nightly")'));
  await tab('目录');
  assert.equal(await selected(p), 'workbox');
  await p.goto(base + '/', 3500);
  await tab('目录');
  assert.equal(await selected(p), 'workbox');
  await p.clickEl('button[aria-label="新建"]');
  assert.equal(await selected(p), 'gpubox1');
  await p.clickEl('[role="dialog"] button', '取消');
  await p.close();

  const m = await browser.newPage({ width: 390, height: 780, scale: 3, mobile: true });
  await m.goto(base + '/m', 5000);
  assert.equal(await m.evaluate('document.querySelectorAll("select").length'), 0);
  assert.ok(await m.evaluate('document.body.textContent.includes("shop-api") && document.body.textContent.includes("train-rover")'));
  await m.shot(path.join(out, 'mobile-all-machines.png'));
  await m.clickEl('button', '新建');
  assert.equal(await selected(m), 'gpubox1');
  await choose(m, 'workbox');
  assert.ok((await cwd(m)).includes('workbox'));
  await m.shot(path.join(out, 'mobile-new-session.png'));
  await m.clickEl('button', '取消');
  await m.clickEl('button[aria-label="开发机负载"]');
  await m.shot(path.join(out, 'mobile-load.png'));
  await m.close();
  console.log('PASS: local creation defaults, per-machine cwd, independent persistent Files selection, all-machine history/filter/source restore, mobile all-machine list and local form.');
} finally {
  await browser.close();
}

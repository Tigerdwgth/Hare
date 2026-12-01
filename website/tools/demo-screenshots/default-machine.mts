// Real relay + temporary SQLite storage + two isolated Chrome profiles.
// Machine protocol peers announce availability only; no terminal is launched.
// node website/tools/demo-screenshots/default-machine.mts <output-directory>
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import harness from '../../../packages/server/tests/helpers/task-relay.js';
import cdp from './cdp.js';
const require = createRequire(import.meta.url);
async function main() {
  const output = path.resolve(process.argv[2]); fs.mkdirSync(output, { recursive: true });
  const h = await harness.startTaskRelay({ users: [['alice', 'demo-pass'], ['bob', 'demo-pass']], machines: ['laptop-a', 'workbox', 'gpubox1'] });
  const peers = new Map();
  for (const id of ['laptop-a', 'workbox']) {
    const peer = await h.machine(id, []);
    peer.on('message', raw => { if (JSON.parse(String(raw)).type === 'scan_active') peer.send(JSON.stringify({ type: 'active_sessions', sessions: [] })); });
    peers.set(id, peer);
  }
  const { createServer } = require('../../../packages/server/frontend/node_modules/vite');
  const vite = await createServer({ root: path.resolve('packages/server/frontend'), server: {
    host: '127.0.0.1', port: 0, proxy: { '/api': `http://127.0.0.1:${h.port}`, '/ws': { target: `ws://127.0.0.1:${h.port}`, ws: true } },
  }, plugins: [{ name: 'mobile-demo', configureServer(server) { server.middlewares.use((req, _res, next) => { if (req.url === '/m') req.url = '/mobile.html'; next(); }); } }] });
  await vite.listen();
  const browser = await cdp.launch();
  const second = await cdp.launch();
  const url = `http://127.0.0.1:${vite.httpServer.address().port}`;
  const results: string[] = [];
  const page = await browser.newPage({ width: 1200, height: 860, scale: 1 });
  const phone = await second.newPage({ width: 390, height: 844, mobile: true, scale: 1 });
  async function wait(page, expression: string, label: string) {
    const end = Date.now() + 10000;
    while (!await page.evaluate(expression)) {
      if (Date.now() > end) throw new Error(label);
      await browser.sleep(25);
    }
  }
  async function login(page, mobile = false, user = 'alice') {
    await page.goto(url);
    await page.evaluate(`(async()=>{localStorage.clear();const r=await fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:${JSON.stringify(user)},password:'demo-pass'})});if(!r.ok)throw Error('login');localStorage.setItem('token',(await r.json()).token);localStorage.setItem('hare:locale','zh-CN');localStorage.setItem('preferredMachine','workbox');})()`);
    await page.goto(url + (mobile ? '/m' : ''));
  }
  const select = 'select[aria-label="选择开发机"]';
  async function newForm(page, mobile = false) {
    if (mobile) await page.clickEl('button', '新建');
    else await page.clickEl('button[aria-label="新建"]');
    await wait(page, `!!document.querySelector(${JSON.stringify(select)})`, 'new session form');
  }
  async function pick(page, selector: string, value: string) {
    await page.evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('missing select');e.value=${JSON.stringify(value)};e.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  }
  const selected = page => page.evaluate(`document.querySelector(${JSON.stringify(select)}).value`);
  const body = page => page.evaluate('document.body.innerText');
  async function shot(page, name: string) {
    await page.evaluate(`Promise.all(document.getAnimations().filter(a=>a.effect.getTiming().iterations!==Infinity).map(a=>a.finished))`);
    await page.shot(path.join(output, name));
  }
  try {
    await login(page);
    await newForm(page);
    assert.equal(await selected(page), 'laptop-a', 'unset ignores old browser memory');
    results.push('unset uses first online machine; old localStorage ignored');
    await pick(page, select, 'workbox');
    await page.clickEl('button', '设为默认');
    await wait(page, `document.querySelector(${JSON.stringify(select)}).options[0].textContent.includes('默认')`, 'saved default badge');
    assert.equal((await h.request('GET', '/api/me', { token: h.jwts.alice })).body.defaultMachine, 'workbox');
    await shot(page, 'desktop-form.png');
    await page.clickEl('button', '取消');
    await newForm(page);
    assert.equal(await selected(page), 'workbox');
    results.push('set as default saves account; next form selects online default and lists it first');
    await page.clickEl('button', '取消');
    await page.clickEl('button[aria-label="设置"]');
    await wait(page, `!![...document.querySelectorAll('label')].find(e=>e.textContent.includes('新建会话默认开发机'))`, 'settings');
    await wait(page, `!![...document.querySelectorAll('option')].find(e=>e.textContent.includes('gpubox1'))`, 'offline catalog');
    assert.match(await body(page), /gpubox1 · 离线/);
    await shot(page, 'settings.png');
    // Settings also writes through the account API, including offline machines.
    const setting = 'label select';
    await pick(page, setting, 'gpubox1');
    await wait(page, `fetch('/api/me',{headers:{Authorization:'Bearer '+localStorage.getItem('token')}}).then(r=>r.json()).then(p=>p.defaultMachine==='gpubox1')`, 'settings saved');
    await pick(page, setting, 'workbox');
    await wait(page, `fetch('/api/me',{headers:{Authorization:'Bearer '+localStorage.getItem('token')}}).then(r=>r.json()).then(p=>p.defaultMachine==='workbox')`, 'settings restored');
    await page.clickEl('button', '关闭');
    await login(phone, true);
    await newForm(phone, true);
    assert.equal(await selected(phone), 'workbox', 'second isolated browser logs into same account');
    await shot(phone, 'mobile-form.png');
    results.push('settings writes online/offline defaults; second browser login reads same account default');
    peers.get('workbox').close();
    await harness.waitFor(() => !h.relay.machines.has('workbox'), 'machine offline');
    await newForm(page);
    await wait(page, `document.body.innerText.includes('默认开发机 workbox 离线')`, 'offline notice');
    assert.equal(await selected(page), 'laptop-a');
    assert.equal(await selected(phone), 'laptop-a');
    assert.match(await body(phone), /默认开发机 workbox 离线/);
    await shot(page, 'desktop-offline.png');
    await shot(phone, 'mobile-offline.png');
    results.push('default goes offline: desktop and mobile show notice and select first online');
    await phone.clickEl('button', '取消');
    await phone.clickEl('button[aria-label="个人信息"]');
    const mobileSetting = 'label select';
    await wait(phone, `!![...document.querySelectorAll('label option')].find(e=>e.value==='gpubox1')`, 'mobile settings catalog');
    h.machineTokens.revokeMachine('gpubox1');
    await pick(phone, mobileSetting, 'gpubox1');
    await wait(phone, `document.body.innerText.includes('请选择已登记的开发机')`, 'visible save error');
    assert.equal((await h.request('GET', '/api/me', { token: h.jwts.alice })).body.defaultMachine, 'workbox');
    await pick(phone, mobileSetting, 'laptop-a');
    await wait(phone, `fetch('/api/me',{headers:{Authorization:'Bearer '+localStorage.getItem('token')}}).then(r=>r.json()).then(p=>p.defaultMachine==='laptop-a')`, 'mobile setting saved');
    await phone.evaluate(`document.querySelector('label select').scrollIntoView({block:'center'})`);
    await shot(phone, 'mobile-settings.png');
    results.push('mobile settings saves default; rejected revoked-machine choice shows localized error and preserves previous default');

    await page.clickEl('button', '取消');
    await login(page, false, 'bob');
    await newForm(page);
    assert.equal(await selected(page), 'laptop-a');
    assert.doesNotMatch(await body(page), /默认开发机 workbox 离线/);
    results.push('second account does not inherit default');
    assert.equal(page.logs.filter(l => l.type === 'exception').length, 0);
    assert.equal(phone.logs.filter(l => l.type === 'exception').length, 0);
    fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify(results, null, 2));
    console.log(results.join('\n'));
  } catch (error) {
    await shot(page, 'failure.png');
    console.error(await body(page));
    throw error;
  } finally {
    await browser.close(); await second.close(); await vite.close(); await h.stop();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });

// Real Chrome → relay → daemon → private tmux. Only bash is launched.
// node website/tools/demo-screenshots/folder-launch-regressions.mts <shots-dir> [baseline]
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import isolated from '../../../tests/helpers/isolated-tmux.js';
import realRelay from '../../../tests/helpers/real-relay.js';
import cdp from './cdp.js';
const require = createRequire(import.meta.url);
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until(fn: () => unknown | Promise<unknown>, label: string) {
  const end = Date.now() + 10000;
  while (!await fn()) { if (Date.now() > end) throw Error(label); await sleep(25); }
}
async function main() {
  const output = path.resolve(process.argv[2]); fs.mkdirSync(output, { recursive: true });
  const chrome = await cdp.launch();
  const baseline = process.argv[3] === 'baseline';
  const tmp = fs.mkdtempSync('/tmp/hare-folder-launch-');
  process.env.HOME = path.join(tmp, 'home'); process.env.HARE_HOME = path.join(tmp, 'hare');
  process.env.ZMX_DIR = path.join(tmp, 'zmx'); process.env.SHELL = '/bin/bash';
  for (const dir of [process.env.HOME, process.env.HARE_HOME, process.env.ZMX_DIR]) fs.mkdirSync(dir);
  fs.writeFileSync(path.join(process.env.HOME, '.bashrc'), "PS1='demo$ '\n");
  fs.writeFileSync(path.join(process.env.HARE_HOME, 'config.json'), JSON.stringify({ terminal: { backend: 'tmux' } }));
  const iso = isolated.createIsolatedTmux('hare-launch-'); assert.ok(iso); iso.useInProcess();
  iso.startIdleSession('demo', tmp);
  assert.equal(iso.tmux(['set-option', '-g', 'status', 'off']).status, 0);
  const store = require('../../../packages/server/session-folders.mts');
  const h = await realRelay.startRealRelay({ dataDir: tmp, machineId: 'workbox', admin: ['alice', 'demo-pass'] });
  store.init(tmp);
  const root = store.createFolder('alice', 'Project', null);
  const nested = store.createFolder('alice', 'Training', root.id);
  const pinned = store.createFolder('alice', 'Notes', null);
  store.pinFolder('alice', pinned.id, true);
  const { WsClient } = require('../../../lib/ws-client.js');
  const { PtyManager } = require('../../../lib/pty-manager.js');
  const pty = new PtyManager();
  const client = new WsClient({ url: h.wsUrl, machineToken: h.machineToken, machineId: 'workbox', ptyManager: pty });
  client.connect();
  const { createServer } = require('../../../packages/server/frontend/node_modules/vite');
  const vite = await createServer({ root: path.resolve('packages/server/frontend'), server: { host: '127.0.0.1', port: 0, proxy: { '/api': h.httpBase, '/ws': { target: h.wsUrl, ws: true } } }, plugins: [{ name: 'mobile-demo', configureServer(server) { server.middlewares.use((req, _res, next) => { if (req.url === '/m') req.url = '/mobile.html'; next(); }); } }] });
  await vite.listen();
  const results: object[] = [];
  try {
    await until(() => h.relay.machines.get('workbox')?.sessionsKnown, 'daemon registration');
    const token = (await h.request('POST', '/api/login', { body: { username: 'alice', password: 'demo-pass' } })).body.token;
    const url = `http://127.0.0.1:${vite.httpServer.address().port}`;
    for (const mobile of [false, true]) for (const folder of [root, nested, pinned]) for (const entry of baseline ? ['menu'] : ['menu', 'plus', 'panel']) {
      const label = `${mobile ? 'mobile' : 'desktop'}-${folder.name}-${entry}`;
      const page = await chrome.newPage({ width: mobile ? 390 : 1300, height: mobile ? 844 : 850, scale: 1, mobile });
      const click = async (selector: string, text?: string, right = false) => {
        await page.evaluate(`Promise.all(document.getAnimations().filter(a=>a.effect.getTiming().iterations!==Infinity).map(a=>a.finished))`);
        const point = await page.evaluate(`(()=>{const all=[...document.querySelectorAll(${JSON.stringify(selector)})].filter(e=>e.getClientRects().length&&(${JSON.stringify(text ?? null)}===null||e.textContent.trim()===${JSON.stringify(text ?? '')}));if(all.length!==1)throw Error('matches '+all.length+' for '+${JSON.stringify(selector)});const e=all[0];e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
        await page.s('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
        for (const type of ['mousePressed', 'mouseReleased']) await page.s('Input.dispatchMouseEvent', { type, ...point, button: right ? 'right' : 'left', clickCount: 1 });
      };
      try {
        await page.goto(url);
        await page.evaluate(`localStorage.clear();localStorage.setItem('token',${JSON.stringify(token)});localStorage.setItem('hare:locale','zh-CN');localStorage.setItem('sidebar-width','240')`);
        await page.goto(url + (mobile ? '/m' : ''));
        const row = `[aria-label="文件夹 ${folder.name}"]`;
        await until(() => page.evaluate(`!!document.querySelector(${JSON.stringify(row)})`), 'folder visible');
        if (entry === 'plus') {
          const selector = row + ' button[aria-label="在这里新建会话"]';
          if (!mobile && folder.id === root.id) {
            for (let i = 0; i < 80 && !await page.evaluate(`document.activeElement.matches(${JSON.stringify(selector)})`); i++) {
              await page.s('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
              await page.s('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
            }
            assert.equal(await page.evaluate(`document.activeElement.matches(${JSON.stringify(selector)}) && document.activeElement.matches(':focus-visible') && getComputedStyle(document.activeElement).opacity==='1'`), true, 'keyboard reveals plus');
            await page.shot(path.join(output, 'desktop-keyboard.png'));
            await page.s('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
            await page.s('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
            await until(() => page.evaluate(`!!document.querySelector('[role=dialog]')`), 'keyboard opens form');
            await click('[role="dialog"] button', '取消');
          }
          const point = await page.evaluate(`(()=>{const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
          await page.s('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
          await page.shot(path.join(output, label + '-row.png'));
          await click(selector);
        }
        else {
          if (mobile) await click(`button[aria-label="文件夹操作 ${folder.name}"]`);
          else await click(row, undefined, true);
          await click(mobile ? 'button' : '.hare-pop > div', entry === 'panel' ? '项目面板' : '在这里新建会话…');
          if (entry === 'panel') {
            if (!mobile) await click('button[title="折叠侧边栏"]');
            await page.shot(path.join(output, label + '-panel.png'));
            await click('[data-folder-project-panel] button', '新建会话');
          }
        }
        await until(() => page.evaluate(`!!document.querySelector('[role="dialog"] input')`), 'launch form visible');
        await click('[role="dialog"] button', 'bash');
        await click('[role="dialog"] input');
        await page.s('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', modifiers: 4, windowsVirtualKeyCode: 65, commands: ['selectAll'] });
        await page.s('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', modifiers: 4, windowsVirtualKeyCode: 65 });
        await page.s('Input.insertText', { text: '/tmp/hare-directory-does-not-exist' });
        const beforeInvalid = iso.tmux(['list-sessions', '-F', '#{session_name}']).stdout;
        await click('[role="dialog"] button', '在这里启动');
        await until(() => page.evaluate(`document.querySelector('[role="dialog"] [role="alert"]')?.textContent === '目录不存在：/tmp/hare-directory-does-not-exist'`), 'inline missing-directory error');
        assert.equal(await page.evaluate(`document.activeElement === document.querySelector('[role="dialog"] input')`), true, 'directory receives focus');
        assert.equal(iso.tmux(['list-sessions', '-F', '#{session_name}']).stdout, beforeInvalid, 'failed launch leaves no session');
        await page.evaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
        await page.shot(path.join(output, label + '-missing-directory.png'));
        await page.s('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', modifiers: 4, windowsVirtualKeyCode: 65, commands: ['selectAll'] });
        await page.s('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', modifiers: 4, windowsVirtualKeyCode: 65 });
        await page.s('Input.insertText', { text: tmp });
        await page.shot(path.join(output, label + '-form.png'));
        assert.equal(await page.evaluate(`document.querySelector('[role=dialog] input').value`), tmp);
        const before = new Set(h.relay.getAllSessions().map(s => s.sessionId));
        await click('[role="dialog"] button', '在这里启动');
        await until(() => h.relay.getAllSessions().some(s => !before.has(s.sessionId) && store.folderOf('alice', 'workbox', s.sessionId) === folder.id), 'new session assigned to folder');
        const session = h.relay.getAllSessions().find(s => !before.has(s.sessionId));
        await until(() => h.relay.getAllSessions().some(s => s.sessionId === session.sessionId && s.cwd === fs.realpathSync(tmp)), 'shell reaches requested directory');
        assert.equal(iso.tmux(['has-session', '-t', '=cc-' + session.sessionId]).status, 0, 'real tmux session exists');
        results.push({ label, menu: true, form: true, created: true, assigned: true });
        console.log('PASS', label);
      } catch (error) {
        results.push({ label, error: String(error) });
        await page.shot(path.join(output, label + '-failure.png'));
        console.error('FAIL', label, error);
      } finally { await page.close(); }
    }
    fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify(results, null, 2));
    assert.ok(results.every(r => !('error' in r)), 'all launch scenarios pass');
  } finally {
    await chrome.close(); await vite.close(); client.disconnect(); pty.destroyAll();
    await h.close(); iso.kill(); fs.rmSync(tmp, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });

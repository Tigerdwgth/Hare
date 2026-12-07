// Build the frontend into a temporary directory, then pass that directory and
// a PNG output directory here. Uses an isolated shell, relay and Chrome profile.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import cdp from './cdp.js';
import harness from '../../../packages/server/tests/helpers/task-relay.js';
import { createIsolatedZmx } from '../../../tests/helpers/isolated-zmx.mts';
import { preview } from '../../../packages/server/frontend/node_modules/vite/dist/node/index.js';

const [build, out] = process.argv.slice(2);
assert(build && out, 'Supply the Vite build directory and PNG output directory.');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-quota-demo-'));
Object.assign(process.env, {
  HOME: home, HARE_HOME: path.join(home, '.hare'), CODEX_HOME: path.join(home, '.codex'),
  CLAUDE_CONFIG_DIR: path.join(home, '.claude'), XDG_CONFIG_HOME: path.join(home, '.config'),
  XDG_DATA_HOME: path.join(home, '.local/share'), CLAUDE_HOOKS_FEISHU_IPC_DIR: path.join(home, 'ipc'),
});
for (const key of ['TMUX', 'TMUX_PANE', 'ZMX_SESSION']) delete process.env[key];
const require = createRequire(import.meta.url);
type Page = Awaited<ReturnType<Awaited<ReturnType<typeof cdp.launch>>['newPage']>>;
const close: (() => unknown)[] = [() => fs.rmSync(home, { recursive: true, force: true })];

async function key(p: Page, name: 'Enter' | 'Escape' | 'Tab', shift = false) {
  for (const type of ['keyDown', 'keyUp']) await p.s('Input.dispatchKeyEvent', {
    type, key: name, code: name, modifiers: shift ? 8 : 0, windowsVirtualKeyCode: { Enter: 13, Tab: 9, Escape: 27 }[name],
    ...(name === 'Enter' && type === 'keyDown' && { text: '\r' }),
  });
}
const geometry = (p: Page) => p.evaluate(`(() => {
  const grid = document.querySelector('.xterm-screen');
  const {x,y,width,height} = grid.getBoundingClientRect();
  return { x, y, width, height, rows: grid.querySelectorAll('.xterm-rows > div').length };
})()`);

const minute = 60_000, at = Date.now();
const window = (id: string, minutes: number, remainingPercent: number, resetMinutes: number | null, label = '') =>
  ({ id, minutes, remainingPercent, label, resetsAt: resetMinutes === null ? null : at + resetMinutes * minute });
const account = (provider: string, user: string, plan: string, windows: ReturnType<typeof window>[]) =>
  ({ provider, accountKey: user, accountLabel: user + '@example.com', plan, windows, fetchedAt: at - 2 * minute });

try {
  const zmx = createIsolatedZmx();
  assert(zmx);
  zmx.useInProcess();
  close.push(() => zmx.kill());
  const workspace = path.join(home, 'notes');
  fs.mkdirSync(workspace);
  const rc = path.join(home, 'demo.bashrc');
  fs.writeFileSync(rc, [
    "PS1='alice@workbox ~/notes $ '",
    "printf '\\033[2J\\033[H\\n\\033[1m  Notes\\033[0m\\n\\n  README.md     weekly.md     archive/\\n\\n'",
  ].join('\n'));
  zmx.start('notes', ['/bin/bash', '--noprofile', '--rcfile', rc, '-i'], { cwd: workspace, env: { USER: 'alice', LOGNAME: 'alice' } });
  const password = randomBytes(20).toString('hex');
  const h = await harness.startTaskRelay({ users: [['alice', password, 'admin']], machines: ['workbox', 'laptop-a', 'gpubox1'] });
  close.push(() => h.stop());
  h.owners.setOwner('workbox', 'notes', 'alice');
  const { WsClient } = require('../../../lib/ws-client.js'), { PtyManager } = require('../../../lib/pty-manager.js');
  const daemon = new WsClient({ machineId: 'workbox', machineToken: h.tokens.workbox, url: 'ws://127.0.0.1:' + h.port + '/ws',
    ptyManager: new PtyManager(), defaultWorkDir: workspace });
  close.push(() => daemon.disconnect());
  daemon.connect();
  const config = { capabilities: ['quota/1'] };
  const laptop = await h.machine('laptop-a', [], config), gpu = await h.machine('gpubox1', [], config);
  const claude = account('claude', 'alice', 'Max', [window('five_hour', 300, 84, 77), window('seven_day', 10080, 68, 4092), window('seven_day_sonnet', 10080, 42, 4092, 'Sonnet')]);
  const codex = account('codex', 'kai', 'Plus', [window('primary', 300, 75, 133), window('secondary', 10080, 76, 1230)]);
  const samples = new Map([
    [laptop, [claude, { ...codex, fetchedAt: at - 18 * minute }]],
    [gpu, [claude, account('agy', 'bob', 'Pro', [window('gemini-weekly', 10080, 18, 1813, 'Gemini'), window('gemini-5h', 300, 100, null, 'Gemini')]),
      account('grok', 'alice', 'SuperGrok', [window('monthly', 43200, 83, 7892)]),
      account('opencode', 'kai', 'Go', [window('rolling', 300, 67, 111), window('weekly', 10080, 61, 2961), window('monthly', 43200, 74, 7892)])]],
  ]);
  let holdReplies = true;
  const pending = new Set<typeof laptop>();
  const report = (machine: typeof laptop, accounts: ReturnType<typeof account>[]) => {
    machine.send(JSON.stringify({ type: 'account_quota', accounts }));
    pending.delete(machine);
  };
  for (const [machine, accounts] of samples) {
    machine.on('message', raw => {
      const msg = JSON.parse(raw.toString());
      if (msg.type !== 'account_quota_refresh') return;
      pending.add(machine);
      if (!holdReplies) report(machine, accounts);
    });
  }
  const showQuotas = () => {
    holdReplies = false;
    for (const [machine, accounts] of samples) report(machine, accounts);
  };
  const origin = 'http://127.0.0.1:' + h.port;
  const server = await preview({ configFile: false, root: path.resolve('packages/server/frontend'), build: { outDir: path.resolve(build) },
    preview: { host: '127.0.0.1', port: 0, proxy: { '/api': origin, '/ws': { target: origin, ws: true } } },
    plugins: [{ name: 'demo-mobile', configurePreviewServer(s) { s.middlewares.use((req, _res, next) => {
      if (req.url?.split('?')[0] === '/m') req.url = req.url.replace('/m', '/mobile.html');
      next();
    }); } }],
  });
  close.push(() => server.close());
  const address = server.httpServer.address(); assert(address && typeof address !== 'string');
  const base = 'http://127.0.0.1:' + address.port;
  const chrome = await cdp.launch(['--no-sandbox']); close.push(() => chrome.close());
  fs.mkdirSync(out, { recursive: true });
  for (const mobile of [false, true]) {
    holdReplies = true;
    for (const machine of samples.keys()) report(machine, []);
    const name = mobile ? 'mobile' : 'desktop';
    const p = await chrome.newPage({ width: mobile ? 390 : 1440, height: mobile ? 844 : 900, scale: 1, mobile, dark: !mobile, isolated: true });
    try {
      const refreshes: object[] = [];
      p.on('Network.webSocketFrameSent', ({ response }) => {
        if (response.opcode !== 1) return;
        const msg = JSON.parse(response.payloadData);
        if (msg.type === 'account_quota_refresh') refreshes.push(msg);
      });
      await p.s('Network.setBypassServiceWorker', { bypass: true });
      await p.goto(base + '/favicon-32.png', 0);
      await p.evaluate('Object.assign(localStorage,' + JSON.stringify({ token: h.jwts.alice, 'hare:locale': 'zh-CN', theme: mobile ? 'light' : 'dark' }) + '); true');
      await p.goto(base + (mobile ? '/m' : '/') + '?open=workbox%3A%3Anotes', 0);
      await p.waitForEl('.xterm-screen');
      await p.evaluate('document.fonts.ready');
      const ready = Date.now() + 15000;
      while (!await p.evaluate("document.querySelector('.xterm-rows').textContent.includes('README.md')")) {
        if (Date.now() > ready) throw Error('Demo shell output did not arrive');
        await cdp.sleep(50);
      }
      assert.equal(await p.evaluate("document.querySelector('.quota-strip') === null"), true);
      const before = await geometry(p);
      await harness.waitFor(() => refreshes.length === 1, 'visible page refreshed after its initial snapshot');
      showQuotas();
      await p.waitForEl('.quota-segment:nth-child(5)');
      assert.deepEqual(await geometry(p), before);
      await p.shot(path.join(out, name + '-collapsed.png'));
      const scrollable = await p.evaluate("document.querySelector('.quota-scroll').scrollWidth > document.querySelector('.quota-scroll').clientWidth");
      if (mobile) {
        assert(scrollable, 'Five accounts must scroll within the narrow screen.');
        const point = await p.evaluate("(() => {const r = document.querySelector('.quota-strip').getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}})()");
        await p.s('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
        await p.s('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      } else {
        // xterm consumes Tab at the shell prompt. From the adjacent sidebar
        // control, walk backward through the page's real keyboard focus order.
        await p.evaluate("document.querySelector('.workspace-sidebar > button').focus()");
        for (let i = 0; i < 4 && !await p.evaluate("document.activeElement.matches('.quota-strip')"); i++) await key(p, 'Tab', true);
        assert(await p.evaluate("document.activeElement.matches('.quota-strip')"));
        await key(p, 'Enter');
      }
      await p.waitForEl('.quota-panel');
      await p.waitForEl('.quota-panel header button:not([aria-busy=true])');
      assert.deepEqual(await geometry(p), before);
      assert(await p.evaluate("document.querySelector('.quota-panel').innerText.includes('5 小时')"));
      assert(await p.evaluate("document.querySelector('.quota-panel').innerText.includes('数据已过期')"));
      await p.shot(path.join(out, name + '-expanded.png'));
      holdReplies = true;
      await p.clickEl('.quota-panel header button');
      await p.waitForEl('.quota-panel header button[aria-busy=true]');
      await harness.waitFor(() => pending.size === samples.size, 'forced refresh reached both demo machines');
      assert.deepEqual(refreshes, [{ type: 'account_quota_refresh' }, { type: 'account_quota_refresh' }, { type: 'account_quota_refresh', force: true }]);
      showQuotas();
      await p.waitForEl('.quota-panel header button:not([aria-busy=true])');
      await key(p, 'Escape');
      assert(await p.evaluate("!document.querySelector('.quota-panel') && document.activeElement.matches('.quota-strip')"));
      if (mobile) {
        const { x, y } = await p.evaluate("(() => {const r = document.querySelector('.quota-scroll').getBoundingClientRect(); return {x:r.right-8,y:r.y+r.height/2}})()");
        await p.s('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
        for (let i = 1; i <= 8; i++) await p.s('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x - 30 * i, y }] });
        await p.s('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        assert(await p.evaluate("document.querySelector('.quota-scroll').scrollLeft > 0 && !document.querySelector('.quota-panel')"));
      } else {
        for (const [position, endX] of [['left', 24], ['right', 1416], ['center', 720]] as const) {
          const { x, y } = await p.evaluate("(() => {const r = document.querySelector('.quota-strip').getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}})()");
          await p.s('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
          await p.s('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
          await p.s('Input.dispatchMouseEvent', { type: 'mouseMoved', x: endX, y, buttons: 1 });
          await p.s('Input.dispatchMouseEvent', { type: 'mouseReleased', x: endX, y, button: 'left', clickCount: 1 });
          await p.waitForEl('.account-quota[data-position="' + position + '"]');
          assert.equal(await p.evaluate("localStorage.getItem('accountQuotaPosition')"), position);
          assert(await p.evaluate("!document.querySelector('.quota-panel')"));
        }
      }
      assert.deepEqual(p.logs.filter(entry => entry.type === 'exception'), []);
      console.log(name, 'terminal dimensions before quota, collapsed and expanded', before);
    } finally { await p.close(); }
  }
} finally {
  for (const cleanup of close.reverse()) await cleanup();
}

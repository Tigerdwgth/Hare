// Real demo daemons and relay, built UI, and headless Chrome.
// Usage: node harness-shots.mts <demoDir> <buildDir> <outputDir>
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { preview } from '../../../packages/server/frontend/node_modules/vite/dist/node/index.js';
const require = createRequire(import.meta.url);
const { launch, sleep } = require('./cdp.js');

async function main() {
  const [demo, build, output] = process.argv.slice(2);
  const state = JSON.parse(fs.readFileSync(path.join(demo, 'state.json'), 'utf8'));
  const server = await preview({ configFile: false, root: path.resolve('packages/server/frontend'),
    build: { outDir: path.resolve(build) },
    plugins: [{ name: 'mobile-route', configurePreviewServer(s) {
      s.middlewares.use((req, _res, next) => { if (req.url === '/m' || req.url.startsWith('/m?')) req.url = req.url.replace('/m', '/mobile.html'); next(); });
    } }],
    preview: { host: '127.0.0.1', port: 0, proxy: {
      '/api': `http://127.0.0.1:${state.port}`, '/ws': { target: `ws://127.0.0.1:${state.port}`, ws: true },
    } },
  });
  const base = `http://127.0.0.1:${server.httpServer.address().port}`;
  const browser = await launch();
  fs.mkdirSync(output, { recursive: true });
  try {
    const page = await browser.newPage({ width: 1360, height: 850, scale: 2 });
    await page.goto(`${base}/favicon-32.png`);
    await page.evaluate(`localStorage.setItem('token', ${JSON.stringify(state.token)}); localStorage.setItem('hare:locale','zh-CN'); localStorage.setItem('sidebar-width','240')`);
    const mobile = await browser.newPage({ width: 390, height: 780, scale: 2, mobile: true });
    for (const theme of ['dark', 'light']) {
      await page.evaluate(`localStorage.setItem('theme', '${theme}')`);
      await page.goto(base);
      await wait(page, `document.querySelectorAll('.sess-item .session-harness').length === 6`);
      const identities = await page.evaluate(`[...document.querySelectorAll('.sess-item .session-harness')].map(e=>e.dataset.harness)`);
      assert.deepEqual([...new Set(identities)].sort(), ['claude','codex','gemini','opencode','shell']);
      await layout(page);
      await page.shot(path.join(output, `desktop-${theme}.png`));
      await page.evaluate(`[...document.querySelectorAll('button.tab-btn')].find(e=>e.textContent.startsWith('历史')).click()`);
      await wait(page, `document.querySelector('.hist-item .session-harness') !== null`);
      await layout(page);
      await page.shot(path.join(output, `history-${theme}.png`));
      await mobile.goto(`${base}/m`);
      await wait(mobile, `document.querySelectorAll('.session-harness').length >= 6`);
      await mobile.evaluate(`document.querySelector('button[aria-expanded="true"]')?.click()`);
      await layout(mobile);
      await mobile.shot(path.join(output, `mobile-${theme}.png`));
    }
    await page.goto(base);
    await wait(page, `document.querySelectorAll('.sess-item').length === 6`);
    // Exercise real status.js → IPC file → daemon → relay → both browsers.
    const noteBadge = `[...document.querySelectorAll('.sess-item')].find(e=>e.textContent.includes('notes')).querySelector('.session-harness').dataset.harness`;
    await hook('Stop', 'claude');
    await wait(page, `${noteBadge} === 'claude'`);
    await hook('Stop', 'codex');
    await wait(page, `${noteBadge} === 'codex'`);
    await hook('SessionEnd', 'codex');
    await wait(page, `${noteBadge} === 'shell'`);
    await mobile.goto(`${base}/m?open=workbox::notes`);
    await wait(mobile, `document.title === 'notes · workbox — Hare'`);
    assert.equal(await mobile.evaluate(`document.querySelector('.session-harness').dataset.harness`), 'shell');
    await mobile.shot(path.join(output, 'mobile-title.png'));
    assert.deepEqual(page.logs.filter(e => e.type === 'exception'), []);
    assert.deepEqual(mobile.logs.filter(e => e.type === 'exception'), []);
    await page.evaluate(`new Promise((resolve, reject) => {
      const ws = new WebSocket(location.origin.replace('http','ws') + '/ws?token=' + ${JSON.stringify(encodeURIComponent(state.token))});
      ws.onerror = reject;
      ws.onopen = () => ws.send(JSON.stringify({type:'create_folder', name:'Demo', parentId:null}));
      ws.onmessage = e => { const m=JSON.parse(e.data); if(m.type!=='project_folders') return;
        const folder=m.folders.find(f=>f.name==='Demo'); if(!folder) return;
        ws.send(JSON.stringify({type:'move_session',machineId:'workbox',sessionId:'docs-site',folderId:folder.id}));
        ws.send(JSON.stringify({type:'pin_session',machineId:'workbox',sessionId:'shop-web',pinned:true}));
        ws.onmessage=null; ws.close(); resolve(true);
      };
    })`);
    await wait(page, `document.querySelector('.folder-node .session-harness') !== null && document.querySelector('.pinned-toggle') !== null`);
    await layout(page);
    await page.shot(path.join(output, 'desktop-grouped.png'));
    await mobile.goto(`${base}/m`);
    await mobile.clickEl('[aria-label="会话列表"]');
    await mobile.evaluate(`document.querySelector('button[aria-expanded="true"]')?.click()`);
    await layout(mobile);
    await mobile.shot(path.join(output, 'mobile-grouped.png'));
    await language('en');
    await page.evaluate(`localStorage.setItem('hare:locale','en')`);
    await page.goto(base);
    await wait(page, `document.querySelector('[data-harness="shell"]').textContent === 'Terminal'`);
    await page.shot(path.join(output, 'desktop-english.png'));
    await language('zh-CN');
    // Existing website capture driver uses the same preview of this build.
    const proxyState = path.join(output, 'proxy'); fs.mkdirSync(proxyState, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(proxyState, 'state.json'), JSON.stringify({ ...state, port: server.httpServer.address().port }), { mode: 0o600 });
    await run(process.execPath, [path.resolve('website/tools/demo-screenshots/shots.js'), proxyState, path.join(output, 'website')]);
    fs.rmSync(proxyState, { recursive: true });
    console.log('Verified five harnesses, both themes, history, mobile title, and shell → Claude → Codex → shell over real hooks.');
  } finally {
    await browser.close();
    await new Promise<void>(resolve => server.httpServer.close(() => resolve()));
  }
  async function language(language: string) {
    const response = await fetch(`${base}/api/profile`, { method: 'PATCH', headers: {
      Authorization: `Bearer ${state.token}`, 'Content-Type': 'application/json',
    }, body: JSON.stringify({ language }) });
    assert.equal(response.ok, true, await response.text());
  }
  async function hook(event: string, agent: string) {
    const machine = path.join(demo, 'workbox');
    const sock = path.join(machine, 't.sock');
    const env = { ...process.env, HOME: path.join(machine, 'alice'), HARE_HOME: path.join(machine, 'alice/.hare'),
      CLAUDE_HOOKS_FEISHU_IPC_DIR: path.join(machine, 'ipc'), HARE_TMUX_SOCKET: sock, HARE_TMUX_CONF: '/dev/null',
      TMUX: `${sock},0,0`, TMUX_PANE: undefined, ZMX_SESSION: undefined, ZMX_DIR: path.join(machine, 'z') };
    // Select the demo shell by name; no input is sent to a real agent.
    const { execFileSync } = await import('node:child_process');
    env.TMUX_PANE = execFileSync('tmux', ['-S', sock, '-f', '/dev/null', 'display-message', '-p', '-t', '=notes:', '#{pane_id}'], { env: { ...env, TMUX: undefined }, encoding: 'utf8' }).trim();
    await run(process.execPath, [path.resolve('hooks/status.js')], env, JSON.stringify({ hook_event_name: event, hare_agent: agent, session_id: 'demo-shell-harness', cwd: env.HOME }));
  }
  async function wait(p, expression: string) {
    for (let i = 0; i < 100; i++) { if (await p.evaluate(expression)) return; await sleep(100); }
    throw new Error(`UI did not reach: ${expression}`);
  }
  async function layout(p) {
    const overflow = await p.evaluate(`([...document.querySelectorAll('.session-harness')].filter(e=>{const r=e.getBoundingClientRect(); const p=e.parentElement.getBoundingClientRect(); return r.left<p.left-1 || r.right>p.right+1 || r.right>innerWidth; })).map(e=>e.textContent)`);
    assert.deepEqual(overflow, []);
  }
}
function run(command: string, args: string[], env = process.env, input = '') {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ['pipe', 'inherit', 'inherit'] });
    child.stdin.end(input); child.on('error', reject);
    child.on('exit', code => code === 0 ? resolve() : reject(new Error(`${command}: ${code}`)));
  });
}
main().catch(error => { console.error(error); process.exitCode = 1; });

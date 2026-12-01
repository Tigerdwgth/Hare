// Usage: CHROME_PATH=... node composer-shots.mts <built-frontend> <shots-dir> [previous-release-root]
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { preview } from '../../../packages/server/frontend/node_modules/vite/dist/node/index.js';
import isolated from '../../../tests/helpers/isolated-tmux.js';
import { createDaemonRig, until } from '../../../tests/helpers/daemon-rig.mts';
import cdp from './cdp.js';

const require = createRequire(import.meta.url);
const [build, output, previous] = process.argv.slice(2);
const machine = 'workbox';
const session = 'docs-site';
const projectCommand = 'summarize-changes';
const projectOption = '[data-skill-group="agent"] [id$=":' + projectCommand + '"]';
const input = 'textarea[aria-label="终端输入框"]';
const readInput = `document.querySelector(${JSON.stringify(input)}).value`;
const options = '[role=listbox] [role=option]';
const tmpHome = fs.mkdtempSync('/tmp/hare-composer-home-');
Object.assign(process.env, {
  HOME: tmpHome, HARE_HOME: path.join(tmpHome, '.hare'), ZMX_DIR: path.join(tmpHome, 'z'),
  HARE_ZMX_DIR: path.join(tmpHome, 'z'), HARE_ZMX_GUARD: '1',
});
for (const key of ['TMUX', 'TMUX_PANE', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'XDG_CONFIG_HOME']) delete process.env[key];

async function main() {
  fs.mkdirSync(output, { recursive: true });
  const tmux = isolated.createIsolatedTmux('hare-demo-');
  assert.ok(tmux);
  const rig = await createDaemonRig({ machine, prefix: 'hare-composer-', zmx: null, tmux, owned: [] });
  const chrome = await cdp.launch();
  const server = await preview({
    root: path.resolve('packages/server/frontend'), configFile: false, build: { outDir: path.resolve(build) },
    plugins: [{ name: 'mobile-route', configurePreviewServer(s) {
      s.middlewares.use((req, _res, next) => { req.url = req.url?.replace(/^\/m(?=[?]|$)/, '/mobile.html'); next(); });
    } }],
    preview: { host: '127.0.0.1', port: 0, proxy: {
      '/api': rig.relay.httpBase, '/ws': { target: rig.relay.wsUrl, ws: true },
    } },
  });
  const base = 'http://127.0.0.1:' + server.httpServer.address().port;
  const extra = { ZMX_DIR: path.join(rig.data, 'z'), HARE_ZMX_DIR: path.join(rig.data, 'z'), HARE_ZMX_GUARD: '1' };
  try {
    const password = randomBytes(20).toString('hex');
    await require('../../../packages/server/auth.js').createUser('alice', password, 'user');
    const owners = require('../../../packages/server/session-owners.js');
    const project = path.join(rig.home, 'docs');
    const commands = path.join(project, '.claude/commands');
    fs.mkdirSync(commands, { recursive: true });
    fs.writeFileSync(path.join(commands, projectCommand + '.md'), '---\ndescription: Summarize this project’s changes\n---\nSummarize the changes.');
    fs.mkdirSync(extra.ZMX_DIR);
    for (const id of [session, 'review', 'notes']) owners.setOwner(machine, id, 'alice');
    rig.writeConfig({ terminal: { backend: 'tmux' } });
    // The demo process identifies itself in the start command. It only displays sample terminal output.
    const args = ['new-session', '-d', '-s', session, '-x', '130', '-y', '35', '-c', project,
      'env', 'DEMO_SCRIPT=docs-site', 'DEMO_REPO_ROOT=' + path.resolve('.'), process.execPath,
      path.join(import.meta.dirname, 'demo-agent.js'), '--as', 'claude'];
    const started = tmux.tmux(args, { env: rig.env(extra) });
    assert.equal(started.status, 0, started.stderr);
    tmux.startIdleSession('review', project);
    tmux.startIdleSession('notes', project);
    assert.equal(tmux.tmux(['set-option', '-g', 'status', 'off']).status, 0);
    await rig.startDaemon(extra);
    await until(() => rig.sessionOf(session), 'active demo session');
    const { body } = await rig.relay.request('POST', '/api/login', { body: { username: 'alice', password } });
    const token = body.token;
    assert.equal((await rig.relay.request('PATCH', '/api/profile', { token, body: { language: 'zh-CN' } })).status, 200);

    async function verify(mobile: boolean, old = false) {
      const p = await chrome.newPage({ width: mobile ? 390 : 1360, height: mobile ? 844 : 850, scale: 1, mobile, isolated: true });
      const label = mobile ? 'mobile' : 'desktop';
      const seen: string[] = [];
      try {
        await p.goto(base + '/favicon-32.png', 0);
        await p.evaluate(`localStorage.setItem('token', ${JSON.stringify(token)});localStorage.setItem('hare:locale','zh-CN')`);
        await p.goto(base + (mobile ? '/m' : '/') + '?open=' + encodeURIComponent(machine + '::' + session));
        const wait = (expression: string) => until(() => p.evaluate(expression), expression,
          15000, () => JSON.stringify(p.logs.filter(l => l.type === 'exception')));
        const has = (selector: string) => wait(`!!document.querySelector(${JSON.stringify(selector)})`);
        const key = async (name: string, code: number) => {
          for (const type of ['keyDown', 'keyUp']) {
            await p.s('Input.dispatchKeyEvent', { type, key: name, code: name, windowsVirtualKeyCode: code });
          }
        };
        const replaceInput = async (value: string) => {
          await p.evaluate(`{const el=document.querySelector(${JSON.stringify(input)});el.focus();el.select()}`);
          await p.s('Input.insertText', { text: value });
        };
        const click = async (selector: string) => {
          const point = await p.evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2}})()`);
          if (mobile) {
            await p.s('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
            await p.s('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
          } else {
            for (const type of ['mousePressed', 'mouseReleased']) await p.s('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...point });
          }
        };
        await has(input);
        for (const b of rig.relay.relay.browsers.values()) {
          if (b.user.username === 'alice') b.ws.on('message', raw => seen.push(raw.toString()));
        }
        const requests = () => seen.map(raw => JSON.parse(raw)).filter(m => m.type === 'list_agent_skills').length;
        await replaceInput('Draft');
        await replaceInput('/');
        await has(options);
        if (old) {
          await wait(`document.querySelector('[data-skill-group=agent]').textContent.includes('过旧')`);
          assert.equal(requests(), 0);
          assert.ok(await p.evaluate(`document.querySelector('[id$="-send"]').disabled === false`));
          return;
        }
        await has(projectOption);
        assert.equal(requests(), 1);
        await p.shot(path.join(output, label + '-menu.png'));
        await p.s('Input.insertText', { text: 'hare_send' });
        await has('[id$="-send"]');
        assert.equal(requests(), 1, 'typing a query reuses the menu request');
        if (mobile) await click('[id$="-send"]');
        else await key('Tab', 9);
        await has('[id$="workbox/review"]');
        assert.match(await p.evaluate(readInput), /hare msg send @ /);
        await p.shot(path.join(output, label + '-sessions.png'));
        await click('[id$="workbox/review"]');
        assert.match(await p.evaluate(readInput), /hare msg send .*workbox\/review/);
        await replaceInput('/' + projectCommand);
        await has(projectOption);
        if (mobile) await click(projectOption);
        else await key('Enter', 13);
        assert.equal(await p.evaluate(readInput), '/' + projectCommand + ' ');
        assert.equal(requests(), 2);
        await key('Enter', 13);
        const writes = seen.map(raw => JSON.parse(raw)).filter(m => m.type === 'terminal_input').map(m => Buffer.from(m.data, 'base64').toString());
        assert.ok(writes.join('').includes('/' + projectCommand + ' '), 'inserted agent command reached the terminal');
        assert.ok(!writes.join('').includes('\x03'), 'composer sends without an interrupt');
        await replaceInput('/hare_annotation');
        await has('[id$="-annotationList"]');
        await click('[id$="-annotationList"]');
        await has('[id$="-workbox"]');
        await click('[id$="-workbox"]');
        assert.match(await p.evaluate(readInput), /hare annotations list --machine .*workbox/);
        await replaceInput('/预览迁移计划');
        await has('[id$="-migrationPlan"]');
        await click('[id$="-migrationPlan"]');
        await has('[id$="workbox/review"]');
        await click('[id$="workbox/review"]');
        await has('[id$="-workbox"]');
        await click('[id$="-workbox"]');
        assert.match(await p.evaluate(readInput), /hare agents migrate ['"]?workbox\/review['"]? --to ['"]?workbox['"]? --dry-run/);
        assert.deepEqual(p.logs.filter(e => e.type === 'exception'), []);
      } finally { await p.close(); }
    }
    await verify(false);
    await verify(true);
    if (previous) {
      await rig.stopDaemon();
      const child = spawn(process.execPath, [path.resolve(previous, 'bin/cli.js'), '--daemon', 'start', '--foreground'],
        { env: rig.env(extra), stdio: 'ignore' });
      const exited = once(child, 'exit');
      try {
        await until(() => rig.sessionOf(session), 'previous release session');
        await verify(false, true);
      } finally { if (child.exitCode === null) child.kill('SIGTERM'); await exited; }
    }
    console.log('Verified desktop and mobile composer discovery, session and machine completion, and agent command submission.'
      + (previous ? ' Verified previous-release daemon UI.' : ''));
  } finally {
    await chrome.close();
    await server.close();
    tmux.kill();
    await rig.close();
  }
}
try { await main(); } finally { fs.rmSync(tmpHome, { recursive: true, force: true }); }

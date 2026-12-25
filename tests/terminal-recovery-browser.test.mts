import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import cdp from '../website/tools/demo-screenshots/cdp.js';
import { createDaemonRig, sleep, until } from './helpers/daemon-rig.mts';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { createIsolatedZmx, zmxSkipReason } from './helpers/isolated-zmx.mts';
import { serveFrontend } from './helpers/serve-frontend.mts';

const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
const interactive = [process.execPath, path.join(import.meta.dirname, 'fixtures', 'line-agent.js')].map(quote).join(' ');

test('Chromium reconnects its saved terminal to the original conversation and launches another terminal during recovery', {
  skip: zmxSkipReason() || (!fs.existsSync(chrome) && 'Chromium unavailable'),
}, async t => {
  const cleanup = new FixtureCleanup();
  t.after(() => cleanup.close());
  const zmx = createIsolatedZmx()!;
  cleanup.defer(() => zmx.kill());
  const rig = await createDaemonRig({ machine: 'workbox', prefix: 'hare-resume-', zmx, owned: [] });
  cleanup.defer(() => rig.close());
  rig.writeConfig({ agentRestore: { commands: { claude: interactive + ' --resume {id}' } } });
  const env = { CLAUDE_CONFIG_DIR: path.join(rig.home, '.claude'), LINE_AGENT_STORE: '1', LINE_AGENT_LOG: path.join(rig.data, 'turns') };
  await rig.startDaemon(env);
  await serveFrontend(rig.relay.server, rig.data);
  const browser = await cdp.launch(['--no-proxy-server']);
  cleanup.defer(() => browser.close());
  const page = await browser.newPage({ width: 1280, height: 800, signal: t.signal });
  const mobile = await browser.newPage({ width: 390, height: 800, mobile: true, signal: t.signal });
  const mobileOpens: string[] = [];
  const mobileFrames: string[] = [];   // what the phone page sent, for the report when its text gets lost
  mobile.on('Network.webSocketFrameSent', ({ response }: { response: { payloadData: string } }) => {
    const frame = JSON.parse(response.payloadData);
    if (frame.type === 'open_terminal') mobileOpens.push(frame.sessionId);
    if (/terminal|size/.test(frame.type)) mobileFrames.push(`${new Date().toISOString()} ${response.payloadData.slice(0, 200)}`);
  });
  const opens: string[] = [];
  page.on('Network.webSocketFrameSent', ({ response }: { response: { payloadData: string } }) => {
    const frame = JSON.parse(response.payloadData);
    if (frame.type === 'open_terminal') opens.push(frame.sessionId);
  });
  const login = await rig.relay.request('POST', '/api/login', { body: { username: 'admin', password: 'admin-pass' } });
  assert.equal(login.status, 200);
  assert.equal((await rig.relay.request('PATCH', '/api/profile', { token: login.body.token, body: { language: 'en' } })).status, 200);
  await page.goto(rig.relay.httpBase + '/favicon-32.png', 0);
  await page.evaluate(`localStorage.setItem('token', ${JSON.stringify(login.body.token)})`);
  await page.goto(rig.relay.httpBase, 0);
  async function launchBash() {
    await page.waitForEl('button[aria-label="New"]');
    await page.clickEl('button[aria-label="New"]');
    await page.waitForEl('[role=dialog] input');
    await page.clickEl('[role=dialog] button', 'bash');
    await page.evaluate("document.querySelector('[role=dialog] input').select()");
    await page.s('Input.insertText', { text: rig.data });
    await page.clickEl('[role=dialog] button', 'Launch here');
  }
  await launchBash();
  await page.waitForEl('[data-terminal-heading]');
  const sessionId = await until(() => opens[0], 'browser opened the terminal');
  const real = 'cc-' + sessionId;
  await mobile.goto(rig.relay.httpBase + '/m?open=' + encodeURIComponent('workbox::' + sessionId), 0);
  await until(() => mobileOpens.includes(sessionId), 'mobile tab opened the original terminal');
  await mobile.goto(rig.relay.httpBase + '/favicon-32.png', 0);
  zmx.type(real, 'exec ' + interactive);
  await until(() => zmx.screen(real).includes('line-agent 就绪'), 'interactive command is ready');
  zmx.type(real, '暗号是 amber');
  const id = await until(() => rig.bindings()[real]?.conversationId, 'daemon recorded the conversation ID');
  const record = path.join(env.CLAUDE_CONFIG_DIR, 'projects', rig.data.replace(/[^A-Za-z0-9]/g, '-'), id + '.jsonl');
  await until(() => fs.existsSync(record), 'first turn saved to disk');
  const bytes = fs.readFileSync(record);
  assert.equal(JSON.parse(bytes.toString()).sessionId, id);
  await rig.stopDaemon();
  assert.equal(zmx.zmx(['kill', real]).status, 0);
  await until(() => !zmx.names().length, 'original terminal was lost');

  // Keep recovery inside its real transcript read until Chromium has sent both opens.
  const archive = record + '.saved';
  fs.renameSync(record, archive);
  assert.equal(spawnSync('mkfifo', [record]).status, 0);
  await rig.startDaemon(env);
  const writer = await until(() => {
    try { return fs.openSync(record, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENXIO') return undefined;
      throw error;
    }
  }, 'recovery is reading the original transcript');
  let launched: string;
  try {
    const mark = mobileOpens.length;
    await mobile.goto(rig.relay.httpBase + '/m', 0);
    await until(() => mobileOpens.slice(mark).includes(sessionId), 'saved tab reconnected while recovery was blocked');
    await launchBash();
    launched = await until(() => opens.find(other => other !== sessionId), 'user submitted a separate launch');
    assert.deepEqual(zmx.names(), [], 'no replacement terminal may be created ahead of recovery');
    // Startup may take minutes. The normal 15-second launch deadline only starts on dispatch.
    await sleep(15500);
    assert.equal(await page.evaluate("document.querySelector('[role=dialog] [role=alert]')?.textContent || ''"), '');
    fs.renameSync(archive, record);
    fs.writeSync(writer, bytes);
  } finally { fs.closeSync(writer); }
  await until(() => rig.sessionOf(sessionId) && rig.sessionOf(launched), 'both recovered and requested terminals were published', 30000, () => rig.logSince());
  assert.deepEqual(zmx.names().sort(), [real, 'cc-' + launched].sort());
  assert.equal(rig.bindings()[real]?.conversationId, id);
  assert.match(zmx.zmx(['get', real]).stdout, new RegExp('hare\\.recovery=' + id));
  const editor = 'textarea[aria-label="Terminal input box"]';
  await mobile.waitForEl('.mobile-key-scroll-wrap:enabled');
  await mobile.evaluate(`document.querySelector('${editor}').focus()`);
  await mobile.s('Input.insertText', { text: '暗号是什么' });
  await mobile.s('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await mobile.s('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  const answered = () => fs.readFileSync(env.LINE_AGENT_LOG, 'utf8').includes('"answer":"暗号是 amber"');
  await until(answered, 'restored conversation remembers its previous turn').catch(async error => {
    const composer = await mobile.evaluate(`(() => { const el = document.querySelector('${editor}'); return { value: el?.value, readOnly: el?.readOnly, focused: el === document.activeElement }; })()`);
    throw new Error(`${error.message}\n${JSON.stringify({ composer, mobileFrames: mobileFrames.slice(-12), screen: zmx.screen(real).slice(-600), turns: fs.readFileSync(env.LINE_AGENT_LOG, 'utf8').slice(-600) }, null, 2)}\n${rig.logSince()}`);
  });
  await until(() => page.evaluate("document.querySelector('[role=dialog]') === null"), 'browser accepted the new session');
});

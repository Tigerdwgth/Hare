// The input box below a terminal, in real Chrome against a real relay, daemon and zmx, with a TCP proxy standing for the network.
// What the program in the terminal received is read from the file it writes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { once } from 'node:events';
import type { TestContext } from 'node:test';
import cdp from '../../website/tools/demo-screenshots/cdp.js';
import { startProxy } from './connection-proxy.mts';
import { createDaemonRig } from './daemon-rig.mts';
import type { FixtureCleanup } from './fixture-cleanup.mts';
import { createIsolatedZmx, zmxSkipReason } from './isolated-zmx.mts';
import { serveFrontend } from './serve-frontend.mts';

const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
export const typingSkipReason = () => zmxSkipReason() || (!fs.existsSync(chrome) && 'Chrome unavailable');
export const BOX = 'textarea[data-terminal-composer]';
export const MAYBE_LOST = 'That line may not have arrived. It is back in the box; check before sending again';
export const NOT_CONNECTED = 'Not connected. Send it once you are back online';
export const NOT_UPLOADED = 'A file did not upload. Retry or remove it, then send';
export const DEVICES = ['desktop', 'phone'] as const;
type Device = typeof DEVICES[number];

/** The one on the screen: sessions opened before keep their terminal, hidden, and a hidden one is not drawn */
const shown = (selector: string) => `[...document.querySelectorAll('${selector}')].find(el => el.checkVisibility())`;

/** Takes pasted text in brackets, as agents do. Shows its history, 120 lines and a question; keeps every byte it is given */
const receiver = `
  const fs = require('node:fs');
  process.stdin.setRawMode(true);
  process.stdout.write('\\x1b[?2004h');
  for (let left = Number(process.argv[2]); left > 0; left--) process.stdout.write(require('node:crypto').randomBytes(45).toString('base64') + '\\r\\n');
  for (let i = 1; i <= 120; i++) process.stdout.write('line ' + i + ';\\r\\n');
  process.stdout.write('Do you want to proceed?\\r\\n> 1. Yes\\r\\n  2. No\\r\\n');
  process.stdin.on('data', bytes => { fs.appendFileSync(process.argv[1] + '.in', bytes); });
`;

async function freePort() {
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as net.AddressInfo;
  server.close();
  await once(server, 'close');
  return port;
}

/** @param sessions each runs the program above; `history` is how many lines of noise come before the 120, by session */
export async function startTypingFixture(cleanup: FixtureCleanup, sessions: string[], history: Record<string, number> = {}) {
  const zmx = createIsolatedZmx()!;
  cleanup.defer(() => zmx.kill());
  const rig = await createDaemonRig({ machine: 'workbox', prefix: 'hare-drops-', zmx, owned: sessions });
  cleanup.defer(() => rig.close());
  const directPort = await freePort();
  const directProxy = await startProxy(directPort);
  cleanup.defer(() => directProxy.close());
  rig.writeConfig({ directTerminal: { host: '127.0.0.1', port: directPort, advertise: [`ws://127.0.0.1:${directProxy.port}/`] } });
  fs.writeFileSync(path.join(rig.data, 'plan.md'), '# Plan\n\n' + 'Some text about the release.\n\n'.repeat(60));
  for (const name of sessions) zmx.start('cc-' + name, [process.execPath, '-e', receiver, path.join(rig.data, name), String(history[name] ?? 0)], { cwd: rig.data, env: rig.env() });
  await serveFrontend(rig.relay.server, rig.data);
  await rig.startDaemon();
  const proxy = await startProxy(Number(new URL(rig.relay.httpBase).port));
  cleanup.defer(() => proxy.close());
  const browser = await cdp.launch(['--no-proxy-server']);
  cleanup.defer(() => browser.close());
  const token = (await rig.relay.request('POST', '/api/login', { body: { username: 'admin', password: 'admin-pass' } })).body.token;
  assert.equal((await rig.relay.request('PATCH', '/api/profile', { token, body: { language: 'en' } })).status, 200);

  async function open(t: TestContext, session: string, { device = 'desktop' as Device, direct = false, ready = true } = {}) {
    if (!direct) directProxy.cut({ then: 'refuse' });   // the terminal falls back to the relay
    else directProxy.accept();
    proxy.accept();
    const mobile = device === 'phone';
    const page = await browser.newPage({ width: mobile ? 390 : 1300, height: 844, mobile, scale: 1, isolated: true, signal: t.signal });
    t.after(() => page.close());
    let connections = 0;
    let unanswered = 0, pings = 0;
    const frames: { type: string; sessionId?: string }[] = [];
    page.on('Network.webSocketCreated', ({ url }: { url: string }) => { if (url.includes(`:${proxy.port}/`)) { connections += 1; unanswered = 0; } });
    page.on('Network.webSocketFrameSent', ({ response }: { response: { payloadData: string } }) => {
      const frame = JSON.parse(response.payloadData);
      frames.push(frame);
      if (frame.type === 'list_session_questions') unanswered += 1;
      if (frame.type === 'ping') pings += 1;   // the same over the direct connection
    });
    page.on('Network.webSocketFrameReceived', ({ response }: { response: { payloadData: string } }) => {
      if (response.payloadData.startsWith('{"type":"session_questions"')) unanswered -= 1;
      if (response.payloadData === '{"type":"pong"}') pings -= 1;
    });
    const origin = `http://127.0.0.1:${proxy.port}`;
    await page.goto(origin + '/favicon-32.png', 0);
    await page.evaluate(`Object.assign(localStorage, ${JSON.stringify({ token, 'hare:locale': 'en' })}); true`);
    const url = `${origin}${mobile ? '/m' : '/'}?open=workbox%3A%3A${session}`;
    await page.goto(url, 0);
    const wait = (check: () => void | Promise<void>, timeout = 15_000) => t.waitFor(check, { timeout, interval: 40 });
    const evaluate = (expression: string) => page.evaluate(expression);
    const p = {
      page, wait, evaluate, frames,
      connections: () => connections,
      /** Every line sent so far is known to have arrived */
      answered: () => wait(() => assert.ok(unanswered <= 0 && pings <= 0)),
      value: () => evaluate(`document.querySelector('${BOX}').value`) as Promise<string>,
      notice: () => evaluate(`document.querySelector('[data-composer-notice]')?.textContent ?? ''`) as Promise<string>,
      /** What the line above the terminal reads. A bar of its own would take height from the terminal, so there must be none */
      title: async () => {
        assert.equal(await evaluate(`!!document.querySelector('.reconnect-banner')`), false);
        return await evaluate(`${shown('[data-terminal-heading], .mobile-header')}.innerText`) as string;
      },
      received: () => fs.existsSync(path.join(rig.data, session + '.in')) ? fs.readFileSync(path.join(rig.data, session + '.in'), 'utf8') : '',
      write: async (text: string) => {
        await evaluate(`document.querySelector('${BOX}').focus()`);
        await page.s('Input.insertText', { text });
      },
      enter: async () => {
        for (const type of ['keyDown', 'keyUp']) await page.s('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, ...type === 'keyDown' && { text: '\r' } });
      },
      /** The terminal shows the end of the program's output, has taken the focus as it does once on the desktop, and a line sent now would be followed up */
      ready: () => wait(async () => {
        assert.match(await evaluate(`${shown('.xterm-rows')}?.textContent ?? ''`), /2\. No/);
        assert.equal(await evaluate(`!!${shown('.mobile-key-scroll-wrap:enabled, .terminal-toolbar:enabled')}`), true);
        assert.equal(mobile || await evaluate(`document.activeElement.matches('textarea')`), true);
      }),
      /** A new page in the same tab, at the session again */
      reload: async ({ ready = true } = {}) => {
        await page.goto(url, 0);
        if (ready) await p.ready();
      },
      pickFile: async (file: string) => {
        const { root } = await page.s('DOM.getDocument');
        const { nodeId } = await page.s('DOM.querySelector', { nodeId: root.nodeId, selector: 'input[type=file]' });
        await page.s('DOM.setFileInputFiles', { nodeId, files: [file] });
      },
    };
    if (ready) await p.ready();
    return p;
  }
  return { zmx, rig, proxy, directProxy, open };
}

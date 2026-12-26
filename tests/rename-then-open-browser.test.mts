// tests/rename-then-open-browser.test.mts — 改名的回执刚到就点那一行：要打开新名字的会话，电脑版和手机版都一样。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import cdp from '../website/tools/demo-screenshots/cdp.js';
import { createDaemonRig } from './helpers/daemon-rig.mts';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { createIsolatedZmx, zmxSkipReason } from './helpers/isolated-zmx.mts';
import { serveFrontend } from './helpers/serve-frontend.mts';

const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

// 在页面处理完 session_renamed 的同一个任务里点击：监听器挂在页面自己的后面，不靠碰时机。
const CLICK_ON_RECEIPT = `
  const Native = WebSocket;
  window.WebSocket = class extends Native {
    constructor(...args) {
      super(...args);
      setTimeout(() => this.addEventListener('message', event => {
        if (typeof event.data !== 'string' || JSON.parse(event.data).type !== 'session_renamed') return;
        const name = document.querySelector('.sess-name');
        window.clickedName = name.textContent;
        name.click();
      }));
    }
  };`;

type Page = Awaited<ReturnType<Awaited<ReturnType<typeof cdp.launch>>['newPage']>>;

async function renameOnDesktop(page: Page, name: string) {
  await page.evaluate("document.querySelector('.sess-item').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))");
  await page.waitForEl('[role=menuitem]');
  await page.clickEl('[role=menuitem]', 'Rename');
  await page.waitForEl('.sess-item input:focus');
  await page.s('Input.insertText', { text: name });
  await page.s('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await page.s('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
}

async function renameOnPhone(page: Page, name: string) {
  await page.clickEl('button[aria-label="Session actions"]');
  await page.waitForEl('[role=dialog] button');
  // 菜单项里标题和说明是两行，只按标题认
  assert.equal(await page.evaluate(`(() => {
    const items = [...document.querySelectorAll('[role=dialog] button')].filter(item => item.textContent.startsWith('Rename'));
    items[0]?.click();
    return items.length;
  })()`), 1);
  await page.waitForEl('[role=dialog] input');
  await page.evaluate("document.querySelector('[role=dialog] input').select()");
  await page.s('Input.insertText', { text: name });
  await page.s('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await page.s('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
}

test('A session opened the moment its rename arrives opens under the new name', {
  skip: zmxSkipReason() || (!fs.existsSync(chrome) && 'Chromium unavailable'),
}, async t => {
  const cleanup = new FixtureCleanup();
  t.after(() => cleanup.close());
  const zmx = createIsolatedZmx()!;
  cleanup.defer(() => zmx.kill());
  const rig = await createDaemonRig({ machine: 'workbox', prefix: 'hare-rename-', zmx, owned: [] });
  cleanup.defer(() => rig.close());
  rig.writeConfig();
  await serveFrontend(rig.relay.server, rig.data);
  const browser = await cdp.launch(['--no-proxy-server']);
  cleanup.defer(() => browser.close());
  const { token } = (await rig.relay.request('POST', '/api/login', { body: { username: 'admin', password: 'admin-pass' } })).body;
  assert.equal((await rig.relay.request('PATCH', '/api/profile', { token, body: { language: 'en' } })).status, 200);
  zmx.start('draft', ['bash']);
  await rig.startDaemon();

  for (const [view, path, size, rename, from, to] of [
    ['desktop', '/', { width: 1280, height: 800 }, renameOnDesktop, 'draft', 'work-notes'],
    ['phone', '/m', { width: 390, height: 844, mobile: true }, renameOnPhone, 'work-notes', 'lab-notes'],
  ] as const) {
    await t.test(view, async t => {
      const page = await browser.newPage({ ...size, signal: t.signal });
      await page.goto(rig.relay.httpBase + '/favicon-32.png', 0);
      await page.evaluate(`localStorage.clear(); localStorage.setItem('token', ${JSON.stringify(token)})`);
      await page.s('Page.addScriptToEvaluateOnNewDocument', { source: CLICK_ON_RECEIPT });
      await page.goto(rig.relay.httpBase + path, 0);
      await page.waitForEl('.sess-name');
      assert.equal(await page.evaluate("document.querySelector('.sess-name').textContent"), from);

      const opened: string[] = [], output: string[] = [];
      const collect = (type: string, into: string[]) => ({ response }: { response: { payloadData: string } }) => {
        if (!response.payloadData.startsWith('{')) return;
        const message = JSON.parse(response.payloadData);
        if (message.type === type) into.push(message.sessionId);
      };
      page.on('Network.webSocketFrameSent', collect('open_terminal', opened));
      page.on('Network.webSocketFrameReceived', collect('pty_data', output));
      await rename(page, to);

      await t.waitFor(async () => assert.equal(await page.evaluate('window.clickedName'), to), { timeout: 15_000 });
      await t.waitFor(() => assert.ok(output.includes(to), `opened: ${opened}`), { timeout: 15_000 });
      assert.deepEqual([...new Set(opened)], [to]);
      assert.doesNotMatch(String(await page.evaluate('document.body.innerText')), /This session has ended/);
      assert.deepEqual(page.logs.filter((entry: { type: string }) => entry.type === 'exception'), []);
      await page.close();
    });
  }
});

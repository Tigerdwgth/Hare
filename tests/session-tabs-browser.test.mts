// tests/session-tabs-browser.test.mts — 会话标签放到顶部（docs/appearance.md）：真 Chrome、真 relay、真 daemon、三个真会话。
// 从设置里换到顶部、拖动换位、刷新、键盘、中键关闭、放回左侧；终端在这当中不重建、不重开，尺寸最多变一次。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import cdp from '../website/tools/demo-screenshots/cdp.js';
import { createDaemonRig, sleep } from './helpers/daemon-rig.mts';
import { terminalInItsFont } from './helpers/eventually.mts';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { createIsolatedZmx, zmxSkipReason } from './helpers/isolated-zmx.mts';
import { serveFrontend } from './helpers/serve-frontend.mts';

const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const NAMES = ['alpha', 'beta', 'gamma'];
const KEYS: Record<string, number> = { ArrowRight: 39, ArrowLeft: 37, ArrowDown: 40, Home: 36, End: 35, Enter: 13, Escape: 27, Delete: 46 };

test('Session tabs at the top: choose, reorder, reload, keyboard, close and back', {
  skip: zmxSkipReason() || (!fs.existsSync(chrome) && 'Chromium unavailable'),
}, async t => {
  const cleanup = new FixtureCleanup();
  t.after(() => cleanup.close());
  const zmx = createIsolatedZmx()!;
  cleanup.defer(() => zmx.kill());
  const rig = await createDaemonRig({ machine: 'workbox', prefix: 'hare-tabs-', zmx, owned: [] });
  cleanup.defer(() => rig.close());
  rig.writeConfig();
  await serveFrontend(rig.relay.server, rig.data);
  const browser = await cdp.launch(['--no-proxy-server']);
  cleanup.defer(() => browser.close());
  const { token } = (await rig.relay.request('POST', '/api/login', { body: { username: 'admin', password: 'admin-pass' } })).body;
  assert.equal((await rig.relay.request('PATCH', '/api/profile', { token, body: { language: 'en' } })).status, 200);
  for (const name of NAMES) zmx.start(name, ['bash']);
  await rig.startDaemon();

  const page = await browser.newPage({ width: 1280, height: 800, signal: t.signal });
  await page.goto(rig.relay.httpBase + '/favicon-32.png', 0);
  await page.evaluate(`localStorage.clear(); localStorage.setItem('token', ${JSON.stringify(token)})`);
  const sent: { type: string; sessionId: string; data?: string; declare?: boolean }[] = [], output = new Set<string>();
  const messages = (into: (message: { type: string; sessionId: string }) => void) => ({ response }: { response: { payloadData: string } }) => {
    if (response.payloadData.startsWith('{')) into(JSON.parse(response.payloadData));
  };
  page.on('Network.webSocketFrameSent', messages(message => { sent.push(message); }));
  page.on('Network.webSocketFrameReceived', messages(message => { if (message.type === 'pty_data') output.add(message.sessionId); }));
  const count = (type: string) => sent.filter(message => message.type === type).length;

  const eventually = (check: () => Promise<void> | void) => t.waitFor(check, { timeout: 15_000 });
  /** 面板显示出来约 100 ms 后把尺寸再报一次（网页字体晚到也会报）：等它报过再开始数，否则机器一慢就数进后面的步骤里 */
  const sizeDeclared = (name: string) => eventually(() => assert.ok(sent.some(message => message.type === 'terminal_resize' && message.sessionId === name && message.declare), `no size from ${name}`));
  const resizedOnce = async () => {
    const sizes = () => sent.filter(message => message.type === 'terminal_resize');
    await eventually(() => assert.ok(sizes().length));
    await sleep(500);
    assert.equal(sizes().length, 1, JSON.stringify(sizes()));
  };
  const tabs = () => page.evaluate("[...document.querySelectorAll('[data-session-tabs] [role=tab]')].map(tab => tab.querySelector('.session-tab-name').textContent)") as Promise<string[]>;
  const selected = () => page.evaluate("document.querySelector('[data-session-tabs] [aria-selected=true] .session-tab-name')?.textContent ?? null");
  const focus = () => page.evaluate("document.activeElement.closest('.xterm') ? 'terminal' : document.activeElement.querySelector('.session-tab-name')?.textContent ?? document.activeElement.tagName");
  const saved = () => page.evaluate("JSON.parse(localStorage.getItem('openTerminals')).map(tab => tab.sessionId)");
  const sidebarWidth = () => page.evaluate("document.querySelector('.workspace-sidebar').getBoundingClientRect().width");
  /** 记下每个终端的 DOM 节点，之后核对还是不是同一个 */
  const markTerminals = () => page.evaluate("window.marked = [...document.querySelectorAll('.xterm')]; window.moves = 0; new MutationObserver(list => { for (const m of list) for (const n of m.removedNodes) if (n.querySelector?.('.xterm')) window.moves++; }).observe(document.body, { childList: true, subtree: true }); marked.length");
  const sameTerminals = () => page.evaluate("marked.every(node => node.isConnected) && document.querySelectorAll('.xterm').length === marked.length && moves === 0");
  const press = async (key: string, modifiers = 0) => {
    for (const type of ['rawKeyDown', 'keyUp']) await page.s('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: KEYS[key], modifiers });
  };
  const center = (name: string) => page.evaluate(`(() => {
    const tab = [...document.querySelectorAll('[data-session-tabs] [role=tab]')].find(tab => tab.querySelector('.session-tab-name').textContent === ${JSON.stringify(name)});
    const { x, y, width, height } = tab.getBoundingClientRect(); return { x: x + width / 2, y: y + height / 2 }; })()`) as Promise<{ x: number; y: number }>;
  const mouse = (type: string, at: { x: number; y: number }, button = 'left') => page.s('Input.dispatchMouseEvent',
    { type, ...at, button: type === 'mouseMoved' ? 'none' : button, buttons: type === 'mouseReleased' ? 0 : button === 'left' ? 1 : 4, clickCount: 1 });
  const clickTab = async (name: string, button = 'left') => {
    const at = await center(name);
    await mouse('mousePressed', at, button);
    await mouse('mouseReleased', at, button);
  };
  const shot = async (name: string) => { if (process.env.SHOTS) await page.shot(path.join(process.env.SHOTS, `${name}.png`)); };

  await page.goto(rig.relay.httpBase + '/', 0);
  await eventually(async () => assert.equal(await page.evaluate("document.querySelectorAll('.sess-name').length"), 3));
  for (const name of NAMES) {
    await page.clickEl('.sess-name', name);
    await eventually(() => assert.ok(output.has(name), `no output from ${name}`));
  }
  await terminalInItsFont(t, page);
  await eventually(async () => assert.equal(await page.evaluate("!!document.activeElement.closest('.xterm')?.checkVisibility()"), true));
  await sizeDeclared(NAMES.at(-1)!);
  assert.equal(await page.evaluate("document.querySelector('[data-session-tabs]')"), null, 'left is the default');

  await t.test('choosing Top in Settings adds the strip, folds the sidebar and resizes the terminal once', async () => {
    assert.equal(await markTerminals(), 3);
    await page.clickEl('button[aria-label="Settings"]');
    await page.waitForEl('[role=dialog] [role=tab]');
    await page.clickEl('[role=dialog] [role=tab]', 'Appearance');
    await page.waitForEl('[data-setting=session-tabs] [data-value=top]');
    sent.length = 0;
    await page.clickEl('[data-setting=session-tabs] [data-value=top]');
    await page.waitForEl('[data-session-tabs] [role=tab]');
    await page.clickEl('[role=dialog] button', 'Close');
    assert.deepEqual(await tabs(), NAMES);
    assert.equal(await selected(), 'gamma');
    await eventually(async () => assert.equal(await sidebarWidth(), 56));
    await resizedOnce();
    assert.equal(count('open_terminal'), 0);
    assert.equal(await sameTerminals(), true);
  });

  await t.test('dragging a tab reorders it without touching the terminals', async () => {
    await clickTab('gamma');
    await eventually(async () => assert.equal(await focus(), 'terminal'));
    sent.length = 0;
    const from = await center('gamma'), to = await center('alpha');
    await mouse('mousePressed', from);
    for (let step = 1; step <= 10; step++) await mouse('mouseMoved', { x: from.x + (to.x - 20 - from.x) * step / 10, y: from.y });
    await eventually(async () => assert.ok((await center('alpha')).x > to.x));   // it makes room: a person lets go when that is to be seen
    await shot('tabs-dragging');
    await mouse('mouseReleased', { x: to.x - 20, y: from.y });
    await eventually(async () => assert.deepEqual(await tabs(), ['gamma', 'alpha', 'beta']));
    assert.deepEqual(await saved(), ['gamma', 'alpha', 'beta']);
    assert.equal(await selected(), 'gamma');
    assert.equal(await focus(), 'terminal', 'the terminal keeps the focus');
    await sleep(300);
    assert.deepEqual(sent.filter(message => /^(open_terminal|terminal_resize|close_terminal)$/.test(message.type)), []);
    assert.equal(await sameTerminals(), true);
  });

  await t.test('Escape drops the drag and never reaches the terminal, until the button is up', async () => {
    assert.equal(await focus(), 'terminal');
    const dragging = () => page.evaluate("document.querySelector('.session-tabs-list').dataset.dragging");
    sent.length = 0;
    const from = await center('gamma'), to = await center('beta');
    await mouse('mousePressed', from);
    for (let step = 1; step <= 10; step++) await mouse('mouseMoved', { x: from.x + (to.x + 20 - from.x) * step / 10, y: from.y });
    assert.equal(await dragging(), 'true');
    // twice: a held key repeats
    await press('Escape');
    await eventually(async () => assert.equal(await dragging(), 'false'));
    await press('Escape');
    await mouse('mouseMoved', { x: to.x + 25, y: from.y });
    assert.equal(await dragging(), 'false');
    await mouse('mouseReleased', { x: to.x + 25, y: from.y });
    await sleep(300);
    assert.deepEqual(await tabs(), ['gamma', 'alpha', 'beta']);
    assert.deepEqual(await saved(), ['gamma', 'alpha', 'beta']);
    assert.equal(await selected(), 'gamma');
    assert.equal(await focus(), 'terminal');
    assert.equal(count('terminal_input'), 0);
    await press('Escape');
    await eventually(() => assert.deepEqual(sent.filter(message => message.type === 'terminal_input').map(message => message.data), ['Gw==']));
  });

  await t.test('the place and the order survive a reload; a sidebar opened again stays open', async () => {
    await page.clickEl('button[title="Expand sidebar"]');
    const open = await selected();
    assert.ok(open);
    await page.goto(rig.relay.httpBase + '/', 0);
    await page.waitForEl('[data-session-tabs] [role=tab]');
    assert.deepEqual(await tabs(), ['gamma', 'alpha', 'beta']);
    assert.equal(await sidebarWidth(), 240);
    // The session that was open is open again, and only its terminal exists
    await page.waitForEl('.xterm');
    assert.equal(await selected(), open);
    assert.equal(await page.evaluate("document.querySelectorAll('.xterm').length"), 1);
    const other = await browser.newPage({ width: 1280, height: 800, signal: t.signal });
    await other.goto(rig.relay.httpBase + '/', 0);
    await other.waitForEl('[data-session-tabs] [role=tab]');
    assert.equal(await other.evaluate("document.querySelectorAll('[data-session-tabs] [aria-selected=true]').length"), 0, 'a new window starts empty');
    await other.close();
    await page.clickEl('button[title="Collapse sidebar"]');
    await eventually(async () => assert.equal(await sidebarWidth(), 56));   // until then the tabs move with it
    await clickTab('alpha');
    await eventually(async () => assert.equal(await selected(), 'alpha'));
    await eventually(async () => assert.equal(await focus(), 'terminal'));
  });

  await t.test('arrow keys move the focus only, Enter selects, Alt+Shift+Down steps in tab order', async () => {
    await eventually(() => assert.ok(count('open_terminal')));
    await page.evaluate("document.querySelector('[data-session-tabs] [role=tab][tabindex=\"0\"]').focus()");
    assert.equal(await focus(), 'alpha');
    sent.length = 0;
    await press('ArrowRight');
    await sleep(300);
    await press('ArrowRight');
    await sleep(300);
    assert.equal(await focus(), 'gamma', 'wraps around');
    await press('End');
    assert.equal(await focus(), 'beta');
    await press('Home');
    assert.equal(await focus(), 'gamma');
    assert.equal(await selected(), 'alpha');
    await press('Enter');
    await eventually(async () => assert.equal(await focus(), 'terminal'));
    assert.equal(await selected(), 'gamma');
    await sleep(300);
    assert.deepEqual(sent.filter(message => message.type === 'terminal_input'), [], 'no key reached a terminal');
    await press('ArrowDown', 1 | 8);
    await eventually(async () => assert.equal(await selected(), 'alpha'));
    assert.equal(await sidebarWidth(), 56, 'stepping leaves the sidebar folded');
    await eventually(async () => assert.equal(await focus(), 'terminal'));
  });

  await t.test('tabs that do not fit scroll with the wheel, and the selected one comes back into view', async () => {
    const left = () => page.evaluate("document.querySelector('.session-tabs-list').scrollLeft") as Promise<number>;
    const inView = () => page.evaluate(`(() => {
      const list = document.querySelector('.session-tabs-list').getBoundingClientRect(), tab = document.querySelector('[data-session-tabs] [aria-selected=true]').getBoundingClientRect();
      return tab.left >= list.left && tab.right <= list.right; })()`);
    await page.evaluate("document.querySelector('.session-tabs').style.maxWidth = '330px'");
    await eventually(async () => assert.equal(await page.evaluate("document.querySelector('.session-tabs-list').dataset.moreAfter"), 'true'));
    assert.equal(await inView(), true);
    const { x, y } = await center('gamma');
    await page.s('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: 400 });
    await eventually(async () => assert.ok(await left() > 100));
    await press('ArrowUp', 1 | 8);
    await eventually(async () => assert.equal(await selected(), 'gamma'));
    assert.equal(await inView(), true);
    await press('ArrowDown', 1 | 8);
    await eventually(async () => assert.equal(await selected(), 'alpha'));
    await page.evaluate("document.querySelector('.session-tabs').style.maxWidth = ''");
  });

  await t.test('middle click and Delete close tabs while the sessions keep running', async () => {
    await clickTab('beta', 'middle');
    await eventually(async () => assert.deepEqual(await tabs(), ['gamma', 'alpha']));
    assert.equal(await selected(), 'alpha');
    await page.evaluate("document.querySelector('[data-session-tabs] [aria-selected=true]').focus()");
    sent.length = 0;
    await press('Delete');
    await eventually(async () => assert.deepEqual(await tabs(), ['gamma']));
    assert.equal(await selected(), 'gamma');
    await sizeDeclared('gamma');   // the moment at which a terminal takes the focus
    await sleep(300);
    assert.equal(await focus(), 'gamma', 'the next key does not go to the terminal');
    assert.deepEqual(sent.filter(message => /^(terminal_input|stop_terminal)$/.test(message.type)), []);
    assert.deepEqual(await saved(), ['gamma']);
    assert.deepEqual(zmx.names().sort(), NAMES);
    assert.ok(NAMES.every(name => rig.sessionOf(name)), 'all three are still listed');
  });

  await t.test('the menu of the strip puts the tabs back on the left', async () => {
    await page.evaluate("document.querySelector('[data-session-tabs] [role=tab]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 90, clientY: 60 }))");
    await page.waitForEl('[role=menuitem]');
    assert.equal(await page.evaluate("[...document.querySelectorAll('[role=menuitem]')].some(item => item.textContent === 'Rename')"), true, 'the menu of the sidebar row');
    assert.equal(await markTerminals(), 1);
    sent.length = 0;
    await page.clickEl('[role=menuitem]', 'Move tabs back to the left');
    await eventually(async () => assert.equal(await page.evaluate("document.querySelector('[data-session-tabs]')"), null));
    await eventually(async () => assert.equal(await sidebarWidth(), 240));
    assert.equal(await page.evaluate("document.querySelectorAll('.sess-name').length"), 3);
    await resizedOnce();
    assert.equal(await sameTerminals(), true);
  });
  assert.deepEqual(page.logs.filter((entry: { type: string }) => entry.type === 'exception' || entry.type === 'error'), []);
});

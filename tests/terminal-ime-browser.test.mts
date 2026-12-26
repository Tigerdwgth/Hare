import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import taskRelay from '../packages/server/tests/helpers/task-relay.js';
import cdp from '../website/tools/demo-screenshots/cdp.js';
import { terminalInItsFont } from './helpers/eventually.mts';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { serveFrontend } from './helpers/serve-frontend.mts';
const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

test('input method text reaches the terminal whole, whatever was left in the hidden input', {
  skip: !existsSync(chrome) && 'Chrome unavailable',
}, async t => {
  const cleanup = new FixtureCleanup();
  t.after(() => cleanup.close());
  const h = await taskRelay.startTaskRelay({ users: [['alice', 'password']], machines: ['workbox'] });
  cleanup.defer(() => h.stop());
  await serveFrontend(h.server, h.dataDir);
  h.owners.setOwner('workbox', 'notes', 'alice');
  const machine = await h.machine('workbox', [taskRelay.S('notes')]);
  let input = '';
  machine.on('message', raw => {
    const msg = JSON.parse(raw.toString());
    if (msg.type === 'pty_input') input += Buffer.from(msg.data, 'base64').toString();
    if (msg.type !== 'pty_open') return;
    const data = Buffer.from('\x1b[?2004hOLDTEXT elsewhere words\r\nREADY ').toString('base64');
    machine.send(JSON.stringify({ type: 'pty_data', sessionId: 'notes', data }));
  });
  const browser = await cdp.launch();
  cleanup.defer(() => browser.close());
  const page = await browser.newPage({ width: 1300, height: 900, scale: 1, signal: t.signal });
  const origin = `http://127.0.0.1:${h.port}`;
  await page.s('Browser.grantPermissions', { origin, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });
  await page.goto(origin + '/favicon-32.png', 0);
  await page.evaluate(`localStorage.setItem('token', ${JSON.stringify(h.jwts.alice)}); localStorage.setItem('hare:locale', 'en')`);
  await page.goto(origin + '/?open=workbox%3A%3Anotes', 0);
  await t.waitFor(async () => assert.ok(await page.evaluate("document.querySelector('.xterm-rows')?.textContent.includes('READY')")), { timeout: 15000 });
  await terminalInItsFont(t, page);
  const field = "document.querySelector('.xterm-helper-textarea')";
  const wait = (ms = 80) => new Promise(r => setTimeout(r, ms));
  const comp = (text: string, extra = {}) => page.s('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length, ...extra });
  const commit = (text: string) => page.s('Input.insertText', { text });
  const key = async (k: string, code: string, vk: number, mod = 0, commands: string[] = []) => { await page.s('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: k, code, windowsVirtualKeyCode: vk, modifiers: mod, commands }); await page.s('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk, modifiers: mod }); };
  const box = await page.evaluate("(() => { const r = document.querySelectorAll('.xterm-rows > div')[0].getBoundingClientRect(); return { x: r.left + 20, y: r.top + r.height / 2 }; })()") as { x: number; y: number };
  const right = async () => { for (const type of ['mousePressed', 'mouseReleased']) await page.s('Input.dispatchMouseEvent', { type, ...box, button: 'right', clickCount: 1 }); };
  const left = async () => { for (const type of ['mousePressed', 'mouseReleased']) await page.s('Input.dispatchMouseEvent', { type, ...box, button: 'left', clickCount: 1 }); };
  const paste = async (text: string) => { await page.evaluate(`navigator.clipboard.writeText(${JSON.stringify(text)})`); await page.evaluate(`${field}.focus()`); await key('v', 'KeyV', 86, 4, ['paste']); };
  const run = async (name: string, want: string, fn: () => Promise<void>) => {
    await page.evaluate(`${field}.value = ''; ${field}.focus()`); await wait(); input = '';
    await fn();
    await t.waitFor(() => assert.equal(input, want, name), { timeout: 3000 });
    await wait(150);
    assert.equal(input, want, name);
  };
  await run('plain', '你好', async () => { await comp('nihao'); await commit('你好'); });
  await run('two fast', '你好世界', async () => { void comp('ni'); void commit('你好'); void comp('shi'); await commit('世界'); });
  await run('right click then compose', '你好', async () => { await right(); await wait(); await comp('nihao'); await commit('你好'); });
  await run('right click, left click, compose', '你好', async () => { await right(); await wait(); await left(); await wait(); await comp('nihao'); await commit('你好'); });
  await run('right click then insertText', '你好', async () => { await right(); await wait(); await commit('你好'); });
  await run('right click, click again, long compose', '你好世界你好世界', async () => { await right(); await wait(); await left(); await wait(); await comp('nihaoshijie'); await commit('你好世界你好世界'); });
  await run('paste then compose', '\x1b[200~PASTED\x1b[201~你好', async () => { await paste('PASTED'); await wait(); await comp('nihao'); await commit('你好'); });
  await run('paste, caret to start, compose', '\x1b[200~PASTED\x1b[201~你好', async () => { await paste('PASTED'); await wait(); await page.evaluate(`${field}.setSelectionRange(0,0)`); await comp('nihao'); await commit('你好'); });
  await run('undo after paste', '\x1b[200~PASTED\x1b[201~你好', async () => { await paste('PASTED'); await wait(); await key('z', 'KeyZ', 90, 4, ['undo']); await wait(); await comp('nihao'); await commit('你好'); });
});

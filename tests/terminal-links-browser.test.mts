import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import taskRelay from '../packages/server/tests/helpers/task-relay.js';
import cdp from '../website/tools/demo-screenshots/cdp.js';
import { terminalInItsFont } from './helpers/eventually.mts';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { serveFrontend } from './helpers/serve-frontend.mts';

const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const REPORT = 'https://example.com/report?id=7';
const LONG = 'https://example.com/runs/' + 'weekly-validation/'.repeat(20) + 'summary?view=full';
const COMMAND = 'docker run --rm --name workbox' + ' --env EXAMPLE_OPTION=value'.repeat(12) + ' registry.example.com/team/image:latest';

/** Break a line the way Claude Code does: at spaces, inside words longer than a row, with a two-column margin. */
function wrap(line: string, cols: number): string[] {
  const rows: string[] = [];
  let row = '';
  for (const word of line.split(' ')) {
    if (row && row.length + 1 + word.length > cols - 2) { rows.push(row); row = ''; }
    row += (row && ' ') + word;
    while (row.length > cols - 2) { rows.push(row.slice(0, cols - 2)); row = row.slice(cols - 2); }
  }
  return [...rows, row].map(text => '  ' + text);
}

test('terminal links open on the first click and copied code runs as written', {
  skip: !existsSync(chrome) && 'Chrome unavailable',
}, async t => {
  const cleanup = new FixtureCleanup();
  t.after(() => cleanup.close());
  const h = await taskRelay.startTaskRelay({ users: [['alice', 'password']], machines: ['workbox'] });
  cleanup.defer(() => h.stop());
  await serveFrontend(h.server, h.dataDir);
  h.owners.setOwner('workbox', 'notes', 'alice');
  const machine = await h.machine('workbox', [taskRelay.S('notes')]);
  const input: string[] = [];
  let screen: string[] = [];
  machine.on('message', raw => {
    const msg = JSON.parse(raw.toString());
    if (msg.type === 'pty_input') input.push(Buffer.from(msg.data, 'base64').toString());
    if (msg.type !== 'pty_open' || screen.length) return;
    screen = ['Report: LINK', ...wrap(LONG, msg.cols), '', ...wrap(COMMAND, msg.cols), '  docker logs workbox', '', 'READY'];
    const text = screen.join('\r\n').replace('LINK', `\x1b]8;;${REPORT}\x1b\\summary\x1b]8;;\x1b\\`);
    // Agents turn mouse reporting on, so the page has to tell a link from a click meant for the program.
    machine.send(JSON.stringify({ type: 'pty_data', sessionId: 'notes', data: Buffer.from('\x1b[?1000h\x1b[?1006h' + text).toString('base64') }));
  });

  const browser = await cdp.launch();
  cleanup.defer(() => browser.close());
  const page = await browser.newPage({ width: 1300, height: 900, scale: 1, signal: t.signal });
  const origin = `http://127.0.0.1:${h.port}`;
  const dialogs: string[] = [];
  page.on('Page.javascriptDialogOpening', ({ message }: { message: string }) => { dialogs.push(message); void page.s('Page.handleJavaScriptDialog', { accept: false }); });
  await page.s('Browser.grantPermissions', { origin, permissions: ['clipboardReadWrite'] });
  await page.goto(origin + '/favicon-32.png', 0);
  await page.evaluate(`localStorage.setItem('token', ${JSON.stringify(h.jwts.alice)}); localStorage.setItem('hare:locale', 'en')`);
  await page.goto(origin + '/?open=workbox%3A%3Anotes', 0);
  await t.waitFor(async () => assert.ok(await page.evaluate("document.querySelector('.xterm-rows')?.textContent.includes('READY')")), { timeout: 15000 });
  await terminalInItsFont(t, page);
  await page.evaluate('window.opened = []; window.open = url => { window.opened.push(url); return null; }');

  /** The middle of a terminal cell. Both are 0-based. */
  const cell = (row: number, col: number) => page.evaluate(`(() => {
    const box = document.querySelectorAll('.xterm-rows > div')[${row}].getBoundingClientRect();
    const text = [...document.querySelectorAll('.xterm-rows span')].map(span => span.firstChild).find(node => /^[!-~]{4,}$/.test(node?.data));
    const range = document.createRange(); range.selectNodeContents(text);
    return { x: box.left + (${col} + 0.5) * range.getBoundingClientRect().width / text.data.length, y: box.top + box.height / 2 };
  })()`) as Promise<{ x: number; y: number }>;
  const mouse = (type: string, at: { x: number; y: number }, extra = {}) => page.s('Input.dispatchMouseEvent', { type, ...at, ...extra });
  const click = async (at: { x: number; y: number }) => {
    await mouse('mouseMoved', at);
    await mouse('mousePressed', at, { button: 'left', clickCount: 1 });
    await mouse('mouseReleased', at, { button: 'left', clickCount: 1 });
  };

  await click(await cell(0, 10));
  await click(await cell(1, 10));
  await click(await cell(2, 10));
  assert.deepEqual(await page.evaluate('window.opened'), [REPORT, LONG, LONG]);
  assert.deepEqual(dialogs, [], 'no confirmation before opening');
  assert.deepEqual(input.filter(data => data.includes('\x1b[<')), [], 'clicks on links do not reach the program');

  const first = screen.findIndex(row => row.startsWith('  docker run')), last = screen.indexOf('  docker logs workbox');
  assert.ok(last - first > 1, 'the command wraps');
  await mouse('mouseMoved', await cell(first, 2));
  await mouse('mousePressed', await cell(first, 2), { button: 'left', clickCount: 1 });
  await mouse('mouseMoved', await cell(first + 1, 8), { buttons: 1 });
  await mouse('mouseMoved', await cell(last, 30), { buttons: 1 });
  await mouse('mouseReleased', await cell(last, 30), { button: 'left', clickCount: 1 });
  await t.waitFor(async () => assert.equal(await page.evaluate('navigator.clipboard.readText()'), `${COMMAND}\ndocker logs workbox`), { timeout: 5000 });
});

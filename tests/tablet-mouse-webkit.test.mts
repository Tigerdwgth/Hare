// A trackpad at an iPad (docs/split-view.md) in WebKit, the engine of its app, with real events of a mouse: that they come in the order and with the
// buttons the page counts on, and that the keyboard stays where it is. What all of it does is in tablet-mouse-browser.test.mts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { middle, type Point, type Rect } from './helpers/split-page.mts';
import { buildWebKitPage, webkitPage } from './helpers/webkit-page.mts';
import { startWithheldFiles } from './helpers/withheld-files.mts';

test('a trackpad in a terminal of an iPad, in WebKit', { skip: process.platform !== 'darwin' && 'WebKit is only on a Mac' }, async t => {
  const cleanup = new FixtureCleanup();
  t.after(() => cleanup.close());
  const { relay, machine, origin } = await startWithheldFiles(cleanup);
  let screen = '';
  const draw = () => machine.send(JSON.stringify({ type: 'pty_data', sessionId: 'notes', data: Buffer.from(`\x1bc${screen}\x1b[0 q`).toString('base64') }));
  machine.on('message', (data: Buffer) => { if (['pty_open', 'pty_resize'].includes(JSON.parse(String(data)).type)) draw(); });
  const typed = () => machine.msgs.filter(m => m.type === 'pty_input').map(m => Buffer.from(m.data, 'base64').toString());
  const { evaluate, mouse, wait, shows } = await webkitPage(t, buildWebKitPage(relay.dataDir), origin, relay.jwts.alice, { width: 1210, height: 834 });
  // the clipboard is the one of this Mac
  await evaluate("window.opened = []; window.open = url => { opened.push(url); return null; }; navigator.clipboard.writeText = async text => { window.copied = text; }");
  await evaluate("[...document.querySelectorAll('.mobile-column .sess-name')].find(el => el.textContent === 'notes').click()");
  await shows('.mobile-terminal .xterm-rows');
  const copied = (text: string) => wait(async () => assert.equal(await evaluate('return window.copied'), text));
  /** The input box has the keyboard */
  const kept = async () => assert.equal(await evaluate("return document.activeElement.matches('[data-terminal-composer]')"), true);
  const selected = () => wait(async () => assert.equal(await evaluate("return !!document.querySelector('.mobile-terminal .xterm-selection > div')"), true));
  const more = (open: boolean) => wait(async () => assert.equal(await evaluate("return !!document.querySelector('.mobile-more-layer:popover-open')"), open));
  /** Where these words stand in the terminal */
  const words = async (text: string) => {
    let at: Rect | null = null;
    await wait(async () => {
      at = await evaluate(`
        const row = [...document.querySelectorAll('.mobile-terminal .xterm-rows > div')].find(el => el.textContent.includes(${JSON.stringify(text)}));
        if (!row) return null;
        const range = document.createRange(), walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
        const start = row.textContent.indexOf(${JSON.stringify(text)}), end = start + ${text.length};
        for (let node, seen = 0; (node = walker.nextNode()); seen += node.length) {
          if (start >= seen && start < seen + node.length) range.setStart(node, start - seen);
          if (end > seen && end <= seen + node.length) range.setEnd(node, end - seen);
        }
        const { x, y, width, height } = range.getBoundingClientRect();
        return { x, y, width, height }`);
      assert.ok(at, text);
    });
    return at!;
  };
  const click = async (at: Point) => { for (const kind of ['move', 'down', 'up'] as const) await mouse(kind, at); };
  const over = async ({ x, y, width, height }: Rect) => {
    const [from, to] = [x + 1, x + width - 1].map(x => ({ x, y: y + height / 2 }));
    await mouse('move', from);
    await mouse('down', from);
    for (const part of [.3, .7, 1]) await mouse('drag', { x: from.x + (to.x - from.x) * part, y: from.y });
    await mouse('up', to);
  };

  for (const [name, modes] of [['a shell', ''], ['a program that takes the mouse', '\x1b[?1003h\x1b[?1006h']]) await t.test(name, async () => {
    screen = `${modes}${name}: see https://example.com/notes\r\nthe words to take along\r\n`;
    draw();
    await words(name);
    const link = await words('https://example.com/notes'), taken = await words('words to take'), word = await words('along');
    await evaluate("window.copied = null; window.opened = []; document.querySelector('.mobile-terminal [data-terminal-composer]').focus()");
    machine.msgs.length = 0;
    const told = () => typed().filter(data => !data.startsWith('\x1b[<35;'));

    await click(middle(link));
    await wait(async () => assert.deepEqual(await evaluate('return opened'), ['https://example.com/notes']));
    await kept();
    await over(taken);
    await copied('words to take');
    await selected();
    await kept();
    assert.deepEqual(told(), []);

    // the right button: the word under it is selected, More is open, and the program knows nothing of it
    await mouse('move', middle(word));
    await mouse('right down', middle(word));
    await mouse('right up', middle(word));
    await more(true);
    await selected();
    await kept();
    assert.deepEqual(told(), []);
    await evaluate("[...document.querySelectorAll('.mobile-more-panel button')].find(el => el.textContent === 'Copy').click()");
    await copied('along');
    await more(false);

    // a plain click: the program gets it, pressed and let go, or the cursor stays in its row
    await click({ x: taken.x + 2, y: middle(taken).y });
    await wait(async () => assert.deepEqual(told().length, modes ? 1 : 0));
    if (modes) assert.match(told()[0], /^\x1b\[<0;5;2M\x1b\[<0;5;2m$/);
    await kept();
  });
});

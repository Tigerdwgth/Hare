// tests/terminal-mouse-browser.test.mts — 桌面版终端里的鼠标：真 Chrome、真 relay、真 daemon、真会话，真的鼠标事件。
// 点一下归程序，用它认得的编码；拖着选字，松手就复制，选好的不会自己没了；从链接上开始拖、拖到旁边的网页上松手，也一样。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sleep } from './helpers/daemon-rig.mts';
import { terminalInItsFont } from './helpers/eventually.mts';
import { middle, skipReason, splitDriver, splitRig, type Point } from './helpers/split-page.mts';

test('The mouse in a terminal of the desktop page', { skip: skipReason() }, async t => {
  const { rig, zmx, page } = await splitRig(t, ['alpha', 'beta'], { width: 1440, height: 900 });
  const { sent, typed, eventually, rectOf, mouse, hover, click, step, drag, words, type, press, shows, shot } = splitDriver(t, page);
  await page.s('Browser.grantPermissions', { origin: rig.relay.httpBase, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });
  const clipboard = () => page.evaluate('navigator.clipboard.readText()') as Promise<string>;
  const forget = async () => { sent.length = 0; await page.evaluate("window.opened = []; navigator.clipboard.writeText('')"); };
  const opened = () => page.evaluate('window.opened') as Promise<string[]>;
  const marked = () => page.evaluate("!!document.querySelector('.xterm-selection > div')") as Promise<boolean>;
  /** What the program of alpha was told, except where the mouse went and whether its terminal has the keyboard */
  const told = () => typed().filter(input => !/^alpha:\x1b\[(<35;|[IO]$)/.test(input));
  /** A program that takes the mouse in this way, and prints this text. Typed at the machine, not in this page */
  const run = async (modes: string, text: string) => {
    zmx.send('alpha', '\x03');
    zmx.type('alpha', `clear; printf '${text}\\n\\n\\033[?1003l\\033[?1004l\\033[?1006l${modes}'; cat > /dev/null`);
    await words(text.split(' ')[0]);
    await sleep(300);
    await forget();
  };
  const FOLLOWS = '\\033[?1003h\\033[?1004h\\033[?1006h', OLD = '\\033[?1000h';   // as Claude Code asks for it; as vim 8 does

  await page.goto(rig.relay.httpBase + '/', 0);
  await eventually(async () => assert.equal(await page.evaluate("document.querySelectorAll('.sess-name').length"), 2));
  await page.clickEl('.sess-name', 'alpha');
  await terminalInItsFont(t, page);
  await page.evaluate('window.open = url => { window.opened.push(url); return null; }');

  await step('dragging selects and copies in a program that follows the mouse; what is selected stays until the next click, which the program gets, or the next line', async () => {
    await run(FOLLOWS, 'plenty of words to take along');
    const at = await words('words to take'), y = middle(at).y;
    await hover({ x: at.x - 30, y });
    await eventually(() => assert.match(typed().join(), /\x1b\[<35;/, 'it hears where the mouse goes'));
    await drag({ x: at.x + 1, y }, { x: at.x + at.width - 1, y });
    await eventually(async () => assert.equal(await clipboard(), 'words to take'));
    for (const x of [200, 300, 20]) await hover({ x: at.x + x, y: y + 120 });
    await click({ x: at.x + 20, y }, 'right');
    await sleep(200);
    await shot('mouse-selected');
    assert.deepEqual([await marked(), told()], [true, []]);
    await click({ x: at.x + 2, y });
    await eventually(() => assert.deepEqual(told(), ['alpha:\x1b[<0;11;1M\x1b[<0;11;1m']));
    await eventually(async () => assert.equal(await marked(), false));
    // sending a line does as typing in the terminal does: Ctrl+C after it stops the program and does not copy
    await drag({ x: at.x + 1, y }, { x: at.x + at.width - 1, y });
    await eventually(async () => assert.equal(await marked(), true));
    await page.evaluate("document.querySelector('[data-terminal-composer]').focus()");
    await type('hi');
    await sleep(200);
    assert.deepEqual([await marked(), typed().includes('alpha:\x1b[O')], [true, true], 'the terminal says by itself that it has no keyboard any more: nobody typed that');
    await press('Enter');
    await eventually(() => assert.match(told().join(), /hi/));
    await eventually(async () => assert.equal(await marked(), false));
  });

  await step('a link opens with a click of the left button; a drag that starts on it selects', async () => {
    await run(FOLLOWS, 'notes at https://example.com/notes today');
    const link = await words('https://example.com/notes'), from = await words('example.com/notes today'), y = middle(link).y;
    await hover({ x: link.x, y: y + 60 });   // xterm looks for links once per row: the mouse still stands on this one
    await hover(middle(link));
    await eventually(async () => assert.equal(await page.evaluate("document.querySelector('.xterm').title"), 'https://example.com/notes'));
    await drag({ x: from.x + 1, y }, { x: from.x + from.width - 1, y });
    await eventually(async () => assert.equal(await clipboard(), 'example.com/notes today'));
    await click({ x: from.x + 1, y }, 'right');
    await sleep(200);
    assert.deepEqual([await opened(), told().filter(input => input.includes('<0;'))], [[], []]);
    await click(middle(link));
    await eventually(async () => assert.deepEqual(await opened(), ['https://example.com/notes']));
    assert.deepEqual(told().filter(input => input.includes('<0;')), []);
  });

  await step('a program that only knows the old reports of the mouse gets those, for a click and for the wheel', async () => {
    await run(OLD, 'plenty of words to take along');
    const at = await words('words');
    await click({ x: at.x + 2, y: middle(at).y });
    await eventually(() => assert.deepEqual(typed(), ['alpha:\x1b[M +!\x1b[M#+!']));
    await page.s('Input.dispatchMouseEvent', { type: 'mouseWheel', x: at.x + 2, y: middle(at).y, deltaX: 0, deltaY: -120 });
    await eventually(() => assert.match(typed().slice(1).join(), /^alpha:(\x1b\[M`\+!)+$/));
  });

  await step('the button is let go over a web page beside the terminal: what was selected is copied, and the mouse selects no further', async () => {
    await page.clickEl('button.view-pill', 'Docs');
    await page.waitForEl('[data-doc-path="page.html"]');
    await page.clickEl('[data-doc-path="page.html"]');
    await page.waitForEl('.docs-panel[data-active=true] iframe');
    await sleep(600);   // the terminal is narrower now, and laid out anew
    await run(FOLLOWS, 'plenty of words to take along');
    const at = await words('words to take along'), from: Point = { x: at.x + 1, y: middle(at).y };
    await drag(from, middle(await rectOf('.docs-panel[data-active=true] iframe')));
    await eventually(async () => assert.match(await clipboard(), /^words to take along/));
    const copied = await clipboard();
    for (const x of [300, 200, 30]) await hover({ x: at.x + x, y: from.y });
    await sleep(200);
    assert.equal(await marked(), true);
    await forget();
    await mouse('mouseMoved', { x: at.x + 5, y: from.y }, 'none');
    assert.equal(await clipboard(), '');
    assert.ok(copied.startsWith('words to take along'));
    await shows();
  });
});

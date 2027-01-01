// tests/tablet-mouse-browser.test.mts — 平板接着鼠标、触控板（docs/split-view.md 第 7 节）：真 Chrome 按平板的屏幕、真 relay、真 daemon、真会话。
// 终端里能点链接和文件、能拖着选；右键就是那里的 ⋯；键盘一直留在原来的地方；手指点的还和从前一样，一下只算一次。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sleep } from './helpers/daemon-rig.mts';
import { terminalInItsFont } from './helpers/eventually.mts';
import { middle, skipReason, type Point, type Rect } from './helpers/split-page.mts';
import { tabletPage } from './helpers/tablet-page.mts';

const CTRL = 2;

test('A mouse or a trackpad at the tablet', { skip: skipReason() }, async t => {
  const tablet = await tabletPage(t, ['alpha', 'beta']);
  const { page, zmx, eventually, step, press, shows, device, sent, typed, type, click, hover, drag, tap, words, shot } = tablet;
  await page.s('Browser.grantPermissions', { origin: tablet.rig.relay.httpBase, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });
  const clipboard = () => page.evaluate('navigator.clipboard.readText()') as Promise<string>;
  const forget = async () => { sent.length = 0; await page.evaluate("window.opened = []; navigator.clipboard.writeText('')"); };
  const opened = () => page.evaluate('window.opened') as Promise<string[]>;
  /** Typed at the machine, not in this page */
  const run = (line: string) => zmx.type('alpha', '\x15' + line), print = tablet.print.bind(null, zmx, 'alpha');
  /**
   * A program that says when it runs and when it is stopped: `running 1`, `stopped 1`. What the page sends may take longer than what is typed at
   * the machine: a Ctrl+C nobody waited for would stop the next line instead.
   */
  let programs = 0;
  const program = () => `sh -c 'n=${++programs}; trap "echo stopped $n" INT; echo running $n; sleep 60'`;
  const running = () => words(`running ${programs}`);
  const stops = async () => {
    await eventually(() => assert.deepEqual(typed(), ['alpha:\x03']));
    await words(`stopped ${programs}`);
  };
  /** What is in the input box; * = the keyboard is there */
  const box = () => page.evaluate("(() => { const box = [...document.querySelectorAll('[data-terminal-composer]')].find(el => el.checkVisibility()); return box.value + (box === document.activeElement ? '*' : ''); })()");
  const emptyBox = () => page.evaluate("(() => { const box = [...document.querySelectorAll('[data-terminal-composer]')].find(el => el.checkVisibility()); box.value = ''; box.dispatchEvent(new Event('input', { bubbles: true })); box.focus(); })()");
  const copyKey = async () => { for (const type of ['rawKeyDown', 'keyUp']) await page.s('Input.dispatchKeyEvent', { type, key: 'c', code: 'KeyC', modifiers: CTRL, windowsVirtualKeyCode: 67 }); };
  const escape = async () => { for (const type of ['rawKeyDown', 'keyUp']) await page.s('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }); };
  /** The first press of the key for copying copies and does not stop the program, the second one stops it */
  const copiesThenStops = async (text: string) => {
    await running();
    await forget();
    await copyKey();
    await eventually(async () => assert.equal(await clipboard(), text));
    assert.deepEqual(typed(), []);
    await copyKey();
    await stops();
  };
  await device(1210, 834);
  await tablet.open();
  await page.evaluate('window.opened = []; window.open = url => { window.opened.push(url); return null; }');
  await press('.mobile-column .sess-name', 'alpha');
  await shows('alpha');
  await terminalInItsFont(t, page);

  await step('a link is opened with a click, once; the keyboard stays in the box', async () => {
    await print('see https://example.com/notes here');
    const link = await words('https://example.com/notes');
    await forget();
    await type('h');
    await hover({ x: link.x - 20, y: middle(link).y });
    await click(middle(link));
    await eventually(async () => assert.deepEqual(await opened(), ['https://example.com/notes']));
    await type('i');
    assert.deepEqual([await box(), typed()], ['hi*', []]);
    await tap(middle(link));
    await eventually(async () => assert.equal((await opened()).length, 2));
    await sleep(300);
    assert.deepEqual([(await opened()).length, typed()], [2, []]);
  });

  /** What is underlined in the terminal */
  const underlined = () => page.evaluate("[...document.querySelectorAll('.xterm-rows span')].filter(el => getComputedStyle(el).textDecorationLine === 'underline').map(el => el.textContent).join('')") as Promise<string>;

  await step('a file is underlined once the machine has said that it is there, also when the mouse has come to rest on it before', async () => {
    await page.evaluate(`{ const { send } = WebSocket.prototype; window.asked = 0;
      WebSocket.prototype.send = function (data) { if (String(data).includes('"show_probe"')) { asked++; setTimeout(() => send.call(this, data), 800); } else send.call(this, data); };
      window.answerAtOnce = () => { WebSocket.prototype.send = send; }; }`);
    await print('read README.md first', { before: '\\n\\n\\n' });   // on a line the mouse is not on
    const file = await words('README.md');
    await hover({ x: file.x - 20, y: middle(file).y });
    await hover(middle(file));
    assert.deepEqual([await page.evaluate('asked'), await underlined()], [1, '']);
    await eventually(async () => assert.match(await underlined(), /README\.md/));
    await page.evaluate('answerAtOnce()');
    await hover({ x: file.x - 20, y: middle(file).y });
    await eventually(async () => assert.equal(await underlined(), ''));
  });

  await step('a file is opened with a click', async () => {
    await print('wrote plan.md now');
    const file = await words('plan.md');
    await hover({ x: file.x - 20, y: middle(file).y });
    await hover(middle(file));
    await eventually(async () => assert.match(await underlined(), /plan\.md/));
    await click(middle(file));
    await eventually(async () => assert.match(await page.evaluate("document.querySelector('.session-show')?.textContent ?? ''"), /First the pricing page/));
    await shows('alpha', '(docs)*');
    await shot('document');
    sent.length = 0;
    await press('.mobile-header button', 'Docs', 'left');
    await shows('alpha');
    await tablet.widths('alpha');   // laid out anew: xterm forgets a selection then
  });

  await step('dragging over words selects and copies them; the key for copying copies and does not stop the program', async () => {
    await print('the words to take along', { then: program() });
    const at = await words('words to take'), y = middle(at).y;
    await emptyBox();
    await forget();
    await drag({ x: at.x + 1, y }, { x: at.x + at.width - 1, y });
    await eventually(async () => assert.equal(await clipboard(), 'words to take'));
    assert.deepEqual([await box(), typed()], ['*', []]);
    await shot('selected');
    await copiesThenStops('words to take');
    // once a line is sent the words are no longer selected: the key stops what that line has started
    await drag({ x: at.x + 1, y }, { x: at.x + at.width - 1, y });
    await eventually(async () => assert.equal(await clipboard(), 'words to take'));
    await forget();
    await page.s('Input.insertText', { text: program() });
    for (const type of ['keyDown', 'keyUp']) await page.s('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', text: type === 'keyDown' ? '\r' : undefined, windowsVirtualKeyCode: 13 });
    await running();
    await forget();
    await copyKey();
    await stops();
  });

  await step('on a page without https, too: the browser has no clipboard there, and copying the other way takes the keyboard out of the box', async () => {
    await print('the words to take along', { then: program() });
    await running();
    const at = await words('words to take'), y = middle(at).y;
    await emptyBox();
    await forget();
    await page.evaluate("window.clipboardHere = navigator.clipboard; Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined }); true");
    const copied = () => page.evaluate('clipboardHere.readText()') as Promise<string>;
    await drag({ x: at.x + 1, y }, { x: at.x + at.width - 1, y });
    await eventually(async () => assert.equal(await copied(), 'words to take'));
    assert.deepEqual([await box(), typed()], ['*', []]);
    await page.evaluate("clipboardHere.writeText('')");
    await copyKey();
    await eventually(async () => assert.equal(await copied(), 'words to take'));
    assert.deepEqual([await box(), typed()], ['*', []]);
    await copyKey();
    await stops();
    await page.evaluate('delete navigator.clipboard; true');
  });

  await step('a program that follows the mouse gets a click once, from the mouse and from a finger; dragging selects there too', async () => {
    await print('the words to take along', { after: '\\033[?1000h\\033[?1006h', then: 'cat > /dev/null' });
    const at = await words('words to take'), y = middle(at).y;
    await sleep(300);
    await forget();
    await click({ x: at.x + 2, y });
    await eventually(() => assert.equal(typed().length, 1));
    await sleep(200);
    assert.match(typed().join(), /^alpha:\x1b\[<0;5;1M\x1b\[<0;5;1m$/);
    await tap({ x: at.x + 2, y });
    await eventually(() => assert.equal(typed().length, 2));
    await sleep(200);
    assert.deepEqual([typed().length, typed()[1]], [2, typed()[0]]);
    await forget();
    await drag({ x: at.x + 1, y }, { x: at.x + at.width - 1, y });
    await eventually(async () => assert.equal(await clipboard(), 'words to take'));
    assert.deepEqual(typed(), []);
    zmx.send('alpha', '\x03');
    run("printf '\\033[?1000l\\033[?1006l'; clear");
  });

  await step('the right button is the three dots of what is under it', async () => {
    const sheet = () => page.evaluate("document.querySelector('.mobile-column [role=dialog]')?.getAttribute('aria-label') ?? null") as Promise<string | null>;
    const at = (selector: string, name: string) => page.evaluate(`(() => { const { x, y, width, height } = [...document.querySelectorAll(${JSON.stringify(selector)})].find(el => el.checkVisibility() && el.textContent.trim() === ${JSON.stringify(name)}).getBoundingClientRect(); return { x, y, width, height }; })()`) as Promise<Rect>;
    await eventually(async () => assert.equal(await box(), '*'));
    for (const [selector, name] of [['.mobile-column .sess-name', 'beta'], ['.mobile-column [data-folder-id] > button', 'Site']] as const) {
      await click(middle(await at(selector, name)), 'right');
      await eventually(async () => assert.match(await sheet() ?? '', new RegExp(name)));
      await sleep(300);
      await shot('right-' + name);
      await escape();
      await eventually(async () => assert.equal(await sheet(), null));
      await shows('alpha');   // it was not opened by it
      assert.equal(await box(), '*');
    }
    // the header has its dots, too; in a low window it is folded to one line without them, and the right button is left to the browser
    const menu = () => page.evaluate("document.querySelector('[role=dialog]')?.getAttribute('aria-label') ?? null") as Promise<string | null>;
    const title = async () => middle(await page.evaluate("(() => { const el = [...document.querySelectorAll('.mobile-header strong, .mobile-landscape-heading span')].find(el => el.getClientRects().length); const { x, y, width, height } = el.getBoundingClientRect(); return { x, y, width, height }; })()") as Rect);
    await click(await title(), 'right');
    await eventually(async () => assert.equal(await menu(), 'More'));
    await escape();
    await eventually(async () => assert.equal(await menu(), null));
    await device(1210, 834, 500);
    await eventually(async () => assert.equal(await page.evaluate("document.querySelector('.mobile-header [data-more]').getClientRects().length"), 0));
    await page.evaluate("addEventListener('contextmenu', e => { window.leftAlone = !e.defaultPrevented; }, { once: true }); true");
    await click(await title(), 'right');
    await sleep(300);
    assert.deepEqual([await menu(), await page.evaluate('window.leftAlone')], [null, true]);
    await device(1210, 834);
    await eventually(async () => assert.equal(await page.evaluate("document.querySelector('.mobile-header [data-more]').getClientRects().length"), 1));
  });

  const more = () => page.evaluate("!!document.querySelector('.mobile-more-layer:popover-open')") as Promise<boolean>;
  /** What the program has heard, apart from where the mouse went */
  const told = () => typed().filter(data => !/^alpha:(\x1b\[<35;\d+;\d+M)+$/.test(data));
  /** The right button at this point: More is open, the program has heard nothing, the keyboard is where it was */
  const rightClick = async (point: Point, field = '*') => {
    await click(point, 'right');
    await eventually(async () => assert.equal(await more(), true));
    await sleep(300);
    assert.deepEqual([await more(), told(), await box()], [true, [], field]);
  };
  for (const [where, modes] of [['the terminal', ''], ['a program that follows the mouse', '\\033[?1003h\\033[?1006h']]) await step(`the right button in ${where} opens More; Copy there takes the word under it, or what was selected`, async () => {
    await print('the words to take along', { after: modes, then: 'cat > /dev/null' });
    const word = await words('along'), taken = await words('words to take'), y = middle(taken).y;
    await sleep(300);
    await emptyBox();
    await forget();
    await rightClick(middle(word));
    await shot('right-terminal');
    await press('.mobile-more-panel button', 'Copy');
    await eventually(async () => assert.equal(await clipboard(), 'along'));
    assert.deepEqual([await more(), told()], [false, []]);
    // Escape belongs to the menu, not to the program
    await forget();
    await rightClick(middle(word));
    await escape();
    await eventually(async () => assert.equal(await more(), false));
    assert.deepEqual([told(), await box()], [[], '*']);
    // inside what is selected, and beside it where there is no word
    await drag({ x: taken.x + 1, y }, { x: taken.x + taken.width - 1, y });
    for (const point of [middle(taken), { x: word.x + word.width + 60, y }]) {
      await forget();
      await rightClick(point);
      await escape();
      await eventually(async () => assert.equal(await more(), false));
      await copyKey();
      await eventually(async () => assert.equal(await clipboard(), 'words to take'));
      assert.deepEqual(told(), []);
      await drag({ x: taken.x + 1, y }, { x: taken.x + taken.width - 1, y });   // the key has let go of it
    }
    zmx.send('alpha', '\x03');
    run("printf '\\033[?1003l\\033[?1006l'; clear");
  });

  await step('with the keyboard straight to the program: the same', async () => {
    await print('the words to take along', { then: program() });
    const word = await words('along');
    await press('.mobile-key', 'More');
    await press('.mobile-more-panel [role=switch]', null);
    await eventually(async () => assert.equal(await page.evaluate("document.activeElement.matches('.xterm-helper-textarea')"), true));
    await forget();
    await rightClick(middle(word), '');
    await escape();
    await eventually(async () => assert.equal(await more(), false));
    assert.deepEqual(typed(), []);
    await copiesThenStops('along');
    await press('.mobile-key', 'More');
    await press('.mobile-more-panel [role=switch]', null);
  });

  await step('what the mouse rests on is lit, and only while there is a mouse', async () => {
    const lit = () => page.evaluate("[...document.querySelectorAll('.mobile-column .mobile-session-row')].filter(row => getComputedStyle(row).boxShadow !== 'none').map(row => row.querySelector('.sess-name').textContent)") as Promise<string[]>;
    const beta = middle(await page.evaluate("(() => { const { x, y, width, height } = [...document.querySelectorAll('.mobile-column .sess-name')].find(el => el.textContent === 'beta').getBoundingClientRect(); return { x, y, width, height }; })()") as Rect) as Point;
    assert.deepEqual(await lit(), []);
    await hover(beta);
    await eventually(async () => assert.deepEqual(await lit(), ['beta']));
    await shot('hover');
    await tap(beta);
    await shows('beta');
    await sleep(200);
    assert.deepEqual(await lit(), []);
  });
});

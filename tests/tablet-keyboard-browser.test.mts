// tests/tablet-keyboard-browser.test.mts — 平板接着键盘和触控板（docs/split-view.md 第 7 节）：真 Chrome 按平板的屏幕、真 relay、真 daemon、真会话。
// 键盘不在哪个输入框里时打的字进眼前会话的输入框，一个不多一个不少；别的键什么都不做；只用手指点时，输入框从不自己拿走键盘。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { sleep } from './helpers/daemon-rig.mts';
import { terminalInItsFont } from './helpers/eventually.mts';
import { middle, skipReason, type Rect } from './helpers/split-page.mts';
import { tabletPage } from './helpers/tablet-page.mts';

const ALT = 1, CTRL = 2, META = 4, SHIFT = 8;

test('A keyboard at the tablet', { skip: skipReason() }, async t => {
  const tablet = await tabletPage(t, ['alpha', 'beta', 'gamma']);
  const { page, eventually, step, press, shows, device, sent, typed, type, click, terminals, blur, shot } = tablet;
  /** What stands in the boxes on the screen, left to right; * marks the one that has the keyboard */
  const boxes = () => page.evaluate(`[...document.querySelectorAll('[data-terminal-composer]')].filter(box => box.checkVisibility())
    .sort((a, b) => a.getBoundingClientRect().x - b.getBoundingClientRect().x).map(box => box.value + (box === document.activeElement ? '*' : ''))`) as Promise<string[]>;
  const reads = (...expected: string[]) => eventually(async () => assert.deepEqual(await boxes(), expected));
  const key = async (name: string, modifiers = 0, code = name, text?: string) => {
    for (const type of [text ? 'keyDown' : 'rawKeyDown', 'keyUp']) await page.s('Input.dispatchKeyEvent', { type, key: name, code, modifiers,
      windowsVirtualKeyCode: { ArrowUp: 38, ArrowDown: 40, Escape: 27, Enter: 13, Backspace: 8, ' ': 32, c: 67, k: 75 }[name], ...(type === 'keyDown' && { text }) });
  };
  const search = async () => { await blur(); await key('k', process.platform === 'darwin' ? META : CTRL, 'KeyK'); };
  const searching = () => page.evaluate("document.activeElement.matches('[data-session-search]')") as Promise<boolean>;
  /** The sessions as the list beside the terminal has them */
  const listed = () => page.evaluate("[...document.querySelectorAll('.mobile-column .mobile-session-row')].filter(row => !row.dataset.row.startsWith('! ')).map(row => row.querySelector('.sess-name').textContent)") as Promise<string[]>;
  /** Whether the list lies over the terminal */
  const over = (expected: boolean) => eventually(async () => assert.equal(await page.evaluate("!!document.querySelector('.mobile-list[data-drawer=true]')?.checkVisibility()"), expected));
  const clear = async () => { await page.evaluate("for (const box of document.querySelectorAll('[data-terminal-composer]')) { box.value = ''; box.dispatchEvent(new Event('input', { bubbles: true })); }"); sent.length = 0; };
  await device(1210, 834);
  await tablet.open();
  await press('.mobile-column .sess-name', 'alpha');
  await shows('alpha');
  await terminalInItsFont(t, page);

  await step('nothing is written in yet: keys that are not letters do nothing, a letter goes into the box and the ones after it follow', async () => {
    await reads('');
    for (const name of ['Enter', 'Escape', 'ArrowUp', ' ']) await key(name);
    await key('c', CTRL, 'KeyC');
    await sleep(200);
    assert.deepEqual([await boxes(), typed()], [[''], []]);
    await type('hi');
    await reads('hi*');
    await key('Enter', 0, 'Enter', '\r');
    await eventually(() => assert.deepEqual(typed(), ['alpha:hi', 'alpha:\r']));
    await reads('*');
  });

  await step('a session opened with a finger leaves the keyboard alone; the first letter is not lost there either', async () => {
    await press('.mobile-column .sess-name', 'beta');
    await shows('beta');
    await sleep(300);
    await reads('');
    await type('ls');
    await reads('ls*');
    await clear();
  });

  await step('a click into the terminal leaves the keyboard where it was', async () => {
    const [terminal] = await terminals();
    await type('a');
    await click(middle(terminal));
    await type('b');
    // on the cursor too: xterm keeps its hidden field there. The cursor is drawn although that field never had the keyboard
    await click(middle(await page.evaluate("(() => { const { x, y, width, height } = [...document.querySelectorAll('.mobile-terminal .xterm-cursor')].find(cell => cell.checkVisibility()).getBoundingClientRect(); return { x, y, width, height }; })()") as Rect));
    await sleep(200);
    await reads('ab*');
    await blur();
    await click(middle(terminal));
    await sleep(200);
    await reads('ab');
    assert.equal(await page.evaluate("document.activeElement === document.body"), true);
    await tablet.tap(middle(terminal));
    await sleep(200);
    assert.equal(await page.evaluate("document.activeElement === document.body"), true);
    await clear();
  });

  await step('Alt+Shift with an arrow walks through the list, one session at a time, and what is typed goes there', async () => {
    const names = await listed(), at = names.indexOf('beta');
    assert.equal(names.length, 3);
    for (const [arrow, by] of [['ArrowDown', 1], ['ArrowUp', -1]] as const) for (let i = at + by; names[i]; i += by) {
      await key(arrow, ALT | SHIFT);
      await shows(names[i]);
      await reads('*');
      await type('x');
      await reads('x*');
      await clear();
      if (!names[i + by]) {
        await key(arrow, ALT | SHIFT);   // the last one
        await sleep(200);
        await shows(names[i]);
        await press('.mobile-column .sess-name', 'beta');
        await shows('beta');
      }
    }
  });

  await step('the search: its key, a name, Enter; the arrows go through what was found', async () => {
    await search();
    assert.equal(await searching(), true);
    await type('gam');
    await eventually(async () => assert.deepEqual(await listed(), ['gamma']));
    await key('Enter', 0, 'Enter', '\r');
    await shows('gamma');
    await reads('*');
    await sleep(200);
    assert.deepEqual(typed(), []);
    await search();
    await type('alph');   // over what was there. The search compares folders too, and the one of this test has a random name
    await eventually(async () => assert.deepEqual(await listed(), ['alpha']));
    await key('ArrowDown');
    assert.equal(await page.evaluate("document.activeElement.textContent"), 'alpha');
    await key('ArrowUp');
    assert.equal(await searching(), true);
    await key('ArrowDown');
    await key('Enter', 0, 'Enter', '\r');
    await shows('alpha');
    await reads('*');
    await clear();
    await search();
    await key('Backspace', 0, 'Backspace');
  });

  await step('from the search a press on the terminal brings the keyboard back: with the mouse at once, with a finger for the next letter', async () => {
    for (const [point, now] of [[click, '*'], [tablet.tap, '']] as const) {
      await search();
      await type('gam');
      await eventually(async () => assert.deepEqual(await listed(), ['gamma']));
      await point(middle((await terminals())[0]));
      await sleep(200);
      await reads(now);
      await type('ls');
      await reads('ls*');
      await key('Enter', 0, 'Enter', '\r');
      await eventually(() => assert.deepEqual(typed(), ['alpha:ls', 'alpha:\r']));
      await shows('alpha');
      await clear();
      await search();
      await key('Backspace', 0, 'Backspace');
    }
  });

  await step('with the keyboard on the screen Enter in the search only searches', async () => {
    await page.evaluate("document.querySelector('[data-session-search]').focus()");   // it comes for a field
    await device(1210, 834, 500);
    await eventually(async () => assert.equal(await page.evaluate("document.documentElement.hasAttribute('data-keyboard')"), true));
    await type('gam');
    await eventually(async () => assert.deepEqual(await listed(), ['gamma']));
    await key('Enter', 0, 'Enter', '\r');
    await sleep(200);
    await shows('alpha');
    await page.evaluate("document.querySelector('[data-session-search]').select()");
    await type('a');
    await device(1210, 834);
    await eventually(async () => assert.equal(await page.evaluate("document.documentElement.hasAttribute('data-keyboard')"), false));
  });

  await step('while a sheet is open nothing is typed behind it', async () => {
    await press('.mobile-header button', 'More');
    await type('no');
    await key('ArrowDown', ALT | SHIFT);
    await sleep(200);
    await key('Escape');
    await eventually(async () => assert.equal(await page.evaluate("!!document.querySelector('[role=dialog]')"), false));
    await shows('alpha');
    assert.deepEqual([(await boxes())[0].replace('*', ''), typed()], ['', []]);
  });

  await step('no room for the list beside the terminal: it comes over it with the key of the search, and Esc puts it away', async () => {
    await device(960, 640);
    await blur();
    await press('button', 'Sessions');
    await over(true);
    await type('no');
    await key('Escape');
    await over(false);
    await reads('*');
    await key('Escape');   // the second half of a double press: nobody has seen yet what the first one did
    await sleep(600);
    assert.deepEqual(typed(), []);
    await key('Escape');   // now it is for the program
    await eventually(() => assert.deepEqual(typed(), ['alpha:\x1b']));
    sent.length = 0;
    await search();
    await over(true);
    assert.equal(await searching(), true);
    await key('Escape');
    await over(false);
    assert.deepEqual(typed(), []);
    // the sessions that are open, in the order they were opened
    for (const name of ['beta', 'gamma']) { await key('ArrowDown', ALT | SHIFT); await shows(name); }
    for (const name of ['beta', 'alpha']) { await key('ArrowUp', ALT | SHIFT); await shows(name); }
    await reads('*');
  });

  await step('a web page beside the terminal has the keys; written anew it loads again, and what one goes on typing does not go to the agent', async () => {
    await press('.mobile-header button', 'Docs');
    await shows('alpha', '(docs)*');
    await press('[data-doc-path="page.html"]', null);
    await page.waitForEl('.session-show iframe');
    await sleep(500);
    await tablet.tap(middle(await tablet.rectOf('.session-show iframe')));
    await eventually(async () => assert.equal(await page.evaluate("document.activeElement.tagName"), 'IFRAME'));
    await sleep(300);
    await page.evaluate("document.querySelector('.session-show iframe').dataset.old = ''");
    fs.writeFileSync(path.join(tablet.repo, 'page.html'), '<!doctype html><title>Pricing</title><body><h1>New prices</h1></body>');
    await eventually(async () => assert.deepEqual(await page.evaluate("[...document.querySelectorAll('.session-show iframe')].map(frame => frame.dataset.old ?? 'new')"), ['new']));
    assert.equal(await page.evaluate("document.activeElement.tagName"), 'IFRAME', 'the page has the keys as before');
    await type('2 rows');
    await key('Enter', 0, 'Enter', '\r');
    await sleep(200);
    assert.deepEqual([await boxes(), typed()], [[''], []]);
    await tablet.tap(middle((await terminals())[0]));
    await shows('alpha*', '(docs)');
    await type('so');
    await reads('so*');
    await clear();
    await press('.doc-tabs-back', null, 'right');
    await page.waitForEl('[data-doc-path="plan.md"]');
    await press('.mobile-header button', 'Docs', 'left');
    await shows('alpha');
  });

  await step('two halves: a letter goes to the half in use, the keys move on by one session, a document beside the terminal lets letters through and keeps the rest', async () => {
    await press('.mobile-header button', 'Docs');
    await shows('alpha', '(docs)*');
    await press('[data-doc-path="plan.md"]', null);
    await page.waitForEl('.session-show .md-body h1');
    await tablet.tap(middle(await tablet.rectOf('.session-show .md-body')));
    await page.evaluate("document.querySelector('.session-show [data-doc-scroll]').focus()");
    await key(' ', 0, 'Space', ' ');
    await eventually(async () => assert.ok(await page.evaluate("document.querySelector('.session-show [data-doc-scroll]').scrollTop") as number > 100));
    await reads('');
    await type('why');
    await reads('why*');
    await shows('alpha*', '(docs)');
    await shot('keyboard-beside-document');
    await clear();
    await press('.mobile-header button', 'Docs', 'left');
    await shows('alpha');
    await press('.mobile-header button', 'Split view');
    await shows('alpha', '(list)*');
    await press('.mobile-side .sess-name', 'beta', 'right');
    await shows('alpha', 'beta*');
    await key('ArrowDown', ALT | SHIFT);
    await shows('alpha', 'gamma*');
    await reads('', '*');
    await type('z');
    await reads('', 'z*');
  });
});

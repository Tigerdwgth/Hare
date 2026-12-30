// tests/split-view-keyboard-browser.test.mts — 左右分屏时打的字进哪个会话（docs/split-view.md）：真 Chrome、真 relay、真 daemon、真会话。
// 规矩只有一条：标着的那一半是谁，字就进谁；它的终端被文档盖着，就谁也不进。每个动作之后马上敲一个字来看，不等焦点就位。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sleep } from './helpers/daemon-rig.mts';
import { terminalInItsFont } from './helpers/eventually.mts';
import { middle, skipReason, splitDriver, splitRig, type Point, type Rect } from './helpers/split-page.mts';

test('Split view: what is typed goes to the session that is marked, or nowhere', { skip: skipReason() }, async t => {
  const { rig, zmx, page } = await splitRig(t, ['alpha', 'beta', 'gamma'], { width: 1280, height: 800 });
  const { sent, eventually, rectOf, row, mouse, hover, click, step, shot, shows, terminals, drag, offers, press, type, typed, typesInto, menu } = splitDriver(t, page);
  const box = (expression: string) => page.evaluate(`(() => { const { x, y, width, height } = ${expression}.getBoundingClientRect(); return { x, y, width, height }; })()`) as Promise<Rect>;
  const key = (side: string, name: string) => box(`[...document.querySelectorAll('[data-side=${side}] button')].find(button => button.textContent.trim() === ${JSON.stringify(name)})`);
  const docsButton = () => page.clickEl('button.view-pill', 'Docs');
  const inDocuments = () => page.evaluate("!!document.activeElement.closest('.docs-panel')");
  const heading = () => page.evaluate("[...document.querySelectorAll('[data-terminal-heading] strong')].map(el => el.textContent)");
  /** From whatever is on the screen to these two, the second one marked */
  const sideBySide = async (left: string, right: string) => {
    if (await page.evaluate("!!document.querySelector('[data-terminal-heading][data-side=right]')")) await page.clickEl('[data-terminal-heading][data-side=right] button[aria-label="Close this side"]');
    await shows();
    await page.clickEl('.sess-name', left);
    await menu(right, 'Open in split view');
    await shows(left, `${right}*`);
  };
  const reload = async () => { await page.goto(rig.relay.httpBase + '/', 0); await page.waitForEl('.xterm'); await terminalInItsFont(t, page); await sleep(300); };

  await page.goto(rig.relay.httpBase + '/', 0);
  await eventually(async () => assert.equal(await page.evaluate("document.querySelectorAll('.sess-name').length"), 3));
  await page.clickEl('.sess-name', 'alpha');
  await terminalInItsFont(t, page);
  await typesInto('alpha');

  await step('opened beside another one, chosen in the list, dropped onto the other half', async () => {
    await menu('beta', 'Open in split view');
    await shows('alpha', 'beta*');
    await typesInto('beta');
    const [left, right] = await terminals();
    for (const [name, onto, expected] of [['beta', left, ['beta*', 'alpha']], ['alpha', left, ['alpha*', 'beta']], ['alpha', right, ['beta', 'alpha*']]] as const) {
      await drag(middle(await row(name)), middle(onto), false);
      await offers(new RegExp(name));
      await mouse('mouseReleased', middle(onto));
      await shows(...expected);
      await typesInto(name);
    }
    await page.clickEl('.sess-name', 'beta');
    await shows('beta*', 'alpha');
    await typesInto('beta');
  });

  await step('the keys that walk through the sessions reach the other half too', async () => {
    const next = async (key: 'ArrowUp' | 'ArrowDown') => {
      for (const type of ['rawKeyDown', 'keyUp']) await page.s('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: key === 'ArrowUp' ? 38 : 40, modifiers: 1 | 8 });
    };
    const [first, second, third] = await page.evaluate("[...document.querySelectorAll('.sess-name')].map(el => el.textContent)") as string[];
    await sideBySide(first, second);
    await next('ArrowUp');
    await shows(`${first}*`, second);
    await typesInto(first);
    await next('ArrowDown');
    await shows(first, `${second}*`);
    await typesInto(second);
    await next('ArrowDown');
    await shows(first, `${third}*`);
    await typesInto(third);
    await sideBySide('beta', 'alpha');
  });

  await step('a press on a key of the other half that slips on the way still brings the keyboard along', async () => {
    await page.clickEl('.sess-name', 'beta');
    await shows('beta*', 'alpha');
    const at = middle(await key('right', 'Esc'));
    await hover(at);
    await mouse('mousePressed', at);
    await mouse('mouseMoved', { x: at.x + 13, y: at.y });
    await mouse('mouseReleased', { x: at.x + 13, y: at.y });
    await shows('beta', 'alpha*');
    await typesInto('alpha');
  });

  await step('a name being typed in the list stays there when a key of a terminal is pressed', async () => {
    await menu('gamma', 'Rename');
    await page.waitForEl('.sess-item input');
    await type('par');
    sent.length = 0;
    await click(middle(await key('right', 'Esc')));
    await sleep(200);
    assert.equal(await page.evaluate("document.activeElement.closest('.sess-item')?.dataset.sessionKey.endsWith('gamma')"), true, 'the field keeps the keyboard');
    assert.deepEqual(sent.filter(message => /rename/.test(message.type)), []);
    assert.deepEqual(typed(), ['alpha:\x1b']);
    await press('Escape');
  });

  await step('documents over a terminal: nothing reaches it, the arrow keys and Space move the document, Escape brings the terminal back', async () => {
    await click(middle((await terminals())[1]));
    await type('clear; echo; echo plan.md');
    await press('Enter');
    // the path is alone on the second line
    const path = () => page.evaluate(`(() => {
      const line = [...document.querySelectorAll('[data-side=right] .xterm-rows > div')].find(row => row.textContent.trim() === 'plan.md');
      const text = line && document.createTreeWalker(line, NodeFilter.SHOW_TEXT).nextNode();
      if (!text) return null;
      const range = document.createRange(); range.selectNodeContents(text);
      const { x, y, height } = range.getBoundingClientRect(); return { x: x + 20, y: y + height / 2 };
    })()`) as Promise<Point | null>;
    await eventually(async () => assert.ok(await path()));
    // the machine is asked first whether there is such a file
    await eventually(async () => {
      const { x, y } = (await path())!;
      await hover({ x: x + 60, y: y + 60 });
      await hover({ x, y });
      assert.equal(await page.evaluate("!!document.querySelector('[data-side=right] .xterm-cursor-pointer')"), true);
    });
    await click((await path())!);
    await shows('beta', 'alpha+docs*');
    await typesInto(null);
    await page.waitForEl('.docs-panel[data-side=right] .md-body h1');
    await eventually(async () => assert.equal(await page.evaluate("document.activeElement.matches('[data-doc-scroll]')"), true, 'the document has the keyboard'));
    await type(' ');
    await eventually(async () => assert.ok(await page.evaluate('document.activeElement.scrollTop') as number > 100, 'Space scrolls it'));
    await shot('keyboard-1-document');
    // Shift+Tab: past the controls behind the document
    await page.evaluate("document.querySelector('.docs-panel[data-side=right] [role=tab][aria-selected=true]').focus()");
    for (let i = 0; i < 4; i++) {
      for (const type of ['rawKeyDown', 'keyUp']) await page.s('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, modifiers: 8 });
      assert.equal(await page.evaluate("!!document.activeElement.closest('[inert]')"), false);
    }
    const back = () => page.evaluate("document.querySelector('.docs-panel[data-side=right] [data-doc-scroll]').focus()");
    await back();
    await shows('beta', 'alpha+docs*');
    // Escape is for whatever is in use: the search field, a session being dragged, the menu of the document; the document stays
    await click(middle(await rectOf('[data-session-sidebar] input[type=search]')));
    await type('alp');
    await press('Escape');
    await eventually(async () => assert.equal(await page.evaluate("document.querySelector('[data-session-sidebar] input[type=search]').value"), ''));
    await drag(middle(await row('gamma')), middle((await terminals())[0]), false);
    await offers(/gamma/);
    await press('Escape');
    await eventually(async () => assert.equal(await page.evaluate("document.querySelector('.split-drop')"), null));
    await mouse('mouseReleased', middle((await terminals())[0]));
    await sleep(60);   // until then dnd-kit takes a click for the end of the drag
    const more = '.docs-panel[data-side=right] .folder-document-more', options = () => page.evaluate(`document.querySelector('${more}').getAttribute('aria-expanded')`);
    await click(middle(await rectOf(more)));
    await eventually(async () => assert.equal(await options(), 'true'));
    await press('Escape');
    await eventually(async () => assert.equal(await options(), 'false'));
    await shows('beta', 'alpha+docs*');
    await back();
    sent.length = 0;
    await press('Escape');
    await shows('beta', 'alpha*');
    assert.deepEqual(typed(), [], 'the program does not see that Escape');
    await typesInto('alpha');
    // also with the keyboard still in the list, where the page was opened
    await click(middle(await rectOf('.folder-name')));
    await shows('beta', 'alpha+docs*');
    await page.waitForEl('.docs-panel[data-side=right] .project-page');
    await press('Escape');
    await shows('beta', 'alpha*');
    await typesInto('alpha');
    // writing on that page: the first Escape only leaves the field
    await click(middle(await rectOf('.folder-name')));
    await shows('beta', 'alpha+docs*');
    const field = '.docs-panel[data-side=right] .project-page textarea';
    await page.waitForEl(field);
    await click(middle(await rectOf(field)));
    await type('buy');
    sent.length = 0;
    await press('Escape');
    assert.equal(await page.evaluate("document.activeElement.matches('textarea')"), false);
    assert.equal(await inDocuments(), true);
    await shows('beta', 'alpha+docs*');
    assert.equal(await page.evaluate(`document.querySelector('${field}').value`), 'buy');
    await press('Escape');
    await shows('beta', 'alpha*');
    assert.deepEqual(typed(), []);
    await typesInto('alpha');
  });

  await step('a covered terminal does not take the keyboard back after swapping, another view, a reload', async () => {
    await docsButton();
    await shows('beta', 'alpha+docs*');
    await typesInto(null);
    await menu('alpha', 'Swap sides');
    await shows('alpha+docs*', 'beta');
    await typesInto(null);
    await page.clickEl('button.view-pill', 'Usage');
    await sleep(200);
    await page.clickEl('button.view-pill', 'Terminal');
    await shows('alpha+docs*', 'beta');
    await sleep(300);
    await typesInto(null);
    await reload();
    await shows('alpha+docs*', 'beta');
    await typesInto(null);
    await click(middle((await terminals())[1]));
    await shows('alpha+docs', 'beta*');
    await typesInto('beta');
    await page.evaluate("document.querySelector('.docs-panel[data-side=left] [role=tab][aria-selected=true]').focus()");
    await shows('alpha+docs*', 'beta');
    await page.clickEl('.docs-panel[data-side=left] button[aria-label="Back to the terminal"]');
    await shows('alpha*', 'beta');
    await typesInto('alpha');
  });

  await step('not split: documents at full width leave no keyboard to the terminal behind them', async () => {
    const edge = async () => {
      const at = middle(await rectOf('.split-divider')), left = (await rectOf('[data-terminal-heading]')).x + 5;
      await drag(at, { x: left, y: at.y });
      await page.waitForEl('[data-docs-shell=expanded]');
    };
    await page.clickEl('[data-terminal-heading][data-side=right] button[aria-label="Close this side"]');
    await shows();
    await typesInto('alpha');
    await docsButton();
    await page.waitForEl('[data-docs-shell=side]');
    await page.evaluate("document.querySelector('.xterm-helper-textarea').focus()");
    await typesInto('alpha');
    await edge();
    await typesInto(null);
    assert.equal(await inDocuments(), true);
    // a path that goes to the session: the document makes room, the terminal has the keyboard
    await page.evaluate("document.querySelector('.docs-panel [data-tab=list]').click()");
    await page.waitForEl('.docs-panel [data-doc-path="plan.md"]');
    await page.clickEl('.docs-panel [data-doc-path="plan.md"]');
    await page.waitForEl('.docs-panel .doc-tab-panel[data-active=true] .md-body h1');
    await page.evaluate("document.querySelector('.docs-panel[data-active=true] .doc-tab-panel[data-active=true] .folder-document-more').click()");
    sent.length = 0;
    await page.clickEl('.docs-panel .doc-tab-panel[data-active=true] button', 'Path to agent');
    await page.waitForEl('[data-docs-shell=side]');
    assert.match(typed().join(), /^alpha:.*plan\.md $/);
    await typesInto('alpha');
    await edge();
    await typesInto(null);
    await reload();
    await page.waitForEl('[data-docs-shell=expanded]');
    await typesInto(null);
    // a split hides them, and brings them back
    await menu('gamma', 'Open in split view');
    await shows('alpha', 'gamma*');
    await typesInto('gamma');
    await page.clickEl('[data-terminal-heading][data-side=right] button[aria-label="Close this side"]');
    await page.waitForEl('[data-docs-shell=expanded]');
    await typesInto(null);
    await page.clickEl('.doc-tabs-action', 'Side by side');
    await page.waitForEl('[data-docs-shell=side]');
    await docsButton();
    await eventually(async () => assert.equal(await page.evaluate("document.querySelector('[data-docs-shell]')"), null));
  });

  await step('a session that has ended gives way to the one that takes its name', async () => {
    await menu('beta', 'Open in split view');
    await shows('alpha', 'beta*');
    await typesInto('beta');
    await press('Enter');   // the letters so far are no command
    await type('exit');
    await press('Enter');
    await eventually(() => assert.deepEqual(zmx.names().sort(), ['alpha', 'gamma']));
    await eventually(async () => assert.match(await page.evaluate("document.querySelector('[data-terminal-heading][data-side=right]')?.innerText ?? ''") as string, /Ended/));
    await menu('alpha', 'Rename');
    await page.waitForEl('.sess-item input');
    await page.evaluate("document.querySelector('.sess-item input').select()");
    await type('beta');
    await press('Enter');
    await shows();
    await eventually(async () => assert.deepEqual(await heading(), ['beta']));
    await shot('keyboard-2-renamed');
  });
  assert.deepEqual(page.logs.filter((entry: { type: string }) => entry.type === 'exception' || entry.type === 'error'), []);
});

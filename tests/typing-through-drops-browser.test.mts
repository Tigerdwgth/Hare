// What a person types into the box below the terminal while the connection drops: nothing is lost, nothing sends itself, and a
// short drop moves nothing. Real relay, daemon, zmx and Chrome (helpers/typing-fixture.mts).
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { sleep } from './helpers/daemon-rig.mts';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { BOX, DEVICES, MAYBE_LOST, NOT_CONNECTED, NOT_UPLOADED, startTypingFixture, typingSkipReason } from './helpers/typing-fixture.mts';

describe('typing while the connection drops', { skip: typingSkipReason() }, () => {
  const cleanup = new FixtureCleanup();
  let f: Awaited<ReturnType<typeof startTypingFixture>>;
  before(async () => { f = await startTypingFixture(cleanup, ['steady-desktop', 'steady-phone', 'short-desktop', 'short-phone', 'renewed-desktop', 'renewed-phone', 'reading', 'reload-desktop', 'reload-phone', 'opening', 'early', 'long-history', 'renaming', 'twice', 'keys', 'upload', 'covered'], { 'long-history': 4000 }); });
  after(() => cleanup.close());

  for (const device of DEVICES) {
    test(`${device}: every letter typed through a three second cut is in the box, pinyin included, and Enter waits for the person`, async t => {
      const p = await f.open(t, 'steady-' + device, { device });
      const text = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
      let cut = 0, back = false;
      for (const [i, letter] of [...text].entries()) {
        if (i === 10) { f.proxy.cut({ then: 'refuse' }); cut = Date.now(); }
        if (cut && !back && Date.now() - cut > 3000) { f.proxy.accept(); back = true; }
        await p.write(letter);
        await sleep(60);
      }
      assert.equal(await p.value(), text);
      if (!back) f.proxy.cut({ then: 'refuse' });

      await p.page.s('Input.imeSetComposition', { text: 'shijie', selectionStart: 6, selectionEnd: 6 });
      f.proxy.cut({ then: 'refuse' });
      await p.page.s('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Process', code: 'KeyE', windowsVirtualKeyCode: 229 });
      await sleep(300);
      await p.page.s('Input.insertText', { text: '世界' });
      assert.equal(await p.value(), text + '世界');
      await p.enter();
      await p.wait(async () => assert.equal(await p.notice(), NOT_CONNECTED));
      assert.equal(await p.value(), text + '世界');
      f.proxy.accept();
      await p.ready();
      await sleep(500);
      assert.deepEqual([p.received(), await p.value()], ['', text + '世界'], 'nothing sends itself');
      await p.enter();
      await p.wait(() => assert.equal(p.received(), text + '世界\r'));
      assert.equal(await p.value(), '');
    });

    test(`${device}: a drop of a second moves nothing, resizes nothing and keeps the selected text until the terminal is back`, async t => {
      const p = await f.open(t, 'short-' + device, { device });
      f.rig.hookFrom({ ZMX_SESSION: 'cc-short-' + device, ZMX_DIR: f.zmx.dir }, { hook_event_name: 'PermissionRequest', session_id: 'short-' + device });
      if (device === 'phone') await p.wait(async () => assert.equal(await p.evaluate(`document.querySelectorAll('.terminal-permission-answers.numbered button').length`), 2));
      await sleep(500);
      const { x, y } = await p.evaluate(`(({ x, y }) => ({ x, y }))(document.querySelector('.xterm-screen').getBoundingClientRect())`) as { x: number; y: number };
      if (device === 'desktop') {
        const mouse = (type: string, dx: number, buttons: number) => p.page.s('Input.dispatchMouseEvent', { type, x: x + dx, y: y + 60, button: 'left', buttons, clickCount: 1 });
        await mouse('mousePressed', 5, 1);
        await mouse('mouseMoved', 60, 1);
        await mouse('mouseReleased', 60, 0);
      }
      const selected = `!!document.querySelector('.xterm-selection div')`;
      assert.equal(await p.evaluate(selected), device === 'desktop');
      const height = `Math.round(document.querySelector('.xterm').getBoundingClientRect().height)`;
      const before = await p.evaluate(height);
      await p.evaluate(`window.heights = new Set(); (function look() { heights.add(${height}); requestAnimationFrame(look); })(); true`);
      p.frames.length = 0;
      f.proxy.cut();
      await sleep(600);
      assert.doesNotMatch(await p.title(), /Offline|Reconnecting/);
      assert.deepEqual([await p.evaluate(selected), p.connections()], [device === 'desktop', 1]);
      await p.wait(() => assert.equal(p.connections(), 2));
      await p.ready();
      await sleep(600);
      assert.deepEqual(await p.evaluate('[...heights]'), [before]);
      assert.deepEqual(p.frames.filter(f => f.type === 'terminal_resize'), []);
    });
  }

  for (const device of DEVICES) {
    test(`${device}: a renewed sign-in ticket leaves the connections and the terminal alone, and the next connection is made with it`, async t => {
      const p = await f.open(t, 'renewed-' + device, { device, direct: true });
      await p.page.s('Page.addScriptToEvaluateOnNewDocument', { source: `{ const now = Date.now; window.later = 0; Date.now = () => now() + later; }` });
      p.frames.length = 0;
      await p.reload();
      // the phone opens a terminal it had before over the relay and changes to the direct connection right after
      await p.wait(() => assert.ok('direct' in p.frames.findLast(frame => frame.type === 'open_terminal')!));
      const before = p.connections();
      const sockets: string[] = [];
      p.page.on('Network.webSocketCreated', ({ url }: { url: string }) => { sockets.push(url); });
      const ticket = () => p.evaluate(`localStorage.getItem('hare:session-ticket:' + localStorage.signInId)`) as Promise<string>;
      const first = await ticket();
      await sleep(1100);   // a ticket made within the same second would be the same text
      p.frames.length = 0;
      // the page is looked at again two hours later
      await p.evaluate(`later = 2 * 3600_000; document.dispatchEvent(new Event('visibilitychange'))`);
      await p.wait(async () => assert.notEqual(await ticket(), first));
      await sleep(1000);
      assert.deepEqual([sockets, p.frames.filter(frame => /_terminal$/.test(frame.type))], [[], []]);
      f.proxy.cut();
      await p.wait(() => assert.equal(p.connections(), before + 1));
      const [relay] = sockets.filter(url => url.includes(`:${f.proxy.port}/`));
      assert.equal(new URL(relay).searchParams.get('token'), await ticket());
      await p.ready();
    });
  }

  test('someone reading further up stays there through a drop, and when the terminal changes between the direct connection and the relay', async t => {
    const p = await f.open(t, 'reading', { direct: true });
    const opened = () => p.frames.filter(frame => frame.type === 'open_terminal' && frame.sessionId === 'reading');
    const reopened = async (count: number) => {
      await p.wait(() => assert.equal(opened().length, count));
      await sleep(800);
      await p.wait(async () => assert.equal(await lines(), reading));   // a busy machine needs longer for the history
    };
    const lines = () => p.evaluate(`[...document.querySelectorAll('.xterm-rows > div')].filter(row => row.checkVisibility()).map(row => row.textContent.trim()).filter(Boolean).join()`) as Promise<string>;
    const { x, y } = await p.evaluate(`(({ x, y }) => ({ x: x + 100, y: y + 100 }))(document.querySelector('.xterm-screen').getBoundingClientRect())`) as { x: number; y: number };
    // The place is counted in lines from the end. When the font arrives in the middle of the first replay, that ends one line
    // shorter than the next one: read in a terminal that has been opened at the size it keeps
    const received = f.directProxy.toBrowsers();
    f.proxy.cut();
    await p.wait(() => assert.ok(opened().length === 2 && f.directProxy.toBrowsers() > received + 1000));
    await p.ready();
    await sleep(500);
    for (let i = 0; i < 8; i++) await p.page.s('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: -120 });
    await sleep(500);
    const reading = await lines();
    assert.doesNotMatch(reading, /line 120;/);
    f.proxy.cut();
    await reopened(3);
    f.directProxy.cut({ then: 'refuse' });
    await reopened(4);
    f.directProxy.accept();
    await p.page.clickEl('.sess-name', 'steady-desktop');   // a terminal that is shown again tries the direct connection at once
    await sleep(300);
    await p.page.clickEl('.sess-name', 'reading');
    await reopened(5);
    assert.deepEqual(opened().map(frame => 'direct' in frame), [true, true, true, false, true]);
  });

  test('half a sentence is still there after a reload, and gone once it was sent', async t => {
    for (const device of DEVICES) {
      const p = await f.open(t, 'reload-' + device, { device });
      await p.write('half a sent');
      await p.reload();
      assert.equal(await p.value(), 'half a sent');
      await p.write('ence');
      await p.enter();
      await p.wait(() => assert.equal(p.received(), 'half a sentence\r'));
      await p.answered();
      await p.reload();
      assert.equal(await p.value(), '');
    }
  });

  test('a line sent the moment the page is usable again, before the terminal has reopened, arrives once', async t => {
    const p = await f.open(t, 'opening');
    await p.write('early bird');
    f.directProxy.cut({ then: 'ignore' });   // the terminal waits for it in vain before it opens over the relay
    await p.evaluate(`localStorage.removeItem('directFailed')`);   // an address known not to answer is not waited for
    f.proxy.cut();
    // From inside the page, in the same frame in which the keys come back
    await p.evaluate(`new Promise(done => (function look() {
      if (!document.querySelector('.terminal-toolbar').disabled && window.gone) {
        document.querySelector('${BOX}').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        done(true);
        return;
      }
      window.gone ||= document.querySelector('.terminal-toolbar').disabled;
      requestAnimationFrame(look);
    })())`);
    await p.wait(() => assert.equal(p.received(), 'early bird\r'));
    await sleep(1000);
    assert.deepEqual([p.received(), await p.value()], ['early bird\r', '']);
  });

  test('several lines still there after a reload go out as one text, however early Enter comes and however slowly the history arrives', async t => {
    for (const session of ['early', 'long-history']) {
      const p = await f.open(t, session);
      await p.write('first\nsecond\nthird');
      f.directProxy.cut({ then: 'ignore' });   // the terminal waits for it in vain, and until it has opened nobody knows how to send several lines
      await p.evaluate(`localStorage.removeItem('directFailed')`);   // an address known not to answer is not waited for
      await p.reload({ ready: false });
      const held = await p.evaluate(`new Promise(done => (function look() {
        const box = document.querySelector('${BOX}');
        if (!box?.value || document.querySelector('.terminal-toolbar').disabled) { requestAnimationFrame(look); return; }
        box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        requestAnimationFrame(() => done(box.value));   // read here: on a slow machine the lines may be gone before the next question from outside
      })())`);
      if (session === 'long-history') f.proxy.setRates({ download: 60 * 1024 });
      t.after(() => f.proxy.setRates());
      assert.equal(held, 'first\nsecond\nthird');
      const once = '\x1b[200~first\rsecond\rthird\x1b[201~\r';
      await p.wait(() => assert.equal(p.received(), once));
      await sleep(500);
      assert.deepEqual([p.received(), await p.value()], [once, '']);
    }
  });

  test('a lost line that waits for the end of a word does not replace newer text when the session is renamed meanwhile', async t => {
    const p = await f.open(t, 'renaming');
    f.proxy.freeze();
    await p.write('lost line');
    await p.enter();
    await p.write('newer text ');
    await p.page.s('Input.imeSetComposition', { text: 'ni', selectionStart: 2, selectionEnd: 2 });
    await p.wait(() => assert.equal(p.connections(), 2));
    await p.ready();
    assert.equal(await p.value(), 'newer text ni');
    f.rig.browser.send(JSON.stringify({ type: 'rename_session', machineId: 'workbox', sessionId: 'renaming', newName: 'renamed' }));
    await p.wait(async () => assert.deepEqual([await p.value(), await p.notice()], ['lost line\nnewer text ni', MAYBE_LOST]));
  });

  test('phone: a second page of the same browser does not bring back what the first one sent', async t => {
    const p = await f.open(t, 'twice', { device: 'phone' });
    await p.write('sent once');
    await p.evaluate(`(() => {
      const frame = Object.assign(document.createElement('iframe'), { id: 'second', src: location.href });
      frame.style.cssText = 'position:fixed;inset:0;width:390px;height:844px;opacity:0;pointer-events:none';
      document.body.append(frame);
    })()`);
    const second = () => p.evaluate(`document.querySelector('#second').contentDocument?.querySelector('${BOX}')?.value ?? null`);
    await p.wait(async () => assert.equal(await second(), 'sent once'));
    await p.write('');
    await p.enter();
    await p.wait(() => assert.equal(p.received(), 'sent once\r'));
    await p.answered();
    await p.wait(async () => assert.equal(await second(), ''));   // it hears of it from the storage, in its own time
    await p.evaluate(`(() => {
      const { contentDocument: page } = document.querySelector('#second');
      page.querySelector('${BOX}').focus();
      page.execCommand('insertText', false, '!');
      page.execCommand('delete');
    })()`);
    await p.reload();
    assert.equal(await p.value(), '');
  });

  test('someone who types into the terminal while the history is still being replayed is not moved up again', async t => {
    const p = await f.open(t, 'keys');
    f.proxy.cut();
    await p.wait(() => assert.equal(p.connections(), 2));
    await p.ready();
    await sleep(500);
    const top = `[...document.querySelectorAll('.xterm-rows > div')].filter(row => row.checkVisibility()).map(row => row.textContent.trim()).find(Boolean)`;
    const end = await p.evaluate(top);
    const { x, y } = await p.evaluate(`(({ x, y }) => ({ x: x + 100, y: y + 100 }))(document.querySelector('.xterm-screen').getBoundingClientRect())`) as { x: number; y: number };
    for (let i = 0; i < 8; i++) await p.page.s('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: -120 });
    await sleep(500);
    const reading = await p.evaluate(top);
    assert.notEqual(reading, end);
    f.proxy.cut();
    // From inside the page, in the frame in which the end of the output appears
    await p.evaluate(`new Promise(done => (function look() {
      if (${top} !== ${JSON.stringify(end)}) { requestAnimationFrame(look); return; }
      document.querySelector('.xterm-helper-textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', keyCode: 75, bubbles: true, cancelable: true }));
      done(true);
    })())`);
    await sleep(500);
    assert.equal(await p.evaluate(top), end);
  });

  test('a picture cut off while uploading keeps the words back until it is retried or removed', async t => {
    const p = await f.open(t, 'upload');
    const photo = path.join(f.rig.data, 'photo.png');
    fs.writeFileSync(photo, randomBytes(3 * 1024 * 1024));
    f.proxy.setRates({ upload: 500 * 1024 });
    t.after(() => f.proxy.setRates());
    const card = (status: string) => p.wait(async () => assert.equal(await p.evaluate(`document.querySelector('[role=listitem][data-status]')?.dataset.status`), status), 20_000);
    await p.pickFile(photo);
    await sleep(1500);
    f.proxy.setRates();
    f.proxy.cut();
    await card('error');
    await p.ready();
    await p.write('look at this');
    await p.enter();
    await p.wait(async () => assert.equal(await p.notice(), NOT_UPLOADED));
    assert.deepEqual([p.received(), await p.value()], ['', 'look at this']);

    await p.page.clickEl('[role=listitem] button', 'Retry');
    await card('ready');
    await p.enter();
    await p.wait(() => assert.match(p.received(), /photo\.png look at this\r$/));
  });

  test('a document over the full width covers the input box, and an enlarged attachment covers the document beside it', async t => {
    const p = await f.open(t, 'covered');
    await p.page.clickEl('button', 'Docs');
    await p.page.waitForEl('[data-doc-path="plan.md"]');
    await p.page.clickEl('[data-doc-path="plan.md"]');
    await p.page.waitForEl('.md-body h1');
    fs.writeFileSync(path.join(f.rig.data, 'dot.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'));
    await p.pickFile(path.join(f.rig.data, 'dot.png'));
    await p.page.waitForEl('button[aria-label="Preview dot.png"]');
    await p.page.clickEl('button[aria-label="Preview dot.png"]');
    await p.page.waitForEl('[role=dialog][aria-label="Preview dot.png"]');
    const at = (selector: string, owner: string) => p.evaluate(`(() => {
      const { left, right, top, bottom } = document.querySelector('${selector}').getBoundingClientRect();
      return [.1, .5, .9].map(part => !!document.elementFromPoint(left + (right - left) * part, (top + bottom) / 2)?.closest('${owner}'));
    })()`);
    assert.deepEqual(await at('[data-docs-shell]', '[role=dialog]'), [true, true, true]);
    await p.page.clickEl('[role=dialog] button', 'Close');
    await p.write('a draft\nof\nseveral\nlines');
    await p.page.clickEl('button[title^="Expand to full width"]');
    await p.page.waitForEl('[data-docs-shell=expanded]');
    assert.deepEqual(await at(BOX, '[data-docs-shell]'), [true, true, true]);
  });
});

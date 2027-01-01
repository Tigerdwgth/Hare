// The phone page inside the app: real relay, real build, real Chrome. The app is played by StandInApp, which checks every message
// against packages/mobile-contract/bridge-v1.json. Its ticket and its shares live in this process, so they outlast the page the
// way the app's own storage does. The address is plain http on another host: a page there has no navigator.clipboard.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, describe, test, type TestContext } from 'node:test';
import { assignSession, createFolder, deleteFolder } from '../packages/server/session-folders.mts';
import taskRelay from '../packages/server/tests/helpers/test-relay.js';
import { StandInApp } from '../packages/mobile-contract/stand-in-app.mts';
import cdp from '../website/tools/demo-screenshots/cdp.js';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { serveFrontend } from './helpers/serve-frontend.mts';

const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
/** The scripts the app's own UI tests put into the page */
const [signInScript, probeScript] = ['sign-in', 'bridge-probe'].map(name =>
  readFileSync(path.resolve(import.meta.dirname, `../packages/mobile-e2e/page/${name}.js`), 'utf8'));

/** What the app puts into the page before the page's own scripts: hareNative on Android, a message handler on iOS. toApp is a CDP binding. */
const BRIDGE = {
  android: `if (top === self) {
    globalThis.hareNative = { onmessage: null, postMessage: text => toApp(text) };
    globalThis.fromApp = text => hareNative.onmessage({ data: text });
  }`,
  ios: `if (top === self) {
    const waiting = new Map();
    globalThis.webkit = { messageHandlers: { hareNative: { postMessage: text => new Promise(resolve => {
      waiting.set(JSON.parse(text).id, resolve);
      toApp(text);
    }) } } };
    globalThis.fromApp = text => {
      const { id } = JSON.parse(text);
      if (id === undefined) dispatchEvent(new CustomEvent('hare-native', { detail: text }));
      else waiting.get(id)(text);
    };
  }`,
};

describe('the phone page inside the app', { skip: !existsSync(chrome) && 'Chrome unavailable' }, () => {
  const cleanup = new FixtureCleanup();
  let h: Awaited<ReturnType<typeof taskRelay.startRelay>>;
  let machine: Awaited<ReturnType<typeof h.machine>>;
  let browser: Awaited<ReturnType<typeof cdp.launch>>;
  let dist: string;

  before(async () => {
    h = await taskRelay.startRelay({ users: [['alice', 'password'], ['bob', 'password']], machines: ['workbox'] });
    cleanup.defer(() => h.stop());
    dist = await serveFrontend(h.server, h.dataDir);
    for (const [session, owner] of [['notes', 'alice'], ['site', 'alice'], ['draft', 'bob']]) h.owners.setOwner('workbox', session, owner);
    machine = await h.machine('workbox', ['notes', 'site', 'draft'].map(id => taskRelay.S(id)));
    machine.on('message', raw => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'pty_open') machine.send(JSON.stringify({ type: 'pty_data', sessionId: msg.sessionId, data: btoa('\x1bc\x1b[?2004h') }));
      if (msg.type !== 'upload_file') return;
      const { browserId, uploadId, sessionId, name } = msg;
      machine.send(JSON.stringify({ type: 'file_uploaded', browserId, uploadId, sessionId, name, path: `/tmp/${name}` }));
    });
    browser = await cdp.launch(['--no-proxy-server', '--host-resolver-rules=MAP relay.example.com 127.0.0.1']);
    cleanup.defer(() => browser.close());
  });
  after(() => cleanup.close());

  async function openApp(t: TestContext, app: StandInApp) {
    const page = await browser.newPage({ width: 390, height: 844, mobile: true, scale: 1, isolated: true, signal: t.signal });
    const address = `http://relay.example.com:${h.port}/m`;
    let refreshes = 0;
    const urls: string[] = [];
    page.on('Network.requestWillBeSent', ({ request }: { request: { url: string } }) => {
      urls.push(request.url);
      if (request.url.endsWith('/api/session/refresh')) refreshes += 1;
    });
    // Answers go to the document that asked: after a reload the old one is gone
    page.on('Runtime.bindingCalled', ({ payload, executionContextId }: { payload: string; executionContextId: number }) => {
      const expression = `fromApp(${JSON.stringify(app.answer(payload))})`;
      page.s('Runtime.evaluate', { expression, contextId: executionContextId }).catch(() => {});
    });
    await page.s('Runtime.addBinding', { name: 'toApp' });
    for (const source of [BRIDGE[app.platform], signInScript, probeScript, `localStorage.setItem('hare:locale', 'en')`]) await page.s('Page.addScriptToEvaluateOnNewDocument', { source });
    const eventually = (check: () => void | Promise<void>) => t.waitFor(check, { timeout: 15_000, interval: 50 });
    return {
      page, eventually, urls,
      refreshes: () => refreshes,
      load: () => page.goto(address, 0),
      signIn: (username: string) => page.evaluate(`hareSignIn(${JSON.stringify(username)}, 'password')`),
      emit: (event: string) => page.evaluate(`fromApp(${JSON.stringify(event)}); true`),
      /** Everything this site keeps in the browser, as text */
      stored: () => page.evaluate('JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage), document.cookie])') as Promise<string>,
      /** Taps the one visible button with this name */
      async tap(label: string, scope = 'body') {
        await eventually(async () => assert.equal(await page.evaluate(`(() => {
          const found = [...document.querySelectorAll(${JSON.stringify(`${scope} button`)})]
            .filter(b => b.checkVisibility() && (b.getAttribute('aria-label') ?? b.textContent.trim()) === ${JSON.stringify(label)});
          if (found.length === 1) found[0].click();
          return found.length;
        })()`), 1, label));
      },
      signInPage: () => page.evaluate(`!!document.querySelector('form input[name="password"]')`) as Promise<boolean>,
      sessions: () => page.evaluate(`[...document.querySelectorAll('.mobile-session-row .sess-name')].map(e => e.textContent)`) as Promise<string[]>,
    };
  }
  type OpenPage = Awaited<ReturnType<typeof openApp>>;

  const works = async (token: string) => (await h.request('GET', '/api/me', { token })).status === 200;
  const typed = (session: string) => machine.msgs.filter(m => m.type === 'pty_input' && m.sessionId === session)
    .map(m => Buffer.from(m.data, 'base64').toString()).join('');
  const composer = (p: OpenPage) => p.page.evaluate(`[...document.querySelectorAll('[data-terminal-composer]')].find(e => e.checkVisibility())?.value`);
  const last = (app: StandInApp, type: Parameters<StandInApp['payloads']>[0]) => app.payloads(type).at(-1);

  test('Android: back from a terminal leads to the project page it was opened from', async t => {
    const website = createFolder('alice', 'Website')!.id;
    t.after(() => { deleteFolder('alice', website); });
    assignSession('alice', 'workbox', 'site', website);
    const app = new StandInApp('android'), p = await openApp(t, app);
    const shows = (selector: string) => p.page.evaluate(`!!document.querySelector(${JSON.stringify(selector)})?.checkVisibility()`);
    const depth = (n: number) => p.eventually(() => assert.deepEqual(last(app, 'back.state'), { depth: n }));
    await p.load();
    await p.signIn('alice');
    await p.tap('Folder Website');
    await p.eventually(async () => assert.equal(await shows('.project-page'), true));
    await p.tap('Unused sessions 1', '.project-page');
    await p.tap('site', '.project-page');
    await p.eventually(() => assert.deepEqual(last(app, 'session.visible'), { machineId: 'workbox', sessionId: 'site' }));
    await depth(1);
    await p.emit(app.event('back'));
    await p.eventually(async () => assert.equal(await shows('.project-page'), true));
    await p.emit(app.event('back'));
    await p.eventually(async () => assert.deepEqual([await shows('.project-page'), await shows('.mobile-session-list')], [false, true]));
    await p.emit(app.event('back'));
    await p.eventually(() => assert.deepEqual(last(app, 'session.visible'), { machineId: 'workbox', sessionId: 'site' }));
    await depth(0);
    await p.page.close();
  });

  test('Android: sign in, reload, use the clipboard, go back, take a share, sign out', async t => {
    const app = new StandInApp('android');
    const p = await openApp(t, app);
    // The app's tests try the bridge on the page while the page uses it: each gets its own answers. Here the page connects, in a
    // script it fetches on its own, after the probe has started and before the app has answered the probe.
    const held = new Promise<string>(resolve => { p.page.on('Fetch.requestPaused', (e: { requestId: string }) => resolve(e.requestId)); });
    const assets = path.join(dist, 'assets');
    const connects = readdirSync(assets).filter(name => /^shared-.*\.js$/.test(name) && readFileSync(path.join(assets, name), 'utf8').includes('hareNative'));
    assert.equal(connects.length, 1);
    await p.page.s('Fetch.enable', { patterns: [{ urlPattern: `*/assets/${connects[0]}` }] });
    await p.load();
    const requestId = await held;
    await p.page.evaluate(`(() => {
      const deliver = fromApp;
      let pageConnected;
      const connected = new Promise(resolve => { pageConnected = resolve; });
      fromApp = text => {
        if (JSON.parse(text).id === 'probe') { connected.then(() => deliver(text)); return; }
        deliver(text);
        pageConnected();
      };
    })()`);
    const probing = p.page.evaluate('hareBridgeProbe()');
    await p.page.evaluate('new Promise(requestAnimationFrame)');
    await p.page.s('Fetch.continueRequest', { requestId });
    const probe = await probing;
    assert.equal(probe.error, null);
    assert.equal(JSON.parse(probe.reply).id, 'probe');
    await p.page.s('Fetch.disable');
    await p.signIn('alice');
    assert.equal(app.ticket?.username, 'alice');
    const first = app.ticket.token;
    assert.ok(await works(first));
    assert.equal((await p.stored()).includes(first), false, 'the ticket is not in the page storage');
    await p.eventually(async () => assert.deepEqual((await p.sessions()).sort(), ['notes', 'site']));

    // The app learns which server this is from the relay's own greeting
    await p.eventually(() => assert.ok(last(app, 'server.info')));
    const server = last(app, 'server.info')!;
    assert.match(server.serverId, /^[\w-]{16}$/);
    assert.equal(server.username, 'alice');
    assert.ok(server.features.includes('notify-stream/1'));
    assert.deepEqual(server.entries, []);

    // The page forgets everything; the app hands the ticket back, and the page renews it at once
    const renewals = p.refreshes(), writes = app.payloads('ticket.set').length;
    await p.load();
    await p.eventually(async () => assert.deepEqual((await p.sessions()).sort(), ['notes', 'site']));
    assert.equal(await p.signInPage(), false);
    await p.eventually(() => assert.ok(p.refreshes() > renewals && app.payloads('ticket.set').length > writes));
    assert.ok(await works(app.ticket.token));
    for (const token of [first, app.ticket.token]) assert.equal((await p.stored()).includes(token), false);
    await p.eventually(() => assert.equal(app.payloads('server.info').length, 2));
    assert.equal(last(app, 'server.info')!.serverId, server.serverId);

    await p.tap('notes');
    await p.eventually(() => assert.deepEqual(last(app, 'session.visible'), { machineId: 'workbox', sessionId: 'notes' }));

    assert.equal(await p.page.evaluate('typeof navigator.clipboard'), 'undefined');
    app.clipboard = 'npm test';
    await p.tap('More', '.mobile-terminal-dock');
    await p.tap('Paste clipboard contents into the terminal');
    await p.eventually(() => assert.equal(typed('notes'), 'npm test'));

    // Back closes the panel of more keys and the drawer, and the app knows when there is nothing left to close
    await p.eventually(() => assert.deepEqual(last(app, 'back.state'), { depth: 0 }));
    await p.tap('More', '.mobile-terminal-dock');
    await p.eventually(() => assert.deepEqual(last(app, 'back.state'), { depth: 1 }));
    await p.emit(app.event('back'));
    await p.eventually(() => assert.deepEqual(last(app, 'back.state'), { depth: 0 }));
    assert.equal(await p.page.evaluate(`document.querySelectorAll(':popover-open').length`), 0);
    await p.tap('Sessions');
    await p.eventually(() => assert.deepEqual(last(app, 'back.state'), { depth: 1 }));
    assert.equal(last(app, 'session.visible'), null);
    await p.emit(app.event('back'));
    await p.eventually(() => assert.deepEqual(last(app, 'back.state'), { depth: 0 }));
    await p.eventually(() => assert.deepEqual(last(app, 'session.visible'), { machineId: 'workbox', sessionId: 'notes' }));

    // A share: the text waits in the input box, the file (more than one chunk) is uploaded and waits above it. Nothing is typed
    const photo = Uint8Array.from({ length: 1_500_000 }, (_, i) => (i * 7) % 256);
    await p.emit(app.share('share-1', [
      { kind: 'text', name: 'note.txt', mime: 'text/plain', text: 'What is wrong here?\nhttps://example.com' },
      { kind: 'file', name: 'photo.jpg', mime: 'image/jpeg', bytes: photo },
    ]));
    await p.eventually(async () => assert.equal(await p.page.evaluate(`(() => {
      const row = [...document.querySelectorAll('[data-share-session]')].find(b => b.textContent.includes('site'));
      row?.click();
      return !!row;
    })()`), true));
    await p.eventually(async () => assert.equal(await composer(p), 'What is wrong here?\nhttps://example.com'));
    await p.eventually(async () => assert.equal(await p.page.evaluate(`document.querySelector('[role=listitem][data-status=ready]')?.textContent.startsWith('photo.jpg')`), true));
    const upload = machine.msgs.find(m => m.type === 'upload_file');
    assert.ok(Buffer.from(upload.data, 'base64').equals(Buffer.from(photo)), 'the file arrived whole');
    assert.deepEqual(app.payloads('share.read').map(({ offset }) => offset), [0, 1024 * 1024]);
    assert.deepEqual(app.pendingShares(), []);
    assert.equal(typed('site'), '');
    // The person sends both as one line
    await p.tap('Send the text in the box, or press Enter if it is empty');
    await p.eventually(() => assert.match(typed('site'), /^[^\r\n]*\/tmp\/photo\.jpg What is wrong here\?[^]*\r$/));

    const renewed = app.ticket.token;
    await p.tap('More', '.mobile-header');
    await p.tap('Settings', '[role="dialog"]');
    await p.tap('Sign out', '[role=dialog][aria-label="Settings"]');
    await p.tap('Sign out', '[role="alertdialog"]');
    await p.eventually(async () => assert.equal(await p.signInPage(), true));
    await p.eventually(() => assert.equal(app.ticket, null));
    assert.equal(last(app, 'session.visible'), null);
    assert.equal((await p.stored()).includes(renewed), false);
    // The relay connection carries the ticket in its address, as in every browser; nothing the page loads does
    assert.deepEqual(p.urls.filter(url => url.includes(renewed) || url.includes(first)), []);
    assert.deepEqual(app.problems, []);
    assert.deepEqual(p.page.logs.filter(entry => entry.type === 'exception'), []);
    await p.page.close();
  });

  test('Android: the page fills the screen, its header beside the camera', async t => {
    const app = new StandInApp('android');
    const p = await openApp(t, app);
    await p.load();
    await p.signIn('alice');
    await p.tap('notes');
    await p.eventually(async () => assert.equal(await p.page.evaluate(`!!document.querySelector('.mobile-terminal-keys')`), true));
    const layout = () => p.page.evaluate(`(() => {
      const box = e => { const { left, top, right, bottom } = e.getBoundingClientRect(); return { left, top, right, bottom }; };
      const seen = s => [...document.querySelectorAll(s)].filter(e => e.checkVisibility());
      const [header] = seen('.mobile-header'), [keys] = seen('.mobile-terminal-keys');
      return { header: box(header), title: box(seen('.mobile-header strong')[0]), keys: box(keys),
        parts: [...seen('.mobile-header button, .mobile-header strong, .quota-strip')].map(box),
        keyLabels: seen('.mobile-terminal-keys button > *').map(box) };
    })()`);
    type Box = { left: number; top: number; right: number; bottom: number };
    const above = (await layout()).header;
    assert.equal(above.top, 0);

    const hole = { left: 184, right: 207 };
    await p.emit(app.event('edges', { top: 48, right: 0, bottom: 20, left: 0, hole }));
    await p.eventually(async () => assert.equal((await layout()).header.bottom, 48));
    const beside = await layout();
    for (const part of beside.parts as Box[]) {
      assert.ok(part.bottom <= 48 && (part.right <= hole.left || part.left >= hole.right), JSON.stringify(part));
    }
    assert.ok(beside.title.right > beside.title.left, 'the title has room');
    assert.equal(beside.keys.bottom, 844, 'the keys reach the edge');
    // The gesture handle is a thin line inside those 20 px; the labels stay above it
    for (const label of beside.keyLabels as Box[]) assert.ok(label.bottom <= 844 - 14, JSON.stringify(label));

    // One row, everything in sight, and each key big enough for a finger
    const keyButtons = await p.page.evaluate(`[...document.querySelectorAll('.mobile-terminal-keys button')].filter(e => e.checkVisibility())
      .map(e => { const { left, top, right, bottom } = e.getBoundingClientRect(); return { left, top, right, bottom }; })`) as Box[];
    assert.equal(keyButtons.length, 9);
    for (const key of keyButtons) {
      assert.equal(key.top, keyButtons[0].top);
      assert.ok(key.bottom === 844 && key.bottom - key.top >= 48 && key.right - key.left >= 40 && key.right <= 390, JSON.stringify(key));
    }

    // A notch too wide to sit beside: the header's color fills its row, the content stays below
    await p.emit(app.event('edges', { top: 48, right: 0, bottom: 0, left: 0, hole: { left: 90, right: 300 } }));
    await p.eventually(async () => assert.equal((await layout()).header.bottom, 48 + above.bottom));
    const below = await layout();
    assert.equal(below.header.top, 0);
    assert.ok(below.title.top >= 48);
    assert.deepEqual(app.problems, []);
    await p.page.close();
  });

  test('Android: every full page has its header beside the camera and reaches both ends of the screen', async t => {
    const website = createFolder('alice', 'Website relaunch for the spring campaign')!.id;
    const child = createFolder('alice', 'Design', website)!.id;
    t.after(() => { for (const id of [child, website]) deleteFolder('alice', id); });
    const app = new StandInApp('android'), p = await openApp(t, app);
    await p.load();
    await p.signIn('alice');
    await p.eventually(async () => assert.equal((await p.sessions()).length, 2));
    type Page = { header: { top: number; bottom: number; left: number; right: number }; middle: number; small: string[]; hidden: string[]; end: number; lastButton: number };
    /** The header of the page on top, what it has under the camera, and where the page ends */
    const look = (header: string, end: string, hole?: { left: number; right: number }) => p.page.evaluate(`(() => {
      const seen = [...document.querySelectorAll(${JSON.stringify(header)})].filter(e => e.checkVisibility()).at(-1), box = e => e.getBoundingClientRect();
      const hole = ${JSON.stringify(hole ?? null)}, hidden = [], title = seen.querySelector('h2 span:last-child, h3, strong, [role=tab]');
      for (const e of seen.querySelectorAll('*')) {
        if (e.children.length && e.tagName !== 'svg' || !e.checkVisibility()) continue;
        const drawn = document.createRange();   // without the invisible borders that make a button big enough
        drawn.selectNodeContents(e);
        let { left, right, top } = e.children.length ? box(e) : drawn.getBoundingClientRect();
        for (let up = e; up !== seen; up = up.parentElement) if (getComputedStyle(up).overflowX !== 'visible') [left, right] = [Math.max(left, box(up).left), Math.min(right, box(up).right)];
        if (hole && left < right && left < hole.right && right > hole.left && top < 48) hidden.push(e.textContent || e.tagName);
      }
      const ends = [...document.querySelectorAll(${JSON.stringify(end)})].filter(e => e.checkVisibility()).at(-1);
      const buttons = [...seen.querySelectorAll('button')].filter(e => e.checkVisibility());
      return { header: (({ top, bottom, left, right }) => ({ top, bottom, left, right }))(box(seen)), middle: (box(title).top + box(title).bottom) / 2, hidden, small: buttons.filter(e => e.offsetHeight < 44).map(e => e.textContent),
        end: box(ends).bottom, lastButton: Math.max(0, ...[...document.querySelectorAll('.pp-foot > button')].map(e => box(e).bottom)) };
    })()`) as Promise<Page>;
    const middle = { left: 180, right: 210 };
    const cameras = { middle, corner: { left: 20, right: 56 }, notch: { left: 110, right: 280 }, none: undefined };
    for (const [name, hole] of Object.entries(cameras)) {
      await p.emit(app.event('edges', { top: 48, right: 0, bottom: 20, left: 0, ...(hole && { hole }) }));
      const beside = name === 'middle' || name === 'corner';
      const check = async (what: string, header: string, end: string) => {
        const page = await look(header, end, hole), where = `${name}, ${what}: ${JSON.stringify(page)}`;
        assert.deepEqual([page.header.top, page.header.left, page.header.right, page.end], [0, 0, 390, 844], where);
        assert.deepEqual([page.hidden, page.small], [[], []], where);
        assert.ok(page.lastButton <= 824, where);
        return page;
      };
      await p.eventually(async () => assert.equal((await look('.mobile-header', '.mobile-session-list', hole)).header.bottom, beside ? 48 : 95));
      const list = await check('list', '.mobile-header', '.mobile-session-list');
      await p.tap('Folder Website relaunch for the spring campaign');
      await p.eventually(async () => assert.equal(await p.page.evaluate(`!!document.querySelector('.project-page')`), true));
      const project = await check('project', '.pp-head', '.pp-foot');
      assert.ok(Math.abs(project.middle - list.middle) <= 1, `${name}: the title stays at its height: ${list.middle}, ${project.middle}`);
      // A project inside another one names both
      await p.page.evaluate(`[...document.querySelectorAll('.pp-child')].find(e => e.innerText.includes('Design')).click()`);
      await p.eventually(async () => assert.match(await p.page.evaluate(`document.querySelector('.pp-head h2').innerText`), /Website relaunch.*›\s*Design/s));
      await check('inner project', '.pp-head', '.pp-foot');
      await p.emit(app.event('back'));
      await p.eventually(async () => assert.equal(await p.page.evaluate(`!!document.querySelector('.project-page')`), false));

      await p.tap('More', '.mobile-header').then(() => p.emit(app.event('back')));
      await p.tap('Settings');
      await p.eventually(async () => assert.equal(await p.page.evaluate(`!!document.querySelector('[aria-label="Settings"][role=dialog]')`), true));
      const settings = await check('settings', '[role=dialog] .page-header', '[role=dialog][aria-label="Settings"] > div');
      assert.ok(Math.abs(settings.middle - list.middle) <= 1, name);
      await p.emit(app.event('back'));
      await p.eventually(async () => assert.equal(await p.page.evaluate(`!!document.querySelector('[aria-label="Settings"][role=dialog]')`), false));

      await p.page.evaluate(`document.querySelector('[aria-label="Session actions"]').click()`);
      await p.eventually(async () => assert.equal(await p.page.evaluate(`(() => { const b = [...document.querySelectorAll('[role=dialog] button')].find(b => b.textContent.startsWith('Project docs')); b?.click(); return !!b; })()`), true));
      await p.eventually(async () => assert.equal(await p.page.evaluate(`!!document.querySelector('.doc-tabs')`), true));
      await check('session documents', '.doc-tabs', '.session-show');
      await p.emit(app.event('back'));
      await p.eventually(async () => assert.equal(await p.page.evaluate(`!!document.querySelector('.doc-tabs')`), false));
    }
    assert.deepEqual(app.problems, []);
    await p.page.close();
  });

  test('Android on its side: the list and the terminal reach both edges, and the camera is made room for once', async t => {
    const app = new StandInApp('android'), p = await openApp(t, app);
    await p.load();
    await p.signIn('alice');
    await p.page.setViewport(844, 390);
    type Side = { left: number; right: number };
    const sides = (selector: string) => p.page.evaluate(`(({ left, right }) => ({ left, right }))([...document.querySelectorAll(${JSON.stringify(selector)})].find(e => e.checkVisibility()).getBoundingClientRect())`) as Promise<Side>;
    const cameras = { left: { top: 0, right: 0, bottom: 20, left: 48 }, right: { top: 0, right: 48, bottom: 20, left: 0 } };
    const each = async (check: (edges: Side) => Promise<void>) => {
      for (const edges of Object.values(cameras)) {
        await p.emit(app.event('edges', edges));
        await p.eventually(() => check(edges));
      }
    };
    const whole = { left: 0, right: 844 };
    await each(async ({ left, right }) => {
      assert.deepEqual(await sides('.mobile-session-list'), whole);
      assert.deepEqual(await sides('.mobile-session-row'), { left, right: 844 - right });
    });
    // A page that covers what lies below the header takes its place up to both edges
    const covers = async (close: string) => {
      const page = `[...document.querySelectorAll('button[aria-label="${close}"]')].find(e => e.checkVisibility())`;
      await each(async ({ left, right }) => {
        const [inside, ...edges] = await p.page.evaluate(`(() => {
          let cover = ${page};
          while (getComputedStyle(cover).position !== 'absolute') cover = cover.parentElement;
          const { left, right } = ${page}.getBoundingClientRect();
          return [left >= ${left} && right <= ${844 - right}, ...[2, 842].map(x => cover.contains(document.elementFromPoint(x, 200)))];
        })()`) as boolean[];
        assert.deepEqual([inside, ...edges], [true, true, true], close);
      });
      await p.tap(close);
    };
    const usage = async () => {
      await p.tap('More', '.mobile-header');
      await p.tap('Usage', '.hare-sheet-up');
      await p.page.waitForEl('.usage-panel');
      await covers('Close');
    };
    await usage();

    // The sheets at the bottom reach both edges too, and what stands in them keeps clear of the camera
    const sheet = async () => {
      await p.page.evaluate(`[...document.querySelectorAll('.mobile-session-list [aria-label="Session actions"]')].at(-1).click()`);
      await p.page.waitForEl('.hare-sheet-up button');
      await each(async ({ left, right }) => {
        assert.deepEqual(await sides('.hare-sheet-up'), whole);
        const [icon, item] = [await sides('.hare-sheet-up [data-menu-icon]'), await sides('.hare-sheet-up button')];
        assert.ok(icon.left >= left + 16 && item.right <= 844 - right, JSON.stringify([left, right, icon, item]));
      });
      await p.emit(app.event('back'));
    };
    await sheet();
    await p.tap('notes');
    await p.page.waitForEl('.mobile-terminal-keys');
    await p.tap('Expand header', '.mobile-header');
    await usage();
    await p.tap('Sessions', '.mobile-header');
    await sheet();
    await each(async ({ left }) => assert.deepEqual([(await sides('.mobile-session-list')).left, (await sides('.mobile-session-row')).left], [0, left]));
    await p.tap('Sessions', '.mobile-header');
    await each(async ({ left, right }) => {
      for (const part of ['.mobile-terminal', '.mobile-terminal-dock']) assert.deepEqual(await sides(part), whole);
      assert.deepEqual(await sides('.mobile-terminal-screen'), { left, right: 844 - right });
      assert.equal((await sides('.mobile-terminal-composer textarea')).left, left + 8);
      const last = await sides('.mobile-terminal-keys button[popovertarget]');
      assert.ok(844 - right - last.right <= 8, JSON.stringify(last));
    });
    assert.deepEqual(app.problems, []);
    await p.page.close();
  });

  test('iOS: a ticket from the last run opens the sessions; when the password changes elsewhere the app loses it too', async t => {
    const app = new StandInApp('ios');
    app.ticket = { token: h.jwts.bob, username: 'bob' };
    const p = await openApp(t, app);
    await p.load();
    await p.eventually(async () => assert.deepEqual(await p.sessions(), ['draft']));
    await p.tap('draft');
    await p.tap('Sessions');
    await p.eventually(() => assert.deepEqual(last(app, 'back.state'), { depth: 1 }));
    await p.emit(app.event('back'));
    await p.eventually(() => assert.deepEqual(last(app, 'back.state'), { depth: 0 }));

    const changed = await h.request('POST', '/api/change-password', { token: app.ticket.token, body: { oldPassword: 'password', newPassword: 'another-password' } });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    await p.eventually(async () => assert.equal(await p.signInPage(), true));
    await p.eventually(() => assert.equal(app.ticket, null));
    assert.deepEqual(app.problems, []);
    await p.page.close();
  });

  test('an app that only knows hello: the note about the sign-in can be read and the key bar stays on the screen', async t => {
    const app = new StandInApp('ios', []);
    const p = await openApp(t, app);
    const notch = 59;
    await p.page.s('Emulation.setSafeAreaInsetsOverride', { insets: { top: notch, topMax: notch, bottom: 34, bottomMax: 34 } });
    await p.load();
    await p.signIn('alice');
    await p.tap('notes');
    const note = () => p.page.evaluate(`(() => {
      const note = [...document.querySelectorAll('[role=alert]')].find(e => e.textContent.includes('could not save your sign-in'));
      const dock = document.querySelector('.mobile-terminal-dock'), header = document.querySelector('.mobile-header');
      if (!note || !dock) return null;
      const text = document.createRange();
      text.selectNodeContents(note);
      const light = color => color.match(/[\\d.]+/g).slice(0, 3).map(v => v / 255).map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
        .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
      const [low, high] = [light(getComputedStyle(note).color), light(getComputedStyle(note).backgroundColor)].sort((a, b) => a - b);
      return { contrast: (high + 0.05) / (low + 0.05), top: text.getBoundingClientRect().top, gap: header.getBoundingClientRect().top - note.getBoundingClientRect().bottom,
        dockBottom: dock.getBoundingClientRect().bottom, height: innerHeight };
    })()`);
    await p.eventually(async () => assert.ok(await note()));
    const seen = await note();
    assert.ok(seen.contrast >= 4.5, JSON.stringify(seen));
    assert.ok(seen.top >= notch, JSON.stringify(seen));
    assert.equal(seen.gap, 0);
    assert.equal(seen.dockBottom, seen.height);

    // On a tablet the menu of the header hangs from its button, which the note has pushed down
    const hangs = async () => {
      await p.tap('More', '.mobile-header');
      await p.eventually(async () => assert.equal(await p.page.evaluate(`(() => {
        const menu = document.querySelector('[role=dialog]').getBoundingClientRect(), button = document.querySelector('.mobile-header [aria-label=More]').getBoundingClientRect();
        return menu.top >= button.bottom && menu.top < button.bottom + 8 && Math.abs(menu.right - button.right) < 2 || JSON.stringify({ menu, button });
      })()`), true));
    };
    await p.page.s('Emulation.setDeviceMetricsOverride', { width: 834, height: 1210, screenWidth: 834, screenHeight: 1210, deviceScaleFactor: 1, mobile: true });
    await hangs();
    for (const type of ['rawKeyDown', 'keyUp']) await p.page.s('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await p.eventually(async () => assert.equal(await p.page.evaluate(`!!document.querySelector('[role=dialog]')`), false));
    // On a large tablet the list stands beside the terminal. What covers either of them ends at the bottom of the screen, too, and both begin at one line
    await p.page.s('Emulation.setDeviceMetricsOverride', { width: 1210, height: 834, screenWidth: 1210, screenHeight: 834, deviceScaleFactor: 1, mobile: true, screenOrientation: { type: 'landscapePrimary', angle: 90 } });
    await p.eventually(async () => assert.deepEqual(await p.page.evaluate(`['.mobile-list-head', '.mobile-header', '.mobile-column', '.mobile-stage'].map(name => document.querySelector(name)?.getBoundingClientRect())
      .map((rect, i) => Math.round(i < 2 ? rect?.top - document.querySelector('#root > [role=alert]').getBoundingClientRect().bottom : rect?.bottom))`), [0, 0, 834, 834]));
    await hangs();
    for (const type of ['rawKeyDown', 'keyUp']) await p.page.s('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await p.eventually(async () => assert.equal(await p.page.evaluate(`!!document.querySelector('[role=dialog]')`), false));
    await p.tap('Session actions', '.mobile-column [data-row$="::notes"]');
    await p.eventually(async () => assert.equal(await p.page.evaluate(`(() => {
      const sheet = document.querySelector('[role=dialog]'), last = [...sheet.querySelectorAll('button')].at(-1).getBoundingClientRect();
      return Math.round(sheet.getBoundingClientRect().bottom) === 834 && last.bottom <= 834 - 34 && !sheet.getAnimations().length;
    })()`), true));
    await p.tap('Cancel', '[role=dialog]');
    await p.eventually(async () => assert.equal(await p.page.evaluate(`!!document.querySelector('[role=dialog]')`), false));

    // Nothing was ever stored, so there is nothing left to warn about
    await p.tap('More', '.mobile-header');
    await p.tap('Settings', '[role="dialog"]');
    await p.tap('Sign out', '[role=dialog][aria-label="Settings"]');
    await p.tap('Sign out', '[role="alertdialog"]');
    await p.eventually(async () => assert.equal(await p.signInPage(), true));
    await p.eventually(() => assert.ok(app.payloads('ticket.clear').length === 0));
    assert.equal(await p.page.evaluate(`document.querySelectorAll('[role=alert]').length`), 0);
    assert.deepEqual(app.problems, []);
    await p.page.close();
  });

  test('an app that does not answer: an error page, no sign-in form, nothing from the page storage', async t => {
    const page = await browser.newPage({ width: 390, height: 844, mobile: true, scale: 1, isolated: true, signal: t.signal });
    let sockets = 0;
    page.on('Network.webSocketCreated', () => { sockets += 1; });
    await page.goto(`http://relay.example.com:${h.port}/favicon-32.png`, 0);
    await page.evaluate(`localStorage.setItem('token', ${JSON.stringify(h.jwts.alice)}); localStorage.setItem('hare:locale', 'en')`);
    await page.s('Page.addScriptToEvaluateOnNewDocument', { source: `globalThis.hareNative = { onmessage: null, postMessage() {} }` });
    await page.goto(`http://relay.example.com:${h.port}/m`, 0);
    await t.waitFor(async () => assert.match(await page.evaluate('document.body.innerText'), /The Hare app did not respond/), { timeout: 15_000 });
    assert.equal(await page.evaluate(`!!document.querySelector('input')`), false);
    assert.equal(sockets, 0);
    await page.close();
  });
});

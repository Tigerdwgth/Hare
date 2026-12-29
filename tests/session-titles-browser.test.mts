// tests/session-titles-browser.test.mts — the name a session has inside its agent (docs/session-folders.md, "Session titles"):
// real Chrome on desktop and phone, real relay, real daemon, real zmx sessions. The hooks report each conversation as Claude
// Code does, and its registry files are written in a temporary HOME. A second dev machine is a connection with its own token.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import WebSocket from 'ws';
import { createFolder, init as initFolders, updatePanel } from '../packages/server/session-folders.mts';
import cdp from '../website/tools/demo-screenshots/cdp.js';
import { createDaemonRig, sleep, until } from './helpers/daemon-rig.mts';
import type { DaemonRig } from './helpers/daemon-rig.mts';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { createIsolatedZmx, zmxSkipReason } from './helpers/isolated-zmx.mts';
import type { IsolatedZmx } from './helpers/isolated-zmx.mts';
import { serveFrontend } from './helpers/serve-frontend.mts';
import { processesIn } from './helpers/zmx-processes.mts';

const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const LOGIN = 'new-claude-1766490001234', LOGIN_TOO = 'new-claude-1766490005678', PLAN = 'new-claude-1766490007777';
const LONG = '把登录页的报错信息改成用户能看懂的话'.repeat(5);
type Page = Awaited<ReturnType<Awaited<ReturnType<typeof cdp.launch>>['newPage']>>;

/** What Claude Code keeps in <config>/sessions/<pid>.json while it runs, and the hook event that says where it runs. */
function claudeIn(rig: DaemonRig, zmx: IsolatedZmx) {
  const root = path.join(rig.home, '.claude'), registry = path.join(root, 'sessions');
  fs.mkdirSync(registry, { recursive: true });
  const ids = new Map<string, { pid: number; conversation: string }>();
  return {
    async start(session: string, name: string, nameSource: string) {
      ids.set(session, { pid: (await processesIn(zmx, session))[1]!, conversation: `0f8fad5b-d9cb-469f-a165-70867728950${ids.size + 1}` });
      this.name(session, name, nameSource);
      rig.hookFrom({ ZMX_SESSION: session, ZMX_DIR: zmx.dir, HARE_AGENT: 'claude' }, {
        hook_event_name: 'SessionStart', session_id: ids.get(session)!.conversation, cwd: rig.home,
        transcript_path: path.join(root, 'projects', 'demo', `${ids.get(session)!.conversation}.jsonl`),
      });
    },
    name(session: string, name: string, nameSource: string) {
      const { pid, conversation } = ids.get(session)!;
      const startedAt = Date.now() - 60_000;
      fs.writeFileSync(path.join(registry, `${pid}.json`),
        JSON.stringify({ pid, sessionId: conversation, name, nameSource, startedAt, sessionSince: startedAt, nameSince: Date.now() }));
    },
  };
}

async function secondMachine(rig: DaemonRig, sessions: object[]) {
  const tokens = createRequire(import.meta.url)('../packages/server/machine-tokens.js');
  const { machineToken } = tokens.redeemInvite(tokens.createInvite({ machineId: 'laptop-a' }).code);
  const ws = new WebSocket(rig.relay.wsUrl, { headers: { 'x-machine-token': machineToken, 'x-machine-id': 'laptop-a' } });
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  ws.send(JSON.stringify({ type: 'register', machineId: 'laptop-a', capabilities: ['titles/1'] }));
  ws.send(JSON.stringify({ type: 'active_sessions', sessions }));
  return ws;
}

/** One view of the page. `choose` clicks an entry in the menu of the row with this name; the phone shows it as a sheet. */
function driver(t: TestContext, page: Page, phone: boolean) {
  const rows = phone ? '.mobile-session-row' : '.sess-item';
  const names = () => page.evaluate(`[...document.querySelectorAll('${rows} .sess-name')].map(el => el.textContent).sort()`) as Promise<string[]>;
  const inRow = (name: string, code: string) => page.evaluate(`(() => {
    const row = [...document.querySelectorAll('${rows}')].find(el => el.querySelector('.sess-name')?.textContent === ${JSON.stringify(name)});
    ${code} })()`);
  const items = phone ? '.hare-sheet-up button' : '.hare-pop > [role^=menuitem]';
  const eventually = (check: () => Promise<void> | void) => t.waitFor(check, { timeout: 15_000 });
  return {
    page, names, inRow, eventually, items,
    shows: (expected: string[]) => eventually(async () => assert.deepEqual(await names(), [...expected].sort())),
    async open(name: string) {
      await inRow(name, phone ? "row.querySelector('button[aria-label=\"Session actions\"]').click()"
        : "const { x, y } = row.getBoundingClientRect(); row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x + 60, clientY: y + 10 }))");
      await page.waitForEl(items);
    },
    async choose(entry: string) {
      const clicked = await page.evaluate(`(() => { const found = [...document.querySelectorAll('${items}')].filter(el => el.textContent.startsWith(${JSON.stringify(entry)}));
        if (found.length === 1) found[0].click(); return found.length; })()`);
      assert.equal(clicked, 1, entry);
    },
    /** Types into the rename box that is open, over the text it starts with. Returns that text. */
    async type(text: string) {
      const box = phone ? '.hare-sheet-up input' : '.sess-item input';
      await page.waitForEl(box);
      const before = await page.evaluate(`(() => { const box = document.querySelector('${box}'); box.focus(); box.select(); return box.value; })()`);
      if (text) await page.s('Input.insertText', { text });
      for (const type of ['rawKeyDown', 'keyUp']) await page.s('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      return before;
    },
  };
}

test('Session titles: shown in the lists, taken and dropped in one menu entry, and a rename in Hare wins', {
  skip: zmxSkipReason() || (!fs.existsSync(chrome) && 'Chromium unavailable'),
}, async t => {
  const cleanup = new FixtureCleanup();
  t.after(() => cleanup.close());
  const zmx = createIsolatedZmx()!;
  cleanup.defer(() => zmx.kill());
  const rig = await createDaemonRig({ machine: 'workbox', prefix: 'hare-titles-', zmx, owned: [] });
  cleanup.defer(() => rig.close());
  rig.writeConfig();
  await serveFrontend(rig.relay.server, rig.data);
  initFolders(rig.data);
  updatePanel('admin', createFolder('admin', 'Website')!.id, { collection: 'todos', action: 'add', text: 'Draw the pricing page' });
  const browser = await cdp.launch(['--no-proxy-server']);
  cleanup.defer(() => browser.close());
  const { token } = (await rig.relay.request('POST', '/api/login', { body: { username: 'admin', password: 'admin-pass' } })).body;
  assert.equal((await rig.relay.request('PATCH', '/api/profile', { token, body: { language: 'en' } })).status, 200);
  for (const name of [LOGIN, LOGIN_TOO, PLAN, 'api']) zmx.start(name, ['/bin/sh', '-c', 'sleep 600 & exec bash'], { cwd: rig.home });
  await rig.startDaemon();
  const claude = claudeIn(rig, zmx);
  await claude.start(LOGIN, 'Fix the login page', 'auto');
  await claude.start(LOGIN_TOO, 'Fix the login page', 'auto');
  await claude.start(PLAN, 'Plan the release', 'auto');
  await claude.start('api', LONG, 'auto');
  await until(() => (rig.sessionOf('api') as { agentTitle?: string } | undefined)?.agentTitle, 'the title of the last hook', 15_000, rig.logSince);
  const laptop = await secondMachine(rig, [
    { sessionId: 'new-claude-1766490009999', cwd: '/w/demo', tool: 'claude', agent: 'claude', phase: 'idle', title: 'Plan the release', titleSource: 'auto', agentTitle: 'Plan the release' }]);
  cleanup.defer(() => laptop.terminate());

  const shown = LONG.slice(0, 80);
  const start = ['Fix the login page · 1234', 'Fix the login page · 5678', 'Plan the release · workbox', 'Plan the release · laptop-a', 'api'];
  const view = async (sub: TestContext, address: string, size: object, phone: boolean) => {
    const page = await browser.newPage({ ...size, signal: sub.signal });
    await page.goto(rig.relay.httpBase + '/favicon-32.png', 0);
    await page.evaluate(`localStorage.clear(); localStorage.setItem('token', ${JSON.stringify(token)})`);
    const renames: string[] = [];
    page.on('Network.webSocketFrameSent', ({ response }: { response: { payloadData: string } }) => {
      if (response.payloadData.includes('"rename_session"')) renames.push(JSON.parse(response.payloadData).newName);
    });
    await page.goto(rig.relay.httpBase + address, 0);
    return { ...driver(sub, page, phone), renames };
  };
  const shot = async (page: Page, name: string) => {
    if (!process.env.SHOTS) return;
    await sleep(300);   // menus fade in
    await page.shot(path.join(process.env.SHOTS, `${name}.png`));
  };
  const exceptions = (page: Page) => page.logs.filter((entry: { type: string }) => entry.type === 'exception');

  await t.test('desktop', async sub => {
    const { page, ...on } = await view(sub, '/', { width: 1280, height: 800 }, false);
    await on.shows(start);
    assert.deepEqual(await on.inRow('Plan the release · workbox', "return row.querySelector('.sess-name').title.split('\\n').slice(0, 2)"), ['Plan the release · workbox', `workbox/${PLAN}`]);
    // The name is drawn in two boxes, so a long one keeps its end: the space where it is cut must stay visible
    assert.equal(await on.inRow('Plan the release · laptop-a', `
      const space = [...row.querySelectorAll('.sess-name span span')].map(box => box.firstChild).find(text => text.data.endsWith(' '));
      const range = document.createRange();
      range.setStart(space, space.length - 1); range.setEnd(space, space.length);
      return range.getBoundingClientRect().width > 0;`), true);
    await on.inRow('api', "row.click()");
    await on.eventually(async () => assert.equal(await page.evaluate('document.title'), 'api · workbox — Hare'));
    await on.open('api');
    await shot(page, 'desktop-menu-use');
    await on.choose('Use the name from the session: “');
    await on.shows([...start.slice(0, 4), shown]);
    await on.eventually(async () => assert.equal(await page.evaluate('document.title'), `${shown} · workbox — Hare`));
    assert.equal(await page.evaluate("document.querySelector('[data-terminal-heading] strong').title"), 'workbox/api');
    assert.equal(await page.evaluate("JSON.parse(localStorage.getItem('openTerminals'))[0].sessionId"), 'api', 'the address stays');
    await shot(page, 'desktop-titles');
    await on.open(shown);
    await on.choose('Don\'t use the name from the session');
    await on.shows(start);

    // Two sessions with one title stay apart wherever a session is chosen, and what they are really called can be read there
    const twins = [`workbox/${LOGIN}`, `workbox/${LOGIN_TOO}`];
    const press = (selector: string, text = '') => page.evaluate(`[...document.querySelectorAll('${selector}')].find(el => el.textContent.trim().startsWith(${JSON.stringify(text)})).click()`);
    await press('[data-folder-id] .folder-name', 'Website');
    await page.waitForEl('.project-page .pp-item');
    await press('.project-page .pp-item button', 'Give to a session');
    await page.waitForEl('.pp-layer .pp-child');
    const options = await page.evaluate(`[...document.querySelectorAll('.pp-layer .pp-child')].map(el => [el.title, el.querySelector('span:last-of-type').textContent]).filter(([address]) => ${JSON.stringify(twins)}.includes(address)).sort()`);
    assert.deepEqual(options, [[twins[0], 'Fix the login page · 1234'], [twins[1], 'Fix the login page · 5678']]);
    await shot(page, 'desktop-session-picker');
    await press('.pp-layer > header button');
    await on.open(start[0]!);
    await on.choose('Share session');
    await on.eventually(async () => assert.match(String(await page.evaluate("document.querySelector('[role=dialog]').textContent")), new RegExp(`Fix the login page${twins[0]}`)));
    await shot(page, 'desktop-share');
    await press('button[aria-label="Close sharing settings"]');

    // Typed in the agent: it wins for an automatic id, and its twin needs no mark any more
    claude.name(LOGIN, 'login-work', 'user');
    await on.shows(['login-work', 'Fix the login page', ...start.slice(2)]);
    // Enter without a change sends nothing. A name typed in Hare wins from then on, and the row never falls back to the title
    await on.open('login-work');
    await on.choose('Rename');
    assert.equal(await on.type(''), 'login-work');
    // Every name the lists show from the moment the new one appears
    await page.evaluate(`window.seen = new Set(); new MutationObserver(() => {
      const names = [...document.querySelectorAll('.sess-name')].map(el => el.textContent);
      if (seen.size || names.includes('web')) for (const name of names) seen.add(name);
    }).observe(document.body, { childList: true, subtree: true, characterData: true })`);
    await on.open('login-work');
    await on.choose('Rename');
    await on.type('web');
    await on.shows(['web', 'Fix the login page', ...start.slice(2)]);
    await on.eventually(() => assert.ok(rig.sessionOf('web')));
    assert.deepEqual(on.renames, ['web']);
    claude.name(LOGIN, 'login-final', 'user');
    await on.shows(['login-final', 'Fix the login page', ...start.slice(2)]);
    assert.deepEqual(await page.evaluate("[...seen].filter(name => /^(login|web)/.test(name))"), ['web', 'login-final']);

    await page.evaluate("document.querySelector('input[type=search]').focus()");
    await page.s('Input.insertText', { text: 'PLAN the' });
    await on.shows(start.slice(2, 4));
    assert.deepEqual(exceptions(page), []);
    await page.close();
  });

  await t.test('phone', async sub => {
    const { page, ...on } = await view(sub, '/m', { width: 390, height: 844, mobile: true }, true);
    const list = ['login-final', 'Fix the login page', ...start.slice(2)];
    await on.shows(list);
    await on.open('api');
    assert.deepEqual(await page.evaluate(`[document.documentElement.scrollWidth, ...[...document.querySelectorAll('${on.items}')].map(el => Math.round(el.getBoundingClientRect().right))].filter(right => right > 390)`), []);
    await shot(page, 'phone-menu-use');
    await on.choose('Use the name from the session: “');
    await on.shows([...list.slice(0, 4), shown]);
    await shot(page, 'phone-titles');
    await on.open(shown);
    await on.choose('Rename');
    assert.equal(await on.type(''), shown);
    await on.open(shown);
    await shot(page, 'phone-menu-drop');
    assert.match(await page.evaluate("document.querySelector('.hare-sheet-up header').innerText"), new RegExp(`^${shown}\nworkbox/api · /`));
    await on.choose('Don\'t use the name from the session');
    await on.shows(list);
    assert.deepEqual(on.renames, []);

    // A machine whose Hare is too old answers, and the page says so
    laptop.send(JSON.stringify({ type: 'register', machineId: 'laptop-a', capabilities: [] }));
    await on.eventually(() => assert.deepEqual((rig.relay.relay.machines.get('laptop-a') as { capabilities?: string[] } | undefined)?.capabilities, []));
    await on.open('Plan the release · laptop-a');
    await on.choose('Don\'t use the name from the session');
    await on.eventually(async () => assert.match(String(await page.evaluate('document.body.innerText')), /The Hare version on this machine is too old/));
    assert.deepEqual(exceptions(page), []);
    await page.close();
  });
});

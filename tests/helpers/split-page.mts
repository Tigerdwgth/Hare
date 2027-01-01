// Two halves side by side (docs/split-view.md): the machine and the sessions they show, and one desktop page driven with a real mouse and real keys.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { assignSession, createFolder, init as initFolders } from '../../packages/server/session-folders.mts';
import cdp from '../../website/tools/demo-screenshots/cdp.js';
import { createDaemonRig, sleep } from './daemon-rig.mts';
import { FixtureCleanup } from './fixture-cleanup.mts';
import { createIsolatedZmx, zmxSkipReason, type IsolatedZmx } from './isolated-zmx.mts';
import { serveFrontend } from './serve-frontend.mts';

const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
export const skipReason = () => zmxSkipReason() || (!fs.existsSync(chrome) && 'Chromium unavailable');

/**
 * Real relay, daemon and Chrome, and these sessions: shells in a project folder "Site" whose repository holds README.md, plan.md and
 * page.html. The page is signed in and speaks English, but is not opened yet.
 */
export async function splitRig(t: TestContext, names: string[], size: { width: number; height: number; mobile?: boolean }) {
  const cleanup = new FixtureCleanup();
  t.after(() => cleanup.close());
  const zmx = createIsolatedZmx()!;
  cleanup.defer(() => zmx.kill());
  const rig = await createDaemonRig({ machine: 'workbox', prefix: 'hare-split-', zmx, owned: names });
  cleanup.defer(() => rig.close());
  initFolders(rig.data);
  rig.writeConfig();
  await serveFrontend(rig.relay.server, rig.data);
  const repo = path.join(fs.realpathSync(rig.home), 'site');
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, 'README.md'), '# Site\n\nWhat it is.\n');
  fs.writeFileSync(path.join(repo, 'plan.md'), `# Plan\n\nFirst the pricing page.\n${Array.from({ length: 80 }, (_, i) => `\nStep ${i + 1}.\n`).join('')}`);
  fs.writeFileSync(path.join(repo, 'page.html'), '<!doctype html><title>Pricing</title><body style="margin:0;height:100vh"><h1>Pricing</h1></body>');
  execFileSync('git', ['init', '-q', repo]);
  const site = createFolder('admin', 'Site')!.id;
  for (const name of names) {
    zmx.start(name, ['bash'], { cwd: repo, env: rig.env() });
    assignSession('admin', 'workbox', name, site);
  }
  const browser = await cdp.launch(['--no-proxy-server']);
  cleanup.defer(() => browser.close());
  const { token } = (await rig.relay.request('POST', '/api/login', { body: { username: 'admin', password: 'admin-pass' } })).body;
  assert.equal((await rig.relay.request('PATCH', '/api/profile', { token, body: { language: 'en' } })).status, 200);
  await rig.startDaemon();
  const page = await browser.newPage({ ...size, signal: t.signal });
  await page.goto(rig.relay.httpBase + '/favicon-32.png', 0);
  await page.evaluate(`localStorage.clear(); localStorage.setItem('token', ${JSON.stringify(token)})`);
  return { rig, zmx, repo, browser, page };
}

type Page = Awaited<ReturnType<Awaited<ReturnType<typeof cdp.launch>>['newPage']>>;
export interface Point { x: number; y: number }
export interface Rect extends Point { width: number; height: number }
interface Sent { type: string; sessionId: string; subId?: string; data?: string; cols?: number }
const KEYS: Record<string, number> = { ArrowRight: 39, ArrowLeft: 37, Enter: 13, Escape: 27, Tab: 9 };

export const middle = ({ x, y, width, height }: Rect): Point => ({ x: x + width / 2, y: y + height / 2 });

export function splitDriver(t: TestContext, page: Page) {
  const sent: Sent[] = [];
  /** Typing over a direct connection names only its subscription */
  const subscriptions = new Map<string | undefined, string>();
  page.on('Network.webSocketFrameSent', ({ response }: { response: { payloadData: string } }) => {
    if (!response.payloadData.startsWith('{')) return;
    const message = JSON.parse(response.payloadData);
    if (message.type === 'open_terminal') subscriptions.set(message.direct, message.sessionId);
    sent.push(message);
  });
  const eventually = (check: () => Promise<void> | void) => t.waitFor(check, { timeout: 15_000 });
  let broken = false, letters = 0, printed = 0;

  /** What the two halves show, left to right; the one the keyboard belongs to is marked with *. Nothing while the screen is not split. */
  const halves = () => page.evaluate(`['left', 'right'].flatMap(side => {
    const on = selector => document.querySelector('.split-row ' + selector + '[data-side=' + side + ']');
    const heading = on('[data-terminal-heading]'), docs = on('.docs-panel[data-active=true]'), empty = on('.split-empty');
    if (!heading && !empty && !docs) return [];
    const name = heading ? heading.querySelector('strong').textContent + (docs ? '+docs' : '') : docs ? '(page)' : '(empty)';
    return [name + ((heading ?? empty)?.dataset.active === 'true' || (!heading && docs?.dataset.current === 'true') ? '*' : '')];
  })`) as Promise<string[]>;
  const rectOf = (selector: string) => page.evaluate(`(() => { const { x, y, width, height } = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x, y, width, height }; })()`) as Promise<Rect>;
  const row = (name: string) => rectOf(`.sess-item[data-session-key$="${name}"]`);
  /** A move without its button would take the pointer away from the divider that has captured it */
  const mouse = (type: string, at: Point, button = 'left', clickCount = 1) => page.s('Input.dispatchMouseEvent',
    { type, x: at.x, y: at.y, button, buttons: type === 'mouseReleased' ? 0 : button === 'left' ? 1 : 2, clickCount });
  const hover = (at: Point) => page.s('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y, button: 'none' });
  const click = async (at: Point, button = 'left', clickCount = 1) => {
    await hover(at);
    await mouse('mousePressed', at, button, clickCount);
    await mouse('mouseReleased', at, button, clickCount);
  };
  async function type(text: string) {
    for (const key of text) for (const type of ['keyDown', 'keyUp']) await page.s('Input.dispatchKeyEvent', { type, key, ...(type === 'keyDown' && { text: key }) });
  }
  /** What went to the terminals since `sent` was last emptied: `session:characters` */
  const typed = () => sent.filter(message => message.type === 'terminal_input').map(message => `${message.sessionId ?? subscriptions.get(message.subId)}:${Buffer.from(message.data!, 'base64')}`);
  /** Where these words, printed after a `clear`, stand in the terminals. Until then the line with the printf has them, too */
  const words = async (text: string) => {
    let at: Rect | null = null;
    await eventually(async () => {
      at = await page.evaluate(`(() => {
        const rows = [...document.querySelectorAll('.xterm')].filter(el => el.checkVisibility()).flatMap(el => [...el.querySelectorAll('.xterm-rows > div')]);
        const row = rows.findLast(el => el.textContent.includes(${JSON.stringify(text)}));
        if (!row || rows.some(el => el.textContent.includes('printf'))) return null;
        const range = document.createRange(), walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
        let start = row.textContent.indexOf(${JSON.stringify(text)}), end = start + ${text.length}, seen = 0;
        for (let node; (node = walker.nextNode());) {
          if (start >= seen && start < seen + node.length) range.setStart(node, start - seen);
          if (end > seen && end <= seen + node.length) range.setEnd(node, end - seen);
          seen += node.length;
        }
        const { x, y, width, height } = range.getBoundingClientRect();
        return { x, y, width, height };
      })()`) as Rect | null;
      assert.ok(at, text);
    });
    return at!;
  };
  return {
    sent, eventually, halves, rectOf, row, mouse, hover, click, type, typed,
    /** Each step starts from what the one before it left: after a failure the rest says nothing */
    step: (name: string, run: () => Promise<void>) => t.test(name, { skip: broken && 'an earlier step failed' }, async () => {
      broken = true;
      await run();
      broken = false;
    }),
    shot: async (name: string) => { if (process.env.SHOTS) await page.shot(path.join(process.env.SHOTS, `${name}.png`)); },
    shows: (...expected: string[]) => eventually(async () => assert.deepEqual(await halves(), expected)),
    terminals: () => page.evaluate(`[...document.querySelectorAll('.xterm')].filter(el => el.checkVisibility()).map(el => {
      const { x, y, width, height } = el.getBoundingClientRect(); return { x, y, width, height, side: el.closest('[data-side]')?.dataset.side ?? null }; }).sort((a, b) => a.x - b.x)`) as Promise<(Rect & { side: string | null })[]>,
    words,
    /**
     * The shell of this session prints these words on an empty screen, then starts something: typed at the machine, not in this page. They are
     * numbered: the same words may still be there from the step before, and then nobody waits for the machine. Ctrl+U first: what the page has
     * told the program of the step before about its mouse may arrive only now, at the prompt.
     */
    print: async (zmx: IsolatedZmx, session: string, text: string, { before = '', after = '', then = '' } = {}) => {
      zmx.type(session, `\x15clear; printf '${before}${text} ${++printed}\\n\\n${after}'${then && `; ${then}`}`);
      await words(`${text} ${printed}`);
    },
    /** Where the keyboard is: the side, and whether it is that side's terminal */
    keyboard: () => page.evaluate(`[document.activeElement.closest('[data-side]')?.dataset.side ?? null, !!document.activeElement.closest('.xterm')]`),
    /** Remembers the terminals of the page; sameTerminals() tells whether they are still in the document and never left it */
    markTerminals: () => page.evaluate("window.marked = [...document.querySelectorAll('.xterm')]; window.moves = 0; window.watcher?.disconnect(); window.watcher = new MutationObserver(list => { for (const m of list) for (const n of m.removedNodes) if (n.querySelector?.('.xterm')) window.moves++; }); watcher.observe(document.body, { childList: true, subtree: true }); marked.length"),
    sameTerminals: () => page.evaluate('marked.every(node => node.isConnected) && moves === 0'),
    /** From now on restyled() names the elements whose own style has changed, what is inside the terminals aside */
    watchStyles: () => page.evaluate(`window.restyled = new Set(); window.styles?.disconnect(); window.styles = new MutationObserver(list => { for (const { target } of list) if (!target.matches('.terminal-layer *')) restyled.add(target.className); });
      styles.observe(document.body, { attributes: true, attributeFilter: ['style'], subtree: true })`),
    restyled: () => page.evaluate('[...restyled]'),
    async drag(from: Point, to: Point, release = true) {
      await hover(from);
      await mouse('mousePressed', from);
      // one after the other without a pause: a terminal is laid out anew whenever its width rests for 90 ms
      await Promise.all(Array.from({ length: 10 }, (_, i) => (i + 1) / 10)
        .map(part => mouse('mouseMoved', { x: from.x + (to.x - from.x) * part, y: from.y + (to.y - from.y) * part })));
      if (release) await mouse('mouseReleased', to);
    },
    /** While something is dragged: the words over the half it would go to */
    offers: (words: RegExp) => eventually(async () => assert.match(await page.evaluate("document.querySelector('.split-drop-zone')?.textContent ?? ''") as string, words)),
    async press(key: string) {
      for (const type of ['rawKeyDown', 'keyUp']) await page.s('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: KEYS[key] });
    },
    /**
     * Types letters at once, without waiting for the focus first, until one arrives. They reach this session and never another one;
     * null: no session at all. The first ones may be lost while its terminal is still being loaded.
     */
    async typesInto(session: string | null) {
      sent.length = 0;
      const letter = async () => { await type(String.fromCharCode(97 + letters++ % 26)); await sleep(50); };
      if (session) await eventually(async () => { await letter(); assert.notDeepEqual(typed(), []); });
      else for (let i = 0; i < 3; i++) await letter();
      assert.deepEqual([...new Set(typed().map(input => input.split(':')[0]))], session ? [session] : []);
    },
    /** The widths each of these terminals has reported since `sent` was last emptied */
    async widths(...names: string[]) {
      const sizes = () => sent.filter(message => message.type === 'terminal_resize' && names.includes(message.sessionId));
      await eventually(() => assert.deepEqual([...new Set(sizes().map(size => size.sessionId))].sort(), [...names].sort()));
      await sleep(400);
      return Object.fromEntries(names.map(name => [name, [...new Set(sizes().filter(size => size.sessionId === name).map(size => size.cols))]]));
    },
    async menu(name: string, item: string) {
      await click(middle(await row(name)), 'right');
      await page.waitForEl('[role=menuitem]');
      await page.clickEl('[role=menuitem]', item);
    },
  };
}

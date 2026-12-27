// Drives one open project page (docs/project-page.md) in real Chrome the way a person does: by the words on it.
import assert from 'node:assert/strict';
import path from 'node:path';
import type { TestContext } from 'node:test';
import cdp from '../../website/tools/demo-screenshots/cdp.js';
import { cutOff, letBack } from './cut-off.mts';

type Browser = Awaited<ReturnType<typeof cdp.launch>>;
const DAY = 86_400_000, NOW = Date.now();

/** A line of tasks.jsonl as the relay writes it. */
export function record(n: number, status: string, days: number, extra: Record<string, unknown> = {}) {
  const t = NOW - days * DAY;
  return { op: 'new', task: {
    id: `T-${n}`, owner: 'alice', title: `任务 ${n}`, body: '', status, priority: 'P2', createdBy: { user: 'alice' }, assignee: null, reviewer: 'human',
    requirements: {}, auto: false, dispatch: null, result: null, version: 1, createdAt: t, updatedAt: t, claimedAt: null, doneAt: ['done', 'canceled'].includes(status) ? t : null,
    statusSince: t, parentId: null, blockedBy: [], pendingAssignment: null, latestReport: null, events: [{ at: t, actor: 'alice', kind: 'created', text: '' }], ...extra,
  } };
}

export async function pageDriver(t: TestContext, browser: Browser, { origin, token, phone, folder, light = false, storage = {} }: { origin: string; token: string; phone: boolean; folder: string; light?: boolean; storage?: Record<string, string> }) {
  const page = await browser.newPage({ ...(phone ? { width: 390, height: 844, mobile: true } : { width: 1440, height: 900 }), isolated: true, signal: t.signal });
  await page.goto(origin + '/favicon-32.png', 0);
  await page.evaluate(`Object.assign(localStorage, ${JSON.stringify({ token, 'hare:locale': 'zh-CN', 'sidebar-width': '260', theme: light ? 'light' : 'dark', ...storage })}); true`);
  await page.goto(origin + (phone ? '/m' : '/'), 0);
  const js = JSON.stringify;
  const eventually = (check: () => Promise<void>) => t.waitFor(check, { timeout: 20_000, interval: 60 })
    .catch(async error => {
      if (process.env.SHOTS) await page.shot(path.join(process.env.SHOTS, 'failed.png'));
      throw new Error(`${error.message}; the page says:\n${await page.evaluate("document.querySelector('.project-page')?.innerText")}`, { cause: error.cause });
    });
  const text = (selector: string) => page.evaluate(`[...document.querySelectorAll(${js(selector)})].filter(el => el.checkVisibility({ visibilityProperty: true })).map(el => el.innerText).join('\\n')`) as Promise<string>;
  /** Clicks what is on top at the middle of the only visible match, so a covered button fails the test. */
  const click = (selector: string, label: string | null, within?: string) => eventually(async () => {
    const problem = await page.evaluate(`(async () => {
      const areas = ${within ? within : '[document]'};
      const found = areas.flatMap(area => [...area.querySelectorAll(${js(selector)})])
        .filter(el => el.checkVisibility({ visibilityProperty: true }) && !el.disabled && (${js(label)} === null || el.innerText.trim() === ${js(label)}));
      if (found.length !== 1) return found.length + ' matches';
      found[0].scrollIntoView({ block: 'center' });
      await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));   // a menu closes when its page scrolls
      const { x, y, width, height } = found[0].getBoundingClientRect(), top = document.elementFromPoint(x + width / 2, y + height / 2);
      if (!found[0].contains(top)) return 'covered by ' + (top?.className || top?.tagName);
      found[0].click();
    })()`);
    assert.equal(problem ?? null, null, `${selector} / ${label}`);
  });
  const row = (area: string, title: string) => `[...document.querySelectorAll(${js(area + ' article')})]
    .filter(el => el.checkVisibility() && [...el.querySelectorAll('.pp-title, .project-todo-edit')].some(name => (name.value || name.innerText) === ${js(title)}))`;
  return {
    page, click, shot: async (name: string) => {
      if (!process.env.SHOTS) return;
      await cdp.sleep(600);
      await page.shot(path.join(process.env.SHOTS, `${name}.png`));
    },
    async openPage() {
      await click(phone ? `button[aria-label=${js(`文件夹 ${folder}`)}]` : '.folder-name', phone ? null : folder);
      await page.waitForEl('.project-page');
    },
    reads: (selector: string, expected: RegExp, fields = false) => eventually(async () => {
      const found = await text(selector) + (fields ? await page.evaluate(`[...document.querySelectorAll(${js(selector + ' textarea')})].map(el => '\\n' + el.value).join('')`) : '');
      assert.match(found, expected);
    }),
    /** The facts under the title of a row, wherever on the page it stands. */
    rowReads: (title: string, expected: RegExp) => eventually(async () => {
      const facts = await page.evaluate(`${row('.project-page', title)}.map(el => [...el.querySelectorAll('.pp-who > span')].map(fact => fact.textContent).join(' · ')).join('\\n')`);
      assert.match(facts, expected, title);
    }),
    /** Presses a button of the row with this title; without a title, a button of the area. */
    press: (area: string, title: string | null, label: string) => click('button', label, title === null ? `[...document.querySelectorAll(${js(area)})]` : row(area, title)),
    choose: (name: string) => click('.pp-layer .pp-child > span', name),
    async menu(title: string, entry: string) {
      await click('.pp-more', null, row('.project-page', title));
      await click(phone ? '.hare-sheet-up button' : '[role=menuitem]', entry);
    },
    async type(selector: string, value: string) {
      await page.waitForEl(selector);
      await page.evaluate(`document.querySelector(${js(selector)}).focus()`);
      await page.s('Input.insertText', { text: value });
    },
    async key(key: string, code: number) {
      // a button is pressed by the character of the Enter key, not by the key alone
      for (const type of ['keyDown', 'keyUp']) await page.s('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: code, ...(key === 'Enter' && type === 'keyDown' && { text: '\r' }) });
    },
    enter() { return this.key('Enter', 13); },
    /** Cuts the page off its relay and lets no new connection through; `online` lets it back. */
    async offline(browsers: Map<string, { ws: { terminate(): void } }>) {
      await cutOff(page, browsers);
      await page.waitForEl('.reconnect-banner button');
    },
    async online() {
      await letBack(page);
      await page.clickEl('.reconnect-banner button');
      await eventually(async () => assert.equal(await page.evaluate("!!document.querySelector('.reconnect-banner')"), false));
    },
    /** Buttons and links of the page lower than 44 px. */
    small: () => page.evaluate(`[...document.querySelectorAll('.project-page :is(button, a)')].filter(el => el.checkVisibility())
      .filter(el => el.offsetHeight < 44).map(el => el.innerText || el.ariaLabel)`) as Promise<string[]>,
    /** The end of every test: the page threw nothing, and it is closed so that Chrome can quit at once. */
    async finish() {
      assert.deepEqual(page.logs.filter((entry: { type: string }) => entry.type === 'exception'), []);
      await page.close();
    },
  };
}

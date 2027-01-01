// Drives /m on a tablet held sideways (docs/split-view.md): the machine and the sessions of split-page.mts in a Chrome with a tablet's screen, fingers instead of a mouse.
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { middle, splitDriver, splitRig, type Point, type Rect } from './split-page.mts';

export type SideName = 'left' | 'right';
export const WIDTH = 960, HEIGHT = 640, GAP = 12, HALF = (WIDTH - GAP) / 2;

/** The page is not opened yet */
export async function tabletPage(t: TestContext, names: string[]) {
  const { rig, zmx, repo, page } = await splitRig(t, names, { width: WIDTH, height: HEIGHT, mobile: true });
  /** The screen of the device. The window can be lower than it: on Android the keyboard on the screen takes its part away */
  const device = (width: number, height: number, windowHeight = height) => page.s('Emulation.setDeviceMetricsOverride', {
    width, height: windowHeight, screenWidth: width, screenHeight: height, deviceScaleFactor: 2, mobile: true,
    screenOrientation: width > height ? { type: 'landscapePrimary', angle: 90 } : { type: 'portraitPrimary', angle: 0 },
  });
  await device(WIDTH, HEIGHT);
  const driver = splitDriver(t, page), { eventually } = driver;

  const touchMove = async (...points: Point[]) => { for (const point of points) await page.s('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [point] }); };
  const touch = async (...points: Point[]) => {
    await page.s('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [points[0]] });
    await touchMove(...points.slice(1));
  };
  const lift = () => page.s('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  const tap = async (at: Point) => { await touch(at); await lift(); };
  /** The one visible element with exactly this name (its label, its text or the first line of it); on that half, if one is given */
  const find = (selector: string, name: string | null, side?: SideName) => page.evaluate(`(() => {
    const name = ${JSON.stringify(name)}, side = ${JSON.stringify(side ?? null)};
    const found = [...document.querySelectorAll(${JSON.stringify(selector)})].filter(el => el.checkVisibility() && (name === null || el.getAttribute('aria-label') === name || el.textContent.trim() === name || el.innerText.trim().split('\\n')[0].trim() === name)
      && (side === null || el.closest('[data-side]')?.dataset.side === side));
    if (found.length !== 1) return null;
    found[0].scrollIntoView({ block: 'nearest' });
    const { x, y, width, height } = found[0].getBoundingClientRect();
    const moving = document.getAnimations().some(({ playState, effect }) => playState === 'running' && effect.target?.contains(found[0]) && effect.getComputedTiming().iterations !== Infinity);
    return { x, y, width, height, moving };
  })()`) as Promise<Rect & { moving: boolean } | null>;
  /** What the halves show, left to right, or the one thing that fills the screen; * marks the half the keyboard belongs to */
  const halves = () => page.evaluate(`[...document.querySelectorAll('.mobile-header')].map(header => {
    const side = header.dataset.side, on = selector => [...document.querySelectorAll(selector)].some(el => el.closest('[data-side]')?.dataset.side === side && el.checkVisibility());
    const quiet = side && getComputedStyle(header.querySelector('strong')).color !== getComputedStyle(document.querySelector('.mobile-heads')).color;
    return (on('.session-show') ? '(docs)' : on('[data-project-page]') ? '(project)' : on('.mobile-terminal') ? header.querySelector('strong').textContent : on('.mobile-side .mobile-session-list') ? '(list)' : on('.mobile-empty') ? '(empty)' : '(nothing)') + (side && !quiet ? '*' : '');
  })`) as Promise<string[]>;
  return {
    ...driver, rig, zmx, page, repo, device, touch, touchMove, lift, tap, find, halves,
    open: (query = '') => page.goto(rig.relay.httpBase + '/m' + query, 0),
    cancelTouch: () => page.s('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] }),
    swipe: async (from: Point, to: Point) => { await touch(...along(from, to)); await lift(); },
    async press(selector: string, name: string | null, side?: SideName) {
      let at: Awaited<ReturnType<typeof find>> = null;
      // sheets slide up: touched on their way they would not be where they were measured. A busy machine can stand still in between
      await eventually(async () => {
        const before = at;
        at = await find(selector, name, side);
        assert.ok(at, `${name ?? selector} on the ${side ?? 'page'}`);
        assert.ok(!at.moving, 'it has arrived');
        assert.deepEqual(at, before, 'it rests');
      });
      await tap(middle(at!));
    },
    shows: (...expected: string[]) => eventually(async () => assert.deepEqual(await halves(), expected)),
    /** The half whose field has the keyboard; null = the keyboard is down */
    field: () => page.evaluate("document.activeElement.matches('textarea, input') ? document.activeElement.closest('[data-side]')?.dataset.side ?? 'elsewhere' : null"),
    focusField: (side: SideName) => page.evaluate(`document.querySelector('.mobile-terminal[data-side=${side}] textarea:not(.xterm-helper-textarea)').focus()`),
    blur: () => page.evaluate('document.activeElement.blur()'),
  };
}

/** The way of a finger from one point to another */
export const along = (from: Point, to: Point) => Array.from({ length: 11 }, (_, i) => ({ x: from.x + (to.x - from.x) * i / 10, y: from.y + (to.y - from.y) * i / 10 }));

export const within = (rect: Rect, side: SideName) =>
  assert.ok(side === 'left' ? rect.x >= 0 && rect.x + rect.width <= HALF : rect.x >= HALF + GAP && rect.x + rect.width <= WIDTH, `${JSON.stringify(rect)} on the ${side}`);

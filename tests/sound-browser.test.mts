// tests/sound-browser.test.mts — the sounds of the page (src/sound.js) in a Chrome that starts audio only after a tap, as every browser people use does.
// Real relay, real build, real audio graph: the page is only watched, by listening to each tone it starts.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { after, before, describe, test, type TestContext } from 'node:test';
import taskRelay from '../packages/server/tests/helpers/test-relay.js';
import cdp from '../website/tools/demo-screenshots/cdp.js';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { serveFrontend } from './helpers/serve-frontend.mts';

const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
/** heard: the tones that were played to their end, in Hz; audio: every AudioContext of the page; turns: how often one of them started or stopped; asked: how often one was asked to start */
const WATCH = `
  globalThis.heard = []; globalThis.audio = []; globalThis.turns = 0; globalThis.asked = 0;
  const { createOscillator, resume } = AudioContext.prototype;
  globalThis.AudioContext = class extends AudioContext {
    constructor() { super(); audio.push(this); this.addEventListener('statechange', () => turns++); }
  };
  AudioContext.prototype.resume = function () { asked++; return resume.call(this); };
  AudioContext.prototype.createOscillator = function () {
    const tone = createOscillator.call(this);
    tone.addEventListener('ended', () => heard.push(tone.frequency.value));
    return tone;
  };`;

describe('the sounds of the page', { skip: !existsSync(chrome) && 'Chrome unavailable' }, () => {
  const cleanup = new FixtureCleanup();
  let relay: Awaited<ReturnType<typeof taskRelay.startRelay>>, browser: Awaited<ReturnType<typeof cdp.launch>>, machine: Awaited<ReturnType<typeof relay.machine>>;

  before(async () => {
    relay = await taskRelay.startRelay({ users: [['alice', 'password']], machines: ['workbox'] });
    cleanup.defer(() => relay.stop());
    await serveFrontend(relay.server, relay.dataDir);
    relay.owners.setOwner('workbox', 'shop-api', 'alice');
    machine = await relay.machine('workbox', [taskRelay.S('shop-api')]);
    browser = await cdp.launch(['--autoplay-policy=document-user-activation-required']);
    cleanup.defer(() => browser.close());
  });
  after(() => cleanup.close());

  async function open(t: TestContext, path: string, sounds?: string) {
    const page = await browser.newPage({ width: 1200, height: 800, isolated: true, signal: t.signal });
    const origin = `http://127.0.0.1:${relay.port}`;
    await page.goto(origin + '/favicon-32.png', 0);
    await page.evaluate(`Object.assign(localStorage, ${JSON.stringify({ token: relay.jwts.alice, 'hare:locale': 'en', ...sounds && { 'hare:soundEnabled': sounds } })}); true`);
    await page.s('Page.addScriptToEvaluateOnNewDocument', { source: WATCH });
    await page.goto(origin + path, 0);
    await page.waitForEl('.sess-name');
    return {
      page,
      hook: (hookEvent: string) => machine.send(JSON.stringify({ type: 'hook_event', hookEvent, hookState: 'done', sessionId: 'conversation', tmuxSession: 'shop-api', timestamp: Date.now() })),
      heard: () => page.evaluate('heard.splice(0)') as Promise<number[]>,
      audio: () => page.evaluate('[audio.map(context => context.state).join(), turns]') as Promise<[string, number]>,
      /** A tap beside everything: it is only there to have been one */
      tap: () => page.s('Input.dispatchMouseEvent', { type: 'mousePressed', x: 1, y: 1, button: 'left', clickCount: 1 }).then(() => page.s('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 1, y: 1, button: 'left', clickCount: 1 })),
      later: (ms: number) => page.evaluate(`new Promise(done => setTimeout(done, ${ms}))`),
    };
  }
  /** Both pages have their own way of showing a session, and the same sounds */
  for (const path of ['/', '/m']) test(`${path}: a tone is heard when it is due or never, and audio rests in between`, async t => {
    const p = await open(t, path, 'on');
    for (let i = 0; i < 3; i++) p.hook('Stop');
    await t.waitFor(async () => assert.equal(await p.page.evaluate('asked'), 3), { timeout: 5000 });
    await p.later(2100);   // counted from the moment the page heard of the last one: on a busy machine that is later than it was sent
    assert.deepEqual([await p.heard(), await p.audio()], [[], ['suspended', 0]], 'nobody has tapped yet: the browser keeps the page silent');
    await p.tap();
    await t.waitFor(async () => assert.deepEqual(await p.audio(), ['suspended', 2]), { timeout: 3000 });
    await p.later(700);
    assert.deepEqual(await p.heard(), [], 'what was due before the tap is not caught up on');

    // no tap from here on
    p.hook('Stop');
    await t.waitFor(async () => assert.deepEqual([await p.page.evaluate('heard'), await p.audio()], [[523, 659], ['suspended', 4]]), { timeout: 3000 });
    await p.heard();
    p.hook('Notification');
    await t.waitFor(async () => assert.deepEqual([await p.page.evaluate('heard'), await p.audio()], [[440], ['suspended', 6]]), { timeout: 3000 });
    await p.heard();
    p.hook('PreToolUse');
    await p.page.evaluate("localStorage.setItem('hare:soundEnabled', 'off')");
    p.hook('Stop');
    await p.later(700);
    assert.deepEqual(await p.heard(), [], 'other events have no sound, and none has one once it is turned off');
    await p.page.close();
  });

  test('silent until it is turned on: audio is not even touched', async t => {
    for (const sounds of [undefined, 'true']) {
      const p = await open(t, '/m', sounds);
      await p.tap();
      p.hook('Stop');
      await p.later(700);
      assert.deepEqual([await p.heard(), await p.audio()], [[], ['', 0]], `hare:soundEnabled = ${sounds}`);
      await p.page.close();
    }
  });
});

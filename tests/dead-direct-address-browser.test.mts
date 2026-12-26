// A machine whose direct address takes connections and never answers, as for a phone outside the tailnet: sessions open through
// the relay without waiting for it, and go back to the direct connection once it works. Real relay, daemon, zmx and Chrome.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { sleep } from './helpers/daemon-rig.mts';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { DEVICES, startTypingFixture, typingSkipReason } from './helpers/typing-fixture.mts';

describe('a direct address that does not answer', { skip: typingSkipReason() }, () => {
  const cleanup = new FixtureCleanup();
  let f: Awaited<ReturnType<typeof startTypingFixture>>;
  before(async () => { f = await startTypingFixture(cleanup, ['first-desktop', 'second-desktop', 'first-phone', 'second-phone']); });
  after(() => cleanup.close());

  type Page = Awaited<ReturnType<typeof f.open>>;
  /**
   * Waits until the page has asked the relay for exactly this: tickets for the direct connection, and terminals with or without it.
   * Less than the 10 seconds after which a terminal on the relay tries again in any case.
   */
  const asks = (p: Page, ...expected: string[]) => asksOne(p, [expected]);
  async function asksOne(p: Page, ways: string[][]) {
    await p.wait(() => {
      const asked = p.frames.filter(({ type }) => type === 'direct_ticket' || type === 'open_terminal')
        .map(frame => frame.type === 'direct_ticket' ? 'ticket' : 'direct' in frame ? 'direct' : 'relay').join();
      assert.ok(ways.some(way => way.join() === asked), `asked: ${asked}`);
    }, 8000);
    await p.ready();
    p.frames.length = 0;
  }

  for (const device of DEVICES) {
    test(`${device}: only the first session waits for it, also after a reload; back online, the terminal moves over where it is`, async t => {
      const [first, second] = [`first-${device}`, `second-${device}`];
      const p = await f.open(t, first, { device, direct: true });
      await asks(p, 'ticket', 'direct');
      f.directProxy.cut({ then: 'ignore' });
      await asks(p, 'relay');
      const phone = device === 'phone';
      await p.reload({ ready: false });
      // The phone does not wait for the addresses: it opens its terminal and tries them in the background, unless they are there first
      await asksOne(p, [['ticket', 'relay'], ...phone ? [['relay', 'ticket']] : []]);
      await p.wait(async () => assert.match(await p.evaluate(`localStorage.getItem('directFailed') ?? ''`) as string, /^\["ws:[^,]*"\]$/));
      await p.reload({ ready: false });
      await asks(p, 'relay', 'ticket');   // skipped, and tried in the background
      if (phone) await p.page.clickEl('[aria-label="Sessions"]');
      await p.page.clickEl('.sess-name', second);
      await asks(p, 'relay', 'ticket');

      const lines = () => p.evaluate(`[...document.querySelectorAll('.xterm-rows > div')].filter(row => row.checkVisibility()).map(row => row.textContent.trim()).filter(Boolean).join()`) as Promise<string>;
      await p.wait(async () => assert.match(await lines(), /2\. No/));
      await sleep(300);
      const { x, y } = await p.evaluate(`(({ x, y }) => ({ x: x + 100, y: y + 100 }))([...document.querySelectorAll('.xterm-screen')].find(el => el.checkVisibility()).getBoundingClientRect())`) as { x: number; y: number };
      for (let i = 0; i < 8; i++) await p.page.s('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: -120 });
      await sleep(500);
      const reading = await lines();
      assert.doesNotMatch(reading, /line 120;/);
      f.directProxy.accept();
      await p.wait(async () => {
        await p.evaluate(`window.dispatchEvent(new Event('online')); true`);   // passes without effect while the last attempt is still waiting
        assert.deepEqual(p.frames.filter(frame => frame.type === 'open_terminal').map(frame => 'direct' in frame), [true]);
      }, 6000);
      await sleep(800);
      await p.wait(async () => assert.equal(await lines(), reading));   // a busy machine needs longer for the history
      assert.equal(await p.evaluate(`localStorage.getItem('directFailed')`), '[]');
    });

    test(`${device}: an address that works again is used at once, by the session that is opened and by the next one`, async t => {
      const [first, second] = [`first-${device}`, `second-${device}`];
      const p = await f.open(t, first, { device, direct: true });
      await asks(p, 'ticket', 'direct');
      f.directProxy.cut({ then: 'refuse' });
      await asks(p, 'relay');
      await p.reload({ ready: false });
      await p.wait(async () => assert.match(await p.evaluate(`localStorage.getItem('directFailed') ?? ''`) as string, /ws:/));
      await p.ready();
      f.directProxy.accept();
      p.frames.length = 0;
      await p.reload({ ready: false });
      await asks(p, 'relay', 'ticket', 'direct');
      if (device === 'phone') await p.page.clickEl('[aria-label="Sessions"]');
      await p.page.clickEl('.sess-name', second);
      await asks(p, 'ticket', 'direct');
    });
  }
});

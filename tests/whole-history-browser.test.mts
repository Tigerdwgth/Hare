// The history above the screen is whole, also when the terminal does not have the rows it was put together for: another window
// makes the session smaller, or the terminal changes its size while the history is on its way. Real relay, daemon, zmx and Chrome.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { startTypingFixture, typingSkipReason } from './helpers/typing-fixture.mts';

describe('the history of a terminal', { skip: typingSkipReason() }, () => {
  const cleanup = new FixtureCleanup();
  let f: Awaited<ReturnType<typeof startTypingFixture>>;
  before(async () => { f = await startTypingFixture(cleanup, ['shared', 'start', 'resized']); });
  after(() => cleanup.close());

  type Page = Awaited<ReturnType<typeof f.open>>;
  /** Everything the terminal holds, as its Copy button gives it: every line once, and nothing between them */
  const isWhole = (p: Page) => p.wait(async () => {
    const text = await p.evaluate(`(async () => {
      let copied; navigator.clipboard.writeText = async text => { copied = text; };
      [...document.querySelectorAll('button')].find(b => b.textContent === 'Copy' && b.checkVisibility()).click();
      await new Promise(done => setTimeout(done));
      return copied;
    })()`) as string;
    const lines = text.slice(text.indexOf('line 1;')).split('\n').map(line => line.trim());
    assert.deepEqual(lines.slice(0, 121), [...Array.from({ length: 120 }, (_, i) => `line ${i + 1};`), 'Do you want to proceed?']);
  }, 5000);

  test('another window with fewer rows takes no lines from it', async t => {
    f.rig.toRelay({ type: 'open_terminal', create: false, sessionId: 'shared', cols: 80, rows: 20, command: ['bash'] });
    t.after(() => f.rig.toRelay({ type: 'close_terminal', sessionId: 'shared' }));
    await isWhole(await f.open(t, 'shared'));
  });

  for (const [change, height] of [['fewer', 700], ['more', 1000]] as const) {
    test(`no hole and no line lost when the terminal gets ${change} rows while the history is on its way`, async t => {
      const p = await f.open(t, 'start');
      const rows = () => p.evaluate(`[...document.querySelectorAll('.xterm-rows')].find(el => el.checkVisibility()).children.length`) as Promise<number>;
      const release = f.proxy.holdReplies();
      p.frames.length = 0;
      await p.page.clickEl('.sess-name', 'resized');
      await p.wait(() => assert.ok(p.frames.some(frame => frame.type === 'open_terminal' && frame.sessionId === 'resized')));
      const before = await rows();
      await p.page.setViewport(1300, height);
      await p.wait(async () => assert.notEqual(await rows(), before));
      release();
      await p.ready();
      await isWhole(p);
    });
  }
});

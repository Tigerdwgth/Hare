// Lines sent from the box below the terminal into a connection that is dead without anybody knowing, or is only just being
// checked: each arrives once or is back in the box. Real relay, daemon, zmx and Chrome (helpers/typing-fixture.mts).
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { sleep } from './helpers/daemon-rig.mts';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { DEVICES, MAYBE_LOST, NOT_CONNECTED, startTypingFixture, typingSkipReason } from './helpers/typing-fixture.mts';

describe('lines sent into a doubtful connection', { skip: typingSkipReason() }, () => {
  const cleanup = new FixtureCleanup();
  let f: Awaited<ReturnType<typeof startTypingFixture>>;
  before(async () => { f = await startTypingFixture(cleanup, [...['wake', 'dead', 'doubt'].flatMap(name => DEVICES.map(device => `${name}-${device}`)), 'direct']); });
  after(() => cleanup.close());

  for (const device of DEVICES) {
    test(`${device}: a line sent while the woken page still checks its connection goes out once, or stays in the box`, async t => {
      const p = await f.open(t, 'wake-' + device, { device });
      await p.evaluate(`window.dispatchEvent(new Event('pageshow')); true`);
      await p.write('healthy');
      await p.enter();
      await p.wait(() => assert.equal(p.received(), 'healthy\r'));
      await p.answered();

      f.proxy.freeze();
      await p.evaluate(`window.dispatchEvent(new Event('pageshow')); true`);
      await p.write('held');
      await p.enter();
      await sleep(300);
      assert.equal(await p.value(), 'held');
      await p.wait(async () => assert.equal(await p.notice(), NOT_CONNECTED));
      await p.wait(() => assert.equal(p.connections(), 2));
      await p.ready();
      await sleep(500);
      assert.deepEqual([p.received(), await p.value()], ['healthy\r', 'held']);
      await p.enter();
      await p.wait(() => assert.equal(p.received(), 'healthy\rheld\r'));
      await sleep(500);
      assert.equal(p.received(), 'healthy\rheld\r');
    });

    test(`${device}: lines sent into a connection that died without a word come back in front of newer text`, async t => {
      const p = await f.open(t, 'dead-' + device, { device });
      f.proxy.freeze();
      for (const line of ['first', 'second']) { await p.write(line); await p.enter(); }
      assert.equal(await p.value(), '');
      await p.write('typed later');
      await p.wait(async () => assert.equal(await p.value(), 'first\nsecond\ntyped later'));
      assert.equal(await p.notice(), MAYBE_LOST);
      await p.wait(() => assert.equal(p.connections(), 2));
      await p.ready();
      await sleep(500);
      assert.equal(p.received(), '');
    });

    test(`${device}: a line that did arrive, only its answer did not, is not sent a second time by itself`, async t => {
      const p = await f.open(t, 'doubt-' + device, { device });
      f.proxy.mute();
      await p.write('arrived');
      await p.enter();
      await p.wait(() => assert.equal(p.received(), 'arrived\r'));
      await p.wait(async () => assert.equal(await p.notice(), MAYBE_LOST));
      await p.wait(() => assert.equal(p.connections(), 2));
      await p.ready();
      await sleep(500);
      assert.deepEqual([await p.value(), p.received()], ['arrived', 'arrived\r']);
    });
  }

  test('a line over the direct connection comes back too when that connection dies', async t => {
    const p = await f.open(t, 'direct', { direct: true });
    await p.write('over the relay or not');
    await p.enter();
    await p.wait(() => assert.equal(p.received(), 'over the relay or not\r'));
    assert.equal(p.frames.filter(f => 'subId' in f && f.type === 'terminal_input').length, 2, 'the terminal is direct');
    f.directProxy.freeze();
    await p.write('lost on the way');
    await p.enter();
    await p.wait(async () => assert.deepEqual([await p.value(), await p.notice()], ['lost on the way', MAYBE_LOST]));
    assert.equal(p.received(), 'over the relay or not\r');
    assert.equal(p.connections(), 1);
  });
});

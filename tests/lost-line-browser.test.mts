// Lines sent from the box below the terminal into a connection that is dead without anybody knowing, or is only just being
// checked: each arrives once or is back in the box. Real relay, daemon, zmx and Chrome (helpers/typing-fixture.mts).
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { sleep } from './helpers/daemon-rig.mts';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { DEVICES, MAYBE_LOST, NOT_CONNECTED, startTypingFixture, typingSkipReason } from './helpers/typing-fixture.mts';

describe('lines sent into a doubtful connection', { skip: typingSkipReason() }, () => {
  const cleanup = new FixtureCleanup();
  let f: Awaited<ReturnType<typeof startTypingFixture>>;
  before(async () => { f = await startTypingFixture(cleanup, [...['wake', 'dead', 'doubt', 'reload'].flatMap(name => DEVICES.map(device => `${name}-${device}`)),
    'direct', 'long-relayed', 'long-direct', 'machine']); });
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

    test(`${device}: a line into a dead connection is still there after a reload before anybody noticed, and gone once it arrived`, async t => {
      const p = await f.open(t, 'reload-' + device, { device });
      f.proxy.freeze();
      await p.write('do not lose me');
      await p.enter();
      await sleep(300);
      assert.equal(await p.value(), '');
      await p.reload();
      assert.deepEqual([await p.value(), p.received()], ['do not lose me', '']);
      await p.write(' again');
      await p.enter();
      await p.wait(() => assert.equal(p.received(), 'do not lose me again\r'));
      await p.answered();
      await p.reload();
      assert.equal(await p.value(), '');
    });
  }

  test('a line over the direct connection comes back too when that connection dies', async t => {
    const p = await f.open(t, 'direct', { direct: true });
    await p.write('over the relay or not');
    await p.enter();
    await p.wait(() => assert.equal(p.received(), 'over the relay or not\r'));
    await p.answered();
    assert.equal(p.frames.filter(f => 'subId' in f && f.type === 'terminal_input').length, 2, 'the terminal is direct');
    await p.answered();
    f.directProxy.freeze();
    await p.write('lost on the way');
    await p.enter();
    await p.wait(async () => assert.deepEqual([await p.value(), await p.notice()], ['lost on the way', MAYBE_LOST]));
    assert.equal(p.received(), 'over the relay or not\r');
    assert.equal(p.connections(), 1);
  });

  test('a long line over a slow network arrives once, on the connection it was sent over', async t => {
    const relayed = await f.open(t, 'long-relayed');
    const direct = await f.open(t, 'long-direct', { direct: true });
    for (const proxy of [f.proxy, f.directProxy]) {
      proxy.setRates({ upload: 25 * 1024 });
      t.after(() => proxy.setRates());
    }
    const text = randomBytes(300_000).toString('base64');   // hardly compresses
    for (const p of [relayed, direct]) {
      await p.write(text);
      await p.enter();
    }
    for (const p of [relayed, direct]) {
      await p.wait(() => assert.ok(p.received().length > text.length), 60_000);
      await p.answered();
      assert.ok(p.received() === text + '\r', `${p.received().length} characters`);
      assert.deepEqual([p.connections(), await p.value(), await p.notice()], [1, '', '']);
    }
    assert.deepEqual(direct.frames.filter(frame => frame.type === 'open_terminal').map(frame => 'direct' in frame), [true]);
  });

  test('a line sent when the machine has just gone, before the page hears of it, comes back', async t => {
    const p = await f.open(t, 'machine');
    await p.write('nobody there');
    const release = f.proxy.holdReplies();
    await f.rig.stopDaemon();
    await p.enter();
    await p.wait(async () => assert.equal(await p.value(), ''));
    await sleep(300);
    release();
    await p.wait(async () => assert.deepEqual([await p.value(), await p.notice()], ['nobody there', MAYBE_LOST]));
    await f.rig.startDaemon();
    await p.ready();
    await sleep(500);
    assert.deepEqual([p.received(), await p.value()], ['', 'nobody there'], 'nothing sends itself');
    await p.enter();
    await p.wait(() => assert.equal(p.received(), 'nobody there\r'));
  });
});

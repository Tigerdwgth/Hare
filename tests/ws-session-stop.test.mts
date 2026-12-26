// Drive the real lifecycle between status polls: the name set returns to its
// original value, so polling alone cannot invalidate the published list.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { startRealRelay } from './helpers/legacy.mts';
import { createIsolatedZmx, zmxSkipReason } from './helpers/isolated-zmx.mts';

const data = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-stop-')));
process.env.HOME = path.join(data, 'home');
process.env.HARE_HOME = path.join(data, 'hare');
fs.mkdirSync(process.env.HOME);
fs.mkdirSync(process.env.HARE_HOME);
const skip = zmxSkipReason();
const zmx = skip ? null : createIsolatedZmx('hzstop-');
zmx?.useInProcess();
after(() => {
  zmx?.kill();
  fs.rmSync(data, { recursive: true, force: true });
});

test('stopping a renamed zmx session publishes its removal between status polls', { skip }, async () => {
  const { WsClient } = (await import('../lib/ws-client.js')).default;
  const { PtyManager } = (await import('../lib/pty-manager.js')).default;
  const h = await startRealRelay({ dataDir: data, machineId: 'workbox' });
  const pty = new PtyManager();
  const client = new WsClient({ url: h.wsUrl, machineId: 'workbox', machineToken: h.machineToken, ptyManager: pty });
  try {
    client.connect();
    // Ping/pong on the real connection gives an ordered barrier without sleeps or
    // replacing any WsClient, PTY, terminal or relay implementation.
    const socket = client._ws;
    assert.ok(socket);
    await once(socket, 'open');
    client._stopActiveSessionPoller();
    const machine = h.relay.machines.get('workbox')!;
    const barrier = async () => {
      const pong = once(socket, 'pong');
      socket.ping();
      await pong;
    };
    await client._pollStatusOnce();
    await barrier();
    const before = client._lastSessionSignature;

    zmx!.start('cc-short-lived', ['sleep', '600'], { cwd: data });
    void client._handleMessage(JSON.stringify({ type: 'scan_active' }));   // still scanning when the rename arrives
    await client._handleMessage(JSON.stringify({ type: 'rename_session', sessionId: 'short-lived', newName: 'renamed' }));
    await client._scanning;
    await barrier();
    assert.ok(machine.sessions!.some(s => s.sessionId === 'renamed'));

    await client._handleMessage(JSON.stringify({ type: 'pty_kill', sessionId: 'renamed' }));
    assert.equal(zmx!.names().includes('cc-short-lived'), false);
    assert.equal((await client._zmxSnapshot())!.signature, before, 'the next poll sees the original name set');
    await client._pollStatusOnce();
    await client._scanning;
    await barrier();
    assert.equal(machine.sessions!.some(s => s.sessionId === 'renamed'), false, 'relay must not retain the stopped session');
  } finally {
    client.disconnect();
    pty.destroyAll();
    await h.close();
  }
});

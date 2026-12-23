import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { startTaskRelay } from './helpers/task-relay.js';

test('relay sends the configured public HTTPS origin in the authenticated browser handshake', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-origin-'));
  process.env.HARE_HOME = dir;
  delete process.env.HARE_PUBLIC_HTTPS_ORIGIN;
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const h = await startTaskRelay({ users: [['alice', 'password']], machines: [] });
  t.after(() => h.stop());
  async function advertisedOrigin() {
    const tab = await h.browser('alice');
    const whoami = tab.msgs.find(msg => msg.type === 'whoami');
    assert.deepEqual(whoami.entries, whoami.publicHttpsOrigin ? [whoami.publicHttpsOrigin] : [], 'a single relay lists its public address only');
    return whoami.publicHttpsOrigin;
  }
  assert.equal(await advertisedOrigin(), null);

  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ server: { publicHttpsOrigin: 'https://relay.example.com/' } }));
  await h.restart();
  assert.equal(await advertisedOrigin(), 'https://relay.example.com');

  process.env.HARE_PUBLIC_HTTPS_ORIGIN = 'https://relay.example.com:8443';
  await h.restart();
  assert.equal(await advertisedOrigin(), 'https://relay.example.com:8443');

  await t.test('relay startup rejects addresses that are not HTTPS origins', async () => {
    const { RelayServer } = await import('../relay.js');
    for (const value of [
      'http://relay.example.com', 'relay.example.com', 'https://alice@relay.example.com',
      'https://relay.example.com/m', 'https://relay.example.com/?open=workbox', 'https://relay.example.com/#doc',
    ]) {
      process.env.HARE_PUBLIC_HTTPS_ORIGIN = value;
      assert.throws(() => new RelayServer(), /HARE_PUBLIC_HTTPS_ORIGIN/);
    }
  });
});

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { createIsolatedZmx } from './helpers/isolated-zmx.mts';
import realRelay from './helpers/real-relay.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-history-'));
process.env.HOME = tmp;
process.env.HARE_HOME = path.join(tmp, '.hare');
fs.mkdirSync(process.env.HARE_HOME);
const require = createRequire(import.meta.url);
const { WsClient, scanSessionHistory } = require('../lib/ws-client.js');
const { createBindingLedger } = require('../lib/agent-bindings.js');
const { PtyManager } = require('../lib/pty-manager.js');
const socket = createIsolatedZmx();
socket?.useInProcess();
after(() => {
  socket?.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const dir = path.join(tmp, '.codex', 'sessions');
fs.mkdirSync(dir, { recursive: true });
function rollout(id: string, instructions: string) {
  const file = path.join(dir, id + '.jsonl');
  fs.writeFileSync(file, JSON.stringify({ type: 'session_meta',
    payload: { id, cwd: tmp, base_instructions: { text: instructions } } }) + '\n{}\n');
  return file;
}
const sessionId = 'history-to-delete';
const file = rollout(sessionId, 'sample');
rollout('long-header', '文本'.repeat(16000));

test('Codex history reads a complete session_meta line with long UTF-8 instructions', async () => {
  const history = await scanSessionHistory();
  assert.ok(history.some((s: {sessionId: string}) => s.sessionId === 'long-header'));
});

test('delete_session preserves history and binding on failure and removes both on success',
  { skip: process.getuid?.() === 0 && 'root bypasses directory permissions' }, async () => {
    const h = await realRelay.startRealRelay({ dataDir: tmp, machineId: 'workbox' });
    const browser = await h.openAdminBrowser();
    const ledger = createBindingLedger();
    ledger.recordHookEvent({ hookEvent: 'Stop', tmuxSession: 'work', tmuxPane: 'zmx:work', sessionId, agent: 'codex', cwd: tmp });
    const pm = new PtyManager();
    const client = new WsClient({ url: h.wsUrl, machineId: 'workbox', machineToken: h.machineToken,
      ptyManager: pm, agentBindings: ledger });
    client.connect();
    async function until<T>(read: () => T) {
      const deadline = Date.now() + 10000;
      for (;;) {
        const result = read();
        if (result) return result;
        assert.ok(Date.now() < deadline, 'expected relay response');
        await delay(20);
      }
    }
    async function remove() {
      const start = browser.msgs.length;
      browser.send(JSON.stringify({ type: 'delete_session', machineId: 'workbox', sessionId }));
      return until(() => browser.msgs.slice(start).find(m => m.sessionId === sessionId &&
        (m.type === 'pty_error' || m.type === 'session_deleted')));
    }
    try {
      await until(() => h.relay.machines.get('workbox')?.sessionsKnown);
      fs.chmodSync(dir, 0o555);
      const failed = await remove();
      assert.equal(failed.type, 'pty_error');
      assert.equal(failed.code, 'history_delete_failed');
      assert.ok(fs.existsSync(file));
      assert.equal(createBindingLedger().get('work').conversationId, sessionId);
      fs.chmodSync(dir, 0o755);
      // A persistence failure must leave the file and both views of the ledger intact.
      fs.chmodSync(path.dirname(ledger.file), 0o555);
      assert.equal((await remove()).type, 'pty_error');
      assert.ok(fs.existsSync(file));
      assert.equal(ledger.get('work').conversationId, sessionId);
      assert.equal(createBindingLedger().get('work').conversationId, sessionId);
      fs.chmodSync(path.dirname(ledger.file), 0o755);
      assert.equal((await remove()).type, 'session_deleted');
      assert.equal(fs.existsSync(file), false);
      assert.equal(createBindingLedger().get('work'), null);
    } finally {
      fs.chmodSync(dir, 0o755);
      fs.chmodSync(path.dirname(ledger.file), 0o755);
      browser.terminate();
      client.disconnect();
      pm.destroyAll();
      await h.close();
    }
  });

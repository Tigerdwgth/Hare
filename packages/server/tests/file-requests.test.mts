import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { WsClient } from '../../../lib/ws-client.js';
import { PtyManager } from '../../../lib/pty-manager.js';
import helper from './helpers/task-relay.js';

test('file requests through the relay and daemon', async t => {
  const h = await helper.startTaskRelay({ users: [['alice', 'password']], machines: ['workbox'] });
  t.after(() => h.stop());
  const machine = await h.machine('workbox', [], { capabilities: ['file-read-id/1'] });
  const daemon = new WsClient({ url: machine.url, machineToken: h.tokens.workbox, machineId: 'workbox', ptyManager: new PtyManager() });
  daemon._ws = machine;
  const file = path.join(h.dataDir, 'notes.md');
  fs.writeFileSync(file, 'Current notes');

  await t.test('fresh and cached tabs get their own read result for the same path', async () => {
    const cached = await h.browser('alice'), fresh = await h.browser('alice');
    const request = { type: 'read_file', requestId: 'first-read', machineId: 'workbox', path: file };
    cached.send(JSON.stringify({ ...request, knownMtime: Math.round(fs.statSync(file).mtimeMs) }));
    fresh.send(JSON.stringify(request));
    await helper.waitFor(() => machine.msgs.filter(m => m.type === 'read_file').length === 2, 'both reads');
    const reads = machine.msgs.filter(m => m.type === 'read_file');
    const validated = reads.find(m => 'knownMtime' in m);
    const initial = reads.find(m => !('knownMtime' in m));
    daemon._handleMessage(JSON.stringify(validated));
    daemon._handleMessage(JSON.stringify(initial));
    const content = await helper.waitFor(() => fresh.msgs.find(m => m.type === 'file_content'), 'initial contents');
    assert.equal(content.content, 'Current notes');
    assert.equal(content.requestId, request.requestId);
    const checked = await helper.waitFor(() => cached.msgs.find(m => m.type === 'file_content'), 'cache validation');
    assert.equal(checked.unchanged, true);
    assert.equal(checked.requestId, request.requestId);
  });

  await t.test('directory HTTP caller receives its own directory entries', async () => {
    machine.on('message', raw => {
      if (JSON.parse(raw.toString()).type === 'list_dir') daemon._handleMessage(raw.toString());
    });
    const directory = '/api/machines/workbox/directories?path=' + encodeURIComponent(h.dataDir);
    const result = await h.request('GET', directory, { token: h.jwts.alice });
    assert.equal(result.status, 200);
    assert.equal(result.body.path, h.dataDir);
    assert.ok(result.body.entries.some((entry: { path: string }) => entry.path === file));
    const missing = await h.request('GET', directory + '/missing', { token: h.jwts.alice });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.code, 'file_not_found');
  });

  await t.test('path-only directory replies reach concurrent browser and HTTP callers', async () => {
    const old = await h.machine('workbox', [], { capabilities: [] });
    const tab = await h.browser('alice');
    old.on('message', raw => {
      const request = JSON.parse(raw.toString());
      if (request.type !== 'list_dir') return;
      const entries = fs.readdirSync(request.path).map(name => ({ name, path: path.join(request.path, name) }));
      old.send(JSON.stringify({ type: 'dir_entries', path: request.path, entries }));
    });
    const [browser, http] = await Promise.all([
      tab.req('list_dir', { machineId: 'workbox', path: h.dataDir }, ['dir_entries']),
      h.request('GET', '/api/machines/workbox/directories?path=' + encodeURIComponent(h.dataDir), { token: h.jwts.alice }),
    ]);
    assert.equal(http.status, 200);
    assert.equal(http.body.path, h.dataDir);
    assert.ok(browser.entries.some((entry: { path: string }) => entry.path === file));
    assert.deepEqual(http.body.entries, browser.entries);
  });
});

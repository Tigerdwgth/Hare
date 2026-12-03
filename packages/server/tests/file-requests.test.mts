import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { WsClient } from '../../../lib/ws-client.js';
import { PtyManager } from '../../../lib/pty-manager.js';
import helper from './helpers/task-relay.js';

test('file requests through the relay and daemon', async t => {
  const h = await helper.startTaskRelay({ users: [['alice', 'password', 'user']], machines: ['workbox'] });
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

  await t.test('session document and image replies recheck sharing after a read was requested', async () => {
    h.owners.claimOwner('workbox', 'notes', 'kai');
    await machine.sessions([helper.S('notes')]);
    const tab = await h.browser('alice');
    for (const [type, response] of [['read_file', 'file_content'], ['read_project_asset', 'project_asset']]) {
      h.owners.addShare('workbox', 'notes', 'alice');
      const begin = machine.msgs.length;
      const read = { sessionId: 'notes', machineId: 'workbox', path: file, cwd: h.dataDir };
      const result = tab.req(type, read, [response]);
      const forwarded = await helper.waitFor(() => machine.msgs.slice(begin).find(m => m.type === type), 'session read');
      h.owners.removeShare('workbox', 'notes', 'alice');
      machine.send(JSON.stringify({ type: response, requestId: forwarded.requestId, path: file, content: 'private' }));
      const denied = await result;
      assert.equal(denied.code, 'session_forbidden');
      assert.equal(denied.content, undefined);
      assert.equal((await tab.req(type, read, [response])).code, 'session_forbidden');
    }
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

  await t.test('aborted path-only lookup leaves the same directory available to default-path HTTP callers', async () => {
    const old = await h.machine('workbox', [], { capabilities: [] });
    old.send(JSON.stringify({ type: 'register', machineId: 'workbox', defaultWorkDir: h.dataDir }));
    const abort = new AbortController();
    const abandoned = h.relay.listDirectory('workbox', h.dataDir, abort.signal);
    await helper.waitFor(() => old.msgs.some(m => m.type === 'list_dir'), 'abandoned lookup');
    abort.abort();
    await assert.rejects(abandoned, { code: 'directory_no_response' });
    old.on('message', raw => {
      const request = JSON.parse(raw.toString());
      if (request.type === 'list_dir') old.send(JSON.stringify({ type: 'dir_entries', path: request.path, entries: [] }));
    });
    const result = await h.request('GET', '/api/machines/workbox/directories', { token: h.jwts.alice });
    assert.equal(result.status, 200);
    assert.equal(result.body.path, h.dataDir);
  });

  await t.test('directory requests keep their correlation across registration and socket replacement', async () => {
    const old = await h.machine('workbox', [], { capabilities: [] });
    const firstTab = await h.browser('alice');
    const secondTab = await h.browser('alice');
    const lookup = { machineId: 'workbox', path: h.dataDir };
    const first = firstTab.req('list_dir', lookup, ['dir_entries']);
    await helper.waitFor(() => old.msgs.some(m => m.type === 'list_dir'), 'path-only request');
    old.send(JSON.stringify({ type: 'register', machineId: 'workbox', capabilities: ['file-read-id/1'] }));
    await helper.waitFor(() => h.relay.machines.get('workbox').capabilities.includes('file-read-id/1'), 'capability registered');
    const second = secondTab.req('list_dir', lookup, ['dir_entries']);
    await helper.waitFor(() => old.msgs.filter(m => m.type === 'list_dir').length === 2, 'ID-based request');
    const reply = { type: 'dir_entries', path: h.dataDir };
    old.send(JSON.stringify({ ...reply, entries: [{ name: 'first' }] }));
    old.send(JSON.stringify({ ...reply, requestId: old.msgs.filter(m => m.type === 'list_dir')[1].requestId, entries: [{ name: 'second' }] }));
    assert.deepEqual((await first).entries, [{ name: 'first' }]);
    assert.deepEqual((await second).entries, [{ name: 'second' }]);

    const canceled = assert.rejects(h.relay.listDirectory('workbox', h.dataDir, new AbortController().signal), { code: 'machine_offline' });
    await helper.waitFor(() => old.msgs.filter(m => m.type === 'list_dir').length === 3, 'lookup before reconnect');
    const replacement = await h.machine('workbox', [], { capabilities: [] });
    await canceled;
    const next = firstTab.req('list_dir', lookup, ['dir_entries']);
    await helper.waitFor(() => replacement.msgs.some(m => m.type === 'list_dir'), 'new connection lookup');
    replacement.send(JSON.stringify({ ...reply, entries: [{ name: 'replacement' }] }));
    assert.deepEqual((await next).entries, [{ name: 'replacement' }]);
  });
});

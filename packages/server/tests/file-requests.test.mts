import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { WsClient } from '../../../lib/ws-client.js';
import { PtyManager } from '../../../lib/pty-manager.js';
import helper from './helpers/task-relay.js';

test('file requests through the relay and daemon', async t => {
  const h = await helper.startTaskRelay({ users: [['alice', 'password', 'user'], ['bob', 'password', 'user']], machines: ['workbox'] });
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

  await t.test('list_project_docs isolates concurrent callers with colliding or omitted requestId', async () => {
    const alice = await h.browser('alice');
    const bob = await h.browser('bob');
    const dirA = path.join(h.dataDir, 'proj-a');
    const dirB = path.join(h.dataDir, 'proj-b');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    fs.writeFileSync(path.join(dirA, 'README.md'), '# A\n');
    fs.writeFileSync(path.join(dirB, 'README.md'), '# B\n');

    // 同一 requestId 碰撞
    const start = machine.msgs.length;
    alice.send(JSON.stringify({ type: 'list_project_docs', requestId: 'same-id', machineId: 'workbox', cwd: dirA }));
    bob.send(JSON.stringify({ type: 'list_project_docs', requestId: 'same-id', machineId: 'workbox', cwd: dirB }));
    await helper.waitFor(() => machine.msgs.slice(start).filter(m => m.type === 'list_project_docs').length === 2, 'both list_project_docs');
    const forwarded = machine.msgs.slice(start).filter(m => m.type === 'list_project_docs');
    assert.notEqual(forwarded[0].requestId, forwarded[1].requestId, 'relay 必须为每个请求生成唯一 requestId');
    assert.notEqual(forwarded[0].requestId, 'same-id');
    for (const req of forwarded) await daemon._handleMessage(JSON.stringify(req));
    const aliceDocs = await helper.waitFor(() => alice.msgs.find(m => m.type === 'project_docs'), 'alice docs');
    const bobDocs = await helper.waitFor(() => bob.msgs.find(m => m.type === 'project_docs'), 'bob docs');
    assert.equal(aliceDocs.root, dirA);
    assert.equal(aliceDocs.requestId, 'same-id');
    assert.equal(bobDocs.root, dirB);
    assert.equal(bobDocs.requestId, 'same-id');
    assert.equal(alice.msgs.filter(m => m.type === 'project_docs').length, 1);
    assert.equal(bob.msgs.filter(m => m.type === 'project_docs').length, 1);

    // 均省略 requestId 时同样互相隔离
    const start2 = machine.msgs.length;
    alice.send(JSON.stringify({ type: 'list_project_docs', machineId: 'workbox', cwd: dirA }));
    bob.send(JSON.stringify({ type: 'list_project_docs', machineId: 'workbox', cwd: dirB }));
    await helper.waitFor(() => machine.msgs.slice(start2).filter(m => m.type === 'list_project_docs').length === 2, 'omitted requestId list_project_docs');
    for (const req of machine.msgs.slice(start2).filter(m => m.type === 'list_project_docs')) {
      assert.equal(typeof req.requestId, 'string');
      await daemon._handleMessage(JSON.stringify(req));
    }
    const aliceDocs2 = await helper.waitFor(() => alice.msgs.filter(m => m.type === 'project_docs')[1], 'alice docs without id');
    const bobDocs2 = await helper.waitFor(() => bob.msgs.filter(m => m.type === 'project_docs')[1], 'bob docs without id');
    assert.equal(aliceDocs2.root, dirA);
    assert.equal(aliceDocs2.requestId, undefined);
    assert.equal(bobDocs2.root, dirB);
    assert.equal(bobDocs2.requestId, undefined);
  });

  await t.test('list_project_docs passes knownHash through to the daemon and returns its unchanged reply to the requester', async () => {
    const alice = await h.browser('alice');
    const dir = path.join(h.dataDir, 'proj-hash');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'README.md'), '# hash\n');
    const list = async (extra: Record<string, unknown>) => {
      const begin = machine.msgs.length;
      const reply = alice.req('list_project_docs', { machineId: 'workbox', cwd: dir, ...extra }, ['project_docs']);
      const forwarded = await helper.waitFor(() => machine.msgs.slice(begin).find(m => m.type === 'list_project_docs'), 'forwarded list');
      await daemon._handleMessage(JSON.stringify(forwarded));
      return { forwarded, reply: await reply };
    };
    const full = await list({});
    assert.equal('knownHash' in full.forwarded, false);
    assert.match(full.reply.hash, /^[0-9a-f]{64}$/);
    assert.equal(full.reply.docs.length, 1);
    const same = await list({ knownHash: full.reply.hash });
    assert.equal(same.forwarded.knownHash, full.reply.hash, 'relay 原样转给开发机');
    assert.deepEqual({ unchanged: same.reply.unchanged, hash: same.reply.hash, docs: same.reply.docs }, { unchanged: true, hash: full.reply.hash, docs: undefined });
    assert.match(same.reply.requestId, /^alice-/, '回执配回发起的请求');
    // 不是字符串 / 过长的不转
    assert.equal('knownHash' in (await list({ knownHash: 42 })).forwarded, false);
    assert.equal('knownHash' in (await list({ knownHash: 'x'.repeat(129) })).forwarded, false);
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

  await t.test('list_dir and read_file for an offline machine are answered at once with machine_unavailable', async () => {
    const tab = await h.browser('alice');
    for (const [type, reply] of [['list_dir', 'dir_entries'], ['read_file', 'file_content']]) {
      const answer = await tab.req(type, { machineId: 'gpubox1', path: '/srv/app' }, [reply]);
      assert.equal(answer.code, 'machine_unavailable');
      // Older pages only look at error before reading entries, so the reply must carry it too.
      assert.equal(typeof answer.error, 'string');
      assert.equal(answer.machineId, 'gpubox1');
      assert.equal(answer.path, '/srv/app');
      assert.equal(answer.entries, undefined);
    }
  });

  await t.test('list_project_docs and read_project_asset for an offline machine are answered at once, not after the page times out', async () => {
    const tab = await h.browser('alice');
    for (const [type, reply] of [['list_project_docs', 'project_docs'], ['read_project_asset', 'project_asset']]) {
      const answer = await tab.req(type, { machineId: 'gpubox1', cwd: '/srv/app', path: '/srv/app/a.png' }, [reply]);
      assert.deepEqual([answer.code, typeof answer.error, answer.machineId], ['machine_unavailable', 'string', 'gpubox1']);
    }
  });

  await t.test('an asset the page already holds comes back as unchanged, without its bytes', async () => {
    const tab = await h.browser('alice');
    const png = path.join(h.dataDir, 'chart.png');
    fs.writeFileSync(png, 'first');
    const load = async (extra: object) => {
      const begin = machine.msgs.length;
      const reply = tab.req('read_project_asset', { machineId: 'workbox', cwd: h.dataDir, path: png, ...extra }, ['project_asset']);
      const forwarded = await helper.waitFor(() => machine.msgs.slice(begin).find(m => m.type === 'read_project_asset'), 'forwarded asset read');
      await daemon._handleMessage(JSON.stringify(forwarded));
      return reply;
    };
    const first = await load({});
    assert.equal(Buffer.from(first.data, 'base64').toString(), 'first');
    const same = await load({ knownMtime: first.mtime });
    assert.deepEqual([same.unchanged, same.data, same.mtime], [true, undefined, first.mtime]);
    fs.writeFileSync(png, 'second');
    fs.utimesSync(png, new Date(), new Date(first.mtime + 5000));
    const changed = await load({ knownMtime: first.mtime });
    assert.deepEqual([changed.unchanged, Buffer.from(changed.data, 'base64').toString()], [undefined, 'second']);
    assert.equal((await load({ knownMtime: 'x' })).unchanged, undefined);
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

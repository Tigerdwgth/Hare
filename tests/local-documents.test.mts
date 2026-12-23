import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startAnnotationDemo } from './helpers/annotation-demo.mts';
import { AnnotationStore } from '../packages/server/doc-annotations.mts';
import * as folders from '../packages/server/session-folders.mts';
import { validateLocalDocument } from '../lib/local-document.mts';
import helper from '../packages/server/tests/helpers/task-relay.js';

test(
  'local documents: real daemon file checks, private folder, shared threads and session CLI',
  { timeout: 90000 },
  async (t) => {
    const d = await startAnnotationDemo();
    try {
      const { h, md, html, dir, add, call } = d;
      const oversized = path.join(dir, 'oversized.html');
      fs.writeFileSync(oversized, Buffer.alloc(1024 * 1024 + 1));
      assert.throws(() => validateLocalDocument(oversized, { maxSiteFileMB: 1 }), {
        code: 'file_too_large', params: { size: 1025, limit: 1024 },
      });
      for (const ext of ['md', 'markdown', 'html', 'htm']) {
        const f = path.join(dir, 'example.' + ext);
        fs.writeFileSync(f, 'text');
        assert.equal(validateLocalDocument(f).path, f);
      }
      const directory = path.join(dir, 'folder.md');
      fs.mkdirSync(directory);
      assert.equal((await add(directory)).body.code, 'not_regular_file');
      assert.equal((await add(path.join(dir, 'missing.md'))).body.code, 'file_not_found');
      assert.equal((await add('relative.md')).body.code, 'path_not_absolute');
      assert.deepEqual((await add('/example.txt')).body.params, { ext: '.txt' });
      assert.equal((await add(md, 'bob')).body.code, 'folder_not_found');
      const a = await h.browser('alice'),
        b = await h.browser('bob'),
        other = await h.browser('alice');
      const action = (ws: typeof a, file: string, body: object) =>
        ws.req('doc_annotation', { machineId: 'workbox', path: file, ...body }, ['doc_annotation_result']);
      // 批注跟着文档的访问权：bob 既没把它挂进自己的文件夹、也看不到 alice 在这个项目里的会话，订阅不了
      assert.equal((await action(b, md, { action: 'subscribe' })).code, 'annotation_forbidden');
      // alice 把会话共享给 bob 之后，bob 能看、能参与同一份讨论
      h.owners.addShare('workbox', 'review', 'bob');
      for (const ws of [a, b]) assert.deepEqual((await action(ws, md, { action: 'subscribe' })).threads, []);
      await action(other, html, { action: 'subscribe' });
      assert.equal(
        (await action(a, md, { action: 'create', quote: { start: 0 }, text: 'Please clarify' })).code,
        'annotation_invalid',
      );
      const quote = { exact: 'release checklist', prefix: 'the ', suffix: ' before', start: 21 };
      assert.ok((await action(a, md, { action: 'create', quote, text: 'Please clarify' })).ok);
      const pushed = await helper.waitFor(() => b.msgs.find((m) => m.type === 'doc_annotations'), 'shared update');
      const thread = pushed.threads[0],
        comment = thread.comments[0];
      assert.equal(
        other.msgs.some((m) => m.type === 'doc_annotations'),
        false,
      );
      assert.equal(
        (await action(b, md, { action: 'edit', threadId: thread.id, commentId: comment.id, text: 'x' })).code,
        'annotation_forbidden',
      );
      const args = ['--machine', 'workbox', '--path', md],
        id = ['--thread', thread.id];
      assert.equal((await call(['list', ...args])).threads[0].id, thread.id);
      await call(['reply', ...args, ...id, '-m', 'Updated the checklist']);
      const seen = await helper.waitFor(
        () => a.msgs.find((m) => m.type === 'doc_annotations' && m.threads[0].comments.length === 2),
        'CLI reply',
      );
      assert.deepEqual(seen.threads[0].comments[1].author, {
        kind: 'agent',
        username: 'alice',
        name: 'review',
        machineId: 'workbox',
        sessionId: 'review',
        agent: 'codex',
      });
      assert.equal((await call(['read', ...args, ...id])).threads[0].comments[1].text, 'Updated the checklist');
      assert.equal(
        (
          await action(a, md, {
            action: 'assign',
            threadId: thread.id,
            target: { machineId: 'workbox', sessionId: 'review' },
          })
        ).ok,
        true,
      );
      await call(['resolve', ...args, ...id]);
      assert.deepEqual((await call(['list', ...args])).threads, []);
      const saved = new AnnotationStore();
      saved.init(h.dataDir);
      assert.equal(saved.list('workbox', md)[0].resolved, true);
      const file = path.join(h.dataDir, 'doc-annotations.json');
      fs.renameSync(file, file + '.saved');
      fs.mkdirSync(file);
      const rejected = await action(a, md, { action: 'reply', threadId: thread.id, text: 'Cannot persist' });
      assert.equal(rejected.code, 'annotation_failed');
      assert.equal(h.relay.localDocs.store.list('workbox', md)[0].comments.length, 2);
      fs.rmdirSync(file);
      fs.renameSync(file + '.saved', file);
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      data.threads[0].comments[0].author.kind = 'invalid';
      fs.writeFileSync(file, JSON.stringify(data));
      assert.throws(() => new AnnotationStore().init(h.dataDir), /Invalid annotation author/);
      const tree = path.join(h.dataDir, folders.FILE_NAME),
        old = JSON.parse(fs.readFileSync(tree, 'utf8'));
      old.version = 4;
      old.folders[0].panel.documents = [
        { id: 'doc', name: 'Saved link', url: 'https://workbox.feishu.cn/docx/ABC', documentId: 'ABC' },
      ];
      fs.writeFileSync(tree, JSON.stringify(old));
      folders.init(h.dataDir);
      const migrated = JSON.parse(fs.readFileSync(tree, 'utf8'));
      assert.equal(migrated.version, 6);
      assert.deepEqual(migrated.folders[0].panel.documents, [{ ...old.folders[0].panel.documents[0], kind: 'feishu' }]);
      await t.test('dotted paths share browser subscriptions, CLI replies and migrated threads', async () => {
        const alias = md.replace('/review.md', '/./review.md');
        const first = await action(a, alias, { action: 'subscribe' });
        assert.equal(first.threads[0]?.id, thread.id);
        const count = a.msgs.length;
        await call(['reply', ...args, ...id, '-m', 'Alias update']);
        for (const file of [md, alias]) {
          await helper.waitFor(() => a.msgs.slice(count).find(m => m.type === 'doc_annotations' && m.path === file), file);
        }
        assert.ok((await action(a, alias, { action: 'reply', threadId: thread.id, text: 'Browser reply' })).ok);
        assert.equal((await call(['read', ...args, ...id])).threads[0].comments.at(-1).text, 'Browser reply');
        const legacy = JSON.parse(fs.readFileSync(file, 'utf8'));
        legacy.version = 1;
        legacy.threads[0].path = alias;
        fs.writeFileSync(file, JSON.stringify(legacy));
        saved.init(h.dataDir);
        assert.equal(saved.list('workbox', md)[0].id, thread.id);
        assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).threads[0].path, md);
      });
      await t.test('assigned multibyte annotation reaches the private agent pane intact', async () => {
        const discussion = '审阅意见📄'.repeat(1100);
        await action(a, md, { action: 'create', quote, text: discussion });
        const threads = (await action(a, md, { action: 'subscribe' })).threads;
        const assigned = await action(a, md, { action: 'assign', threadId: threads.at(-1).id, target: { machineId: 'workbox', sessionId: 'review' } });
        assert.equal(assigned.ok, true);
        const prompts = path.join(dir, 'prompts');
        await helper.waitFor(() => fs.existsSync(prompts) && fs.readFileSync(prompts, 'utf8').includes(discussion), 'complete multibyte annotation in pane', 10000);
      });
    } finally {
      await d.close();
    }
  },
);

test('localDocs.agent reply/resolve survives caller session exit or caller machine disconnect while checking document', async (t) => {
  const h = await helper.startTaskRelay({ users: [['alice2', 'demo-password']], machines: ['workbox', 'laptop-a'] });
  t.after(() => h.stop());
  h.relay.localDocs.store.init(h.dataDir);
  const docPath = '/workspace/notes.md';
  h.owners.setOwner('laptop-a', 'review', 'alice2');
  // 文档在 alice2 自己的会话目录里（批注按文档的访问权判）
  h.owners.setOwner('workbox', 'notes', 'alice2');
  const caps = { capabilities: ['messaging/1', 'tasks/1', 'stats/1', 'local-docs/1'] };
  const docMachine = await h.machine('workbox', [helper.S('notes', { cwd: '/workspace' })], caps);
  const callerMachine = await h.machine('laptop-a', [helper.S('review', { agent: 'codex' })], caps);
  const alice = await h.browser('alice2');

  // 先创建一条批注并让 alice 订阅
  const autoRespond = (raw: Buffer) => {
    const m = JSON.parse(raw.toString());
    if (m.type === 'local_doc_check') docMachine.send(JSON.stringify({ type: 'local_doc_checked', requestId: m.requestId, path: m.path }));
  };
  docMachine.on('message', autoRespond);
  const sub = await alice.req('doc_annotation', { machineId: 'workbox', path: docPath, action: 'subscribe' }, ['doc_annotation_result']);
  assert.deepEqual(sub.threads, []);
  const created = await alice.req('doc_annotation', {
    machineId: 'workbox', path: docPath, action: 'create',
    quote: { exact: 'checklist', prefix: 'the ', suffix: ' now', start: 4 }, text: 'Please check',
  }, ['doc_annotation_result']);
  assert.equal(created.ok, true);
  const threadId = h.relay.localDocs.store.list('workbox', docPath)[0].id;
  docMachine.off('message', autoRespond);

  // 场景 1：等待目标机 local_doc_checked 期间，调用方会话从 sessions 中退出
  const checksBefore1 = docMachine.msgs.filter((m: any) => m.type === 'local_doc_check').length;
  const replyPromise = callerMachine.call('review', 'agent_annotation', {
    documentMachine: 'workbox', path: docPath, action: 'reply', threadId, text: 'reply while exiting',
  });
  const check1 = await helper.waitFor(
    () => docMachine.msgs.filter((m: any) => m.type === 'local_doc_check')[checksBefore1],
    'first local_doc_check',
  );
  await callerMachine.sessions([]);
  docMachine.send(JSON.stringify({ type: 'local_doc_checked', requestId: check1.requestId, path: docPath }));
  const replyRes = await replyPromise;
  assert.equal(replyRes.error, undefined);
  assert.equal(replyRes.result.threads[0].comments.at(-1).text, 'reply while exiting');
  assert.equal(replyRes.result.threads[0].comments.at(-1).author.agent, 'codex');

  // 场景 2：local_doc_checked 刚放行、await 续体尚未执行前，调用方机器刚好断线离场
  await callerMachine.sessions([helper.S('review', { agent: 'codex' })]);
  const checksBefore2 = docMachine.msgs.filter((m: any) => m.type === 'local_doc_check').length;
  const pushCount = alice.msgs.filter((m: any) => m.type === 'doc_annotations').length;
  callerMachine.send(JSON.stringify({
    type: 'agent_annotation', requestId: 'resolve-during-drop', fromSessionId: 'review',
    documentMachine: 'workbox', path: docPath, action: 'resolve', threadId,
  }));
  const check2 = await helper.waitFor(
    () => docMachine.msgs.filter((m: any) => m.type === 'local_doc_check')[checksBefore2],
    'second local_doc_check',
  );
  // 同一个事件循环 tick 内：目标机回执先 resolve，紧接着调用方机器条目被移除，续体恢复时 machines.get(machineId) 为 undefined
  h.relay.localDocs.machine('workbox', { type: 'local_doc_checked', requestId: check2.requestId, path: docPath });
  h.relay.machines.delete('laptop-a');
  h.relay.localDocs.closed('laptop-a');
  const pushed = await helper.waitFor(
    () => alice.msgs.filter((m: any) => m.type === 'doc_annotations')[pushCount],
    'resolve update pushed to browser',
  );
  assert.equal(pushed.threads[0].resolved, true);
});

test('批注跟着文档的访问权：看不到会话的人订阅不到线程、回复 / 解决被拒；共享后能参与，取消共享后不再推送', async (t) => {
  const h = await helper.startTaskRelay({ users: [['kai', 'demo-password', 'admin'], ['bob2', 'demo-password'], ['carol', 'demo-password']], machines: ['workbox'] });
  t.after(() => h.stop());
  h.relay.localDocs.store.init(h.dataDir);
  const docPath = '/srv/proj/plan.md';
  h.owners.setOwner('workbox', 'proj', 'carol');
  // 会话开在仓库的子目录里，文档在仓库根：按会话所在 git 工作区（daemon 报的 git.root / repoRoot）放行
  const git = { root: '/srv/proj', repoRoot: '/srv/proj', repoName: 'proj', branch: 'main', head: 'abc123', linked: false, worktree: null };
  const docMachine = await h.machine('workbox', [helper.S('proj', { cwd: '/srv/proj/pkg', git })], { capabilities: ['messaging/1', 'tasks/1', 'stats/1', 'local-docs/1'] });
  // 扮演开发机的文件检查：文件在、可读
  docMachine.on('message', (raw: Buffer) => {
    const m = JSON.parse(raw.toString());
    if (m.type === 'local_doc_check') docMachine.send(JSON.stringify({ type: 'local_doc_checked', requestId: m.requestId, path: m.path, real: m.path }));
  });
  const [admin, bob, carol] = [await h.browser('kai'), await h.browser('bob2'), await h.browser('carol')];
  const act = (ws: typeof admin, body: object) => ws.req('doc_annotation', { machineId: 'workbox', path: docPath, ...body }, ['doc_annotation_result']);
  const quote = { exact: 'rollout plan', prefix: 'the ', suffix: ' now', start: 4 };

  assert.ok((await act(admin, { action: 'create', quote, text: 'Admin note' })).ok);
  const threadId = h.relay.localDocs.store.list('workbox', docPath)[0]!.id;

  const denied = await act(bob, { action: 'subscribe' });
  assert.equal(denied.code, 'annotation_forbidden');
  assert.equal(denied.threads, undefined, '拿不到线程');
  for (const body of [{ action: 'reply', threadId, text: 'sneaky' }, { action: 'resolve', threadId }, { action: 'create', quote, text: 'x' }]) {
    assert.equal((await act(bob, body)).code, 'annotation_forbidden', JSON.stringify(body));
  }
  assert.equal(h.relay.localDocs.store.list('workbox', docPath)[0]!.comments.length, 1, 'bob 的回复没写进去');
  assert.equal(h.relay.localDocs.store.list('workbox', docPath)[0]!.resolved, false);

  // 会话主人：能看
  assert.equal((await act(carol, { action: 'subscribe' })).threads[0].id, threadId);
  // 共享给 bob2：能看、能回复，更新推给他
  h.owners.addShare('workbox', 'proj', 'bob2');
  assert.equal((await act(bob, { action: 'subscribe' })).threads[0].id, threadId);
  assert.ok((await act(bob, { action: 'reply', threadId, text: 'Looks good' })).ok);

  // 取消共享：bob2 的订阅不再收到推送，回复被拒；carol 照常收到
  h.owners.removeShare('workbox', 'proj', 'bob2');
  const pushesBefore = bob.msgs.filter((m: any) => m.type === 'doc_annotations').length;
  assert.equal((await act(bob, { action: 'reply', threadId, text: 'after unshare' })).code, 'annotation_forbidden');
  const carolBefore = carol.msgs.filter((m: any) => m.type === 'doc_annotations').length;
  assert.ok((await act(admin, { action: 'reply', threadId, text: 'Admin follow-up' })).ok);
  await helper.waitFor(() => carol.msgs.filter((m: any) => m.type === 'doc_annotations').length > carolBefore, 'carol 收到推送');
  await new Promise(r => setTimeout(r, 100));
  assert.equal(bob.msgs.filter((m: any) => m.type === 'doc_annotations').length, pushesBefore, '取消共享后不再推给 bob');
});

test('同一个浏览器里两个视图看同一篇文档：后一个订阅没核对成，前一个照样收到推送；退订和没有权限仍然作数', async (t) => {
  const h = await helper.startTaskRelay({ users: [['bob3', 'demo-password', 'admin'], ['alice3', 'demo-password']], machines: ['workbox'] });
  t.after(() => h.stop());
  h.relay.localDocs.store.init(h.dataDir);
  const docPath = '/srv/proj/plan.md';
  h.owners.setOwner('workbox', 'proj', 'bob3');
  h.owners.addShare('workbox', 'proj', 'alice3');
  const machine = await h.machine('workbox', [helper.S('proj', { cwd: '/srv/proj' })], { capabilities: ['local-docs/1'] });
  // 扮演开发机的文件检查。hold：先不回，由用例决定怎么回
  let hold = false;
  const held: string[] = [];
  const answer = (requestId: string, fields: object = { path: docPath, real: docPath }) => machine.send(JSON.stringify({ type: 'local_doc_checked', requestId, ...fields }));
  machine.on('message', (raw: Buffer) => {
    const m = JSON.parse(raw.toString());
    if (m.type !== 'local_doc_check') return;
    if (hold) held.push(m.requestId);
    else answer(m.requestId);
  });
  const alice3 = await h.browser('alice3');
  const act = (ws: typeof alice3, body: object) => ws.req('doc_annotation', { machineId: 'workbox', path: docPath, ...body }, ['doc_annotation_result']);
  const pushes = () => alice3.msgs.filter((m: any) => m.type === 'doc_annotations').length;
  let notes = 0;
  const write = () => h.relay.localDocs.store.change('workbox', docPath, { kind: 'human', username: 'bob3', name: 'bob3', machineId: '', sessionId: '', agent: '' },
    { action: 'create', quote: { exact: 'plan', prefix: '', suffix: '', start: 0 }, text: `note ${++notes}` });
  /** 写一条批注推出去；回来时 alice3 若订阅着，已经收到。 */
  const receives = async () => {
    const before = pushes();
    write();
    h.relay.localDocs.push('workbox', docPath);
    // 同一条连接上消息按顺序到：这条回话到了，前面的推送也到了
    await alice3.req('doc_annotation', { machineId: 'workbox', path: '/srv/proj/other.md', action: 'unsubscribe' }, ['doc_annotation_result']);
    return pushes() > before;
  };
  const again = () => act(alice3, { action: 'subscribe' });

  await act(alice3, { action: 'subscribe' });
  assert.equal(await receives(), true);
  hold = true;
  let second = again();
  await helper.waitFor(() => held.length === 1, 'second check');
  assert.equal(await receives(), true, '核对期间照样推');
  answer(held[0]!, { error: 'offline', code: 'annotation_offline' });
  assert.equal((await second).code, 'annotation_offline');
  assert.equal(await receives(), true, '没核对成也不掐断前一个');

  second = again();
  await helper.waitFor(() => held.length === 2, 'third check');
  await act(alice3, { action: 'unsubscribe' });
  answer(held[1]!);
  await second;
  assert.equal(await receives(), false, '核对期间退订了，不再登记回去');

  // 两个一起订阅，先回来的失败、后回来的成功：算订阅上了
  const both = [again(), again()];
  await helper.waitFor(() => held.length === 4, 'both checks');
  answer(held[2]!, { error: 'offline', code: 'annotation_offline' });
  await helper.waitFor(() => h.relay.localDocs.pending.size === 1, 'first of the two failed');
  answer(held[3]!);
  await Promise.all(both);
  assert.equal(await receives(), true);

  hold = false;
  h.owners.removeShare('workbox', 'proj', 'alice3');
  assert.equal((await act(alice3, { action: 'subscribe' })).code, 'annotation_forbidden');
  h.owners.addShare('workbox', 'proj', 'alice3');
  assert.equal(await receives(), false, '没有权限的那次把订阅去掉了');
});

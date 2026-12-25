import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type net from 'node:net';
import { startAnnotationDemo } from './helpers/annotation-demo.mts';
import helper from '../packages/server/tests/helpers/task-relay.js';
import type messageStore from '../packages/server/session-messages.js';

test('annotation CLI and terminal delivery', { timeout: 90000 }, async (t) => {
  const demo = await startAnnotationDemo();
  t.after(() => demo.close());
  const { h, md, call } = demo;
  const browser = await h.browser('alice');
  const machineId = 'workbox';
  const sessionId = 'review';
  const args = ['--machine', machineId, '--path', md];
  const action = (body: object) =>
    browser.req('doc_annotation', { machineId, path: md, ...body }, ['doc_annotation_result']);
  async function thread(text: string) {
    const quote = { exact: 'release checklist', start: 21, prefix: '', suffix: '' };
    assert.equal((await action({ action: 'create', quote, text })).ok, true);
    const result = await call(['list', ...args]);
    return result.threads.find((row: any) => row.comments[0].text === text).id;
  }

  await t.test('CLI waits for the document check before reporting a reply', async () => {
    const id = await thread('Check the slow document');
    const ws = h.relay.machines.get(machineId)!.ws;
    const pause = (data: Buffer) => {
      if (JSON.parse(data.toString()).type === 'agent_annotation') {
        ws.off('message', pause);
        ws.pause();
        setTimeout(() => ws.resume(), 11000);
      }
    };
    ws.on('message', pause);
    const result = await call(['reply', ...args, '--thread', id, '-m', 'Verified']);
    assert.equal(result.threads.find((row: any) => row.id === id).comments[1].text, 'Verified');
  });

  const rename = async (from: string, to: string) => {
    browser.send(JSON.stringify({ type: 'rename_session', machineId, sessionId: from, newName: to }));
    await helper.waitFor(() => h.relay.machines.get(machineId)!.sessions.some((s: any) => s.sessionId === to), `session ${to}`);
  };

  await t.test('retrying an annotation reply after a lost result appends one comment, also when the session was renamed', async () => {
    const id = await thread('Retry a write');
    const command = ['reply', ...args, '--thread', id, '-m', 'Verified'];
    const first = demo.launch(command);
    const ws = h.relay.machines.get(machineId)!.ws;
    const pause = (data: Buffer) => {
      if (JSON.parse(data.toString()).type === 'agent_annotation') {
        ws.off('message', pause);
        first.child.kill('SIGSTOP');
      }
    };
    ws.on('message', pause);
    try {
      await helper.waitFor(() => h.relay.localDocs.store.list(machineId, md).find(row => row.id === id)?.comments.length === 2, 'reply committed');
    } finally {
      ws.off('message', pause);
      first.child.kill('SIGKILL');
      await assert.rejects(first.result);
    }
    // The process that now owns a saved PID need not be the writer. Retain the
    // original operation and writer birth time but point it at this live test PID.
    const pending = path.join(demo.dir, 'alice', '.hare', 'pending-annotation-replies');
    const [name] = fs.readdirSync(pending);
    const parts = name.split('.');
    parts[2] = String(process.pid);
    fs.renameSync(path.join(pending, name), path.join(pending, parts.join('.')));
    await rename(sessionId, 'review-2');
    const result = await call(command);
    assert.equal(result.threads.find((row: any) => row.id === id).comments.length, 2);
    await rename('review-2', sessionId);
    const next = await call(command);
    assert.equal(next.threads.find((row: any) => row.id === id).comments.length, 3);
    await Promise.all([call(command), call(command)]);
    const afterBoth = await call(['read', ...args, '--thread', id]);
    assert.equal(afterBoth.threads[0].comments.length, 5);
  });

  await t.test('CLI sends the entire annotation over the local socket', async () => {
    const id = await thread('Check the whole comment');
    const text = 'a'.repeat(66 * 1024);
    const result = await call(['reply', ...args, '--thread', id, '-m', text]);
    assert.equal(result.threads.find((row: any) => row.id === id).comments[1].text, text);
  });

  await t.test('a cancelled document check cannot commit its reply', async () => {
    const id = await thread('Cancel the pending reply');
    const ws = h.relay.machines.get(machineId)!.ws;
    const transport = (ws as unknown as { _socket: net.Socket })._socket;
    const first = demo.launch(['reply', ...args, '--thread', id, '-m', 'Cancelled']);
    const stopped = assert.rejects(first.result);
    let cancelled = false;
    const observe = (data: Buffer) => {
      const msg = JSON.parse(data.toString());
      if (msg.type === 'agent_annotation') {
        // Hold outgoing frames before the relay sends local_doc_check. Incoming cancellation
        // remains readable and the real daemon will perform the file check after uncork().
        transport.cork();
        first.child.kill('SIGTERM');
      }
      if (msg.type === 'agent_cancel') cancelled = true;
    };
    ws.prependListener('message', observe);
    try {
      await stopped;
      await helper.waitFor(() => cancelled, 'caller cancellation');
    } finally {
      ws.off('message', observe);
      transport.uncork();
    }
    const result = await call(['read', ...args, '--thread', id]);
    assert.equal(result.threads[0].comments.length, 1);
  });

  const messages = h.relay._agents.store as ReturnType<typeof messageStore.createMessageStore>;
  await t.test('rejected delivery fields finish the message on the relay', async () => {
    const message = h.relay._agents.createUserMessage({
      fromUser: 'alice', principal: 'alice', to: { machineId, sessionId }, text: 'Review',
      questionId: undefined,
    });
    h.relay._toMachine(machineId, {
      type: 'msg_deliver', messageId: message.id, sessionId, text: 'x'.repeat(8001),
    });
    await helper.waitFor(() => message.status === 'undeliverable', 'failed delivery receipt');
    assert.equal(message.reason, 'delivery_failed');
  });
  await t.test('a Chinese annotation assignment reaches its terminal', async () => {
    const text = '中'.repeat(6000);
    const id = await thread(text);
    assert.equal((await action({ action: 'assign', threadId: id, target: { machineId, sessionId } })).ok, true);
    const message = messages.to(machineId, sessionId).find((m: any) => m.text.includes(text));
    await helper.waitFor(() => message.status === 'delivered', 'Chinese assignment delivered', 5000);
  });

  await t.test('renaming the target preserves a delivery queued during human input', async () => {
    const text = 'Review after typing';
    const id = await thread(text);
    browser.send(JSON.stringify({ type: 'terminal_input', machineId, sessionId, data: Buffer.from(' ').toString('base64') }));
    assert.equal((await action({ action: 'assign', threadId: id, target: { machineId, sessionId } })).ok, true);
    const message = messages.to(machineId, sessionId).find((m: any) => m.text.includes(text));
    await helper.waitFor(() => message.reason === 'human_typing', 'input deferred');
    const newName = 'review-renamed';
    browser.send(JSON.stringify({ type: 'rename_session', machineId, sessionId, newName }));
    await helper.waitFor(() => message.to.sessionId === newName, 'renamed');
    await helper.waitFor(() => ['delivered', 'undeliverable'].includes(message.status), 'final receipt', 18000);
    assert.equal(message.status, 'delivered', message.reason);
  });
});

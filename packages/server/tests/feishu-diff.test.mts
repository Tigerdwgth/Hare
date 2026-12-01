import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sequenceDiff, assertBlockUnchanged, blockContent, insertionDescendants, updateBlocks } from '../feishu-diff.mts';
import { RateLimited, uploadSequence, documentEdits } from '../feishu-document.mts';
import { FeishuApi, type Block } from '../feishu-api.mts';
import { blocksToMarkdown } from '../feishu-blocks.mts';
import { textBlock } from './helpers/feishu-block-fixtures.mts';
import { isDeepStrictEqual } from 'node:util';
import { once } from 'node:events';
import { startTaskRelay } from './helpers/task-relay.js';
const noCloudAccess = async (): Promise<never> => { throw new Error('Unexpected cloud request or file read'); };
const api = new FeishuApi('feishu', noCloudAccess);

test('a relay WebSocket heartbeat stays responsive during a 600-paragraph comparison', async t => {
  const h = await startTaskRelay({ users: [['alice', 'test-password']], machines: [] });
  t.after(() => h.stop());
  const browser = await h.browser('alice');
  const paragraphs = Array.from({ length: 600 }, (_, i) => textBlock('p-' + i, 2, 'text', 'Paragraph ' + i));
  const root = { block_id: 'doc', block_type: 1, children: paragraphs.map(block => block.block_id) };
  const desired = paragraphs.map((block, i) => ({ ...block, block_id: 'converted-' + i }));
  const pong = once(browser, 'pong'), start = performance.now();
  browser.ping();
  await Promise.all([
    updateBlocks(api, 'doc', [root, ...paragraphs], { first_level_block_ids: desired.map(b => b.block_id), blocks: desired },
      1, noCloudAccess, documentEdits(api, 'doc')),
    pong.then(() => {
      const elapsed = Math.round(performance.now() - start);
      t.diagnostic('WebSocket heartbeat: ' + elapsed + ' ms');
      assert.ok(elapsed < 500, 'Heartbeat latency: ' + elapsed + ' ms');
    }),
  ]);
});

test('Markdown omits embedded resources and a push retains their existing block IDs', async () => {
  const resources = [18, 30, 43].map(type => ({ block_type: type, block_id: 'resource-' + type }));
  const line = textBlock('line', 2, 'text', 'Existing');
  const root = { block_id: 'doc', block_type: 1, children: [resources[0].block_id, line.block_id, ...resources.slice(1).map(b => b.block_id)] };
  const baseline = [root, line, ...resources];
  assert.equal(blocksToMarkdown(baseline, 'doc', new Map()).trim(), 'Existing');
  const converted = { first_level_block_ids: ['line'], blocks: [line] };
  assert.equal(await updateBlocks(api, 'doc', baseline, converted, 3, noCloudAccess, documentEdits(api, 'doc')), 3);
});

test('removing a parent containing an unrepresentable resource reports the resource before any edit', async () => {
  const baseline: Block[] = [
    { block_id: 'doc', block_type: 1, children: ['parent'] },
    { ...textBlock('parent', 12, 'bullet', 'Bullet'), children: ['board'] },
    { block_type: 43, block_id: 'board', board: {} },
  ];
  const converted = { first_level_block_ids: ['new'], blocks: [textBlock('new', 2, 'text', 'Replacement')] };
  await assert.rejects(updateBlocks(api, 'doc', baseline, converted, 3, noCloudAccess, documentEdits(api, 'doc')),
    { code: 'sync_block_unsupported', params: { type: 43 } });
});
test('file and iframe captions roundtrip without replacing their cloud blocks', async () => {
  const url = 'https://relay.example.com/guide', encoded = encodeURIComponent(url);
  const file: Block = { block_id: 'attachment', block_type: 23, file: { name: 'report.pdf', token: 'attachment' } };
  const iframe: Block = { block_id: 'embed', block_type: 26, iframe: { component: { url: encoded } } };
  const labels = [textBlock('caption', 2, 'text', '[report.pdf]'), {
    block_id: 'link', block_type: 2, text: { elements: [{ text_run: { content: url, text_element_style: { link: { url: encoded } } } }] },
  }];
  for (const [i, resource] of [file, iframe].entries()) {
    const root = { block_id: 'doc', block_type: 1, children: [resource.block_id] };
    const label = labels[i], baseline = [root, resource];
    assert.equal(blocksToMarkdown(baseline, 'doc', new Map()), blocksToMarkdown([label], label.block_id, new Map()));
    assert.equal(await updateBlocks(api, 'doc', baseline, { first_level_block_ids: [label.block_id], blocks: [label] },
      3, noCloudAccess, documentEdits(api, 'doc')), 3);
    await assert.rejects(updateBlocks(api, 'doc', baseline, { first_level_block_ids: [], blocks: [] },
      3, noCloudAccess, documentEdits(api, 'doc')), { code: 'sync_block_unsupported', params: { type: resource.block_type } });
  }
});
test('standard sequence diff retains equal blocks and identifies only changed/inserted/deleted blocks', async () => {
  const before = ['a', 'b', 'c'].map((s, i) => textBlock(String(i), 2, 'text', s));
  const after = ['a', 'edited b', 'c', 'new'].map((s, i) => textBlock('new' + i, 2, 'text', s));
  assert.deepEqual(await sequenceDiff(before, after, (a,b) => isDeepStrictEqual(blockContent(a), blockContent(b)), (a,b) => a.block_type === b.block_type), [
    { kind: 'equal', before: 0, after: 0 }, { kind: 'replace', before: 1, after: 1 }, { kind: 'equal', before: 2, after: 2 }, { kind: 'insert', after: 3 },
  ]);
  assert.deepEqual(await sequenceDiff(['a','b','c'], ['a','c'], (a,b) => a===b, () => true), [{kind:'equal',before:0,after:0},{kind:'delete',before:1},{kind:'equal',before:2,after:1}]);
});
test('target block precondition rejects changed text and changed children before destructive requests', () => {
  const original = textBlock('same-id', 2, 'text', 'baseline');
  assertBlockUnchanged(original, structuredClone(original));
  assert.throws(() => assertBlockUnchanged(original, textBlock('same-id', 2, 'text', 'collaborator')), /sync_remote_changed/);
  assert.throws(() => assertBlockUnchanged({...original,children:['a']}, {...original,children:['a','b']}), /sync_remote_changed/);
});
test('table cell order and protected descendants are checked when cells are stored on the table', async () => {
  const table = { block_id: 'table', block_type: 31, table: { property: { row_size: 1, column_size: 1 }, cells: ['cell'] } };
  assert.throws(() => assertBlockUnchanged(table, { ...table, table: { ...table.table, cells: ['moved'] } }), { code: 'sync_remote_changed' });
  const root = { block_id: 'doc', block_type: 1, children: ['table'] };
  const cell = { block_id: 'cell', block_type: 32, children: ['attachment'], table_cell: {} };
  const file = { block_id: 'attachment', block_type: 23, file: { name: 'notes.pdf' } };
  await assert.rejects(updateBlocks(api, 'doc', [root, table, cell, file],
    { first_level_block_ids: ['table'], blocks: [table, { ...cell, children: [] }] }, 1, noCloudAccess, documentEdits(api, 'doc')),
    { code: 'sync_block_unsupported', params: { type: 23 } });
});
test('table inserts link every converted table cell and its text in the descendant request', () => {
  const table = { block_id: 'table', block_type: 31, table: { property: { row_size: 1, column_size: 1 }, cells: ['cell'] } };
  const cell = { block_id: 'cell', block_type: 32, children: ['text'], table_cell: {} };
  const text = textBlock('text', 2, 'text', 'Heading');
  const blocks: Block[] = [table, cell, text];
  const [insert, ...descendants] = insertionDescendants(table, new Map(blocks.map(b => [b.block_id, b])));
  assert.deepEqual(insert.children, ['cell']);
  assert.equal(Object.hasOwn(insert.table!, 'cells'), false);
  assert.deepEqual(descendants, [cell, text]);
});
test('upload throttling retries the same stage with Retry-After and exponential backoff, without revision increments', () => {
  const stage = uploadSequence();
  assert.deepEqual(stage.next().value, {kind:'upload'});
  assert.deepEqual(stage.next(new RateLimited(2500)).value, {kind:'backoff',milliseconds:2500});
  assert.deepEqual(stage.next().value, {kind:'upload'});
  assert.deepEqual(stage.next(new RateLimited(0)).value, {kind:'backoff',milliseconds:2000});
  assert.deepEqual(stage.next().value, {kind:'upload'});
  assert.equal(stage.next().done, true);
});

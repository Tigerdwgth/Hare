import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sequenceDiff, assertBlockUnchanged, blockContent } from '../feishu-diff.mts';
import { RateLimited, uploadSequence } from '../feishu-document.mts';
import { textBlock } from './helpers/feishu-block-fixtures.mts';
import { isDeepStrictEqual } from 'node:util';
test('standard sequence diff retains equal blocks and identifies only changed/inserted/deleted blocks', () => {
  const before = ['a', 'b', 'c'].map((s, i) => textBlock(String(i), 2, 'text', s));
  const after = ['a', 'edited b', 'c', 'new'].map((s, i) => textBlock('new' + i, 2, 'text', s));
  assert.deepEqual(sequenceDiff(before, after, (a,b) => isDeepStrictEqual(blockContent(a), blockContent(b)), (a,b) => a.block_type === b.block_type), [
    { kind: 'equal', before: 0, after: 0 }, { kind: 'replace', before: 1, after: 1 }, { kind: 'equal', before: 2, after: 2 }, { kind: 'insert', after: 3 },
  ]);
  assert.deepEqual(sequenceDiff(['a','b','c'], ['a','c'], (a,b) => a===b, () => true), [{kind:'equal',before:0,after:0},{kind:'delete',before:1},{kind:'equal',before:2,after:1}]);
});
test('target block precondition rejects changed text and changed children before destructive requests', () => {
  const original = textBlock('same-id', 2, 'text', 'baseline');
  assertBlockUnchanged(original, structuredClone(original));
  assert.throws(() => assertBlockUnchanged(original, textBlock('same-id', 2, 'text', 'collaborator')), /sync_remote_changed/);
  assert.throws(() => assertBlockUnchanged({...original,children:['a']}, {...original,children:['a','b']}), /sync_remote_changed/);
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

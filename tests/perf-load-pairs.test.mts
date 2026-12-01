import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pairedTiming } from '../website/tools/perf/paired-times.mts';

test('paired median uses each round and the exact two-sided sign interval', () => {
  const a = [100, 2, 200, 3, 300, 18, 400, 4, 500, 5, 600, 6];
  const b = a.map((x, i) => x + i);
  const result = pairedTiming(a, b, 5);
  assert.equal(result.medianDeltaMs, 5.5);
  assert.notEqual(result.candidateMedianMs - result.baselineMedianMs, result.medianDeltaMs);
  assert.deepEqual(result.ci95Ms, [2, 9]);
  assert.equal(result.status, 'inconclusive');
});

test('paired regression requires the lower confidence bound to exceed the threshold', () => {
  const a = [1, 20, 3, 40, 5, 60];
  assert.equal(pairedTiming(a, a.map(x => x + 6), 5).status, 'regression');
  assert.equal(pairedTiming(a, a.map(x => x + 5), 5).status, 'within-threshold');
  assert.deepEqual(pairedTiming(a, a, 5).ci95Ms, [0, 0]);
  assert.throws(() => pairedTiming(a.slice(1), a.slice(1), 5), /six pairs/);
});

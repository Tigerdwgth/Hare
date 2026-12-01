// node website/tools/perf/runtime.mts --candidate <dist> [--baseline <dist>] [--check]
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

const { values } = parseArgs({ options: {
  candidate: { type: 'string', default: 'packages/server/frontend/dist' },
  baseline: { type: 'string' }, output: { type: 'string' }, screenshots: { type: 'string' }, input: { type: 'string' },
  check: { type: 'boolean', default: false },
  'counts-only': { type: 'boolean' }, 'stream-only': { type: 'boolean' }, pairs: { type: 'string' },
} });
type Metrics = Record<string, number>;
const pairs = Number(values.pairs ?? (values['counts-only'] ? 1 : 3));
assert.ok(Number.isSafeInteger(pairs) && pairs > 0, 'Expected a positive integer pair count');
assert.ok(!(values['counts-only'] && values['stream-only']), 'Choose one workload');
assert.ok(!(values.check && values['stream-only']), 'Stream timings are local comparisons only');
function median(values: number[]) {
  const ordered = values.sort((a, b) => a - b);
  return (ordered[Math.floor((ordered.length - 1) / 2)] + ordered[Math.floor(ordered.length / 2)]) / 2;
}
function collect() {
  const runs: Record<string, Metrics[]> = { candidate: [] };
  const variants = new Map([['candidate', path.resolve(values.candidate)]]);
  if (values.baseline) {
    runs.baseline = [];
    variants.set('baseline', path.resolve(values.baseline));
  }
  const order: string[] = [];
  for (let pair = 0; pair < pairs; pair++) {
    const names = [...variants.keys()];
    if (pair % 2 === 0) names.reverse();
    for (const variant of names) {
      order.push(variant);
      console.error('Pair ' + (pair + 1) + ' / ' + variant);
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-runtime-'));
      try {
        const output = path.join(tmp, 'sample.json');
        const args = [fileURLToPath(new URL('runtime-sample.mts', import.meta.url)), variants.get(variant)!, output];
        if (values['counts-only']) args.push('--counts-only');
        if (values['stream-only']) args.push('--stream-only');
        if (values.screenshots && pair === 0) {
          const dir = path.resolve(values.screenshots, variant);
          fs.mkdirSync(dir, { recursive: true });
          args.push(dir);
        }
        const child = spawnSync(process.execPath, args, {
          env: { ...process.env, TMPDIR: tmp, HOME: tmp, HARE_HOME: path.join(tmp, '.hare') },
          stdio: ['ignore', 2, 2],
        });
        if (child.error) throw child.error;
        assert.equal(child.status, 0, 'Sample failed: ' + variant + ' ' + (child.signal ?? ''));
        const sample: Metrics = JSON.parse(fs.readFileSync(output, 'utf8'));
        runs[variant].push(sample);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
  }
  return { runs, order };
}
const { runs, order }: { runs: Record<string, Metrics[]>; order: string[] } = values.input
  ? JSON.parse(fs.readFileSync(values.input, 'utf8')) : collect();
const medians: Record<string, Metrics> = {};
for (const [variant, samples] of Object.entries(runs)) {
  assert.ok(samples.length > 0, 'Missing runs for ' + variant);
  for (const sample of samples) {
    assert.deepEqual(Object.keys(sample).sort(), Object.keys(samples[0]).sort(), 'Metric names changed between samples');
    assert.ok(Object.values(sample).every(Number.isFinite), 'Expected finite samples');
  }
  medians[variant] = Object.fromEntries(Object.keys(samples[0]).map(key =>
    [key, median(samples.map(sample => sample[key]))]));
}
const pairedMedianDeltas: Metrics = {};
if (runs.baseline) {
  assert.equal(runs.candidate.length, runs.baseline.length, 'Incomplete pair');
  assert.deepEqual(Object.keys(medians.candidate).sort(), Object.keys(medians.baseline).sort());
  for (const metric of Object.keys(medians.candidate)) {
    pairedMedianDeltas[metric] = median(runs.candidate.map((sample, i) => sample[metric] - runs.baseline[i][metric]));
  }
}
const exceeded = [];
if (values.check) {
  const limits: Metrics = JSON.parse(fs.readFileSync(new URL('runtime-budgets.json', import.meta.url), 'utf8'));
  for (const [metric, limit] of Object.entries(limits)) {
    const value = medians.candidate[metric];
    if (!(value <= limit)) exceeded.push({ metric, value, limit });
  }
}
const json = JSON.stringify({ order, runs, medians, pairedMedianDeltas, exceeded }, null, 2);
if (values.output) fs.writeFileSync(values.output, json + '\n');
console.log(json);
if (exceeded.length) process.exitCode = 1;

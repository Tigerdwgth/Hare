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
} });
type Metrics = Record<string, number>;
function collect() {
  const runs: Record<string, Metrics[]> = { candidate: [] };
  const variants = new Map([['candidate', path.resolve(values.candidate)]]);
  if (values.baseline) {
    runs.baseline = [];
    variants.set('baseline', path.resolve(values.baseline));
  }
  const order: string[] = [];
  for (let pair = 0; pair < 3; pair++) {
    const names = [...variants.keys()];
    if (pair % 2 === 0) names.reverse();
    for (const variant of names) {
      order.push(variant);
      console.error('Pair ' + (pair + 1) + ' / ' + variant);
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-runtime-'));
      try {
        const output = path.join(tmp, 'sample.json');
        const args = [fileURLToPath(new URL('runtime-sample.mts', import.meta.url)), variants.get(variant)!, output];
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
  assert.equal(samples.length, 3, 'Expected three runs per build');
  for (const sample of samples) {
    assert.deepEqual(Object.keys(sample).sort(), Object.keys(samples[0]).sort(), 'Metric names changed between samples');
    assert.ok(Object.values(sample).every(Number.isFinite), 'Expected finite samples');
  }
  medians[variant] = Object.fromEntries(Object.keys(samples[0]).map(key =>
    [key, samples.map(sample => sample[key]).sort((a, b) => a - b)[1]]));
}
const exceeded = [];
if (values.check) {
  const limits: Metrics = JSON.parse(fs.readFileSync(new URL('runtime-budgets.json', import.meta.url), 'utf8'));
  for (const [metric, limit] of Object.entries(limits)) {
    const value = medians.candidate[metric];
    if (!(value <= limit)) exceeded.push({ metric, value, limit });
  }
  if (medians.baseline) {
    for (const metric of ['lightPaintMs', 'askPaintMs', 'unreadPaintMs']) {
      const value = medians.candidate[metric], baseline = medians.baseline[metric];
      if (value > baseline) exceeded.push({ metric, value, baseline });
    }
  }
}
const json = JSON.stringify({ order, runs, medians, exceeded }, null, 2);
if (values.output) fs.writeFileSync(values.output, json + '\n');
console.log(json);
if (exceeded.length) process.exitCode = 1;

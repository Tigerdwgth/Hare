// Local timing comparison. Run against fresh production builds of main and the
// candidate on the same machine. Each matched round reverses the previous order.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import cdp from '../demo-screenshots/cdp.js';
import { startLoadFixture } from './load-fixture.mts';
import { measurePage } from './load-page.mts';
import { median, pairedTiming, thresholdsMs } from './paired-times.mts';
import type { Device, NetworkProfile } from './load-page.mts';

const { values: args } = parseArgs({ options: {
  'candidate-root': { type: 'string', default: '.' }, 'candidate-dist': { type: 'string' },
  'baseline-root': { type: 'string' }, 'baseline-dist': { type: 'string' },
  rounds: { type: 'string', default: '24' }, output: { type: 'string' },
  network: { type: 'string', default: 'all' }, shots: { type: 'string' },
} });
const rounds = Number(args.rounds);
assert(Number.isSafeInteger(rounds) && rounds >= 6, 'Use at least six paired rounds for a 95% median interval');
assert(args['baseline-root'], 'Supply --baseline-root pointing to the main production checkout');
const profiles: NetworkProfile[] = ['unlimited', 'fast3g'];
const networks = profiles.filter(p => args.network === 'all' || args.network === p);
assert(networks.length, '--network must be unlimited, fast3g or all');

type Variant = 'baseline' | 'candidate';
type Revision = { variant: Variant; repoRoot: string; distDir: string };
const revisions: Revision[] = [];
for (const variant of ['baseline','candidate'] as const) {
  const root = args[`${variant}-root`];
  if (root) revisions.push({ variant, repoRoot: path.resolve(root),
    distDir: path.resolve(args[`${variant}-dist`] ?? path.join(root, 'packages/server/frontend/dist')) });
}
if (args.shots) await mkdir(args.shots, { recursive: true });

async function runPair(revision: Revision, device: Device, network: NetworkProfile, round: number) {
  const fixture = await startLoadFixture({ repoRoot: revision.repoRoot, distDir: revision.distDir });
  try {
    const browser = await cdp.launch();
    try {
      const pair = [];
      for (const cache of ['cold', 'warm'] as const) {
        const mobile = device === 'mobile';
        const page = await browser.newPage({ width: mobile ? 390 : 1440, height: mobile ? 844 : 900, scale: 1, mobile });
        try {
          const screenshot = args.shots && round === 1 && network === 'unlimited' && cache === 'cold'
            ? path.join(args.shots, `${revision.variant}-${device}.png`) : undefined;
          const sample = await measurePage(page, fixture, device, network, cache === 'warm', revision.variant === 'candidate', screenshot);
          pair.push({ round, variant: revision.variant, device, network, cache, ...sample });
        } finally { await page.close(); }
      }
      return pair;
    } finally { await browser.close(); }
  } finally { await fixture.close(); }
}

const samples: Awaited<ReturnType<typeof runPair>> = [];
for (let round = 1; round <= rounds; round++) {
  for (const device of ['desktop', 'mobile'] as const) {
    for (const network of networks) {
      for (const revision of round % 2 ? revisions : revisions.toReversed()) {
        console.error(`round ${round}/${rounds} ${device} ${network} ${revision.variant}`);
        samples.push(...await runPair(revision, device, network, round));
      }
    }
  }
}

const medians: Partial<Record<Variant, Record<string, number>>> = {};
for (const { variant } of revisions) {
  const groups = new Map<string, number[]>();
  for (const s of samples.filter(s => s.variant === variant)) {
    for (const [metric, n] of Object.entries(s.metrics)) {
      const key = [s.device, s.network, s.cache, metric].join('.');
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(n);
    }
  }
  medians[variant] = Object.fromEntries([...groups].map(([k, v]) => [k, median(v)]));
}
const timings: Record<string, ReturnType<typeof pairedTiming>> = {};
for (const device of ['desktop', 'mobile'] as const) {
  for (const network of networks) {
    for (const cache of ['cold', 'warm'] as const) {
      const group = samples.filter(s => s.device === device && s.network === network && s.cache === cache);
      // Both streams were appended in ascending round order even on B/A rounds.
      const baseline = group.filter(s => s.variant === 'baseline');
      const candidate = group.filter(s => s.variant === 'candidate');
      assert(baseline.length === rounds && candidate.length === rounds);
      assert(baseline.every((s, i) => s.round === i + 1 && s.round === candidate[i].round));
      for (const metric of Object.keys(thresholdsMs) as (keyof typeof thresholdsMs)[]) {
        timings[[device, network, cache, metric].join('.')] = pairedTiming(
          baseline.map(s => s.metrics[metric]), candidate.map(s => s.metrics[metric]), thresholdsMs[metric]);
      }
    }
  }
}
const regressions = Object.keys(timings).filter(k => timings[k].status === 'regression');
const json = JSON.stringify({ rounds, medians, timings, regressions, samples }, null, 2) + '\n';
if (args.output) await writeFile(args.output, json);
else process.stdout.write(json);
if (regressions.length) {
  console.error('Paired timing regressions:', regressions.join(', '));
  process.exitCode = 1;
}

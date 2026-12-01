// Measure production builds. With both revisions supplied, alternate A/B and
// B/A per round. Cold and warm use different tabs in the same Chrome profile.
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import cdp from '../demo-screenshots/cdp.js';
import { startLoadFixture } from './load-fixture.mts';
import { measurePage, median } from './load-page.mts';
import type { Device, NetworkProfile } from './load-page.mts';

const { values: args } = parseArgs({ options: {
  'candidate-root': { type: 'string', default: '.' }, 'candidate-dist': { type: 'string' },
  'baseline-root': { type: 'string' }, 'baseline-dist': { type: 'string' },
  rounds: { type: 'string', default: '3' }, output: { type: 'string' },
  budget: { type: 'string' }, shots: { type: 'string' },
} });
const rounds = Number(args.rounds);
assert(Number.isInteger(rounds) && rounds >= (args.budget ? 3 : 1), 'Budget checks require at least three rounds');
assert(!args['baseline-dist'] || args['baseline-root'], '--baseline-dist requires --baseline-root');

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
    for (const network of ['unlimited', 'fast3g'] as const) {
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
const exceeded = [];
if (args.budget) {
  const limits = JSON.parse(await readFile(args.budget, 'utf8')) as Record<string, number>;
  assert(Object.keys(limits).length, 'Empty budget');
  for (const [key, limit] of Object.entries(limits)) {
    const actual = medians.candidate![key];
    assert(Number.isFinite(actual) && Number.isFinite(limit), 'Unknown metric or invalid budget: ' + key);
    if (actual > limit) exceeded.push({ key, actual, limit });
  }
}
const json = JSON.stringify({ rounds, medians, exceeded, samples }, null, 2) + '\n';
if (args.output) await writeFile(args.output, json);
else process.stdout.write(json);
if (exceeded.length) {
  console.error(JSON.stringify(exceeded, null, 2));
  process.exitCode = 1;
}

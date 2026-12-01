import assert from 'node:assert/strict';

export const thresholdsMs = {
  fcpMs: 1000 / 60,
  lcpMs: 1000 / 60,
  interactiveMs: 1000 / 60,
  workingLightMs: 5,
  redLightMs: 5,
};

export function median(values: number[]) {
  assert(values.length && values.every(Number.isFinite));
  const sorted = values.toSorted((a, b) => a - b);
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
}

export function pairedTiming(baseline: number[], candidate: number[], thresholdMs: number) {
  const n = baseline.length;
  assert(n === candidate.length && n >= 6, 'A finite two-sided 95% median interval needs at least six pairs');
  const deltas = candidate.map((t, i) => t - baseline[i]);
  const sorted = deltas.toSorted((a, b) => a - b);
  // Exact paired sign interval. Relative binomial masses expanded from the mode
  // also work when 2^-n underflows. Ties can make coverage conservative.
  const masses = new Array<number>(n + 1);
  const mode = Math.floor(n / 2);
  masses[mode] = 1;
  for (let k = mode; k > 0; k--) masses[k - 1] = masses[k] * k / (n - k + 1);
  for (let k = mode; k < n; k++) masses[k + 1] = masses[k] * (n - k) / (k + 1);
  const tailLimit = 0.025 * masses.reduce((a, b) => a + b, 0);
  let tail = masses[0];
  let rank = 0;
  while (tail + masses[rank + 1] <= tailLimit) tail += masses[++rank];
  const lower = sorted[rank], upper = sorted[n - 1 - rank];
  const status = lower > thresholdMs ? 'regression' : upper <= thresholdMs ? 'within-threshold' : 'inconclusive';
  return { pairs: n, baselineMedianMs: median(baseline), candidateMedianMs: median(candidate),
    medianDeltaMs: median(deltas), ci95Ms: [lower, upper], thresholdMs, status, deltasMs: deltas };
}

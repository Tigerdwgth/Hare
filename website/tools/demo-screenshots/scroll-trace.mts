import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import type { launch } from './cdp.js';

type Page = Awaited<ReturnType<Awaited<ReturnType<typeof launch>>['newPage']>>;
export type TraceEvent = {
  name: string; pid: number; tid: number; ph: string; ts: number; dur?: number;
  id?: string; id2?: { local: string }; args: Record<string, any>;
};
type Cost = 'scripting' | 'style' | 'layout' | 'paint';
type Band = { start: number; end: number; cost: Cost };
const costs: Cost[] = ['scripting', 'style', 'layout', 'paint'];

export async function installScrollProbe(page: Page) {
  // Counting a production React commit requires no walk of the fiber tree.
  await page.s('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.scrollCommitCount = 0;
    window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
      supportsFiber: true, inject: () => 1,
      onCommitFiberRoot() { window.scrollCommitCount++; }
    };
  ` });
}

function frameFeedback(events: TraceEvent[], pid: number, from: number, to: number) {
  const pipeline = events.filter(e => e.pid === pid && e.name === 'PipelineReporter')
    .sort((a, b) => a.ts - b.ts || (a.ph === 'e' ? -1 : 1));
  const outstanding = new Map<string, TraceEvent>();
  const displayed = new Set<number>();
  const outcomes = new Map<string, Set<string>>();
  for (const event of pipeline) {
    const id = event.id2!.local;
    if (event.ph === 'b') {
      outstanding.set(id, event);
      if (event.ts < from || event.ts >= to) continue;
      const frame = event.args.frame_reporter;
      const key = [frame.layer_tree_host_id, frame.frame_source, frame.frame_sequence].join('/');
      if (!outcomes.has(key)) outcomes.set(key, new Set());
      outcomes.get(key)!.add(frame.state);
    } else if (event.ph === 'e') {
      const begin = outstanding.get(id);
      outstanding.delete(id);
      if (begin && begin.args.frame_reporter.state.startsWith('STATE_PRESENTED')
          && event.ts >= from && event.ts <= to) displayed.add(event.ts);
    }
  }
  // Chromium can fork a main/compositor update for the same BeginFrame. Count
  // one opportunity, giving the actual presentation precedence over a fork.
  let complete = 0, partial = 0, dropped = 0, idle = 0;
  for (const states of outcomes.values()) {
    if (states.has('STATE_PRESENTED_ALL')) complete++;
    else if (states.has('STATE_PRESENTED_PARTIAL')) partial++;
    else if (states.has('STATE_DROPPED')) dropped++;
    else {
      assert.deepEqual([...states], ['STATE_NO_UPDATE_DESIRED'], 'Unknown compositor outcome');
      idle++;
    }
  }
  const opportunities = complete + partial + dropped;
  assert(opportunities > 0, 'Chrome did not report frame outcomes for the page');
  const times = [...displayed].sort((a, b) => a - b);
  assert(times.length >= 3, 'Too few page compositor presentations for a scroll measurement');
  return { times, complete, partial, dropped, idle, dropPct: 100 * dropped / opportunities };
}

function category(name: string): Cost | undefined {
  if (name === 'Layout') return 'layout';
  if (name === 'UpdateLayoutTree' || name === 'RecalculateStyles') return 'style';
  if (['PrePaint', 'Paint', 'Layerize', 'UpdateLayer'].includes(name)) return 'paint';
  if (/^(FunctionCall|EvaluateScript|EventDispatch|RunMicrotasks|TimerFire|FireAnimationFrame|FireIdleCallback|HandlePostMessage|MajorGC|MinorGC|V8\.GC.*)$/.test(name)) return 'scripting';
}

function mainThreadBands(main: TraceEvent[], from: number, to: number) {
  const changes: { t: number; enter: boolean; band: Band }[] = [];
  const inclusive = new Map<string, number>();
  for (const event of main) {
    const cost = category(event.name);
    if (!cost || !event.dur) continue;
    const start = Math.max(from, event.ts), end = Math.min(to, event.ts + event.dur);
    if (start >= end) continue;
    const band = { start: event.ts, end: event.ts + event.dur, cost };
    changes.push({ t: start, enter: true, band }, { t: end, enter: false, band });
    const name = event.name === 'EventDispatch' ? `EventDispatch(${event.args.data.type})` : event.name;
    inclusive.set(name, (inclusive.get(name) ?? 0) + (end - start) / 1000);
  }
  changes.sort((a, b) => a.t - b.t || Number(a.enter) - Number(b.enter));
  const active = new Set<Band>();
  const bands: Band[] = [];
  let last = from, synchronousLayoutMs = 0;
  for (const change of changes) {
    if (change.t > last && active.size) {
      // The innermost recognized slice owns this span. E.g. synchronous layout
      // nested inside a callback is charged only to layout, never also to JS.
      const nested = [...active].sort((a, b) => b.start - a.start || a.end - b.end);
      const cost = nested[0].cost;
      bands.push({ start: last, end: change.t, cost });
      if (cost === 'layout' && nested.some(b => b.cost === 'scripting')) {
        synchronousLayoutMs += (change.t - last) / 1000;
      }
    }
    last = change.t;
    if (change.enter) active.add(change.band);
    else active.delete(change.band);
  }
  const inclusiveSliceMs = Object.fromEntries([...inclusive].sort((a, b) => b[1] - a[1]));
  return { bands, inclusiveSliceMs, synchronousLayoutMs };
}

function perPresentation(times: number[], bands: Band[]) {
  const intervals = [];
  const total = { scripting: 0, style: 0, layout: 0, paint: 0 };
  let index = 0;
  for (let i = 1; i < times.length; i++) {
    const start = times[i - 1], end = times[i];
    while (index < bands.length && bands[index].end <= start) index++;
    const entry = { endUs: end, frameMs: (end - start) / 1000, scripting: 0, style: 0, layout: 0, paint: 0 };
    for (let j = index; j < bands.length && bands[j].start < end; j++) {
      const band = bands[j];
      entry[band.cost] += (Math.min(band.end, end) - Math.max(start, band.start)) / 1000;
    }
    for (const cost of costs) total[cost] += entry[cost];
    intervals.push(entry);
  }
  const meanMainMsPerFrame = Object.fromEntries(costs.map(cost => [cost, total[cost] / intervals.length]));
  return { intervals, meanMainMsPerFrame };
}

function sampledFunctions(events: TraceEvent[], begin: TraceEvent, to: number) {
  const profile = events.find(e => e.name === 'Profile' && e.pid === begin.pid && e.tid === begin.tid);
  assert(profile, 'Renderer sampling profile missing');
  let time = profile.args.data.startTime as number;
  const nodes = new Map<number, string>();
  const samples = new Map<string, number>();
  // Chrome's sampling thread emits the chunks for the renderer main thread.
  const chunks = events.filter(e => e.name === 'ProfileChunk' && e.pid === profile.pid && e.id === profile.id);
  for (const chunk of chunks.sort((a, b) => a.ts - b.ts)) {
    const data = chunk.args.data;
    if ('endTime' in data && !('cpuProfile' in data)) continue;
    for (const node of data.cpuProfile.nodes ?? []) {
      const frame = node.callFrame;
      // The bundle + source position also identifies minified React callbacks.
      const name = frame.url
        ? `${frame.functionName} ${frame.url.split('/').pop().split('?')[0]}:${frame.lineNumber}:${frame.columnNumber}`
        : frame.functionName;
      nodes.set(node.id, name || '(anonymous)');
    }
    for (const [i, id] of (data.cpuProfile.samples ?? []).entries()) {
      time += data.timeDeltas[i];
      if (time < begin.ts || time > to) continue;
      const name = nodes.get(id);
      assert(name, 'Missing CPU sample node');
      samples.set(name, (samples.get(name) ?? 0) + 1);
    }
  }
  assert(samples.size > 0, 'Renderer profile does not cover the scroll window');
  return Object.fromEntries([...samples].sort((a, b) => b[1] - a[1]).slice(0, 30));
}

export function analyzeScrollTrace(events: TraceEvent[], reactCommits: number) {
  const begin = events.find(e => e.name === 'hare-scroll-start');
  const end = events.find(e => e.name === 'hare-scroll-end');
  assert(begin && end && begin.pid === end.pid && begin.tid === end.tid, 'Missing scroll measurement markers');
  const main = events.filter(e => e.pid === begin.pid && e.tid === begin.tid);
  const { times, ...frames } = frameFeedback(events, begin.pid, begin.ts, end.ts);
  const { bands, ...evidence } = mainThreadBands(main, begin.ts, end.ts);
  const { intervals, meanMainMsPerFrame } = perPresentation(times, bands);
  const sorted = intervals.map(e => e.frameMs).sort((a, b) => a - b);
  // A main-thread scroll handler can fail to request a new frame. Such a gap
  // is visible in the presentation cadence even without STATE_DROPPED.
  const missedVsyncs = sorted.reduce((sum, ms) => sum + Math.max(0, Math.round(ms * 60 / 1000) - 1), 0);
  const percentile = (p: number) => sorted[Math.ceil(p * sorted.length) - 1];
  const overlapping = main.filter(e => e.name === 'RunTask' && e.dur! >= 50000
    && e.ts < end.ts && e.ts + e.dur! > begin.ts);
  // Starting the recorder can itself take >50 ms. Separate the residual
  // overlap of tasks already running when input measurement begins.
  const tasks = overlapping.filter(e => e.ts >= begin.ts);
  const inWindowMs = (slices: TraceEvent[]) => slices.reduce((sum, e) =>
    sum + (Math.min(end.ts, e.ts + e.dur!) - Math.max(begin.ts, e.ts)) / 1000, 0);
  return {
    windowMs: (end.ts - begin.ts) / 1000, ...frames, missedVsyncs,
    missedVsyncPct: 100 * missedVsyncs / (missedVsyncs + intervals.length),
    p50Ms: percentile(.50), p95Ms: percentile(.95), p99Ms: percentile(.99),
    longTasks: tasks.length, longTaskMs: inWindowMs(tasks),
    preexistingLongTaskOverlapMs: inWindowMs(overlapping.filter(e => e.ts < begin.ts)),
    reactCommits, meanMainMsPerFrame, intervals,
    ...evidence, hotFunctionSamples: sampledFunctions(events, begin, end.ts),
  };
}

export async function measureScroll(page: Page, tracePath: string, scroll: () => Promise<void>,
  inspect?: (events: TraceEvent[]) => void) {
  const events: TraceEvent[] = [];
  const off = page.on('Tracing.dataCollected', ({ value }) => { for (const event of value) events.push(event); });
  let unsubscribeComplete: () => void;
  const done = new Promise<{ dataLossOccurred: boolean }>(resolve => {
    unsubscribeComplete = page.on('Tracing.tracingComplete', resolve);
  });
  try {
    await page.s('Tracing.start', {
      categories: '-*,devtools.timeline,disabled-by-default-devtools.timeline,disabled-by-default-devtools.timeline.frame,disabled-by-default-v8.cpu_profiler,blink.user_timing',
      transferMode: 'ReportEvents',
    });
    let reactCommits: number;
    try {
      const before = await page.evaluate('performance.mark("hare-scroll-start"); window.scrollCommitCount');
      assert(before > 0, 'React counter did not observe the application mount');
      await scroll();
      const after = await page.evaluate('performance.mark("hare-scroll-end"); window.scrollCommitCount');
      reactCommits = after - before;
    } finally {
      await page.s('Tracing.end');
      assert(!(await done).dataLossOccurred, 'Chrome lost events during scroll recording');
    }
    await writeFile(tracePath, gzipSync(JSON.stringify({ traceEvents: events, hareScroll: { reactCommits } })));
    inspect?.(events);
    return analyzeScrollTrace(events, reactCommits);
  } finally {
    off();
    unsubscribeComplete!();
  }
}

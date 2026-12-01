import assert from 'node:assert/strict';
import type { createRuntimeEnv } from './runtime-env.mts';

type Env = Awaited<ReturnType<typeof createRuntimeEnv>>;
type Page = Awaited<ReturnType<Env['openPage']>>;

export async function measureParses(env: Env, page: Page, timed = false) {
  await page.evaluate(`(() => {
    const parse = JSON.parse;
    const counts = { calls: 0, ms: 0 };
    window.parseSample = counts;
    window.finishParseSample = () => { JSON.parse = parse; return counts; };
    JSON.parse = function(...args) {
      const start = ${timed} ? performance.now() : 0;
      const result = parse.apply(this, args);
      if (result?.type === 'pty_data') {
        counts.calls++;
        if (${timed}) counts.ms += performance.now() - start;
      }
      return result;
    };
    if (${timed}) performance.mark('hare-runtime-stream');
  })()`);
  const frameCount = env.active.length * 12;
  const last = env.stream(12);
  await page.evaluate(`new Promise((resolve, reject) => {
    const deadline = performance.now() + 15000;
    function drain() {
      const rows = [...document.querySelectorAll('.xterm-rows')].find(el => el.offsetWidth);
      if (window.parseSample.calls >= ${frameCount} && rows.textContent.includes(${JSON.stringify(last)})) resolve(true);
      else if (performance.now() > deadline) reject(new Error('Trace window did not drain'));
      else requestAnimationFrame(drain);
    }
    drain();
  })`);
  const counts = await page.evaluate('window.finishParseSample()');
  assert.equal(counts.calls, frameCount, 'Expected one native parse per received output frame');
  return counts;
}

// Run this short instrumented window separately from heap and latency sampling.
export async function measureDispatch(env: Env, page: Page) {
  const events: { name: string; pid: number; tid: number; ts: number; dur: number }[] = [];
  const off = page.on('Tracing.dataCollected', ({ value }) => { for (const event of value) events.push(event); });
  const done = new Promise<void>(resolve => {
    const stop = page.on('Tracing.tracingComplete', () => { stop(); resolve(); });
  });
  await page.s('Tracing.start', {
    categories: 'devtools.timeline,blink.user_timing,disabled-by-default-devtools.timeline',
    transferMode: 'ReportEvents',
  });
  try {
    const counts = await measureParses(env, page, true);
    const frameCount = env.active.length * 12;
    await page.s('Tracing.end');
    await done;
    const marker = events.find(e => e.name === 'hare-runtime-stream');
    assert(marker);
    const main = events.filter(e => e.pid === marker.pid && e.tid === marker.tid);
    const received = main.filter(e => e.name === 'WebSocketReceive' && e.ts >= marker.ts).sort((a, b) => a.ts - b.ts);
    assert.ok(received.length >= frameCount, 'Trace is missing received frames: ' + received.length);
    // Chrome reports WebSocketReceive as an instant. Charge its enclosing main-thread
    // task once, including when Chrome drains multiple frames in the same task.
    const tasks = main.filter(e => e.name === 'RunTask' && e.dur > 0).sort((a, b) => a.ts - b.ts);
    let index = 0, duration = 0;
    for (const task of tasks) {
      const start = index;
      while (index < received.length && received[index].ts < task.ts + task.dur) {
        assert.ok(received[index].ts >= task.ts, 'WebSocketReceive outside a main-thread task');
        index++;
      }
      if (index > start) duration += task.dur;
    }
    assert.equal(index, received.length);
    return {
      jsonParsesPerFrame: counts.calls / frameCount,
      jsonParseUsPerFrame: counts.ms * 1000 / frameCount,
      receiveTaskUsPerFrame: duration / received.length,
    };
  } finally {
    off();
  }
}

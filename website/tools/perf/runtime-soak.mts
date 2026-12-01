import assert from 'node:assert/strict';
import type { createRuntimeEnv } from './runtime-env.mts';
import { openOutputTabs } from './runtime-xterm.mts';
import { measureDispatch } from './runtime-trace.mts';

type Env = Awaited<ReturnType<typeof createRuntimeEnv>>;
type Page = Awaited<ReturnType<Env['openPage']>>;

export async function runSoak(env: Env, page: Page) {
  await openOutputTabs(env, page);
  const frames = new Map(env.active.map(session => [session.sessionId, 0]));
  const stop = page.on('Network.webSocketFrameReceived', ({ response }) => {
    const msg = JSON.parse(response.payloadData);
    if (msg.type === 'pty_data') frames.set(msg.sessionId, frames.get(msg.sessionId)! + 1);
  });
  const samples: Record<string, number> = {};
  // Match the screenshot demo's 1.5 s output cadence. Drain each simulated minute
  // in the browser before sending the next one, to avoid measuring a producer queue.
  try {
    for (let minute = 0; minute <= 120; minute++) {
      if (minute > 0) {
        env.snapshot((minute - 1) % 6);
        const last = env.stream(40);
        await page.evaluate(`new Promise((resolve, reject) => {
          const deadline = performance.now() + 30000;
          function check() {
            const rows = [...document.querySelectorAll('.xterm-rows')].find(el => el.offsetWidth);
            if (rows.textContent.includes(${JSON.stringify(last)})) resolve(true);
            else if (performance.now() >= deadline) reject(new Error('Output did not reach xterm'));
            else requestAnimationFrame(check);
          }
          check();
        })`);
      }
      if (minute % 30 === 0) {
        await page.s('HeapProfiler.collectGarbage');
        const { usedSize } = await page.s('Runtime.getHeapUsage');
        samples['heap' + minute + 'MinMiB'] = usedSize / 1048576;
      }
    }
    for (const [id, received] of frames) assert.equal(received, 4800, 'Output frames for ' + id);
  } finally {
    stop();
  }
  return { ...samples, ...await measureDispatch(env, page) };
}

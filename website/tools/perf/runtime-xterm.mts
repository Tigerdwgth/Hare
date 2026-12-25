import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { measureParses } from './runtime-trace.mts';
import type { createRuntimeEnv } from './runtime-env.mts';

type Env = Awaited<ReturnType<typeof createRuntimeEnv>>;
type Page = Awaited<ReturnType<Env['openPage']>>;

const visibleRows = "[...document.querySelectorAll('.xterm-rows')].find(el => el.offsetWidth)";
const closeButton = 'button[title="关闭此标签页（会话继续运行）"]:not(.needs-you *)';   // rows of 需要你 repeat sessions listed below
const afterPaint = 'new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)))';

function sessionRow(sessionId: string) {
  const row = `.sess-item:not(.needs-you *)[data-session-key$=${JSON.stringify('::' + sessionId)}]`;
  return `document.querySelector(${JSON.stringify(row)})`;
}

async function waitFor(page: Page, condition: string) {
  await page.evaluate(`new Promise((resolve, reject) => {
    const deadline = performance.now() + 15000;
    function check() {
      if (${condition}) resolve(true);
      else if (performance.now() > deadline) reject(new Error(${JSON.stringify(condition)}));
      else requestAnimationFrame(check);
    }
    check();
  })`);
}

async function showSession(page: Page, sessionId: string) {
  await page.evaluate(`${sessionRow(sessionId)}.click()`);
  await waitFor(page, `${visibleRows}?.textContent.includes(${JSON.stringify('ready ' + sessionId)})`);
}

export async function openOutputTabs(env: Env, page: Page, count = 40) {
  assert.ok(count <= env.active.length);
  for (const session of env.active.slice(0, count)) await showSession(page, session.sessionId);
  await env.untilWatching(count);
}

async function memory(page: Page) {
  // Chromium reclaims JS wrappers and the corresponding Blink objects in separate
  // GC passes. Take the census after both have had a turn to release their roots.
  await page.s('Runtime.discardConsoleEntries');
  await page.s('HeapProfiler.collectGarbage');
  await page.evaluate(afterPaint);
  await page.s('HeapProfiler.collectGarbage');
  const { usedSize } = await page.s('Runtime.getHeapUsage');
  const { documents, nodes, jsEventListeners } = await page.s('Memory.getDOMCounters');
  return { heapMiB: usedSize / (1024 * 1024), nodes, listeners: jsEventListeners, documents };
}

async function socketListeners(page: Page) {
  const group = 'runtime-pty-socket';
  try {
    const { result } = await page.s('Runtime.evaluate', { expression: 'WebSocket.prototype', objectGroup: group });
    const { objects } = await page.s('Runtime.queryObjects', { prototypeObjectId: result.objectId, objectGroup: group });
    const { result: socket } = await page.s('Runtime.callFunctionOn', {
      objectId: objects.objectId, functionDeclaration: 'function() { return this.find(s => s.readyState === 1); }',
      objectGroup: group,
    });
    const { listeners } = await page.s('DOMDebugger.getEventListeners', { objectId: socket.objectId });
    return listeners.filter((listener: { type: string }) => listener.type === 'message').length;
  } finally {
    await page.s('Runtime.releaseObjectGroup', { objectGroup: group });
  }
}

async function taskTime(page: Page) {
  const { metrics } = await page.s('Performance.getMetrics');
  return metrics.find((m: {name: string}) => m.name === 'TaskDuration').value;
}

async function activeOutput(env: Env, page: Page) {
  // 40 subscribed terminals receive four output chunks per 100 ms for two seconds.
  await page.s('Performance.enable');
  await page.evaluate(`window.longTasks = [];
    window.taskObserver = new PerformanceObserver(list => {
      window.longTasks.push(...list.getEntries().map(e => e.duration));
    });
    window.taskObserver.observe({ type: 'longtask' });`);
  const cpuStart = await taskTime(page);
  const start = performance.now();
  let last = '';
  for (let i = 0; i < 80; i++) {
    last = env.stream(1);
    await sleep(Math.max(0, start + 25 * (i + 1) - performance.now()));
  }
  await waitFor(page, `${visibleRows}.textContent.includes(${JSON.stringify(last)})`);
  await page.evaluate(afterPaint);
  const elapsed = (performance.now() - start) / 1000;
  const cpuSeconds = (await taskTime(page)) - cpuStart;
  const longMs: number = await page.evaluate(`window.longTasks.push(...window.taskObserver.takeRecords().map(e => e.duration));
    window.taskObserver.disconnect();
    window.longTasks.reduce((sum, ms) => sum + ms, 0)`);
  return { streamTaskMsPerSec: cpuSeconds * 1000 / elapsed, longTaskMsPerSec: longMs / elapsed };
}

function median(values: number[]) {
  return values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
}

async function switchLatency(page: Page, sessionId: string, marker: string) {
  // Each terminal received the last tick while hidden. Wait for its own buffer to be painted.
  return page.evaluate(`(async () => {
    const target = ${sessionRow(sessionId)};
    const start = performance.now();
    target.click();
    do {
      await ${afterPaint};
      if (performance.now() - start > 15000) throw new Error('switch did not paint the selected terminal');
    } while (!document.title.includes(${JSON.stringify(sessionId)}) ||
      !${visibleRows}.textContent.includes(${JSON.stringify(marker)}));
    return performance.now() - start;
  })()`);
}

async function echoLatency(page: Page, terminal: boolean, letter: string) {
  const selector = terminal ? '.xterm-helper-textarea' : 'textarea[placeholder]';
  await page.evaluate(`(() => {
    const input = [...document.querySelectorAll(${JSON.stringify(selector)})].find(el => el.offsetParent);
    input.focus();
    const rows = ${visibleRows};
    const read = () => ${terminal ? 'rows.textContent' : 'input.value'};
    const char = ${JSON.stringify(letter)};
    const expected = read().split(char).length + 1;
    window.echoDone = new Promise((resolve, reject) => input.addEventListener('keydown', function(e) {
      function check() {
        if (read().split(char).length >= expected) {
          requestAnimationFrame(() => setTimeout(() => resolve(performance.now() - e.timeStamp), 0));
        } else if (performance.now() - e.timeStamp > 10000) reject(new Error('typed character did not reach the view'));
        else requestAnimationFrame(check);
      }
      requestAnimationFrame(check);
    }, { capture: true, once: true }));
  })()`);
  const key = { key: letter, code: `Key${letter.toUpperCase()}`, windowsVirtualKeyCode: letter.toUpperCase().charCodeAt(0) };
  await page.s('Input.dispatchKeyEvent', { type: 'keyDown', text: letter, ...key });
  await page.s('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
  return page.evaluate('window.echoDone');
}

async function cycle(env: Env, page: Page, sessionId: string, count: number) {
  // Drive the repeated interactions in one script. Re-evaluating separate DevTools
  // scripts at every click also grows the inspector's compiled-script cache.
  await page.evaluate(`(async () => {
    async function until(predicate) {
      const start = performance.now();
      while (!predicate()) {
        if (performance.now() - start > 15000) throw new Error('Cycle timed out: ' + predicate);
        await new Promise(resolve => requestAnimationFrame(resolve));
      }
    }
    for (let i = 0; i < ${count}; i++) {
      ${sessionRow(sessionId)}.click();
      await until(() => ${visibleRows}?.textContent.includes(${JSON.stringify('ready ' + sessionId)}));
      document.querySelector('button[aria-label="新建"]').click();
      await until(() => document.querySelector('[role=dialog]'));
      [...document.querySelectorAll('[role=dialog] button')].find(b => b.textContent === '取消').click();
      await until(() => !document.querySelector('[role=dialog]'));
      ${sessionRow(sessionId)}.querySelector(${JSON.stringify(closeButton)}).click();
      await until(() => !document.querySelector('.xterm'));
    }
  })()`);
  await env.untilWatching(0);
}

// Only instrument the mount/unmount workload, after taking the CPU and latency
// samples. Track timers installed by a cycle which are still live after closure.
function watchTimers() {
  const pending = new Set<number>();
  const timeout = window.setTimeout.bind(window);
  const interval = window.setInterval.bind(window);
  const cancel = window.clearTimeout.bind(window);
  window.setTimeout = (fn: TimerHandler, ms?: number, ...args: any[]) => {
    if (typeof fn !== 'function') throw Error('Unexpected string timer in the measured dashboard');
    const id = timeout(() => { pending.delete(id); fn.apply(window, args); }, ms);
    pending.add(id);
    return id;
  };
  window.setInterval = (fn: TimerHandler, ms?: number, ...args: any[]) => {
    const id = interval(fn, ms, ...args);
    pending.add(id);
    return id;
  };
  window.clearInterval = window.clearTimeout = (id?: number) => {
    if (id !== undefined) pending.delete(id);
    cancel(id);
  };
  (window as Window & { pendingCycleTimers?: () => number }).pendingCycleTimers = () => pending.size;
}

async function restoreTabs(env: Env, page: Page) {
  const tabs = env.active.map(({ machineId, sessionId, cwd }) => ({ machineId, sessionId, cwd, command: ['bash'] }));
  await page.evaluate(`localStorage.setItem('openTerminals', ${JSON.stringify(JSON.stringify(tabs))})`);
  const reload = new Promise<void>(resolve => {
    const stop = page.on('Page.loadEventFired', () => { stop(); resolve(); });
  });
  await page.s('Page.reload');
  await reload;
  await waitFor(page, `document.querySelectorAll(${JSON.stringify(closeButton)}).length === 40`);
  await env.untilWatching(0);
}

export async function runStream(env: Env, page: Page) {
  await restoreTabs(env, page);
  await openOutputTabs(env, page);
  await memory(page);
  return activeOutput(env, page);
}

async function closeTabs(env: Env, page: Page) {
  for (const { sessionId } of env.active) {
    await page.evaluate(`${sessionRow(sessionId)}.querySelector(${JSON.stringify(closeButton)}).click()`);
    await waitFor(page, `!${sessionRow(sessionId)}.querySelector(${JSON.stringify(closeButton)})`);
  }
  await env.untilWatching(0);
}

export async function runXtermCounts(env: Env, page: Page) {
  await restoreTabs(env, page);
  const restoredTerminals = await page.evaluate("document.querySelectorAll('.xterm').length");
  await openOutputTabs(env, page);
  const openSocketListeners = await socketListeners(page);
  const { calls } = await measureParses(env, page);
  const jsonParsesPerFrame = calls / (env.active.length * 12);
  await closeTabs(env, page);
  await page.evaluate('(' + watchTimers.toString() + ')()');
  await cycle(env, page, env.active[0].sessionId, 50);
  const cyclePendingTimers = await page.evaluate('window.pendingCycleTimers()');
  return { restoredTerminals, openSocketListeners, cyclePendingTimers, jsonParsesPerFrame };
}

export async function runXterm(env: Env, page: Page) {
  await restoreTabs(env, page);
  const restored = await memory(page);
  const restoredTerminals = await page.evaluate("document.querySelectorAll('.xterm').length");
  await openOutputTabs(env, page);
  const opened = await memory(page);
  const openSocketListeners = await socketListeners(page);
  const stream = await activeOutput(env, page);
  const marker = env.stream(1);
  await waitFor(page, `${visibleRows}.textContent.includes(${JSON.stringify(marker)})`);
  const switches = [];
  for (let i = 0; i < 7; i++) switches.push(await switchLatency(page, env.active[i].sessionId, marker));
  // Wait for the normal switch-to-terminal autofocus before targeting the composer.
  await waitFor(page, "document.activeElement.classList.contains('xterm-helper-textarea')");
  const composer = [], terminal = [];
  for (const letter of 'qzxwv') composer.push(await echoLatency(page, false, letter));
  for (const letter of 'qzxwv') terminal.push(await echoLatency(page, true, letter));

  await closeTabs(env, page);
  // Warm the dialogs, fonts and one-time module state before comparing retained objects.
  const id = env.active[0].sessionId;
  await page.evaluate('(' + watchTimers.toString() + ')()');
  await cycle(env, page, id, 5);
  const start = await memory(page);
  await cycle(env, page, id, 25);
  const halfway = await memory(page);
  await cycle(env, page, id, 25);
  const end = await memory(page);
  const cyclePendingTimers = await page.evaluate('window.pendingCycleTimers()');
  return {
    restoredTerminals, restoredHeapMiB: restored.heapMiB, restoredNodes: restored.nodes, restoredListeners: restored.listeners,
    openHeapMiB: opened.heapMiB, openNodes: opened.nodes, openListeners: opened.listeners, openSocketListeners,
    tabSwitchMs: median(switches), composerEchoMs: median(composer), terminalEchoMs: median(terminal), ...stream,
    cycleStartHeapMiB: start.heapMiB, cycle25HeapMiB: halfway.heapMiB, cycle50HeapMiB: end.heapMiB,
    cycleStartNodes: start.nodes, cycle50Nodes: end.nodes, cycleStartListeners: start.listeners, cycle50Listeners: end.listeners,
    cyclePendingTimers,
  };
}

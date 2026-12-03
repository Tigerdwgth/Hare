// Run separately for each production build: node scroll-benchmark.mts OUTPUT DIST
// Optional diagnostic arguments: [comma-separated cases] [repeat count] [1,4] [--check-renders].
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import cdp from './cdp.js';
import { startScrollLoad } from './scroll-load.mts';
import { installScrollProbe, measureScroll } from './scroll-trace.mts';

type Browser = Awaited<ReturnType<typeof cdp.launch>>;
type Page = Awaited<ReturnType<Browser['newPage']>>;
type Load = Awaited<ReturnType<typeof startScrollLoad>>;
const cases = ['C-list', 'B-sidebar', 'A-live', 'A-idle', 'D-terminal', 'E-project', 'E-document'] as const;
type Case = typeof cases[number];
const isTerminal = (name: Case) => name.startsWith('A-') || name === 'D-terminal';
const isMobile = (name: Case) => name === 'C-list' || name === 'D-terminal';

async function waitFor(page: Page, expression: string) {
  const deadline = Date.now() + 30000;
  while (!await page.evaluate(expression)) {
    if (Date.now() >= deadline) throw new Error('Page did not reach ' + expression);
    await cdp.sleep(80);
  }
}

export function watchTraffic(page: Page, sessionName: string) {
  const counts = { statusMessages: 0, terminalMessages: 0, terminalBytes: 0 };
  const off = page.on('Network.webSocketFrameReceived', ({response}) => {
    if (response.opcode !== 1) return;
    const message = JSON.parse(response.payloadData);
    if (['active_sessions', 'active_sessions_delta', 'session_delta'].includes(message.type)) counts.statusMessages++;
    if (message.type === 'pty_data' && message.sessionId === sessionName) {
      counts.terminalMessages++;
      counts.terminalBytes += Buffer.byteLength(message.data, 'base64');
    }
  });
  return {counts, off};
}

export async function openScenario(page: Page, fixture: Load, name: Case, out: string) {
  await installScrollProbe(page);
  await page.s('Network.setBypassServiceWorker', {bypass: true});
  await page.s('Network.setBlockedURLs', {urls: ['*://fonts.googleapis.com/*']});
  await page.goto(fixture.url + '/favicon-32.png', 0);
  await page.evaluate('Object.assign(localStorage, ' + JSON.stringify({
    token: fixture.token, 'hare:locale': 'zh-CN', theme: 'dark', viewMode: 'terminal',
  }) + ');true');
  const targetKey = encodeURIComponent('workbox::' + fixture.sessionName);
  const startup = watchTraffic(page, fixture.sessionName);
  try {
    await page.goto(fixture.url + (isMobile(name) ? '/m' : '/') + (name === 'C-list' ? '' : '?open=' + targetKey), 0);
    if (name !== 'C-list') {
      await page.waitForEl('.xterm-screen');
      const deadline = Date.now() + 15000;
      while (!startup.counts.terminalBytes) {
        if (Date.now() >= deadline) throw new Error('Terminal has not received PTY output');
        await cdp.sleep(50);
      }
    }
  } finally {
    startup.off();
  }

  let anchor: string;
  if (isTerminal(name)) {
    anchor = '.xterm-screen';
  } else if (name === 'B-sidebar' || name === 'C-list') {
    anchor = name === 'C-list' ? 'button[aria-label="会话操作"]' : '.sess-item';
    await waitFor(page, 'document.querySelectorAll(' + JSON.stringify(anchor) + ').length >= 60');
  } else {
    const opener = '.folder-row[aria-label="文件夹 ' + fixture.projectName + '"] button[aria-label="项目面板"]';
    await page.waitForEl(opener);
    await page.clickEl(opener);
    const panel = '[data-folder-project-panel]';
    await page.waitForEl(panel + ' article');
    if (name === 'E-document') {
      await page.clickEl(panel + ' article a', 'Cloud notes');
      const embed = '[data-feishu-embed]';
      await page.waitForEl(embed + ' [role=alert]');
      const state = await page.evaluate(`(() => {
        const section = document.querySelector('${embed}');
        return {message: section.querySelector('[role=alert]').textContent,
          iframes: section.querySelectorAll('iframe').length, scrollContainers:
            [section,...section.querySelectorAll('*')].filter(el => /^(auto|scroll)$/.test(getComputedStyle(el).overflowY)
              && el.scrollHeight > el.clientHeight).length};
      })()`);
      await fs.writeFile(path.join(out, 'feishu.json'), JSON.stringify(state, null, 2));
      await page.shot(path.join(out, 'feishu.png'), {});
      await page.clickEl('.folder-document-header button[aria-label="返回列表"]');
      await page.clickEl(panel + ' article button', fixture.documentTitle);
      anchor = '[data-doc-scroll] .md-body';
    } else {
      anchor = panel + ' article';
    }
  }
  await page.waitForEl(anchor);
  // Hold the scroll container itself; session and document rows may be reconciled during a run.
  await page.evaluate(`(() => {
    let el = document.querySelector(${JSON.stringify(anchor)});
    ${isTerminal(name) ? '' : `while (el && !(/^(auto|scroll)$/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight)) el = el.parentElement;`}
    if (!el) throw new Error('Missing scroll container for ' + ${JSON.stringify(anchor)});
    window.scrollBenchmarkTarget = el;
  })()`);
  await page.evaluate('document.fonts.ready.then(() => true)');
}

type Point = {x: number; y: number};
export async function locateTerminal(page: Page) {
  await page.evaluate(`(() => {
    const screen = document.querySelector('.xterm-screen');
    for (let el = screen; el; el = el.parentElement) {
      const key = Object.keys(el).find(k => k.startsWith('__reactFiber$'));
      for (let fiber = el[key]; fiber; fiber = fiber.return) {
        for (let hook = fiber.memoizedState; hook; hook = hook.next) {
          const term = hook.memoizedState?.current;
          if (term && typeof term.registerMarker === 'function' && term.element?.contains(screen)) {
            window.scrollTerminal = term;
            return;
          }
        }
      }
    }
    throw Error('Cannot find the active React-mounted xterm');
  })()`);
}

export async function touchSwipe(page: Page, center: Point, distance: number) {
  // Explicit trusted touch points also work in headless Chromium where synthesizeScrollGesture
  // can dispatch just touchstart and touchend. Lifting with velocity lets the native list fling.
  const start = center.y - distance / 2;
  await page.s('Input.dispatchTouchEvent', {type:'touchStart', touchPoints:[{x:center.x,y:start}]});
  const origin = performance.now();
  for (let step = 1; step <= 18; step++) {
    await cdp.sleep(Math.max(0, origin + step * 16 - performance.now()));
    await page.s('Input.dispatchTouchEvent', {type:'touchMove', touchPoints:[{x:center.x, y:start + distance * step / 18}]});
  }
  await page.s('Input.dispatchTouchEvent', {type:'touchEnd', touchPoints:[]});
}

export async function wheel(page: Page, center: Point, distance: number) {
  const origin = performance.now();
  for (let step = 0; step < 60; step++) {
    await cdp.sleep(Math.max(0, origin + step * 1000 / 60 - performance.now()));
    await page.s('Input.dispatchMouseEvent', {type:'mouseWheel', ...center, deltaX:0, deltaY:distance / 60});
  }
}

async function runSample(page: Page, fixture: Load, name: Case, cpu: number, repeat: number, out: string) {
  const terminal = isTerminal(name), mobile = isMobile(name);
  await fixture.setOutput(name !== 'A-idle');
  if (terminal) {
    await fixture.resetHistory();
    await fixture.fillScrollback();
  }
  const {x,y,distance} = await page.evaluate(`(() => {
    const el = window.scrollBenchmarkTarget, rect = el.getBoundingClientRect();
    if (!el.isConnected) throw new Error('Scroll container unmounted');
    ${terminal ? '' : 'el.scrollTop = 0;'}
    const x = rect.left + rect.width * .48, y = rect.top + rect.height * .5;
    if (!el.contains(document.elementFromPoint(x,y))) throw new Error('Scroll point is obscured');
    return {x,y,distance:${terminal ? 'Math.min(300, rect.height * .58)' : 'Math.min(320, rect.height * .58, (el.scrollHeight - el.clientHeight) * .35)'}};
  })()`);
  assert(distance > 50, 'Insufficient scroll extent');
  const position = () => terminal ? fixture.historyPosition() : page.evaluate('window.scrollBenchmarkTarget.scrollTop');
  await page.s('Emulation.setCPUThrottlingRate', {rate:cpu});
  await cdp.sleep(250);
  const positions = [await position()], atLift: number[] = [];
  const sampleId = `${name}-${cpu}x-r${repeat}`;
  const before = await fixture.stats();
  let traffic: ReturnType<typeof watchTraffic>['counts'];
  let metrics;
  try {
    metrics = await measureScroll(page, path.join(out, sampleId + '.json.gz'), async () => {
      const {counts, off} = watchTraffic(page, fixture.sessionName);
      traffic = counts;
      try {
        for (const sign of mobile ? [1,-1,1,-1] : [1,-1]) {
          if (mobile) {
            await touchSwipe(page, {x,y}, sign * distance * (terminal ? 1 : -1));
            atLift.push(await position());
            await cdp.sleep(170);
          } else {
            await wheel(page, {x,y}, sign * distance * (terminal ? -1 : 1));
            await cdp.sleep(100);
          }
          positions.push(await position());
        }
      } finally { off(); }
    });
  } finally {
    await page.s('Emulation.setCPUThrottlingRate', {rate:1});
  }
  const after = await fixture.stats();
  const counts = traffic!;
  const sample = {name, cpu, repeat, positions, atLift, traffic:counts, loadBefore:before, loadAfter:after, metrics};
  await fs.writeFile(path.join(out, sampleId + '.json'), JSON.stringify(sample, null, 2));
  if (repeat === 1 && cpu === 1) await page.shot(path.join(out, name + '.png'), {});
  for (let i = 1; i < positions.length; i++) {
    const change = positions[i] - positions[i-1];
    assert(i % 2 === 1 ? change > 0 : change < 0, `${sampleId} scroll did not reverse: ${positions}`);
  }
  assert(counts.statusMessages > 0, sampleId + ' did not receive any status traffic');
  if (terminal) {
    assert(counts.terminalBytes > 0, sampleId + ' did not receive terminal redraws');
    assert(name === 'A-idle' ? after.targetRows === before.targetRows : after.targetRows > before.targetRows,
      sampleId + ' source activity does not match the requested scenario');
  }
  console.log(sampleId, 'positions', positions.join(' / '), 'status updates', counts.statusMessages, 'PTY bytes', counts.terminalBytes);
  return sample;
}

async function main() {
  const args = process.argv.slice(2);
  const checkRenders = args.includes('--check-renders');
  const [out, dist, pick = cases.join(','), reps = '3', rates = '1,4'] = args.filter(s => s !== '--check-renders');
  assert(out && dist, 'Usage: node scroll-benchmark.mts OUTPUT BUILT_FRONTEND [cases] [repetitions] [CPU rates]');
  const selected = pick.split(','), repetitions = Number(reps), cpus = rates.split(',').map(Number);
  assert(selected.every(s => cases.includes(s as Case)) && Number.isInteger(repetitions) && repetitions > 0 && cpus.every(c => c === 1 || c === 4));
  await fs.mkdir(out, {recursive:true});
  const fixture = await startScrollLoad(path.resolve(dist));
  try {
    // Compositor hit testing uses the native window bounds, even on an emulated 390×844 page.
    const browser = await cdp.launch(['--window-size=1440,1000']);
    try {
      const results = [];
      for (const name of selected as Case[]) {
        const mobile = isMobile(name);
        const page = await browser.newPage({width:mobile ? 390 : 1440, height:mobile ? 844 : 900, mobile, isolated:true, scale:1});
        try {
          await fixture.setOutput(true);
          await openScenario(page, fixture, name, out);
          if (checkRenders && ['B-sidebar','E-project','E-document'].includes(name)) {
            const { checkDesktopRendering } = await import('./scroll-render-check.mts');
            await checkDesktopRendering(page, name);
          }
          for (let repeat = 1; repeat <= repetitions; repeat++) {
            for (const cpu of cpus) results.push(await runSample(page, fixture, name, cpu, repeat, out));
          }
        } finally { await page.close(); }
      }
      await fs.writeFile(path.join(out, 'samples.json'), JSON.stringify(results, null, 2));
    } finally { await browser.close(); }
  } finally { await fixture.stop(); }
}

if (import.meta.main) await main();

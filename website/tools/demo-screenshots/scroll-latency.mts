import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import cdp from './cdp.js';
import { locateTerminal, openScenario, watchTraffic } from './scroll-benchmark.mts';
import { installViewObserver, inputPresentation } from './scroll-latency-probe.mts';
import type { Gesture, Point } from './scroll-latency-probe.mts';
import { startScrollLoad } from './scroll-load.mts';
import { measureScroll } from './scroll-trace.mts';

type Page = Awaited<ReturnType<Awaited<ReturnType<typeof cdp.launch>>['newPage']>>;
type Load = Awaited<ReturnType<typeof startScrollLoad>>;
const cases = ['desktop-idle', 'desktop-live', 'mobile-live', 'desktop-pager', 'mobile-pager'] as const;
type Scenario = typeof cases[number];

async function measureRtt(port: number) {
  const agent = new http.Agent({keepAlive:true});
  const samples: number[] = [];
  try {
    for (let i = 0; i < 4; i++) {
      const started = performance.now();
      await new Promise<void>((resolve, reject) => {
        http.get({port, host:'127.0.0.1', path:'/favicon-32.png', agent}, res => {
          assert.equal(res.statusCode, 200);
          res.on('end', resolve);
          res.on('error', reject);
          res.resume();
        }).on('error', reject);
      });
      if (i) samples.push(performance.now() - started);
    }
  } finally { agent.destroy(); }
  return samples;
}

async function waitForPage(page: Page, predicate: string, label: string) {
  await page.evaluate(`new Promise((resolve, reject) => {
    const deadline = performance.now() + 8000;
    function read() {
      const t = window.scrollTerminal, b = t.buffer.active;
      if (${predicate}) resolve(true);
      else if (performance.now() > deadline) reject(Error(${JSON.stringify(label)}));
      else requestAnimationFrame(read);
    }
    read();
  })`);
}

async function prepare(page: Page, load: Load, remote: boolean, fence: string) {
  if (!remote) {
    await load.setOutput(false);
    const rows = Array.from({length: 2150}, (_, i) => 'Row ' + (i + 1) + ' | \x1b[32mpassed\x1b[0m | 数据');
    await load.writeTerminal(rows.join('\n') + '\n' + fence + '\n');
    await waitForPage(page, `b.type === 'normal' && b.baseY === 2000
      && b.getLine(b.baseY + b.cursorY - 1).translateToString(true) === ${JSON.stringify(fence)}`,
      'Normal history fence missing');
    await page.evaluate('window.scrollTerminal.scrollToLine(1400)');
  }
  const buffer = remote ? 'alternate' : 'normal';
  await waitForPage(page, `b.type === ${JSON.stringify(buffer)}
    && /^Row\\s+\\d+/u.test(document.querySelector('.xterm-rows').firstElementChild.textContent)`,
    'Numbered terminal row has not rendered');
}

export async function gesture(page: Page, center: Point, mobile: boolean, sign: number, remote = false) {
  // Send device samples at 60 Hz without serializing on Chromium's touch ACK.
  // Capture actual DOM timestamps/coalescing separately in the page.
  const steps = 30, step = 10, start = center.y - sign * steps * step / 2;
  await page.evaluate('(' + installViewObserver.toString() + ')()');
  if (mobile) await page.s('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [{x: center.x, y: start}]});
  const origin = performance.now();
  await Promise.all(Array.from({length: steps}, async (_, i) => {
    await cdp.sleep(Math.max(0, origin + (i + 1) * 1000 / 60 - performance.now()));
    if (mobile) await page.s('Input.dispatchTouchEvent', {type:'touchMove', touchPoints:[{x:center.x, y:start + sign * (i + 1) * step}]});
    else await page.s('Input.dispatchMouseEvent', {type:'mouseWheel', ...center, deltaX:0, deltaY:-sign * step});
  }));
  if (mobile) await page.s('Input.dispatchTouchEvent', {type:'touchEnd', touchPoints:[]});
  await cdp.sleep(320);
  if (remote) {
    // Disallow an old response crossing the direction change. Any extra wait
    // stays in the trace, charged to the actual input that caused the output.
    await waitForPage(page, 'window.scrollPagerSettled()', 'Pager did not reach its commanded top row');
  }
  return await page.evaluate('window.finishScrollGesture()') as Gesture;
}

async function sample(page: Page, load: Load, name: Scenario, cpu: number, repeat: number, out: string) {
  const mobile = name.startsWith('mobile'), remote = name.endsWith('pager');
  const id = name + '-' + cpu + 'x-r' + repeat;
  await prepare(page, load, remote, id);
  await load.setOutput(name.endsWith('live'));
  const center = await page.evaluate("(() => { const r=document.querySelector('.xterm-screen').getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2} })()");
  const before = load.stats();
  await page.s('Emulation.setCPUThrottlingRate', {rate:cpu});
  const traffic = watchTraffic(page, load.sessionName);
  const route = load.watchTerminalRoute();
  const arrivals: number[] = [];
  const received: string[] = [];
  const stopArrivals = page.on('Network.webSocketFrameReceived', ({timestamp,response}) => {
    if (response.opcode !== 1) return;
    const m = JSON.parse(response.payloadData);
    if (m.type === 'pty_data' && m.sessionId === load.sessionName) {
      arrivals.push(timestamp * 1000);
      if (remote) received.push(m.data);
    }
  });
  const gestures: Gesture[] = [];
  let latency!: ReturnType<typeof inputPresentation>;
  try {
    const old = await measureScroll(page, path.join(out,id+'.json.gz'), async () => {
      for (const sign of [1,-1]) gestures.push(await gesture(page, center, mobile, sign, remote));
      await fs.writeFile(path.join(out,id+'-input.json'), JSON.stringify(gestures));
      if (remote) await fs.writeFile(path.join(out,id+'-output.json'), JSON.stringify(received));
    }, events => { latency = inputPresentation(events, gestures, remote); });
    const after = load.stats();
    assert.equal(after.targetRows > before.targetRows, name.endsWith('live'), 'Foreground load');
    assert(after.ptyBytes > before.ptyBytes, 'Concurrent background PTY streams');
    await fs.writeFile(path.join(out,id+'.json'), JSON.stringify({name,cpu,repeat,old,latency,traffic:traffic.counts,
      relay:route.records, browserPtyMs:arrivals, before,after}));
    console.log(id, 'input p95', latency.inputMs.p95.toFixed(2), 'fps', latency.fps.toFixed(1), 'tail', latency.unpresentedTail);
  } finally {
    traffic.off();
    route.stop();
    stopArrivals();
    await page.s('Emulation.setCPUThrottlingRate', {rate:1});
    await load.setOutput(false);
  }
}

async function main() {
  const [out, dist, link, picks = cases.join(','), repeats = '3', rates = '1,4'] = process.argv.slice(2);
  assert(out && dist && ['loopback','wan'].includes(link), 'Usage: node scroll-latency.mts OUT DIST loopback|wan [cases] [repeats] [rates]');
  await fs.mkdir(out, {recursive:true});
  const links = link === 'wan' ? {browserRtt:60, machineRtt:40} : {browserRtt:0, machineRtt:0};
  const load = await startScrollLoad(path.resolve(dist), 'zmx', links);
  try {
    await fs.writeFile(path.join(out,'rtt.json'), JSON.stringify({...links,
      browserMeasured:await measureRtt(load.browserPort), machineMeasured:await measureRtt(load.machinePort)}));
    const browser = await cdp.launch(['--window-size=1440,1000']);
    try {
      for (const key of picks.split(',')) {
        const name = cases.find(k => k === key);
        assert(name, 'Unknown scenario ' + key);
        const mobile = name.startsWith('mobile'), remote = name.endsWith('pager');
        const page = await browser.newPage({width:mobile?390:1440,height:mobile?844:900,mobile,scale:1,isolated:true});
        try {
          await load.setOutput(true);
          await openScenario(page,load,mobile?'D-terminal':'A-idle',out);
          await locateTerminal(page);
          await load.setOutput(false);
          const shell = await load.startInteractiveShell();
          await fs.writeFile(path.join(out,name+'-shell.json'), JSON.stringify({executable:'bash',version:shell.version}));
          if (remote) {
            const deadline = Date.now() + 10000;
            const size = await page.evaluate('[window.scrollTerminal.cols, window.scrollTerminal.rows]');
            while (String(await load.paneSize()) !== String(size)) {
              assert(Date.now() < deadline, 'Browser and PTY dimensions have not converged');
              await cdp.sleep(40);
            }
            shell.startPager();
          }
          for (let n = 1; n <= Number(repeats); n++) {
            for (const cpu of rates.split(',').map(Number)) await sample(page,load,name,cpu,n,out);
          }
          if (remote) {
            await page.evaluate('window.scrollTerminal.focus()');
            await page.s('Input.insertText', {text:'q'});
            await waitForPage(page, "b.type === 'normal'", 'Pager did not quit');
          }
          await shell.stop();
        } finally { await page.close(); }
      }
    } finally { await browser.close(); }
  } finally { await load.stop(); }
}
if (import.meta.main) await main();

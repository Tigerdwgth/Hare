import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import cdp from './cdp.js';
import { openScenario, watchTraffic, wheel, touchSwipe } from './scroll-benchmark.mts';
import { startScrollLoad } from './scroll-load.mts';
import { measureScroll } from './scroll-trace.mts';

type Page = Awaited<ReturnType<Awaited<ReturnType<typeof cdp.launch>>['newPage']>>;
type Load = Awaited<ReturnType<typeof startScrollLoad>>;
type Case = 'A-live' | 'A-idle' | 'D-terminal';

async function locateTerminal(page: Page) {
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

async function prepare(page: Page, load: Load, fence: string) {
  await load.setOutput(false);
  const rows = Array.from({length: 2150}, (_, i) =>
    '| sample-' + i + ' | \x1b[32m通过\x1b[0m | 数据已验证 |\n');
  await load.writeTerminal(rows.join('') + fence + '\n');
  await page.evaluate(`new Promise((resolve,reject) => {
    const t = window.scrollTerminal, until = performance.now() + 20000;
    function read() {
      const b = t.buffer.active;
      for (let i = b.baseY; i < b.length; i++) {
        if (b.getLine(i).translateToString(true).includes(${JSON.stringify(fence)})) {
          if (b.type !== 'normal' || b.baseY !== t.options.scrollback || b.baseY !== 2000) {
            reject(Error('Expected full 2,000-row normal buffer, got '+b.type+'/'+b.baseY));
            return;
          }
          // Track the initial cursor's absolute line even past eviction. xterm's
          // circular buffer emits the same trims that reposition public markers.
          t.scrollToLine(b.baseY - 300);
          window.scrollOriginalLine = b.baseY + b.cursorY;
          window.scrollTrimObserver = t._core.buffers.normal.lines.onTrim(count => {
            window.scrollOriginalLine -= count;
          });
          resolve(true);
          return;
        }
      }
      if (performance.now() > until) reject(Error('PTY fence did not reach normal buffer: '+b.type+'/'+b.baseY));
      else requestAnimationFrame(read);
    }
    read();
  })`);
}

async function run(page: Page, load: Load, name: Case, cpu: number, repeat: number, out: string) {
  const id = `${name}-${cpu}x-r${repeat}`;
  await prepare(page, load, id + '-ready');
  const mobile = name === 'D-terminal', live = name !== 'A-idle';
  const center = await page.evaluate(`(() => {
    const r = window.scrollTerminal.element.getBoundingClientRect();
    return {x: r.left + r.width / 2, y: r.top + r.height / 2};
  })()`);
  const read = () => page.evaluate(`(() => {
    const b = window.scrollTerminal.buffer.active, markerY = window.scrollOriginalLine;
    return {baseY:b.baseY, viewportY:b.viewportY, markerY, offset:markerY - b.viewportY,
      top:b.getLine(b.viewportY).translateToString(true)};
  })()`);
  await load.setOutput(live);
  await page.s('Emulation.setCPUThrottlingRate', {rate:cpu});
  const before = load.stats();
  const positions = [];
  let traffic: ReturnType<typeof watchTraffic>['counts'];
  const metrics = await measureScroll(page, path.join(out, id + '.json.gz'), async () => {
    const observer = watchTraffic(page, load.sessionName);
    traffic = observer.counts;
    try {
      positions.push(await read());
      for (const sign of mobile ? [1,-1,1,-1] : [1,-1]) {
        if (mobile) await touchSwipe(page, center, sign * 300);
        else await wheel(page, center, -sign * 600);
        await cdp.sleep(mobile ? 170 : 100);
        positions.push(await read());
      }
    } finally { observer.off(); }
  });
  const after = load.stats();
  await page.s('Emulation.setCPUThrottlingRate', {rate:1});
  await page.evaluate('window.scrollTrimObserver.dispose()');
  const sample = {name, cpu, repeat, loadBefore:before, loadAfter:after, positions, traffic:traffic!, metrics};
  await fs.writeFile(path.join(out,id+'.json'), JSON.stringify(sample, null, 2));
  for (let i = 1; i < positions.length; i++) {
    const delta = positions[i].offset - positions[i-1].offset;
    assert(i % 2 ? delta > 0 : delta < 0, id+' failed to move both ways: '+positions.map(p=>p.offset));
  }
  assert(traffic!.statusMessages > 0, id+' missing status updates');
  assert.equal(after.targetRows > before.targetRows, live);
  assert.equal(traffic!.terminalBytes > 0, live);
  if (cpu === 1 && repeat === 1) await page.shot(path.join(out, name + '.png'), {});
  console.log(id, positions.map(p=>p.offset).join('/'), 'p99', metrics.p99Ms, 'long task ms', metrics.longTaskMs);
  return sample;
}

const [out, dist, picks = 'A-live,A-idle,D-terminal', repeats = '3', rates = '1,4'] = process.argv.slice(2);
assert(out && dist, 'Usage: node scroll-zmx.mts OUTPUT DIST [cases] [repeats] [CPU rates]');
await fs.mkdir(out, {recursive:true});
const load = await startScrollLoad(path.resolve(dist), 'zmx');
try {
  const browser = await cdp.launch(['--window-size=1440,1000']);
  try {
    const results = [];
    for (const key of picks.split(',')) {
      assert(key === 'A-live' || key === 'A-idle' || key === 'D-terminal');
      const mobile = key === 'D-terminal';
      const page = await browser.newPage({width:mobile?390:1440,height:mobile?844:900,mobile,isolated:true,scale:1});
      try {
        await load.setOutput(true);
        await openScenario(page,load,key,out);
        await locateTerminal(page);
        for (let n=1; n<=Number(repeats); n++) {
          for (const cpu of rates.split(',').map(Number)) results.push(await run(page,load,key,cpu,n,out));
        }
      } finally { await page.close(); }
    }
    await fs.writeFile(path.join(out,'samples.json'), JSON.stringify(results,null,2));
  } finally { await browser.close(); }
} finally { await load.stop(); }

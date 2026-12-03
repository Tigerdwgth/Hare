// Measure the same trusted input and compositor feedback with a single
// synchronous DOM update, while the dashboard still receives its status load.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import cdp from './cdp.js';
import { openScenario } from './scroll-benchmark.mts';
import { gesture } from './scroll-latency.mts';
import { inputPresentation, type Gesture } from './scroll-latency-probe.mts';
import { startScrollLoad } from './scroll-load.mts';
import { measureScroll } from './scroll-trace.mts';

const [out, dist] = process.argv.slice(2);
assert(out && dist, 'Usage: node scroll-input-control.mts OUTPUT DIST');
await fs.mkdir(out, {recursive: true});
const load = await startScrollLoad(path.resolve(dist), 'zmx');
try {
  const browser = await cdp.launch(['--window-size=1440,1000']);
  try {
    const results = [];
    for (const mobile of [false, true]) {
      const page = await browser.newPage({width:mobile ? 390 : 1440, height:mobile ? 844 : 900, mobile, isolated:true, scale:1});
      try {
        await openScenario(page, load, mobile ? 'D-terminal' : 'A-idle', out);
        await load.setOutput(false);
        await page.evaluate(`(() => {
          const box = document.createElement('div');
          box.className = 'xterm-screen';
          box.style.cssText = 'position:fixed;inset:0;background:white;color:black;z-index:99999;touch-action:none';
          box.innerHTML = '<div class="xterm-rows"><div>Row 1200</div></div>';
          document.body.prepend(box);
          const label = box.firstElementChild.firstElementChild;
          let row = 1200, y;
          const paint = delta => { row += Math.sign(delta); label.textContent = 'Row ' + row; };
          box.addEventListener('pointerdown', e => { y = e.clientY; }, {passive:true});
          box.addEventListener('pointermove', e => { paint(y - e.clientY); y = e.clientY; }, {passive:true});
          box.addEventListener('wheel', e => paint(e.deltaY), {passive:true});
        })()`);
        for (const rate of [1, 4]) {
          await page.s('Emulation.setCPUThrottlingRate', {rate});
          for (let n = 1; n <= 3; n++) {
            const id = (mobile ? 'touch' : 'wheel') + '-' + rate + 'x-r' + n;
            const gestures: Gesture[] = [];
            let metric!: ReturnType<typeof inputPresentation>;
            await measureScroll(page, path.join(out, id + '.json.gz'), async () => {
              for (const sign of [1,-1]) gestures.push(await gesture(page, {x:180,y:350}, mobile, sign));
            }, events => { metric = inputPresentation(events, gestures, false); });
            results.push({id, ...metric});
            console.log(id, 'dispatch p95', metric.dispatchMs.p95, 'presentation p95', metric.inputMs.p95, 'fps', metric.fps);
          }
        }
      } finally { await page.close(); }
    }
    await fs.writeFile(path.join(out, 'results.json'), JSON.stringify(results));
  } finally { await browser.close(); }
} finally { await load.stop(); }

import assert from 'node:assert/strict';
import path from 'node:path';
import cdp from './cdp.js';
import { locateTerminal, openScenario } from './scroll-benchmark.mts';
import { startScrollLoad } from './scroll-load.mts';

const [dist] = process.argv.slice(2);
assert(dist, 'Usage: node scroll-touch-check.mts DIST');
const load = await startScrollLoad(path.resolve(dist), 'zmx');
try {
  const browser = await cdp.launch();
  try {
    const page = await browser.newPage({width:390, height:844, mobile:true, isolated:true, scale:1});
    try {
      await openScenario(page, load, 'D-terminal', path.dirname(dist));
      await locateTerminal(page);
      await load.setOutput(false);
      const rows = Array.from({length:180}, (_, n) => 'row-' + n + ' | \x1b[32m已验证\x1b[0m |\n');
      await load.writeTerminal(rows.join('') + 'touch-ready\n');
      await page.evaluate(`new Promise((resolve,reject) => {
        const t = window.scrollTerminal, deadline = performance.now() + 10000;
        function read() {
          const b = t.buffer.active;
          if (Array.from({length:t.rows}, (_,i) => b.getLine(b.baseY+i)?.translateToString(true)).includes('touch-ready')) {
            t.scrollToLine(b.baseY-80);
            requestAnimationFrame(() => requestAnimationFrame(resolve)); return;
          }
          if (performance.now()>deadline) reject(Error('Missing PTY fence')); else requestAnimationFrame(read);
        }
        read();
      })`);
      const state = () => page.evaluate(`(() => {
        const t = window.scrollTerminal, b = t.buffer.active;
        const rows = t.element.querySelector('.xterm-rows'), first = rows.firstElementChild;
        const reference = t.element.querySelector('.xterm-scrollable-element').getBoundingClientRect();
        return { pos:b.viewportY, top:first.getBoundingClientRect().top-reference.top,
          height:first.getBoundingClientRect().height, text:first.textContent, pageY:window.scrollY,
          last:rows.lastElementChild.textContent, expected:b.getLine(b.viewportY+t.rows).translateToString(true),
          count:rows.children.length, rows:t.rows, x:reference.x+80, y:reference.y+95 };
      })()`);
      const initial = await state();
      const touch = (type:string, dy:number) => page.s('Input.dispatchTouchEvent', {type,
        touchPoints:type === 'touchEnd' ? [] : [{x:initial.x,y:initial.y+dy}]});
      await touch('touchStart', 0);
      for (const dy of [1,2,3,4,5,6,7]) await touch('touchMove', dy);
      const partial = await state();
      const motion = (initial.pos-partial.pos)*initial.height + partial.top-initial.top;
      assert(Math.abs(motion-7)<0.1, 'Seven 1px moves must visibly travel 7px; actual ' + motion);
      assert.equal(partial.last, partial.expected, 'The exposed strip must show the real adjacent history row');
      assert.equal(partial.count, initial.rows+1);
      await touch('touchMove', -26);
      const reversed = await state();
      assert(reversed.pos>initial.pos);
      assert.equal(reversed.last, reversed.expected);
      await touch('touchEnd', 0);
      const settled = await state();
      assert.equal(settled.top, initial.top);
      assert.equal(settled.count, initial.rows);
      assert.equal(settled.pageY, initial.pageY);
      console.log('PASS seven 1px moves, ANSI/CJK edge row, reversal, aligned release and page position');
    } finally { await page.close(); }
  } finally { await browser.close(); }
} finally { await load.stop(); }

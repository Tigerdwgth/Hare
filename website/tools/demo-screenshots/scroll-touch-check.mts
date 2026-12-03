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
      const rows = Array.from({length:2150}, (_, n) => 'row-' + n + ' | \x1b[32m已验证\x1b[0m |\n');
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
      const painted = () => page.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
      const parity = () => page.evaluate(`(() => {
        const t=window.scrollTerminal, b=t.buffer.active;
        return Array.from(t.element.querySelector('.xterm-rows').children).every((node,i)=>
          node.textContent===b.getLine(b.viewportY+i).translateToString(true));
      })()`);
      const touch = (type:string, dy:number) => page.s('Input.dispatchTouchEvent', {type,
        touchPoints:type === 'touchEnd' ? [] : [{x:initial.x,y:initial.y+dy}]});
      await touch('touchStart', 0);
      for (const dy of [1,2,3,4,5,6,7]) await touch('touchMove', dy);
      const partial = await state();
      const motion = (initial.pos-partial.pos)*initial.height + partial.top-initial.top;
      assert(Math.abs(motion-7)<0.1, 'Seven 1px moves must visibly travel 7px; actual ' + motion);
      assert.equal(partial.last, partial.expected, 'The exposed strip must show the real adjacent history row');
      assert.equal(partial.count, initial.rows+1);
      await painted();
      await page.evaluate(`(() => {
        const row=window.scrollTerminal.element.querySelector('.xterm-rows').children[12];
        window.scrollRetainedCell=row.firstChild;
      })()`);
      await touch('touchMove', -26);
      await painted();
      const reversed = await state();
      assert(reversed.pos>initial.pos);
      assert.equal(reversed.last, reversed.expected);
      assert.equal(await page.evaluate('window.scrollRetainedCell.isConnected'), true, 'Overlapping history cells should survive a drag');
      assert.equal(await parity(), true);
      await load.writeTerminal(Array.from({length:48}, (_,i)=>'other-'+i+'\n').join('')+'trim-ready\n');
      await page.evaluate(`new Promise((resolve,reject)=>{
        const t=window.scrollTerminal, end=performance.now()+10000;
        function read(){ const b=t.buffer.active;
          if(b.getLine(b.baseY+b.cursorY-1).translateToString(true)==='trim-ready') resolve(true);
          else if(performance.now()>end) reject(Error('Missing trim fence')); else requestAnimationFrame(read);
        } read();
      })`);
      await painted();
      assert.equal(await parity(), true, 'Incoming output must leave history cells correct');
      await page.evaluate(`(() => { const t=window.scrollTerminal; t.selectLines(t.buffer.active.viewportY+2,t.buffer.active.viewportY+3); })()`);
      await touch('touchMove', -42);
      await painted();
      assert.equal(await page.evaluate("!!document.querySelector('.xterm-selection div')"),true);
      assert.equal(await parity(), true);
      await page.evaluate('window.scrollTerminal.clearSelection()');
      await painted();
      assert.equal(await page.evaluate("!!document.querySelector('.xterm-selection div')"),false);
      assert.equal(await parity(), true);
      await touch('touchEnd', 0);
      const settled = await state();
      assert.equal(settled.top, initial.top);
      assert.equal(settled.count, initial.rows);
      assert.equal(settled.pageY, initial.pageY);
      const changed = await page.evaluate(`new Promise(resolve => {
        const t=window.scrollTerminal, row=t.element.querySelector('.xterm-rows').children[1];
        const cell=row.firstChild;
        t.options.fontWeight='bold';
        requestAnimationFrame(()=>requestAnimationFrame(()=>resolve({retained:cell.isConnected, weight:getComputedStyle(row.firstChild).fontWeight})));
      })`);
      assert.equal(changed.retained,false, 'A changed font must invalidate cached history');
      assert.equal(changed.weight,'700');
      await page.evaluate("window.scrollTerminal.options.fontWeight='normal'");
      await painted();
      assert.equal(await parity(),true);
      console.log('PASS seven 1px moves, ANSI/CJK edge row, reversal, aligned release and page position');
      await touch('touchStart', 0);
      await touch('touchMove', 5);
      await page.evaluate(`(() => { const t=window.scrollTerminal; t.resize(t.cols,t.rows-1); })()`);
      const resized = await state();
      assert.equal(resized.count, resized.rows, 'Resize must align the gesture with the new grid');
      assert.equal(resized.top, initial.top);
      await page.evaluate(`window.scrollTerminal.resize(window.scrollTerminal.cols, ${initial.rows})`);
      await touch('touchMove', 8);
      const size = await page.evaluate('[window.scrollTerminal.cols, window.scrollTerminal.rows]');
      const deadline = Date.now() + 10000;
      while (String(await load.paneSize()) !== String(size)) {
        assert(Date.now() < deadline, 'Pager PTY and browser grid did not converge');
        await cdp.sleep(40);
      }
      const shell = await load.startInteractiveShell();
      await shell.startPager(false);
      const waitRow = (expected:number) => page.evaluate(`new Promise((resolve,reject) => {
        const t=window.scrollTerminal, end=performance.now()+10000;
        function read() {
          const top=t.element.querySelector('.xterm-rows').firstElementChild.textContent;
          if (t.buffer.active.type==='alternate' && t.modes.mouseTrackingMode==='none'
              && top.startsWith('Row ${expected} |')) resolve(true);
          else if (performance.now()>end) reject(Error('Expected pager row ${expected}; got '+top));
          else requestAnimationFrame(read);
        }
        read();
      })`);
      await waitRow(1200);
      await touch('touchEnd', 0);
      const sent:string[] = [];
      page.on('Network.webSocketFrameSent', ({response}) => {
        if (response.opcode !== 1) return;
        const message=JSON.parse(response.payloadData);
        if (message.type==='terminal_input') sent.push(Buffer.from(message.data,'base64').toString());
      });
      await touch('touchStart', 0);
      await touch('touchMove', initial.height*3);
      await touch('touchEnd', 0);
      assert.deepEqual(sent, ['\x1bOA'.repeat(3)]);
      await waitRow(1197);
      await touch('touchStart', 0);
      await touch('touchMove', -initial.height*3);
      await touch('touchEnd', 0);
      assert.deepEqual(sent, ['\x1bOA'.repeat(3), '\x1bOB'.repeat(3)]);
      await waitRow(1200);
      console.log('PASS resize, normal-to-alternate switch and bidirectional arrows in less without mouse tracking');
    } finally { await page.close(); }
  } finally { await browser.close(); }
} finally { await load.stop(); }

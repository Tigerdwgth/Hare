// node scroll-terminal-check.mts BUILT_FRONTEND OUTPUT_DIRECTORY
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import cdp from './cdp.js';
import { locateTerminal } from './scroll-benchmark.mts';
import { startScrollLoad } from './scroll-load.mts';

const [dist, out] = process.argv.slice(2);
const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const lines = ['COPY-SELECTION', '## Batch · 回归检查', '| sample | status | result |',
  '|:-------|-------:|:-------|', '| sample-1 | passed | 数据已验证 |',
  'Long Markdown line with a narrow table and wide characters. '.repeat(4) + 'END-WRAP', 'END-CELLS'];
const sample = lines.map((line, i) => i === 1 ? '\x1b[1;36m' + line + '\x1b[0m' : line.replace('passed', '\x1b[32mpassed\x1b[0m')).join('\n');
async function until(ok: () => boolean | Promise<boolean>, label: string) {
  const deadline = Date.now() + 12000;
  while (!await ok()) {
    if (Date.now() > deadline) throw new Error('Missing ' + label);
    await cdp.sleep(50);
  }
}

async function main() {
  await fs.mkdir(out, { recursive: true });
  const f = await startScrollLoad(dist);
  try {
    const browser = await cdp.launch();
    try {
      const p = await browser.newPage({ width: 1440, height: 900, scale: 1 });
      await p.s('Network.setBlockedURLs', { urls: ['*://fonts.googleapis.com/*'] });
      await p.s('Browser.grantPermissions', { origin: f.url, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });
      await p.goto(f.url + '/favicon-32.png', 0);
      await p.evaluate('Object.assign(localStorage, ' + JSON.stringify({token: f.token, 'hare:locale':'zh-CN', theme:'dark', viewMode:'terminal'}) + '); true');
      await p.goto(f.url + '/?open=' + encodeURIComponent('workbox::' + f.sessionName), 0);
      await p.waitForEl('.xterm-rows > div span');
      await locateTerminal(p);
      const historyPosition = () => p.evaluate('window.scrollTerminal.buffer.active.baseY - window.scrollTerminal.buffer.active.viewportY');
      await p.evaluate('document.fonts.ready.then(() => true)');
      await f.setOutput(false);
      const readRows = () => p.evaluate(`Array.from(document.querySelectorAll('.xterm-rows > div'), el => el.textContent.replaceAll('\u00a0', ' ').trimEnd())`);
      await f.writeTerminal('READY-FOR-SAMPLE');
      await until(async () => (await readRows()).some((line: string) => line.includes('READY-FOR-SAMPLE')), 'terminal attach');
      // The initial attach may reflow saved history when the final grid size arrives.
      // Push it outside the visible grid before measuring only the known next write.
      await f.writeTerminal('\x1b[?25l' + '\n'.repeat(120) + '\x1b[H\x1b[2J');
      await until(async () => (await readRows()).every((r: string) => !r), 'clear screen');
      const pty: Buffer[] = [];
      const off = p.on('Network.webSocketFrameReceived', ({ response }) => {
        if (response.opcode !== 1) return;
        const message = JSON.parse(response.payloadData);
        if (message.type === 'pty_data' && message.sessionId === f.sessionName) pty.push(Buffer.from(message.data, 'base64'));
      });
      await f.writeTerminal(sample);
      await until(async () => (await readRows()).includes('END-CELLS'), 'full deterministic sample');
      off();
      const rows: string[] = await readRows(), payload = Buffer.concat(pty);
      assert.equal(rows[0], lines[0]);
      assert.equal(rows.filter(Boolean).join('').replaceAll(' ', ''), lines.join('').replaceAll(' ', ''));
      assert(payload.length > 0);
      const clip = await p.evaluate(`(() => {
        const { x, y, width, height } = document.querySelector('.xterm-screen').getBoundingClientRect();
        return { x, y, width, height };
      })()`);
      await p.shot(path.join(out, 'terminal.png'), {clip});
      const row = await p.evaluate(`(() => {
        const first = document.querySelector('.xterm-rows > div:first-child');
        const range = document.createRange();
        range.selectNodeContents(first);
        const rect = range.getBoundingClientRect();
        return { x: rect.x, y: rect.y + rect.height / 2, width: rect.width };
      })()`);
      await p.s('Page.bringToFront');
      const start = {x:row.x + 1, y:row.y};
      await p.s('Input.dispatchMouseEvent', {type:'mousePressed', ...start, button:'left', buttons:1, clickCount:1});
      for (let i = 1; i <= 10; i++) await p.s('Input.dispatchMouseEvent', {
        type:'mouseMoved', x:start.x + row.width*i/10, y:start.y, button:'left', buttons:1,
      });
      await p.s('Input.dispatchMouseEvent', {type:'mouseReleased', x:start.x + row.width, y:start.y, button:'left', buttons:0, clickCount:1});
      await until(async () => await p.evaluate('navigator.clipboard.readText()') === lines[0], 'drag selection in clipboard');

      // The distance from the bottom grows as new output arrives. Check the actual row contents.
      await f.writeTerminal('\n' + Array.from({length:240}, (_, i) => 'history-' + i).join('\n') + '\nFOLLOW-START');
      await until(async () => (await readRows()).includes('FOLLOW-START'), 'follow at bottom');
      const x = clip.x + clip.width / 2, y = clip.y + clip.height / 2;
      for (let i = 0; i < 5; i++) await p.s('Input.dispatchMouseEvent', {type:'mouseWheel', x, y, deltaX:0, deltaY:-110});
      await until(async () => await historyPosition() > 0, 'xterm scrollback');
      await until(async () => !(await readRows()).includes('FOLLOW-START'), 'historical viewport');
      const atScroll = f.stats().targetRows;
      await f.setOutput(true);
      await until(() => f.stats().targetRows >= atScroll + 100, 'active output during scrolling');
      const frozen = (await readRows()).slice(2, 8);
      assert(frozen.every((row: string) => /^history-\d+$/.test(row)));
      const before = f.stats().targetRows;
      await until(() => f.stats().targetRows >= before + 100, 'one hundred new rows');
      await f.setOutput(false);
      const produced = f.stats().targetRows - before;
      assert.deepEqual((await readRows()).slice(2, 8), frozen);
      assert(await historyPosition() > 0);
      await p.clickEl('button[title="回到最新输出"]');
      await until(async () => await historyPosition() === 0, 'return to latest');
      await f.writeTerminal('\nFOLLOW-END');
      await until(async () => (await readRows()).includes('FOLLOW-END'), 'resumed output');
      const result = { colsAndRows: { width:clip.width, height:clip.height, rows:rows.length }, inputBytes:Buffer.byteLength(sample),
        inputSha256:sha(sample), ptyBytes:payload.length, ptySha256:sha(payload), cellsSha256:sha(JSON.stringify(rows)), rows,
        copied:lines[0], frozen, receivedWhileFrozen:produced, atBottom:await historyPosition(), latest:'FOLLOW-END' };
      await fs.writeFile(path.join(out,'result.json'), JSON.stringify(result, null, 2) + '\n');
      console.log('PASS terminal cell content, clipboard selection, stable history during output and return to latest', result.cellsSha256);
    } finally { await browser.close(); }
  } finally { await f.stop(); }
}
await main();

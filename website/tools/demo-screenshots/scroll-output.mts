// Run only inside a private demo pane. Commands arrive over a Unix socket so
// pausing the stream never injects keys into the terminal under measurement.
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const [dir, id, hookScript] = process.argv.slice(2);
const conversation = randomUUID();
const control = net.createServer();
let line = 0;
let live = id !== 'demo-01';
function block() {
  const n = ++line;
  return [
    `\x1b[1;36m## Batch ${n % 1000}\x1b[0m · 回归检查`,
    '| sample | status | result |',
    '|:-------|-------:|:-------|',
    `| sample-${n % 64} | \x1b[32mpassed\x1b[0m | 数据已验证 |`,
    '- Compare the new Markdown table with the previous report, including long lines that wrap on a narrow screen.',
  ].join('\n') + '\n';
}
function write(text: string) {
  return new Promise<void>((resolve, reject) => process.stdout.write(text, err => err ? reject(err) : resolve()));
}
async function main() {
  await write(Array.from({ length: 500 }, block).join(''));
  const counter = id === 'demo-01' ? fs.openSync(path.join(dir, 'target-rows'), 'w') : null;
  const bytes = Buffer.alloc(8);
  function count() {
    if (counter === null) return;
    bytes.writeBigUInt64LE(BigInt(line * 5));
    fs.writeSync(counter, bytes, 0, bytes.length, 0);
  }
  count();
  let busy = false;
  setInterval(async () => {
    if (!live || busy) return;
    busy = true;
    try {
      await write(block() + block());
      count();
    } finally { busy = false; }
  }, 40);
  control.on('connection', socket => {
    const lines = readline.createInterface({ input: socket });
    lines.on('line', async command => {
      const { running, fill, text, size, shell } = JSON.parse(command);
      if (size) {
        socket.end(JSON.stringify(process.stdout.getWindowSize()) + '\n');
        return;
      }
      if (typeof running === 'boolean') live = running;
      if (typeof text === 'string') await write(text);
      if (shell) {
        const rc = path.join(dir, 'bashrc');
        fs.writeFileSync(rc, 'PS1="shell$ "\nprintf ready > "$TMPDIR/shell-ready"\n');
        const child = spawn('/bin/bash', ['--noprofile', '--rcfile', rc, '-i'], {
          env: {...process.env, HISTFILE:'/dev/null'}, stdio:'inherit',
        });
        child.once('exit', () => fs.writeFileSync(path.join(dir,'shell-exited'),''));
        await once(child, 'spawn');
      }
      // Exactly one terminal row each, including after the phone has resized the pane.
      if (fill) {
        const rows = ['\x1b[1;36m## 批次校验\x1b[0m', '| sample | 结果 |', '|:-------|-----:|',
          '| A | \x1b[32m通过\x1b[0m |', '| B | \x1b[32m通过\x1b[0m |', '- Summary complete'];
        await write(Array.from({ length: fill }, (_, i) => rows[i % rows.length] + '\n').join(''));
      }
      // Queue behind any pending PTY write before acknowledging a pause.
      await write('');
      socket.end('ok\n');
    });
  });
  control.listen(path.join(dir, id + '.sock'));
  // Exercise the same hooks/status.js -> daemon -> relay path as the website demos.
  // Node restores inherited TTY attributes at exit. A concurrent hook must
  // never restore cooked mode over the foreground program's raw-mode input.
  const hookErrors = fs.openSync(path.join(dir, id + '-hooks.log'), 'a');
  let running = false;
  setInterval(() => {
    running = !running;
    const hook = spawn(process.execPath, [hookScript], { stdio: ['pipe', 'ignore', hookErrors] });
    hook.stdin.end(JSON.stringify({ session_id: conversation, cwd: process.cwd(), hare_agent: 'claude',
      hook_event_name: running ? 'UserPromptSubmit' : 'Stop' }));
  }, 700);
  await once(control, 'listening');
  fs.writeFileSync(path.join(dir, id + '.ready'), '');
}
main().catch(err => { console.error(err); process.exitCode = 1; });

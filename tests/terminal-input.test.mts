// Whatever a person types in the web terminal reaches the program once and in order, whoever else is attached.
// zmx gives one client the lead: it sets the size, and it alone may send bytes that zmx does not recognise as typing
// (Chinese text, emoji, Esc, Ctrl+C, arrows). It drops those bytes when they come from any other client.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { TestContext } from 'node:test';
import nodePty from 'node-pty';
import ptyManager from '../lib/pty-manager.js';
import * as proc from '../lib/terminal/proc.mts';
import { SessionInput } from '../lib/terminal/zmx-input.mts';
import * as zmx from '../lib/terminal/zmx-backend.mts';
import { attachEnv } from '../lib/terminal/zmx-exec.mts';
import { createIsolatedZmx, zmxSkipReason } from './helpers/isolated-zmx.mts';

interface Viewer { cols?: number; rows?: number; attachOnly?: boolean; command?: string[]; cwd?: string; onData(data: string): void }
type Manager = Omit<InstanceType<typeof ptyManager.PtyManager>, 'create'> & { create(sessionId: string, viewer: Viewer): Promise<{ isNew: boolean } | null> };

const skip = zmxSkipReason();
const iso = skip ? null! : createIsolatedZmx('hzin-')!;
if (iso) iso.useInProcess();
after(() => iso?.kill());

/** A full-screen program: raw mode, records every byte it reads, prints its size when it changes. Each read costs it `work` ms. */
function program(name: string, work = 0) {
  const log = path.join(iso.dir, `${name}.in`);
  fs.writeFileSync(log, '');
  const source = `process.stdin.setRawMode(true);
    process.stdin.on('data', d => {
      for (const until = performance.now() + ${work}; performance.now() < until;);
      require('fs').appendFileSync(${JSON.stringify(log)}, d);
    });
    process.stdout.on('resize', () => process.stdout.write('size ' + process.stdout.columns + 'x' + process.stdout.rows + '\\r\\n'));
    process.stdout.write('READY\\r\\n')`;
  return { argv: [process.execPath, '-e', source], received: () => fs.readFileSync(log, 'utf8'), clear: () => fs.writeFileSync(log, '') };
}

function manager(t: TestContext) {
  const mgr = new ptyManager.PtyManager() as Manager;
  t.after(() => mgr.destroyAll());
  return mgr;
}

/** The user's own terminal: a native `zmx attach`. */
async function ownTerminal(t: TestContext, name: string, size = { cols: 70, rows: 20 }) {
  const client = nodePty.spawn(iso.real, ['attach', name], { name: 'xterm-256color', ...size, env: attachEnv() });
  let output = '';
  client.onData(data => { output += data; });
  t.after(() => { try { client.kill(); } catch { /* already gone */ } });
  await t.waitFor(() => assert.match(output, /READY/), { timeout: 5000 });
  return client;
}

const arrives = async (t: TestContext, received: () => string, expected: string) => {
  await t.waitFor(() => assert.equal(received(), expected), { timeout: 3000 });
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(received(), expected, 'nothing arrives twice');
};

test('text typed while a slow earlier client is still leaving is not lost', { skip }, async t => {
  const app = program('late');
  iso.start('cc-late', app.argv);
  // The machine is busy: the client that leads the session is still there when the page opens it, and goes a moment later
  const earlier = await ownTerminal(t, 'cc-late');
  process.kill(earlier.pid, 'SIGSTOP');
  earlier.kill();
  const mgr = manager(t);
  let shown = '';
  mgr.create('late', { cols: 48, rows: 38, attachOnly: true, onData: d => { shown += d; } });
  await t.waitFor(() => assert.match(shown, /READY/), { timeout: 5000 });
  const gone = new Promise(resolve => earlier.onExit(resolve));
  process.kill(earlier.pid, 'SIGCONT');
  await gone;
  mgr.write('late', '暗号是什么');
  await new Promise(resolve => setTimeout(resolve, 100));
  mgr.write('late', '\r');
  await arrives(t, app.received, '暗号是什么\r');
});

test('a session rebuilt after a crash takes the text and the size of the page that waited for it', { skip }, async t => {
  const app = program('rebuilt');
  assert.deepEqual(await zmx.createShellSession('cc-rebuilt', { argv: app.argv, cwd: iso.dir }), { ok: true });
  const mgr = manager(t);
  let shown = '';
  // The page asked once when it opened and again when the machine came back
  for (let i = 0; i < 2; i++) mgr.create('rebuilt', { cols: 48, rows: 38, attachOnly: true, onData: d => { shown += d; } });
  await t.waitFor(() => assert.match(shown, /READY/), { timeout: 5000 });
  mgr.write('rebuilt', '暗号是什么');
  mgr.write('rebuilt', '\r');
  await arrives(t, app.received, '暗号是什么\r');
  mgr.resize('rebuilt', 48, 42);
  await t.waitFor(() => assert.match(shown.slice(shown.lastIndexOf('size')), /^size 48x42/), { timeout: 3000 });
});

test('every key reaches the program while the user\'s own terminal leads the session', { skip }, async t => {
  const app = program('desk');
  iso.start('cc-desk', app.argv);
  const desk = await ownTerminal(t, 'cc-desk');
  const mgr = manager(t);
  let shown = '';
  mgr.create('desk', { cols: 48, rows: 38, attachOnly: true, onData: d => { shown += d; } });
  await t.waitFor(() => assert.match(shown, /READY/), { timeout: 5000 });
  for (const key of ['你好', '😀', 'é', '\x1b', '\x1b[A', '\x1bOB', '\x03', '\x7f', '\x1b[200~粘贴\x1b[201~', '\x1b[<64;3;4M', '\x1b[1;2S', '\r', 'a']) {
    desk.write('d');
    await t.waitFor(() => assert.ok(app.received().endsWith('d')), { timeout: 3000 });
    app.clear();
    mgr.write('desk', key);
    await arrives(t, app.received, key);
  }
  // Typing an ordinary key takes the size back from the terminal left open at the desk
  await t.waitFor(() => assert.match(shown.slice(shown.lastIndexOf('size')), /^size 48x38/), { timeout: 3000 });
  // Replies of a terminal that only watches would answer the program a second time
  desk.write('d');
  await t.waitFor(() => assert.ok(app.received().endsWith('d')), { timeout: 3000 });
  app.clear();
  for (const reply of ['\x1b[?62;4c', '\x1b[>0;276;0c', '\x1b[3;1R', '\x1b]11;rgb:0000/0000/0000\x1b\\', '\x1b[?1;0;256S', '\x1b[I', '\x1b[O']) mgr.write('desk', reply);
  mgr.write('desk', '完');
  await arrives(t, app.received, '完');
});

test('replies of the leading web terminal reach the program', { skip }, async t => {
  const app = program('reply');
  const mgr = manager(t);
  let shown = '';
  mgr.create('reply', { cols: 80, rows: 24, command: app.argv, onData: d => { shown += d; } });
  await t.waitFor(() => assert.match(shown, /READY/), { timeout: 10_000 });
  await new Promise(resolve => setTimeout(resolve, 300));
  mgr.write('reply', '\x1b[?62;4c');
  mgr.write('reply', '\x1b]11;rgb:0000/0000/0000\x1b\\');
  await arrives(t, app.received, '\x1b[?62;4c\x1b]11;rgb:0000/0000/0000\x1b\\');
});

test('replies reach a new program while the client that created its session is slow to leave', { skip }, async t => {
  const app = program('newborn');
  const bin = fs.mkdtempSync(path.join(iso.dir, 'bin-'));
  // A real zmx whose attach client needs half a second to go, as on a stalled machine
  fs.writeFileSync(path.join(bin, 'zmx'), `#!/bin/bash
[ "$1" = attach ] || exec '${iso.real}' "$@"
'${iso.real}' "$@" <&0 & child=$!
trap 'sleep 0.5; kill -HUP $child; wait $child; exit' HUP
while kill -0 $child 2>/dev/null; do wait $child; done
`, { mode: 0o755 });
  const PATH = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${PATH}`;
  t.after(() => { process.env.PATH = PATH; });
  const mgr = manager(t);
  let shown = '';
  mgr.create('newborn', { cols: 80, rows: 24, command: app.argv, onData: d => { shown += d; } });
  await t.waitFor(() => assert.match(shown, /READY/), { timeout: 10_000, interval: 5 });
  mgr.write('newborn', '\x1b[?62;4c');
  mgr.write('newborn', '\x1b]11;rgb:0000/0000/0000\x1b\\');
  await arrives(t, app.received, '\x1b[?62;4c\x1b]11;rgb:0000/0000/0000\x1b\\');
  await new Promise(resolve => setTimeout(resolve, 600));
  mgr.write('newborn', '\x1b[?1;2c');
  await arrives(t, app.received, '\x1b[?62;4c\x1b]11;rgb:0000/0000/0000\x1b\\\x1b[?1;2c');
});

test('input follows the web terminal when a command inside it switches to another session', { skip }, async t => {
  const target = program('target');
  iso.start('cc-target', target.argv);
  const mgr = manager(t);
  let shown = '';
  mgr.create('from', { cols: 80, rows: 24, command: ['/bin/sh'], onData: d => { shown += d; } });
  await new Promise(resolve => setTimeout(resolve, 500));
  mgr.write('from', `'${iso.real}' attach cc-target\r`);
  await t.waitFor(() => assert.match(shown, /READY/), { timeout: 5000 });
  mgr.write('from', '你好');
  mgr.write('from', '\r');
  await arrives(t, target.received, '你好\r');
});

test('switching to a session that does not exist yet opens it in the directory of the current one', { skip }, async t => {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(iso.dir, '目录 ')));
  const mgr = manager(t);
  let shown = '';
  mgr.create('origin', { cols: 80, rows: 24, cwd, command: ['/bin/sh'], onData: d => { shown += d; } });
  await new Promise(resolve => setTimeout(resolve, 500));
  mgr.write('origin', `'${iso.real}' attach cc-brandnew\r`);
  await t.waitFor(() => assert.ok(iso.names().includes('cc-brandnew')), { timeout: 5000 });
  await new Promise(resolve => setTimeout(resolve, 1000));
  shown = '';
  mgr.write('origin', 'echo "[$ZMX_SESSION|$PWD]"\r');
  await t.waitFor(() => assert.ok(shown.includes(`[cc-brandnew|${cwd}]`), shown), { timeout: 5000 });
});

test('switching works from a directory whose name the shell reports without escaping it', { skip }, async t => {
  const existing = program('existing');
  iso.start('cc-existing', existing.argv);
  const base = fs.realpathSync(fs.mkdtempSync(path.join(iso.dir, 'raw-')));
  // The last one reads as another directory, which does not exist: the new session starts at home, as with zmx itself
  for (const [i, dir, opens] of [[1, '100%', '100%'], [2, '100% 完成', '100% 完成'], [3, 'a%20b', null]] as const) {
    const cwd = path.join(base, dir);
    fs.mkdirSync(cwd);
    const mgr = manager(t);
    let shown = '';
    const id = `raw${i}`;
    const open = () => mgr.create(id, { cols: 200, rows: 24, cwd, command: ['/bin/sh'], onData: d => { shown += d; } });
    open();
    await new Promise(resolve => setTimeout(resolve, 500));
    mgr.write(id, `printf '\\033]7;file://%s%s\\033\\\\' "$(hostname)" "$PWD"; echo re""ported\r`);
    await t.waitFor(() => assert.match(shown, /reported/), { timeout: 5000 });
    shown = '';
    mgr.write(id, `'${iso.real}' attach cc-existing\r`);
    await t.waitFor(() => assert.match(shown, /READY/), { timeout: 5000 });
    existing.clear();
    mgr.write(id, '你好');
    await arrives(t, existing.received, '你好');
    open();   // back to the session itself
    await t.waitFor(() => assert.match(shown.slice(shown.lastIndexOf('READY')), /reported/), { timeout: 5000 });
    mgr.write(id, `'${iso.real}' attach cc-fresh${i}\r`);
    await t.waitFor(() => assert.ok(iso.names().includes(`cc-fresh${i}`)), { timeout: 5000 });
    await new Promise(resolve => setTimeout(resolve, 1000));
    shown = '';
    mgr.write(id, 'echo "[$ZMX_SESSION|$PWD]"\r');
    await t.waitFor(() => assert.ok(shown.includes(`[cc-fresh${i}|${opens ? path.join(base, opens) : os.homedir()}]`), shown), { timeout: 5000 });
  }
});

/** Every line differs, so that a missing piece shows where it was. */
const paste = (bytes: number) => {
  let text = '\x1b[200~';
  for (let line = 0; text.length < bytes; line++) text += `${line} lorem ipsum dolor sit amet\r`;
  return `${text.slice(0, bytes - 6)}\x1b[201~`;
};

/** zmx holds 256 KiB for a program that has not read them yet, and only its log tells when it drops the rest. */
const arrivesWhole = async (t: TestContext, name: string, received: () => string, expected: string) => {
  // Input is paced at 100 KB/s after the first 128 KB: 1 MB takes 9 s
  await t.waitFor(() => assert.equal(received().length, expected.length), { timeout: 20_000 });
  const got = received();
  const dropped = fs.readFileSync(path.join(iso.dir, 'logs', `cc-${name}.log`), 'utf8').match(/input dropped/g);
  assert.equal(dropped, null, `${got.length} of ${expected.length} arrived`);
  const at = [...expected].findIndex((char, i) => got[i] !== char);
  assert.equal(at, -1, `differs at ${at} of ${expected.length}: ${JSON.stringify(got.slice(at - 5, at + 20))}`);
};

for (const [title, bytes, work, frame] of [
  ['a paste of 1 MB arrives whole, and what follows it stays behind it', 1 << 20, 0, Infinity],
  ['a long paste in many small parts arrives whole in a program that needs time for each', 336_000, 1, 1000],
] as const) test(title, { skip }, async t => {
  const name = `paste${work}`;
  const app = program(name, work);
  iso.start(`cc-${name}`, app.argv);
  const mgr = manager(t);
  let shown = '';
  mgr.create(name, { cols: 80, rows: 24, attachOnly: true, onData: d => { shown += d; } });
  await t.waitFor(() => assert.match(shown, /READY/), { timeout: 5000 });
  const text = paste(bytes);
  for (let at = 0; at < text.length; at += frame) mgr.write(name, text.slice(at, at + frame));
  mgr.write(name, '尾');
  mgr.write(name, '\r');
  await arrivesWhole(t, name, app.received, `${text}尾\r`);
});

test('a long paste still arrives whole when the tab closes or the session is renamed, before what is typed next', { skip }, async t => {
  const app = program('cut');
  iso.start('cc-cut', app.argv);
  const mgr = manager(t);
  const open = async (name: string) => {
    let shown = '';
    mgr.create(name, { cols: 80, rows: 24, attachOnly: true, onData: d => { shown += d; } });
    await t.waitFor(() => assert.match(shown, /READY/), { timeout: 5000 });
  };
  const text = paste(400_000);
  await open('cut');
  mgr.write('cut', text);
  mgr.destroy('cut');
  await open('cut');
  mgr.write('cut', '再打开\r');
  await arrivesWhole(t, 'cut', app.received, `${text}再打开\r`);
  app.clear();
  mgr.write('cut', text);
  assert.equal((await mgr.renameSession('cut', '改名')).ok, true);
  await open('改名');
  mgr.write('改名', '改名后\r');
  await arrivesWhole(t, 'cut', app.received, `${text}改名后\r`);
});

test('what is typed in a reopened tab waits for the last bytes typed in the closed one', { skip }, async t => {
  const app = program('tail');
  iso.start('cc-tail', app.argv);
  const mgr = manager(t);
  let shown = '';
  const open = () => mgr.create('tail', { cols: 80, rows: 24, attachOnly: true, onData: d => { shown += d; } });
  // Input goes in messages of 4096 bytes and an 8-byte header, and zmx reads 4096 bytes at a time, from its newest client first.
  // So the last message here takes it two reads, and the text of the new connection would get in between
  const text = paste(12 * 4096 + 4092);
  open();
  await t.waitFor(() => assert.match(shown, /READY/), { timeout: 5000 });
  for (let round = 0; round < 5; round++) {
    app.clear();
    mgr.write('tail', text);
    mgr.destroy('tail');
    open();
    mgr.write('tail', '再打开\r');
    await arrivesWhole(t, 'tail', app.received, `${text}再打开\r`);
  }
});

test('keys typed just before the tab closes or the session is renamed are delivered by a busy session', { skip }, async t => {
  const app = program('leave');
  iso.start('cc-leave', app.argv);
  const mgr = manager(t);
  const open = async () => {
    let shown = '';
    mgr.create('leave', { cols: 80, rows: 24, attachOnly: true, onData: d => { shown += d; } });
    await t.waitFor(() => assert.match(shown, /READY/), { timeout: 5000 });
  };
  const { pid } = zmx.findByName('cc-leave', await zmx.list())!;
  const server = (await proc.processRows()).find(row => row.pid === pid)!.ppid;
  for (const [text, leave] of [
    ['关了标签', () => mgr.destroy('leave')],
    ['另一台设备', () => mgr.create('leave', { cols: 90, rows: 24, attachOnly: true, onData() {} })],
  ] as const) {
    await open();
    app.clear();
    process.kill(server, 'SIGSTOP');
    try {
      mgr.write('leave', text);
      leave();
    } finally { process.kill(server, 'SIGCONT'); }
    await arrives(t, app.received, text);
  }
  app.clear();
  mgr.write('leave', '改名前');
  assert.equal((await mgr.renameSession('leave', '新名字')).ok, true);
  await arrives(t, app.received, '改名前');
  let shown = '';
  mgr.create('新名字', { cols: 64, rows: 24, attachOnly: true, onData: d => { shown += d; } });
  mgr.write('新名字', '改名后');
  mgr.write('新名字', '\r');
  await arrives(t, app.received, '改名前改名后\r');
  await t.waitFor(() => assert.match(shown, /size 64x24/), { timeout: 3000 });
});

test('Ctrl+C gets through at once while a program floods the screen, also right after a reload or a paste', { skip }, async t => {
  const log = path.join(iso.dir, 'flood.in');
  fs.writeFileSync(log, '');
  iso.start('cc-flood', ['bash', '-c', 'stty raw -echo; yes "$(head -c 900 /dev/zero | tr "\\0" x)" & exec cat > "$0"', log]);
  const mgr = manager(t);
  let bytes = 0;
  const open = () => mgr.create('flood', { cols: 80, rows: 24, attachOnly: true, onData: d => { bytes += d.length; } });
  open();
  await t.waitFor(() => assert.ok(bytes > 1e6), { timeout: 5000 });
  const text = 'y'.repeat(5000);
  for (const before of [() => { mgr.destroy('flood'); open(); }, () => mgr.write('flood', text)]) {
    // The daemon is busy with something else for a second, and the output of that time waits in zmx
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
    const length = fs.statSync(log).size, pressed = performance.now();
    before();
    mgr.write('flood', '\x03');
    while (!fs.readFileSync(log, 'latin1').slice(length).includes('\x03')) {
      assert.ok(performance.now() - pressed < 2000, 'Ctrl+C waits behind the output');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    t.diagnostic(`${Math.round(performance.now() - pressed)} ms`);
  }
});

test('a paste that is still on its way counts as somebody typing, also after the tab is closed', { skip }, async t => {
  const app = program('typing');
  iso.start('cc-typing', app.argv);
  const mgr = manager(t);
  let shown = '';
  mgr.create('typing', { cols: 80, rows: 24, attachOnly: true, onData: d => { shown += d; } });
  await t.waitFor(() => assert.match(shown, /READY/), { timeout: 5000 });
  mgr.write('typing', paste(100_000));
  assert.equal(SessionInput.pacedAt('cc-typing'), 0, 'what goes out at once is dated by whoever wrote it');
  mgr.write('typing', paste(200_000));
  mgr.destroy('typing');
  for (let length = 0; length < 250_000; length = app.received().length) {
    await new Promise(resolve => setTimeout(resolve, 20));
    if (length > 100_000) assert.ok(Date.now() - SessionInput.pacedAt('cc-typing') < 1000, 'the last part went out just now');
  }
  await t.waitFor(() => assert.equal(app.received().length, 300_000), { timeout: 10_000 });
});

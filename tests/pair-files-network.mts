// 手动运行 node --test tests/pair-files-network.mts。需要访问 Tailcat 公共 DERP。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { CLI, until } from './helpers/daemon-rig.mts';
import { stopChild } from './helpers/stop-child.mts';
import { ensureBinary } from '../lib/tailcat.mts';

test('两台未配对的机器直接收发多个文件，不改 Dashboard 配对记录', { timeout: 180000 }, async (t) => {
  ensureBinary();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-send-'));
  const name = '实验 数据.bin';
  const src = path.join(dir, name);
  const dest = path.join(dir, 'inbox');
  fs.mkdirSync(dest);
  fs.writeFileSync(path.join(dest, name), 'original');
  fs.writeFileSync(src, randomBytes(21 * 1024 * 1024 + 17));
  fs.writeFileSync(path.join(dir, 'empty'), '');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  function run(args: string[], input = '') {
    const home = path.join(dir, args[0]);
    fs.mkdirSync(home);
    const env = { ...process.env, HOME: home, HARE_HOME: home };
    const proc = spawn(process.execPath, [CLI, 'pair', ...args], { cwd: dir, env });
    const done = once(proc, 'close');
    let out = '';
    proc.stdout.on('data', (d) => out += d);
    proc.stderr.on('data', (d) => out += d);
    proc.stdin.end(input + '\n');
    t.after(() => stopChild(proc));
    return { done, log: () => out, home };
  }
  const sender = run(['send', name, 'empty']);
  const key = await until(() => sender.log().match(/harefile_[A-Za-z0-9_-]{22}/)?.[0], '发送端签发接收码', 30000, sender.log);
  const receiver = run(['recv', dest], key);
  const [[sent], [received]] = await Promise.all([sender.done, receiver.done]);
  assert.equal(received, 0, receiver.log());
  assert.equal(sent, 0, sender.log().replace(key, '***'));
  assert.match(sender.log(), /已确认保存/);
  assert.equal(fs.readFileSync(path.join(dest, name), 'utf8'), 'original');
  assert.ok(fs.readFileSync(src).equals(fs.readFileSync(path.join(dest, '实验 数据-1.bin'))));
  assert.equal(fs.statSync(path.join(dest, 'empty')).size, 0);
  assert.equal(fs.readdirSync(dest).length, 3);
  for (const { home } of [sender, receiver]) assert.equal(fs.existsSync(path.join(home, 'pair')), false);
  t.diagnostic(receiver.log());
});

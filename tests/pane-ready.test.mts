// tests/pane-ready.test.mts
// waitUntilReady（lib/agent-restore.js）：迁移在目标机上新建会话后马上等它的 shell 就绪，回滚 / 恢复往已有窗格里送命令前也等它。
// 刚建出来的 tmux 窗格在 exec 成 shell 之前，pane_current_command 还是 tmux 自己 —— 这是「还在启动」，要接着等；
// 前台真在跑别的程序（这里是 sleep）则当场给出原因，不白等到期限。
// 真 tmux（私有 socket，tests/helpers/isolated-tmux.js）。「还没 exec 的窗格进程」用一个名叫 tmux、指向 /bin/bash 的软链接扮演：
// Linux 按 execve 给的路径的文件名设进程名，tmux 读到的前台命令名就是 tmux；它睡一会儿再 exec /bin/sh，和真窗格的启动顺序一样。
// macOS 上造不出这样的进程（进程名取软链接目标 / #! 解释器的名字，系统 bash 拷出来改名又会因签名被杀），所以第一条只在 Linux 跑
// —— 这个竞争也正是在 Linux 的 CI 上撞到的。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createIsolatedTmux } = require('./helpers/isolated-tmux.js');

interface Pane { id: string; command: string; session: string }
interface IsolatedTmux {
  root: string;
  useInProcess(): void;
  tmux(args: string[], opts?: Record<string, unknown>): { status: number | null; stdout: string; stderr: string };
  kill(): void;
}

const tmuxEnv = createIsolatedTmux('vpaneready-') as IsolatedTmux | null;
const skip = tmuxEnv ? false : '本机没有 tmux';
const skipStarting = skip || (process.platform === 'linux' ? false : 'macOS 上造不出前台命令名叫 tmux 的窗格进程（见文件头）');
if (tmuxEnv) tmuxEnv.useInProcess();
const restore = require('../lib/agent-restore.js') as {
  snapshotPanes(): Map<string, Pane[]>;
  waitUntilReady(pane: Pane, waitMs: number): Promise<string | null>;
};

const STARTING_MS = 2000;

after(() => { tmuxEnv?.kill(); });

/** 建一个会话：命令按 argv 形式给（两个以上参数时 tmux 直接 exec，不经 sh -c），返回它的窗格。 */
function session(name: string, argv: string[]): Pane {
  const env = { ...process.env, PS1: '$ ', ENV: '', HOME: (tmuxEnv as IsolatedTmux).root };
  const r = (tmuxEnv as IsolatedTmux).tmux(['new-session', '-d', '-s', name, '-x', '100', '-y', '20', ...argv], { env });
  assert.equal(r.status, 0, r.stderr);
  const pane = (restore.snapshotPanes().get(name) || [])[0];
  assert.ok(pane, `${name} 有窗格`);
  return pane;
}

test('窗格进程还没 exec 成 shell（前台命令名还是 tmux）：接着等，shell 起来、提示符画出来后就绪', { skip: skipStarting }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpaneready-bin-'));
  const fake = path.join(dir, 'tmux');
  fs.symlinkSync('/bin/bash', fake);
  try {
    const pane = session('starting', [fake, '-c', `sleep ${STARTING_MS / 1000}; exec /bin/sh -i`]);
    assert.equal(pane.command, 'tmux', '刚建出来时 tmux 报的前台命令名就是 tmux');
    const t0 = Date.now();
    assert.equal(await restore.waitUntilReady(pane, 15_000), null);
    assert.ok(Date.now() - t0 >= STARTING_MS - 500, '是等 shell 起来之后才就绪的');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('前台真在跑别的程序：当场给出原因，不等到期限', { skip }, async () => {
  const pane = session('busy', ['sleep', '30']);
  const t0 = Date.now();
  assert.match(await restore.waitUntilReady(pane, 15_000) || '', /窗格前台在跑 sleep/);
  assert.ok(Date.now() - t0 < 5000, '没有白等 15 秒');
});

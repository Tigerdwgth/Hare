// tests/foreground-command.test.mts
// 「前台实际在跑的命令」（lib/terminal/proc.mts 的 foregroundCommand）：Hare 用 `bash -l -c '…; claude …'` 起 agent，
// 前台进程组的组长是外面那层 bash。只看组长会把正在跑 agent 的会话
// 当成了 shell（派活失败：not_agent）。这里用真进程核对：组长是 shell 时要看到它同组的子进程。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import * as proc from '../lib/terminal/proc.mts';
import { createRequire } from 'node:module';
import { createIsolatedZmx } from './helpers/isolated-zmx.mts';
import { list, resolvePanes } from '../lib/terminal/zmx-backend.mts';

const require = createRequire(import.meta.url);

const children: ChildProcess[] = [];
/** 起一个自成进程组的进程（detached：它就是组长），测试结束时按 PID 整组结束。 */
function leader(command: string, args: string[], stdin: 'pipe' | 'ignore' = 'ignore'): ChildProcess {
  const child = spawn(command, args, { detached: true, stdio: [stdin, 'ignore', 'ignore'] });
  children.push(child);
  return child;
}
test.after(() => {
  for (const child of children) {
    try { process.kill(-(child.pid as number), 'SIGKILL'); } catch { /* 已经退出 */ }
  }
});

async function until<T>(read: () => Promise<T>, ok: (value: T) => boolean, what: string): Promise<T> {
  for (let i = 0; i < 100; i++) {
    const value = await read();
    if (ok(value)) return value;
    await sleep(50);
  }
  throw new Error(`超时：${what}（最后一次是 ${JSON.stringify(await read())}）`);
}
const commandOf = async (pid: number): Promise<string> => proc.foregroundCommand(pid, await proc.processRows()) || '';
const ownCommand = async (pid: number): Promise<string | undefined> => (await proc.processRows()).find(row => row.pid === pid)?.command;

test('Linux Node main thread reports the executable name', { skip: process.platform !== 'linux' }, async () => {
  assert.equal(await ownCommand(process.pid), 'node');
});

test('组长不是 shell：就是组长的命令名', async () => {
  const child = leader('sleep', ['300']);
  assert.equal(await until(() => commandOf(child.pid as number), (c) => c !== '', 'sleep 起来'), 'sleep');
});

test('`bash -c "…; agent; …"`：组长是 bash，实际在跑的是它同组的子进程', async () => {
  // 后面跟一条命令，bash 才不会把最后一条命令直接 exec 掉（与 Hare 的启动命令同形：agent 后面还有 exec <shell> -l）
  const child = leader('bash', ['-c', 'true && sleep 300; true']);
  assert.equal(await until(() => commandOf(child.pid as number), (c) => c === 'sleep', '子进程起来'), 'sleep');
  assert.equal(await ownCommand(child.pid as number), 'bash', '组长本身仍是 bash');
});

test('子进程也是 shell：继续往下，直到不是 shell 的那个', async () => {
  const child = leader('bash', ['-c', `sh -c 'sleep 300; true'; true`]);
  assert.equal(await until(() => commandOf(child.pid as number), (c) => c === 'sleep', '孙进程起来'), 'sleep');
});

test('shell 自己停着（没有同组的子进程）：仍是 shell', async () => {
  const child = leader('bash', ['--noprofile', '--norc'], 'pipe');   // 等着读 stdin，相当于停在提示符
  assert.equal(await until(() => commandOf(child.pid as number), (c) => c !== '', 'bash 起来'), 'bash');
  assert.ok(proc.isShellName(await commandOf(child.pid as number)));
});

test('已经退出、父进程还没收的进程不算在跑', async () => {
  const child = leader('sh', ['-c', 'true & exec sleep 300']);   // sleep 不收子进程
  const zombie = (): string => execFileSync('ps', ['-A', '-o', 'ppid=,stat=,pid='], { encoding: 'utf8' })
    .split('\n').map(line => line.trim().split(/\s+/)).find(([ppid, stat]) => Number(ppid) === child.pid && stat!.startsWith('Z'))?.[2] ?? '';
  const pid = Number(await until(async () => zombie(), Boolean, '退出了还没被收'));
  const rows = await proc.processRows();
  assert.ok(rows.some(row => row.pid === child.pid));
  assert.ok(!rows.some(row => row.pid === pid));
});

test('已经不在的进程：没有命令，也没有前台进程组', async () => {
  const rows = await proc.processRows();
  assert.equal(proc.foregroundCommand(2 ** 22 + 12345, rows), undefined);
  assert.equal(proc.foregroundGroup(2 ** 22 + 12345, rows), 0);
});

test('isShellName：路径、登录 shell 的前导 -、不是 shell 的命令', () => {
  for (const name of ['bash', '-bash', '/bin/zsh', '-zsh', 'sh', 'fish', 'login']) assert.ok(proc.isShellName(name), name);
  for (const name of ['claude', 'claude.exe', 'node', 'codex', '', undefined, 'bash-wrapper']) assert.ok(!proc.isShellName(name), String(name));
});

const iso = createIsolatedZmx('hare-fgcmd-');

test('投递用的 resolvePanes：会话用 bash 包着起时，报的是里面在跑的命令，不是 bash', { skip: iso ? false : 'zmx 不可用' }, async () => {
  const zmx = iso as NonNullable<typeof iso>;
  const name = `hare-fgcmd-${process.pid}`;
  try {
    zmx.start(name, ['bash', '-c', 'true && sleep 600; true']);
    zmx.useInProcess();
    const pane = await until(async () => (await resolvePanes(await list())).get(name), (p) => p?.command === 'sleep', '窗格里的 sleep 起来');
    assert.equal(pane?.command, 'sleep');
  } finally {
    zmx.kill();
  }
});

// tests/zmx-isolation.test.mts
// 测试套件绝不能碰用户自己的 zmx 会话（与 tests/tmux-isolation.test.js 对 tmux 做的是同一件事）。三道防线各测一遍：
//   1. 静态：lib / bin / hooks 里只有 lib/terminal/zmx-exec.mts 能起 zmx 进程；测试文件一律经 helpers/isolated-zmx.mts；
//   2. 运行时哨兵：测试进程里（HARE_ZMX_GUARD / NODE_TEST_CONTEXT）没给 HARE_ZMX_DIR，zmx 后端视为不存在 ——
//      daemon 的会话列表路径、命令行的身份解析一次 zmx 都不调；
//   3. hooks/status.js 同一规则：环境里带着 ZMX_SESSION 也不调 zmx。
// 第 2、3 条用 PATH 里的记录型 zmx 替身验证「确实没被调用」，不需要机器上装着 zmx。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createIsolatedTmux } from './helpers/legacy.mts';

const ROOT = path.resolve(import.meta.dirname, '..');
const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-zmxiso-')));
const tmuxIso = createIsolatedTmux('hare-zi-');

after(() => {
  tmuxIso?.kill();
  fs.rmSync(work, { recursive: true, force: true });
});

function sourceFiles(dir: string, { recursive = false }: { recursive?: boolean } = {}): string[] {
  const out: string[] = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (recursive && ent.name !== 'node_modules' && ent.name !== 'fixtures') out.push(...sourceFiles(p, { recursive }));
    } else if (/\.(?:(?:c|m)?js|m?ts)$/.test(ent.name)) out.push(p);
  }
  return out;
}

// 直接起 zmx 进程的写法（字符串字面量 'zmx' / "zmx" / `zmx ...` 作为可执行文件）
const RAW_ZMX_SPAWN = /\b(?:spawnSync|spawn|execSync|execFileSync|execFile|exec)\(\s*(?:'zmx'|"zmx"|`zmx\b)/;

function offendersIn(files: string[]): string[] {
  const offenders: string[] = [];
  for (const f of files) {
    fs.readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
      if (RAW_ZMX_SPAWN.test(line)) offenders.push(`${path.relative(ROOT, f)}:${i + 1}: ${line.trim()}`);
    });
  }
  return offenders;
}

test('lib / bin / hooks 只有 lib/terminal/zmx-exec.mts 能起 zmx', () => {
  const files = [
    ...sourceFiles(path.join(ROOT, 'lib'), { recursive: true }),
    ...sourceFiles(path.join(ROOT, 'bin')),
    ...sourceFiles(path.join(ROOT, 'hooks')),
  ].filter((f) => !f.endsWith(path.join('lib', 'terminal', 'zmx-exec.mts')));
  const offenders = offendersIn(files);
  assert.deepEqual(offenders, [], `这些调用绕过了 lib/terminal/zmx-exec.mts：\n${offenders.join('\n')}`);
});

test('测试文件不直接 spawn zmx：一律经 helpers/isolated-zmx.mts（显式私有 ZMX_DIR）', () => {
  const files = [
    ...sourceFiles(path.join(ROOT, 'tests')),
    ...sourceFiles(path.join(ROOT, 'tests', 'helpers')),
    ...sourceFiles(path.join(ROOT, 'packages', 'server', 'tests')),
  ];
  const offenders = offendersIn(files);
  assert.deepEqual(offenders, [], `这些测试绕过了私有 socket 目录：\n${offenders.join('\n')}`);
});

/** PATH 最前面放一个只记录调用的 zmx：被调用一次就往 calls 文件里写一行。 */
function recordingZmx(): { binDir: string; calls: () => string[] } {
  const binDir = fs.mkdtempSync(path.join(work, 'bin-'));
  const log = path.join(binDir, 'calls.log');
  fs.writeFileSync(path.join(binDir, 'zmx'), `#!/bin/sh\necho "$@" >> ${JSON.stringify(log)}\nexit 1\n`, { mode: 0o755 });
  return { binDir, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []) };
}

test('哨兵：测试进程里没给 HARE_ZMX_DIR —— 会话列表、会话定位、命令行身份解析一次 zmx 都不调', { skip: tmuxIso ? false : '本机没有 tmux' }, () => {
  const { binDir, calls } = recordingZmx();
  const home = fs.mkdtempSync(path.join(work, 'home-'));
  // 配置里甚至选了 zmx：哨兵之下仍然不碰
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ terminal: { backend: 'zmx' } }));
  const env = (tmuxIso as NonNullable<typeof tmuxIso>).env({
    HOME: home, HARE_HOME: home, PATH: `${binDir}:${process.env.PATH}`,
    HARE_ZMX_DIR: undefined, HARE_ZMX_GUARD: '1', ZMX_SESSION: 'someone-elses', ZMX_DIR: undefined,
  });
  const script = `
    const terminal = require(${JSON.stringify(path.join(ROOT, 'lib', 'terminal', 'index.mts'))});
    const { resolveCaller } = require(${JSON.stringify(path.join(ROOT, 'lib', 'messaging', 'identity.js'))});
    let caller = 'in-session';
    try { resolveCaller(); } catch (e) { caller = e.code; }
    process.stdout.write(JSON.stringify({
      active: terminal.zmxActive(), sessions: terminal.listSessions().length, target: terminal.locate('fresh'), caller,
    }));`;
  const r = spawnSync(process.execPath, ['-e', script], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { active: false, sessions: 0, target: { backend: 'tmux', name: 'cc-fresh' }, caller: 'not_in_session' });
  assert.deepEqual(calls(), [], 'zmx 一次都没被调用');
  assert.equal(fs.existsSync(path.join(home, 'zmx')), false, '没有顺手建出 socket 目录');
});

test('hooks/status.js：测试进程里没给 HARE_ZMX_DIR，环境里带着 ZMX_SESSION 也不调 zmx、不落事件', () => {
  const { binDir, calls } = recordingZmx();
  const home = fs.mkdtempSync(path.join(work, 'hook-'));
  const ipc = path.join(home, 'ipc');
  fs.mkdirSync(ipc);
  const env: NodeJS.ProcessEnv = {
    ...process.env, HOME: home, HARE_HOME: home, CLAUDE_HOOKS_FEISHU_IPC_DIR: ipc, PATH: `${binDir}:${process.env.PATH}`,
    HARE_ZMX_GUARD: '1', ZMX_SESSION: 'someone-elses', ZMX_DIR: path.join(home, 'their-zmx-dir'),
  };
  for (const k of ['HARE_ZMX_DIR', 'TMUX', 'TMUX_PANE']) delete env[k];
  const r = spawnSync(process.execPath, [path.join(ROOT, 'hooks', 'status.js')], {
    env, encoding: 'utf8',
    input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 'conv-1', cwd: home, prompt: 'hi' }),
  });
  assert.equal(r.status, 0, r.stderr);
  // worker 是脱离的后台进程：给它时间跑完（它什么都不该做）
  spawnSync('/bin/sleep', ['1.5']);
  assert.deepEqual(calls(), [], 'zmx 一次都没被调用');
  assert.deepEqual(fs.readdirSync(ipc).filter((f) => f.startsWith('evt-')), [], '不在 Hare 管的会话里：不落事件');
});

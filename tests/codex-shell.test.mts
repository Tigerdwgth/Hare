// 手敲 codex 自动加 --no-daemon：rc 文件里那一段的写入 / 更新 / 摘除，判断脚本，以及真实 bash 加载后的函数。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, test } from 'node:test';
import {
  BLOCK_BEGIN, BLOCK_END, helpOffersNoDaemon, installCodexShell, paneNeedsNoDaemon, rcFiles, removeCodexShell, shellBlock,
} from '../lib/terminal/codex-shell.mts';

const HELPER = path.join(import.meta.dirname, '..', 'bin', 'hare-codex-args.mts');

let home: string;
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-codex-shell-')); });
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

const read = (name: string) => fs.readFileSync(path.join(home, name), 'utf8');
const blocks = (text: string) => text.split(BLOCK_BEGIN).length - 1;

describe('rc 文件', () => {
  test('登录 shell 的 rc 不存在时新建，另一种 shell 的 rc 不存在就不碰', () => {
    const changed = installCodexShell({ home, node: '/opt/node/bin/node', script: '/srv/hare/bin/hare-codex-args.mts', loginShell: '/bin/zsh' });
    assert.deepEqual(changed, [path.join(home, '.zshrc')]);
    assert.equal(read('.zshrc'), `${shellBlock('/opt/node/bin/node', '/srv/hare/bin/hare-codex-args.mts')}\n`);
    assert.equal(fs.existsSync(path.join(home, '.bashrc')), false);
  });

  test('两种 rc 都已有时都写，原有内容保留在前面', () => {
    fs.writeFileSync(path.join(home, '.zshrc'), 'export EDITOR=vim\nalias ll="ls -l"');
    fs.writeFileSync(path.join(home, '.bashrc'), 'PS1="> "\n');
    assert.deepEqual(rcFiles(home, '/bin/bash'), [path.join(home, '.zshrc'), path.join(home, '.bashrc')]);
    installCodexShell({ home, node: '/n', script: '/s', loginShell: '/bin/bash' });
    assert.ok(read('.zshrc').startsWith('export EDITOR=vim\nalias ll="ls -l"\n\n# >>> hare codex >>>'));
    assert.ok(read('.bashrc').startsWith('PS1="> "\n\n# >>> hare codex >>>'));
  });

  test('重复安装不改文件；换了 Node 路径就原地更新，不会多出第二段', () => {
    fs.writeFileSync(path.join(home, '.zshrc'), 'export A=1\n');
    installCodexShell({ home, node: '/old/node', script: '/s', loginShell: '/bin/zsh' });
    const once = read('.zshrc');
    assert.deepEqual(installCodexShell({ home, node: '/old/node', script: '/s', loginShell: '/bin/zsh' }), []);
    assert.equal(read('.zshrc'), once);
    fs.appendFileSync(path.join(home, '.zshrc'), 'export B=2\n');
    installCodexShell({ home, node: '/new/node', script: '/s', loginShell: '/bin/zsh' });
    const text = read('.zshrc');
    assert.equal(blocks(text), 1);
    assert.ok(text.includes("'/new/node'") && !text.includes('/old/node'));
    assert.ok(text.startsWith('export A=1\nexport B=2\n\n# >>> hare codex >>>'));
  });

  test('摘除后只剩用户自己的内容', () => {
    fs.writeFileSync(path.join(home, '.zshrc'), 'export A=1\n');
    installCodexShell({ home, node: '/n', script: '/s', loginShell: '/bin/zsh' });
    fs.appendFileSync(path.join(home, '.zshrc'), 'export C=3\n');
    assert.deepEqual(removeCodexShell(home), [path.join(home, '.zshrc')]);
    assert.equal(read('.zshrc'), 'export A=1\nexport C=3\n');
    assert.deepEqual(removeCodexShell(home), []);
  });

  test('只有开头标记、没有结尾标记时报错，不动文件', () => {
    fs.writeFileSync(path.join(home, '.zshrc'), `${BLOCK_BEGIN}\nfunction codex {\n`);
    assert.throws(() => installCodexShell({ home, node: '/n', script: '/s', loginShell: '/bin/zsh' }), new RegExp(BLOCK_END));
    assert.equal(read('.zshrc'), `${BLOCK_BEGIN}\nfunction codex {\n`);
  });

  test('路径里的单引号照样能被 shell 正确读回', () => {
    const node = "/Users/o'neil/node";
    installCodexShell({ home, node, script: '/s', loginShell: '/bin/bash' });
    const r = spawnSync('bash', ['-c', `source ${JSON.stringify(path.join(home, '.bashrc'))}; declare -f codex`], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes(`'/Users/o'\\''neil/node'`), r.stdout);
  });
});

describe('要不要加 --no-daemon', () => {
  const pane = { ZMX_SESSION: 'cc-new-codex-1', ZMX_DIR: '/tmp/hare-zmx-test' };
  const saved = process.env.HARE_ZMX_DIR;
  beforeEach(() => { process.env.HARE_ZMX_DIR = '/tmp/hare-zmx-test'; });
  afterEach(() => { if (saved === undefined) delete process.env.HARE_ZMX_DIR; else process.env.HARE_ZMX_DIR = saved; });

  test('Hare 会话里起 Codex 界面时加', () => {
    for (const args of [[], ['fix the build'], ['-m', 'gpt-6', 'fix'], ['resume', 'abc'], ['--', 'exec']]) {
      assert.equal(paneNeedsNoDaemon(args, pane), true, args.join(' '));
    }
  });

  test('子命令、已经带 --no-daemon 或 --remote 时不加', () => {
    for (const args of [['exec', 'hi'], ['features', 'list'], ['app-server'], ['login'], ['--no-daemon'], ['--remote', 'ws://x']]) {
      assert.equal(paneNeedsNoDaemon(args, pane), false, args.join(' '));
    }
  });

  test('不在 Hare 的会话里（没有 zmx 会话，或是别的 zmx 目录）时不加', () => {
    assert.equal(paneNeedsNoDaemon([], { ZMX_DIR: pane.ZMX_DIR }), false);
    assert.equal(paneNeedsNoDaemon([], { ...pane, ZMX_DIR: '/tmp/someone-else' }), false);
  });

  test('判断脚本按退出码回答，且不输出任何东西', () => {
    const run = (args: string[], env: Record<string, string>) => spawnSync(process.execPath, [HELPER, ...args], {
      encoding: 'utf8', env: { PATH: process.env.PATH || '', HOME: home, HARE_ZMX_DIR: pane.ZMX_DIR, ...env },
    });
    const yes = run(['fix it'], pane);
    assert.equal(yes.status, 0, yes.stderr);
    assert.equal(yes.stdout + yes.stderr, '');
    assert.equal(run(['exec', 'hi'], pane).status, 1);
    assert.equal(run([], {}).status, 1);
  });
});

describe('真实 bash 加载 rc 之后', () => {
  test('codex 是我们的函数，判断用的是写进去的 Node 和脚本', () => {
    installCodexShell({ home, node: process.execPath, script: HELPER, loginShell: '/bin/bash' });
    const r = spawnSync('bash', ['-c', `source ${JSON.stringify(path.join(home, '.bashrc'))}; type -t codex; declare -f codex`], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const [kind, ...body] = r.stdout.split('\n');
    assert.equal(kind, 'function');
    const text = body.join('\n');
    assert.ok(text.includes(process.execPath) && text.includes(HELPER), text);
    assert.ok(text.includes('TERM_PROGRAM=Orca ORCA_IMAGE_PROTOCOL=kitty command codex --no-daemon "$@"') && text.includes('command codex "$@"'), text);
  });
});

describe('这版 Codex 认不认 --no-daemon', () => {
  test('帮助里列了 --no-daemon 才算', () => {
    assert.equal(helpOffersNoDaemon('Options:\n      --no-alt-screen\n      --no-daemon\n          Run without the shared background server\n'), true);
    assert.equal(helpOffersNoDaemon('Options:\n      --no-alt-screen\n          Disable alternate screen mode\n'), false);
    assert.equal(helpOffersNoDaemon('error: unexpected argument \'--no-daemons\' found'), false);
    assert.equal(helpOffersNoDaemon(''), false);
  });
});

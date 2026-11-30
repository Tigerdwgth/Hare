// tests/agent-restore-install.test.js
// `--install-agent-restore` / `--remove-agent-restore`：真 CLI 子进程、临时 HOME，断言写进 ~/.tmux.conf 和
// ~/.tmux/boot-restore.sh 的内容、幂等、卸载后逐字节还原、权限不变、拒绝装的几种情况。
// （装上之后整条恢复链路能不能跑通，在 tests/agent-restore.test.js 里用真 tmux-resurrect 验证）
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { filterAgentProcesses, BEGIN, END } = require('../lib/agent-restore-install');

const CLI = path.resolve(__dirname, '..', 'bin', 'cli.js');

const homes = [];
after(() => { for (const d of homes) fs.rmSync(d, { recursive: true, force: true }); });

function tmpHome() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'va-arinst-')));
  homes.push(home);
  fs.mkdirSync(path.join(home, '.tmux'));
  return home;
}

function cli(home, flag) {
  const env = { ...process.env, HOME: home, HARE_HOME: path.join(home, '.hare') };
  delete env.TMUX;
  delete env.TMUX_PANE;
  return spawnSync(process.execPath, [CLI, flag], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

const TMUX_CONF = [
  'set -g mouse on',
  "set -g @plugin 'tmux-plugins/tmux-resurrect'",
  `set -g @resurrect-processes '"~claude" vim "~rails server->rails server *" "~codex"'`,
  "set -g @continuum-restore 'on'",
  '',
  "run '~/.tmux/plugins/tpm/tpm'",
  '',
].join('\n');

const BOOT = [
  '#!/bin/bash',
  'TMUX_BIN=/opt/homebrew/bin/tmux',
  'log() { echo "$*"; }',
  'miss=0',
  'while true; do',
  '  sleep 15',
  'done',
  '',
].join('\n');

test('装上：tmux.conf 的块在 tpm 那行之前、去掉 agent 程序保留其余；boot 脚本的块在守护循环之前；权限不变', () => {
  const home = tmpHome();
  fs.writeFileSync(path.join(home, '.tmux.conf'), TMUX_CONF, { mode: 0o644 });
  fs.writeFileSync(path.join(home, '.tmux', 'boot-restore.sh'), BOOT, { mode: 0o755 });

  const r = cli(home, '--install-agent-restore');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /tmuxConf: 'changed', bootScript: 'changed'/);

  const conf = fs.readFileSync(path.join(home, '.tmux.conf'), 'utf8').split('\n');
  const begin = conf.indexOf(BEGIN);
  assert.ok(begin > 0 && begin < conf.findIndex((l) => l.startsWith('run ')), '块在 tpm 之前');
  const block = conf.slice(begin, conf.indexOf(END) + 1);
  assert.ok(block.includes(`set -g @resurrect-processes 'vim "~rails server->rails server *"'`), block.join('\n'));
  const hook = block.find((l) => l.startsWith('set -g @resurrect-hook-post-restore-all'));
  assert.match(hook, new RegExp(`"${CLI.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}" agents restore --wait 60 >> ".*agent-restore.log" 2>&1 &'$`));
  assert.ok(conf.includes(`set -g @resurrect-processes '"~claude" vim "~rails server->rails server *" "~codex"'`), '用户原来的行不动');

  const boot = fs.readFileSync(path.join(home, '.tmux', 'boot-restore.sh'), 'utf8').split('\n');
  const bootBegin = boot.indexOf(BEGIN);
  assert.equal(boot[bootBegin - 1], 'miss=0');
  assert.equal(boot[boot.indexOf(END) + 1], 'while true; do');
  assert.match(boot[bootBegin + 3], /agents restore --wait 60 >> ".*agent-restore.log" 2>&1 &$/);
  assert.equal(fs.statSync(path.join(home, '.tmux', 'boot-restore.sh')).mode & 0o777, 0o755);
  assert.equal(fs.statSync(path.join(home, '.tmux.conf')).mode & 0o777, 0o644);
  // 第一次改之前留了原样备份
  assert.equal(fs.readFileSync(path.join(home, '.tmux.conf.bak-hare'), 'utf8'), TMUX_CONF);
});

test('重复装不变；卸载后两个文件逐字节还原；再卸载什么都不做', () => {
  const home = tmpHome();
  fs.writeFileSync(path.join(home, '.tmux.conf'), TMUX_CONF);
  fs.writeFileSync(path.join(home, '.tmux', 'boot-restore.sh'), BOOT, { mode: 0o755 });
  cli(home, '--install-agent-restore');
  const installed = fs.readFileSync(path.join(home, '.tmux.conf'), 'utf8');
  assert.match(cli(home, '--install-agent-restore').stdout, /tmuxConf: 'unchanged', bootScript: 'unchanged'/);
  assert.equal(fs.readFileSync(path.join(home, '.tmux.conf'), 'utf8'), installed);

  assert.match(cli(home, '--remove-agent-restore').stdout, /tmuxConf: 'changed', bootScript: 'changed'/);
  assert.equal(fs.readFileSync(path.join(home, '.tmux.conf'), 'utf8'), TMUX_CONF);
  assert.equal(fs.readFileSync(path.join(home, '.tmux', 'boot-restore.sh'), 'utf8'), BOOT);
  assert.match(cli(home, '--remove-agent-restore').stdout, /tmuxConf: 'unchanged', bootScript: 'unchanged'/);
});

test('改名前装过的机器：旧标记的块算我们的 —— 重装换成新标记的一个块，卸载后一个块都不剩', () => {
  // 改名前的安装写进两个文件的样子（标记里是当时的产品名）
  const OLD_BEGIN = '# >>> vibeanything agent-restore >>>';
  const OLD_END = '# <<< vibeanything agent-restore <<<';
  const oldCommand = '"/opt/homebrew/bin/node" "/Users/kai/VibeAnything/bin/cli.js" agents restore --wait 60 >> "/Users/kai/.vibeanything/agent-restore.log" 2>&1 &';
  const withOldBlock = (text, anchor, block) => {
    const lines = text.split('\n');
    lines.splice(lines.findIndex((l) => l.startsWith(anchor)), 0, OLD_BEGIN, ...block, OLD_END);
    return lines.join('\n');
  };
  const home = tmpHome();
  fs.writeFileSync(path.join(home, '.tmux.conf'), withOldBlock(TMUX_CONF, 'run ', [
    '# 由 `vibeanything --install-agent-restore` 写入，`vibeanything --remove-agent-restore` 摘除。',
    `set -g @resurrect-processes 'vim "~rails server->rails server *"'`,
    `set -g @resurrect-hook-post-restore-all '${oldCommand}'`,
  ]));
  fs.writeFileSync(path.join(home, '.tmux', 'boot-restore.sh'), withOldBlock(BOOT, 'while true', [oldCommand]), { mode: 0o755 });

  const r = cli(home, '--install-agent-restore');
  assert.equal(r.status, 0, '旧块里的 post-restore-all 钩子不能被当成用户自己设的而拒绝安装: ' + r.stderr);
  for (const file of ['.tmux.conf', path.join('.tmux', 'boot-restore.sh')]) {
    const lines = fs.readFileSync(path.join(home, file), 'utf8').split('\n');
    assert.equal(lines.filter((l) => l === BEGIN).length, 1, `${file} 只有一个新标记的块`);
    assert.ok(!lines.includes(OLD_BEGIN) && !lines.includes(OLD_END), `${file} 的旧块摘掉了`);
    assert.equal(lines.filter((l) => l.includes('agents restore --wait 60')).length, 1, `${file} 只送一次恢复命令`);
  }
  const hook = fs.readFileSync(path.join(home, '.tmux.conf'), 'utf8').split('\n').find((l) => l.startsWith('set -g @resurrect-hook-post-restore-all'));
  assert.ok(hook.includes(`"${CLI}" agents restore`), '钩子指向现在的入口');

  cli(home, '--remove-agent-restore');
  assert.equal(fs.readFileSync(path.join(home, '.tmux.conf'), 'utf8'), TMUX_CONF);
  assert.equal(fs.readFileSync(path.join(home, '.tmux', 'boot-restore.sh'), 'utf8'), BOOT);

  // 没重装过、直接卸载：旧块同样摘得掉
  fs.writeFileSync(path.join(home, '.tmux', 'boot-restore.sh'), withOldBlock(BOOT, 'while true', [oldCommand]), { mode: 0o755 });
  assert.match(cli(home, '--remove-agent-restore').stdout, /bootScript: 'changed'/);
  assert.equal(fs.readFileSync(path.join(home, '.tmux', 'boot-restore.sh'), 'utf8'), BOOT);
});

test('文件不存在时报 missing 不新建；boot 脚本没有守护循环时块追加在末尾', () => {
  const home = tmpHome();
  assert.match(cli(home, '--install-agent-restore').stdout, /tmuxConf: 'missing', bootScript: 'missing'/);
  assert.equal(fs.existsSync(path.join(home, '.tmux.conf')), false);

  fs.writeFileSync(path.join(home, '.tmux', 'boot-restore.sh'), '#!/bin/bash\ntmux new -d\n');
  cli(home, '--install-agent-restore');
  const lines = fs.readFileSync(path.join(home, '.tmux', 'boot-restore.sh'), 'utf8').split('\n');
  assert.deepEqual(lines.slice(0, 2), ['#!/bin/bash', 'tmux new -d']);
  assert.equal(lines[2], BEGIN);
  assert.equal(lines.at(-1), '', '保留文件末尾的换行');
});

test("拒绝装：@resurrect-processes 是 ':all:'；用户已有自己的 post-restore-all 钩子", () => {
  const home = tmpHome();
  fs.writeFileSync(path.join(home, '.tmux.conf'), "set -g @resurrect-processes ':all:'\n");
  const all = cli(home, '--install-agent-restore');
  assert.equal(all.status, 1);
  assert.match(all.stderr, /':all:'/);

  fs.writeFileSync(path.join(home, '.tmux.conf'), "set -g @resurrect-hook-post-restore-all 'echo hi'\n");
  const hooked = cli(home, '--install-agent-restore');
  assert.equal(hooked.status, 1);
  assert.match(hooked.stderr, /已经有你自己的 @resurrect-hook-post-restore-all/);
  assert.equal(fs.readFileSync(path.join(home, '.tmux.conf'), 'utf8'), "set -g @resurrect-hook-post-restore-all 'echo hi'\n");
});

test('去掉 agent 程序的规则：~ 前缀、-> 改写、带参数的都认；false 原样；没设过就是空串（resurrect 用默认列表）', () => {
  assert.equal(filterAgentProcesses(`"~claude" "~codex"`), '');
  assert.equal(filterAgentProcesses(`ssh "~opencode->opencode *" "git log" claude-helper-x`), 'ssh "git log"');
  assert.equal(filterAgentProcesses('false'), 'false');
  assert.equal(filterAgentProcesses(null), '');
  assert.equal(filterAgentProcesses('psql mysql'), 'psql mysql');
});

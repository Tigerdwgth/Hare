const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { BEGIN, END } = require('../lib/agent-restore-install');

const CLI = path.resolve(__dirname, '..', 'bin', 'cli.js');
const CONF = [
  'set -g mouse on',
  "set -g @resurrect-processes ':all:'",
  "set -g @resurrect-hook-pre-restore-all 'echo before'",
  "set -g @resurrect-hook-post-restore-all 'echo after'",
  "run '~/.tmux/plugins/tpm/tpm'",
  '',
].join('\n');
const BOOT = '#!/bin/sh\nwhile true; do sleep 10; done\n';

function config(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-restore-install-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, '.tmux'));
  const conf = path.join(home, '.tmux.conf');
  const boot = path.join(home, '.tmux', 'boot-restore.sh');
  function cli(flag) {
    const r = spawnSync(process.execPath, [CLI, flag], {
      env: { ...process.env, HOME: home, HARE_HOME: path.join(home, '.hare') },
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  }
  return { conf, boot, cli };
}

test('tmux-resurrect keeps user hooks and process rules; removing the Hare block restores the original config', (t) => {
  const { conf, boot, cli } = config(t);
  fs.writeFileSync(conf, CONF, { mode: 0o644 });
  fs.writeFileSync(boot, BOOT, { mode: 0o755 });
  assert.match(cli('--install-agent-restore'), /tmuxConf: 'changed', bootScript: 'unchanged'/);
  const installed = fs.readFileSync(conf, 'utf8');
  assert.ok(installed.indexOf(BEGIN) < installed.indexOf("run '~/.tmux"));
  assert.deepEqual(installed.split(BEGIN)[0], CONF.split("run '~/.tmux")[0]);
  assert.doesNotMatch(installed.slice(installed.indexOf(BEGIN)), /agents restore|set -g @resurrect-processes/);
  assert.equal(fs.readFileSync(conf + '.bak-hare', 'utf8'), CONF);
  assert.equal(fs.statSync(conf).mode & 0o777, 0o644);
  assert.match(cli('--install-agent-restore'), /tmuxConf: 'unchanged', bootScript: 'unchanged'/);
  assert.match(cli('--remove-agent-restore'), /tmuxConf: 'changed', bootScript: 'unchanged'/);
  assert.equal(fs.readFileSync(conf, 'utf8'), CONF);
  assert.equal(fs.readFileSync(boot, 'utf8'), BOOT);
  assert.match(cli('--remove-agent-restore'), /tmuxConf: 'unchanged', bootScript: 'unchanged'/);
});

for (const marker of ['hare', 'vibeanything']) {
  test(`reinstall removes both old ${marker} resume commands and keeps the boot script executable`, (t) => {
    const { conf, boot, cli } = config(t);
    const begin = `# >>> ${marker} agent-restore >>>`;
    const end = `# <<< ${marker} agent-restore <<<`;
    const command = '"node" "cli.js" agents restore --wait 60 >> "$HOME/agent-restore.log" 2>&1 &';
    fs.writeFileSync(conf, CONF.replace("run '~/.tmux", [
      begin, "set -g @resurrect-processes ''", `set -g @resurrect-hook-post-restore-all '${command}'`, end,
      "run '~/.tmux",
    ].join('\n')));
    fs.writeFileSync(boot, BOOT.replace('while true', [begin, command, end, 'while true'].join('\n')), { mode: 0o755 });
    assert.match(cli('--install-agent-restore'), /tmuxConf: 'changed', bootScript: 'changed'/);
    const installed = fs.readFileSync(conf, 'utf8');
    assert.equal(installed.split(BEGIN).length, 2);
    assert.equal(installed.split(END).length, 2);
    assert.doesNotMatch(installed, /agents restore --wait/);
    assert.equal(fs.statSync(boot).mode & 0o777, 0o755);
    assert.equal(fs.readFileSync(boot, 'utf8'), BOOT);
    cli('--remove-agent-restore');
    assert.equal(fs.readFileSync(conf, 'utf8'), CONF);
  });
}

test('missing tmux config and boot script are left absent', (t) => {
  const { cli } = config(t);
  assert.match(cli('--install-agent-restore'), /tmuxConf: 'missing', bootScript: 'missing'/);
});

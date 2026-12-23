const { describe, it, after } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isRoot, getTailscaleIP, writeDashboardService } = require('../lib/deploy');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-deploy-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('Deploy Module', () => {
  it('should check root permission', () => {
    const result = isRoot();
    assert.strictEqual(typeof result, 'boolean');
  });

  it('should detect Tailscale IP or return null', () => {
    const ip = getTailscaleIP();
    if (ip !== null) {
      assert.strictEqual(typeof ip, 'string');
      assert.match(ip, /^\d+\.\d+\.\d+\.\d+$/);
    }
  });

  it('开发机令牌只写进 0600 的 EnvironmentFile，unit 里没有；旧文件权限更宽时也收紧', () => {
    const unitFile = path.join(tmp, 'claude-dashboard.service');
    const envFile = path.join(tmp, 'claude-dashboard.env');
    fs.writeFileSync(envFile, 'MACHINE_TOKENS="old"\n');
    fs.chmodSync(envFile, 0o644);
    writeDashboardService({ server: { port: 3100, host: '192.0.2.10', machineTokens: ['tok-one', 'tok"two'] } }, { unitFile, envFile });
    const unit = fs.readFileSync(unitFile, 'utf8');
    assert.doesNotMatch(unit, /tok-one|tok"two|MACHINE_TOKENS/);
    assert.ok(unit.includes(`\nEnvironmentFile=${envFile}\n`));
    assert.match(unit, /^Environment="PORT=3100"$/m);
    assert.strictEqual(fs.statSync(envFile).mode & 0o777, 0o600);
    assert.strictEqual(fs.readFileSync(envFile, 'utf8'), 'MACHINE_TOKENS="tok-one,tok\\"two"\n');
  });

  it('服务已经在跑时也重启它：relay 只在启动时读令牌，start 会让旧令牌继续有效', () => {
    // systemctl 的替身，只记自己收到的参数
    const bin = path.join(tmp, 'bin');
    const calls = path.join(tmp, 'systemctl-calls.log');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'systemctl'), `#!/bin/sh\necho "$*" >> "${calls}"\n`, { mode: 0o755 });
    const r = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'deploy.js'))}).restartDashboardService()`], {
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: tmp, HARE_HOME: path.join(tmp, 'hare') }, encoding: 'utf8',
    });
    assert.strictEqual(r.status, 0, r.stderr);
    assert.deepStrictEqual(fs.readFileSync(calls, 'utf8').trim().split('\n'),
      ['daemon-reload', 'enable claude-dashboard.service', 'restart claude-dashboard.service']);
  });

  it('--deploy client 不再装第二个 daemon 服务：非零退出，说明改用 hare service install 与怎么停掉旧服务', () => {
    const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'cli.js'), '--deploy', 'client'], {
      env: { PATH: process.env.PATH, HOME: tmp, HARE_HOME: path.join(tmp, 'hare') }, encoding: 'utf8',
    });
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /^ {2}hare service install$/m);
    assert.match(r.stderr, /systemctl disable --now claude-hooks-daemon/);
  });
});

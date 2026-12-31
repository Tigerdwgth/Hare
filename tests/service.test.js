// tests/service.test.js
// 进程托管：launchd plist / systemd user unit 的内容与落点。
//
// 只验**生成的 unit 文件**，不真装：这台 mac 上跑着的 daemon 正是由
// 同名 LaunchAgent（com.hare.daemon）托管的，测试里 bootstrap 一下
// 就等于把线上那个替换了。unit 里有三件事错了会直接导致「装完机不工作，
// 而且没有任何报错」，所以必须盯死：
//   1. 必须带 --foreground —— 否则 start 会 fork 出子进程后立刻退出，
//      launchd/systemd 看到主进程没了就当它崩了，KeepAlive/Restart 原地刷屏重启。
//   2. 必须显式写 HARE_HOME —— 托管进程不读 shell 的环境变量。
//   3. 路径必须是绝对的 —— unit 的工作目录不是你装的时候那个目录。

const { test } = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const path = require('node:path');

const svc = require('../lib/service');

test('平台识别：macOS 走 launchd，Linux 走 systemd user，其它平台明确不支持', () => {
  assert.strictEqual(svc.detectPlatform('darwin'), 'launchd');
  assert.strictEqual(svc.detectPlatform('linux'), 'systemd-user');
  assert.strictEqual(svc.detectPlatform('win32'), null);
});

test('plist / unit 落在用户目录下 —— 装机不需要 root（原来的 --deploy client 要 sudo）', () => {
  assert.strictEqual(
    svc.serviceFilePath('launchd'),
    path.join(os.homedir(), 'Library', 'LaunchAgents', 'com.hare.daemon.plist')
  );
  assert.strictEqual(
    svc.serviceFilePath('systemd-user'),
    path.join(os.homedir(), '.config', 'systemd', 'user', 'hare-daemon.service')
  );
  assert.strictEqual(svc.serviceFilePath(null), null);
});

test('launchd plist：前台模式 + 绝对路径 + 显式 HOME + 崩了拉起 + 开机自启', () => {
  const plist = svc.buildLaunchdPlist({ node: '/usr/local/bin/node', cli: '/repo/bin/cli.js', home: '/home/u/.hare', log: '/home/u/.hare/daemon.log' });

  assert.ok(plist.includes('<string>--foreground</string>'), '必须前台跑，否则托管者看不住它');
  assert.ok(plist.includes('<string>/usr/local/bin/node</string>'));
  assert.ok(plist.includes('<string>/repo/bin/cli.js</string>'));
  assert.ok(plist.includes('<key>HARE_HOME</key><string>/home/u/.hare</string>'));
  assert.ok(plist.includes('<key>KeepAlive</key><true/>'));
  assert.ok(plist.includes('<key>RunAtLoad</key><true/>'));
  assert.ok(plist.includes('<string>/home/u/.hare/daemon.log</string>'));
  assert.ok(plist.startsWith('<?xml'), 'launchctl 只认 plist 格式');
});

test('launchd plist 一律声明 ProcessType=Interactive —— 不写会被系统限速，机器忙时 daemon / relay 回不了心跳', () => {
  const daemon = svc.buildLaunchdPlist({ node: '/usr/local/bin/node', cli: '/repo/bin/cli.js', home: '/home/u/.hare' });
  const relay = svc.relaySpec({ dbPath: '/home/u/.hare/relay/users.db', port: 3000, host: '192.0.2.10' }).launchd;
  for (const plist of [daemon, relay, svc.shareSpec().launchd]) {
    assert.ok(plist.includes('<key>ProcessType</key><string>Interactive</string>'));
    assert.strictEqual(svc.launchdInteractive(plist), true);
  }
});

test('relay 的托管单元写明 HARE_HOME —— 不写的话自定义目录的 config.json 对 relay 不起作用', () => {
  const before = process.env.HARE_HOME;
  process.env.HARE_HOME = '/data/hare';
  try {
    const spec = svc.relaySpec({ dbPath: '/data/hare/relay/users.db', port: 3000, host: '0.0.0.0' });
    assert.ok(spec.launchd.includes('<key>HARE_HOME</key><string>/data/hare</string>'));
    assert.match(spec.systemd, /^Environment=HARE_HOME=\/data\/hare$/m);
  } finally {
    if (before === undefined) delete process.env.HARE_HOME; else process.env.HARE_HOME = before;
  }
});

test('旧 plist 原地补 ProcessType：没有就加、不是 Interactive 就改，其余内容一个字节不动', () => {
  const current = svc.buildLaunchdPlist({ node: '/usr/local/bin/node', cli: '/repo/bin/cli.js', home: '/home/u/.hare', env: { PATH: '/opt/tools/bin:/usr/bin' } });
  const line = '  <key>ProcessType</key><string>Interactive</string>\n';
  // 旧版本生成的：没有这一行，另有人手工加的键
  const legacy = current.replace(line, '').replace('  <key>RunAtLoad</key><true/>\n', '  <key>RunAtLoad</key><true/>\n  <key>ThrottleInterval</key><integer>3</integer>\n');
  assert.strictEqual(svc.launchdInteractive(legacy), false);
  const patched = svc.withInteractiveProcessType(legacy);
  assert.strictEqual(svc.launchdInteractive(patched), true);
  assert.strictEqual(patched.replace(line, ''), legacy, '只多出 ProcessType 这一行');
  assert.ok(patched.trimEnd().endsWith(`${line}</dict>\n</plist>`), '加在顶层 dict 里，而不是 EnvironmentVariables 那个 dict 里');

  const background = legacy.replace('</dict>\n</plist>', '  <key>ProcessType</key>\n  <string>Background</string>\n</dict>\n</plist>');
  const fixed = svc.withInteractiveProcessType(background);
  assert.strictEqual(svc.launchdInteractive(fixed), true);
  assert.strictEqual(fixed.match(/<key>ProcessType<\/key>/g).length, 1);
  assert.strictEqual(svc.withInteractiveProcessType(patched), patched, '已经是 Interactive 时不变');
  assert.throws(() => svc.withInteractiveProcessType('not a plist'), /不是 launchd plist/);
});

test('升级遇到旧 plist：补上 ProcessType 后 bootout + bootstrap 重新加载（kickstart 不重读 plist）；已经补过就不动', () => {
  // 不碰本机的 launchd：子进程把 HOME 指到临时目录，PATH 最前面放一个记录参数的 launchctl 替身
  //（print 以非零退出 = label 已卸下，bootstrap 才会继续）。
  const fs = require('node:fs');
  const { execFileSync } = require('node:child_process');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-service-'));
  try {
    const bin = path.join(tmp, 'bin');
    const calls = path.join(tmp, 'launchctl-calls.log');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'launchctl'), `#!/bin/sh\necho "$1" >> "${calls}"\n[ "$1" = print ] && exit 1\nexit 0\n`, { mode: 0o755 });
    const file = path.join(tmp, 'Library', 'LaunchAgents', 'com.hare.relay.plist');
    const legacy = svc.relaySpec({ dbPath: '/home/u/.hare/relay/users.db', port: 3000, host: '192.0.2.10' }).launchd
      .replace('  <key>ProcessType</key><string>Interactive</string>\n', '');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, legacy);
    const ensure = () => execFileSync(process.execPath, ['-e',
      `require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'service.js'))}).ensureLaunchdInteractive('relay').then(done => process.stdout.write(String(done)))`,
    ], { env: { HOME: tmp, HARE_HOME: path.join(tmp, '.hare'), PATH: `${bin}:/usr/bin:/bin` }, encoding: 'utf8' });

    assert.strictEqual(ensure(), 'true');
    assert.strictEqual(fs.readFileSync(file, 'utf8'), svc.withInteractiveProcessType(legacy));
    assert.deepStrictEqual(fs.readFileSync(calls, 'utf8').trim().split('\n'), ['bootout', 'print', 'bootstrap']);
    assert.strictEqual(ensure(), 'false');
    assert.deepStrictEqual(fs.readFileSync(calls, 'utf8').trim().split('\n'), ['bootout', 'print', 'bootstrap'], '第二次什么都不做');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('plist 里的路径要转义 —— 带 & 或引号的目录名会让 plist 整个解析失败', () => {
  const plist = svc.buildLaunchdPlist({ home: '/Users/a&b/"x"' });
  assert.ok(plist.includes('/Users/a&amp;b/&quot;x&quot;'));
  assert.ok(!plist.includes('a&b'), '裸 & 会让 plist 解析不了');
});

test('systemd user unit：前台模式 + Restart=always（顶替 crontab 每 5 分钟那个看门狗）', () => {
  const unit = svc.buildSystemdUserUnit({ node: '/usr/bin/node', cli: '/repo/bin/cli.js', home: '/root/.hare' });

  assert.match(unit, /^ExecStart=\/usr\/bin\/node \/repo\/bin\/cli\.js --daemon start --foreground$/m);
  assert.match(unit, /^Environment=HARE_HOME=\/root\/\.hare$/m);
  assert.match(unit, /^Restart=always$/m);
  // zmx 会话的守护进程从 daemon 的进程树 fork 出去、仍在这个 unit 的 cgroup 里：重启 daemon 只能结束 daemon 自己
  assert.match(unit, /^KillMode=process$/m, 'systemctl --user restart 不能把 zmx 会话连带杀掉');
  assert.match(unit, /^WantedBy=default\.target$/m, 'user unit 挂 default.target，不是 multi-user');
  // 日志交给 journald：unit 里不写重定向，省掉「日志长到 30MB 没人转存」那条老问题
  assert.ok(!unit.includes('StandardOutput='), 'user unit 不自己接管日志文件');
});

test('托管进程带上安装时的 PATH 与语言环境 —— launchd / systemd 的默认 PATH 里没有 zmx、claude、codex', () => {
  const env = { PATH: '/opt/homebrew/bin:/usr/bin:/bin', LANG: 'zh_CN.UTF-8', LC_CTYPE: 'zh_CN.UTF-8', SECRET_TOKEN: 'x' };
  assert.deepStrictEqual(svc.serviceEnv({ home: '/home/u/.hare', env }), {
    HARE_HOME: '/home/u/.hare', PATH: '/opt/homebrew/bin:/usr/bin:/bin', LANG: 'zh_CN.UTF-8', LC_CTYPE: 'zh_CN.UTF-8',
  });

  const plist = svc.buildLaunchdPlist({ home: '/home/u/.hare', env });
  assert.ok(plist.includes('<key>PATH</key><string>/opt/homebrew/bin:/usr/bin:/bin</string>'));
  assert.ok(plist.includes('<key>LANG</key><string>zh_CN.UTF-8</string>'));
  assert.ok(!plist.includes('SECRET_TOKEN'), '只带白名单里的变量，别把 shell 里的密钥写进 plist');

  const unit = svc.buildSystemdUserUnit({ home: '/home/u/.hare', env });
  assert.match(unit, /^Environment=PATH=\/opt\/homebrew\/bin:\/usr\/bin:\/bin$/m);
  assert.match(unit, /^Environment=LC_CTYPE=zh_CN\.UTF-8$/m);
  assert.ok(!unit.includes('SECRET_TOKEN'));
});

test('没设语言环境就不写；systemd 的值里有空格时整项加引号', () => {
  assert.deepStrictEqual(svc.serviceEnv({ home: '/h', env: { PATH: '/usr/bin' } }), { HARE_HOME: '/h', PATH: '/usr/bin' });
  const unit = svc.buildSystemdUserUnit({ home: '/h', env: { PATH: '/opt/my tools/bin:/usr/bin' } });
  assert.match(unit, /^Environment="PATH=\/opt\/my tools\/bin:\/usr\/bin"$/m);
});

test('默认参数用的是这份检出里的 cli.js 绝对路径', () => {
  const cli = svc.cliPath();
  assert.ok(path.isAbsolute(cli));
  assert.strictEqual(path.basename(cli), 'cli.js');
  assert.ok(svc.buildSystemdUserUnit().includes(cli));
});

test('不支持的平台：安装/卸载直接报错，不去写一个没人会读的文件', async () => {
  await assert.rejects(svc.installService({ platform: null }), /不支持的平台/);
  await assert.rejects(svc.uninstallService({ platform: null }), /不支持的平台/);
  assert.deepStrictEqual(svc.serviceStatus({ platform: null }).installed, false);
});

test('Linux 重装服务：重读 unit 后显式重启 —— 已经在跑的 daemon 换上新的 PATH / 语言环境', () => {
  // 不碰本机的 systemd：子进程把 HOME / HARE_HOME 指到临时目录，PATH 最前面放一个记录参数的 systemctl 替身
  //（installService 和线上一样按 PATH 找 systemctl）。`enable --now` 对已经在跑的服务什么都不做，
  // 旧进程继续用装之前的环境 —— 用户照文档在对的 shell 里重装，还是找不到 zmx。
  const fs = require('node:fs');
  const { execFileSync } = require('node:child_process');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-service-'));
  try {
    const bin = path.join(tmp, 'bin');
    const calls = path.join(tmp, 'systemctl-calls.log');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'systemctl'), `#!/bin/sh\necho "$*" >> "${calls}"\n`, { mode: 0o755 });
    const zmx = execFileSync('/bin/sh', ['-c', 'command -v zmx'], { encoding: 'utf8' }).trim();
    fs.symlinkSync(zmx, path.join(bin, 'zmx'));
    const install = (pathEnv) => execFileSync(process.execPath, ['-e',
      `require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'service.js'))}).installService({ platform: 'systemd-user' })`,
    ], { env: { HOME: tmp, HARE_HOME: path.join(tmp, '.hare'), PATH: pathEnv, LANG: 'zh_CN.UTF-8' } });
    const unitFile = path.join(tmp, '.config', 'systemd', 'user', 'hare-daemon.service');

    install(`${bin}:/usr/bin:/bin`);
    install(`${bin}:/opt/new-tools/bin:/usr/bin:/bin`);   // 换了一个 PATH 重装
    assert.match(fs.readFileSync(unitFile, 'utf8'), /^Environment=PATH=.*\/opt\/new-tools\/bin:\/usr\/bin:\/bin$/m);
    const once = ['--user show-environment', '--user show hare-daemon.service --property=Environment --value', '--user daemon-reload', '--user enable hare-daemon.service', '--user restart hare-daemon.service'];
    assert.deepStrictEqual(fs.readFileSync(calls, 'utf8').trim().split('\n'), [...once, ...once],
      '首次安装与重装都是：看用户级 systemd 能不能用 → 托管的是不是另一个 Hare → 重读 unit → 开机自启 → 重启（restart 对没在跑的服务就是启动）');

    // 容器里 systemctl --user 连不上，没有人登录桌面的 Mac 上没有 gui/<uid>：写下用不上的单元，hare upgrade 会以为 daemon 由它拉起
    fs.rmSync(unitFile);
    fs.writeFileSync(path.join(bin, 'systemctl'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'launchctl'), `#!/bin/sh\necho "launchctl $*" >> "${calls}"\nexit 112\n`, { mode: 0o755 });
    for (const [platform, why] of [['systemd-user', /用不了用户级 systemd/], ['launchd', /还没有人登录桌面/]]) {
      assert.throws(() => execFileSync(process.execPath, ['-e',
        `require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'service.js'))}).installService({ platform: '${platform}' })`,
      ], { env: { HOME: tmp, HARE_HOME: path.join(tmp, '.hare'), PATH: `${bin}:/usr/bin:/bin` }, stdio: ['ignore', 'ignore', 'pipe'] }), why);
    }
    assert.ok(!fs.existsSync(unitFile) && !fs.existsSync(path.join(tmp, 'Library')));
    assert.strictEqual(fs.readFileSync(calls, 'utf8').trim().split('\n').at(-1), `launchctl print gui/${process.getuid()}`, '只问了一句，别的都没做');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('由系统托管的是哪个 Hare：照 launchctl print 和 systemctl show 说的 HARE_HOME；同一个目录、数据没了、没写的都不算另一个', async () => {
  const fs = require('node:fs');
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-service-')));
  const saved = { PATH: process.env.PATH, HARE_HOME: process.env.HARE_HOME };
  try {
    const [bin, mine, other, left] = ['bin', 'mine', 'an other "one" \\\\ here', 'left'].map((d) => path.join(tmp, d));
    for (const d of [bin, mine, other, left]) fs.mkdirSync(d);
    fs.writeFileSync(path.join(other, 'config.json'), '{}');
    fs.writeFileSync(path.join(left, 'project-dirs.json'), '{}');   // 删掉以后，还在跑的 daemon 又写出来的
    fs.symlinkSync(mine, path.join(tmp, 'link'));
    const says = (name, text) => {
      fs.writeFileSync(path.join(tmp, `${name}.txt`), text);
      fs.writeFileSync(path.join(bin, name), `#!/bin/sh\ncat '${path.join(tmp, `${name}.txt`)}'\n`, { mode: 0o755 });
    };
    Object.assign(process.env, { PATH: `${bin}:/usr/bin:/bin`, HARE_HOME: mine });
    // 两边的真实格式（macOS 26.2、systemd 249）：systemd 给带空白的整项加引号，引号和反斜杠前面加反斜杠
    const launchd = (home) => `gui/501/com.hare.daemon = {\n\tstate = running\n\n\tdefault environment = {\n\t\tPATH => /usr/bin:/bin\n\t}\n\n`
      + `\tenvironment = {\n\t\tLANG => zh_CN.UTF-8\n${home ? `\t\tHARE_HOME => ${home}\n` : ''}\t\tXPC_SERVICE_NAME => com.hare.daemon\n\t}\n}\n`;
    const systemd = (home) => `PATH=/usr/bin:/bin${home ? (/\s/.test(home) ? ` "HARE_HOME=${home.replace(/["\\]/g, '\\$&')}"` : ` HARE_HOME=${home}`) : ''} LANG=C.UTF-8\n`;
    for (const [home, expected, manages] of [[other, other, false], [mine, null, true], [path.join(tmp, 'link'), null, true], [path.join(tmp, 'gone'), null, false], [left, null, false], ['', null, true]]) {
      says('launchctl', launchd(home));
      says('systemctl', systemd(home));
      for (const platform of ['launchd', 'systemd-user']) {
        assert.strictEqual(await svc.anotherHare(platform), expected, `${platform} ${home}`);
        assert.strictEqual(await svc.managesThisHare(platform), manages, `${platform} ${home}`);
        assert.strictEqual(await svc.anotherHare(platform, 'relay'), home === left ? left : expected, `${platform} relay ${home}`);
      }
    }
  } finally {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('配对桌面共享独立托管，登录时自动运行，配置从 HARE_HOME 读取', () => {
  const spec = svc.shareSpec();
  assert.ok(spec.launchd.includes('<string>com.hare.share</string>'));
  assert.ok(spec.launchd.includes('<string>_share</string>'));
  assert.ok(spec.launchd.includes('<key>KeepAlive</key><true/>'));
  assert.ok(spec.launchd.includes('<key>RunAtLoad</key><true/>'));
  assert.match(spec.systemd, /ExecStart=.* pair _share/);
  assert.match(spec.systemd, /Restart=always/);
  assert.match(spec.systemd, /WantedBy=default.target/);
  assert.ok(svc.serviceFilePath('systemd-user', 'share').endsWith('/hare-share.service'));
  for (const specText of Object.values(spec)) {
    assert.ok(specText.includes('HARE_HOME'));
    assert.ok(!specText.includes('--daemon'));
  }
});

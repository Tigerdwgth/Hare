// tests/menubar-install.test.mts
// packages/menubar-macos/install.sh 重装时换 LaunchAgent 的那一步：真脚本、临时 HOME。
// 编译、签名和系统设置用 PATH 最前面的替身跳过；launchctl 替身像真的一样：bootout 之后 label 还占着一会儿，这时 bootstrap 会失败。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { runAsync } from './helpers/release-fixtures.mts';

const INSTALL = path.resolve(import.meta.dirname, '..', 'packages', 'menubar-macos', 'install.sh');

/** 已装着旧版本（plist 内容不同）的机器；bootout 之后还要查 lingering 次 label 才消失。 */
function machine(t: TestContext, lingering: number) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-menubar-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  const home = path.join(root, 'home');
  const plist = path.join(home, 'Library', 'LaunchAgents', 'com.hare.menubar.plist');
  fs.mkdirSync(bin);
  fs.mkdirSync(path.dirname(plist), { recursive: true });
  fs.writeFileSync(plist, 'old plist');
  const loaded = path.join(root, 'loaded');   // 有这个文件 = label 占着；内容 = bootout 后还要占多少次查询
  fs.writeFileSync(loaded, '');
  const stub = (name: string, body: string) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  stub('swift', `case "$*" in *--show-bin-path*) echo '${root}' ;; esac`);
  fs.writeFileSync(path.join(root, 'HareMenuBar'), '');
  for (const name of ['codesign', 'plutil', 'defaults']) stub(name, 'exit 0');
  stub('launchctl', `
echo "$1" >> '${root}/calls'
case "$1" in
  bootout) echo ${lingering} > '${loaded}' ;;
  print)
    [ -f '${loaded}' ] || exit 113
    n=$(cat '${loaded}')
    [ -z "$n" ] && exit 0
    if [ "$n" -le 0 ]; then rm '${loaded}'; exit 113; fi
    echo $((n - 1)) > '${loaded}' ;;
  bootstrap)
    if [ -f '${loaded}' ]; then echo 'Bootstrap failed: 5: Input/output error' >&2; exit 5; fi
    touch '${loaded}' ;;
esac`);
  const env = { HOME: home, PATH: `${bin}:/usr/bin:/bin`, TMPDIR: root };
  return { root, plist, install: (extra = {}) => runAsync('/bin/bash', [INSTALL], { env: { ...env, ...extra } }), calls: () => fs.readFileSync(path.join(root, 'calls'), 'utf8').trim().split('\n') };
}

test('旧的应用还在退出时等它的 label 消失，再装上新的 LaunchAgent', async t => {
  const m = machine(t, 4);
  const r = await m.install();
  assert.equal(r.code, 0, r.out);
  assert.match(fs.readFileSync(m.plist, 'utf8'), /<string>com\.hare\.menubar<\/string>/);
  assert.equal(m.calls().filter(c => c === 'bootstrap').length, 1);
});

test('一直退不掉：说清楚怎么办，旧的 plist 不动', async t => {
  const m = machine(t, 1000);
  const r = await m.install();
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /launchctl bootout gui\/\d+\/com\.hare\.menubar/);
  assert.equal(fs.readFileSync(m.plist, 'utf8'), 'old plist');
  assert.ok(!m.calls().includes('bootstrap'));
});

test('给了编好的可执行文件就不编译，装上的就是它（没装 Xcode 的 Mac）', async t => {
  const m = machine(t, 0);
  fs.writeFileSync(path.join(m.root, 'bin', 'swift'), '#!/bin/sh\necho no compiler here >&2; exit 1\n', { mode: 0o755 });
  const built = path.join(m.root, 'built elsewhere');
  fs.writeFileSync(built, 'built elsewhere');
  const r = await m.install({ HARE_MENUBAR_BIN: built });
  assert.equal(r.code, 0, r.out);
  assert.equal(fs.readFileSync(path.join(m.root, 'home/Applications/HareMenuBar.app/Contents/MacOS/HareMenuBar'), 'utf8'), 'built elsewhere');
});

test('再装一次、LaunchAgent 没变：照样重新登记，不踢旧的服务（它记着旧程序的签名，新程序会被系统拦下）', async t => {
  const m = machine(t, 2);
  for (let i = 0; i < 2; i++) { const r = await m.install(); assert.equal(r.code, 0, r.out); }
  assert.equal(m.calls().filter(c => c === 'bootstrap').length, 2);
  assert.ok(!m.calls().includes('kickstart'));
});

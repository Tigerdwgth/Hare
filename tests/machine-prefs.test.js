// tests/machine-prefs.test.js
// 前端纯函数：默认开发机选择（machine-prefs）与路径工具（path-utils）。
// frontend 包是 ESM，从 CJS 测试里用动态 import 载入；这几个函数不碰 localStorage。
const assert = require('node:assert');
const { test, before } = require('node:test');

let prefs, paths;
before(async () => {
  prefs = await import('../packages/server/frontend/src/machine-prefs.js');
  paths = await import('../packages/server/frontend/src/path-utils.js');
});

const MACHINES = [{ machineId: 'gpubox1-dev' }, { machineId: 'workbox' }];

test('从没选过、也没给首选机器时落在列表第一台：不认任何写死的机器名', () => {
  assert.strictEqual(prefs.resolveDefaultMachine(MACHINES, null), 'gpubox1-dev');
  assert.strictEqual(prefs.resolveDefaultMachine([...MACHINES].reverse(), null), 'workbox');
  assert.strictEqual(prefs.DEFAULT_MACHINE_ID, undefined, '模块不再导出写死的默认机器');
});

test('用户选过的机器在线则沿用', () => {
  assert.strictEqual(prefs.resolveDefaultMachine(MACHINES, 'gpubox1-dev'), 'gpubox1-dev');
});

test('明确选了「所有开发机」（空串）不会被改成某一台', () => {
  assert.strictEqual(prefs.resolveDefaultMachine(MACHINES, ''), '');
  assert.strictEqual(prefs.resolveDefaultMachine(MACHINES, '', 'workbox'), '', '给了首选机器也不改');
});

test('记住的机器已离线时回落：有在线的首选机器用它，否则列表第一台', () => {
  assert.strictEqual(prefs.resolveDefaultMachine(MACHINES, 'edgebox'), 'gpubox1-dev');
  assert.strictEqual(prefs.resolveDefaultMachine(MACHINES, 'edgebox', 'workbox'), 'workbox');
});

test('首选机器由调用方给（例如 relay 推荐的那台），在线才算', () => {
  assert.strictEqual(prefs.resolveDefaultMachine(MACHINES, null, 'workbox'), 'workbox');
  assert.strictEqual(prefs.resolveDefaultMachine(MACHINES, null, '不存在的机器'), 'gpubox1-dev');
  assert.strictEqual(prefs.resolveDefaultMachine(MACHINES, 'gpubox1-dev', 'workbox'), 'gpubox1-dev', '记住的选择优先于首选机器');
});

test('只有一台在线时就是它', () => {
  const only = [{ machineId: 'gpubox1-dev' }];
  assert.strictEqual(prefs.resolveDefaultMachine(only, null), 'gpubox1-dev');
  assert.strictEqual(prefs.resolveDefaultMachine(only, 'workbox'), 'gpubox1-dev');
  assert.strictEqual(prefs.resolveDefaultMachine(only, null, 'workbox'), 'gpubox1-dev');
});

test('机器列表还没到时保持原选择，不提前钉死', () => {
  assert.strictEqual(prefs.resolveDefaultMachine([], 'workbox'), 'workbox');
  assert.strictEqual(prefs.resolveDefaultMachine([], null), '');
});

test('breadcrumbs 逐段累积绝对路径', () => {
  assert.deepStrictEqual(paths.breadcrumbs('/Users/kai'), [
    { label: '/', path: '/' },
    { label: 'Users', path: '/Users' },
    { label: 'kai', path: '/Users/kai' },
  ]);
});

test('breadcrumbs 过深时中间折叠为 …，保留根与末尾三段', () => {
  const items = paths.breadcrumbs('/a/b/c/d/e');
  assert.deepStrictEqual(items.map(i => i.label), ['/', '…', 'c', 'd', 'e']);
  assert.strictEqual(items[1].path, null, '折叠位不可点击');
  assert.strictEqual(items[4].path, '/a/b/c/d/e');
});

test('breadcrumbs 根目录只有一段', () => {
  assert.deepStrictEqual(paths.breadcrumbs('/'), [{ label: '/', path: '/' }]);
});

test('parentDir 处理尾斜杠与根目录', () => {
  assert.strictEqual(paths.parentDir('/Users/kai/Hare'), '/Users/kai');
  assert.strictEqual(paths.parentDir('/Users/kai/'), '/Users');
  assert.strictEqual(paths.parentDir('/Users'), '/');
  assert.strictEqual(paths.parentDir('/'), '/');
});

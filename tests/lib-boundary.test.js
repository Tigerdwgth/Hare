// lib/ 跑在开发机上，部署时只同步 lib/、hooks/、bin/（CLAUDE.md「各开发机的仓库位置」）。
// 它一旦 require 了 packages/server/ 下的文件，只同步 lib 的机器上 daemon 直接起不来 ——
// 2026-11-26 部署时 lib/migration/probe.js 引了 packages/server/placement.js，就差点这样。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

function jsFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return jsFiles(p);
    return /\.(?:(?:c|m)?js|m?ts)$/.test(e.name) ? [p] : [];   // 新代码是 .mts，同一条规矩
  });
}

// 例外只有在本机起 / 建 relay 的命令：要的就是 packages/server，且都是按需 require（daemon 不走这两条路）
//   `hare --server`：bin/cli.js 起 relay；
//   `hare server init`：bin/cli.js 只在这个子命令里加载 lib/server-init.mts，它在建管理员那一步才 require auth.js（空库时写第一个用户）
const ALLOWED = new Set(['bin/cli.js → ../packages/server/index', 'lib/server-init.mts → ../packages/server/auth.js']);

test('lib/、hooks/、bin/ 不 require packages/server/ 下的任何文件', () => {
  const root = path.join(__dirname, '..');
  const offenders = [];
  for (const dir of ['lib', 'hooks', 'bin']) {
    for (const file of jsFiles(path.join(root, dir))) {
      const src = fs.readFileSync(file, 'utf8');
      for (const m of src.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)|from\s+['"]([^'"]+)['"]/g)) {
        const spec = m[1] || m[2];
        if (!spec.startsWith('.')) continue;
        const target = path.resolve(path.dirname(file), spec);
        const entry = `${path.relative(root, file)} → ${spec}`;
        if (target.startsWith(path.join(root, 'packages', 'server') + path.sep) && !ALLOWED.has(entry)) {
          offenders.push(entry);
        }
      }
    }
  }
  assert.deepEqual(offenders, []);
});

// tests/version-info.test.mts
// 版本信息（lib/version-info.mts）与 relay 对 daemon 自报版本的清洗（packages/server/relay.js 的 sanitizeDaemonInfo）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { installCommand } from '../lib/release-source.mts';
import { buildInfoOf, describe, sameBuild, versionDirName } from '../lib/version-info.mts';

const require = createRequire(import.meta.url);

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hare-vi-'));
}

test('发布包：版本与提交号取 BUILD.json；源码包记下 ref', () => {
  const dir = tmp();
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: '1.2.3' }));
    fs.writeFileSync(path.join(dir, 'BUILD.json'), JSON.stringify({ version: '1.2.3', commit: 'a'.repeat(40), source: 'release', zmx: { min: '1.0.0', tested: '1.0.2' } }));
    assert.deepEqual(buildInfoOf(dir), { version: '1.2.3', commit: 'a'.repeat(40), source: 'release', zmx: { min: '1.0.0', tested: '1.0.2' } });
    fs.writeFileSync(path.join(dir, 'BUILD.json'), JSON.stringify({ version: '1.2.3', commit: 'b'.repeat(40), source: 'ref', ref: 'main' }));
    const info = buildInfoOf(dir);
    assert.equal(info.source, 'ref');
    assert.equal(info.ref, 'main');
    assert.equal(versionDirName(info), `1.2.3-${'b'.repeat(12)}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('新机器的安装命令照签发它的那台的装法：Release 装最新 Release，按 ref 装的装同一个 ref，其余装 main 的源码', () => {
  const script = 'curl -fsSL https://raw.githubusercontent.com/Tigerdwgth/Hare/main/install.sh | sh -s --';
  assert.equal(installCommand({ source: 'release' }), script);
  assert.equal(installCommand({ source: 'ref', ref: 'v4.3.0' }), `${script} --ref v4.3.0`);
  assert.equal(installCommand({ source: 'git' }), `${script} --ref main`);
  assert.equal(installCommand({ source: 'unknown' }), `${script} --ref main`);
});

test('git 检出：package.json 的版本 + HEAD 的提交号；两样都没有时是 unknown', () => {
  const dir = tmp();
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: '9.9.9' }));
    assert.deepEqual(buildInfoOf(dir), { version: '9.9.9', commit: null, source: 'unknown' });
    const git = (...a: string[]) => spawnSync('git', a, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'kai', GIT_AUTHOR_EMAIL: 'kai@example.com', GIT_COMMITTER_NAME: 'kai', GIT_COMMITTER_EMAIL: 'kai@example.com' } });
    git('init', '-q');
    git('add', '.');
    git('commit', '-qm', 'x');
    const head = git('rev-parse', 'HEAD').stdout.trim();
    assert.deepEqual(buildInfoOf(dir), { version: '9.9.9', commit: head, source: 'git' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('比较与描述：有提交号比提交号，没有比版本号；旧 daemon 不报时说清楚', () => {
  assert.equal(sameBuild({ version: '1', commit: 'x' }, { version: '1', commit: 'y' }), false);
  assert.equal(sameBuild({ version: '1', commit: null }, { version: '1', commit: 'y' }), true);
  assert.equal(sameBuild(null, { version: '1', commit: null }), false);
  assert.equal(describe({ version: '4.3.0', commit: 'ab238aaabe0e5fde35f2ac269cb03014264af554' }), '4.3.0（ab238aaabe0e）');
  assert.match(describe(null), /旧版本不上报/);
});

test('relay 只收认识的字段、只要短字符串（daemon 自报的值是外部输入）', () => {
  const { sanitizeDaemonInfo } = require('../packages/server/relay.js');
  assert.equal(sanitizeDaemonInfo(undefined), null);
  assert.equal(sanitizeDaemonInfo('x'), null);
  assert.deepEqual(sanitizeDaemonInfo({ version: '4.3.0', commit: 'c'.repeat(40), node: 'v24.22.3', backend: 'zmx', evil: 'x', platform: 'x'.repeat(200), arch: 1 }), {
    version: '4.3.0', commit: 'c'.repeat(40), source: null, node: 'v24.22.3', platform: null, arch: null, backend: 'zmx',
  });
});

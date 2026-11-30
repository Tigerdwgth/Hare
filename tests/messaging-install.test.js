// tests/messaging-install.test.js
// `--install-messaging` / `--remove-messaging` 用本机真实的 claude / codex / opencode CLI 注册 MCP 服务，
// 全部指到临时 HOME（不碰用户的 ~/.claude.json、~/.codex、~/.config/opencode）。没装的 agent 跳过对应断言。
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { hasCommand } = require('../lib/agent-hooks');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vmsg-install-'));
const has = { claude: hasCommand('claude'), codex: hasCommand('codex'), opencode: hasCommand('opencode') };
const any = has.claude || has.codex || has.opencode;
const saved = {};

before(() => {
  // CLI 子进程按 HOME / XDG_* 找配置；codex 由 install.js 显式给 CODEX_HOME
  for (const k of ['HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'CLAUDE_CONFIG_DIR']) saved[k] = process.env[k];
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = path.join(home, '.config');
  process.env.XDG_DATA_HOME = path.join(home, '.local', 'share');
  process.env.XDG_STATE_HOME = path.join(home, '.local', 'state');
  process.env.XDG_CACHE_HOME = path.join(home, '.cache');
  delete process.env.CLAUDE_CONFIG_DIR;
});

after(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(home, { recursive: true, force: true });
});

function opencodeConfig() {
  const dir = path.join(home, '.config', 'opencode');
  const file = ['opencode.jsonc', 'opencode.json'].map((f) => path.join(dir, f)).find((f) => fs.existsSync(f));
  return file ? JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\s*\/\/.*$/gm, '')) : null;
}

test('按官方方式注册三家 MCP，重复执行结果不变；卸载后 Claude / Codex 的条目没了', { skip: any ? false : '本机没有任何 agent CLI', timeout: 180_000 }, async () => {
  const { installMessaging, removeMessaging, serverCommand, CODEX_ENV_VARS } = require('../lib/messaging/install');
  const cmd = serverCommand();
  assert.ok(cmd.args[0].endsWith(path.join('bin', 'hare-mcp.js')));
  for (let round = 0; round < 2; round++) {
    const result = await installMessaging({ home });
    if (has.claude) {
      assert.match(result.claude, /已注册/);
      const cfg = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8'));
      assert.deepEqual({ ...cfg.mcpServers.hare, env: undefined }, { type: 'stdio', command: cmd.command, args: cmd.args, env: undefined });
    }
    if (has.codex) {
      const toml = fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8');
      assert.equal(toml.match(/\[mcp_servers\.hare\]/g).length, 1, `第 ${round + 1} 次后仍只有一份`);
      assert.ok(toml.includes(`env_vars = [${CODEX_ENV_VARS.map((v) => JSON.stringify(v)).join(', ')}]`), toml);
    }
    if (has.opencode) {
      assert.deepEqual(opencodeConfig().mcp.hare, { type: 'local', command: [cmd.command, ...cmd.args] });
    }
  }
  const removed = await removeMessaging({ home });
  if (has.claude) {
    assert.equal(removed.claude, '已移除');
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')).mcpServers?.hare, undefined);
  }
  if (has.codex) {
    assert.equal(removed.codex, '已移除');
    assert.ok(!fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8').includes('hare'));
  }
  if (has.opencode) assert.match(removed.opencode, /手动/);
});

test('改名前注册过的机器：旧名字的条目被摘掉、只留新名字的一条；OpenCode 摘不了就明说', { skip: any ? false : '本机没有任何 agent CLI', timeout: 180_000 }, async () => {
  const { spawnSync } = require('node:child_process');
  const { installMessaging, removeMessaging } = require('../lib/messaging/install');
  // 改名前的注册：服务名是当时的产品名，入口脚本是当时的文件名。用各家真 CLI 写进临时 HOME
  const OLD_NAME = 'vibeanything';
  const oldArgs = ['--', '/usr/bin/env', 'node', '/Users/kai/VibeAnything/bin/vibe-mcp.js'];
  const add = (cmd, args, opts = {}) => {
    const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 60_000, input: '', ...opts });
    assert.equal(r.status, 0, `${cmd} ${args.join(' ')}: ${r.stderr || r.stdout}`);
  };
  const claudeServers = () => JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')).mcpServers || {};
  const codexToml = () => fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8');
  if (has.claude) {
    add('claude', ['mcp', 'add', '--transport', 'stdio', '--scope', 'user', OLD_NAME, ...oldArgs]);
    assert.ok(claudeServers()[OLD_NAME], '前置：旧条目已写入');
  }
  if (has.codex) {
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
    add('codex', ['mcp', 'add', OLD_NAME, ...oldArgs], { env: { ...process.env, CODEX_HOME: path.join(home, '.codex') } });
    assert.ok(codexToml().includes(`[mcp_servers.${OLD_NAME}]`), '前置：旧条目已写入');
  }
  if (has.opencode) {
    add('opencode', ['mcp', 'add', OLD_NAME, ...oldArgs], { cwd: home, env: { ...process.env, OPENCODE_DISABLE_AUTOUPDATE: '1' } });
    assert.ok(opencodeConfig().mcp[OLD_NAME], '前置：旧条目已写入');
  }

  const result = await installMessaging({ home });
  if (has.claude) assert.deepEqual(Object.keys(claudeServers()), ['hare']);
  if (has.codex) {
    assert.ok(!codexToml().includes(`[mcp_servers.${OLD_NAME}]`), codexToml());
    assert.equal(codexToml().match(/\[mcp_servers\.hare\]/g).length, 1);
  }
  if (has.opencode) {
    assert.ok(opencodeConfig().mcp.hare);
    assert.match(result.opencode, /已注册.*改名前注册的 "vibeanything".*手动/);
  }

  // 没重装过、直接卸载：旧名字的条目同样摘得掉
  if (has.claude) add('claude', ['mcp', 'add', '--transport', 'stdio', '--scope', 'user', OLD_NAME, ...oldArgs]);
  const removed = await removeMessaging({ home });
  if (has.claude) {
    assert.equal(removed.claude, '已移除');
    assert.deepEqual(Object.keys(claudeServers()), []);
  }
  if (has.codex) assert.ok(!codexToml().includes('mcp_servers'), codexToml());
  if (has.opencode) assert.match(removed.opencode, /"hare"、"vibeanything".*手动/);
});

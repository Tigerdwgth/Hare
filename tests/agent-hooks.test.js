const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describe, test, beforeEach, afterEach } = require('node:test');
const { spawn, spawnSync } = require('node:child_process');
const { hookStateFor, fromAgy, isNestedAgent } = require('../hooks/status');
const { createIsolatedZmx, zmxSkipReason } = require('./helpers/isolated-zmx.mts');
const {
  AGY_HOOK_NAME, AGY_STATUS_EVENTS, CLAUDE_STATUS_EVENTS, CODEX_STATUS_EVENTS, installAgyHooks, installClaude,
  installCodexHooksFile, installOpencodePlugin, removeStatusHooks, trustCodexStatusHooks,
} = require('../lib/agent-hooks');

const STATUS_SCRIPT = path.join(__dirname, '..', 'hooks', 'status.js');
const hasCodex = spawnSync('which', ['codex'], { stdio: 'ignore' }).status === 0;

describe('hook 事件 → 灯的状态', () => {
  const cases = [
    ['UserPromptSubmit', {}, 'running'],
    ['PreToolUse', {}, 'running'],
    ['PostToolUse', {}, 'running'],
    ['Stop', {}, 'done'],
    ['StopFailure', {}, 'done'],
    ['Interrupt', {}, 'done'],
    ['SessionEnd', {}, 'done'],
    ['PermissionRequest', {}, 'done'],
    ['Notification', { notification_type: 'permission_prompt' }, 'done'],
    ['Notification', { notification_type: 'idle_prompt' }, 'done'],
    ['Notification', { notification_type: 'auth_success' }, null],
    ['SessionStart', {}, null],
    ['PreToolUse', { agent_id: 'sub-1' }, null],
    ['Stop', { agent_id: 'sub-1' }, null],
    // 停下来问人的工具：Claude 的 AskUserQuestion / ExitPlanMode、Codex 的 request_user_input → 等人（灯熄）
    ['PreToolUse', { tool_name: 'AskUserQuestion' }, 'done'],
    ['PreToolUse', { tool_name: 'ExitPlanMode' }, 'done'],
    ['PreToolUse', { tool_name: 'request_user_input' }, 'done'],
    ['PreToolUse', { tool_name: 'Bash' }, 'running'],
    ['PostToolUse', { tool_name: 'AskUserQuestion' }, 'running'],
    ['PreToolUse', { tool_name: 'AskUserQuestion', agent_id: 'sub-1' }, null],
  ];
  for (const [event, data, expected] of cases) {
    test(`${event} ${JSON.stringify(data)} → ${expected}`, () => {
      assert.strictEqual(hookStateFor(event, data), expected);
    });
  }
});

describe('agy 事件 → 本脚本的字段', () => {
  test('一轮的第一次 PreInvocation 是开始（带上用户输入），之后的是心跳，Stop 结束，SessionStart 在等输入', () => {
    const common = { conversationId: 'conv-1', cwd: '/w' };
    assert.deepStrictEqual(fromAgy({ ...common, hookEventName: 'PreInvocation', invocationNum: 0, lastUserInput: 'go' }),
      { hook_event_name: 'UserPromptSubmit', session_id: 'conv-1', cwd: '/w', prompt: 'go', hare_state: 'running' });
    assert.deepStrictEqual(fromAgy({ ...common, hookEventName: 'PreInvocation', invocationNum: 3, lastUserInput: 'go' }),
      { hook_event_name: 'PreToolUse', session_id: 'conv-1', cwd: '/w', hare_state: 'running' });
    assert.strictEqual(fromAgy({ ...common, hookEventName: 'Stop' }).hare_state, 'done');
    assert.strictEqual(fromAgy({ ...common, hookEventName: 'SessionStart' }).hare_state, 'done');
    assert.strictEqual(fromAgy({ ...common, hookEventName: 'PostToolUse' }), null);
  });

  test('祖先链里有两段 agent 才算嵌套；启动器与本体同名相邻只算一段', () => {
    assert.strictEqual(isNestedAgent(['sh', 'codex', 'zsh', 'agy', 'bash']), true);
    assert.strictEqual(isNestedAgent(['sh', 'claude', 'zsh', 'claude', 'bash']), true);
    assert.strictEqual(isNestedAgent(['sh', 'agy', 'bash']), false);
    assert.strictEqual(isNestedAgent(['codex', 'codex', 'bash']), false);
    assert.strictEqual(isNestedAgent(['node', 'bash']), false);
  });
});

describe('status.js 真实执行', { skip: zmxSkipReason() }, () => {
  let iso, ipc, envInSession;
  beforeEach(() => {
    iso = createIsolatedZmx('hz-status-');
    ipc = fs.mkdtempSync(path.join(os.tmpdir(), 'va-status-'));
    iso.start('probe', ['sleep', '60']);
    envInSession = { HARE_ZMX_DIR: iso.dir, ZMX_DIR: iso.dir, ZMX_SESSION: 'probe' };
  });
  afterEach(() => {
    iso.kill();
    fs.rmSync(ipc, { recursive: true, force: true });
  });

  function run(payload, env = envInSession, args = []) {
    const child = spawn(process.execPath, [STATUS_SCRIPT, ...args], {
      env: { ...process.env, CLAUDE_HOOKS_FEISHU_IPC_DIR: ipc, ZMX_DIR: '', ZMX_SESSION: '', HARE_ZMX_DIR: iso.dir, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });
    child.stdin.end(payload);
    return new Promise((resolve) => child.on('close', () => resolve(output)));
  }

  async function waitForEvent() {
    for (let i = 0; i < 100; i += 1) {
      const files = fs.readdirSync(ipc).filter(f => f.endsWith('.json'));
      if (files.length > 0) return JSON.parse(fs.readFileSync(path.join(ipc, files[0]), 'utf8'));
      await new Promise(r => setTimeout(r, 50));
    }
    throw new Error('没有等到 evt 文件');
  }

  test('工具调用写出带触发时间的心跳事件，且不污染 stdout', async () => {
    const before = Date.now();
    const output = await run(JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'abc', cwd: '/w' }));
    const evt = await waitForEvent();
    assert.strictEqual(output, '');
    assert.strictEqual(evt.hookState, 'running');
    assert.strictEqual(evt.heartbeat, true);
    assert.strictEqual(evt.sessionId, 'abc');
    assert.strictEqual(evt.tmuxSession, 'probe');
    assert.ok(evt.timestamp >= before && evt.timestamp <= Date.now());
  });

  test('Stop 不是心跳，要转发给浏览器', async () => {
    await run(JSON.stringify({ hook_event_name: 'Stop', session_id: 'abc', cwd: '/w' }));
    const evt = await waitForEvent();
    assert.strictEqual(evt.hookState, 'done');
    assert.strictEqual(evt.heartbeat, false);
  });

  test('Notification 带上子类型，浏览器靠它区分「等你确认」和「干完了等输入」', async () => {
    await run(JSON.stringify({ hook_event_name: 'Notification', notification_type: 'permission_prompt', session_id: 'abc', cwd: '/w' }));
    const evt = await waitForEvent();
    assert.strictEqual(evt.hookState, 'done');
    assert.strictEqual(evt.notificationType, 'permission_prompt');
  });

  test('问人的工具（AskUserQuestion）记成等人：不是心跳、子类型 ask_user，要转发给浏览器', async () => {
    await run(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', session_id: 'abc', cwd: '/w' }));
    const evt = await waitForEvent();
    assert.strictEqual(evt.hookEvent, 'PreToolUse');
    assert.strictEqual(evt.hookState, 'done');
    assert.strictEqual(evt.heartbeat, false);
    assert.strictEqual(evt.notificationType, 'ask_user');
  });

  test('ExitPlanMode requests approval', async () => {
    await run(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'ExitPlanMode', session_id: 'work', cwd: '/w' }));
    const evt = await waitForEvent();
    assert.strictEqual(evt.hookState, 'done');
    assert.strictEqual(evt.notificationType, 'permission_prompt');
  });

  test('不在 zmx 里的批量任务不上报（否则浏览器每次 Stop 都响提示音）', async () => {
    await run(JSON.stringify({ hook_event_name: 'Stop', session_id: 'exec', cwd: '/w' }), {});
    await new Promise(r => setTimeout(r, 500));
    assert.deepStrictEqual(fs.readdirSync(ipc), []);
  });

  // 在隔离的 zmx 会话里按真实的进程链跑：agent 用指向 /bin/sh 的同名软链冒充（祖先链按命令名认 agent）
  function runInSession(name, chain, payload, args = []) {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'va-agents-'));
    const input = path.join(bin, 'payload.json');
    fs.writeFileSync(input, payload);
    let command = `${JSON.stringify(process.execPath)} ${JSON.stringify(STATUS_SCRIPT)} ${args.join(' ')} < ${JSON.stringify(input)}; true`;
    for (const agent of [...chain].reverse()) {
      fs.symlinkSync('/bin/sh', path.join(bin, agent));
      command = `${JSON.stringify(path.join(bin, agent))} -c ${JSON.stringify(command)}; true`;
    }
    iso.start(name, ['/bin/sh', '-c', `${command}; sleep 60`], { env: { CLAUDE_HOOKS_FEISHU_IPC_DIR: ipc, HARE_ZMX_DIR: iso.dir } });
    return bin;
  }

  test('agy：camelCase 事件按 agy 上报，stdout 给出 JSON 对象', async () => {
    const output = await run(JSON.stringify({ hookEventName: 'PreInvocation', invocationNum: 0, conversationId: 'conv-agy', cwd: '/w' }),
      envInSession, ['--agy']);
    const evt = await waitForEvent();
    assert.strictEqual(output, '{}');
    assert.deepStrictEqual([evt.agent, evt.hookEvent, evt.hookState, evt.sessionId, evt.cwd],
      ['agy', 'UserPromptSubmit', 'running', 'conv-agy', '/w']);
  });

  test('agy 里起的 codex 是嵌套 agent：它的事件不改会话；agy 自己的照常上报', async () => {
    const stop = JSON.stringify({ hook_event_name: 'SessionEnd', session_id: 'conv-codex', cwd: '/w' });
    const nested = runInSession('nested', ['agy', 'codex'], stop, ['--codex']);
    await new Promise(r => setTimeout(r, 1500));
    assert.deepStrictEqual(fs.readdirSync(ipc), []);
    const own = runInSession('own', ['agy'], JSON.stringify({ hookEventName: 'Stop', conversationId: 'conv-agy', cwd: '/w' }), ['--agy']);
    const evt = await waitForEvent();
    assert.deepStrictEqual([evt.agent, evt.hookState, evt.tmuxSession], ['agy', 'done', 'own']);
    for (const dir of [nested, own]) fs.rmSync(dir, { recursive: true, force: true });
  });

  // OpenCode 的 PATH 里常有一份旧 node（20.x 加载不了 .mts）；这里放一个一跑就退出的顶替它
  test('OpenCode 插件用安装时写下的 Node 上报，不用 PATH 里的那份', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'va-opencode-'));
    try {
      const { file } = installOpencodePlugin({ home, statusScript: STATUS_SCRIPT });
      const plugin = path.join(home, 'plugin.mjs');
      fs.copyFileSync(file, plugin);
      const bin = path.join(home, 'bin');
      fs.mkdirSync(bin);
      fs.writeFileSync(path.join(bin, 'node'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      const host = `import * as plugins from ${JSON.stringify(plugin)};
        for (const load of Object.values(plugins)) {
          const { event } = await load({ directory: '/w' });
          await event({ event: { type: 'session.status', properties: { sessionID: 'ses_1', status: { type: 'busy' } } } });
        }`;
      const child = spawnSync(process.execPath, ['--input-type=module', '-e', host], {
        env: { ...process.env, CLAUDE_HOOKS_FEISHU_IPC_DIR: ipc, ...envInSession, PATH: `${bin}:${path.dirname(iso.real)}:/usr/bin:/bin` }, encoding: 'utf8',
      });
      assert.strictEqual(child.status, 0, child.stderr);
      const evt = await waitForEvent();
      assert.deepStrictEqual([evt.agent, evt.hookEvent, evt.sessionId, evt.tmuxSession], ['opencode', 'UserPromptSubmit', 'ses_1', 'probe']);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test('stdin 不是 JSON 时静默退出', async () => {
    assert.strictEqual(await run('not json'), '');
    await new Promise(r => setTimeout(r, 200));
    assert.deepStrictEqual(fs.readdirSync(ipc), []);
  });
});

describe('安装器', () => {
  let home;
  const statusScript = '/repo dir/hooks/status.js';
  beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'va-home-')); });
  afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });
  const readJson = (...p) => JSON.parse(fs.readFileSync(path.join(home, ...p), 'utf8'));

  test('Claude：补齐缺的事件，保留用户自己的 hook 和其它设置，重复执行不重复安装', () => {
    fs.mkdirSync(path.join(home, '.claude'));
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({
      model: 'x',
      hooks: { Stop: [
        { hooks: [{ type: 'command', command: 'mine.py' }] },
        { hooks: [{ type: 'command', command: 'node "/repo dir/hooks/status.js"', async: true }] },
      ] },
    }));
    assert.strictEqual(installClaude({ home, statusScript }).added, CLAUDE_STATUS_EVENTS.length - 1);
    assert.strictEqual(installClaude({ home, statusScript }).added, 0);
    const settings = readJson('.claude', 'settings.json');
    assert.strictEqual(settings.model, 'x');
    assert.strictEqual(settings.hooks.Stop.length, 2);
    const expected = JSON.stringify(process.execPath) + ' "/repo dir/hooks/status.js"';
    assert.strictEqual(settings.hooks.Stop[1].hooks[0].command, expected);
    assert.strictEqual(settings.hooks.SessionStart[0].hooks[0].command, expected);
    assert.strictEqual(settings.hooks.PreToolUse[0].hooks[0].command, expected);
    assert.strictEqual(settings.hooks.PreToolUse[0].hooks[0].async, true);
  });

  test('Claude：用户自己名字里带 status.js 的 hook 不会让我们的被跳过', () => {
    fs.mkdirSync(path.join(home, '.claude'));
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node /Users/me/tools/git-status.js' }] }] },
    }));
    assert.strictEqual(installClaude({ home, statusScript }).added, CLAUDE_STATUS_EVENTS.length);
    const settings = readJson('.claude', 'settings.json');
    assert.strictEqual(settings.hooks.Stop.length, 2, '用户的 hook 保留，我们的补上');
  });

  test('Codex：SessionEnd 必须同步（否则 Codex 报告警），其余异步', () => {
    assert.strictEqual(installCodexHooksFile({ home, statusScript }).added, CODEX_STATUS_EVENTS.length);
    const { hooks } = readJson('.codex', 'hooks.json');
    assert.strictEqual(hooks.SessionEnd[0].hooks[0].async, undefined);
    assert.strictEqual(hooks.Stop[0].hooks[0].async, true);
    assert.equal(hooks.Stop[0].hooks[0].command, JSON.stringify(process.execPath) + ' "/repo dir/hooks/status.js" --codex');
    assert.ok(hooks.Interrupt);
  });

  test('Darwin 进程参数保留空格和空参数，只取 argc 个参数', () => {
    const { darwinArgvRange } = require('../lib/terminal/process-argv.mts');
    const args = ['codex', 'resume alice', '含空格 的参数', ''];
    const count = Buffer.alloc(4);
    count.writeInt32LE(args.length);
    const record = Buffer.concat([count, Buffer.from('/tmp/program\0\0\0' + args.join('\0') + '\0NAME=value\0')]);
    const [start, end] = darwinArgvRange(record.toString('latin1'));
    assert.deepEqual(record.subarray(start, end).toString().split('\0').slice(0, -1), args);
  });

  test('Codex 信任走官方 RPC：只信任本项目的 hook，第二次无事可做', { skip: hasCodex ? false : 'codex 未安装' }, async () => {
    installCodexHooksFile({ home, statusScript });
    const codexHome = path.join(home, '.codex');
    const hooksFile = path.join(codexHome, 'hooks.json');
    const config = JSON.parse(fs.readFileSync(hooksFile, 'utf8'));
    config.hooks.Stop.push({ hooks: [{ type: 'command', command: 'user-own-hook.sh' }] });
    // 别人的脚本也叫 status.js：不在我们的目录下，不能被顺手信任
    config.hooks.Stop.push({ hooks: [{ type: 'command', command: 'node /elsewhere/hooks/status.js' }] });
    fs.writeFileSync(hooksFile, JSON.stringify(config));

    assert.strictEqual(await trustCodexStatusHooks({ home, statusScript }), CODEX_STATUS_EVENTS.length);
    assert.strictEqual(await trustCodexStatusHooks({ home, statusScript }), 0);
    assert.strictEqual(fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8').match(/trusted_hash/g).length, CODEX_STATUS_EVENTS.length);
  });

  test('OpenCode 插件文件指向仓库里的实现，内容不变时不重写', () => {
    const first = installOpencodePlugin({ home, statusScript });
    assert.strictEqual(first.changed, true);
    const text = fs.readFileSync(first.file, 'utf8');
    assert.ok(text.includes('from "/repo dir/hooks/opencode-status.mjs"'));
    assert.deepStrictEqual(text.match(/^export .*$/gm), [`export const HareStatus = createHareStatus({ node: ${JSON.stringify(process.execPath)} });`]);
    assert.strictEqual(installOpencodePlugin({ home, statusScript }).changed, false);
  });

  test('改名前装过的机器：Claude / Codex 的旧路径条目算装过，不会新旧两套同时触发', () => {
    // 仓库从 /Users/kai/VibeAnything 搬到了 statusScript 所在的新位置，配置里还是旧路径
    const oldCommand = 'node "/Users/kai/VibeAnything/hooks/status.js"';
    const group = (async) => ({ hooks: [{ type: 'command', command: oldCommand, ...(async ? { async: true } : {}) }] });
    fs.mkdirSync(path.join(home, '.claude'));
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'),
      JSON.stringify({ hooks: Object.fromEntries(CLAUDE_STATUS_EVENTS.map(e => [e, [group(true)]])) }));
    fs.mkdirSync(path.join(home, '.codex'));
    fs.writeFileSync(path.join(home, '.codex', 'hooks.json'),
      JSON.stringify({ hooks: Object.fromEntries(CODEX_STATUS_EVENTS.map(e => [e, [group(e !== 'SessionEnd')]])) }));

    assert.strictEqual(installClaude({ home, statusScript }).added, 0);
    assert.strictEqual(installCodexHooksFile({ home, statusScript }).added, 0);
    for (const handlers of Object.values(readJson('.claude', 'settings.json').hooks)) assert.strictEqual(handlers.length, 1);
    for (const handlers of Object.values(readJson('.codex', 'hooks.json').hooks)) {
      assert.strictEqual(handlers.length, 1);
      assert.equal(handlers[0].hooks[0].command, JSON.stringify(process.execPath) + ' "/repo dir/hooks/status.js" --codex');
    }

    // 卸载时旧路径的条目也摘得掉
    removeStatusHooks({ home, statusScript });
    assert.deepStrictEqual(readJson('.codex', 'hooks.json').hooks, {});
  });

  test('改名前装的 OpenCode 插件文件：安装时删掉（否则两个插件各报一次），卸载时也删', () => {
    const pluginsDir = path.join(home, '.config', 'opencode', 'plugins');
    const legacy = path.join(pluginsDir, 'vibeanything-status.js');
    fs.mkdirSync(pluginsDir, { recursive: true });
    const writeLegacy = () => fs.writeFileSync(legacy, 'export { VibeAnythingStatus } from "/Users/kai/VibeAnything/hooks/opencode-status.mjs";\n');
    fs.writeFileSync(path.join(pluginsDir, 'someone-elses.js'), 'export const X = async () => ({});\n');

    writeLegacy();
    const { file } = installOpencodePlugin({ home, statusScript });
    assert.strictEqual(path.basename(file), 'hare-status.js');
    assert.deepStrictEqual(fs.readdirSync(pluginsDir).sort(), ['hare-status.js', 'someone-elses.js']);

    writeLegacy();
    removeStatusHooks({ home, statusScript });
    assert.deepStrictEqual(fs.readdirSync(pluginsDir), ['someone-elses.js'], '别人的插件不动');
  });

  test('agy：全局 hooks.json 里写一条具名 hook，保留用户的；内容不变时不重写，卸载只摘我们的', () => {
    const file = path.join(home, '.gemini', 'config', 'hooks.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ 'user-lint': { PostToolUse: [{ matcher: '*', hooks: [{ command: './lint.sh' }] }] } }));
    assert.strictEqual(installAgyHooks({ home, statusScript }).changed, true);
    const config = readJson('.gemini', 'config', 'hooks.json');
    assert.deepStrictEqual(Object.keys(config), ['user-lint', AGY_HOOK_NAME]);
    assert.deepStrictEqual(Object.keys(config[AGY_HOOK_NAME]), AGY_STATUS_EVENTS);
    for (const event of AGY_STATUS_EVENTS) {
      assert.deepStrictEqual(config[AGY_HOOK_NAME][event].map(h => h.command),
        [`${JSON.stringify(process.execPath)} "/repo dir/hooks/status.js" --agy`]);
    }
    assert.strictEqual(installAgyHooks({ home, statusScript }).changed, false);
    removeStatusHooks({ home, statusScript });
    assert.deepStrictEqual(Object.keys(readJson('.gemini', 'config', 'hooks.json')), ['user-lint']);
  });

  test('卸载只摘本项目的 hook，用户的 hook 保留', () => {
    installCodexHooksFile({ home, statusScript });
    const { file } = installOpencodePlugin({ home, statusScript });
    const hooksFile = path.join(home, '.codex', 'hooks.json');
    const config = JSON.parse(fs.readFileSync(hooksFile, 'utf8'));
    config.hooks.Stop.push({ hooks: [{ type: 'command', command: 'user-own-hook.sh' }] });
    config.hooks.Stop.push({ hooks: [{ type: 'command', command: 'node /elsewhere/hooks/status.js' }] });
    fs.writeFileSync(hooksFile, JSON.stringify(config));

    removeStatusHooks({ home, statusScript });
    const { hooks } = readJson('.codex', 'hooks.json');
    assert.deepStrictEqual(Object.keys(hooks), ['Stop']);
    assert.deepStrictEqual(hooks.Stop.map(g => g.hooks[0].command), ['user-own-hook.sh', 'node /elsewhere/hooks/status.js']);
    assert.strictEqual(fs.existsSync(file), false);
  });
});

describe('OpenCode 事件跟踪', () => {
  let createStatusTracker;
  let reports;
  let onEvent;
  const status = (sessionID, type) => ({ type: 'session.status', properties: { sessionID, status: { type } } });

  beforeEach(async () => {
    ({ createStatusTracker } = await import('../hooks/opencode-status.mjs'));
    reports = [];
    onEvent = createStatusTracker((event, sessionId) => reports.push([event, sessionId]));
  });

  test('busy 点亮，idle 熄灭，重复事件不重复上报', () => {
    onEvent(status('a', 'busy'));
    onEvent(status('a', 'busy'));
    onEvent(status('a', 'idle'));
    onEvent({ type: 'session.idle', properties: { sessionID: 'a' } });
    assert.deepStrictEqual(reports, [['UserPromptSubmit', 'a'], ['Stop', 'a']]);
  });

  test('子会话结束时主会话还在忙，灯不能灭', () => {
    onEvent(status('main', 'busy'));
    onEvent(status('child', 'busy'));
    onEvent(status('child', 'idle'));
    assert.deepStrictEqual(reports, [['UserPromptSubmit', 'main']]);
    onEvent(status('main', 'idle'));
    assert.deepStrictEqual(reports[1], ['Stop', 'main']);
  });

  test('重试中也算在工作', () => {
    onEvent(status('a', 'retry'));
    assert.deepStrictEqual(reports, [['UserPromptSubmit', 'a']]);
  });

  test('等待权限时熄灭，批复后恢复', () => {
    onEvent(status('a', 'busy'));
    onEvent({ type: 'permission.asked', properties: { sessionID: 'a' } });
    onEvent({ type: 'permission.replied', properties: { sessionID: 'a' } });
    assert.deepStrictEqual(reports, [['UserPromptSubmit', 'a'], ['Notification', 'a'], ['UserPromptSubmit', 'a']]);
  });
});

// tests/claude-hooks.test.js
// 「哪几条 hook 是本项目装的」—— 安装时靠它去重，卸载靠它摘除。
//
// 这块原来躺在 bin/cli.js 里，判据写的是改名前的目录名 `claude-hooks-feishu`：
// 仓库第一次改名之后它永远匹配不上 —— 重复跑向导会把 notify.js 再装一遍，
// `--remove` 一条也删不掉（配置目录删了，hook 还挂着每次会话都跑）。
// 用真实形态的 settings.json 片段来验。

const { test } = require('node:test');
const assert = require('node:assert');

const path = require('node:path');
const { commandRunsScript, isOurHook, removeOurHooks } = require('../lib/claude-hooks');
const { getHooksDir, repoRoot } = require('../lib/paths');

/** 这几组 hook 里有没有跑我们的 script（安装时据此原地改命令，而不是再装一条）。 */
const hasHookScript = (groups, script, extraDirs) => groups.some(g => (g.hooks || []).some(h => commandRunsScript(h.command, script, extraDirs)));

const cmd = (command, extra = {}) => ({ hooks: [{ type: 'command', command, ...extra }] });

// 两种真实存在的装法：从前的向导复制到的 <HARE_HOME>/hooks，与直接引用的仓库目录
const WIZARD_NOTIFY = cmd(`node ${path.join(getHooksDir(), 'notify.js')}`);
const REPO_STATUS = cmd(`node ${JSON.stringify(path.join(repoRoot(), 'hooks', 'status.js'))}`, { async: true });
const LEGACY_NOTIFY = cmd('node /home/user/claude-code-hooks-feishu/hooks/notify.js');
const FOREIGN = cmd('node /Users/kai/.claude/hooks/notify_complete.py');
// 用户自己的 hook，文件名或路径里恰好带着我们的脚本名 —— 从前按子串认，会被当成我们的
const USER_NOTIFY = cmd('node /home/alice/.claude/hooks/notify.js');
const USER_GUARD = cmd('python3 /opt/tools/hooks/guard.js');
const USER_GIT_STATUS = cmd('node /home/alice/tools/git-status.js');

test('装过就不再装：按脚本名认，仓库改名后照样认得出来', () => {
  assert.strictEqual(hasHookScript([REPO_STATUS], 'status.js'), true);
  assert.strictEqual(hasHookScript([WIZARD_NOTIFY], 'notify.js'), true);
  assert.strictEqual(hasHookScript([LEGACY_NOTIFY], 'notify.js'), true);
});

test('只按我们的安装路径认：用户自己同名或名字相近的脚本不算装过', () => {
  assert.strictEqual(hasHookScript([USER_NOTIFY], 'notify.js'), false);
  assert.strictEqual(hasHookScript([USER_GIT_STATUS], 'status.js'), false, 'git-status.js 让 status.js 被跳过');
  assert.strictEqual(hasHookScript([cmd('node ./hooks/status.js')], 'status.js'), false, '相对路径无法确认是谁的');
  // 这次安装用到的目录由调用方补进来
  assert.strictEqual(hasHookScript([cmd('node "/repo dir/hooks/status.js"')], 'status.js', ['/repo dir/hooks']), true);
});

test('同一事件下 status.js 的存在不该让 notify.js 被跳过（按具体脚本判，不是按「有没有我们的 hook」）', () => {
  assert.strictEqual(hasHookScript([REPO_STATUS], 'notify.js'), false);
});

test('畸形条目都当「没装过」，不抛', () => {
  assert.strictEqual(hasHookScript([{}, { hooks: [] }, { hooks: [{}] }], 'notify.js'), false);
});

test('认领范围：我们 hooks 目录下的脚本 + 改名前的老形态；别人的 hook 不认领', () => {
  assert.strictEqual(isOurHook(WIZARD_NOTIFY), true);
  assert.strictEqual(isOurHook(REPO_STATUS), true);
  assert.strictEqual(isOurHook(LEGACY_NOTIFY), true);
  assert.strictEqual(isOurHook(FOREIGN), false, '用户自己的 notify_complete.py 不是我们的');
  assert.strictEqual(isOurHook(USER_NOTIFY), false, '~/.claude/hooks/notify.js 是用户自己的');
  assert.strictEqual(isOurHook(USER_GUARD), false);
  assert.strictEqual(isOurHook(undefined), false);
});

test('卸载：摘掉我们的、留下别人的，清空的事件键一起删掉', () => {
  const before = {
    model: 'opus',
    hooks: {
      Stop: [REPO_STATUS, FOREIGN, WIZARD_NOTIFY, USER_NOTIFY],
      PreToolUse: [cmd(`node ${path.join(getHooksDir(), 'guard.js')}`)],
      SessionStart: [cmd('echo hi')],
    },
  };
  const { settings, removed } = removeOurHooks(before);

  assert.strictEqual(removed, 3);
  assert.deepStrictEqual(settings.hooks.Stop, [FOREIGN, USER_NOTIFY], '用户自己的 notify.js 被卸载删掉了');
  assert.strictEqual(settings.hooks.PreToolUse, undefined, '清空的事件不留空数组');
  assert.deepStrictEqual(settings.hooks.SessionStart, [cmd('echo hi')]);
  assert.strictEqual(settings.model, 'opus', 'settings 里的其它设置不能动');
  // 不改入参：调用方可能还要用原值做对比
  assert.strictEqual(before.hooks.Stop.length, 4);
});

test('卸载一份没有 hooks 的 settings 是无害的空操作', () => {
  const { settings, removed } = removeOurHooks({ model: 'opus' });
  assert.strictEqual(removed, 0);
  assert.deepStrictEqual(settings, { model: 'opus' });
  assert.deepStrictEqual(removeOurHooks(undefined), { settings: {}, removed: 0 });
});

test('hooks 里非数组的值原样留着（settings 结构以后可能变）', () => {
  const { settings } = removeOurHooks({ hooks: { weird: 'string' } });
  assert.strictEqual(settings.hooks.weird, 'string');
});

// ── 上一代名字（VibeAnything）时代装的条目：仓库 / 配置目录改名为 Hare 之后也要认得出（docs/rename-to-hare.md）──
// 三种真实形态：向导复制到 ~/.vibeanything/hooks 的、--install-status-hooks 引用仓库目录的（各机器大小写不一）
const RENAMED_WIZARD_NOTIFY = cmd('node /home/alice/.vibeanything/hooks/notify.js');
const RENAMED_REPO_STATUS = cmd('node "/Users/kai/VibeAnything/hooks/status.js"', { async: true });
const RENAMED_OPT_STATUS = cmd('node /opt/vibeanything/hooks/status.js', { async: true });

test('上一代名字时代装的条目算装过：重跑安装不会再加一套', () => {
  assert.strictEqual(hasHookScript([RENAMED_WIZARD_NOTIFY], 'notify.js'), true);
  assert.strictEqual(hasHookScript([RENAMED_REPO_STATUS], 'status.js'), true);
  assert.strictEqual(hasHookScript([RENAMED_OPT_STATUS], 'status.js'), true);
  // 仍然按具体脚本、按 <目录>/hooks/<脚本> 这个位置认，不是看到旧名字就认领
  assert.strictEqual(hasHookScript([RENAMED_REPO_STATUS], 'notify.js'), false);
  assert.strictEqual(hasHookScript([cmd('node /Users/kai/VibeAnything/scripts/status.js')], 'status.js'), false);
  assert.strictEqual(hasHookScript([cmd('node /Users/kai/VibeAnything-notes/hooks/status.js')], 'status.js'), false);
});

test('卸载：上一代名字时代装的条目一并摘掉，用户自己的留下', () => {
  const { settings, removed } = removeOurHooks({
    hooks: {
      Stop: [RENAMED_WIZARD_NOTIFY, RENAMED_REPO_STATUS, FOREIGN, WIZARD_NOTIFY],
      PreToolUse: [RENAMED_OPT_STATUS, USER_GUARD],
    },
  });
  assert.strictEqual(removed, 4);
  assert.deepStrictEqual(settings.hooks, { Stop: [FOREIGN], PreToolUse: [USER_GUARD] });
});

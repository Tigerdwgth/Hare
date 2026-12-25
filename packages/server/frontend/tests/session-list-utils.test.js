import { test } from 'vitest';
import assert from 'node:assert/strict';
import {
  distinctSessionTitles,
  getRunningSessionCommand,
  getRunningSessionDetail,
  getRunningSessionTitle,
  getSessionGitLabel,
  sameNameMarks,
  stopSessionPrompt,
  toolName,
} from '../src/session-list-utils.js';
import { searchSessionsAndFolders } from '../src/session-search.ts';

test('toolName keeps claude explicit instead of collapsing to cc', () => {
  assert.equal(toolName(['claude']), 'claude');
  assert.equal(toolName(['codex']), 'codex');
});

test('running session title prefers project directory name', () => {
  assert.equal(
    getRunningSessionTitle({ sessionId: 'new-codex-1710000000000', cwd: '/workspace/emos' }),
    'emos',
  );
});

test('running session title shows user-given name for renamed/manual sessions', () => {
  // 用户重命名后的会话（会话名即新名）应直接显示该名，而非 cwd 末段
  assert.equal(
    getRunningSessionTitle({ sessionId: '我的项目', cwd: '/workspace/emos' }),
    '我的项目',
  );
  assert.equal(getRunningSessionTitle({ sessionId: 'mywork', cwd: '/home/x' }), 'mywork');
});

test('equal visible titles get the machine, or on one machine a part of the id; rows without a title stay as they are', () => {
  const row = (machineId, sessionId, title, extra) => ({ machineId, sessionId, cwd: '/w/demo', ...(title && { title }), ...extra });
  const names = rows => [...distinctSessionTitles(rows).values()];
  assert.deepEqual(names([row('workbox', 'new-claude-1766490001234', 'Fix login'), row('laptop-a.example.com', 'new-claude-1766490005678', 'Fix login'), row('workbox', 'api', 'Plan')]),
    ['Fix login · workbox', 'Fix login · laptop-a', 'Plan']);
  // Made in the same minute: the ids differ only at the end. Names typed by a person are used whole.
  assert.deepEqual(names([row('workbox', 'new-claude-1766490001234', 'Fix login'), row('workbox', 'new-codex-1766490005678', 'Fix login'), row('laptop-a', 'web', 'Fix login'),
    row('workbox', 'api-server', 'Plan'), row('workbox', 'web-server', 'Plan')]),
  ['Fix login · 1234', 'Fix login · 5678', 'Fix login · laptop-a', 'Plan · api-server', 'Plan · web-server']);
  // A title equal to another session's own name: only the title is marked
  assert.deepEqual(names([row('workbox', 'new-claude-1', 'demo'), row('laptop-a', 'demo'), row('workbox', 'new-claude-2'), row('laptop-a', 'new-claude-3')]),
    ['demo · 1', 'demo', 'demo', 'demo']);
  assert.deepEqual(names([row('workbox', 'a', 'Plan', { pendingName: 'Plan b' }), row('workbox', 'b', 'Plan')]), ['Plan b', 'Plan']);
  assert.deepEqual([...distinctSessionTitles([row('workbox', 'a', 'Plan')]).keys()], ['workbox::a']);
  // With the machine in front, only equal titles on one machine need a mark
  assert.deepEqual([...distinctSessionTitles([row('workbox.example.com', 'api', 'Plan'), row('workbox.example.com', 'web', 'Plan'), row('laptop-a', 'web', 'Plan'), row('laptop-a', 'docs')], true).values()],
    ['workbox/Plan · api', 'workbox/Plan · web', 'laptop-a/Plan', 'laptop-a/docs']);
});

test('the search finds a session by the title it shows, and still by its id', () => {
  const sessions = [{ machineId: 'workbox', sessionId: 'new-claude-17', title: 'Fix login' }, { machineId: 'workbox', sessionId: 'api', agentTitle: 'Fix login too' }];
  const found = query => searchSessionsAndFolders(null, sessions, query).sessions.map(s => s.sessionId);
  assert.deepEqual(found('LOGIN'), ['new-claude-17']);
  assert.deepEqual(found('claude-17'), ['new-claude-17']);
});

test('the search lists the session that did something last first', () => {
  const sessions = [['old', 1000], ['newest', '2026-01-02T00:00:00Z'], ['quiet', undefined], ['newer', 2000]]
    .map(([sessionId, mtime]) => ({ machineId: 'workbox', sessionId, cwd: '/w/shop', mtime }));
  assert.deepEqual(searchSessionsAndFolders(null, sessions, 'shop').sessions.map(s => s.sessionId), ['newest', 'newer', 'old', 'quiet']);
});

test('the question before stopping names the session behind a title', () => {
  const session = { sessionId: 'new-claude-17', cwd: '/w/demo', title: 'Fix login', tool: 'claude' };
  assert.match(stopSessionPrompt('workbox', session, session.sessionId), /workbox:Fix login \(new-claude-17\)/);
  assert.match(stopSessionPrompt('workbox', { ...session, title: undefined }, session.sessionId), /workbox:demo」/);
});

test('running session detail shows full cwd for restore disambiguation', () => {
  assert.equal(
    getRunningSessionDetail({ sessionId: 'new-codex-1710000000000', cwd: '/workspace/emos' }),
    '/workspace/emos',
  );
});

test('running session command follows the actual tool type', () => {
  assert.deepEqual(
    getRunningSessionCommand({ sessionId: 'new-codex-1710000000000', tool: 'codex' }),
    ['codex'],
  );
  assert.deepEqual(
    getRunningSessionCommand({ sessionId: 'sess-123', tool: 'claude' }),
    ['claude', '--resume', 'sess-123'],
  );
});

// ── git 标记（数据形状 = 开发机 lib/git-info.js 的输出） ─────────────

test('git 标记：会话没有 git 字段（不在 git 工作区里）时不显示', () => {
  assert.equal(getSessionGitLabel({ sessionId: 's', cwd: '/tmp' }), null);
  assert.equal(getSessionGitLabel(undefined), null);
});

test('git 标记：主工作区显示仓库名与分支，没有工作树名', () => {
  const git = { root: '/w/shop', repoRoot: '/w/shop', repoName: 'shop', branch: 'main', head: 'c09a5e8', linked: false, worktree: null };
  assert.deepEqual(getSessionGitLabel({ git }), {
    repoName: 'shop', ref: 'main', detached: false, worktree: null,
    title: '仓库：shop（/w/shop）\n分支：main',
  });
});

test('git 标记：链接工作树带工作树名，提示里有工作树完整路径与主仓库路径', () => {
  const git = { root: '/elsewhere/checkout-flow', repoRoot: '/w/shop', repoName: 'shop', branch: 'codex/checkout-flow', head: 'c09a5e8', linked: true, worktree: 'checkout-flow' };
  assert.deepEqual(getSessionGitLabel({ git }), {
    repoName: 'shop', ref: 'codex/checkout-flow', detached: false, worktree: 'checkout-flow',
    title: '仓库：shop（/w/shop）\n分支：codex/checkout-flow\n工作树：checkout-flow（/elsewhere/checkout-flow）',
  });
});

test('git 标记：分离头指针用短提交号代替分支', () => {
  const git = { root: '/w/shop', repoRoot: '/w/shop', repoName: 'shop', branch: null, head: '4f2d9aa', linked: false, worktree: null };
  assert.deepEqual(getSessionGitLabel({ git }), {
    repoName: 'shop', ref: '4f2d9aa', detached: true, worktree: null,
    title: '仓库：shop（/w/shop）\n分离头指针：4f2d9aa',
  });
});

test('git 标记：还没有提交的仓库（head 为 null）照常显示分支', () => {
  const git = { root: '/w/new', repoRoot: '/w/new', repoName: 'new', branch: 'trunk', head: null, linked: false, worktree: null };
  const label = getSessionGitLabel({ git });
  assert.equal(label.ref, 'trunk');
  assert.equal(label.detached, false);
});

test('同一台机器上重名的会话：起过的名字只标不一样的那一段，自动起的标末四位，每个标记都不同', () => {
  const marks = (...ids) => {
    const found = sameNameMarks(ids.map(sessionId => ({ machineId: 'workbox', sessionId, title: 'Fix login' })));
    return ids.map(id => found.get(`workbox::${id}`));
  };
  assert.deepEqual(marks('checkout-rounding-and-tests', 'checkout-rounding-second-try'), ['and-tests', 'second-try']);
  assert.deepEqual(marks('shop', 'shop-2'), ['shop', 'shop-2']);
  assert.deepEqual(marks('shop-fix', 'shop-fix-2', 'shop-try'), ['fix', 'fix-2', 'try']);
  assert.deepEqual(marks('修复_登录', '修复_支付'), ['登录', '支付']);
  assert.deepEqual(marks('checkout-rounding', 'new-claude-1766490001234'), ['checkout-rounding', '1234']);
});

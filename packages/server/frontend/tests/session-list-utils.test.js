import { test } from 'vitest';
import assert from 'node:assert/strict';
import {
  getRunningSessionCommand,
  getRunningSessionDetail,
  getRunningSessionTitle,
  getSessionGitLabel,
  toolName,
} from '../src/session-list-utils.js';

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
  // 用户重命名后的会话（tmux 名即新名）应直接显示该名，而非 cwd 末段
  assert.equal(
    getRunningSessionTitle({ sessionId: '我的项目', cwd: '/workspace/emos' }),
    '我的项目',
  );
  assert.equal(getRunningSessionTitle({ sessionId: 'mywork', cwd: '/home/x' }), 'mywork');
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

// 会话行上的 git 标记（docs/git-worktree-display.md）：仓库名 ⑂ 分支，链接工作树另有一枚标记。
// 渲染真的 SessionTabs / MobileSessionList，数据形状就是开发机下发的 session.git
// （lib/git-info.js 的输出，daemon 侧的真 git 测试在仓库根 tests/git-info.test.js、tests/active-sessions-git.test.js）。

import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { createListPlace } from '../src/mobile/list-place';
import SessionTabs from '../src/SessionTabs.jsx';
import MobileSessionList from '../src/mobile/MobileSessionList.jsx';
import { ThemeContext, DARK } from '../src/theme.js';
import { sessionLightTitle } from '../src/session-light.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let host;
let root;
let calls;

const REPO = '/Users/kai/work/shop';
const WT_CODEX = '/Users/kai/.codex/worktrees/a1b2/checkout-flow';
const WT_CLAUDE = `${REPO}/.claude/worktrees/fix-cart`;
const WT_DETACHED = '/Users/kai/tmp/shop-bisect';

// 同一个仓库 shop 的四个会话（主工作区 + 三个链接工作树），外加一个不在 git 里的
const SESSIONS = [
  {
    machineId: 'workbox', sessionId: 'new-claude-1', cwd: REPO, tool: 'claude', isRunning: true,
    git: { root: REPO, repoRoot: REPO, repoName: 'shop', branch: 'main', head: 'c09a5e8', linked: false, worktree: null },
  },
  {
    machineId: 'workbox', sessionId: 'new-codex-2', cwd: `${WT_CODEX}/src`, tool: 'codex', isRunning: false,
    git: { root: WT_CODEX, repoRoot: REPO, repoName: 'shop', branch: 'codex/checkout-flow', head: 'c09a5e8', linked: true, worktree: 'checkout-flow' },
  },
  {
    machineId: 'workbox', sessionId: 'new-claude-3', cwd: WT_CLAUDE, tool: 'claude', isRunning: false,
    git: { root: WT_CLAUDE, repoRoot: REPO, repoName: 'shop', branch: 'worktree-fix-cart', head: 'c09a5e8', linked: true, worktree: 'fix-cart' },
  },
  {
    machineId: 'workbox', sessionId: 'new-codex-4', cwd: WT_DETACHED, tool: 'codex', isRunning: false,
    git: { root: WT_DETACHED, repoRoot: REPO, repoName: 'shop', branch: null, head: '4f2d9aa', linked: true, worktree: 'shop-bisect' },
  },
  { machineId: 'workbox', sessionId: 'scratch', cwd: '/Users/kai/tmp/notes', tool: 'zsh', isRunning: false },
];

beforeEach(() => {
  localStorage.clear();
  calls = [];
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

const click = (el) => act(() => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
const text = (el, sel) => el.querySelector(sel)?.textContent ?? null;
/** 一行的标记读成 { repo, ref, worktree }；没有标记返回 null。 */
function chipOf(rowEl) {
  if (!rowEl.querySelector('.sess-git-branch')) return null;
  return { repo: text(rowEl, '.sess-git-repo'), ref: text(rowEl, '.sess-git-ref'), worktree: text(rowEl, '.sess-git-worktree') };
}
const expectEllipsis = (el) => {
  expect(el.style.overflow).toBe('hidden');
  expect(el.style.textOverflow).toBe('ellipsis');
  expect(el.style.whiteSpace).toBe('nowrap');
  expect(el.style.minWidth).toBe('0px');
};

// ── 桌面侧栏 ────────────────────────────────────────────────

function renderDesktop(sessions = SESSIONS) {
  act(() => root.render(
    <ThemeContext.Provider value={DARK}>
      <SessionTabs
        selfUsername="kai" activeSessions={sessions} openTerminals={[]}
        active={null} projectFolders={[{ id: 'f1', name: '前端', parentId: null }]}
        onOpen={(...a) => calls.push(['open', ...a])}
        onStop={(...a) => calls.push(['stop', ...a])}
        onPinSession={(...a) => calls.push(['pin', ...a])}
      />
    </ThemeContext.Provider>
  ));
}
const rows = () => [...host.querySelectorAll('.sess-item')];
const rowByCwd = (cwd) => rows().find(r => r.dataset.sessionKey === `workbox::${SESSIONS.find(s => s.cwd === cwd).sessionId}`);

describe('桌面侧栏的会话行', () => {
  test('主工作区：仓库名 + 分支，没有工作树标记；悬停提示里有主仓库路径', () => {
    renderDesktop();
    const row = rowByCwd(REPO);
    expect(chipOf(row)).toEqual({ repo: 'shop', ref: 'main', worktree: null });
    expect(row.querySelector('.sess-git-branch').title).toBe(`仓库：shop（${REPO}）\n分支：main`);
    expect(row.querySelector('.sess-git-ref').dataset.detached).toBeUndefined();
  });

  test('链接工作树：多一枚工作树标记；悬停提示里有工作树的完整路径和主仓库路径', () => {
    renderDesktop();
    const row = rowByCwd(`${WT_CODEX}/src`);
    expect(chipOf(row)).toEqual({ repo: 'shop', ref: 'codex/checkout-flow', worktree: 'checkout-flow' });
    const branch = row.querySelector('.sess-git-branch');
    const worktree = row.querySelector('.sess-git-worktree');
    const title = `仓库：shop（${REPO}）\n分支：codex/checkout-flow\n工作树：checkout-flow（${WT_CODEX}）`;
    expect(branch.title).toBe(title);
    expect(worktree.title).toBe(title);
    // 工作树标记与分支胶囊是两枚不同样式的标记（描边 vs 底色），不是同一枚里的文字
    expect(branch.contains(worktree)).toBe(false);
    expect(worktree.style.border).not.toBe('');
    expect(branch.style.border).toBe('');
    expect(worktree.style.color).not.toBe(branch.style.color);
  });

  test('分离头指针：分支位置显示短提交号', () => {
    renderDesktop();
    const row = rowByCwd(WT_DETACHED);
    expect(chipOf(row)).toEqual({ repo: 'shop', ref: '4f2d9aa', worktree: 'shop-bisect' });
    expect(row.querySelector('.sess-git-ref').dataset.detached).toBe('true');
    expect(row.querySelector('.sess-git-branch').title).toContain('分离头指针：4f2d9aa');
  });

  test('同一个仓库开在不同工作树里的会话，标记两两不同', () => {
    renderDesktop();
    const chips = rows().map(chipOf).filter(Boolean);
    expect(chips).toHaveLength(4);
    expect(chips.every(c => c.repo === 'shop')).toBe(true);
    expect(new Set(chips.map(c => `${c.ref}|${c.worktree}`)).size).toBe(4);
  });

  test('不在 git 里的会话：没有 git 标记，第二行显示机器、harness 和 cwd，允许换行', () => {
    renderDesktop();
    const row = rowByCwd('/Users/kai/tmp/notes');
    expect(chipOf(row)).toBeNull();
    // 行里的线性图标（停止按钮）带 data-icon；git 标记自己的分支 / 工作树小图不带
    expect(row.querySelector('svg:not([data-icon])')).toBeNull();
    const detailLine = row.children[1];
    expect(detailLine.children).toHaveLength(3);
    expect(detailLine.style.flexWrap).toBe('wrap');
    expect([...detailLine.children].map(c => c.className)).toEqual(['sess-machine', 'session-harness', 'sess-cwd']);
  });

  test('标记在第二行、每段文字都可收缩省略：第一行的状态灯、标题、时间、按钮不受它影响', () => {
    renderDesktop();
    const row = rowByCwd(`${WT_CODEX}/src`);
    const [titleLine, detailLine] = row.children;
    expect(titleLine.querySelector('.sess-git-branch, .sess-git-worktree')).toBeNull();
    // 第一行原有的东西都还在：状态灯（带悬停说明的圆点）、停止按钮
    expect(titleLine.querySelector(`[title="${sessionLightTitle('idle')}"]`)).not.toBeNull();
    expect(titleLine.querySelector('button.sess-stop')).not.toBeNull();
    // 第二行依次是：机器、harness、分支胶囊、工作树标记；放不下时后面的换到下一行，而不是被挤没。
    // 有仓库就不写目录（多半是仓库名再来一遍），完整的在悬停提示里
    expect([...detailLine.children].map(c => c.className)).toEqual(['sess-machine', 'session-harness', 'sess-git-branch', 'sess-git-worktree']);
    expect(detailLine.style.flexWrap).toBe('wrap');
    expect(detailLine.style.minWidth).toBe('0px');
    expect(row.querySelector('.sess-name').title.split('\n').at(-1)).toBe(`${WT_CODEX}/src`);
    // 每枚标记都不超过一行宽、可收缩；分支 / 工作树名超长省略，仓库名封顶 8em 后省略
    for (const sel of ['.sess-git-branch', '.sess-git-worktree']) {
      const chip = row.querySelector(sel);
      expect(chip.style.maxWidth).toBe('100%');
      expect(chip.style.minWidth).toBe('0px');
      expect(chip.style.flexShrink).toBe('1');
      expect(chip.style.overflow).toBe('hidden');
    }
    for (const sel of ['.sess-git-repo', '.sess-git-ref', '.sess-git-worktree-name']) expectEllipsis(row.querySelector(sel));
    expect(row.querySelector('.sess-git-repo').style.maxWidth).toBe('8em');
  });

  test('点标记等于点这一行：照常打开会话，带的是会话自己的 cwd', () => {
    renderDesktop();
    click(rowByCwd(WT_CLAUDE).querySelector('.sess-git-worktree'));
    expect(calls).toEqual([['open', 'workbox', 'new-claude-3', ['claude'], WT_CLAUDE]]);
  });

  test('项目文件夹里的行：放进文件夹的会话在文件夹里，机器名与 git 标记并排，都在', () => {
    renderDesktop(SESSIONS.map(s => (s.sessionId === 'new-codex-2' ? { ...s, folderId: 'f1' } : s)));
    expect(host.textContent).toContain('前端');
    expect(rows()).toHaveLength(5);
    const filed = rowByCwd(`${WT_CODEX}/src`);
    expect(filed.closest('.folder-node')).not.toBeNull();
    expect(filed.querySelector('.session-harness').getAttribute('aria-label')).toBe('Codex');
    expect(filed.querySelector('.session-harness').textContent).toBe('');
    // 和顶部额度条一样用品牌标志，不是通用线性图标
    expect(filed.querySelector('.session-harness img.session-harness-logo')).not.toBeNull();
    expect(filed.querySelector('.sess-machine').textContent).toBe('workbox');
    expect(chipOf(filed)).toEqual({ repo: 'shop', ref: 'codex/checkout-flow', worktree: 'checkout-flow' });
  });

  test('置顶组里的行：机器名与 git 标记并排，都在', () => {
    renderDesktop(SESSIONS.map(s => (s.sessionId === 'new-claude-3' ? { ...s, pinnedAt: 1000 } : s)));
    const pinnedToggle = host.querySelector('button.pinned-toggle');
    const pinned = document.getElementById(pinnedToggle.getAttribute('aria-controls'));
    const row = pinned.querySelector('.sess-item');
    expect(row.querySelector('.sess-machine').textContent).toBe('workbox');
    expect(chipOf(row)).toEqual({ repo: 'shop', ref: 'worktree-fix-cart', worktree: 'fix-cart' });
    expect([...row.children[1].children].map(c => c.className)).toEqual(['sess-machine', 'session-harness', 'sess-git-branch', 'sess-git-worktree']);
  });

  test('列表刷新后分支变了，标记跟着变', () => {
    renderDesktop();
    expect(chipOf(rowByCwd(REPO)).ref).toBe('main');
    renderDesktop(SESSIONS.map(s => (s.cwd === REPO ? { ...s, git: { ...s.git, branch: 'release' } } : s)));
    expect(chipOf(rowByCwd(REPO)).ref).toBe('release');
  });
});

// ── 手机会话列表 ──────────────────────────────────────────────

function renderMobile(sessions = SESSIONS) {
  act(() => root.render(
    <ThemeContext.Provider value={DARK}>
      <MobileSessionList
        place={createListPlace()} onBusy={() => {}}
        machines={[{ machineId: 'workbox', defaultWorkDir: '/Users/kai', sessionCount: sessions.length }]}

        sessions={sessions} openSessionKeys={new Set()} activeSessionKey={null}
        onOpen={(...a) => calls.push(['open', ...a])}
        onCloseTab={() => {}} onStop={() => {}} onCreate={() => {}} onRenameSession={() => {}}
      />
    </ThemeContext.Provider>
  ));
}
/** 手机上的一行 = 带 borderLeft 的那层 div，按名字的悬停提示里的 cwd 整串相等来定位（工作树路径以仓库路径开头，不能用 includes）。 */
const mobileRow = (cwd) => {
  const el = [...host.querySelectorAll('.mobile-session-row')].find(row => row.querySelector('.sess-name').parentElement.title.endsWith(`\n${cwd}`));
  if (!el) throw new Error(`找不到 cwd 为「${cwd}」的会话行`);
  return el;
};

describe('手机会话列表的会话行', () => {
  test('同样的内容：仓库 + 分支、工作树标记、分离头指针显示提交号；不在 git 里的没有标记', () => {
    renderMobile();
    expect(chipOf(mobileRow(REPO))).toEqual({ repo: 'shop', ref: 'main', worktree: null });
    expect(chipOf(mobileRow(`${WT_CODEX}/src`))).toEqual({ repo: 'shop', ref: 'codex/checkout-flow', worktree: 'checkout-flow' });
    expect(chipOf(mobileRow(WT_DETACHED))).toEqual({ repo: 'shop', ref: '4f2d9aa', worktree: 'shop-bisect' });
    expect(chipOf(mobileRow('/Users/kai/tmp/notes'))).toBeNull();
    expect(mobileRow(WT_CLAUDE).querySelector('.sess-git-worktree').title).toBe(
      `仓库：shop（${REPO}）\n分支：worktree-fix-cart\n工作树：fix-cart（${WT_CLAUDE}）`,
    );
  });

  test('标记可收缩省略，不再写路径；点标记照常打开会话', () => {
    renderMobile();
    const row = mobileRow(`${WT_CODEX}/src`);
    const branch = row.querySelector('.sess-git-branch');
    const worktree = row.querySelector('.sess-git-worktree');
    for (const chip of [branch, worktree]) {
      expect(chip.style.maxWidth).toBe('100%');
      expect(chip.style.minWidth).toBe('0px');
    }
    for (const sel of ['.sess-git-repo', '.sess-git-ref', '.sess-git-worktree-name']) expectEllipsis(row.querySelector(sel));
    expect(branch.parentElement).toBe(worktree.parentElement);
    expect(branch.parentElement.style.flexWrap).toBe('wrap');
    expect(row.textContent).not.toContain(WT_CODEX);
    expect(mobileRow('/Users/kai/tmp/notes').textContent).toContain('/Users/kai/tmp/notes');
    click(row.querySelector('.sess-git-ref'));
    expect(calls).toEqual([['open', 'workbox', 'new-codex-2', ['codex'], `${WT_CODEX}/src`]]);
  });
});

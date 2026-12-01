import { useTheme } from './theme';
import { getSessionGitLabel } from './session-list-utils';

// 会话行上的 git 标记（docs/git-worktree-display.md）。桌面版 SessionTabs 与手机版 MobileSessionList 共用。
//   「仓库名 ⑂ 分支」一枚胶囊（样式同历史页签的分支徽章）；分离头指针时分支位置是等宽的短提交号。
//   会话在链接工作树（git worktree add 出来的）里时，后面再跟一枚描边的工作树标记 —— 同一个仓库开在
//   不同工作树里的几个会话，靠分支名和这枚标记一眼分开。
// 图标用内联 SVG：⑂ 这类符号在部分系统字体里缺字形。
// 画出来的是一到两枚并列的标记（没有外层包裹），直接当调用方那一行 flex 容器的子项：容器开了换行时，
// 一行放不下就整枚落到下一行；单独一枚比一行还宽才开始省略 —— 先省分支 / 工作树名，仓库名最多占 8em。

const ELLIPSIS = { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' };
const ICON = { flexShrink: 0 };

function BranchIcon({ size }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" style={ICON}>
      <circle cx="4.5" cy="3.5" r="1.8" />
      <circle cx="4.5" cy="12.5" r="1.8" />
      <circle cx="11.5" cy="5.5" r="1.8" />
      <path d="M4.5 5.3v5.4M11.5 7.3c0 2.4-2.6 2.8-7 3" />
    </svg>
  );
}

function WorktreeIcon({ size }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" style={ICON}>
      <path d="M3 2v9.5h4.5M3 6h4.5" />
      <rect x="8.5" y="4" width="5" height="4" rx="0.8" />
      <rect x="8.5" y="9.5" width="5" height="4" rx="0.8" />
    </svg>
  );
}

/**
 * @param {{ session: object, size?: 'sm'|'md' }} props session.git 没有（不在 git 工作区里）时什么都不画
 */
export default function SessionGitChip({ session, size = 'sm' }) {
  const T = useTheme();
  const label = getSessionGitLabel(session);
  if (!label) return null;
  const chip = {
    display: 'inline-flex', alignItems: 'center', gap: '3px', flex: '0 1 auto', minWidth: 0, maxWidth: '100%', overflow: 'hidden',
    fontFamily: T.fontSans, fontSize: size === 'md' ? '0.68rem' : '0.62rem', fontWeight: 500,
  };
  const iconSize = size === 'md' ? 11 : 10;
  return (
    <>
      <span
        className="sess-git-branch"
        title={label.title}
        style={{ ...chip, background: T.bgCard, color: T.textSecondary, borderRadius: T.radiusSm, padding: '1px 4px' }}
      >
        <span className="sess-git-repo" style={{ ...ELLIPSIS, flex: '0 0 auto', maxWidth: '8em' }}>{label.repoName}</span>
        <BranchIcon size={iconSize} />
        <span
          className="sess-git-ref"
          data-detached={label.detached ? 'true' : undefined}
          style={{ ...ELLIPSIS, flex: '0 1 auto', ...(label.detached ? { fontFamily: T.fontMono } : {}) }}
        >{label.ref}</span>
      </span>
      {label.worktree && (
        <span
          className="sess-git-worktree"
          title={label.title}
          style={{ ...chip, color: T.warning, border: `1px solid ${T.warning}`, borderRadius: '3px', padding: '0 4px' }}
        >
          <WorktreeIcon size={iconSize} />
          <span className="sess-git-worktree-name" style={{ ...ELLIPSIS, flex: '0 1 auto' }}>{label.worktree}</span>
        </span>
      )}
    </>
  );
}

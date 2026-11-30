import { useMemo } from 'react';
import { useTheme } from '../theme';
import { groupDocs, docLabel, docAbsPath, formatRelativeTime, formatSize, describeCaps, GIT_MARKS } from './doc-paths';

// 项目文档清单：按「核心 / docs/ / 其它目录」分组，每篇带 git 状态标记与修改时间，可按路径过滤。

const toneColor = (T, tone) => ({ warning: T.warning, success: T.success, muted: T.textMuted }[tone]);

/**
 * @param {object} props
 * @param {{ root: string, docs: object[], capsHit: object[], gitError?: string, receivedAt: number }} props.list
 *        开发机回的清单，receivedAt 是收到它的时刻
 * @param {string} props.filter
 * @param {(text: string) => void} props.onFilter
 * @param {string} [props.currentPath]  正在看的那篇（绝对路径），在清单里高亮
 * @param {(absPath: string) => void} props.onOpen
 * @param {boolean} [props.touch]       手机上行高放大，手指好点
 */
export default function DocList({ list, filter, onFilter, currentPath, onOpen, touch = false }) {
  const T = useTheme();
  const groups = useMemo(() => groupDocs(list.docs, filter), [list.docs, filter]);
  const notes = useMemo(() => describeCaps(list.capsHit), [list.capsHit]);
  const rowPad = touch ? '10px 14px' : '4px 10px';
  const rowFont = touch ? '0.85rem' : '0.76rem';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', minHeight: 0, flex: 1 }}>
      <div style={{ padding: touch ? '8px 12px' : '6px 8px', flexShrink: 0 }}>
        <input
          type="search"
          value={filter}
          onChange={e => onFilter(e.target.value)}
          placeholder={`过滤 ${list.docs.length} 篇文档…`}
          aria-label="过滤文档"
          style={{
            width: '100%', boxSizing: 'border-box', padding: touch ? '8px 10px' : '4px 8px',
            background: T.bgInput, color: T.textPrimary, border: `1px solid ${T.border}`, borderRadius: T.radiusSm,
            // 手机上小于 16px 的输入框一聚焦，iOS 会把整页放大
            fontSize: touch ? '16px' : '0.75rem', fontFamily: T.fontSans, outline: 'none',
          }}
        />
      </div>
      <div data-doc-list style={{ flex: 1, minHeight: 0, overflowY: 'auto', WebkitOverflowScrolling: 'touch', paddingBottom: '6px' }}>
        {list.docs.length === 0 && (
          <div style={{ padding: '10px 12px', color: T.textMuted, fontSize: rowFont }}>
            这个项目里没有找到核心文档（根目录的 markdown / html，以及 docs/、spec/、design/ 这些目录）
          </div>
        )}
        {list.docs.length > 0 && groups.length === 0 && (
          <div style={{ padding: '10px 12px', color: T.textMuted, fontSize: rowFont }}>没有匹配「{filter}」的文档</div>
        )}
        {groups.map(group => (
          <section key={group.key} data-doc-group={group.key}>
            <div style={{
              padding: touch ? '8px 14px 4px' : '6px 10px 2px', color: T.textMuted,
              fontSize: touch ? '0.72rem' : '0.66rem', fontWeight: 600, letterSpacing: '0.04em',
            }}>{group.label} · {group.docs.length}</div>
            {group.docs.map((doc) => {
              const abs = docAbsPath(list.root, doc.path);
              const active = abs === currentPath;
              const mark = GIT_MARKS[doc.git];
              return (
                <button
                  key={doc.path}
                  type="button"
                  data-doc-path={doc.path}
                  aria-current={active ? 'true' : undefined}
                  onClick={() => onOpen(abs)}
                  title={`${doc.path} · ${formatSize(doc.size)}`}
                  style={{
                    display: 'flex', alignItems: 'center', gap: '6px', width: '100%', textAlign: 'left',
                    background: active ? T.accentDim : 'none', border: 'none', cursor: 'pointer',
                    padding: rowPad, color: active ? T.accent : T.textSecondary, fontSize: rowFont, fontFamily: T.fontSans,
                  }}
                >
                  <span style={{
                    flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                    fontWeight: doc.pinned ? 600 : 400, color: active ? T.accent : (doc.pinned ? T.textPrimary : T.textSecondary),
                  }}>{docLabel(doc)}</span>
                  {doc.kind === 'html' && (
                    <span data-doc-kind="html" style={{ flexShrink: 0, fontSize: '0.62rem', color: T.textMuted, border: `1px solid ${T.border}`, borderRadius: '3px', padding: '0 4px' }}>HTML</span>
                  )}
                  {mark && (
                    <span data-doc-git={doc.git} style={{ flexShrink: 0, fontSize: '0.66rem', color: toneColor(T, mark.tone) }}>{mark.label}</span>
                  )}
                  <span style={{ flexShrink: 0, fontSize: '0.66rem', color: T.textMuted, minWidth: '4.2em', textAlign: 'right' }}>
                    {formatRelativeTime(doc.mtime, list.receivedAt)}
                  </span>
                </button>
              );
            })}
          </section>
        ))}
        {(notes.length > 0 || list.gitError) && (
          <div role="note" style={{ margin: '8px 10px 0', padding: '6px 8px', border: `1px dashed ${T.border}`, borderRadius: T.radiusSm, color: T.warning, fontSize: '0.7rem', lineHeight: 1.5 }}>
            {notes.map(note => <div key={note}>{note}</div>)}
            {list.gitError && <div>git 状态没取到：{list.gitError}</div>}
          </div>
        )}
      </div>
    </div>
  );
}

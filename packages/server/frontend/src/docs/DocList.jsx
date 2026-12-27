import { useEffect, useMemo, useRef } from 'react';
import { useTheme } from '../theme';
import { groupDocs, docLabel, docTitle, docAbsPath, formatRelativeTime, formatSize, describeCaps, GIT_MARKS } from './doc-paths';
import { useT } from '../i18n/react';
import { describeServerMessage } from '../i18n/server-errors';
import { prefetchDoc } from './doc-store';
import { hasNews } from './doc-seen';
import './folder-document.css';

// 项目文档清单：按「核心 / docs/ / 其它目录」分组，每篇带 git 状态标记与修改时间，可按路径过滤。

// 指针停在一行上这么久才先读（划过一整列不会每篇都读）；大文件不预读
const HOVER_MS = 60;
const PREFETCH_LIMIT = 512 * 1024;

const toneColor = (T, tone) => ({ warning: T.warning, success: T.success, muted: T.textMuted }[tone]);

/** git 状态读取失败时的说明：旧 daemon 只给字符串；新 daemon 带 code，按当前语言渲染。 */
function gitErrorText(gitError, t) {
  if (typeof gitError === 'string') return t('docs.gitStatusFailed', { error: gitError });
  return describeServerMessage(gitError, t('docs.gitStatusFailed', { error: gitError?.error || '' }));
}

/**
 * @param {object} props
 * @param {{ root: string, docs: object[], capsHit: object[], gitError?: string | { error: string, code: string, params?: object }, receivedAt: number }} props.list
 *        开发机回的清单，receivedAt 是收到它的时刻
 * @param {string} props.filter
 * @param {(text: string) => void} props.onFilter
 * @param {string} [props.currentPath]  正在看的那篇（绝对路径），在清单里高亮
 * @param {(absPath: string) => void} props.onOpen
 * @param {import('./doc-store').DocClient} props.client
 * @param {string} props.machineId
 * @param {string} [props.sessionId]
 * @param {string | null} [props.pendingPath]  点了、还没打开的那篇（绝对路径）
 * @param {boolean} [props.touch]       手机上行高放大，手指好点
 */
export default function DocList({ list, filter, onFilter, currentPath, onOpen, client, machineId, sessionId, pendingPath, touch = false }) {
  const T = useTheme();
  const t = useT();
  // 组名（「核心」）与上限说明在取词那一刻定了语言：t 跟着语言变，切换语言时重算
  // eslint-disable-next-line react-hooks/exhaustive-deps -- t 不在函数体里用，但语言一变组名要重取
  const groups = useMemo(() => groupDocs(list.docs, filter), [list.docs, filter, t]);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 同上
  const notes = useMemo(() => describeCaps(list.capsHit), [list.capsHit, t]);
  const hover = useRef(0);
  useEffect(() => () => clearTimeout(hover.current), []);
  const prefetch = (doc, wait = 0) => {
    clearTimeout(hover.current);
    if (doc.kind !== 'md' || doc.size > PREFETCH_LIMIT) return;
    hover.current = setTimeout(() => prefetchDoc(client, machineId, docAbsPath(list.root, doc.path), { sessionId, includeProjectRoot: true }), wait);
  };
  // 上下键在清单里走，过滤框里按下键进清单、回车打开第一篇
  const boxRef = useRef(null);
  const onKeyDown = (e) => {
    const rows = [...boxRef.current.querySelectorAll('[data-doc-path]')];
    const at = rows.indexOf(e.target.closest('[data-doc-path]'));
    if (at < 0 && (e.nativeEvent.isComposing || !(e.key === 'ArrowDown' || (e.key === 'Enter' && filter)))) return;
    const next = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: rows.length - 1, Enter: at < 0 ? 0 : undefined }[e.key];
    if (next === undefined || !rows.length) return;
    e.preventDefault();
    if (e.key === 'Enter') rows[0].click();
    else if (next < 0) boxRef.current.querySelector('input').focus();
    else rows[Math.min(next, rows.length - 1)].focus();
  };
  const rowPad = touch ? '10px 14px' : '4px 10px';
  const rowFont = touch ? '0.85rem' : '0.76rem';

  return (
    <div ref={boxRef} onKeyDown={onKeyDown} style={{ display: 'flex', flexDirection: 'column', minHeight: 0, flex: 1 }}>
      <div style={{ padding: touch ? '8px 12px' : '6px 8px', flexShrink: 0 }}>
        <input
          type="search"
          value={filter}
          onChange={e => onFilter(e.target.value)}
          placeholder={t('docs.filterPlaceholder', { count: list.docs.length })}
          aria-label={t('docs.filterLabel')}
          style={{
            width: '100%', boxSizing: 'border-box', padding: touch ? '8px 10px' : '4px 8px',
            background: T.bgInput, color: T.textPrimary, border: `1px solid ${T.border}`, borderRadius: T.radiusSm,
            // 手机上小于 16px 的输入框一聚焦，iOS 会把整页放大
            fontSize: touch ? '16px' : T.fontCaption, fontFamily: T.fontSans, outline: 'none',
          }}
        />
      </div>
      <div data-doc-list style={{ flex: 1, minHeight: 0, overflowY: 'auto', WebkitOverflowScrolling: 'touch', paddingBottom: 'calc(6px + var(--safe-bottom, 0px))' }}>
        {list.docs.length === 0 && (
          <div style={{ padding: '10px 12px', color: T.textMuted, fontSize: rowFont }}>
            {t('docs.noCoreDocs')}
          </div>
        )}
        {list.docs.length > 0 && groups.length === 0 && (
          <div style={{ padding: '10px 12px', color: T.textMuted, fontSize: rowFont }}>{t('docs.noMatch', { filter })}</div>
        )}
        {groups.map(group => (
          <section key={group.key} data-doc-group={group.key}>
            <div style={{
              padding: touch ? '8px 14px 4px' : '6px 10px 2px', color: T.textMuted,
              fontSize: T.fontCaption, fontWeight: 600, letterSpacing: '0.04em',
            }}>{group.label} · {group.docs.length}</div>
            {group.docs.map((doc) => {
              const abs = docAbsPath(list.root, doc.path);
              const active = abs === currentPath;
              const news = hasNews(machineId, abs, doc.mtime);
              const mark = news ? undefined : GIT_MARKS[doc.git], title = docTitle(doc);
              return (
                <button
                  key={doc.path}
                  type="button"
                  className="doc-opening"
                  aria-busy={abs === pendingPath || undefined}
                  onPointerEnter={() => prefetch(doc, HOVER_MS)}
                  onPointerLeave={() => clearTimeout(hover.current)}
                  onPointerDown={() => prefetch(doc)}
                  onFocus={() => prefetch(doc, HOVER_MS)}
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
                    fontWeight: doc.pinned ? 600 : 400, color: active ? T.accent : (doc.pinned || title ? T.textPrimary : T.textSecondary),
                  }}>{title ? <>{title} <span style={{ color: T.textMuted, fontWeight: 400 }}>{docLabel(doc)}</span></> : docLabel(doc)}</span>
                  {doc.kind === 'html' && (
                    <span data-doc-kind="html" style={{ flexShrink: 0, fontSize: T.fontCaption, color: T.textMuted, border: `1px solid ${T.border}`, borderRadius: '3px', padding: '0 4px' }}>HTML</span>
                  )}
                  {news && <span data-doc-news style={{ flexShrink: 0, fontSize: T.fontCaption, color: T.accent }}>{t('docs.hasNews')}</span>}
                  {mark && (
                    <span data-doc-git={doc.git} style={{ flexShrink: 0, fontSize: T.fontCaption, color: toneColor(T, mark.tone) }}>{mark.label}</span>
                  )}
                  <span style={{ flexShrink: 0, fontSize: T.fontCaption, color: T.textMuted, minWidth: '4.2em', textAlign: 'right' }}>
                    {formatRelativeTime(doc.mtime, list.receivedAt)}
                  </span>
                </button>
              );
            })}
          </section>
        ))}
        {(notes.length > 0 || list.gitError) && (
          <div role="note" style={{ margin: '8px 10px 0', padding: '6px 8px', border: `1px dashed ${T.border}`, borderRadius: T.radiusSm, color: T.warning, fontSize: T.fontCaption, lineHeight: 1.5 }}>
            {notes.map(note => <div key={note}>{note}</div>)}
            {list.gitError && <div>{gitErrorText(list.gitError, t)}</div>}
          </div>
        )}
      </div>
    </div>
  );
}

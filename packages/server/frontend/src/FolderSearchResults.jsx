import { useTheme } from './theme';
import { useT } from './i18n/react';
import { Icon } from './icons';

// 侧栏搜索结果里的分组标题（「文件夹」「会话」）。
export function SearchHeading({ children }) {
  const T = useTheme();
  return <div role="heading" aria-level={3} className="search-heading" style={{
    padding: '6px 10px 2px', fontSize: '0.7rem', fontWeight: 600, color: T.textMuted,
    textTransform: 'uppercase', letterSpacing: '0.04em',
  }}>{children}</div>;
}

/**
 * 侧栏搜索命中的文件夹：完整路径 + 子树会话数。点一下在树里定位到它（见 folder-reveal.js）。
 * touch：手机上行高放到 44px 的点击目标。
 */
export default function FolderSearchResults({ hits, onReveal, touch = false }) {
  const T = useTheme();
  const t = useT();
  return <section aria-label={t('sessions.searchFolderResults')}>
    <SearchHeading>{t('sessions.searchFolderResults')}</SearchHeading>
    {hits.map(hit => <button type="button" key={hit.id} className="folder-search-hit"
      title={t('sessions.revealFolder', { path: hit.label })} onClick={() => onReveal(hit.id)}
      style={{
        display: 'flex', alignItems: 'center', gap: 6, width: '100%', minHeight: touch ? 44 : 28,
        padding: touch ? '4px 12px' : '0.3rem 0.6rem', border: 0, borderRadius: T.radiusSm, background: 'none',
        color: T.textSecondary, font: 'inherit', fontSize: touch ? T.fontBody : '0.78rem', textAlign: 'left', cursor: 'pointer',
      }}>
      <Icon name="folder" size={touch ? 18 : 14} />
      <span className="folder-search-path" style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: T.textPrimary }}>{hit.label}</span>
      <span className="folder-search-count" style={{ color: T.textMuted, fontVariantNumeric: 'tabular-nums' }}>{hit.count}</span>
    </button>)}
  </section>;
}

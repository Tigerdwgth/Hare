import { useEffect, useState } from 'react';
import { useTheme } from '../theme';
import { basename } from '../path-utils';
import { docAbsPath } from './doc-paths';
import useProjectDocs from './useProjectDocs';
import DocList from './DocList';
import DocViewer from './DocViewer';
import useDocNavigation from './useDocNavigation';
import { useT } from '../i18n/react';
import { Icon } from '../icons';

// 桌面版的「项目文档」面板：文档清单 + 一篇文档，和终端并排（docs/project-docs.md）。
// 面板窄的时候清单在上、文档在下；展开成整宽（或拖得够宽）时清单在左、文档在右。

const LIST_COLLAPSED_KEY = 'hare-docs-list-collapsed';

const barBtn = (T) => ({
  background: 'none', border: `1px solid ${T.border}`, color: T.textSecondary,
  borderRadius: T.radiusSm, cursor: 'pointer', padding: '2px 8px',
  fontSize: '0.72rem', fontFamily: T.fontSans, whiteSpace: 'nowrap', flexShrink: 0,
  display: 'inline-flex', alignItems: 'center', gap: '3px',
});

/**
 * @param {object} props
 * @param {object} props.client     文档客户端（doc-client.js）
 * @param {string} props.machineId
 * @param {string} props.cwd        会话所在目录；项目根由开发机按它现算（git 工作区顶层，不在仓库里就是它自己）
 * @param {boolean} props.visible   看不见时停掉所有轮询
 * @param {boolean} props.wide      够宽：清单放左边；否则放上面
 * @param {boolean} props.expanded  当前是不是铺满整宽
 * @param {() => void} props.onToggleExpand
 * @param {() => void} props.onClose
 * @param {(path: string) => boolean} [props.onInsertPath]  把文档路径敲进会话的终端
 * @param {import('./site-preview').SiteSupport} [props.sitePreview]  HTML 直接浏览还是单文件方式（见 DocViewer）
 * @param {string} [props.sessionId]  面板跟着的那个会话（申请预览凭据时 relay 按它的归属校验）
 * @param {(path: string, hash?: string, search?: string) => void} [props.onShowDoc]
 */
export default function ProjectDocsPanel({ client, machineId, cwd, visible, wide, expanded, onToggleExpand, onClose, onInsertPath, sitePreview, sessionId, onShowDoc }) {
  const T = useTheme();
  const t = useT();
  const { list, error } = useProjectDocs(client, machineId, cwd, visible);
  const nav = useDocNavigation();
  const [filter, setFilter] = useState('');
  const [listCollapsed, setListCollapsed] = useState(() => localStorage.getItem(LIST_COLLAPSED_KEY) === '1');
  const { current, open, openIfEmpty } = nav;

  // 清单到手、还什么都没开：先开第一篇（README / CLAUDE.md 这些置顶的排在最前）
  const first = list?.docs[0];
  useEffect(() => {
    if (!current && first) openIfEmpty(docAbsPath(list.root, first.path));
  }, [current, first, list?.root, openIfEmpty]);

  const toggleList = () => {
    const next = !listCollapsed;
    setListCollapsed(next);
    localStorage.setItem(LIST_COLLAPSED_KEY, next ? '1' : '0');
  };

  const root = list?.root;
  return (
    <div data-project-docs style={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column', background: T.bgBase, overflow: 'hidden' }}>
      {/* 面板标题栏 */}
      <div style={{
        display: 'flex', alignItems: 'center', gap: '6px', padding: '5px 10px',
        borderBottom: `1px solid ${T.border}`, background: T.bgPanel, flexShrink: 0,
      }}>
        <span style={{ fontSize: '0.78rem', fontWeight: 600, color: T.textPrimary, flexShrink: 0 }}>{t('docs.panelTitle')}</span>
        <span title={root || cwd} style={{
          flex: 1, minWidth: 0, fontSize: '0.72rem', color: T.textMuted, fontFamily: T.fontMono,
          overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        }}>{root ? basename(root) : ''}</span>
        <button type="button" onClick={toggleList} aria-pressed={!listCollapsed} title={listCollapsed ? t('docs.showList') : t('docs.hideList')} style={barBtn(T)}>
          <Icon name={listCollapsed ? 'chevron-right' : 'chevron-down'} size={12} />{t('docs.list')}
        </button>
        <button type="button" onClick={onToggleExpand} aria-pressed={expanded} title={expanded ? t('docs.sideBySideTitle') : t('docs.expandTitle')} style={barBtn(T)}>
          {expanded ? t('docs.sideBySide') : t('docs.expand')}
        </button>
        <button type="button" onClick={onClose} title={t('docs.closePanel')} aria-label={t('docs.closePanel')} style={barBtn(T)}><Icon name="close" size={13} /></button>
      </div>

      {!cwd && <div style={{ padding: '1rem 1.2rem', color: T.textMuted, fontSize: '0.8rem' }}>{t('docs.noCwd')}</div>}
      {cwd && !list && !error && <div style={{ padding: '1rem 1.2rem', color: T.textMuted, fontSize: '0.8rem' }}>{t('docs.listLoading')}</div>}
      {cwd && error && (
        <div role="alert" style={{ padding: list ? '4px 10px' : '1rem 1.2rem', color: T.danger, fontSize: list ? '0.7rem' : '0.82rem', flexShrink: 0 }}>
          {t('docs.listFailed', { error })}
        </div>
      )}

      {list && (
        <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: wide ? 'row' : 'column' }}>
          {!listCollapsed && (
            <div style={{
              display: 'flex', flexDirection: 'column', flexShrink: 0, minHeight: 0,
              ...(wide
                ? { width: '260px', borderRight: `1px solid ${T.border}` }
                : { maxHeight: '38%', borderBottom: `1px solid ${T.border}` }),
              background: T.bgPanel,
            }}>
              <DocList list={list} filter={filter} onFilter={setFilter} currentPath={current?.path} onOpen={onShowDoc ?? open} />
            </div>
          )}
          {current && (
            <DocViewer
              client={client}
              machineId={machineId}
              path={current.path}
              hash={current.hash}
              search={current.search}
              seq={current.seq}
              root={list.root}
              assetCwd={list.root}
              visible={visible}
              onOpenDoc={onShowDoc ?? open}
              onBack={nav.canGoBack ? nav.back : undefined}
              onInsertPath={onInsertPath}
              sitePreview={sitePreview}
              sessionId={sessionId}
            />
          )}
        </div>
      )}
    </div>
  );
}

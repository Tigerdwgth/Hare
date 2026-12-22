import { useEffect, useState } from 'react';
import { useTheme } from '../theme';
import { basename } from '../path-utils';
import useProjectDocs from '../docs/useProjectDocs';
import useDocNavigation from '../docs/useDocNavigation';
import DocList from '../docs/DocList';
import DocViewer from '../docs/DocViewer';
import { useT } from '../i18n/react';
import { DocError } from '../docs/DocFeedback';

// 手机版的「项目文档」：会话 ⋯ 里进来的全屏页。懒加载；外层的 position: fixed 壳在 MobileShell 里。
// 屏幕窄，清单和文档不并排：先是清单页，点一篇进文档页，左上角回清单。
// 清单、查看器、自动刷新与桌面版文档面板是同一份（src/docs/）。

const topBtn = (T) => ({
  minHeight: '40px', padding: '4px 12px', borderRadius: T.radiusSm, cursor: 'pointer',
  background: 'transparent', border: `1px solid ${T.border}`, color: T.textSecondary,
  fontSize: '0.85rem', fontFamily: T.fontSans, whiteSpace: 'nowrap', flexShrink: 0,
});

/**
 * @param {object} props
 * @param {import('../docs/doc-store').DocClient} props.client     文档客户端（docs/doc-client.js）
 * @param {string} props.machineId
 * @param {string} props.cwd        会话所在目录（项目根由开发机按它现算）；空串表示这个会话没有目录信息
 * @param {(path: string) => boolean} [props.onInsertPath]  把文档路径敲进这个会话的终端
 * @param {(path: string, hash?: string, search?: string) => void} [props.onShowDoc]  点开的文档由外面打开（标签）
 * @param {string | null} [props.pendingPath]  正在打开的那篇
 * @param {boolean} [props.visible]
 * @param {() => void} [props.onClose]
 * @param {import('../docs/site-preview').SiteSupport} [props.sitePreview]  HTML 直接浏览还是单文件方式（见 DocViewer）
 * @param {string} [props.sessionId]  从哪个会话进来的（申请预览凭据时 relay 按它的归属校验）
 */
export default function MobileDocsSheet({ client, machineId, cwd, onInsertPath, onClose, sitePreview, sessionId, onShowDoc, pendingPath, visible = true }) {
  const T = useTheme();
  const t = useT();
  const { list, error, retry } = useProjectDocs(client, machineId, cwd, visible);
  const { current, canGoBack, open, back } = useDocNavigation();
  const [filter, setFilter] = useState('');
  const [page, setPage] = useState('list');   // 'list' 清单页 / 'doc' 文档页
  const onDoc = page === 'doc' && current && list;

  // 系统返回键 / 硬件键盘的 Esc：文档页回清单，清单页关掉
  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      if (page === 'doc') { e.preventDefault(); setPage('list'); }
      else onClose?.();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [page, onClose]);

  const openDoc = (absPath, hash) => {
    if (onShowDoc) { onShowDoc(absPath, hash); return; }
    open(absPath, hash);
    setPage('doc');
  };

  return (
    <div data-mobile-docs style={{
      flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', background: T.bgBase,
    }}>
      <div style={{
        display: 'flex', alignItems: 'center', gap: '8px', padding: '8px 12px',
        borderBottom: `1px solid ${T.border}`, background: T.bgPanel, flexShrink: 0,
      }}>
        {onDoc && <button type="button" onClick={() => setPage('list')} style={topBtn(T)}>{t('mobile.docsBackToList')}</button>}
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ color: T.textPrimary, fontSize: '0.92rem', fontWeight: 600 }}>{t('mobile.projectDocs')}</div>
          <div style={{
            color: T.textMuted, fontSize: '0.72rem', fontFamily: T.fontMono,
            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          }}>{list ? basename(list.root) : cwd}</div>
        </div>
        {onClose && <button type="button" onClick={onClose} aria-label={t('mobile.closeDocs')} style={topBtn(T)}>{t('common.close')}</button>}
      </div>

      {!cwd && <div style={{ padding: '1.2rem', color: T.textMuted, fontSize: '0.88rem' }}>{t('mobile.docsNoCwd')}</div>}
      {cwd && !list && !error && <div style={{ padding: '1.2rem', color: T.textMuted, fontSize: '0.88rem' }}>{t('mobile.docsLoading')}</div>}
      {cwd && error && <DocError compact={!!list} onRetry={retry}>{t('mobile.docsListFailed', { error })}</DocError>}

      {list && !onDoc && (
        <DocList list={list} filter={filter} onFilter={setFilter} currentPath={current?.path} onOpen={openDoc} touch
          client={client} machineId={machineId} sessionId={sessionId} pendingPath={pendingPath} />
      )}
      {onDoc && (
        <DocViewer
          client={client}
          machineId={machineId}
          path={current.path}
          hash={current.hash}
          search={current.search}
          seq={current.seq}
          visit={current}
          root={list.root}
          assetCwd={list.root}
          visible
          onOpenDoc={openDoc}
          onBack={canGoBack ? back : undefined}
          onInsertPath={onInsertPath}
          sitePreview={sitePreview}
          sessionId={sessionId}
          touch
        />
      )}
    </div>
  );
}

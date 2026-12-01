import { useEffect } from 'react';
import { useTheme } from './theme';
import { parentDir } from './path-utils';
import DocViewer from './docs/DocViewer';
import useDocNavigation from './docs/useDocNavigation';
import { useT } from './i18n/react';

// 「目录」Tab 里点开一篇 markdown / html 时的预览：盖住终端区，用的是文档面板同一个查看器
//（同一套渲染、相对链接在预览里接着开、图片经开发机读回、文件变了自动刷新）。
// 这里没有会话，也就没有现成的项目根：图片等资源按「文档所在目录所属的项目」去读（由开发机判）；
// 直接浏览的 HTML 同理，预览凭据的项目根按文件所在目录定（在 git 仓库里就是仓库顶层）。

/**
 * @param {object} props
 * @param {object} props.client     文档客户端（docs/doc-client.js）
 * @param {string} props.machineId
 * @param {string} props.path       点开的文件（绝对路径）
 * @param {number} [props.selectionSeq] 每次从目录选择文件时递增
 * @param {boolean} props.visible   预览层露着没有（切去别的视图时停掉自动刷新）
 * @param {() => void} props.onClose
 * @param {(path: string) => boolean} [props.onInsertPath]  把路径敲进当前会话的终端；没有打开的会话时不给
 * @param {import('./docs/site-preview').SiteSupport} [props.sitePreview]  HTML 直接浏览还是单文件方式（见 DocViewer）
 */
export default function MarkdownPreview(props) {
  return <MachinePreview key={props.machineId} {...props} />;
}

function MachinePreview({ client, machineId, path, selectionSeq, visible, onClose, onInsertPath, sitePreview }) {
  const T = useTheme();
  const t = useT();
  const { current, canGoBack, open, back } = useDocNavigation();
  useEffect(() => { open(path); }, [path, selectionSeq, open]);
  if (!current) return null;

  return (
    <DocViewer
      client={client}
      machineId={machineId}
      path={current.path}
      hash={current.hash}
      search={current.search}
      seq={current.seq}
      assetCwd={parentDir(current.path)}
      visible={visible}
      onOpenDoc={open}
      onBack={canGoBack ? back : undefined}
      onInsertPath={onInsertPath}
      sitePreview={sitePreview}
      actions={(
        <button
          type="button"
          onClick={onClose}
          style={{
            background: T.bgCard, border: `1px solid ${T.border}`, color: T.textMuted, borderRadius: T.radiusSm,
            cursor: 'pointer', padding: '3px 10px', fontSize: '0.72rem', fontFamily: T.fontSans, flexShrink: 0,
          }}
        >{t('common.close')}</button>
      )}
    />
  );
}

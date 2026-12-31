import { FolderDocumentHeader } from './docs/FolderDocumentHeader';
import { Docs } from './docs/FolderDocsProvider';
import { Icon } from './icons';
import { nativeApp } from './native/app';
import { useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useT } from './i18n/react';
import { useTheme } from './theme';
import { FeishuError, feishuErrorMessage } from './FeishuSync';
import type { FeishuProject, FeishuState, Failure } from './feishu';
import { connectFeishu, feishuRequest, failureOf } from './feishu-client';
import { feishuDocumentUrl } from './feishu-link';
import { loadDocComponent, componentFailure, embedUnavailableCode, projectHttpsUrl, type ComponentAuth, type DocComponent } from './feishu-embed';
export default function FeishuEmbed({ project, session, hideHeader, account, url, name, token, onBack, actions, historyControls, onDocumentLink }: { project?: FeishuProject; session?: {machineId: string; sessionId: string}; hideHeader?: boolean; account?: FeishuState | null; url: string; name: string; token: string; onBack: () => void; actions?: ReactNode; historyControls?: ReactNode; onDocumentLink?: (url: string) => void }) {
  const t = useT(), T = useTheme(), mount = useRef<HTMLDivElement>(null);
  const docs = useContext(Docs);
  const publicHttpsOrigin = docs?.publicHttpsOrigin;
  const unavailableCode = embedUnavailableCode(url) ?? (feishuDocumentUrl(url) ? null : 'embed_unsupported');
  const [loadError, setError] = useState<Failure | null>(null), [ready, setReady] = useState(false), [attempt, setAttempt] = useState(0);
  const error: Failure | null = unavailableCode ? { code: unavailableCode, params: {} } : loadError;
  const [connecting, setConnecting] = useState(false), [connectError, setConnectError] = useState<Failure | null>(null);
  const connection = account?.connection;
  const needsConnection = error?.code === 'embed_connect' || error?.code === 'sync_reauthorize';
  // 只有真的重新连上飞书才重新加载：连接状态刚读到、登录票续期都不算。
  // 签名可能比账号状态先到，两者之间连上的账号，第一次读到就是「已连接」：签名说没连上、之后读到的状态说连上了，也重新加载。
  // 每读到一次状态最多重来一次，授权又失效时不会一直重试。
  const [seen, setSeen] = useState(account), [known, setKnown] = useState(connection);
  if (account !== seen) {
    setSeen(account);
    if (connection) setKnown(connection);
    if (connection === 'connected' && (needsConnection || (known && known !== 'connected'))) setAttempt(n => n + 1);
  }
  const ticket = useRef(token), followLink = useRef(onDocumentLink);
  useEffect(() => { ticket.current = token; followLink.current = onDocumentLink; }, [token, onDocumentLink]);
  const [documentTitle, setDocumentTitle] = useState('');
  const [titleError, setTitleError] = useState<Failure | null>(null);
  async function connect() {
    setConnecting(true);
    setConnectError(null);
    try { await connectFeishu(token, project); }
    catch (error) { setConnectError(failureOf(error)); setConnecting(false); }
  }
  useEffect(() => {
    if (unavailableCode) return;
    let disposed = false, mountedComponent: DocComponent | null = null;
    // start() may append the iframe after navigation while SDK authentication is pending.
    const target = document.createElement('div');
    target.style.height = '100%';
    mount.current!.append(target);
    setError(null); setReady(false); setDocumentTitle(''); setTitleError(null);
    const fail = (failure: Failure) => {
      if (disposed) return;
      // The SDK also reports its timer after a more specific document error.
      setError(previous => failure.code === 'embed_timeout' ? previous ?? failure : failure);
      setReady(false);
    };
    async function open() {
      try {
        const { src, auth } = await feishuRequest<{ src: string; auth: ComponentAuth }>('/embed', 'POST',
          { url: window.location.origin + window.location.pathname, documentUrl: url }, ticket.current);
        if (disposed) return;
        const Sdk = await loadDocComponent();
        if (disposed) return;
        const component = new Sdk({ src, mount: target, auth, theme: T.mode, size: { width: '100%', height: '100%' },
          config: { extensions: { content: { hyperlinkHandler: 'outer' } } },
          onAuthError: error => fail(componentFailure(error, true)), onError: error => fail(componentFailure(error)),
          onMountSuccess: () => {
            if (disposed) return;
            setError(previous => previous?.code === 'embed_timeout' ? null : previous);
            setReady(true);
            if (!name) void component.invoke('GET_SUITE_TITLE').then(result => {
              if (!disposed && result.code === 0) setDocumentTitle(result.data);
            }).catch(error => { if (!disposed) setTitleError(failureOf(error)); });
          },
        });
        try { await component.start(); }
        finally {
          if (disposed) component.destroy();
          else mountedComponent = component;
        }
        if (disposed) return;
        component.register('HYPERLINK_CLICK', ({ url: href }) => {
          if (disposed) return;
          const document = feishuDocumentUrl(href);
          if (document && followLink.current) followLink.current(document.href);
          else if (/^(?:https?:|mailto:|tel:)/i.test(href)) window.open(href, '_blank', 'noopener,noreferrer');
        });
      } catch (error) { fail(failureOf(error)); }
    }
    void open();
    return () => { disposed = true; target.remove(); if (mountedComponent) mountedComponent.destroy(); };
  }, [url, attempt, T.mode, name, unavailableCode]);
  const setupCode = error?.code;
  const reauthorize = connection === 'reauthorize' || setupCode === 'sync_reauthorize';
  const canReload = setupCode === 'embed_timeout' || setupCode === 'embed_load' || setupCode === 'embed_sdk' || setupCode === 'sync_failed'
    || setupCode === 'sync_api_error' || setupCode === 'sync_connection_changed';
  // iOS 版会把另一个地址开在 Safari 视图里，那里没有登录票（同 docs/NewTabLink.tsx）
  const httpsLink = publicHttpsOrigin && nativeApp?.platform !== 'ios' && (project ? projectHttpsUrl(publicHttpsOrigin, project) :
    session ? new URL(location.pathname + '?' + new URLSearchParams({open: session.machineId + '::' + session.sessionId, show: url}), publicHttpsOrigin).href : null);
  return <section data-feishu-embed style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, minWidth: 0 }}>
    {!hideHeader && <FolderDocumentHeader historyControls={historyControls} name={name || documentTitle || t('project.documents')} url={url} externalLabel={t('feishu.embedExternal')} onBack={onBack} actions={actions} />}
    {error ? <div className="feishu-embed-error" role="alert">
      <Icon name="warning" style={{ flexShrink: 0, color: T.warning }} />
      <span style={{ flex: 1 }}>{needsConnection ? t(reauthorize ? 'feishu.reauthorize' : 'feishu.disconnected')
        : feishuErrorMessage(t.locale, error)}</span>
      {setupCode === 'embed_not_configured' && docs?.isAdmin && <small>{t('feishu.embedAdminSetup')}</small>}
      {needsConnection && <button disabled={connecting} onClick={connect}>{t(reauthorize ? 'feishu.reconnect' : 'feishu.connect')}</button>}
      {canReload && <button onClick={() => setAttempt(n => n + 1)}>{t('feishu.embedRetry')}</button>}
      {setupCode === 'embed_insecure_context' && httpsLink && <a href={httpsLink}>{t('feishu.embedOpenHttps')}</a>}
      <a href={url} target="_blank" rel="noopener noreferrer">{t('feishu.open')}</a>
    </div> : !ready && <small role="status">{t('feishu.embedLoading')}</small>}
    {titleError && <FeishuError error={titleError} />}
    {connectError && <FeishuError error={connectError} />}
    <div style={{ position: 'relative', flex: 1, minHeight: 0, visibility: error && error.code !== 'embed_timeout' ? 'hidden' : 'inherit' }}><div ref={mount} style={{ position: 'absolute', inset: 0, height: '100%', width: '100%' }} /></div>
  </section>;
}

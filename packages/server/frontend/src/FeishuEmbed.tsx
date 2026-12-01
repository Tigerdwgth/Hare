import { FolderDocumentHeader } from './docs/FolderDocumentHeader';
import { Icon } from './icons';
import zh from './i18n/locales/zh-CN/feishu';
import type { PlainMessageKey } from './i18n';
import { useEffect, useRef, useState, type ReactNode, type CSSProperties } from 'react';
import { useT } from './i18n/react';
import { useTheme } from './theme';
import { FeishuError } from './FeishuSync';
import { connectFeishu, feishuRequest, failureOf, type FeishuProject, type FeishuState, type Failure } from './feishu';
import { feishuDocumentUrl, loadDocComponent, componentFailure, type ComponentAuth, type DocComponent } from './feishu-embed';
const button: CSSProperties = { padding: '8px 10px', border: '1px solid #8886', borderRadius: 6, background: 'transparent', color: 'inherit', cursor: 'pointer', font: 'inherit' };
export default function FeishuEmbed({ project, connection, url, name, token, onBack, actions, historyControls, onDocumentLink }: { project: FeishuProject; connection?: FeishuState['connection']; url: string; name: string; token: string; onBack: () => void; actions?: ReactNode; historyControls?: ReactNode; onDocumentLink?: (url: string) => void }) {
  const t = useT(), T = useTheme(), mount = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<Failure | null>(null), [ready, setReady] = useState(false), [attempt, setAttempt] = useState(0);
  const [connecting, setConnecting] = useState(false), [connectError, setConnectError] = useState<Failure | null>(null);
  const [documentTitle, setDocumentTitle] = useState('');
  const [titleError, setTitleError] = useState<Failure | null>(null);
  async function connect() {
    setConnecting(true);
    setConnectError(null);
    try { await connectFeishu(token, project); }
    catch (error) { setConnectError(failureOf(error)); setConnecting(false); }
  }
  useEffect(() => {
    let disposed = false, component: DocComponent | null = null;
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
        if (/(^|\.)larksuite\.com$/.test(new URL(url).hostname)) throw { code: 'embed_region', params: {} };
        const auth = await feishuRequest<ComponentAuth>('/embed', 'POST', { url: window.location.origin + window.location.pathname }, token);
        if (disposed) return;
        const Sdk = await loadDocComponent();
        if (disposed) return;
        component = new Sdk({ src: url, mount: target, auth, theme: T.mode, size: { width: '100%', height: '100%' },
          config: { extensions: { content: { hyperlinkHandler: 'outer' } } },
          onAuthError: error => fail(componentFailure(error, true)), onError: error => fail(componentFailure(error)),
          onMountSuccess: () => {
            if (disposed) return;
            setError(previous => previous?.code === 'embed_timeout' ? null : previous);
            setReady(true);
            if (!name) void component!.invoke('GET_SUITE_TITLE').then(result => {
              if (!disposed && result.code === 0) setDocumentTitle(result.data);
            }).catch(error => { if (!disposed) setTitleError(failureOf(error)); });
          },
        });
        await component.start();
        if (disposed) { component.destroy(); return; }
        component.register('HYPERLINK_CLICK', ({ url: href }) => {
          if (disposed) return;
          const document = feishuDocumentUrl(href);
          if (document && onDocumentLink) onDocumentLink(document.href);
          else if (/^(?:https?:|mailto:|tel:)/i.test(href)) window.open(href, '_blank', 'noopener,noreferrer');
        });
      } catch (error) { fail(failureOf(error)); }
    }
    void open();
    return () => { disposed = true; target.remove(); if (component) component.destroy(); };
  }, [url, token, attempt, T.mode, name, onDocumentLink]);
  const setupCode = error?.code;
  const needsConnection = setupCode === 'embed_connect' || setupCode === 'sync_reauthorize';
  const reauthorize = connection === 'reauthorize' || setupCode === 'sync_reauthorize';
  const canReload = setupCode === 'embed_timeout' || setupCode === 'embed_load' || setupCode === 'embed_sdk' || setupCode === 'sync_failed'
    || setupCode === 'sync_api_error' || setupCode === 'sync_connection_changed';
  return <section data-feishu-embed style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, minWidth: 0 }}>
    <FolderDocumentHeader historyControls={historyControls} name={name || documentTitle || t('project.documents')} url={url} externalLabel={t('feishu.embedExternal')} onBack={onBack} actions={actions} />
    {error ? <div role="alert" style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '4px 8px', background: T.bgCard }}>
      <Icon name="warning" style={{ flexShrink: 0, color: T.warning }} />
      <span style={{ flex: 1 }}>{needsConnection ? t(reauthorize ? 'feishu.reauthorize' : 'feishu.disconnected')
        : t(Object.hasOwn(zh, error.code) ? `feishu.${error.code}` as PlainMessageKey : 'feishu.sync_failed')}</span>
      {needsConnection && <button style={button} disabled={connecting} onClick={connect}>{t(reauthorize ? 'feishu.reconnect' : 'feishu.connect')}</button>}
      {canReload && <button style={button} onClick={() => setAttempt(n => n + 1)}>{t('feishu.embedRetry')}</button>}
      <a href={url} target="_blank" rel="noopener noreferrer" style={{ color: T.accent }}>{t('feishu.open')}</a>
    </div> : !ready && <small role="status">{t('feishu.embedLoading')}</small>}
    {titleError && <FeishuError error={titleError} />}
    {connectError && <FeishuError error={connectError} />}
    <div style={{ position: 'relative', flex: 1, minHeight: 0, visibility: error && error.code !== 'embed_timeout' ? 'hidden' : 'visible' }}><div ref={mount} style={{ position: 'absolute', inset: 0, height: '100%', width: '100%' }} /></div>
  </section>;
}

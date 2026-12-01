import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { useT } from './i18n/react';
import { useTheme } from './theme';
import { FeishuError } from './FeishuSync';
import { feishuRequest, failureOf, type Failure } from './feishu';
import { loadDocComponent, componentFailure, type ComponentAuth, type DocComponent } from './feishu-embed';
const button: CSSProperties = { padding: '8px 10px', border: '1px solid #8886', borderRadius: 6, background: 'transparent', color: 'inherit', cursor: 'pointer', font: 'inherit' };
export default function FeishuEmbed({ url, name, token, onBack }: { url: string; name: string; token: string; onBack: () => void }) {
  const t = useT(), T = useTheme(), mount = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<Failure | null>(null), [ready, setReady] = useState(false), [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let disposed = false, component: DocComponent | null = null;
    // start() may append the iframe after navigation while SDK authentication is pending.
    const target = document.createElement('div');
    target.style.height = '100%';
    mount.current!.append(target);
    setError(null); setReady(false);
    const fail = (error: Failure) => { if (!disposed) { setError(error); setReady(false); } };
    async function open() {
      try {
        if (/(^|\.)larksuite\.com$/.test(new URL(url).hostname)) throw { code: 'embed_region', params: {} };
        const auth = await feishuRequest<ComponentAuth>('/embed', 'POST', { url: window.location.origin + window.location.pathname }, token);
        if (disposed) return;
        const Sdk = await loadDocComponent();
        if (disposed) return;
        component = new Sdk({ src: url, mount: target, auth, theme: T.mode, size: { width: '100%', height: '100%' },
          onAuthError: error => fail(componentFailure(error, true)), onError: error => fail(componentFailure(error)),
          onMountSuccess: () => { if (!disposed) setReady(true); }, onMountTimeout: () => fail({ code: 'embed_load', params: { apiCode: 'mount_timeout' } }),
        });
        await component.start();
        if (disposed) component.destroy();
      } catch (error) { fail(failureOf(error)); }
    }
    void open();
    return () => { disposed = true; target.remove(); if (component) component.destroy(); };
  }, [url, token, attempt, T.mode]);
  const setupCode = error?.code;
  const setupMessage = setupCode === 'embed_not_configured' || setupCode === 'embed_connect' || setupCode === 'embed_region'
    ? t(`feishu.${setupCode}`) : null;
  return <section data-feishu-embed style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, minWidth: 0 }}>
    <div style={{ display: 'flex', gap: 8, padding: 12, alignItems: 'center', flexWrap: 'wrap', borderBottom: `1px solid ${T.border}` }}>
      <button style={button} onClick={onBack}>{t('feishu.embedBack')}</button>
      <strong style={{ flex: 1, overflowWrap: 'anywhere', minWidth: 0 }}>{name || t('project.documents')}</strong>
      <a style={button} href={url} target="_blank" rel="noopener noreferrer">{t('feishu.embedExternal')}</a>
    </div>
    {error ? <div style={{ padding: 16, overflow: 'auto' }}>{setupMessage ? <p role="alert">{setupMessage}</p> : <FeishuError error={error} />}<button style={{ ...button, marginTop: 12 }} onClick={() => setAttempt(n => n + 1)}>{t('feishu.embedRetry')}</button></div> : !ready && <p role="status" style={{ padding: '0 16px' }}>{t('feishu.embedLoading')}</p>}
    <div style={{ position: 'relative', flex: 1, minHeight: 0, visibility: error ? 'hidden' : 'visible' }}><div ref={mount} style={{ position: 'absolute', inset: 0, height: '100%', width: '100%' }} /></div>
  </section>;
}

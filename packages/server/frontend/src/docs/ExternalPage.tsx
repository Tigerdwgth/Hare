import { useEffect, useRef, useState } from 'react';
import { useT } from '../i18n/react';
import { describeServerMessage } from '../i18n/server-errors';
import { Icon } from '../icons';
import { EXTERNAL_FRAME_SANDBOX, localFramePolicy, type ExternalFramePolicy } from './external-frame';
import { opensSignedOut } from './NewTabLink';

const reasons = {
  self: 'docs.frameSelf', mixed_content: 'docs.frameMixed', frame_policy: 'docs.framePolicy', invalid_url: 'docs.frameInvalid',
} as const;
const notices = { private_address: 'docs.framePrivate', unverified: 'docs.frameUnverified' } as const;
export default function ExternalPage({ url, title, token }: { url: string; title: string; token: string }) {
  const t = useT();
  const [policy, setPolicy] = useState<ExternalFramePolicy | null>(null), [error, setError] = useState('');
  const [dismissed, setDismissed] = useState(false);
  const local = localFramePolicy(url, location.origin);
  // 登录票会续期：发请求时读最新的，换了票不重新加载开着的网页
  const ticket = useRef(token);
  useEffect(() => { ticket.current = token; }, [token]);
  useEffect(() => {
    if (localFramePolicy(url, location.origin)) return;
    const controller = new AbortController();
    setPolicy(null); setError('');
    async function check() {
      const query = new URLSearchParams({ url, origin: location.origin });
      const response = await fetch('/api/show/frame-policy?' + query, {
        headers: { Authorization: 'Bearer ' + ticket.current }, signal: controller.signal,
      });
      const result = await response.json();
      if (!response.ok) throw new Error(describeServerMessage(result, response.statusText));
      if (!controller.signal.aborted) setPolicy(result);
    }
    void check().catch((e: Error) => { if (!controller.signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, [url]);
  const result = local ?? policy;
  const openLink = !opensSignedOut(url) && <a href={url} target="_blank" rel="noopener noreferrer"
    className={result && !result.allowed && result.reason === 'mixed_content' ? 'show-external-primary' : undefined}>
    {t('docs.openExternal')}</a>;
  if (result?.allowed) return <>
    {result.notice && !dismissed && <div className="show-frame-notice">
      <span>{t(notices[result.notice])}{openLink}</span>
      <button type="button" aria-label={t('common.close')} title={t('common.close')} onClick={() => setDismissed(true)}><Icon name="close" size={14}/></button>
    </div>}
    <iframe className="show-frame" src={url} title={title} sandbox={EXTERNAL_FRAME_SANDBOX} referrerPolicy="no-referrer" />
  </>;
  if (!result && !error) return <p className="show-message" role="status">{t('docs.preparingPage')}</p>;
  return <div className="show-message" role="alert"><Icon name="warning" />
    <span>{result && !result.allowed ? t(reasons[result.reason]) : t('docs.previewFailed', {error})}</span>
    {openLink}
  </div>;
}

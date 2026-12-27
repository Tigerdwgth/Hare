import { useEffect, useState } from 'react';
import { copyTextToClipboard } from './clipboard';
import ErrorText from './ErrorText';
import { useT } from './i18n/react';
import { useTheme } from './theme';

const ONLY_THIS_MACHINE = /^(localhost|.+\.localhost|127\.\d+\.\d+\.\d+|\[::1\])$/;

/**
 * 「设置 → 手机」：手机版地址的二维码。地址里没有登录票或配对码，扫开之后照常登录。
 * @param httpsOrigin relay 配的 https 入口；没配就用这一页自己的来源
 */
export default function PhoneSetting({ httpsOrigin }: { httpsOrigin: string | null | undefined }) {
  const T = useTheme();
  const t = useT();
  const origin = httpsOrigin || location.origin;
  const { hostname } = new URL(origin);
  const reachable = !ONLY_THIS_MACHINE.test(hostname);
  const address = `${origin}/m`;
  const [image, setImage] = useState('');
  const [failure, setFailure] = useState('');
  const [note, setNote] = useState<'common.copied' | 'machines.copyFailed' | null>(null);

  useEffect(() => {
    if (!reachable) return undefined;
    let shown = true;
    // 自带白底和 4 格留白：深色主题下相机也认得出
    void import('qrcode').then(qr => qr.default.toString(address, { type: 'svg', margin: 4 })).then(svg => {
      if (shown) setImage(`data:image/svg+xml,${encodeURIComponent(svg)}`);
    }).catch((error: Error) => { if (shown) setFailure(error.message); });
    return () => { shown = false; };
  }, [address, reachable]);

  if (!reachable) return <p style={{ margin: 0, fontSize: T.fontBody, color: T.textSecondary }}>{t('settings.phoneLocalhost', { host: hostname })}</p>;
  return <>
    <p style={{ margin: '0 0 1rem', fontSize: T.fontBody, color: T.textSecondary }}>{t('settings.phoneHint')}</p>
    {failure ? <ErrorText>{t('settings.phoneQrFailed', { reason: failure })}</ErrorText> : <div style={{ width: 220, height: 220, margin: '0 auto 1rem', borderRadius: T.radiusSm, overflow: 'hidden', background: '#ffffff' }}>
      {image && <img src={image} alt={t('settings.phoneQr', { address })} width={220} height={220} />}
    </div>}
    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
      <code style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere', userSelect: 'all', fontFamily: T.fontMono, fontSize: T.fontCaption }}>{address}</code>
      <button type="button" onClick={() => copyTextToClipboard(address, {
        onSuccess: () => setNote('common.copied'), onFailure: () => setNote('machines.copyFailed'),
      })} style={{
        minHeight: '30px', padding: '5px 12px', borderRadius: T.radiusSm, border: `1px solid ${T.border}`,
        background: T.bgHover, color: T.textPrimary, fontSize: T.fontCaption, cursor: 'pointer',
      }}>{t('common.copy')}</button>
    </div>
    <div role="status" style={{ minHeight: '1.4em', marginTop: 6, fontSize: T.fontCaption, color: T.textMuted }}>{note && t(note)}</div>
  </>;
}

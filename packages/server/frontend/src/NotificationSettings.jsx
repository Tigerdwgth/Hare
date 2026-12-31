import { useEffect, useState } from 'react';
import { useTheme } from './theme';
import { PUSH_UNSUPPORTED, pushSupport, notifyApi, currentSubscription, enablePush, disablePush } from './notify-client';
import { nativeApp } from './native/app';
import { useT } from './i18n/react';
import { describeServerMessage } from './i18n/server-errors';

// 「设置 → 通知」（桌面版、手机版共用，docs/notifications.md）：
//  · 这台设备的系统推送（Web Push）开 / 关 / 试一条；在 Hare app 里换成 app 自己的通知设置；
//  · 飞书群自定义机器人（webhook + 可选签名密钥）；
//  · 推哪几种：等你确认 / 做完了 / agent 在问你。
// 通知只说哪个会话、什么状态，不带对话内容；发给会话的主人。

// 文字是函数：渲染时按当前界面语言取词
const KIND_TEXT = [
  ['permission', (t) => t('status.permission')],
  ['done', (t) => t('status.done')],
  ['ask', (t) => t('status.question')],
];

export default function NotificationSettings({ token }) {
  const T = useTheme();
  const t = useT();
  const [settings, setSettings] = useState(null);
  const [endpoint, setEndpoint] = useState(null);   // 这台设备本地的订阅
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState(null);             // { ok: true, key }（成功提示，渲染时取词）| { ok: false, text }
  const [webhook, setWebhook] = useState('');
  const [secret, setSecret] = useState('');
  const [support] = useState(() => (nativeApp ? { ok: false } : pushSupport()));

  useEffect(() => {
    let alive = true;
    notifyApi.get(token).then(s => { if (alive) setSettings(s); }, e => { if (alive) setMsg({ ok: false, text: e.message }); });
    if (support.ok) currentSubscription().then(sub => { if (alive) setEndpoint(sub?.endpoint || null); });
    return () => { alive = false; };
  }, [token, support.ok]);

  /** okKey：成功时显示的词条键（不给就不提示）。 */
  const run = async (what, fn, okKey) => {
    setBusy(what);
    setMsg(null);
    try {
      const next = await fn();
      if (next?.kinds) setSettings(next);
      if (next?.results) {
        const bad = next.results.filter(r => !r.ok);
        setMsg(bad.length
          ? { ok: false, text: bad.map(r => describeServerMessage(r)).join(t('notify.errorSeparator')) }
          : { ok: true, key: okKey });
      } else if (okKey) setMsg({ ok: true, key: okKey });
    } catch (e) {
      setMsg({ ok: false, text: e.message });
    } finally {
      setBusy('');
    }
  };

  if (!settings) {
    return <Section T={T} title={t('notify.title')}>{msg ? <Note T={T} msg={msg} /> : <span style={{ color: T.textMuted }}>{t('notify.loading')}</span>}</Section>;
  }

  const pushOn = !!endpoint && settings.devices.some(d => d.endpoint === endpoint);
  // 还不会发系统通知的 app：不提这台设备
  const deviceCanNotify = !nativeApp || nativeApp.can('notifications.open');
  // 推哪几种跟着账号走：别的设备开着网页推送、或配了飞书群机器人时，在这里也能选。连着的 Android app 这里看不到
  const showKinds = deviceCanNotify || settings.devices.length > 0 || settings.feishu;
  const btn = (primary) => ({
    padding: '0.45rem 0.75rem', borderRadius: T.radiusSm, fontSize: '0.8rem', fontFamily: T.fontSans,
    border: primary ? 'none' : `1px solid ${T.border}`, background: primary ? T.accentFill : T.bgHover,
    color: primary ? T.onAccent : T.textPrimary, cursor: busy ? 'wait' : 'pointer', opacity: busy ? 0.7 : 1,
  });
  const input = {
    width: '100%', boxSizing: 'border-box', padding: '0.45rem 0.6rem', fontSize: '16px', fontFamily: T.fontSans,
    background: T.bgInput, color: T.textPrimary, border: `1px solid ${T.border}`, borderRadius: T.radiusSm,
  };

  return (
    <Section T={T} title={t('notify.title')}>
      <div style={{ fontSize: T.fontCaption, color: T.textMuted, marginBottom: '0.75rem' }}>
        {t('notify.intro')}
      </div>

      {deviceCanNotify && <Label T={T}>{t('notify.deviceLabel')}</Label>}
      {nativeApp ? deviceCanNotify && (
        // app 里没有网页推送：系统通知归 app 自己管
        <div style={{ marginBottom: '0.9rem' }}>
          <button type="button" style={btn(true)} onClick={() => nativeApp.tell('notifications.open', {})}>{t('notify.appSettings')}</button>
        </div>
      ) : !support.ok ? (
        <div style={{ fontSize: T.fontCaption, color: T.textSecondary, marginBottom: '0.9rem' }}>{PUSH_UNSUPPORTED[support.reason]}</div>
      ) : (
        <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap', marginBottom: '0.9rem' }}>
          <span style={{ fontSize: T.fontCaption, color: pushOn ? T.success : T.textMuted, flex: 1 }}>{pushOn ? t('notify.pushOn') : t('notify.pushOff')}</span>
          {pushOn ? (
            <>
              <button type="button" disabled={!!busy} style={btn(false)}
                onClick={() => run('push-test', () => notifyApi.test(token, 'push', endpoint), 'notify.pushTestSent')}>{t('notify.sendTest')}</button>
              <button type="button" disabled={!!busy} style={btn(false)}
                onClick={() => run('push-off', async () => { const s = await disablePush(token); setEndpoint(null); return s; }, 'notify.turnedOff')}>{t('notify.turnOff')}</button>
            </>
          ) : (
            <button type="button" disabled={!!busy} style={btn(true)}
              onClick={() => run('push-on', async () => {
                const s = await enablePush(token, settings.vapidPublicKey);
                setEndpoint((await currentSubscription())?.endpoint || null);
                return s;
              }, 'notify.turnedOn')}>{t('notify.turnOn')}</button>
          )}
        </div>
      )}
      {!nativeApp && settings.devices.length > 0 && (
        <div style={{ fontSize: T.fontCaption, color: T.textMuted, marginTop: '-0.6rem', marginBottom: '0.9rem' }}>
          {t('notify.devices', { count: settings.devices.length })}
        </div>
      )}

      <Label T={T}>{t('notify.feishuLabel')}</Label>
      {settings.feishu ? (
        <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap', marginBottom: '0.9rem' }}>
          <span style={{ fontSize: T.fontCaption, color: T.success, flex: 1 }}>
            {t('notify.feishuConfigured', {
              tail: settings.feishu.webhookTail,
              signed: settings.feishu.signed ? t('notify.feishuSigned') : '',
            })}
          </span>
          <button type="button" disabled={!!busy} style={btn(false)}
            onClick={() => run('feishu-test', () => notifyApi.test(token, 'feishu'), 'notify.feishuTestSent')}>{t('notify.sendTest')}</button>
          <button type="button" disabled={!!busy} style={btn(false)}
            onClick={() => run('feishu-off', () => notifyApi.clearFeishu(token), 'notify.removed')}>{t('notify.remove')}</button>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem', marginBottom: '0.9rem' }}>
          <div style={{ fontSize: T.fontCaption, color: T.textMuted }}>
            {t('notify.feishuHowTo')}
          </div>
          <input aria-label={t('notify.webhookAria')} placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/…" value={webhook}
            onChange={e => setWebhook(e.target.value)} style={input} />
          <input aria-label={t('notify.secretAria')} placeholder={t('notify.secretPlaceholder')} value={secret}
            onChange={e => setSecret(e.target.value)} style={input} />
          <button type="button" disabled={!!busy || !webhook.trim()} style={{ ...btn(true), alignSelf: 'flex-start' }}
            onClick={() => run('feishu-save', async () => {
              const s = await notifyApi.setFeishu(token, { webhook: webhook.trim(), secret: secret.trim(), origin: window.location.origin });
              setWebhook('');
              setSecret('');
              return s;
            }, 'notify.feishuSaved')}>{t('common.save')}</button>
        </div>
      )}

      {showKinds && <>
        <Label T={T}>{t('notify.kindsLabel')}</Label>
        <div style={{ display: 'flex', gap: '0.9rem', flexWrap: 'wrap' }}>
          {KIND_TEXT.map(([k, text]) => (
            <label key={k} style={{ display: 'flex', alignItems: 'center', gap: '0.3rem', fontSize: '0.8rem', color: T.textPrimary }}>
              <input type="checkbox" checked={settings.kinds[k]} disabled={!!busy}
                onChange={e => run('kinds', () => notifyApi.setKinds(token, { [k]: e.target.checked }))} />
              {text(t)}
            </label>
          ))}
        </div>
      </>}

      {msg && <Note T={T} msg={msg} />}
    </Section>
  );
}

function Section({ T, title, children }) {
  return (
    <div style={{ marginTop: '1.25rem', paddingTop: '1rem', borderTop: `1px solid ${T.border}` }}>
      <h4 style={{ margin: '0 0 0.5rem 0', color: T.textPrimary, fontSize: '0.95rem' }}>{title}</h4>
      {children}
    </div>
  );
}

function Label({ T, children }) {
  return <div style={{ fontSize: '0.8rem', color: T.textSecondary, marginBottom: '0.35rem' }}>{children}</div>;
}

function Note({ T, msg }) {
  const t = useT();
  return (
    <div role={msg.ok ? 'status' : 'alert'} style={{ marginTop: '0.75rem', fontSize: T.fontCaption, color: msg.ok ? T.success : T.danger }}>
      {msg.key ? t(msg.key) : msg.text}
    </div>
  );
}

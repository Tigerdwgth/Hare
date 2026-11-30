import { useEffect, useState } from 'react';
import { useTheme } from './theme';
import { PUSH_UNSUPPORTED, pushSupport, notifyApi, currentSubscription, enablePush, disablePush } from './notify-client';

// 「个人信息」里的通知设置（桌面版、手机版共用，docs/notifications.md）：
//  · 这台设备的系统推送（Web Push）开 / 关 / 试一条；
//  · 飞书群自定义机器人（webhook + 可选签名密钥）；
//  · 推哪几种：等你确认 / 做完了 / agent 在问你。
// 通知只说哪个会话、什么状态，不带对话内容；发给会话的主人。

const KIND_TEXT = [
  ['permission', '等你确认'],
  ['done', '做完了'],
  ['ask', 'agent 在问你'],
];

export default function NotificationSettings({ token }) {
  const T = useTheme();
  const [settings, setSettings] = useState(null);
  const [endpoint, setEndpoint] = useState(null);   // 这台设备本地的订阅
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState(null);             // { ok: boolean, text }
  const [webhook, setWebhook] = useState('');
  const [secret, setSecret] = useState('');
  const [support] = useState(() => pushSupport());

  useEffect(() => {
    let alive = true;
    notifyApi.get(token).then(s => { if (alive) setSettings(s); }, e => { if (alive) setMsg({ ok: false, text: e.message }); });
    if (support.ok) currentSubscription().then(sub => { if (alive) setEndpoint(sub?.endpoint || null); });
    return () => { alive = false; };
  }, [token, support.ok]);

  const run = async (what, fn, okText) => {
    setBusy(what);
    setMsg(null);
    try {
      const next = await fn();
      if (next?.kinds) setSettings(next);
      if (next?.results) {
        const bad = next.results.filter(r => !r.ok);
        setMsg(bad.length ? { ok: false, text: bad.map(r => r.error).join('；') } : { ok: true, text: okText });
      } else if (okText) setMsg({ ok: true, text: okText });
    } catch (e) {
      setMsg({ ok: false, text: e.message });
    } finally {
      setBusy('');
    }
  };

  if (!settings) {
    return <Section T={T} title="通知">{msg ? <Note T={T} msg={msg} /> : <span style={{ color: T.textMuted }}>载入中…</span>}</Section>;
  }

  const pushOn = !!endpoint && settings.devices.some(d => d.endpoint === endpoint);
  const btn = (primary) => ({
    padding: '0.45rem 0.75rem', minHeight: '36px', borderRadius: T.radiusSm, fontSize: '0.8rem', fontFamily: T.fontSans,
    border: primary ? 'none' : `1px solid ${T.border}`, background: primary ? T.accent : T.bgHover,
    color: primary ? '#fff' : T.textPrimary, cursor: busy ? 'wait' : 'pointer', opacity: busy ? 0.7 : 1,
  });
  const input = {
    width: '100%', boxSizing: 'border-box', padding: '0.45rem 0.6rem', fontSize: '16px', fontFamily: T.fontSans,
    background: T.bgInput, color: T.textPrimary, border: `1px solid ${T.border}`, borderRadius: T.radiusSm,
  };

  return (
    <Section T={T} title="通知">
      <div style={{ fontSize: '0.72rem', color: T.textMuted, marginBottom: '0.75rem' }}>
        你的会话等你确认、做完了或 agent 提问时提醒你。只说是哪个会话，不带对话内容。
      </div>

      <Label T={T}>这台设备的系统通知</Label>
      {!support.ok ? (
        <div style={{ fontSize: '0.76rem', color: T.textSecondary, marginBottom: '0.9rem' }}>{PUSH_UNSUPPORTED[support.reason]}</div>
      ) : (
        <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap', marginBottom: '0.9rem' }}>
          <span style={{ fontSize: '0.78rem', color: pushOn ? T.success : T.textMuted, flex: 1 }}>{pushOn ? '已开启' : '未开启'}</span>
          {pushOn ? (
            <>
              <button type="button" disabled={!!busy} style={btn(false)}
                onClick={() => run('push-test', () => notifyApi.test(token, 'push', endpoint), '已发出，留意系统通知')}>发一条试试</button>
              <button type="button" disabled={!!busy} style={btn(false)}
                onClick={() => run('push-off', async () => { const s = await disablePush(token); setEndpoint(null); return s; }, '已关闭')}>关闭</button>
            </>
          ) : (
            <button type="button" disabled={!!busy} style={btn(true)}
              onClick={() => run('push-on', async () => {
                const s = await enablePush(token, settings.vapidPublicKey);
                setEndpoint((await currentSubscription())?.endpoint || null);
                return s;
              }, '已开启')}>开启</button>
          )}
        </div>
      )}
      {settings.devices.length > 0 && (
        <div style={{ fontSize: '0.72rem', color: T.textMuted, marginTop: '-0.6rem', marginBottom: '0.9rem' }}>
          已开启的设备共 {settings.devices.length} 台
        </div>
      )}

      <Label T={T}>飞书群机器人</Label>
      {settings.feishu ? (
        <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap', marginBottom: '0.9rem' }}>
          <span style={{ fontSize: '0.78rem', color: T.success, flex: 1 }}>
            已配置（…{settings.feishu.webhookTail}{settings.feishu.signed ? '，带签名' : ''}）
          </span>
          <button type="button" disabled={!!busy} style={btn(false)}
            onClick={() => run('feishu-test', () => notifyApi.test(token, 'feishu'), '已发到飞书群')}>发一条试试</button>
          <button type="button" disabled={!!busy} style={btn(false)}
            onClick={() => run('feishu-off', () => notifyApi.clearFeishu(token), '已移除')}>移除</button>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem', marginBottom: '0.9rem' }}>
          <div style={{ fontSize: '0.72rem', color: T.textMuted }}>
            飞书群 → 设置 → 群机器人 → 添加「自定义机器人」，复制 webhook 地址；建议勾「签名校验」并把密钥填在下面。
          </div>
          <input aria-label="飞书 webhook" placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/…" value={webhook}
            onChange={e => setWebhook(e.target.value)} style={input} />
          <input aria-label="飞书签名密钥" placeholder="签名密钥（可不填）" value={secret}
            onChange={e => setSecret(e.target.value)} style={input} />
          <button type="button" disabled={!!busy || !webhook.trim()} style={{ ...btn(true), alignSelf: 'flex-start' }}
            onClick={() => run('feishu-save', async () => {
              const s = await notifyApi.setFeishu(token, { webhook: webhook.trim(), secret: secret.trim(), origin: window.location.origin });
              setWebhook('');
              setSecret('');
              return s;
            }, '已保存，可以发一条试试')}>保存</button>
        </div>
      )}

      <Label T={T}>推哪几种</Label>
      <div style={{ display: 'flex', gap: '0.9rem', flexWrap: 'wrap' }}>
        {KIND_TEXT.map(([k, text]) => (
          <label key={k} style={{ display: 'flex', alignItems: 'center', gap: '0.3rem', fontSize: '0.8rem', color: T.textPrimary, minHeight: '32px' }}>
            <input type="checkbox" checked={settings.kinds[k]} disabled={!!busy}
              onChange={e => run('kinds', () => notifyApi.setKinds(token, { [k]: e.target.checked }))} />
            {text}
          </label>
        ))}
      </div>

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
  return (
    <div role={msg.ok ? 'status' : 'alert'} style={{ marginTop: '0.75rem', fontSize: '0.76rem', color: msg.ok ? T.success : T.danger }}>
      {msg.text}
    </div>
  );
}

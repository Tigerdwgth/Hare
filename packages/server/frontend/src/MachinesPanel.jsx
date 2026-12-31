import { useCallback, useEffect, useState } from 'react';
import { useTheme } from './theme';
import { copyTextToClipboard } from './clipboard';
import { shortMachineId, machineTitle } from './machine-name';
import { useT } from './i18n/react';
import { t as tNow, formatRelativeTime, formatDateTime } from './i18n';
import { describeServerMessage } from './i18n/server-errors';
import { Icon } from './icons';
import { useDialogFocus, useOverlayClose } from './useDialogFocus';
import { DIALOG_LAYER } from './layers';
import { useConfirm } from './useConfirm';
import { joinCommands, onlyOnThisComputer } from '../../../../lib/join-commands.mts';

// 开发机管理（仅管理员）：看台账 + 发一次性邀请码 + 撤销 + 「信任共用账号」开关。
//
// 这个面板替掉的是装机时那套手术：ssh 到 dashboard 改 systemd unit 的
// `MACHINE_TOKENS=`、重启服务（打断所有浏览器连接）、再把那串明文 token 抄进部署文档。
// 现在点一下出一个码，码只在这一次显示（服务端只存它的 sha256），在新机器上贴一条命令就完事。
//
// 面板只显示元信息，永远拿不到任何机器的 token —— 列表接口里没有，设计如此。

/** 相对时间，列表里只要「多久没见过」这个量级（按当前界面语言，调用时取词）。 */
function since(ts) {
  if (!ts) return tNow('machines.neverConnected');
  return formatRelativeTime(ts);
}

export default function MachinesPanel({ token, onClose, rebalance = null }) {
  const T = useTheme();
  const t = useT();
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [invite, setInvite] = useState(null);     // 刚签发的码：{code, expiresAt, machineId, install, server}
  const [newLabel, setNewLabel] = useState('');
  const [copied, setCopied] = useState('');
  const dialog = useDialogFocus(onClose);
  const confirm = useConfirm();
  const [loadError, setLoadError] = useState('');

  const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/machines', { headers: authHeaders });
      const body = await res.json();
      if (!res.ok) { setLoadError(describeServerMessage(body, tNow('machines.loadFailed'))); return; }
      setData(body);
      setLoadError('');
    } catch {
      setLoadError(tNow('machines.connectFailed'));
    }
  }, [token]);  // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { load(); }, [load]);

  /** 签发邀请码。machineId 给定 = 给已有机器换一把新 token（泄露/重装都走这条）。 */
  async function createInvite(machineId = null) {
    setBusy(true);
    setError('');
    try {
      const res = await fetch('/api/machines/invite', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ machineId, label: machineId ? null : (newLabel.trim() || null) }),
      });
      const body = await res.json();
      if (!res.ok) { setError(describeServerMessage(body, t('machines.inviteFailed'))); return; }
      setInvite(body);
      setNewLabel('');
      load();
    } catch {
      setError(t('machines.connectFailed'));
    } finally {
      setBusy(false);
    }
  }

  async function revoke(machineId) {
    setBusy(true);
    try {
      const res = await fetch(`/api/machines/${encodeURIComponent(machineId)}`, { method: 'DELETE', headers: authHeaders });
      const body = await res.json();
      if (!res.ok) { setError(describeServerMessage(body, t('machines.revokeFailed'))); return; }
      load();
    } catch {
      setError(t('machines.connectFailed'));
    } finally {
      setBusy(false);
    }
  }

  /**
   * 打开 / 关闭「信任共用账号」（docs/session-messaging.md 4.2 节）。
   * relay 每次请求现算判权，改完对在线机器立即生效，这里只需重新拉一遍台账。
   */
  async function setTrust(machineId, trusted) {
    setBusy(true);
    setError('');
    try {
      const res = await fetch(`/api/machines/${encodeURIComponent(machineId)}/trust-shared-account`, {
        method: 'PUT', headers: authHeaders, body: JSON.stringify({ trusted }),
      });
      const body = await res.json();
      // 失败不重拉：重拉成功会把这条错误清掉
      if (!res.ok) { setError(describeServerMessage(body, t('machines.trustFailed'))); return; }
      load();
    } catch {
      setError(t('machines.connectFailed'));
    } finally {
      setBusy(false);
    }
  }

  /**
   * 打开 / 关闭「可接任」（docs/multi-relay.md 第 8 节）。
   * 加入是异步的（daemon 自检 → 起节点），稍后再拉一次台账看状态。
   */
  async function setStandby(machineId, enabled) {
    setBusy(true);
    setError('');
    try {
      const res = await fetch(`/api/machines/${encodeURIComponent(machineId)}/relay-standby`, {
        method: 'PUT', headers: authHeaders, body: JSON.stringify({ enabled }),
      });
      const body = await res.json();
      if (!res.ok) { setError(describeServerMessage(body, t('machines.standbyFailed'))); return; }
      load();
      setTimeout(load, 4000);
    } catch {
      setError(t('machines.connectFailed'));
    } finally {
      setBusy(false);
    }
  }

  // 撤销是不可逆的（那台机器下一次握手就连不上了，要重新装机）；信任是放宽安全限制；
  // 可接任会把账号库和登录密钥复制到那台机器上。这三件先确认，关掉后两件直接发。
  const askRevoke = machineId => confirm({
    title: t('machines.revoke'), message: t('machines.revokeConfirm', { machineId }), confirmLabel: t('machines.revoke'),
    onConfirm: () => revoke(machineId),
  });
  const askTrust = machineId => confirm({
    title: t('machines.trustToggle'), message: t('machines.trustConfirm', { machineId, risk: t('machines.trustRisk') }),
    confirmLabel: t('machines.trustToggle'), onConfirm: () => setTrust(machineId, true),
  });
  const askStandby = machineId => confirm({
    title: t('machines.standbyToggle'), message: t('machines.standbyConfirm', { machineId }),
    confirmLabel: t('machines.standbyToggle'), onConfirm: () => setStandby(machineId, true),
  });

  function copy(text, tag) {
    // HTTP 页面上 navigator.clipboard 整个不存在 —— clipboard.js 里有 execCommand 兜底，
    // 必须同步在用户手势栈里调（见 LESSONS_LEARNED 2026-07-13）。
    // 失败一定要给出口：不然用户看到的就是「点了没反应」。
    copyTextToClipboard(text, {
      onSuccess: () => { setCopied(tag); setTimeout(() => setCopied(''), 1500); },
      onFailure: () => setError(t('machines.copyFailed')),
    });
  }

  const { server, commands } = invite ? joinCommands(invite, location.origin) : { server: '', commands: [] };

  const btn = (extra = {}) => ({
    minHeight: '30px', padding: '5px 12px', borderRadius: T.radiusSm,
    border: `1px solid ${T.border}`, background: 'transparent',
    color: T.textSecondary, fontSize: T.fontCaption, cursor: 'pointer', ...extra,
  });

  // 给哪台机器签的就展开在哪一行下面，新机器的在「添加开发机」下面：点的那个按钮不挪位置，结果就在它旁边
  const inviteBox = invite && (
    <div style={{
      margin: invite.machineId ? '10px 0 4px' : '0 0 16px', padding: '12px', borderRadius: T.radiusSm,
      border: `1px solid ${T.borderAccent}`, background: T.accentDim, fontSize: T.fontCaption,
    }}>
      <div role="status" style={{ color: T.textSecondary, marginBottom: '6px' }}>
        {t('machines.inviteHeading', {
          time: formatDateTime(invite.expiresAt, { timeStyle: 'short' }),
          scope: invite.machineId ? t('machines.inviteScope', { machineId: invite.machineId }) : '',
        })}
      </div>
      <div style={{ display: 'flex', gap: '8px', alignItems: 'center', marginBottom: '10px' }}>
        <code style={{ flex: 1, fontFamily: T.fontMono, fontSize: '0.84rem', wordBreak: 'break-all' }}>{invite.code}</code>
        <button type="button" onClick={() => copy(invite.code, 'code')} style={btn()}>
          {copied === 'code' ? t('common.copied') : t('common.copy')}
        </button>
      </div>
      {onlyOnThisComputer(server) && <div style={{ color: T.textPrimary, marginBottom: '10px' }}>
        {invite.machineId ? t('machines.localAddressNamed', { host: location.hostname, machineId: invite.machineId }) : t('machines.localAddress', { host: location.hostname })}
      </div>}
      <div style={{ color: T.textPrimary, marginBottom: '8px' }}>{invite.machineId ? t('machines.runOnMachine', { machineId: invite.machineId }) : t('machines.runOnNewMachine')}</div>
      {commands.map(({ where, text }) => (
        <div key={where} style={{ marginBottom: '10px' }}>
          <div id={`join-${where}`} style={{ color: T.textSecondary, marginBottom: '4px' }}>
            {where === 'missing' ? t('machines.runWhereMissing') : t('machines.runWhereInstalled')}
          </div>
          <pre style={{
            margin: 0, padding: '8px 10px', borderRadius: T.radiusSm, background: T.bgInput,
            fontFamily: T.fontMono, fontSize: T.fontCaption, whiteSpace: 'pre-wrap', wordBreak: 'break-all',
          }}>{text}</pre>
          <button type="button" aria-describedby={`join-${where}`} onClick={() => copy(text, where)} style={btn({ marginTop: '8px' })}>
            {copied === where ? t('common.copied') : t('machines.copyCommand')}
          </button>
        </div>
      ))}
      {onlyOnThisComputer(location.origin) && <div style={{ color: T.textSecondary, marginBottom: '10px' }}>
        {invite.machineId ? t('machines.pairedMachine', { machineId: invite.machineId }) : t('machines.pairedComputer')}
      </div>}
      {data?.machines.some(m => m.machineId === invite.machineId && m.relayStandby) && <div style={{ color: T.textPrimary }}>{t('machines.rotateEndsStandby')}</div>}
      {!invite.machineId && <div style={{ color: T.textMuted }}>{t('machines.nameHint')}</div>}
    </div>
  );

  return (
    <div
      className="hare-fade"
      {...useOverlayClose(onClose)}
      style={{
        position: 'fixed', inset: 0, background: T.scrim, backdropFilter: 'blur(4px)',
        display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: DIALOG_LAYER, padding: '16px',
      }}
    >
      <div ref={dialog} role="dialog" aria-modal="true" aria-label={t('machines.title')} className="hare-pop" style={{
        background: T.material, boxShadow: T.shadow, border: `1px solid ${T.border}`, borderRadius: T.radiusLg,
        width: 'min(720px, 100%)', maxHeight: '86vh', overflowY: 'auto', padding: '18px 20px',
        color: T.textPrimary, fontFamily: T.fontSans,
      }}>
        <div style={{ display: 'flex', alignItems: 'center', marginBottom: '12px' }}>
          <strong style={{ flex: 1, fontSize: T.fontTitle }}>{t('machines.title')}</strong>
          <button type="button" onClick={onClose} style={btn()}>{t('common.close')}</button>
        </div>

        {rebalance}
        {error && (
          <div role="alert" style={{ marginBottom: '10px', padding: '8px 10px', borderRadius: T.radiusSm, background: T.dangerDim, color: T.danger, fontSize: T.fontBody }}>
            {error}
          </div>
        )}

        {/* 签发：留空备注也能发，备注只是列表里认人用的 */}
        <div style={{ display: 'flex', gap: '8px', marginBottom: '14px' }}>
          <input
            value={newLabel}
            onChange={e => setNewLabel(e.target.value)}
            placeholder={t('machines.labelPlaceholder')}
            aria-label={t('machines.labelAria')}
            style={{
              flex: 1, minHeight: '32px', padding: '6px 10px', borderRadius: T.radiusSm,
              border: `1px solid ${T.border}`, background: T.bgInput, color: T.textPrimary, fontSize: '0.8rem',
            }}
          />
          <button type="button" disabled={busy} onClick={() => createInvite(null)}
            style={btn({ border: `1px solid ${T.borderAccent}`, color: T.accent, display: 'inline-flex', alignItems: 'center', gap: '5px' })}><Icon name="plus" size={14} />{t('machines.addMachine')}</button>
        </div>

        {!invite?.machineId && inviteBox}

        {/* 台账 */}
        {loadError && <div role="alert" style={{ color: T.danger }}>
          {loadError} <button type="button" style={btn()} onClick={load}>{t('common.retry')}</button>
        </div>}
        {!data && !loadError && <div role="status" style={{ color: T.textMuted, fontSize: T.fontBody }}>{t('machines.loading')}</div>}
        {data && (
          <>
            {data.machines.length === 0 && (
              <div style={{ color: T.textMuted, fontSize: '0.8rem', marginBottom: '10px' }}>
                {t('machines.empty')}
              </div>
            )}
            {/* 待用邀请码：签发完没人用、或者码丢了，这里是唯一能看出「外面还有一个有效码」的地方 */}
            {data.pendingInvites?.length > 0 && (
              <div style={{ marginBottom: '8px', fontSize: T.fontCaption, color: T.textMuted }}>
                {t('machines.pendingInvites', {
                  count: data.pendingInvites.length,
                  named: data.pendingInvites.some(i => i.machineId)
                    ? t('machines.pendingNamed', { names: data.pendingInvites.filter(i => i.machineId).map(i => i.machineId).join(t('common.listSeparator')) })
                    : '',
                })}
              </div>
            )}
            {data.machines.map(m => (
              <div key={m.machineId} data-machine={m.machineId} style={{ padding: '9px 2px', borderTop: `1px solid ${T.border}`, fontSize: '0.82rem' }}>
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px' }}>
                  <span title={m.online ? t('machines.online') : t('machines.offline')} style={{
                    width: '8px', height: '8px', borderRadius: '50%', flexShrink: 0,
                    background: m.online ? T.success : T.textMuted,
                  }} />
                  <span style={{ flex: '1 1 10ch', minWidth: 0, fontFamily: T.fontMono, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                    title={machineTitle(m.machineId)}>
                    {shortMachineId(m.machineId)}
                    {m.label && <span style={{ color: T.textMuted, marginLeft: '8px', fontFamily: T.fontSans }}>{m.label}</span>}
                  </span>
                  {m.createdBy && (
                    <span style={{ color: T.textMuted, fontSize: T.fontCaption, flexShrink: 0 }} title={t('machines.installedByTitle')}>{t('machines.installedBy', { user: m.createdBy })}</span>
                  )}
                  <span style={{ color: T.textMuted, fontSize: T.fontCaption, flexShrink: 0 }}>{since(m.lastSeen)}</span>
                  <button type="button" disabled={busy} onClick={() => createInvite(m.machineId)} style={btn()}
                    title={t('machines.rotateTokenTitle')}>{t('machines.rotateToken')}</button>
                  <button type="button" disabled={busy} onClick={() => askRevoke(m.machineId)}
                    style={btn({ color: T.danger, borderColor: T.danger })}>{t('machines.revoke')}</button>
                </div>
                {invite?.machineId === m.machineId && inviteBox}
                <TrustSharedAccount m={m} busy={busy} onChange={trusted => (trusted ? askTrust(m.machineId) : setTrust(m.machineId, false))} T={T} />
                {data.cluster && <RelayStandby m={m} busy={busy} onChange={enabled => (enabled ? askStandby(m.machineId) : setStandby(m.machineId, false))} T={T} />}
              </div>
            ))}

            {/* 还在用旧的全局 token 的机器：它们不在台账里，但确实连着 */}
            {data.legacyMachines?.length > 0 && (
              <div style={{ marginTop: '14px', paddingTop: '10px', borderTop: `1px solid ${T.border}` }}>
                <div style={{ fontSize: T.fontCaption, color: T.textMuted, marginBottom: '6px' }}>
                  {t('machines.legacyHeading')}
                </div>
                {data.legacyMachines.map(m => (
                  <div key={m.machineId} data-machine={m.machineId} style={{ padding: '6px 2px', fontSize: '0.82rem' }}><div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                    <span style={{ width: '8px', height: '8px', borderRadius: '50%', background: T.warning || T.textMuted, flexShrink: 0 }} />
                    <span style={{ flex: 1, fontFamily: T.fontMono, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                      title={machineTitle(m.machineId)}>{shortMachineId(m.machineId)}</span>
                    <button type="button" disabled={busy} onClick={() => createInvite(m.machineId)} style={btn()}>{t('machines.reinstallWithCode')}</button>
                  </div>{invite?.machineId === m.machineId && inviteBox}</div>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

/**
 * 每台机器的「信任共用账号」开关 + 说明；这台机器此刻被判为共用账号（在线会话的主人不止一人）时再给一行状态提示。
 * 整个面板只有管理员打得开（入口按钮与 /api/machines 都要求管理员）。
 */
function TrustSharedAccount({ m, busy, onChange, T }) {
  const t = useT();
  const trusted = !!m.trustSharedAccount;
  return (
    <div style={{ margin: '6px 0 0 18px', fontSize: T.fontCaption, color: T.textMuted }}>
      <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: busy ? 'default' : 'pointer', color: T.textSecondary }}>
        <input type="checkbox" checked={trusted} disabled={busy} aria-label={t('machines.trustToggleAria', { machineId: m.machineId })}
          onChange={e => onChange(e.target.checked)} />
        {t('machines.trustToggle')}
      </label>
      <span style={{ marginLeft: '8px' }}>{t('machines.trustRisk')}</span>
      {m.sharedAccount && (
        <div role="status" style={{ marginTop: '4px', color: trusted ? T.textSecondary : (T.warning || T.textSecondary) }}>
          {trusted
            ? t('machines.sharedTrusted')
            : t('machines.sharedUntrusted')}
        </div>
      )}
    </div>
  );
}

/** 「可接任」开关 + 节点状态（只在 relay 组成了集群时出现）。 */
function RelayStandby({ m, busy, onChange, T }) {
  const t = useT();
  const on = !!m.relayStandby;
  const status = m.relayNode?.status;
  const line = !on ? null
    : !m.online && !m.relayNode?.member ? t('machines.standbyOffline')
      : status?.state === 'checking' ? t('machines.standbyChecking')
        : status?.state === 'joining' ? t('machines.standbyJoining')
          : status?.state === 'unavailable' ? t('machines.standbyUnavailable', { error: status.error || '' })
            : status?.state === 'failed' ? t('machines.standbyFailedState', { error: status.error || '' })
              : status?.state === 'leaving' ? t('machines.standbyLeaving')
                : m.relayNode?.member ? t('machines.standbyRunning', { url: status?.url || '' })
                  : null;
  const bad = status?.state === 'unavailable' || status?.state === 'failed';
  return (
    <div style={{ margin: '6px 0 0 18px', fontSize: T.fontCaption, color: T.textMuted }}>
      <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: busy ? 'default' : 'pointer', color: T.textSecondary }}>
        <input type="checkbox" checked={on} disabled={busy} aria-label={t('machines.standbyToggleAria', { machineId: m.machineId })}
          onChange={e => onChange(e.target.checked)} />
        {t('machines.standbyToggle')}
      </label>
      <span style={{ marginLeft: '8px' }}>{t('machines.standbyHint')}</span>
      {line && <div role="status" style={{ marginTop: '4px', color: bad ? (T.warning || T.textSecondary) : T.textSecondary }}>{line}</div>}
    </div>
  );
}

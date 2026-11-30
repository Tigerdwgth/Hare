import { useTheme } from './theme';
import { MachineLoadRow } from './MachineLoad';
import Avatar from './Avatar';
import { displayNameOf } from './profile';

// 「设置」面板（侧栏顶部 ⚙）。
//
// 账号：头像 + 昵称，点「个人信息」改头像 / 昵称 / 通知。这一行原来常驻在侧栏顶部（2026-11-29 用户要求收进设置）。
// profile 还没拉回来时调用方传 whoami 给的用户名顶上，头像自然是默认那只兔子，不会先空着再跳出来。
//
// 开发机负载（docs/agent-tasks.md 6.1）—— 每台机器一行 CPU / 内存 / GPU 小条与「跑 / 闲 / 等」数。
// 这一块原来常驻在侧栏顶部、机器下拉的上面，机器一多就占掉半屏会话列表（2026-11-29 用户要求挪进设置）。
// 点一行 = 选这台机器，与侧栏的下拉是同一个选择；面板不关，方便连着看几台。
//
// loads：useMachineLoad 的结果。旧 relay 不带负载字段（available 为假）时这一块给一句说明，不画空行。
export default function SettingsModal({ profile, onOpenProfile, machines, currentMachine, onSelectMachine, loads, onClose }) {
  const T = useTheme();
  const hasLoad = !!loads?.available && machines?.length > 0;

  return (
    <div
      className="hare-fade"
      role="dialog"
      aria-label="设置"
      onClick={e => e.target === e.currentTarget && onClose()}
      style={{
        position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.7)', backdropFilter: 'blur(4px)',
        display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 80, padding: '16px',
      }}
    >
      <div className="hare-pop" style={{
        background: T.bgPanel, border: `1px solid ${T.border}`, borderRadius: T.radiusLg || '10px',
        width: 'min(560px, 100%)', maxHeight: '86vh', overflowY: 'auto', padding: '18px 20px',
        color: T.textPrimary, fontFamily: T.fontSans,
      }}>
        <div style={{ display: 'flex', alignItems: 'center', marginBottom: '14px' }}>
          <strong style={{ flex: 1, fontSize: '0.95rem' }}>设置</strong>
          <button
            type="button" onClick={onClose}
            style={{
              minHeight: '30px', padding: '5px 12px', borderRadius: T.radiusSm, border: `1px solid ${T.border}`,
              background: 'transparent', color: T.textSecondary, fontSize: '0.78rem', cursor: 'pointer',
            }}
          >关闭</button>
        </div>

        <section aria-label="账号" style={{ marginBottom: '1.1rem', paddingBottom: '1rem', borderBottom: `1px solid ${T.border}` }}>
          <h4 style={{ margin: '0 0 0.5rem 0', fontSize: '0.85rem', color: T.textPrimary }}>账号</h4>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
            <Avatar profile={profile} size={32} radius="50%" />
            <span style={{
              flex: 1, minWidth: 0, fontSize: '0.85rem', fontWeight: 500,
              overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            }}>{displayNameOf(profile) || '未登录'}</span>
            <button
              type="button" onClick={onOpenProfile}
              style={{
                minHeight: '30px', padding: '5px 12px', borderRadius: T.radiusSm, border: `1px solid ${T.border}`,
                background: T.bgHover, color: T.textPrimary, fontSize: '0.78rem', cursor: 'pointer',
              }}
            >个人信息</button>
          </div>
          <div style={{ fontSize: '0.72rem', color: T.textMuted, marginTop: '0.4rem' }}>头像、昵称，以及手机 / 飞书通知都在「个人信息」里。</div>
        </section>

        <section aria-label="开发机负载">
          <h4 style={{ margin: '0 0 0.2rem 0', fontSize: '0.85rem', color: T.textPrimary }}>开发机负载</h4>
          <div style={{ fontSize: '0.72rem', color: T.textMuted, marginBottom: '0.6rem' }}>
            {hasLoad ? '点一台机器，侧栏就只看它的会话；再到侧栏的下拉里选「所有开发机」看全部。' : '没有负载数据：这个 Dashboard 的版本还不上报开发机负载。'}
          </div>
          {hasLoad && machines.map(m => (
            <MachineLoadRow
              key={m.machineId} machineId={m.machineId} entry={loads.byMachine[m.machineId]}
              selected={currentMachine === m.machineId} onSelect={onSelectMachine}
            />
          ))}
        </section>
      </div>
    </div>
  );
}

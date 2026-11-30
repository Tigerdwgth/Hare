import type { AriaAttributes } from 'react';
import { useTheme } from './theme';

// 侧栏折叠成窄条时的按钮：图标在上、两个字的名字在下。
// 以前窄条里只有一个个灰色小图标，认不出是什么、也不显眼（2026-11-29 用户反馈）。
//
// 其余的 aria-* 原样落到 <button> 上（开关类按钮传 aria-pressed）。
export interface RailButtonProps extends AriaAttributes {
  /** 一个 emoji / 字符 */
  icon: string;
  /** 短名字（中文两个字），也是无障碍名 */
  name: string;
  /** 选中态：底色 + 描边 */
  active?: boolean;
  /** 只把图标和字染成强调色（有未读等），不加底色 */
  accent?: boolean;
  /** 右上角小圆点 */
  badge?: boolean;
  disabled?: boolean;
  /** 悬停提示；不给就用 name */
  title?: string;
  onClick: () => void;
}

export default function RailButton({ icon, name, active = false, accent = false, badge = false, disabled = false, title, onClick, ...aria }: RailButtonProps) {
  const T = useTheme();
  const on = active || accent;
  return (
    <button
      type="button" className="sidebar-btn"
      onClick={onClick} disabled={disabled}
      title={title || name} aria-label={name}
      {...aria}
      style={{
        position: 'relative', width: '42px', padding: '5px 0 4px', flexShrink: 0,
        display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '2px',
        background: active ? T.accentDim : 'none',
        border: `1px solid ${active ? T.borderAccent : 'transparent'}`,
        borderRadius: T.radiusSm,
        color: on ? T.accent : T.textSecondary,
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled ? 0.45 : 1,
        fontFamily: T.fontSans,
        transition: 'background-color 0.15s, border-color 0.15s, color 0.15s, opacity 0.15s',
      }}
    >
      <span aria-hidden="true" style={{ fontSize: '1.1rem', lineHeight: 1.15 }}>{icon}</span>
      {/* 英文名字比两个汉字长：放不下时省略号截断（完整名字在 title / aria-label 里），不撑宽按钮 */}
      <span style={{ maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', fontSize: '0.62rem', lineHeight: 1.2, fontWeight: 500, whiteSpace: 'nowrap' }}>{name}</span>
      {badge && <span style={{ position: 'absolute', top: '3px', right: '5px', width: '7px', height: '7px', borderRadius: '50%', background: T.accent }} />}
    </button>
  );
}

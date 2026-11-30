import { useTheme } from './theme';
import { Icon } from './icons';

// 会话行上的迁移标记（docs/agent-tasks.md 6.1 / 6.2）。桌面版 SessionTabs 与手机版 MobileSessionList 共用。
// 数据来自 migrations.js 的 sessionMigrationBadges()：「迁移中 → GpuRig」「迁入中 ← workbox」「迁移失败」「已迁到 GpuRig」…
// 首屏就要画，所以单独成一个小文件，迁移对话框本体是懒加载的。

/**
 * @param {{ badge?: {migrationId:string, tone:string, text:string, title:string}, size?: 'sm'|'md',
 *           onClick?: (migrationId: string) => void }} props onClick 给了就能点（桌面版打开迁移对话框）
 */
export default function MigrationBadge({ badge, size = 'sm', onClick }) {
  const T = useTheme();
  if (!badge) return null;
  const color = { accent: T.accent, warning: T.warning, danger: T.danger }[badge.tone] || T.textMuted;
  return (
    <span
      className="sess-migration-badge"
      data-tone={badge.tone}
      role={onClick ? 'button' : undefined}
      title={badge.title}
      onClick={onClick ? (e) => { e.stopPropagation(); onClick(badge.migrationId); } : undefined}
      onMouseDown={onClick ? (e) => e.stopPropagation() : undefined}
      style={{
        display: 'inline-flex', alignItems: 'center', gap: '3px',
        color, border: `1px solid ${color}`, borderRadius: '3px', padding: '0 3px',
        fontSize: size === 'md' ? '0.66rem' : '0.58rem', flexShrink: 0, whiteSpace: 'nowrap',
        maxWidth: size === 'md' ? '9rem' : '7rem', overflow: 'hidden', textOverflow: 'ellipsis',
        cursor: onClick ? 'pointer' : 'default',
        animation: badge.tone === 'accent' ? 'pulse 1.5s infinite' : undefined,
      }}
    ><Icon name="truck" size={size === 'md' ? 12 : 10} /><span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{badge.text}</span></span>
  );
}

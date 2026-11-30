import { useTheme } from './theme';

// 视图切换：📚 文档（开关：在终端旁边并排打开项目文档）+ 终端 / 像素 / 用量 / 看板 / 预览（互斥的主视图）。
//
// 三种摆法，同一份按钮定义：
//   sidebar —— 侧栏顶部，换行排开（桌面默认；原来在顶栏右侧，2026-11-29 用户要求挪到左边）
//   rail    —— 侧栏折叠成 48px 窄条时，竖排只留图标（名字在 title / aria-label 里）
//   bar     —— 窄窗口：侧栏是收起的抽屉，切视图不该先点开抽屉，所以留在顶栏那一排里
//
// views：[{ key, icon, name }]；docs：{ shown, enabled, onToggle }。
export default function ViewSwitcher({ layout, views, viewMode, onSelect, docs }) {
  const T = useTheme();
  const rail = layout === 'rail';
  const bar = layout === 'bar';

  const base = {
    borderRadius: rail ? T.radiusSm : T.radiusPill,
    padding: rail ? '5px 0' : bar ? '3px 8px' : '3px 10px',
    width: rail ? '32px' : undefined,
    fontSize: rail ? '0.85rem' : bar ? '0.68rem' : '0.72rem',
    fontWeight: 500, fontFamily: T.fontSans,
    whiteSpace: 'nowrap', flexShrink: 0,
    transition: 'background-color 0.15s, border-color 0.15s, color 0.15s, opacity 0.15s, box-shadow 0.15s',
  };
  const text = (icon, name) => (rail ? icon : `${icon} ${name}`);

  return (
    <div
      role="group" aria-label="视图切换"
      style={{
        display: 'flex', gap: bar ? '2px' : '4px',
        flexDirection: rail ? 'column' : 'row',
        alignItems: 'center',
        flexWrap: layout === 'sidebar' ? 'wrap' : 'nowrap',
      }}
    >
      <button
        type="button" className="view-pill"
        onClick={docs.onToggle} disabled={!docs.enabled}
        aria-pressed={docs.shown} aria-label="文档"
        title={docs.enabled
          ? (docs.shown ? '关闭文档面板' : '在终端旁边打开这个会话所在项目的核心文档')
          : '先打开一个会话'}
        style={{
          ...base,
          background: docs.shown ? T.accentDim : 'none',
          border: `1px solid ${docs.shown ? T.borderAccent : 'transparent'}`,
          color: docs.shown ? T.accent : T.textMuted,
          cursor: docs.enabled ? 'pointer' : 'not-allowed',
          opacity: docs.enabled ? 1 : 0.45,
        }}
      >{text('📚', '文档')}</button>
      {views.map(({ key, icon, name }) => {
        const on = viewMode === key;
        return (
          <button
            key={key} type="button" className="view-pill"
            onClick={() => onSelect(key)}
            aria-pressed={on} aria-label={name} title={rail ? name : undefined}
            style={{
              ...base,
              background: on ? T.bgHover : 'none',
              border: `1px solid ${on ? T.border : 'transparent'}`,
              color: on ? T.textPrimary : T.textMuted,
              cursor: 'pointer',
            }}
          >{text(icon, name)}</button>
        );
      })}
    </div>
  );
}

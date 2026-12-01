import type { CSSProperties } from 'react';
import { useTheme } from './theme';
import RailButton from './RailButton';
import { useT } from './i18n/react';
import { Icon, type IconName } from './icons';

// 视图切换：文档（开关：在终端旁边并排打开项目文档）+ 终端 / 像素 / 用量 / 看板 / 预览（互斥的主视图）。
//
// 三种摆法，同一份按钮定义：
//   sidebar —— 侧栏顶部，换行排开（桌面默认；原来在顶栏右侧，2026-11-29 用户要求挪到左边）
//   rail    —— 侧栏折叠成窄条时，竖排：图标在上、名字在下（RailButton）
//   bar     —— 窄窗口：侧栏是收起的抽屉，切视图不该先点开抽屉，所以留在顶栏那一排里
//
// 主视图的 key 由调用方定（Dashboard 的 viewMode），这里只要求 views 里的 key、viewMode、onSelect 是同一种。
export type ViewSwitcherLayout = 'sidebar' | 'rail' | 'bar';

export interface ViewOption<K extends string> {
  key: K;
  /** 线性图标（src/icons） */
  icon: IconName;
  name: string;
  /** 窄条里的名字（按钮只有 42px 宽，英文要更短的说法）；不给就用 name */
  railName?: string;
}

/** 文档开关：它不是主视图，和终端并排打开 */
export interface DocsToggle {
  /** 文档面板开着 */
  shown: boolean;
  /** 有当前会话才能开（文档跟着会话所在的项目走） */
  enabled: boolean;
  onToggle: () => void;
}

interface ViewSwitcherProps<K extends string> {
  layout: ViewSwitcherLayout;
  views: readonly ViewOption<K>[];
  viewMode: K;
  onSelect: (key: K) => void;
  docs: DocsToggle;
}

export default function ViewSwitcher<K extends string>({ layout, views, viewMode, onSelect, docs }: ViewSwitcherProps<K>) {
  const T = useTheme();
  const t = useT();
  const rail = layout === 'rail';
  const bar = layout === 'bar';

  const base: CSSProperties = {
    borderRadius: T.radiusPill,
    padding: bar ? '3px 8px' : '3px 10px',
    fontSize: bar ? '0.68rem' : '0.72rem',
    fontWeight: 500, fontFamily: T.fontSans,
    whiteSpace: 'nowrap', flexShrink: 0,
    display: 'inline-flex', alignItems: 'center', gap: '5px', minHeight: '28px',
    transition: 'background-color 0.15s, border-color 0.15s, color 0.15s, opacity 0.15s, box-shadow 0.15s',
  };
  const docsTitle = docs.enabled
    ? t(docs.shown ? 'dashboard.docsClose' : 'dashboard.docsOpen')
    : t('dashboard.docsNeedSession');

  if (rail) {
    return (
      <div role="group" aria-label={t('dashboard.viewSwitch')} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '4px' }}>
        <RailButton icon="book" name={t('dashboard.docs')} active={docs.shown} disabled={!docs.enabled} title={docsTitle} aria-pressed={docs.shown} onClick={docs.onToggle} />
        {views.map(({ key, icon, name, railName }) => (
          <RailButton key={key} icon={icon} name={railName || name} title={name} aria-label={name} active={viewMode === key} aria-pressed={viewMode === key} onClick={() => onSelect(key)} />
        ))}
      </div>
    );
  }

  // 图标 + 名字；图标跟着按钮的文字颜色走（激活态是强调色）
  const text = (icon: IconName, name: string) => <><Icon name={icon} size={14} /><span>{name}</span></>;

  return (
    <div
      className="view-switcher" role="group" aria-label={t('dashboard.viewSwitch')}
      style={{
        display: 'flex', gap: bar ? '2px' : '4px',
        flexDirection: 'row',
        alignItems: 'center',
        flexWrap: layout === 'sidebar' ? 'wrap' : 'nowrap',
      }}
    >
      <button
        type="button" className="view-pill"
        onClick={docs.onToggle} disabled={!docs.enabled}
        aria-pressed={docs.shown} aria-label={t('dashboard.docs')}
        title={docsTitle}
        style={{
          ...base,
          background: docs.shown ? T.accentDim : 'none',
          border: `1px solid ${docs.shown ? T.borderAccent : 'transparent'}`,
          color: docs.shown ? T.accent : T.textMuted,
          cursor: docs.enabled ? 'pointer' : 'not-allowed',
          opacity: docs.enabled ? 1 : 0.45,
        }}
      >{text('book', t('dashboard.docs'))}</button>
      {views.map(({ key, icon, name }) => {
        const on = viewMode === key;
        return (
          <button
            key={key} type="button" className="view-pill"
            onClick={() => onSelect(key)}
            aria-pressed={on} aria-label={name} title={name}
            style={{
              ...base,
              background: on ? T.accentDim : 'none',
              border: `1px solid ${on ? T.borderAccent : 'transparent'}`,
              color: on ? T.accent : T.textMuted,
              cursor: 'pointer',
            }}
          >{text(icon, name)}</button>
        );
      })}
    </div>
  );
}

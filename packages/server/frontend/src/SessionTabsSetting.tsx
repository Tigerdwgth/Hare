import { useTheme } from './theme';
import { useT } from './i18n/react';
import { Icon } from './icons';
import { chooseTabsPosition, useTabsPosition } from './session-tabs-position';

/** 设置「外观」里的一行：会话标签位置 [左侧][顶部]。只记在这台设备上，和主题一样点了就换。 */
export default function SessionTabsSetting() {
  const T = useTheme();
  const t = useT();
  const current = useTabsPosition();
  return (
    <div data-testid="session-tabs-setting" style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap', marginTop: '0.8rem' }}>
      <span id="hare-tabs-label" style={{ flex: 1, minWidth: 0, fontSize: '0.8rem', color: T.textSecondary }}>{t('appearance.tabsLabel')}</span>
      <div role="radiogroup" aria-labelledby="hare-tabs-label" className="hare-segment">
        {([['left', 'appearance.tabsLeft', 'panel-left'], ['top', 'appearance.tabsTop', 'panel-top']] as const).map(([position, label, icon]) => (
          <button key={position} type="button" role="radio" aria-checked={current === position} data-tabs-position={position}
            onClick={() => chooseTabsPosition(position)}><Icon name={icon} size={14} />{t(label)}</button>
        ))}
      </div>
    </div>
  );
}

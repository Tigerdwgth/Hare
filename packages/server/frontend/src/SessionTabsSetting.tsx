import { useT } from './i18n/react';
import SegmentSetting from './SegmentSetting';
import { chooseTabsPosition, useTabsPosition } from './session-tabs-position';

/** 设置「外观」里的一行：会话标签位置 [左侧][顶部]。只记在这台设备上，和主题一样点了就换。 */
export default function SessionTabsSetting() {
  const t = useT();
  return <SegmentSetting name="session-tabs" label={t('appearance.tabsLabel')} value={useTabsPosition()} onChange={chooseTabsPosition} options={[
    { value: 'left', label: t('appearance.tabsLeft'), icon: 'panel-left' },
    { value: 'top', label: t('appearance.tabsTop'), icon: 'panel-top' },
  ]} />;
}

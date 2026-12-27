import type { ComponentProps } from 'react';
import PhoneSetting from './PhoneSetting';
import SessionTabsSetting from './SessionTabsSetting';
import SettingsModal from './SettingsModal';

/** 桌面版的设置面板：两边共用的那套，加上只对桌面版有用的两样。分成单独一个文件，手机版就不用下载它们。 */
export default function DesktopSettings({ publicHttpsOrigin, ...settings }: Omit<ComponentProps<typeof SettingsModal>, 'desktop'> & {
  /** relay 配的 https 入口；没配是 null */
  publicHttpsOrigin?: string | null;
}) {
  return <SettingsModal {...settings} desktop={{ sessionTabs: <SessionTabsSetting />, phone: <PhoneSetting httpsOrigin={publicHttpsOrigin} /> }} />;
}

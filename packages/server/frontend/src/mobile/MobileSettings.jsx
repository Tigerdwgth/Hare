import { lazyPanel } from '../lazy-chunk';
import { LazyDialog } from '../LazyPanel';
import SettingsModal from '../SettingsModal';

// 从设置里打开的对话框，盖在设置上面
const DIALOGS = {
  password: lazyPanel(() => import('../ChangePasswordModal')),
  addUser: lazyPanel(() => import('../AddUser')),
  machines: lazyPanel(() => import('../MachinesPanel')),
};

/**
 * 设置，和从它里面打开的对话框。平板左右分屏时也是整页的。open：'page' 是只有设置本身，或者 DIALOGS 里开着的那个；onOpen(null) 关掉设置。
 * onPasswordChanged：relay 给这台设备补发的新票。admin：管理员才给。
 */
export default function MobileSettings({ open, onOpen, admin, onPasswordChanged, ...settings }) {
  const dialog = DIALOGS[open], back = () => onOpen('page');
  return <>
    <SettingsModal {...settings} onChangePassword={() => onOpen('password')} onClose={() => onOpen(null)}
      admin={admin && { ...admin, onAddUser: () => onOpen('addUser'), onMachines: () => onOpen('machines') }} />
    {dialog && <LazyDialog dialog={dialog} token={settings.token} rebalance={settings.rebalance} onClose={back}
      onSuccess={token => { back(); onPasswordChanged(token); }} />}
  </>;
}

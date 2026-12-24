import { useCallback, useEffect, useRef, useState } from 'react';
import { describeServerMessage } from './i18n/server-errors';
import { t } from './i18n';
import type { AccountQuota } from './account-quota';

const SEEN_KEY = 'accountQuotaSeen';

type QuotaMessage = { type: 'account_quota'; accounts: AccountQuota[] }
  | { type: 'account_quota_error'; code: 'quota_save_failed'; params: { machineId: string } };

type RefreshRequest = { type: 'account_quota_refresh'; force?: true };

// 额度只在有人看的时候拉：打开页面（拿到第一份快照后）、切回前台、点开额度条是普通刷新（relay 每台开发机一分钟内只转一次），
// 点「刷新」是强制刷新。页面放在后台不发任何请求。
export function useAccountQuota(send: (msg: RefreshRequest) => boolean, notify: (text: string, kind: 'error') => void) {
  const [accounts, setAccounts] = useState<AccountQuota[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  // 额度条在桌面独占一行：上次打开时有账号就先把这一行留出来，快照到了页面不会往下跳、终端不用再变一次高
  const [hasAccounts, setHasAccounts] = useState(() => localStorage.getItem(SEEN_KEY) === 'true');
  const ready = useRef(false);   // 收到过第一份快照：连接就绪，relay 也已经知道这个人能看哪些开发机

  const refreshQuota = useCallback((force = false) => {
    if (force) {
      if (send({ type: 'account_quota_refresh', force: true })) setRefreshing(true);
      else notify(t('dashboard.notConnected'), 'error');
    } else send({ type: 'account_quota_refresh' });
  }, [send, notify]);

  useEffect(() => {
    const onVisible = () => { if (document.visibilityState === 'visible' && ready.current) refreshQuota(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [refreshQuota]);

  const handleQuotaMessage = useCallback((msg: QuotaMessage) => {
    if (msg.type === 'account_quota') {
      setAccounts(msg.accounts);
      setHasAccounts(msg.accounts.length > 0);
      localStorage.setItem(SEEN_KEY, String(msg.accounts.length > 0));
      setRefreshing(false);
      // 打开页面：第一份快照到了就拉一次（在后台打开的页面等切到前台再拉）；之后断线重连送来的快照不算互动
      if (!ready.current) {
        ready.current = true;
        if (document.visibilityState === 'visible') refreshQuota();
      }
    } else if (msg.type === 'account_quota_error') notify(describeServerMessage(msg), 'error');
    else return false;
    return true;
  }, [notify, refreshQuota]);

  return { accounts, hasAccounts, handleQuotaMessage, refreshQuota, quotaRefreshing: refreshing };
}

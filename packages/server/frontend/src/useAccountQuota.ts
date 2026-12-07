import { useCallback, useState } from 'react';
import { describeServerMessage } from './i18n/server-errors';
import { t } from './i18n';
import type { AccountQuota } from './account-quota';

type QuotaMessage = { type: 'account_quota'; accounts: AccountQuota[] }
  | { type: 'account_quota_error'; code: 'quota_save_failed'; params: { machineId: string } };

export function useAccountQuota(send: (msg: { type: 'account_quota_refresh' }) => boolean, notify: (text: string, kind: 'error') => void) {
  const [accounts, setAccounts] = useState<AccountQuota[]>([]);
  const handleQuotaMessage = useCallback((msg: QuotaMessage) => {
    if (msg.type === 'account_quota') setAccounts(msg.accounts);
    else if (msg.type === 'account_quota_error') notify(describeServerMessage(msg), 'error');
    else return false;
    return true;
  }, [notify]);
  function refreshQuota() {
    if (!send({ type: 'account_quota_refresh' })) notify(t('dashboard.notConnected'), 'error');
  }
  return { accounts, handleQuotaMessage, refreshQuota };
}

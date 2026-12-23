// app 里的登录票：页面只留在内存，长久的那份由 app 存进系统的安全存储。
import { t } from '../i18n';
import { LOGIN_ID, ticketKey, type TicketStore } from '../session-ticket';
import type { Request, Ticket } from './host';

/** 票是 JWT，用户名写在第二段里；名字可以是中文，要按 UTF-8 解 */
function usernameOf(ticket: string): string {
  const bytes = Uint8Array.from(atob(ticket.split('.')[1].replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes)).username;
}

/** @param initial app 手里的票（hello 的应答带来的） */
export function createAppTickets(request: Request, initial: Ticket | null): TicketStore {
  // 接桥之前的 app 用过浏览器那一份，不能把票留在那里
  const old = localStorage.getItem(LOGIN_ID);
  if (old) localStorage.removeItem(ticketKey(old));
  localStorage.removeItem(LOGIN_ID);
  localStorage.removeItem('token');

  let current = initial;
  /** app 确认存着的那张。续期的写入还没成时，它和 current 不是同一张 */
  let stored = initial?.token;
  const listeners = new Set<() => void>();

  function change(next: Ticket | null) {
    current = next;
    for (const listener of [...listeners]) listener();
  }

  function save(token: string): Promise<void> {
    const ticket = { token, username: usernameOf(token) };
    change(ticket);
    return request('ticket.set', ticket).then(() => { stored = token; },
      (error: Error) => { throw new Error(t('mobile.appTicketNotSaved', { error: error.message })); });
  }

  return {
    token: () => current?.token ?? null,
    // 续期、重新加载都不变，换人就变
    loginId: () => current && `app:${current.username}`,
    signIn: save,
    renew: (_loginId, ticket) => save(ticket),
    signOut() {
      // app 只删与它存着的那张相同的票。最近一次写入可能没成，也可能还在路上：两张都报
      const tokens = new Set([stored, current!.token].filter(token => token !== undefined));
      change(null);
      return Promise.all([...tokens].map(token => request('ticket.clear', { token }))).then(() => {},
        (error: Error) => { throw new Error(t('mobile.appTicketNotCleared', { error: error.message })); });
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

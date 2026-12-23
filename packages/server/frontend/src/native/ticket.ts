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
  /** app 里可能有的票，按写入先后：确认存着的那张，和还没回话的。没写成的不在里面 */
  let held = initial ? [initial.token] : [];
  const listeners = new Set<() => void>();

  function change(next: Ticket | null) {
    current = next;
    for (const listener of [...listeners]) listener();
  }

  function save(token: string): Promise<void> {
    const ticket = { token, username: usernameOf(token) };
    change(ticket);
    held = [...held, token];
    return request('ticket.set', ticket).then(() => { held = held.slice(held.indexOf(token)); }, (error: Error) => {
      held = held.toSpliced(held.lastIndexOf(token), 1);
      // 已经退出了就不用再说「下次要重新登录」
      if (current) throw new Error(t('mobile.appTicketNotSaved', { error: error.message }));
    });
  }

  return {
    token: () => current?.token ?? null,
    // 续期、重新加载都不变，换人就变
    loginId: () => current && `app:${current.username}`,
    signIn: save,
    renew: (_loginId, ticket) => save(ticket),
    signOut() {
      change(null);
      // app 只删与它存着的那张相同的票，所以可能有的每张都报。它按先后回话：删除有结果时，写没写成已经知道了，没写成的删不掉也没关系
      return Promise.all([...new Set(held)].map(token => request('ticket.clear', { token }).then(() => { held = held.filter(one => one !== token); }, (error: Error) => {
        if (held.includes(token)) throw new Error(t('mobile.appTicketNotCleared', { error: error.message }));
      }))).then(() => {});
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

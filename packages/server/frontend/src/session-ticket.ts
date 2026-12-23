// Only an explicit sign-in selects the active login. A renewal can only update its own ticket.
import { nativeApp } from './native/app';

/**
 * Where the sign-in ticket lives: localStorage in a browser (below). In the app only the page's memory; the app keeps
 * the lasting copy in the system's secure storage (native/ticket.ts). A write that is still on its way returns a
 * promise, which rejects with an Error whose message can be shown as it is.
 */
export interface TicketStore {
  token(): string | null;
  /** Stays the same across renewals, changes with the person who signs in. Null or '' = signed out. */
  loginId(): string | null;
  signIn(ticket: string): Promise<void> | void;
  renew(loginId: string, ticket: string): Promise<void> | void;
  signOut(loginId: string | null): Promise<void> | void;
  subscribe(change: () => void): () => void;
}

export const LOGIN_ID = 'signInId';
const SESSION_CHANGED = 'hare-sign-in-changed';
const TICKET_PREFIX = 'hare:session-ticket:';
export const ticketKey = (id: string) => TICKET_PREFIX + id;

const storedLoginId = () => localStorage.getItem(LOGIN_ID);
const changed = () => window.dispatchEvent(new Event(SESSION_CHANGED));

const browserTickets: TicketStore = {
  loginId: storedLoginId,
  token() {
    const id = storedLoginId();
    if (id === '') return null;
    return localStorage.getItem(id === null ? 'token' : ticketKey(id));
  },
  signIn(ticket) {
    const previous = storedLoginId();
    const id = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
    localStorage.setItem(ticketKey(id), ticket);
    try {
      localStorage.setItem(LOGIN_ID, id);
    } catch (error) {
      localStorage.removeItem(ticketKey(id));
      throw error;
    }
    localStorage.removeItem('token');
    if (previous) localStorage.removeItem(ticketKey(previous));
    changed();
  },
  renew(id, ticket) {
    localStorage.setItem(ticketKey(id), ticket);
    if (storedLoginId() !== id) localStorage.removeItem(ticketKey(id));
    changed();
  },
  signOut(id) {
    localStorage.removeItem(id === null ? 'token' : ticketKey(id));
    localStorage.setItem(LOGIN_ID, '');
    changed();
  },
  subscribe(change) {
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea === localStorage && (event.key === null || event.key === LOGIN_ID || event.key.startsWith(TICKET_PREFIX))) change();
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener(SESSION_CHANGED, change);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener(SESSION_CHANGED, change);
    };
  },
};

export const ticketStore = () => nativeApp?.tickets ?? browserTickets;
export const readLoginId = () => ticketStore().loginId();
export const readSessionToken = () => ticketStore().token();
export const signIn = (ticket: string) => ticketStore().signIn(ticket);

/** The browser's store before it had login ids kept the ticket under 'token'. */
export function migrateSessionTicket() {
  const ticket = localStorage.getItem('token');
  if (ticket !== null && storedLoginId() === null) signIn(ticket);
}

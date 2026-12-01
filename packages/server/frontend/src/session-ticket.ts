// Only an explicit sign-in selects the active login. A renewal can only update its own ticket.
export const LOGIN_ID = 'signInId';
export const SESSION_CHANGED = 'hare-sign-in-changed';
export const ticketKey = (id: string) => `hare:session-ticket:${id}`;
export const readLoginId = () => localStorage.getItem(LOGIN_ID);

export function readSessionToken() {
  const id = readLoginId();
  if (id === '') return null;
  return localStorage.getItem(id === null ? 'token' : ticketKey(id));
}

export function signIn(ticket: string) {
  const previous = readLoginId();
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
  window.dispatchEvent(new Event(SESSION_CHANGED));
}

export function migrateSessionTicket() {
  const ticket = localStorage.getItem('token');
  if (ticket !== null && readLoginId() === null) signIn(ticket);
}

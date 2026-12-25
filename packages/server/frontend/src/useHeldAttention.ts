import { useRef, useState } from 'react';
import { sessionKey } from './session-key';

// Opening a finished session marks it as read, so it no longer belongs in 需要你. Its row stays where it is until the pointer
// has left the list: otherwise the next row slides under the pointer, and a double click opens and reads that one too.

type Row = { machineId: string; sessionId: string; hideFromNeedsYou?: boolean };
const keyOf = (session: Row) => sessionKey(session.machineId, session.sessionId);

/** The held sessions stand where they stood in `order`: behind the nearest row above them that is still there. */
export function inPlace<S extends Row>(rows: S[], held: S[], order: string[]): S[] {
  const heldKeys = held.map(keyOf);
  const shown = rows.filter(session => !heldKeys.includes(keyOf(session)));
  const at = (key: string) => shown.findIndex(session => keyOf(session) === key);
  for (const key of order.filter(key => heldKeys.includes(key))) {
    const above = order.slice(0, order.indexOf(key)).findLast(other => at(other) >= 0);
    shown.splice(above === undefined ? 0 : at(above) + 1, 0, held[heldKeys.indexOf(key)]);
  }
  return shown;
}

/**
 * @param attention what needs the user now, in order
 * @param sessions every session of the list: one that has ended is not held
 */
export function useHeldAttention<S extends Row>(attention: S[], sessions: S[]) {
  const pointerInside = useRef(false);
  // Every row opened during this stay of the pointer, not just the last one: letting go of an earlier one moves the list as well
  const [stay, setStay] = useState<{ opened: string[]; order: string[] }>({ opened: [], order: [] });
  const held = sessions.filter(session => stay.opened.includes(keyOf(session)) && !session.hideFromNeedsYou);
  const rows = held.length ? inPlace(attention, held, stay.order) : attention;
  function hold(machineId: string, sessionId: string) {
    const order = rows.map(keyOf), key = sessionKey(machineId, sessionId);
    if (pointerInside.current && order.includes(key)) setStay({ opened: [...stay.opened, key], order });
  }
  const listEvents = {
    onMouseEnter: () => { pointerInside.current = true; },
    onMouseLeave: () => { pointerInside.current = false; setStay({ opened: [], order: [] }); },
  };
  return { rows, hold, listEvents };
}

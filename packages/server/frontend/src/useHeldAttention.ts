import { useEffect, useRef, useState } from 'react';
import { sessionKey } from './session-key';

// Opening a finished session marks it as read, so it no longer belongs in 需要你. Its row stays where it is until the pointer
// has left the list: otherwise the next row slides under the pointer, and a double click opens and reads that one too.

type Row = { machineId: string; sessionId: string; hideFromNeedsYou?: boolean };
type Stay = { opened: string[]; order: string[] };
const NOTHING: Stay = { opened: [], order: [] };
const keyOf = (session: Row) => sessionKey(session.machineId, session.sessionId);

const POINTER_EVENTS = ['pointermove', 'pointerdown'];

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
  const [stay, setStay] = useState(NOTHING);
  const held = sessions.filter(session => stay.opened.includes(keyOf(session)) && !session.hideFromNeedsYou);
  const rows = held.length ? inPlace(attention, held, stay.order) : attention;
  function hold(machineId: string, sessionId: string) {
    const order = rows.map(keyOf), key = sessionKey(machineId, sessionId);
    if (pointerInside.current && order.includes(key)) setStay({ opened: [...stay.opened, key], order });
  }
  function leave() {
    if (document.querySelector('.needs-you input')) return;   // a name is being typed in one of the rows
    pointerInside.current = false;
    setStay(NOTHING);
  }
  // The browser does not report that the pointer left when what lay under it disappeared, such as a menu of the list that reached
  // over the terminal, nor when a finger taps elsewhere. So while a row is held, any pointer event outside the list ends the stay too.
  // React hands the list the events of its menus as well, wherever they are in the page.
  const ownEvent = useRef<Event>(null);
  const holding = stay !== NOTHING;
  useEffect(() => {
    if (!holding) return;
    const onPointer = (event: Event) => { if (event !== ownEvent.current) leave(); };
    for (const type of POINTER_EVENTS) window.addEventListener(type, onPointer);
    return () => { for (const type of POINTER_EVENTS) window.removeEventListener(type, onPointer); };
  }, [holding]);
  const own = (event: { nativeEvent: Event }) => { ownEvent.current = event.nativeEvent; };
  const listEvents = {
    onMouseEnter: () => { pointerInside.current = true; },
    onMouseLeave: leave, onPointerMove: own, onPointerDown: own,
  };
  return { rows, hold, listEvents };
}

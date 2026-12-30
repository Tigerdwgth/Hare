import { useEffect, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { sessionKey } from '../session-key';
import type { Place } from '../split/half-place';
import { activate, close, swap, type Half, type Halves, type Ref } from '../split/halves';
import { isTextField, SIDES, type SideName } from '../split/side';
import { useHalfActivation } from '../split/useHalfActivation';
import { useKeyboardPlace } from '../split/useKeyboardPlace';
import { FOCUS_TERMINAL_EVENT } from '../terminal-input';
import type { Cover } from './tablet-halves';

type HalfId = Half['id'];
interface Shown { id: HalfId; side?: SideName; active: boolean; terminal: Ref | null; /** 终端就在眼前，没被盖住 */ reading: boolean }

/** 配成一对的会话（pair-store.ts），平板上才加载：手机、还没加载完时 current 是 null。 */
export function usePairs(tablet: boolean) {
  const store = useRef<typeof import('./pair-store') | null>(null);
  useEffect(() => {
    if (tablet) import('./pair-store').then(loaded => { store.current = loaded; }, () => {});   // 没拉到：这次打开会话不带上另一个
  }, [tablet]);
  return store;
}

/** 分着屏时的几件事：哪一半是当前的、打字的地方跟着走、对调、收起，和每一半的整页放在哪个框里。 */
export function useTabletSplit({ tablet, splitShown, halves, setHalves, onScreen, pairs }: {
  tablet: boolean; splitShown: boolean; halves: Halves<Cover>; setHalves: Dispatch<SetStateAction<Halves<Cover>>>; onScreen: Shown[];
  pairs: ReturnType<typeof usePairs>;
}) {
  const activation = useHalfActivation(splitShown, { activate: side => setHalves(now => activate(now, now.shown[SIDES.indexOf(side)]?.id)) });
  // 焦点不留在另一半。原来正在打字：键盘不收，接着打的字进当前这一半的会话；没在打字就只是放掉，输入法不能自己弹出来
  const { id: current, side, terminal, reading } = onScreen.find(half => half.active)!;
  const askKeyboard = useKeyboardPlace(null, splitShown ? { side, key: [current, side, terminal && sessionKey(terminal.machineId, terminal.sessionId)].join() } : null, typing => {
    if (typing && terminal && reading) window.dispatchEvent(new CustomEvent(FOCUS_TERMINAL_EVENT, { detail: { machineId: terminal.machineId, sessionId: terminal.sessionId } }));
  });
  useLayoutEffect(() => {
    document.documentElement.toggleAttribute('data-split', splitShown);
    return () => document.documentElement.removeAttribute('data-split');
  }, [splitShown]);

  // 每一半的整页放在哪个框里（split/half-place.ts）。手机上没有框
  const [frames, setFrames] = useState<Record<HalfId, HTMLElement | null>>({ a: null, b: null });
  const [frameRefs] = useState(() => {
    const keep = (id: HalfId) => (frame: HTMLElement | null) => setFrames(now => ({ ...now, [id]: frame }));
    return { a: keep('a'), b: keep('b') };
  });
  const places = useMemo((): Record<HalfId, Place> => ({
    a: { id: 'a', frame: frames.a, active: halves.active === 'a' }, b: { id: 'b', frame: frames.b, active: halves.active === 'b' },
  }), [frames, halves.active]);

  return {
    /** 放在外壳上：两半和它们的整页都在它里面 */
    activation, frameRefs,
    placeOf: (id: HalfId) => tablet ? places[id] : null,
    swapHalves: () => setHalves(swap),
    /** 收起一半，那边的会话照常运行。这两个配成了一对就拆开：下次打开剩下的这个，不该又变成两个 */
    closeHalf(id: HalfId) {
      const [left, right] = halves.shown;
      if (left.session && right.session) pairs.current?.part(left.session, right.session);
      if (isTextField(document.activeElement)) askKeyboard(true);   // 正在打字：键盘不收，接着打的进剩下的那个会话
      setHalves(now => close(now, id));
    },
  };
}

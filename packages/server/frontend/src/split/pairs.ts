import { isSameSession } from '../session-key';
import type { Ref } from './halves';

// 配对（平板，docs/split-view.md）：点一下分隔条，左右两个会话配成一对，以后打开任何一个，两个一起打开。
// 纯函数，测试在 tests/pairs.test.ts。一个会话只在一对里：打开它时该带上谁才说得准。

/** 从左到右 */
export type Pair = [Ref, Ref];
/** 只留最近配的这么多对 */
const MAX_PAIRS = 30;

const has = (pair: Pair, ref: Ref) => pair.some(({ machineId, sessionId }) => isSameSession(ref, machineId, sessionId));

export const pairOf = (pairs: Pair[], ref: Ref) => pairs.find(pair => has(pair, ref));
export const isPaired = (pairs: Pair[], a: Ref, b: Ref) => pairs.some(pair => has(pair, a) && has(pair, b));
export const unpair = (pairs: Pair[], ...refs: Ref[]) => {
  const kept = pairs.filter(pair => !refs.some(ref => has(pair, ref)));
  return kept.length === pairs.length ? pairs : kept;
};
export const pairUp = (pairs: Pair[], left: Ref, right: Ref): Pair[] => [[left, right] as Pair, ...unpair(pairs, left, right)].slice(0, MAX_PAIRS);
/** 改名。to 这个名字原来配过对的会话已经结束了，它的那一对不作数：不然会和自己配成一对，或者同时在两对里 */
export const renamePaired = (pairs: Pair[], machineId: string, from: string, to: string): Pair[] =>
  pairOf(pairs, { machineId, sessionId: from }) ? unpair(pairs, { machineId, sessionId: to })
    .map(pair => pair.map(ref => isSameSession(ref, machineId, from) ? { machineId, sessionId: to } : ref) as Pair) : pairs;

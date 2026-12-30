import { PAIRS_KEY } from '../machine-prefs';
import type { Ref } from '../split/halves';
import * as rules from '../split/pairs';

// 配成一对的会话（docs/split-view.md 第 7 节），这台设备自己记着。只有平板用得到：外壳在平板上才加载它，手机不下载。
// 每次都现读现改：同一个浏览器开着两个 /m 时各配各的，不会把对方刚配的冲掉。

const read = (): rules.Pair[] => JSON.parse(localStorage.getItem(PAIRS_KEY) ?? '[]');
function change(next: (pairs: rules.Pair[]) => rules.Pair[]) {
  const pairs = next(read());
  if (pairs.length) localStorage.setItem(PAIRS_KEY, JSON.stringify(pairs));
  else localStorage.removeItem(PAIRS_KEY);
}
const plain = ({ machineId, sessionId }: Ref) => ({ machineId, sessionId });

export const isPaired = (a: Ref, b: Ref) => rules.isPaired(read(), a, b);
export const pair = (left: Ref, right: Ref) => change(pairs => rules.pairUp(pairs, plain(left), plain(right)));
/** 会话的标签关了 */
export const unpair = (ref: Ref) => change(pairs => rules.unpair(pairs, ref));
/** 这两个配成了一对就拆开；和别人配的不动 */
export const part = (a: Ref, b: Ref) => { if (isPaired(a, b)) unpair(a); };
export const rename = (machineId: string, from: string, to: string) => change(pairs => rules.renamePaired(pairs, machineId, from, to));
/** 和它配成一对的那个会话，以及那个在左边还是右边 */
export function mateOf(ref: Ref): { mate: Ref; onLeft: boolean } | undefined {
  const pair = rules.pairOf(read(), ref);
  if (!pair) return undefined;
  const onLeft = pair[1].machineId === ref.machineId && pair[1].sessionId === ref.sessionId;
  return { mate: pair[onLeft ? 0 : 1], onLeft };
}

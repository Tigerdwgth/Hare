// 按着分隔条拖的时候，两边的终端先不跟着重排：每排一次，里面的程序都要整屏重画，在别处看着同一个会话的人也跟着闪。松手再排，只排一次。

let held = false;
const waiting = new Set<() => void>();

/** 拖起来了。返回的那个在松手、分界已经在新地方时调：攒着的各做一次 */
export function holdLayout(): () => void {
  held = true;
  return () => {
    held = false;
    const due = [...waiting];
    waiting.clear();
    for (const run of due) run();
  };
}

/** 没在拖就马上做，正拖着就等松手 */
export function onceReleased(run: () => void) {
  if (held) waiting.add(run); else run();
}
/** 终端没了，不用做了 */
export const forgetHeld = (run: () => void) => { waiting.delete(run); };

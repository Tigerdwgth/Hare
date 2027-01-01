// 重连、切回来重新打开、relay 与直连互换时，终端清空、整份历史从头重放一遍，xterm 停在末尾。
// 正在往回看的人要回到原来的位置：离末尾还是那么多行。
import type { Terminal } from '@xterm/xterm';

/** 输出停了这么久就算重放完了 */
const QUIET_MS = 150;
/** 程序一直在输出也不再等 */
const LONGEST_MS = 1500;
/** 人自己动了这个终端就不再替他滚（左右分屏时动的可能是另一个）。按键只算按在终端里的：打字要看着末尾，Shift+PageUp 是自己在翻 */
const TAKES_OVER = ['wheel', 'pointerdown', 'touchstart', 'keydown'];

export function createPlaceKeeper() {
  let above = 0;
  let stop = () => {};
  return {
    /** 清屏之前调：不在末尾就记下离末尾多少行。全屏程序没有历史，不记 */
    beforeClear(term: Terminal) {
      const { type, baseY, viewportY } = term.buffer.active;
      const lines = above || (type === 'normal' ? baseY - viewportY : 0);   // 还没回去又清一次：记的仍是最早那次
      stop();
      if (!lines) return;
      above = lines;
      const goBack = () => {
        stop();
        // 新的历史短了一屏以上：原来看的已经不在了，留在末尾，不要停到最顶上
        if (lines < term.buffer.active.baseY + term.rows) term.scrollLines(-lines);
      };
      const longest = setTimeout(goBack, LONGEST_MS);
      let quiet: ReturnType<typeof setTimeout>;
      const parsed = term.onWriteParsed(() => {
        clearTimeout(quiet);
        quiet = setTimeout(goBack, QUIET_MS);
      });
      const forget = (event: Event) => {
        if (event.type === 'keydown' ? event.target === term.textarea : term.element?.contains(event.target as Node)) stop();
      };
      for (const event of TAKES_OVER) window.addEventListener(event, forget, true);
      stop = () => {
        stop = () => {};
        above = 0;
        clearTimeout(longest);
        clearTimeout(quiet);
        parsed.dispose();
        for (const event of TAKES_OVER) window.removeEventListener(event, forget, true);
      };
    },
    /** 要到末尾去了，或者终端没了 */
    forget: () => stop(),
  };
}

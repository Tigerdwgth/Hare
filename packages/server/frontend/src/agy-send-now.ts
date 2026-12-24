// AGY 的 Alt+M：发出这条消息，排不排队与它自己的「Queued Messages」设置相反 —— 默认排队时就是立刻发过去，不等手上的事做完。
// 用 e.code 判定：Mac 上 Option+M 打出来的是 µ，key 不是 m。

type Keys = Pick<KeyboardEvent, 'code' | 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey'>;

export function isAgySendNow(e: Keys, harness: string | undefined): boolean {
  return harness === 'agy' && e.code === 'KeyM' && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey;
}

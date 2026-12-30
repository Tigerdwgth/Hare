import { useCallback, useEffect, useState, type RefObject } from 'react';
import { useCommittedCallback } from '../useCommittedCallback';
import { isTextField, sideOf, type SideName } from './side';

/**
 * 键盘只待在当前那一半、看得见的地方（docs/split-view.md）。当前的一半换了、另一半收起了、里面换了会话、终端被文档盖住或者又露出来了（key 变了），
 * 焦点却还在另一半、在盖住的东西里（inert），或者原来的地方没了：交给 give，它给不出去就放掉，绝不留在原处。
 * 焦点在侧栏、标签条、对话框里的不动。typing：原来正在一个输入框里打字。
 *
 * place 为 null：眼前不是终端视图。返回的函数是点名要：打开的会话已经在屏幕上，它不会再露一次面、自己来拿焦点。
 */
export function useKeyboardPlace(row: RefObject<HTMLElement | null>, place: { key: string; side?: SideName } | null, give: (typing: boolean) => void): () => void {
  const hand = useCommittedCallback(give);
  useEffect(() => {
    if (!place) return;
    const focused = document.activeElement as HTMLElement;
    if (focused !== document.body && (!row.current!.contains(focused) || (!focused.closest('[inert]') && sideOf(focused) === place.side))) return;
    hand(isTextField(focused));
    if (document.activeElement === focused) focused.blur();
  }, [place?.key]);   // eslint-disable-line react-hooks/exhaustive-deps
  const [asked, setAsked] = useState<object | null>(null);
  useEffect(() => { if (asked) hand(false); }, [asked, hand]);
  return useCallback(() => setAsked({}), []);
}

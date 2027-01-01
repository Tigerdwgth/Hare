// 手机终端的复制和粘贴。浏览器随时可能拒绝，两边都要有出口：把文字摊开让人长按拷走，给个输入框让人长按贴进来（ClipboardSheets.tsx）。
// 提示条的文字用 t 而不是 useT()：copy 和 readSelection 也在首次挂载时注册的手势回调里用，那个闭包停在当时的语言上。
import { useState, type RefObject } from 'react';
import type { Terminal } from '@xterm/xterm';
import { copyTextToClipboard, readClipboard, systemClipboard } from '../clipboard';
import { t } from '../i18n';
import { selectionAsCommand, selectionText } from '../terminal-command-copy';
import { formatTextBlock } from '../terminal-io';
import { useCommittedCallback } from '../useCommittedCallback';
import InHalf from '../split/InHalf';
import { CopySheet, PasteSheet } from './ClipboardSheets';

/** 提示条上正显示的 */
export interface Notice { text: string; error: boolean }

export function useTerminalClipboard({ termRef, harness, notice, notify, sendToProgram, onFiles }: {
  termRef: RefObject<Terminal | null>; harness?: string;
  notice: Notice | null; notify: (text: string, isError?: boolean) => void;
  /** 没连上时发不出去，返回 false */
  sendToProgram: (text: string) => boolean;
  /** 剪贴板里是图片 */
  onFiles: (files: File[]) => void;
}) {
  const [copyFallback, setCopyFallback] = useState<string | null>(null);      // 要手动拷贝的文本
  const [pasteFallback, setPasteFallback] = useState<string | null>(null);    // null=不显示；字符串=手动粘贴框里的内容

  /** 选中的文字，屏幕折开的行拼回去（terminal-command-copy.js）。 */
  const readSelection = useCommittedCallback(() => selectionText(termRef.current!, harness));

  // 面板关掉时会把焦点还给打开前的元素。收起了键盘的输入框仍留着焦点，还给它就把键盘又顶出来了
  const dropFocus = () => (document.activeElement as HTMLElement).blur();

  // 手机端复制不回焦终端：focus 会把输入法顶出来。
  // 失败必须有出口：HTTP 页面没有 navigator.clipboard，只能靠 execCommand，而浏览器随时可能拒绝（iOS 尤其挑剔）。
  // 原来失败时一声不吭，用户看到的就是「点了没反应」，连是没选中还是被挡了都分不出来。
  function copy(text: string, okText: string) {
    const field = document.activeElement as HTMLElement;
    copyTextToClipboard(text, {
      // execCommand 那条路会拿走焦点。软键盘没开着，输入框却有焦点，是接着键盘在打字：还给它，接着打的字、Ctrl+C 才有地方去
      onRestoreFocus: () => { if (!('keyboard' in document.documentElement.dataset)) field.focus({ preventScroll: true }); },
      onSuccess: () => notify(okText),
      onFailure: (blocked: string) => { dropFocus(); setCopyFallback(blocked); },
    });
  }

  function pasteByHand() {
    dropFocus();
    setPasteFallback('');
  }

  // 粘贴。和复制是一体两面：HTTP（非 secure context）页面上 navigator.clipboard 根本不存在，
  // 存在也可能被浏览器当场拒绝 —— 两种都必须有出口，否则又是「点了没反应」
  // （2026-09-22 复制那次栽的就是这个，见 LESSONS_LEARNED）。
  // 兜底是弹一个真 textarea 让用户自己长按粘贴，这条路 100% 有效。
  function paste() {
    const clipboard = systemClipboard();
    if (!clipboard?.readText) { pasteByHand(); return; }
    readClipboard(clipboard)
      .then(({ text, files }) => {
        if (!termRef.current) return;
        if (files.length) onFiles(files);
        else if (text) sendPasted(text);
        else notify(t('terminal.clipboardEmpty'));
      })
      .catch(() => { if (termRef.current) pasteByHand(); });
  }

  // 粘贴进来的一段文字和输入框同一套规则：多行按 bracketed paste 发（见 terminal-io.js 的
  // formatTextBlock），否则每个换行都等于按一次回车，Claude Code 会先把第一行提交出去。
  function sendPasted(text: string) {
    if (sendToProgram(formatTextBlock(text, termRef.current!.modes.bracketedPasteMode))) {
      setPasteFallback(null);
      notify(t('terminal.pasted'));
    } else {
      setPasteFallback(text);
      notify(t('mobile.notConnectedRetry'), true);
    }
  }

  /** 有选区（长按选的）就复制它，否则复制整个终端缓冲区，与桌面版「复制」一致 */
  function copyAll() {
    const term = termRef.current!, selected = readSelection();
    if (selected) { copy(selected, t('mobile.copiedSelection')); term.clearSelection(); return; }
    term.selectAll();
    const all = term.getSelection();
    term.clearSelection();
    if (all) copy(all.replace(/\s+$/, ''), t('mobile.copiedTerminal'));
  }

  /** 长按选中其中一行就够，selectionAsCommand 会把它所在的整条命令找全再拼成一行 */
  function copyCommand() {
    const term = termRef.current!, command = selectionAsCommand(term, harness);
    if (!command) { notify(t('mobile.selectCommandFirst'), true); return; }
    copy(command, t('mobile.copiedCommand'));
    term.clearSelection();
  }

  return {
    readSelection, copy, paste, copyAll, copyCommand,
    /** 手动粘贴的面板开着：没发出去的原因写在它里面，不另出提示条 */
    pasting: pasteFallback !== null,
    sheets: <>
      {copyFallback !== null && <InHalf><CopySheet text={copyFallback} onClose={() => setCopyFallback(null)} /></InHalf>}
      {pasteFallback !== null && <InHalf><PasteSheet value={pasteFallback} error={notice?.error ? notice.text : undefined}
        onChange={setPasteFallback} onSend={() => sendPasted(pasteFallback)} onClose={() => setPasteFallback(null)} /></InHalf>}
    </>,
  };
}

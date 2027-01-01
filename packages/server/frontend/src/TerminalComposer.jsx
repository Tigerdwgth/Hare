import { forwardRef, useEffect, useId, useImperativeHandle, useRef, useState } from 'react';
import ComposerSkillMenu from './ComposerSkillMenu';
import { tokenAt } from './composer-menu-data';
import { isAgySendNow } from './agy-send-now';
import { KEY_SEQUENCES } from './mobile/key-sequences';
import { FULL_VIEWPORT_HEIGHT, TERMINAL_INPUT_FONT_SIZE } from './mobile-layout-config';
import { agentLine } from './agent-line';
import { isMacPlatform } from './terminal-clipboard-keys';
import { createBackspacePress } from './terminal-ime';
import { filesFromClipboard, filesFromDataTransfer } from './terminal-upload';
import { useT } from './i18n/react';
import { useTheme } from './theme';
import { useCommittedCallback } from './useCommittedCallback';

// 终端输入框（composer）。桌面版 TerminalPanel 与手机版 MobileTerminal 共用同一份。
//
// 它不是 xterm 的隐藏 textarea 的替身，而是一条独立的输入通道：
// 手机上 xterm 的 helper textarea 是禁用的（否则一获焦就弹键盘、还压不住），
// 因此必须有一个看得见的框来打字。
//
// ── 为什么是「整行发送」而不是逐字符透传 ──
// 用户要的是聊天框语义：先把内容拼好，回车整条发出去。逐字即发时中文输入法一确认
// 就整段冲进终端，且回车的时机不可控。
//
// ── Android 中文输入法的回车竞态（2026-08-17 实测）──
// 按「发送/回车」时 `keydown Enter` **先于** `compositionend` 到达，此刻输入法还没提交文字。
// 那一刻直接发 '\r' 会把回车丢掉（旧实现在组合期间 return），用户必须再按一次才发得出去。
// 正解：组合中按 Enter 只记 `enterPending` 并 preventDefault；等 compositionend 把文字
// 提交进 input.value 之后，**文字 + '\r' 一起发**；同时在 IME_ENTER_ECHO_MS 内吞掉 Android
// 在组合提交后可能补发的那一次 Enter keydown（否则整行会发两遍）。
// 只吞这一小段时间窗：Mac Chrome / iOS 不补发，旧实现的「吞下一次」会一直挂着，
// 把用户下一条消息的真回车吃掉，表现为「每条要按两次回车」（2026-11-06 复现）。
//
// ── 空框时的后门 ──
// 框里有字 = 在编辑，退格/方向/删除走浏览器默认，Tab 插制表符；
// 框为空 = 这些键原样透传给终端（TUI 里要靠它们操作，否则打开 composer 就等于没法操作终端了）。
// Shift+Tab 不管框里有没有字都透传（Claude Code 用它切换模式），框里的字不动。
//
// ── 删最后一个拼音字母，不能连带多删一个字 ──
// macOS 的 Chrome 在「输入法删空了待选文字、又把这次退格交回给应用」时，同一次按键会派发两个
// keydown：先是组合中的 229，组合结束后再补一个真实键码 8、还带着删除命令的（来龙去脉见
// terminal-ime.js 的 ③）。第二个到达时组合已经结束：框里有字，浏览器照删除命令把已经打好的字
// 多删一个；框是空的，它又被当成透传键给终端发一个退格。两个 keydown 的 timeStamp 相同，
// 据此认出第二个并吞掉（11-15 真 Chrome 回放复现：框里「你好」+ 拼音 n，退格后只剩「你」）。
//
// ── 文字不能丢 ──
// 断线、开发机不在线时（offline）照样能打字、打拼音、换行，只是发不出去：回车把字留在框里，说一句「没连上」，
// 连上后再按一次。空框透传的键和文件这时不接。会话已经结束（ended）才是 readOnly + aria-disabled ——
// 不用 disabled，它会把焦点踢走。
// - 页面刚醒来、连接还没确认通不通，或者终端刚打开、还不知道几行字该怎么发（whenSendable）：行先扣在框里，
//   行了才发，只发一次；这期间改了字就不发了。
// - 发出去的每一行都等一个回话。回话之前连接断了，这一行就可能没到：原文和附件放回框里，排在后来打的字前面，
//   提示看一眼再发。不自动重发：说不准是不是已经到了。正在打拼音时先等这个词上屏。
//   行记在草稿上，不在组件里：等结局的时候会话可能改了名、切走了，页面也可能刷新了。
//
// ── 长文字：框向上长，不挤终端 ──
// 文字自动换行，框随内容长高，到上限后在框内上下滚动。框盖在终端底部而不是把终端往上推：
// 终端区一变矮就要改 PTY 尺寸，打字每多一行 TUI 就整屏重绘一次，还会连累同一会话的其他观众。
// 外层占位只保留单行高度，所以框多高都不影响布局。
//
// ── 多行 ──
// Enter 发送，Shift+Enter 换行（手机软键盘没有 Shift，工具条上有换行键，走 insertNewline）。
//
// ── 附件：粘贴 / 拖进来的图片、文档 ──
// 往框里粘贴或拖入文件由 onFiles 接管（上传到开发机），tray 把「待发送的附件」
// 画在框的正上方（和框一样盖在终端上，不改终端高度）；回车时 composeLine 把附件路径拼进这一行，
// 返回 null 表示还有附件没传好、这次不发。纯文字的粘贴不受影响。这几样都来自 useComposerAttachments.ts。
//
// ── Esc ──
// 有菜单时先关菜单，否则发给程序（打断 Claude Code 等），框里的字原样保留。
// 以前框里有字时 Esc 是清空，长文字一按就没了。输入法组合中的 Esc 归输入法（取消候选）。含换行的内容按粘贴发（见 terminal-io.js 的 formatTextBlock），
// 否则每个换行都等于按一次回车，一段话会被拆成好几条消息提交。

const BASE_INPUT_STYLE = {
  position: 'absolute',
  left: 0,
  right: 0,
  bottom: 0,
  width: '100%',
  display: 'block',
  resize: 'none',
  overflowY: 'auto',
  overflowWrap: 'anywhere',
  overscrollBehavior: 'contain',
  padding: '8px 12px',
  // 16px 是 iOS Safari 不自动放大页面的下限，低于它每次聚焦输入框整页都会被缩放
  fontSize: `${TERMINAL_INPUT_FONT_SIZE}px`,
  lineHeight: '20px',
  outline: 'none',
  minHeight: '38px',   // 单行的真实高度：20 行高 + 16 内边距 + 2 边框
  maxHeight: `calc(${FULL_VIEWPORT_HEIGHT} * 0.4)`,
};

// 组合提交后补发的 Enter 只会紧跟着到达；超过这个时长的回车一定是用户自己按的
const IME_ENTER_ECHO_MS = 300;

// 非 Mac 上 Ctrl+V 是浏览器粘贴，空框时也要留给浏览器 —— 往框里第一次粘贴时框必然是空的，
// 从前这一下被当成 ^V 发给了终端。只放行 V：空框没有东西可复制/剪切/全选，
// Ctrl+C 在空框里必须照旧是打断，Ctrl+A/X 照旧是终端里的行首/编辑键。Mac 上粘贴是 Cmd+V。

/** 提示显示这么久。会话藏着的时候不算 */
const NOTICE_MS = 4000;

/** 发出去的一行：有了结局之前记在草稿上，可能没送到就放回去。一次断线丢的几行一起放，先后不变 */
function awaitOutcome(draft, line) {
  draft.unconfirmed.push(line);
  return (outcome) => {
    draft.unconfirmed.splice(draft.unconfirmed.indexOf(line), 1);
    if (outcome === 'lost' && draft.returned.push(line) === 1) queueMicrotask(() => draft.onReturned?.());
    draft.save();
  };
}

/**
 * @param {object} props
 * @param {import('./composer-draft').ComposerDraft} props.draft 框里的字每次变化都写进 draft.text，挂载时从它恢复；
 *   手机上另一页把这些字发出去了，也跟着变
 * @param {(text: string, settle?: (outcome: string) => void) => boolean} props.onSendText 把文本发进 PTY（调用方负责编码与 ws 发送），
 *   连接断开时返回 false。给了 settle 就确认送到没有（awaited-replies.ts 的 CheckOutcome）
 * @param {(text: string, settle: (outcome: string) => void) => boolean} [props.whenSendable] 这一行现在还不能发（连接正在确认通不通，
 *   或者还不知道几行字该怎么发）：返回 true，有结局时调 settle
 * @param {() => void} props.onBeforeSendLine 发送非空整行之前调用：查看最新输出
 * @param {() => boolean} props.isBracketedPaste 程序此刻是否开了 bracketed paste，决定多行内容怎么发
 * @param {object} [props.inputStyle]   叠加在默认样式上（手机版调大内边距/换主题色）。minHeight 要带单位：框空着时附件条和提示按它让开
 * @param {string} [props.placeholder]
 * @param {(files: File[]) => void} props.onFiles 粘贴 / 拖进输入框的文件（已滤掉目录）
 * @param {(text: string) => string|null} props.composeLine 回车时把框里的字变成真正要发的一行；null = 这次不发
 * @param {() => void} props.onLineSent 一行非空内容发出去之后
 * @param {(attachments: object[]) => void} props.onAttachmentsReturned 没送到的行带着的附件
 * @param {React.ReactNode} [props.tray] 画在输入框正上方的附件条
 * @param {React.ReactNode} [props.message] 终端自己要说的话，和这里的提示一样放在附件条上面（手机版）
 * @param {(hasText: boolean) => React.ReactNode} [props.action] 画在框里右端的按键（手机版的发送键），框里有没有字变了就重画；给它让出的位置由 inputStyle 的右内边距定
 * @param {React.Ref} ref 暴露 { sendLine, sendNow, insertNewline, insertText, notify, focus, clear }，供外部的发送、换行键调用
 */
const TerminalComposer = forwardRef(function TerminalComposer({
  draft,
  onSendText,
  whenSendable,
  onBeforeSendLine,
  isBracketedPaste,
  inputStyle,
  placeholder,
  onFiles,
  composeLine,
  onLineSent,
  onAttachmentsReturned,
  tray,
  message,
  action,
  skillContext,
  visible = true,
  offline = false,
  ended = false,
}, ref) {
  const t = useT();
  const T = useTheme();
  const inputRef = useRef(null);
  const wrapRef = useRef(null);
  const menuRef = useRef(null);
  const targetTail = useRef('');
  const menuId = useId();
  const [menuToken, setMenuToken] = useState(null);
  const [hasText, setHasText] = useState(!!draft.text);
  const [notice, setNotice] = useState(null);
  /** 说一句话，key 是词条的键。每次都是新对象：同一句再说一遍要重新计时 */
  const notify = key => setNotice({ key });
  useEffect(() => {
    if (!notice || !visible) return undefined;
    const timer = setTimeout(() => setNotice(null), NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice, visible]);
  /** 按了回车、还不能发的那一行 { submit, text } */
  const heldRef = useRef(null);
  const composingRef = useRef(false);
  // IME 组合中按下的回车：见文件头「Android 回车竞态」
  const enterPendingRef = useRef(false);
  // Android 组合提交后可能再补发一次 Enter keydown：这个时刻之前到达的 Enter 吞掉，避免整行发送两次
  const ignoreEnterUntilRef = useRef(0);
  // 输入法接走的那次 Backspace 按键：见文件头「删最后一个拼音字母」
  const [backspacePress] = useState(createBackspacePress);

  /** 框里的字变了之后调用 */
  function onValueChanged() {
    draft.text = inputRef.current.value;
    if (heldRef.current?.text !== draft.text) heldRef.current = null;
    setHasText(!!draft.text);
    fitHeight();
    takeReturned();
  }

  const takeReturned = useCommittedCallback(() => {
    if (composingRef.current || !draft.returned.length) return;
    const lines = draft.returned.splice(0);
    const el = inputRef.current;
    const { selectionStart, selectionEnd, value } = el;
    el.value = [...lines.map(line => line.text), value].filter(Boolean).join('\n');
    const shift = el.value.length - value.length;
    // 只挪正在用的光标：iOS 会因为设选区而得到焦点，把键盘弹出来
    if (document.activeElement === el) el.setSelectionRange(selectionStart + shift, selectionEnd + shift);
    setMenuToken(null);
    onValueChanged();
    onAttachmentsReturned(lines.flatMap(line => line.attachments));
    notify('terminal.lineReturned');
  });
  // 框高跟内容走。隐藏的面板量不出高度（scrollHeight=0），等它显示时由下面的 ResizeObserver 补量。
  function fitHeight() {
    const el = inputRef.current;
    if (!el) return;
    if (!el.value) { el.style.height = ''; syncTrayOffset(el); return; }
    const top = el.scrollTop;   // 超过上限时框内有滚动位置，height:auto 会把它打回去
    el.style.height = 'auto';
    if (el.scrollHeight > 0) el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`;
    el.scrollTop = top;
    syncTrayOffset(el);
  }

  // 附件条贴着框的上沿：框长高了它跟着往上让，不被框盖住
  function syncTrayOffset(el) {
    const h = el.offsetHeight;
    if (h > 0) wrapRef.current?.style.setProperty('--composer-h', `${h}px`);
  }

  /** 草稿里的字放进框里 */
  const showDraft = useCommittedCallback(() => {
    heldRef.current = null;
    inputRef.current.value = draft.text;
    setHasText(!!draft.text);
    fitHeight();
  });
  useEffect(() => {
    if (draft.text) showDraft();
    const follow = () => { if (draft.reread()) showDraft(); };
    window.addEventListener('storage', follow);
    return () => window.removeEventListener('storage', follow);
  }, [draft, showDraft]);

  // 宽度变了（旋转屏幕、拖分栏、面板从隐藏切回来）折行就变了，要重量。只是高度变了（键盘弹出收起，框的上限跟着变）：附件条跟着挪
  useEffect(() => {
    const el = inputRef.current;
    let lastWidth = el.clientWidth;
    const ro = new ResizeObserver(() => {
      if (el.clientWidth === lastWidth) { syncTrayOffset(el); return; }
      lastWidth = el.clientWidth;
      fitHeight();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // 排在 showDraft 后面：框里先有了草稿，放回的行才排在它前面，而不是顶掉它
  useEffect(() => {
    draft.onReturned = takeReturned;
    takeReturned();
    if (draft.doubtful) { draft.doubtful = false; notify('terminal.lineReturned'); }
    return () => { draft.onReturned = undefined; };
  }, [draft, takeReturned]);

  // 脚本改了框里的字，浏览器就地结束组合，却不给 compositionend（12-24 真 Chrome 实测）：这里替它收尾，
  // 否则之后的回车一直被当成组合中的扣住，等下一条消息的第一个词上屏时自己发出去
  function endComposition() {
    composingRef.current = false;
    enterPendingRef.current = false;
  }

  function setValue(text) {
    const el = inputRef.current;
    if (!el) return;
    el.value = text;
    endComposition();
    setMenuToken(null);
    onValueChanged();
  }

  function syncMenu() {
    if (!skillContext) return;
    const token = tokenAt(inputRef.current);
    setMenuToken(skillContext.harness === 'shell' && token?.trigger !== '/' ? null : token);
  }

  function insertSkill(text, hareTemplate) {
    const el = inputRef.current;
    el.setRangeText(text, menuToken.start, menuToken.end, 'end');
    endComposition();
    el.focus();
    onValueChanged();
    // After filling a session, advance to a machine slot in the same inserted template.
    const start = hareTemplate ? menuToken.start : el.selectionEnd;
    const remaining = hareTemplate ? text
      : menuToken.trigger !== '/' && el.value.startsWith(targetTail.current, start) ? targetTail.current : '';
    const slot = /(?:^|\s)([@#])(?=\s|$)/u.exec(remaining);
    targetTail.current = '';
    if (slot) {
      const end = slot.index + slot[0].length;
      const caret = start + end;
      targetTail.current = remaining.slice(end);
      el.setSelectionRange(caret, caret);
      syncMenu();
    } else {
      setMenuToken(null);
    }
  }

  // 把框里的内容 + 回车一次发出。空框回车 = 只发回车（等同在终端按一次 Enter）。
  // submit 是代替回车的那个键（AGY 的 Alt+M）。
  function sendLine(submit = '\r') {
    const el = inputRef.current;
    if (!el || ended) return;
    if (offline) { notify('terminal.sendOffline'); return; }
    const val = composeLine(el.value);
    if (val === null) return;   // 还有附件没传好：字留在框里，传好了再按一次
    if (!val) { onSendText(submit); return; }
    if (heldRef.current) return;
    const held = { submit, text: el.value };
    if (whenSendable?.(val, outcome => releaseHeld(held, outcome))) { heldRef.current = held; return; }
    onBeforeSendLine();
    if (onSendText(agentLine(val, isBracketedPaste(), skillContext?.harness)) === false) { notify('terminal.sendOffline'); return; }
    onSendText(submit, awaitOutcome(draft, { text: el.value, attachments: draft.attachments }));
    setNotice(null);
    onLineSent();   // 先收走这一行的附件：清空框的时候，没送到的上一行会带着它的附件放回来
    setValue('');
  }

  const releaseHeld = useCommittedCallback((held, outcome) => {
    if (heldRef.current !== held) return;   // 等的时候改了字
    heldRef.current = null;
    if (outcome === 'answered') sendLine(held.submit);
    else if (outcome === 'lost') notify('terminal.sendOffline');
  });

  // 粘贴 / 拖入：有文件就交给调用方，文字走浏览器默认
  function takeFiles(e, files) {
    if (!files.length) return;
    // 不接的时候也要拦下默认动作：不拦的话浏览器会把拖进来的文件当页面打开
    e.preventDefault();
    if (offline) notify('terminal.sendOffline');
    else if (!ended) onFiles(files);
  }

  // 在输入框光标处插入字符（组合模式下 Tab 当作普通字符编辑）
  function insertAtCursor(text) {
    const el = inputRef.current;
    if (!el || ended) return;
    const start = el.selectionStart ?? el.value.length;
    const end = el.selectionEnd ?? el.value.length;
    el.value = el.value.slice(0, start) + text + el.value.slice(end);
    endComposition();
    // 没在打字就别碰光标：iOS 会因为设选区而得到焦点，把键盘弹出来
    if (document.activeElement === el) el.setSelectionRange(start + text.length, start + text.length);
    onValueChanged();
    syncMenu();
  }

  useImperativeHandle(ref, () => ({
    sendLine,
    sendNow: () => sendLine(KEY_SEQUENCES.altM),
    focus: () => inputRef.current?.focus(),
    // 键盘不在任何输入框里时按下的一个字：当作在这里打的。上次选着的字不能被它换掉：焦点不在的时候看不见选着什么
    type: (text) => {
      const el = inputRef.current;
      el.focus();
      el.setSelectionRange(el.selectionEnd, el.selectionEnd);
      insertAtCursor(text);
    },
    // 从别处带进来的文字：放在光标处，不弹键盘、不弹菜单，也不发送
    insertText: (text) => { insertAtCursor(text); setMenuToken(null); },
    clear: () => setValue(''),
    /** @param {string} key 词条的键：为什么这次没发 */
    notify,
    // 工具条的换行键：在光标处插一个换行，焦点留在框里（键盘不收起）
    insertNewline: () => {
      const el = inputRef.current;
      el.focus();
      if (ended) return;
      insertAtCursor('\n');
      if (el.selectionEnd === el.value.length) el.scrollTop = el.scrollHeight;   // 末尾换行要看得见新行
    },
    get value() { return inputRef.current?.value ?? ''; },
  }));

  function onKeyDown(e) {
    if (ended) return;   // 只留浏览器自己的光标移动 / Tab 走焦点
    const composing = composingRef.current || e.nativeEvent.isComposing;
    const isBackspace = e.key === 'Backspace' || e.code === 'Backspace';
    // 同一次 Backspace 按键补发的第二个 keydown，而待选文字已被这次按键删空：到此为止
    if (isBackspace && !composing && backspacePress.echoedCommit(e.nativeEvent) === '') {
      e.preventDefault();
      return;
    }
    if (isBackspace && composing) backspacePress.begin(e.nativeEvent);
    else backspacePress.clear();
    // 菜单只接管 Tab / 方向键 / Esc；回车不归菜单，照常走下面的整行发送
    if (menuRef.current && !composing && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey
        && menuRef.current.handleKey(e.key)) {
      e.preventDefault();
      return;
    }
    if (!composing && isAgySendNow(e, skillContext?.harness)) {
      e.preventDefault();
      sendLine(KEY_SEQUENCES.altM);
      return;
    }
    if (e.key === 'Enter') {
      if (e.shiftKey) return;   // 换行走浏览器默认，组合中的 Shift+Enter 也归输入法处理
      // 输入法还在组合：回车先记下来，等 compositionend 一起发，避免这一下回车丢失
      if (composingRef.current) {
        // 没连上：这个词留在框里就好，不能等连回来自己发出去
        if (offline) notify('terminal.sendOffline');
        else enterPendingRef.current = true;
        e.preventDefault();
        return;
      }
      if (Date.now() < ignoreEnterUntilRef.current) { ignoreEnterUntilRef.current = 0; e.preventDefault(); return; }
      e.preventDefault();
      sendLine();
      return;
    }
    if (e.key === 'Escape') {
      if (composingRef.current || e.nativeEvent.isComposing) return;   // 输入法自己用 Esc 取消候选
      e.preventDefault();
      onSendText('\x1b');
      return;
    }
    if (e.key === 'Tab' && e.shiftKey) {
      if (composing || offline) return;
      e.preventDefault();
      onSendText('\x1b[Z');
      return;
    }
    const el = inputRef.current;
    const hasText = !!el && el.value.length > 0;
    if (hasText) {
      // 框里有字：编辑键走浏览器默认（退格/方向/删除），Tab 插入
      if (e.key === 'Tab') { e.preventDefault(); insertAtCursor('\t'); }
      return;
    }
    if (offline) return;   // 发不出去：留给浏览器自己的光标移动 / Tab 走焦点
    // 空框：工具键透传给终端
    const key = e.key;
    if (key === 'Tab') { e.preventDefault(); onSendText('\t'); }
    else if (key === 'ArrowUp') { e.preventDefault(); onSendText('\x1b[A'); }
    else if (key === 'ArrowDown') { e.preventDefault(); onSendText('\x1b[B'); }
    else if (key === 'ArrowLeft') { e.preventDefault(); onSendText('\x1b[D'); }
    else if (key === 'ArrowRight') { e.preventDefault(); onSendText('\x1b[C'); }
    else if (key === 'Backspace') { e.preventDefault(); onSendText('\x7f'); }
    else if (key === 'Delete') { e.preventDefault(); onSendText('\x1b[3~'); }
    else if (e.ctrlKey && !e.altKey && !e.metaKey) {
      const ch = key.toLowerCase();
      if (ch === 'v' && !isMacPlatform(navigator.platform)) return;
      if (ch >= 'a' && ch <= 'z') {
        e.preventDefault();
        onSendText(String.fromCharCode(ch.charCodeAt(0) - 96));
      }
    }
  }

  const mergedStyle = { ...BASE_INPUT_STYLE, background: T.termPanel, color: T.termText, '--hare-placeholder': T.termMuted,
    border: `1px solid ${T.termBorder}`, borderRadius: T.radiusMd, fontFamily: T.fontMono, ...inputStyle };

  // 摞在框上沿、盖着终端的：说的话、附件条。旁边空着的地方照样是终端的。手机上终端矮，有多高的上限（terminal-controls.css）：
  // 不够高时说的话不占地方、压在附件条上，附件条不因为它来了又走而挪动
  const aboveBox = { position: 'absolute', left: 0, right: 0, bottom: `calc(var(--composer-h, ${mergedStyle.minHeight}) + 4px)`,
    display: 'flex', flexDirection: 'column', justifyContent: 'flex-end', pointerEvents: 'none' };
  return (
    // 占位层只占单行高度；zIndex 让长高的框压在 xterm 的画布上面。文件放在框上、附件条上都收
    <div ref={wrapRef} style={{ position: 'relative', flex: 1, minWidth: 0, height: mergedStyle.minHeight, zIndex: 30 }}
      onDragOver={(e) => { if (e.dataTransfer?.types?.includes('Files')) e.preventDefault(); }}
      onDrop={(e) => takeFiles(e, filesFromDataTransfer(e.dataTransfer))}>
      {(tray || message || notice) && <div className="composer-above" style={aboveBox}>
        {(message || notice) && <div style={{ flex: '0 9999 auto', minHeight: 0, position: 'relative', zIndex: 1 }}>
          {notice && <div role="alert" data-composer-notice style={{ width: 'fit-content', marginBottom: 4, padding: '6px 12px',
            background: T.termPanel, color: T.termText, border: `1px solid ${T.termBorder}`, borderRadius: T.radiusSm,
            fontSize: T.fontCaption, fontFamily: T.fontSans }}>{t(notice.key)}</div>}
          {message}
        </div>}
        {tray}
      </div>}
      {skillContext && menuToken && !offline && !ended && <ComposerSkillMenu ref={menuRef} context={skillContext} token={menuToken}
        id={menuId} onInsert={insertSkill} onClose={() => { targetTail.current = ''; setMenuToken(null); }} />}
      <textarea
        ref={inputRef}
        data-terminal-composer
        rows={1}
        readOnly={ended}
        aria-disabled={ended || undefined}
        title={ended ? t('terminal.sessionEnded') : undefined}
        aria-label={t('terminal.composerLabel')}
        aria-autocomplete={skillContext ? 'list' : undefined}
        aria-controls={menuToken ? menuId : undefined}
        placeholder={ended ? t('terminal.sessionEnded') : placeholder ?? t('terminal.composerPlaceholder')}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        enterKeyHint="send"
        style={mergedStyle}
        onFocus={(e) => { e.target.style.borderColor = T.termAccent; }}
        onBlur={(e) => { e.target.style.borderColor = T.termBorder; targetTail.current = ''; setMenuToken(null); }}
        onInput={() => { onValueChanged(); syncMenu(); }}
        onClick={syncMenu}
        onPaste={(e) => takeFiles(e, filesFromClipboard(e.clipboardData))}
        onCompositionStart={() => { composingRef.current = true; }}
        onCompositionEnd={(e) => {
          composingRef.current = false;
          backspacePress.compositionEnd(e.nativeEvent);
          // 组合中按下的回车在这里兑现：把提交的整段文字 + 回车一次发出
          if (enterPendingRef.current) {
            enterPendingRef.current = false;
            ignoreEnterUntilRef.current = Date.now() + IME_ENTER_ECHO_MS;   // 吞掉紧随其后的重复 Enter keydown
            sendLine();
          }
          takeReturned();
        }}
        onKeyDown={onKeyDown}
        onKeyUp={(e) => {
          backspacePress.keyUp(e.nativeEvent);
          if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) syncMenu();
        }}
      />
      {action?.(hasText)}
    </div>
  );
});

export default TerminalComposer;

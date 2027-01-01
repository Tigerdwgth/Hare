// 一个会话还没发出去的内容。存在浏览器里的那一份见 composer-drafts.ts。
import { composeLineWithAttachments, type ComposerAttachment } from './composer-attachments';
import { readStored, writeStored, type DraftStore, type StoredDraft } from './composer-drafts';
import { sessionKey } from './session-key';
import { readLoginId } from './session-ticket';

/** 输入框里的字和挂着的附件 */
export interface DraftLine {
  text: string;
  attachments: ComposerAttachment[];
}

/** 终端面板直接改这个对象。text、attachments 换掉就算存下了，发出去的行改完要 save()。 */
export interface ComposerDraft extends DraftLine {
  /** 会话改名时跟着换 */
  key: string;
  /** 发出去了、还不知道到没到的行 */
  unconfirmed: DraftLine[];
  /** 发出去了却可能没送到的行，等着放回输入框（TerminalComposer.jsx） */
  returned: DraftLine[];
  /** 输入框挂着时，有行要放回就调它 */
  onReturned?: () => void;
  /** text 里有刷新之前发出去、可能没送到的行 */
  doubtful: boolean;
  save(): void;
  /** 从浏览器取回来、这一页没动过的字，别的页面改了或发出去了：跟着变，返回 true */
  reread(): boolean;
}

/** 每个会话最多存 100 KB（浏览器按 UTF-16 存） */
const MAX_LENGTH = 50 * 1024;

const stored = (key: string): StoredDraft => readStored().find(([k]) => k === key) ?? [key, '', 0, []];
const wholeText = ([, text, , sent]: StoredDraft) => [...sent, text].filter(Boolean).join('\n');
/** 存的是发出去的样子：文件本身存不了，已经传到开发机的留下它的路径 */
const asText = ({ text, attachments }: DraftLine) => composeLineWithAttachments(text, attachments.filter(a => a.status === 'ready'))!;

function save({ login, open }: DraftStore, draft: ComposerDraft) {
  // 关了标签、退出登录之后才等到结局的行，不能把字又存回去
  if (open.get(draft.key) !== draft || readLoginId() !== login) return;
  const others = readStored().filter(([key]) => key !== draft.key);
  const sent = [...draft.returned, ...draft.unconfirmed].map(asText).filter(Boolean), text = asText(draft);
  const { length } = [...sent, text].join('');
  const kept = length && length <= MAX_LENGTH && writeStored([...others, [draft.key, text, Date.now(), sent]]);
  if (!kept) writeStored(others);
}

export function draftOf(store: DraftStore, machineId: string, sessionId: string): ComposerDraft {
  const key = sessionKey(machineId, sessionId);
  const known = store.open.get(key);
  if (known) return known;
  const before = stored(key);
  let text = wholeText(before), attachments: ComposerAttachment[] = [], untouched = !!text;
  const draft: ComposerDraft = {
    key, unconfirmed: [], returned: [], doubtful: before[3].length > 0,
    get text() { return text; },
    set text(next) {
      text = next;
      untouched = false;
      draft.save();
    },
    get attachments() { return attachments; },
    set attachments(next) {
      attachments = next;
      untouched = false;
      draft.save();
    },
    save: () => save(store, draft),
    reread() {
      const next = untouched ? wholeText(stored(draft.key)) : text;
      if (next === text) return false;
      text = next;
      untouched = !!text;
      return true;
    },
  };
  store.open.set(key, draft);
  return draft;
}

import type { ComposerAttachment } from './composer-attachments';
import { sessionKey } from './session-key';
import { readLoginId } from './session-ticket';

/** 输入框里的字和挂着的附件 */
export interface DraftLine {
  text: string;
  attachments: ComposerAttachment[];
}

/** 一个会话还没发出去的内容。终端面板直接改这个对象，改完就算存下了。 */
export interface ComposerDraft extends DraftLine {
  /** 发出去了却可能没送到的行，等着放回输入框（TerminalComposer.jsx） */
  returned: DraftLine[];
  /** 输入框挂着时，有行要放回就调它 */
  onReturned?: () => void;
  writtenAt?: number;
}

// 字另外存在浏览器里，刷新页面、手机系统把页面收掉之后还在；附件不存。桌面存在标签页自己的 sessionStorage 里，
// 手机的页面随时会被系统收掉，和打开的标签一样存 localStorage，一天作废。
const STORED = 'hare:drafts';
const PHONE_KEEPS_MS = 24 * 60 * 60 * 1000;
/** 每个会话最多存 100 KB（浏览器按 UTF-16 存） */
const MAX_LENGTH = 50 * 1024;

type StoredDraft = [key: string, text: string, at: number];

const onPhone = () => /\/m(\/|$)/.test(location.pathname);
const storage = () => onPhone() ? localStorage : sessionStorage;

/** 换了人登录就读不到上一个人的 */
function readStored(): StoredDraft[] {
  const [login, ...drafts] = JSON.parse(storage().getItem(STORED) ?? '[]');
  return login === readLoginId() ? drafts.filter(([, , at]: StoredDraft) => !onPhone() || Date.now() - at < PHONE_KEEPS_MS) : [];
}

function writeStored(drafts: StoredDraft[]) {
  try {
    storage().setItem(STORED, JSON.stringify([readLoginId(), ...drafts]));
  } catch {   // 存满了：照样能打字，只是刷新后没有了，也别留着一份过时的
    storage().removeItem(STORED);
  }
}

/** 退出登录：没写完的话不留给下一个人 */
export function clearStoredDrafts() {
  localStorage.removeItem(STORED);
  sessionStorage.removeItem(STORED);
}

/**
 * 每个会话一份草稿，由页面主体（Dashboard / MobileShell）持有：会话改名会换掉终端面板的 React key，
 * 面板整个重建，草稿放在面板里就跟着没了。
 */
export function createDraftStore() {
  const drafts = new Map<string, ComposerDraft>();
  const save = () => writeStored([...drafts].flatMap(([key, { text, writtenAt }]) =>
    text && text.length <= MAX_LENGTH ? [[key, text, writtenAt!]] : []));
  function add(key: string, text = '', writtenAt = 0) {
    const draft: ComposerDraft = {
      get text() { return text; },
      set text(next) {
        text = next;
        draft.writtenAt = Date.now();
        save();
      },
      writtenAt, attachments: [], returned: [],
    };
    drafts.set(key, draft);
    return draft;
  }
  for (const stored of readStored()) add(...stored);
  save();   // 过期的、别人的就此删掉
  return {
    of(machineId: string, sessionId: string): ComposerDraft {
      const key = sessionKey(machineId, sessionId);
      return drafts.get(key) ?? add(key);
    },
    /** 会话改名：同一个对象换个键，改名消息到面板重建之间敲的字也在里面 */
    rename(machineId: string, from: string, to: string) {
      const draft = drafts.get(sessionKey(machineId, from));
      if (!draft) return;
      drafts.delete(sessionKey(machineId, from));
      drafts.set(sessionKey(machineId, to), draft);
      save();
    },
    drop(machineId: string, sessionId: string) {
      drafts.delete(sessionKey(machineId, sessionId));
      save();
    },
  };
}
export type DraftStore = ReturnType<typeof createDraftStore>;

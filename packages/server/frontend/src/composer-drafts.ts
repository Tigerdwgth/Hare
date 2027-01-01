// 输入框里没发出去的字，浏览器里存着的那一份和页面主体用到的几件事。草稿本身在 composer-draft.ts，和终端一起加载。
//
// 刷新页面、手机系统把页面收掉之后还在；传完了的附件那时是字里的一段路径，没传完的没有。桌面存在标签页自己的 sessionStorage 里，手机的页面随时会被系统收掉，
// 和打开的标签一样存 localStorage，一天作废。手机上同一个浏览器开着两页时共用这一份，所以每次只改一个会话的，别的原样留着。
import type { ComposerDraft } from './composer-draft';
import { sessionKey } from './session-key';
import { readLoginId } from './session-ticket';

const STORED = 'hare:drafts';
const PHONE_KEEPS_MS = 24 * 60 * 60 * 1000;

/** sent：发出去了、还没得到确认的行 */
export type StoredDraft = [key: string, text: string, at: number, sent: string[]];

const onPhone = () => /\/m(\/|$)/.test(location.pathname);
const storage = () => onPhone() ? localStorage : sessionStorage;

/** 换了人登录就读不到上一个人的 */
export function readStored(): StoredDraft[] {
  const [login, ...drafts] = JSON.parse(storage().getItem(STORED) ?? '[]');
  return login === readLoginId() ? drafts.filter(([, , at]: StoredDraft) => !onPhone() || Date.now() - at < PHONE_KEEPS_MS) : [];
}

/** @returns false = 存满了，一份也没留：照样能打字、改名，只是别留着过时的 */
export function writeStored(drafts: StoredDraft[]) {
  try {
    storage().setItem(STORED, JSON.stringify([readLoginId(), ...drafts]));
    return true;
  } catch {
    storage().removeItem(STORED);
    return false;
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
  const open = new Map<string, ComposerDraft>();
  writeStored(readStored());   // 过期的、别人的就此删掉
  return {
    login: readLoginId(),
    /** 打开过的会话的草稿，用 composer-draft.ts 的 draftOf 取 */
    open,
    /** 会话改名：同一个对象换个键，改名消息到面板重建之间敲的字也在里面 */
    rename(machineId: string, from: string, to: string) {
      const [old, key] = [from, to].map(id => sessionKey(machineId, id));
      const stored = readStored();
      if (stored.some(([k]) => k === old)) writeStored(stored.filter(([k]) => k !== key).map(([k, ...rest]) => [k === old ? key : k, ...rest]));
      const draft = open.get(old);
      if (!draft) return;
      open.delete(old);
      open.set(key, draft);
      draft.key = key;
    },
    drop(machineId: string, sessionId: string) {
      const key = sessionKey(machineId, sessionId);
      open.delete(key);
      writeStored(readStored().filter(([k]) => k !== key));
    },
  };
}
export type DraftStore = ReturnType<typeof createDraftStore>;

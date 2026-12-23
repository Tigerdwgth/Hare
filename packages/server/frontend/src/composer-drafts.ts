import type { ComposerAttachment } from './composer-attachments';
import { sessionKey } from './session-key';

/** 一个会话还没发出去的内容：输入框里的字、挂着的附件。终端面板直接改这个对象，改完就算存下了。 */
export interface ComposerDraft {
  text: string;
  attachments: ComposerAttachment[];
}

/**
 * 每个会话一份草稿，由页面主体（Dashboard / MobileShell）持有：会话改名会换掉终端面板的 React key，
 * 面板整个重建，草稿放在面板里就跟着没了。
 */
export function createDraftStore() {
  const drafts = new Map<string, ComposerDraft>();
  return {
    of(machineId: string, sessionId: string): ComposerDraft {
      const key = sessionKey(machineId, sessionId);
      let draft = drafts.get(key);
      if (!draft) drafts.set(key, draft = { text: '', attachments: [] });
      return draft;
    },
    /** 会话改名：同一个对象换个键，改名消息到面板重建之间敲的字也在里面 */
    rename(machineId: string, from: string, to: string) {
      const draft = drafts.get(sessionKey(machineId, from));
      if (!draft) return;
      drafts.delete(sessionKey(machineId, from));
      drafts.set(sessionKey(machineId, to), draft);
    },
    drop(machineId: string, sessionId: string) {
      drafts.delete(sessionKey(machineId, sessionId));
    },
  };
}
export type DraftStore = ReturnType<typeof createDraftStore>;

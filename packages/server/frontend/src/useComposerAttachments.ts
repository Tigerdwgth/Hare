// 粘贴、拖入、选来的文件先在输入框上方挂成卡片给人检查，回车时路径连同文字一起发（composer-attachments.ts）。
// 桌面版和手机版的终端面板共用。
import { useEffect, useState, type RefObject } from 'react';
import {
  composeLineWithAttachments, newAttachment, readTextPreview, retryingAttachment, withUploadResult, type ComposerAttachment,
} from './composer-attachments';
import type { ComposerDraft } from './composer-draft';
import type { PlainMessageKey } from './i18n';
import { inferFileName } from './terminal-upload';
import type { UploadTransport } from './upload-transport';

export function useComposerAttachments({ draft, machineId, sessionId, uploadRef, composerRef }: {
  draft: ComposerDraft;
  machineId: string;
  sessionId: string;
  uploadRef: RefObject<UploadTransport | null>;
  composerRef: RefObject<{ notify(key: PlainMessageKey): void } | null>;
}) {
  const [attachments, show] = useState(draft.attachments);
  const [refused, setRefused] = useState(0);
  /** 记在草稿上：会话改名、面板重建之后还在 */
  const set = (change: (list: ComposerAttachment[]) => ComposerAttachment[]) => {
    draft.attachments = change(draft.attachments);
    show(draft.attachments);
  };
  // 卡片已被移除的话，回执到了也什么都不改
  const update = (id: string, change: (a: ComposerAttachment) => ComposerAttachment) => set(list => list.map(a => (a.id === id ? change(a) : a)));
  const upload = (a: ComposerAttachment) => uploadRef.current!.upload({
    file: a.file, name: a.name, machineId, sessionId,
    onResult: result => update(a.id, x => withUploadResult(x, result)),
  });
  function start(a: ComposerAttachment) {
    upload(a);
    // 文字预览只读开头，读不出来时上传那一路同样读不出来，卡片会标红，这里不用再报一次
    if (a.kind === 'text') readTextPreview(a.file).then(({ text, truncated }) => update(a.id, x => ({ ...x, text, textTruncated: truncated })), () => {});
  }
  // 会话改名时面板重建，上一个面板的上传通道连同等着的回执都作废了：没传完的在这里重新传。
  // 排在 useTerminalSession 之后调用，新的上传通道已经建好
  useEffect(() => {
    for (const a of draft.attachments) if (a.status === 'uploading') start(a);
  }, []);   // eslint-disable-line react-hooks/exhaustive-deps

  return {
    hasAttachments: attachments.length > 0,
    /**
     * 整批卡片在读文件**之前**一次登记成「上传中」：读一张大图要几百毫秒，原来读完才登记，
     * 这期间按回车会先把不带附件的正文发出去（2026-11-30 审查）。
     */
    attachFiles(files: File[]) {
      const added = files.map(file => newAttachment(file, inferFileName(file)));
      set(list => [...list, ...added]);
      added.forEach(start);
    },
    /** 给 TerminalComposer 的 */
    line: {
      /** 回车时要发的那一行 = 附件路径 + 框里的字；还有附件在传、有的没传上去，就先不发 */
      composeLine(text: string) {
        const line = composeLineWithAttachments(text, draft.attachments);
        if (line === null) {
          composerRef.current!.notify(draft.attachments.some(a => a.status === 'error') ? 'terminal.attachmentsFailed' : 'terminal.attachmentsUploadingHint');
          setRefused(n => n + 1);
        }
        return line;
      },
      onLineSent: () => set(() => []),
      onAttachmentsReturned: (back: ComposerAttachment[]) => set(list => [...back, ...list]),
    },
    /** 给 ComposerAttachments 的 */
    cards: {
      attachments,
      refused,
      onRemove: (id: string) => set(list => list.filter(a => a.id !== id)),
      /** 卡片上的「重试」（连接的问题才有）：同一个文件在当前连接上再传一次 */
      onRetry(id: string) {
        update(id, retryingAttachment);
        upload(draft.attachments.find(a => a.id === id)!);
      },
    },
  };
}

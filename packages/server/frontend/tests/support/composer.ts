import type { ComposerAttachment } from '../../src/composer-attachments';

/** 单独挂 TerminalComposer 时的附件那几样（平常来自 useComposerAttachments）：一个附件也没有 */
export const NO_ATTACHMENTS = {
  onFiles: (_files: File[]) => {}, composeLine: (text: string): string | null => text, onLineSent: () => {}, onAttachmentsReturned: (_back: ComposerAttachment[]) => {},
};

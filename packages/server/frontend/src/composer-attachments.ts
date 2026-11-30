// 输入框附件的纯逻辑：粘贴 / 拖进输入框的图片、文档先挂在输入框上方给人检查，
// 回车时才把它们在开发机上的路径连同文字一起发给程序（界面见 ComposerAttachments.tsx）。
//
// 为什么不像往终端里粘贴那样「传完立刻把路径敲进去」：输入框是「先拼好、再整条发」的语义，
// 路径直接进了终端，框里的字和它就对不上了，贴错了也撤不回来。

import { quotePath } from './terminal-upload';

/** image：出缩略图；text：预览里显示文字；file：只显示名字和大小 */
export type AttachmentKind = 'image' | 'text' | 'file';

/** uploading：在传；ready：开发机已落盘、path 可用；error：传失败，error 是原因 */
export type AttachmentStatus = 'uploading' | 'ready' | 'error';

/** 输入框上方的一张附件卡片（TerminalPanel 的 attachments 状态里的一项）。 */
export interface ComposerAttachment {
  /** 就是这次上传的 uploadId，开发机的 file_uploaded 回执靠它对上卡片 */
  id: string;
  name: string;
  /** 字节数 */
  size: number;
  kind: AttachmentKind;
  status: AttachmentStatus;
  /** kind 为 image 时：缩略图用的 data: URL（直接用上传的那份 base64） */
  previewUrl?: string;
  /** kind 为 text 时：预览里显示的开头内容 */
  text?: string;
  /** text 只是开头一部分 */
  textTruncated?: boolean;
  /** status 为 ready 时：开发机上的落盘路径 */
  path?: string;
  /** status 为 error 时：失败原因 */
  error?: string;
}

/** 能在预览里直接显示文字内容的扩展名（浏览器给这些文件的 type 经常是空的） */
const TEXT_EXT = /\.(txt|md|markdown|json|jsonl|ya?ml|toml|ini|cfg|conf|csv|tsv|log|xml|html?|css|jsx?|tsx?|mjs|cjs|py|rb|go|rs|java|kt|swift|c|h|cc|cpp|hpp|sh|bash|zsh|sql|tex|bib|diff|patch)$/i;

/** 文字预览最多解码这么多字节：只为检查「贴对了没有」，不是阅读器 */
export const TEXT_PREVIEW_MAX_BYTES = 64 * 1024;

/** 按浏览器给的 MIME 类型判断，类型为空时再看扩展名。 */
export function attachmentKind(file: Pick<File, 'type' | 'name'>): AttachmentKind {
  const { type } = file;
  if (type.startsWith('image/')) return 'image';
  if (type.startsWith('text/') || type === 'application/json' || TEXT_EXT.test(file.name)) return 'text';
  return 'file';
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** 上传用的那份 base64 直接解出文字预览的开头，不再读一遍文件 */
export function textPreviewFromBase64(data: string, maxBytes: number = TEXT_PREVIEW_MAX_BYTES): { text: string; truncated: boolean } {
  // 4 个 base64 字符 = 3 字节；截到 4 的整数倍，atob 才不会因为半截分组报错
  const head = data.slice(0, Math.ceil(maxBytes / 3) * 4);
  const bytes = Uint8Array.from(atob(head), c => c.charCodeAt(0));
  const text = new TextDecoder('utf-8').decode(bytes);
  return { text, truncated: head.length < data.length };
}

/**
 * 回车时真正要发的那一行：已传完附件的路径（加好引号）在前，输入框里的字在后。
 * 还有附件在传：返回 null，这次回车不发（路径还不知道，先发了字就对不上了）。
 * 传失败的附件不带路径，由界面上那张红色卡片告诉用户。
 */
export function composeLineWithAttachments(
  text: string,
  attachments: ReadonlyArray<Pick<ComposerAttachment, 'status' | 'path'>>,
): string | null {
  if (attachments.some(a => a.status === 'uploading')) return null;
  const paths = attachments.filter(a => a.status === 'ready').map(a => quotePath(a.path)).join(' ');
  if (!paths) return text;
  return text ? `${paths} ${text}` : paths;
}

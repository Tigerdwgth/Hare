// 输入框附件的纯逻辑：粘贴 / 拖进输入框的图片、文档先挂在输入框上方给人检查，
// 回车时才把它们在开发机上的路径连同文字一起发给程序（界面见 ComposerAttachments.tsx）。
//
// 为什么不像往终端里粘贴那样「传完立刻把路径敲进去」：输入框是「先拼好、再整条发」的语义，
// 路径直接进了终端，框里的字和它就对不上了，贴错了也撤不回来。

import { quotePath } from './terminal-upload';
import type { UploadResult } from './upload-transport';

/** image：出缩略图；text：预览里显示文字；file：只显示名字和大小 */
export type AttachmentKind = 'image' | 'text' | 'file';

/**
 * uploading：在读 / 在传（卡片一贴进来就是这个状态，读文件那几百毫秒里回车同样发不出去）；
 * ready：开发机已落盘、path 可用；error：传失败，error 是原因
 */
export type AttachmentStatus = 'uploading' | 'ready' | 'error';

/** 输入框上方的一张附件卡片（TerminalPanel 的 attachments 状态里的一项）。 */
export interface ComposerAttachment {
  /** 卡片自己的编号（和上传请求的 uploadId 无关：重试时卡片不变，请求换一个新的） */
  id: string;
  /**
   * 原文件。图片缩略图用它的对象 URL（ComposerAttachments 挂着时才建，卸下就释放），
   * 重试时原样再传一次。上传用的 base64 只在上传通道里过一下，不进状态 ——
   * 一张 20MB 的图编码后约 27MB，原来整份留在状态里当缩略图，多图、多个后台终端会一直累加。
   */
  file: File;
  name: string;
  /** 字节数 */
  size: number;
  kind: AttachmentKind;
  status: AttachmentStatus;
  /** kind 为 text 时：预览里显示的开头内容（读出来之前没有） */
  text?: string;
  /** text 只是开头一部分 */
  textTruncated?: boolean;
  /** status 为 ready 时：开发机上的落盘路径 */
  path?: string;
  /** status 为 error 时：失败原因 */
  error?: string;
  /** status 为 error 时：是连接的问题（没连上 / 回执前断了），卡片上给「重试」 */
  retryable?: boolean;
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

/** 文字预览：只读文件开头 maxBytes 字节（和上传各读各的，上传那份 base64 发完就不留了） */
export async function readTextPreview(file: Blob, maxBytes: number = TEXT_PREVIEW_MAX_BYTES): Promise<{ text: string; truncated: boolean }> {
  const bytes = new Uint8Array(await file.slice(0, maxBytes).arrayBuffer());
  return { text: new TextDecoder('utf-8').decode(bytes), truncated: file.size > maxBytes };
}

let nextAttachmentId = 0;

/** 刚贴进来的一张卡片：先登记成「上传中」，读文件、上传都在登记之后 */
export function newAttachment(file: File, name: string): ComposerAttachment {
  nextAttachmentId += 1;
  return { id: `att-${nextAttachmentId}`, file, name, size: file.size, kind: attachmentKind(file), status: 'uploading' };
}

/** 上传通道给的结局落到卡片上 */
export function withUploadResult(a: ComposerAttachment, result: UploadResult): ComposerAttachment {
  if (result.ok) return { ...a, status: 'ready', path: result.path, error: undefined, retryable: undefined };
  return { ...a, status: 'error', error: result.error, retryable: result.retryable };
}

/** 点「重试」：回到上传中，清掉上一次的失败原因 */
export function retryingAttachment(a: ComposerAttachment): ComposerAttachment {
  return { ...a, status: 'uploading', error: undefined, retryable: undefined };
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

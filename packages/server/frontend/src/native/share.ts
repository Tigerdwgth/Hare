// 从别的 app 分享进 Hare 的内容：先排队等用户挑会话（mobile/MobileShareSheet.tsx），挑好后交给那个会话的终端面板。
// 两头都可能晚到：分享常常把 app 冷启动起来，那时还没登录、会话列表也没有；挑中的会话终端可能还没打开。
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { sessionKey } from '../session-key';
import { MAX_UPLOAD_BYTES } from '../upload-transport';
import { nativeApp } from './app';
import type { AppToPage, Request, SessionRef, ShareItem } from './host';

export type Share = AppToPage['share'];
/** 要交给终端面板的：文字进输入框，文件走上传。都不带回车 */
export interface Delivery { text: string; files: File[] }

let offered: Share[] = [];
const deliveries = new Map<string, Delivery[]>();
const listeners = new Set<() => void>();
const changed = () => { for (const listener of [...listeners]) listener(); };
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** app 在页面说了 share.done 之前，每次 hello 之后都会再发一遍 */
export function offerShare(share: Share) {
  if (isOffered(share.id)) return;
  offered = [...offered, share];
  changed();
}

export const isOffered = (id: string) => offered.some(share => share.id === id);
/** 最早的那次分享 */
export const useOfferedShare = () => useSyncExternalStore(subscribe, () => offered[0]);

/** 交出去了，或者用户不要了：app 可以删掉它那份 */
export function finishShare(id: string) {
  offered = offered.filter(share => share.id !== id);
  changed();
  nativeApp!.tell('share.done', { id });
}

/** 终端的上传也只收这么大。大的不从 app 读过来 */
export const isTooLarge = (item: ShareItem) => item.size > MAX_UPLOAD_BYTES;

async function readItem(request: Request, id: string, index: number) {
  const parts: Uint8Array<ArrayBuffer>[] = [];
  for (let offset = 0, done = false; !done;) {
    const chunk = await request('share.read', { id, index, offset });
    const bytes = Uint8Array.from(atob(chunk.base64), c => c.charCodeAt(0));
    parts.push(bytes);
    offset += bytes.length;
    done = chunk.done;
  }
  return parts;
}

export async function readShare(request: Request, { id, items }: Share): Promise<Delivery> {
  const texts: string[] = [], files: File[] = [];
  for (const [index, item] of items.entries()) {
    if (isTooLarge(item)) continue;
    if (item.text !== undefined) texts.push(item.text);
    else if (item.kind === 'text') texts.push(await new Blob(await readItem(request, id, index)).text());
    else files.push(new File(await readItem(request, id, index), item.name, { type: item.mime }));
  }
  return { text: texts.join('\n'), files };
}

export function deliver({ machineId, sessionId }: SessionRef, delivery: Delivery) {
  const key = sessionKey(machineId, sessionId);
  deliveries.set(key, [...deliveries.get(key) ?? [], delivery]);
  changed();
}

/** 终端面板用：ready（显示着、连上了）之后把给这个会话的内容交给 take，每份一次 */
export function useDelivery(machineId: string, sessionId: string, ready: boolean, take: (delivery: Delivery) => void) {
  const key = sessionKey(machineId, sessionId);
  const waiting = useSyncExternalStore(subscribe, () => deliveries.get(key));
  const latest = useRef(take);
  useEffect(() => { latest.current = take; });
  useEffect(() => {
    if (!ready || !waiting || deliveries.get(key) !== waiting) return;
    deliveries.delete(key);
    changed();
    waiting.forEach(delivery => latest.current(delivery));
  }, [key, ready, waiting]);
}

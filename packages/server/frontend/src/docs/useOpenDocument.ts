import { useCallback, useEffect, useRef, useState } from 'react';
import { basename, parentDir } from '../path-utils';
import { grantEarly, peekDoc, prefetchDoc, type DocClient } from './doc-store';
import { displayPath } from './doc-paths';
import { useT } from '../i18n/react';
import type { Visit } from './doc-tabs';
import type { SiteSupport } from './site-preview';
import { useShow, type ShowSession } from './useSessionShow';

// 从清单、最近展示、文档里的链接打开一份内容。
// relay 要先认一下目标（show_open，顺带记进「最近展示」），正文是另一个请求：两个一起发，不一个等一个。
// 手里已经有这篇（看过、指针移上去时预读过）就立刻打开，show_open 在后台补。标签按开发机解析过的真实路径认，
// 旧版 daemon 不报真实路径时照旧等 show_open。

const MARKDOWN = /\.(md|markdown)$/i, HTML = /\.html?$/i;

export type Open = (target: string, hash?: string, search?: string, title?: string) => void;

export default function useOpenDocument({ machineId, sessionId }: ShowSession, { client, cwd, visible, sitePreview, onOpen }: {
  client: DocClient; cwd: string; visible: boolean; sitePreview: SiteSupport; onOpen: (visit: Visit) => void;
}) {
  const { open, acknowledge } = useShow()!, t = useT();
  const [pending, setPending] = useState<string | null>(null), [error, setError] = useState('');
  const latest = useRef(0);
  const direct = sitePreview.mode === 'site';
  // 调用方每次渲染都给新的 onOpen：放进 ref，openDocument 不跟着换，MarkdownDoc 不用重画
  const deliver = useRef(onOpen);
  useEffect(() => { deliver.current = onOpen; });
  // 还没打开就去看别的了：不再把人拽回来（它已经在「最近展示」里）
  useEffect(() => { if (!visible) latest.current++; }, [visible]);
  if (!visible && pending !== null) setPending(null);

  const openDocument: Open = useCallback((target, hash, search, title) => {
    const generation = ++latest.current, ref = { machineId, sessionId };
    const current = () => latest.current === generation;
    const shown = open(ref, target, title, hash, search);
    const failed = (err: Error) => setError(t('docs.openFailed', { path: displayPath(target, cwd), error: err.message }));
    setError('');
    const local = target.startsWith('/');
    const kept = local && MARKDOWN.test(target) ? peekDoc(client, machineId, target) : undefined;
    if (kept?.realPath) {
      setPending(null);
      deliver.current({ item: { target: kept.realPath, title: title || basename(target), kind: 'md', at: Date.now(), pinned: false }, hash, search });
      shown.then(({ presentationId }) => { if (presentationId) acknowledge(ref, presentationId, true); }, failed);
      return;
    }
    if (local && MARKDOWN.test(target)) prefetchDoc(client, machineId, target, { sessionId, includeProjectRoot: true });
    if (local && HTML.test(target) && direct) grantEarly(client, machineId, { path: target, cwd: parentDir(target), sessionId, annotated: false });
    setPending(target);
    shown.then(visit => { if (current()) { setPending(null); deliver.current(visit); } },
      (err: Error) => { if (current()) { setPending(null); failed(err); } });
  }, [open, acknowledge, client, cwd, machineId, sessionId, direct, t]);
  return { openDocument, pending, error, setError };
}

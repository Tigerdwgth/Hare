import { createContext, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useT } from '../i18n/react';
import { describeServerMessage } from '../i18n/server-errors';
import { useTheme } from '../theme';
import ErrorText from '../ErrorText';
import SessionHarnessBadge from '../SessionHarnessBadge';
import { KEEP_FOCUS } from '../mobile/key-press';
import { sessionKey } from '../session-key';
import { distinctSessionTitles, sessionAddress } from '../session-list-utils';
import { parseWsMessage } from '../ws-message';
import { quoteOf, quoteRanges, type TextQuote } from '../../../annotation-dom.mts';
import type { DocSession } from './FolderDocsProvider';
import { FramePage, outlineFrom, placeFrom, type PageOutline, type PagePlace } from './frame-page';
import './annotations.css';

interface Comment {
  id: string;
  text: string;
  createdAt: number;
  author: { kind: 'human' | 'agent'; name: string; username: string; agent: string };
}
interface Thread {
  id: string;
  quote: TextQuote;
  resolved: boolean;
  comments: Comment[];
}
type AnnotationResult = { ok: true } | { threads: Thread[]; username: string };
type Request = (fields: Record<string, unknown>) => Promise<AnnotationResult>;
/** 同一篇文档可能开在两个面板里，relay 那边每条连接只记一份订阅：最后一个视图走了才退订。 */
const viewers = new WeakMap<WebSocket, Map<string, number>>();
function viewDocument(ws: WebSocket, machineId: string, path: string) {
  let counts = viewers.get(ws);
  if (!counts) viewers.set(ws, (counts = new Map()));
  const key = JSON.stringify([machineId, path]);
  counts.set(key, (counts.get(key) ?? 0) + 1);
  return () => {
    const left = counts.get(key)! - 1;
    counts.set(key, left);
    if (!left && ws.readyState === WebSocket.OPEN)
      ws.send(JSON.stringify({ type: 'doc_annotation', action: 'unsubscribe', requestId: 'leave', machineId, path }));
  };
}
/** 高亮是整页共用的一份，开着的每篇文档各有自己的批注：合起来画，关掉一篇只去掉它的。 */
const highlighted = new Map<object, Range[]>();
function highlight(panel: object, ranges: Range[] | null) {
  if (ranges) highlighted.set(panel, ranges);
  else highlighted.delete(panel);
  if (globalThis.CSS?.highlights) CSS.highlights.set('hare-annotations', new Highlight(...[...highlighted.values()].flat()));
}
export const AnnotationRefresh = createContext<(() => void) | null>(null);

function ThreadCard({
  thread,
  missing,
  username,
  sessions,
  request,
  locate,
}: {
  thread: Thread;
  missing: boolean;
  username: string;
  sessions: DocSession[];
  request: Request;
  locate: () => void;
}) {
  const t = useT();
  const [draft, setDraft] = useState(''),
    // 正在改的那条留言。和没发出去的回复分开放：改完或取消，回复还在
    [edit, setEdit] = useState<{ id: string; text: string } | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [assigned, setAssigned] = useState(false);
  const [target, setTarget] = useState('');
  const text = edit ? edit.text : draft;
  const draftVersion = useRef(0);
  const names = useMemo(() => distinctSessionTitles(sessions, true), [sessions]);
  const key = (s: DocSession) => JSON.stringify([s.machineId, s.sessionId]);
  const chosen = sessions.find((s) => key(s) === target) || sessions[0];
  async function apply(fields: Record<string, unknown>) {
    const submitted = draftVersion.current;
    setBusy(true);
    setError('');
    try {
      await request({ ...fields, threadId: thread.id });
      if (submitted === draftVersion.current) {
        if (fields.action === 'edit') setEdit(null);
        if (fields.action === 'reply') setDraft('');
      }
      if (fields.action === 'assign') setAssigned(true);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <article data-thread={thread.id} tabIndex={-1}>
      <button className="quote-link" onClick={locate} disabled={missing}>
        “{thread.quote.exact}”
      </button>
      {missing && <small>{t('project.changed')}</small>}
      {thread.resolved && <small>{t('project.resolved')}</small>}
      {thread.comments.map((c) => (
        <div key={c.id} className="annotation-comment">
          <strong>{c.author.name}</strong>
          {c.author.kind === 'agent' && <SessionHarnessBadge session={{ agent: c.author.agent }} />}{' '}
          <time>{new Date(c.createdAt).toLocaleString()}</time>
          <p>{c.text}</p>
          {c.author.kind === 'human' && c.author.username === username && (
            <>
              <button
                disabled={busy}
                onClick={() => {
                  setEdit({ id: c.id, text: c.text });
                }}
              >
                {t('project.editComment')}
              </button>
              <button disabled={busy} onClick={() => void apply({ action: 'delete', commentId: c.id })}>
                {t('project.delete')}
              </button>
            </>
          )}
        </div>
      ))}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void apply(edit ? { action: 'edit', commentId: edit.id, text } : { action: 'reply', text });
        }}
      >
        <textarea
          aria-label={t(edit ? 'project.editComment' : 'project.reply')}
          placeholder={t(edit ? 'project.editComment' : 'project.reply')}
          value={text}
          onChange={(e) => {
            draftVersion.current++;
            if (edit) setEdit({ ...edit, text: e.target.value });
            else setDraft(e.target.value);
          }}
        />
        <button disabled={busy || !text.trim()}>{t(edit ? 'common.save' : 'project.reply')}</button>
        {edit && (
          <button
            type="button"
            onClick={() => {
              draftVersion.current++;
              setEdit(null);
            }}
          >
            {t('common.cancel')}
          </button>
        )}
      </form>
      <button disabled={busy} onClick={() => void apply({ action: 'resolve', resolved: !thread.resolved })}>
        {t(thread.resolved ? 'project.reopen' : 'project.resolve')}
      </button>
      <select
        aria-label={t('project.agentSession')}
        value={chosen ? key(chosen) : ''}
        onChange={(e) => {
          setTarget(e.target.value);
          setAssigned(false);
        }}
      >
        {sessions.map((s) => (
          <option key={key(s)} value={key(s)} title={sessionAddress(s)}>
            {names.get(sessionKey(s.machineId, s.sessionId))} · {s.agent}
          </option>
        ))}
      </select>
      <button
        disabled={busy || !chosen}
        onClick={() =>
          void apply({ action: 'assign', target: { machineId: chosen.machineId, sessionId: chosen.sessionId } })
        }
      >
        {t('project.assign')}
      </button>
      {assigned && <small role="status">{t('project.assigned')}</small>}
      {error && <ErrorText>{error}</ErrorText>}
    </article>
  );
}

export function AnnotationPanel({
  ws,
  machineId,
  online,
  path,
  folderId,
  sessions,
  quiet,
  children,
}: {
  ws: WebSocket | null;
  machineId: string;
  /** 开发机连着，并且报过它支持批注 */
  online: boolean;
  path: string;
  folderId: string | null;
  sessions: DocSession[];
  /** 一条批注都没有时不留批注栏：选中文字才出现「批注」 */
  quiet?: boolean;
  children: ReactNode;
}) {
  const t = useT(),
    theme = useTheme(),
    view = useRef<HTMLDivElement>(null),
    list = useRef<HTMLElement>(null);
  const [threads, setThreads] = useState<Thread[]>([]),
    [username, setUsername] = useState(''),
    [subscriptionError, setSubscriptionError] = useState(''),
    // 看得到这篇、但批注不对这个人开放：不显示批注栏，正文照常看。已经有批注或正在写的不收走
    [forbidden, setForbidden] = useState(false),
    [subscribeAttempt, setSubscribeAttempt] = useState(0),
    [error, setError] = useState(''),
    [missing, setMissing] = useState<string[]>([]);
  // 选中了什么：HTML 页面里的由 iframe 报上来；正文里的只记下选区，点「批注」时才算原文 —— 长文里每动一下都算一遍会卡住
  const [quote, setQuote] = useState<TextQuote | 'selection' | null>(null),
    [composing, setComposing] = useState<TextQuote | null>(null),
    [draft, setDraft] = useState(''),
    [busy, setBusy] = useState(false);
  const selected = useRef<Range | null>(null);
  const ranges = useRef(new Map<string, Range>()),
    pending = useRef(new Map<string, { resolve: (v: AnnotationResult) => void; reject: (e: Error) => void }>());
  const draftVersion = useRef(0);
  // The threads there were when a new one was sent. It may arrive before or after its receipt
  const beforeAdding = useRef<Thread[] | null>(null);
  useEffect(() => {
    if (composing) return;
    const added = beforeAdding.current && threads.find(thread => !beforeAdding.current!.some(old => old.id === thread.id) && thread.comments[0].author.username === username);
    if (!added) return;
    beforeAdding.current = null;
    const card = list.current!.querySelector<HTMLElement>(`[data-thread="${added.id}"]`)!;
    card.focus({ preventScroll: true });
    list.current!.scrollTop = card.offsetTop - list.current!.offsetTop;
  }, [threads, composing, username]);
  const request: Request = useCallback(
    (fields) =>
      new Promise((resolve, reject) => {
        if (!ws || ws.readyState !== WebSocket.OPEN) {
          reject(new Error(t('docs.disconnected')));
          return;
        }
        const requestId = crypto.getRandomValues(new Uint32Array(4)).join('-');
        pending.current.set(requestId, { resolve, reject });
        ws.send(JSON.stringify({ type: 'doc_annotation', requestId, machineId, path, ...fields }));
      }),
    [ws, machineId, path, t],
  );
  useEffect(() => {
    if (!ws) return;
    function message(e: MessageEvent) {
      const msg = parseWsMessage(e);
      if (!msg) return;
      if (msg.type === 'doc_annotations' && msg.machineId === machineId && msg.path === path) setThreads(msg.threads);
      if (msg.type === 'doc_annotation_result') {
        const p = pending.current.get(msg.requestId);
        if (!p) return;
        pending.current.delete(msg.requestId);
        if (msg.error) p.reject(Object.assign(new Error(describeServerMessage(msg)), { code: msg.code }));
        else p.resolve(msg);
      }
    }
    function close() {
      for (const p of pending.current.values()) p.reject(new Error(t('docs.disconnected')));
      pending.current.clear();
    }
    ws.addEventListener('message', message);
    ws.addEventListener('close', close);
    return () => {
      ws.removeEventListener('message', message);
      ws.removeEventListener('close', close);
      close();
    };
  }, [ws, machineId, path, t]);
  useEffect(() => (ws ? viewDocument(ws, machineId, path) : undefined), [ws, machineId, path]);
  useEffect(() => {
    if (!ws) return;
    let active = true;
    function subscribe() {
      request({ action: 'subscribe' }).then(
        (r) => {
          if (active && 'threads' in r) {
            setThreads(r.threads);
            setUsername(r.username);
            setSubscriptionError('');
            setForbidden(false);
          }
        },
        (e) => {
          if (!active) return;
          setSubscriptionError(e.message);
          setForbidden(e.code === 'annotation_forbidden');
        },
      );
    }
    // 手机版重连时，换过来的是还在握手的连接：连上了再订阅
    if (ws.readyState === WebSocket.CONNECTING) ws.addEventListener('open', subscribe, { once: true });
    else subscribe();
    return () => {
      active = false;
      ws.removeEventListener('open', subscribe);
    };
  }, [ws, request, subscribeAttempt]);
  // 机器回来（relay 重启后要重新订阅；它不在的时候订阅会失败）
  const wasOnline = useRef(online);
  useEffect(() => {
    if (online && !wasOnline.current) setSubscribeAttempt((n) => n + 1);
    wasOnline.current = online;
  }, [online]);
  function focusThread(id: string) {
    const card = Array.from(list.current?.querySelectorAll<HTMLElement>('[data-thread]') ?? []).find(
      (n) => n.dataset.thread === id,
    );
    if (card) {
      card.focus();
      card.scrollIntoView({ block: 'nearest' });
    }
  }
  const framePort = useRef<MessagePort | null>(null);
  // 页面自己报的标题、目录和看到的位置：文件变了重新载入时回到原处
  const [page, setPage] = useState<PageOutline | null>(null), place = useRef<{ of: string; place: PagePlace } | null>(null);
  /** iframe 里正开着这篇文档，不是从它点进去的别的页：批注只对这一篇 */
  const ownPage = useRef(true);
  const framePage = useMemo(() => ({ page, goTo: (heading: number) => framePort.current?.postMessage({ type: 'heading', index: heading }) }), [page]);
  const threadsRef = useRef(threads);
  threadsRef.current = threads;
  const postFrame = (fields: object) => framePort.current?.postMessage(fields);
  const updateMissing = useCallback((next: string[]) => {
    setMissing((prev) => (prev.length === next.length && prev.every((id, i) => id === next[i]) ? prev : next));
  }, []);
  const paint = useCallback(() => {
    const body = view.current?.querySelector('.md-body');
    if (!body) return;
    const found = new Map<string, Range>(),
      absent: string[] = [],
      threads = threadsRef.current;
    quoteRanges(body, threads.map((thread) => thread.quote)).forEach((r, i) => {
      if (r) found.set(threads[i].id, r);
      else absent.push(threads[i].id);
    });
    ranges.current = found;
    updateMissing(absent);
    highlight(pending, [...found.values()]);
  }, [updateMissing]);
  const sendAnchors = useCallback(() => {
    if (!ownPage.current) return;
    postFrame({ type: 'threads', threads: threadsRef.current.map(({ id, quote }) => ({ id, quote })) });
  }, []);
  useEffect(() => {
    const node = view.current;
    if (!node) return;
    const container: HTMLDivElement = node;
    // 长文是一段一段画出来的：连着的几次改动只重新定位一遍
    let repaint: ReturnType<typeof setTimeout> | undefined;
    const observer = new MutationObserver(() => {
      if (!threadsRef.current.length) return;
      clearTimeout(repaint);
      repaint = setTimeout(paint, 50);
    });
    observer.observe(container, { childList: true, subtree: true, characterData: true });
    function frame(e: MessageEvent) {
      // 自动刷新时新旧两个 iframe 会并存一会儿（SiteFrame）：认发消息来的那个
      const iframe = Array.from(container.querySelectorAll('iframe')).find((frame) => frame.contentWindow === e.source);
      if (
        !iframe ||
        e.origin !== 'null' ||
        e.data?.source !== 'hare-annotations' ||
        !e.ports[0]
      )
        return;
      const { document: shown } = e.data, single = iframe.hasAttribute('srcdoc');
      const own = shown === (single ? iframe.dataset.annotationId : iframe.dataset.entry);
      if (typeof shown !== 'string' || (single && !own)) return;
      ownPage.current = own;
      setQuote(null);
      const of = shown.replace(/^\/preview\/[^/]+\//, '');   // the same page after its grant was renewed
      framePort.current?.close();
      const port = e.ports[0];
      framePort.current = port;
      port.onmessage = ({ data: d }) => {
        if (!d || typeof d !== 'object') return;
        if (d.type === 'located' && Array.isArray(d.missing))
          updateMissing(d.missing.filter((id: unknown): id is string => typeof id === 'string'));
        if (d.type === 'page') setPage(outlineFrom(d));
        if (d.type === 'scroll') { const at = placeFrom(d); if (at) place.current = { of, place: at }; }
        if (!own) return;
        if (d.type === 'focus' && typeof d.id === 'string') focusThread(d.id);
        if (d.type === 'selection') {
          const q = d.quote;
          if (q === null) setQuote(null);
          else if (
            q &&
            typeof q.exact === 'string' &&
            q.exact.trim() &&
            typeof q.prefix === 'string' &&
            typeof q.suffix === 'string' &&
            Number.isSafeInteger(q.start)
          )
            setQuote(q);
        }
      };
      sendAnchors();
      if (place.current?.of === of) postFrame({ type: 'restore', place: place.current.place });
    }
    function selection() {
      const body = container.querySelector('.md-body');
      if (!body) return;
      const current = document.getSelection();
      const range = current?.rangeCount && !current.isCollapsed ? current.getRangeAt(0) : null;
      const inside = range && body.contains(range.startContainer) && body.contains(range.endContainer) && range.toString().trim();
      selected.current = inside ? range.cloneRange() : null;
      setQuote(inside ? 'selection' : null);
    }
    function click(e: MouseEvent) {
      for (const [id, r] of ranges.current)
        if (
          Array.from(r.getClientRects()).some(
            (b) => e.clientX >= b.left && e.clientX <= b.right && e.clientY >= b.top && e.clientY <= b.bottom,
          )
        ) {
          focusThread(id);
          // 点的是标着评论的字，底下的流程图就不再放大（Enlarged.tsx）。链接、折叠块照常
          if (!(e.target as Element).closest('a, summary')) e.preventDefault();
          break;
        }
    }
    document.addEventListener('selectionchange', selection);
    container.addEventListener('click', click, true);
    window.addEventListener('message', frame);
    return () => {
      observer.disconnect();
      clearTimeout(repaint);
      document.removeEventListener('selectionchange', selection);
      container.removeEventListener('click', click, true);
      window.removeEventListener('message', frame);
      framePort.current?.close();
      framePort.current = null;
      highlight(pending, null);
    };
  }, [paint, sendAnchors, updateMissing]);
  useEffect(() => {
    paint();
    sendAnchors();
  }, [threads, paint, sendAnchors]);
  const agents = sessions
    .filter((s) => ['claude', 'codex', 'opencode'].includes(String(s.agent)))
    .sort(
      (a, b) =>
        Number(b.folderId === folderId) - Number(a.folderId === folderId) ||
        new Date(b.mtime || 0).getTime() - new Date(a.mtime || 0).getTime(),
    );
  const closed = (forbidden || quiet) && !composing && !threads.length;
  return (
    <div
      className="annotated-document"
      style={
        {
          '--annotation-border': theme.border,
          '--annotation-bg': theme.bgPanel,
          '--annotation-accent': theme.accent,
        } as React.CSSProperties
      }
    >
      <div className="annotation-body" ref={view}>
        <AnnotationRefresh.Provider value={subscriptionError ? () => setSubscribeAttempt(n => n + 1) : null}>
          <FramePage.Provider value={framePage}>{children}</FramePage.Provider>
        </AnnotationRefresh.Provider>
      </div>
      {quote && !composing && !(closed && subscriptionError) && (
        <button
          className="annotation-float"
          {...KEEP_FOCUS}
          onClick={() => {
            const chosen = quote === 'selection' ? quoteOf(view.current!.querySelector('.md-body')!, selected.current!) : quote;
            setQuote(null);
            if (!chosen) return;
            draftVersion.current++;
            setComposing(chosen);
            setDraft('');
          }}
        >
          {t('project.annotate')}
        </button>
      )}
      {!closed && <aside className="annotation-list" ref={list}>
        <b>{t('project.annotations')}</b>
        {subscriptionError && <ErrorText>{subscriptionError}</ErrorText>}
        {error && <ErrorText>{error}</ErrorText>}
        {composing && (
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              const submitted = draftVersion.current;
              setBusy(true);
              beforeAdding.current = threads;
              try {
                await request({ action: 'create', quote: composing, text: draft });
                if (submitted === draftVersion.current) {
                  setComposing(null);
                  setDraft('');
                  setQuote(null);
                }
                setError('');
              } catch (e) {
                beforeAdding.current = null;
                setError((e as Error).message);
              } finally {
                setBusy(false);
              }
            }}
          >
            <blockquote>{composing.exact}</blockquote>
            <textarea
              autoFocus
              aria-label={t('project.annotate')}
              value={draft}
              onChange={(e) => { draftVersion.current++; setDraft(e.target.value); }}
            />
            <button disabled={busy || !draft.trim()}>{t('project.add')}</button>
            <button type="button" onClick={() => setComposing(null)}>
              {t('common.cancel')}
            </button>
          </form>
        )}
        {threads.map((thread) => (
          <ThreadCard
            key={thread.id}
            thread={thread}
            missing={missing.includes(thread.id)}
            sessions={agents}
            username={username}
            request={request}
            locate={() => {
              const r = ranges.current.get(thread.id);
              if (r && !r.collapsed && r.startContainer.isConnected) r.startContainer.parentElement?.scrollIntoView({ block: 'center' });
              else postFrame({ type: 'focus', id: thread.id });
            }}
          />
        ))}
      </aside>}
    </div>
  );
}

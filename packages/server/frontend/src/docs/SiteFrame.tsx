import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { useTheme } from '../theme';
import { useT } from '../i18n/react';
import { SITE_SANDBOX, docRequestFrom, pageUrl } from './site-preview';
import { grantSite, siteChanges, type DocClient, type Grant } from './doc-store';
import { DocError, DocProgress } from './DocFeedback';

// 直接浏览 HTML 看板（docs/project-docs.md 第 11 节）：iframe 指向 relay 上的真实地址 /preview/<凭据>/<路径>，
// 页面里的相对资源、fetch 数据、模块脚本、页间跳转、锚点都由浏览器照常处理，不再内联、不再注入脚本。
//
// 这里管四件事：
//   · 申请预览凭据（开发机定项目根）；快到期、过期、被作废时换一张新的并重新载入；
//   · 自动刷新：定时问 relay「这张凭据取过的文件里哪些变了」（含页面脚本 fetch 的数据文件），变了就重新载入
//     iframe 里当前那一页（relay 记得它，页间跳转之后也不会被拽回入口页）；
//     新的一页在旧的下面加载，好了才换上，中间不闪白；
//   · 页面里指向 markdown 的链接：relay 给的中转页会请父页面打开那一篇，这里只认这个 iframe 发来的、项目根里的 markdown；
//   · 把「在新标签页打开」用的地址报给外面（DocViewer 的标题栏）。

const CHECK_INTERVAL_MS = 3000;     // 隔多久问一次「变了没有」（与 markdown 正文的刷新同一节奏）
const RENEW_BEFORE_MS = 60_000;     // 凭据还剩这么久就换新的
const SETTLE_MS = 60;
const SWAP_LIMIT_MS = 5000;         // 新的一页最多等这么久就换上（有的页面一直有请求挂着，不会触发 load）

interface Props {
  annotated?: boolean;
  bridged?: boolean;       // 每一页都报目录和位置；页间跳转照旧留在 iframe 里
  client: DocClient;
  machineId: string;
  path: string;            // html 在开发机上的绝对路径
  hash?: string;           // 打开后滚到哪个锚点（交给浏览器）
  search?: string;
  cwd?: string;            // 会话所在目录：开发机按它定项目根（不在那个项目里就按文件所在目录）
  sessionId?: string;      // 从会话打开时带上，relay 按会话归属校验
  visible: boolean;        // 看不见时不轮询
  online: boolean;         // 开发机连着。不在时页面留着不动：这时重新载入只会换来一页报错
  reloadSeq: number;       // 每次「刷新」按钮加一
  onOpenDoc: (path: string, hash: string, search?: string) => void;
  onUpdated: () => void;
  onRefreshError: (message: string | null) => void;
  onUrl: (url: string | null) => void;
}

function SiteFrame({ annotated, bridged, client, machineId, path, hash = '', search = '', cwd, sessionId, visible, online, reloadSeq, onOpenDoc, onUpdated, onRefreshError, onUrl }: Props) {
  const T = useTheme();
  const t = useT();
  const [grant, setGrant] = useState<Grant | null>(null);
  const [grantAttempt, setGrantAttempt] = useState(0);
  const [error, setError] = useState<string | null>(null);
  // 每次加一就重新挂一个 iframe（= 重新载入）。page 是要载入的那一页（null = 入口页 + 锚点）
  const [load, setLoad] = useState<{ seq: number, page: string | null }>({ seq: 0, page: null });
  // 摆着的 iframe：平时一个；重新载入时旧的盖在上面，新的加载好就撤掉旧的
  const [frames, setFrames] = useState<{ seq: number, src: string, entry: string }[]>([]);
  const frameRefs = useRef(new Map<number, HTMLIFrameElement>());
  const grantRef = useRef<Grant | null>(null);
  const pageRef = useRef<string | null>(null);   // relay 报的、iframe 里最近在看的那一页
  const handledReloadRef = useRef(reloadSeq);

  // 连接断开重连会换一个 client：凭据照样有效，页面留着不动，之后的请求走新连接
  const clientRef = useRef(client);
  const reconnected = useRef(false);
  const waiting = useRef(false);   // 还没拿到凭据：连上之后要接着申请
  useEffect(() => {
    if (clientRef.current === client) return;
    clientRef.current = client;
    reconnected.current = true;
    if (waiting.current) setGrantAttempt(n => n + 1);
  }, [client]);
  const wasOnline = useRef(online);
  useEffect(() => {
    if (online && !wasOnline.current && waiting.current) setGrantAttempt(n => n + 1);
    wasOnline.current = online;
  }, [online]);
  const request = useCallback(() => grantSite(clientRef.current, machineId, { path, cwd, sessionId, annotated, bridged }), [machineId, path, cwd, sessionId, annotated, bridged]);

  /** 换一张新凭据并重新载入（页面停在哪一页就载入哪一页）。失败时旧页面留着，标题栏提示。 */
  const renew = useCallback(async () => {
    try {
      const g = await request();
      grantRef.current = g;
      setGrant(g);
      setLoad(l => ({ seq: l.seq + 1, page: pageRef.current }));
      onRefreshError(null);
    } catch (e) {
      onRefreshError((e as Error).message);
    }
  }, [request, onRefreshError]);

  // 打开（或换了一篇）：申请凭据
  useEffect(() => {
    let cancelled = false;
    grantRef.current = null;
    pageRef.current = null;
    waiting.current = true;
    setGrant(null);
    setFrames([]);
    setError(null);
    request().then(
      (g) => {
        if (cancelled) return;
        waiting.current = false;
        grantRef.current = g;
        setGrant(g);
        setLoad(l => ({ seq: l.seq + 1, page: null }));
      },
      (e: Error) => { if (!cancelled) setError(e.message); },
    );
    return () => { cancelled = true; };
  }, [request, grantAttempt]);

  // 标题栏的「刷新」：重新载入当前那一页（凭据快到期就顺手换一张）。开发机不在时点的，等它回来再做
  useEffect(() => {
    if (!online || handledReloadRef.current === reloadSeq) return;
    handledReloadRef.current = reloadSeq;
    const g = grantRef.current;
    if (!g) setGrantAttempt(n => n + 1);
    else if (g.expiresAt - Date.now() < RENEW_BEFORE_MS) renew();
    else setLoad(l => ({ seq: l.seq + 1, page: pageRef.current }));
  }, [reloadSeq, renew, online]);

  // 自动刷新与续期：面板看得见、标签页在前台时才问
  useEffect(() => {
    if (!visible || !online || !grant) return undefined;
    let cancelled = false;
    let busy = false;
    const tick = async () => {
      if (busy || document.visibilityState !== 'visible') return;
      const g = grantRef.current;
      if (!g) return;
      busy = true;
      try {
        if (g.expiresAt - Date.now() < RENEW_BEFORE_MS) { await renew(); return; }
        const r = await siteChanges(client, machineId, g.token);
        if (cancelled || grantRef.current !== g) return;
        if (r.code) { await renew(); return; }   // 凭据过期 / 被作废（改了密码之后重新登录过）
        onRefreshError(null);
        const forgotten = r.tracked === 0 && reconnected.current;
        reconnected.current = false;
        // relay 重启过，不记得这张凭据取过哪些文件：重新载入一次，之后的变化才发现得了
        if (forgotten) setLoad(l => ({ seq: l.seq + 1, page: pageRef.current }));
        else if (r.page !== undefined) pageRef.current = r.page;
        if (r.changed?.length) {
          setLoad(l => ({ seq: l.seq + 1, page: pageRef.current }));
          onUpdated();
        }
      } catch (e) {
        if (!cancelled) onRefreshError((e as Error).message);
      } finally {
        busy = false;
      }
    };
    const timer = setInterval(tick, CHECK_INTERVAL_MS);
    return () => { cancelled = true; clearInterval(timer); };
  }, [client, machineId, visible, online, grant, renew, onUpdated, onRefreshError]);

  // 页面里点了指向 markdown 的链接：relay 的中转页请父页面打开。只认这个 iframe 发来的
  useEffect(() => {
    function onMessage(e: MessageEvent) {
      const g = grantRef.current;
      if (!g || ![...frameRefs.current.values()].some(frame => frame.contentWindow === e.source)) return;
      const doc = docRequestFrom(e.data, g.root, annotated);
      if (doc) onOpenDoc(doc.path, doc.hash, doc.search);
    }
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [onOpenDoc, annotated]);

  let src: string | null = null, page = '';
  if (grant) {
    const entry = new URL(grant.url, window.location.href);
    page = entry.pathname;
    entry.search = search;
    entry.hash = hash ? encodeURIComponent(hash) : '';
    src = load.page && !annotated ? pageUrl(grant.base, load.page) : entry.pathname + entry.search + entry.hash;
  }
  const newest = frames.at(-1);
  if (src && (newest?.seq !== load.seq || newest.src !== src)) {
    // 只换了锚点或查询串：同一个 iframe 里跳过去；重新载入：在后面加一个，还没载好就又变了的那个直接换掉
    setFrames(newest?.seq === load.seq ? [...frames.slice(0, -1), { ...newest, src }] : [...frames.slice(0, 1), { seq: load.seq, src, entry: page }]);
  }
  const [loaded, setLoaded] = useState<number | null>(null);
  /** 新的载好了，换上它。按键归旧的那一页时也跟着过去，不然掉到外面的页面上 */
  const show = useCallback((seq: number) => {
    const focused = document.activeElement, next = frameRefs.current.get(seq);
    if (focused !== next && [...frameRefs.current.values()].some(frame => frame === focused)) next?.focus();
    setFrames(all => (all.length > 1 && all.at(-1)!.seq === seq ? all.slice(-1) : all));
  }, []);
  const swapping = frames.length > 1 ? newest!.seq : null;
  useEffect(() => {
    if (swapping === null) return undefined;
    const timer = setTimeout(() => show(swapping), SWAP_LIMIT_MS);
    return () => clearTimeout(timer);
  }, [swapping, show]);
  useEffect(() => {
    onUrl(src);
    return () => onUrl(null);
  }, [src, onUrl]);

  if (error) return <DocError onRetry={() => setGrantAttempt(n => n + 1)}>{t('docs.previewFailed', { error })}</DocError>;
  if (!frames.length) {
    return <div style={{ padding: '1.5rem 2rem', color: T.textMuted, fontSize: '0.8rem' }}>{t('docs.preparingPage')}</div>;
  }
  return (
    <div style={{ position: 'relative', isolation: 'isolate', flex: 1, minHeight: 0 }}>
      <DocProgress busy={loaded !== newest!.seq} />
      {frames.map(({ seq, src: address, entry }, i) => (
        <iframe
          key={seq}
          ref={el => { if (el) frameRefs.current.set(seq, el); else frameRefs.current.delete(seq); }}
          data-site-frame={i === frames.length - 1 ? '' : undefined}
          data-entry={entry}
          title={path}
          src={address}
          sandbox={SITE_SANDBOX}
          referrerPolicy="no-referrer"
          // 换上之前先让它滚回正在看的地方（AnnotationPanel）
          onLoad={() => { setLoaded(seq); setTimeout(() => show(seq), SETTLE_MS); }}
          aria-hidden={i > 0 || undefined}
          // 没写背景色的 HTML 默认是白底黑字，夜间主题下也得给它白底，否则黑字落在深色面板上看不见
          style={{ position: 'absolute', inset: 0, zIndex: -i, width: '100%', height: '100%', border: 'none', background: '#fff' }}
        />
      ))}
    </div>
  );
}

export default memo(SiteFrame);

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { useBackLayer } from './back-stack';
import { formatSize } from './composer-attachments';
import type { AttachmentStatus, ComposerAttachment } from './composer-attachments';
import type { PlainMessageKey } from './i18n';
import { useT } from './i18n/react';
import { KEEP_FOCUS } from './mobile/key-press';
import { FULL_VIEWPORT_HEIGHT } from './mobile-layout-config';
import { useTheme } from './theme';
import { Icon } from './icons';

// 输入框上方的附件条：粘贴 / 拖进输入框的图片与文档，发送前在这里检查。
//
// 图片出缩略图，点开看原图；文本类文档点开看开头的内容；其它文件只有名字和大小。
// 每张卡片右上角 ✕ 移除（已经传到开发机的文件留在那边的上传目录里，只是这次不发它的路径）。
// 因为连接的问题没传上去的（没连上 / 开发机不在线 / 回执前断了）卡片上有「重试」。
//
// 图片的缩略图和大图都用原 File 的对象 URL：画出来时才建，卡片 / 预览卸下时释放 ——
// 移除、发送（附件条整个卸下）、终端面板卸载都会走到卸下这一步。
//
// 预览是模态对话框：打开时焦点移进去并被限制在里面。关掉后桌面版把焦点给输入框：打开前它常在终端里（换会话时页面自己给的），
// 还回去的话接着敲的字直接进了程序，图片留在卡片上。手机上还给原来的地方：键盘本来没开就还是没开。
// 返回键、返回手势也关它。原来焦点一直留在输入框里，
// 预览开着按回车照样把附件和草稿发了出去，空框里的方向键、Ctrl+C 也透传给终端（2026-11-30 审查）。
// 它画在 document.body 上：终端面板自成一层（isolation），留在里面会被旁边展开的文档盖住。
//
// attachments 的结构见 composer-attachments.ts 的 ComposerAttachment。
interface ComposerAttachmentsProps {
  attachments: readonly ComposerAttachment[];
  /** 有附件拦着、没发出去的次数：每多一次就把拦着的那张滚出来 */
  refused?: number;
  /** 点卡片右上角 ✕：参数是那张卡片的 id */
  onRemove: (id: string) => void;
  /** 点「重试」：参数是那张卡片的 id */
  onRetry: (id: string) => void;
  /** 卡片排成一行，多了横着滑，下面不写说明。手机、平板上终端本来就矮，不再往上摞 */
  oneRow?: boolean;
  /** 预览关掉之后。不给就把焦点还给打开前的地方 */
  onPreviewClosed?: () => void;
}

/**
 * 给 <img> 用的 ref：元素挂上时建原文件的对象 URL，卸下（或换了文件）时释放。
 * 用 ref 回调的清理函数（React 19）而不是 effect + state：后者要多渲染一轮，
 * 而 useMemo 建 + effect 释放在 StrictMode 下会先释放、再拿着已经释放的 URL 去画。
 */
function useObjectUrlSrc(blob: Blob) {
  return useCallback((img: HTMLImageElement | null) => {
    if (!img) return undefined;
    const url = URL.createObjectURL(blob);
    img.src = url;
    return () => URL.revokeObjectURL(url);
  }, [blob]);
}

export default function ComposerAttachments({ attachments, refused = 0, onRemove, onRetry, oneRow = false, onPreviewClosed }: ComposerAttachmentsProps) {
  const t = useT();
  const T = useTheme();
  const [openId, setOpenId] = useState<string | null>(null);
  const open = attachments.find(a => a.id === openId) || null;
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = list.current, card = refused > 0 && (box?.querySelector('[data-status=error]') ?? box?.querySelector('[data-status=uploading]'));
    if (!box || !card) return;   // 拦着的传好了、拿掉了：换到别的会话再换回来，这一条重新画
    const at = card.getBoundingClientRect(), view = box.getBoundingClientRect();
    // 不用 scrollIntoView：它会连外层一起滚。比框还大的从头露起
    const by = (start: number, end: number, from: number, to: number) => (start < from || end - start > to - from ? start - from : Math.max(0, end - to));
    box.scrollLeft += by(at.left, at.right, view.left, view.right);
    box.scrollTop += by(at.top, at.bottom, view.top, view.bottom);
  }, [refused]);

  if (!attachments.length) return null;

  return (
    <>
      <div className="composer-attachments" style={{
        display: 'flex', flexDirection: 'column', gap: '6px', padding: '6px', borderRadius: '8px', pointerEvents: 'auto',
        background: T.termPanel, border: `1px solid ${T.termBorder}`, boxShadow: '0 -4px 16px rgba(0,0,0,0.35)',
      }}>
        <div role="list" ref={list} aria-label={t('terminal.attachmentsLabel')} style={{
          display: 'flex', gap: '6px', minHeight: 0, overflow: 'auto', overscrollBehavior: 'contain',
          ...(!oneRow && { flexWrap: 'wrap', maxHeight: `calc(${FULL_VIEWPORT_HEIGHT} * 0.4)` }),
        }}>
          {attachments.map(a => (
            <AttachmentCard key={a.id} a={a} onOpen={() => setOpenId(a.id)} onRemove={() => onRemove(a.id)} onRetry={() => onRetry(a.id)} />
          ))}
        </div>
        {!oneRow && <span style={{ fontSize: T.fontCaption, color: T.termMuted }}>
          {t(attachments.some(a => a.status === 'uploading') ? 'terminal.attachmentsUploadingHint'
            : attachments.some(a => a.status === 'error') ? 'terminal.attachmentsFailed'
            : 'terminal.attachmentsReadyHint')}
        </span>}
      </div>
      {open && <AttachmentPreview a={open} onClose={() => setOpenId(null)} onClosed={onPreviewClosed} />}
    </>
  );
}

// 上传中用终端区的强调色（跟着用户选的强调色变）；好了 / 失败是语义色，不变
const statusColor = (status: AttachmentStatus, T: ReturnType<typeof useTheme>) =>
  ({ uploading: T.termAccent, ready: T.termSuccess, error: T.termDanger })[status];
const STATUS_TEXT: Record<AttachmentStatus, PlainMessageKey> = {
  uploading: 'terminal.attachmentUploading', ready: 'terminal.attachmentReady', error: 'terminal.attachmentError',
};

interface AttachmentCardProps {
  a: ComposerAttachment;
  onOpen: () => void;
  onRemove: () => void;
  onRetry: () => void;
}

function AttachmentCard({ a, onOpen, onRemove, onRetry }: AttachmentCardProps) {
  const t = useT();
  const T = useTheme();
  const canOpen = a.kind === 'image' || a.kind === 'text';
  return (
    <div
      role="listitem" data-status={a.status}
      title={a.status === 'error' ? t('terminal.uploadFailed', { name: a.name, error: a.error ?? '' }) : (a.path || a.name)}
      style={{
        position: 'relative', display: 'flex', alignItems: 'center', gap: '8px', marginTop: 'auto',   // 矮的靠下：旁边的失败、变高了，它不挪。高过这一条的从头露起，✕ 在上面
        padding: '4px calc(var(--hare-control-size,28px) + 4px) 4px 4px', borderRadius: T.radiusSm, flexShrink: 0, maxWidth: '100%',
        background: T.termBase, border: `1px solid ${a.status === 'error' ? T.termDanger : T.termBorder}`,
      }}
    >
      <button
        type="button" onClick={onOpen} disabled={!canOpen}
        aria-label={canOpen ? t('terminal.previewName', { name: a.name }) : a.name}
        {...KEEP_FOCUS}
        style={{
          width: '56px', height: '56px', flexShrink: 0, padding: 0, overflow: 'hidden',
          borderRadius: '4px', border: 'none', background: T.termKey, color: T.termMuted,
          cursor: canOpen ? 'zoom-in' : 'default',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
        }}
      >
        {a.kind === 'image'
          ? <ImageOf file={a.file} alt={a.name} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
          : <Icon name={a.kind === 'text' ? 'file-text' : 'paperclip'} size={24} />}
      </button>
      {/* 整张卡片最宽 260px。写在这里而不是卡片上：附件条跟着卡片一样宽，要先知道它们有多宽 */}
      <div style={{ minWidth: 0, maxWidth: 'calc(186px - var(--hare-control-size,28px))', fontSize: T.fontCaption, lineHeight: '16px', color: T.termText }}>
        <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{a.name}</div>
        <div style={{ color: T.termMuted }}>{formatSize(a.size)}</div>
        <div style={{ color: statusColor(a.status, T) }}>{a.status === 'error' ? t('terminal.attachmentFailed', { error: a.error ?? '' }) : t(STATUS_TEXT[a.status])}</div>
        {a.status === 'error' && a.retryable && (
          <button
            type="button" onClick={onRetry} aria-label={t('terminal.retryName', { name: a.name })}
            {...KEEP_FOCUS}
            style={{
              marginTop: '2px', padding: '0 8px', minWidth: T.controlSize, minHeight: T.controlSize, lineHeight: '18px', fontSize: T.fontCaption,
              borderRadius: '4px', cursor: 'pointer', background: 'transparent',
              border: `1px solid ${T.termBorderAccent}`, color: T.termAccent,
            }}
          >{t('common.retry')}</button>
        )}
      </div>
      <button
        type="button" onClick={onRemove} aria-label={t('terminal.removeName', { name: a.name })}
        {...KEEP_FOCUS}
        style={{   // 点的地方按手指的大小，看得见的圆小一点
          position: 'absolute', top: 0, right: 0, width: T.controlSize, height: T.controlSize,
          padding: 0, border: 'none', cursor: 'pointer', background: 'none', color: T.termText,
          display: 'grid', placeItems: 'center',
        }}
      ><span style={{ display: 'grid', placeItems: 'center', width: '24px', height: '24px', borderRadius: '50%', background: T.termKey }}>
        <Icon name="close" size={11} strokeWidth={2.25} />
      </span></button>
    </div>
  );
}

function ImageOf({ file, alt, style }: { file: File; alt: string; style: CSSProperties }) {
  return <img ref={useObjectUrlSrc(file)} alt={alt} style={style} />;
}

/** 对话框里能拿到焦点的元素（Tab 在它们之间转圈） */
function focusablesIn(el: HTMLElement): HTMLElement[] {
  return [...el.querySelectorAll<HTMLElement>('button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])')];
}

function AttachmentPreview({ a, onClose, onClosed }: { a: ComposerAttachment; onClose: () => void; onClosed?: () => void }) {
  const t = useT();
  const T = useTheme();
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  useBackLayer(true, onClose);

  // 焦点移进来，并且不许被别处拿走（终端面板显示 / 文档面板回焦都会主动 focus 终端）
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return undefined;
    const opener = document.activeElement;
    closeRef.current?.focus();
    const onFocusIn = (e: FocusEvent) => {
      if (e.target instanceof Node && !dialog.contains(e.target)) closeRef.current?.focus();
    };
    document.addEventListener('focusin', onFocusIn);
    return () => {
      document.removeEventListener('focusin', onFocusIn);
      if (onClosed) onClosed();
      else if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);   // eslint-disable-line react-hooks/exhaustive-deps

  // 焦点在对话框里，按键本来就到不了输入框；这里只管 Esc 关掉、Tab 在对话框内转圈
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') { e.preventDefault(); onClose(); return; }
    if (e.key !== 'Tab') return;
    const items = focusablesIn(e.currentTarget);
    const i = items.indexOf(document.activeElement as HTMLElement);
    const next = items[(i + (e.shiftKey ? items.length - 1 : 1)) % items.length];
    e.preventDefault();
    next?.focus();
  };

  return createPortal(
    <div
      ref={dialogRef}
      role="dialog" aria-modal="true" aria-label={t('terminal.previewName', { name: a.name })} tabIndex={-1}
      onClick={e => e.target === e.currentTarget && onClose()}
      onKeyDown={onKeyDown}
      style={{
        position: 'fixed', inset: 0, zIndex: 200, background: 'rgba(0,0,0,0.8)',
        display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: '24px', gap: '10px',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '12px', color: T.termText, fontSize: '13px', maxWidth: '90vw' }}>
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{a.name} · {formatSize(a.size)}</span>
        <button
          ref={closeRef} type="button" onClick={onClose}
          style={{
            flexShrink: 0, minHeight: T.controlSize, padding: '4px 12px', borderRadius: '6px', cursor: 'pointer', fontSize: T.fontCaption,
            background: 'transparent', border: `1px solid ${T.termBorder}`, color: T.termText,
          }}
        >{t('common.close')}</button>
      </div>
      {a.kind === 'image' ? (
        <ImageOf file={a.file} alt={a.name} style={{ maxWidth: '92vw', maxHeight: '82vh', objectFit: 'contain', borderRadius: '6px', background: T.termBase }} />
      ) : (
        <pre style={{
          margin: 0, width: 'min(900px, 92vw)', maxHeight: '82vh', overflow: 'auto', padding: '14px 16px',
          borderRadius: '6px', background: T.termBase, color: T.termText, border: `1px solid ${T.termBorder}`,
          fontSize: '13px', lineHeight: '19px', fontFamily: T.fontMono, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere',
        }}>{a.text}{a.textTruncated ? `\n\n${t('terminal.previewTruncated')}` : ''}</pre>
      )}
    </div>,
    document.body,
  );
}

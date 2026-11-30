import { useEffect, useState } from 'react';
import { formatSize } from './composer-attachments';
import type { AttachmentStatus, ComposerAttachment } from './composer-attachments';

// 输入框上方的附件条：粘贴 / 拖进输入框的图片与文档，发送前在这里检查。
//
// 图片出缩略图，点开看原图；文本类文档点开看开头的内容；其它文件只有名字和大小。
// 每张卡片右上角 ✕ 移除（已经传到开发机的文件留在那边的上传目录里，只是这次不发它的路径）。
//
// attachments 的结构见 composer-attachments.ts 的 ComposerAttachment。
interface ComposerAttachmentsProps {
  attachments: readonly ComposerAttachment[];
  /** 点卡片右上角 ✕：参数是那张卡片的 id */
  onRemove: (id: string) => void;
}

export default function ComposerAttachments({ attachments, onRemove }: ComposerAttachmentsProps) {
  const [openId, setOpenId] = useState<string | null>(null);
  const open = attachments.find(a => a.id === openId) || null;

  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); setOpenId(null); } };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open]);

  if (!attachments.length) return null;

  return (
    <>
      <div
        role="list" aria-label="待发送的附件"
        style={{
          display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'flex-end',
          padding: '6px', borderRadius: '8px',
          background: '#1b1f25', border: '1px solid rgba(255,255,255,0.15)',
          boxShadow: '0 -4px 16px rgba(0,0,0,0.35)',
          maxHeight: '40vh', overflowY: 'auto',
        }}
      >
        {attachments.map(a => (
          <AttachmentCard key={a.id} a={a} onOpen={() => setOpenId(a.id)} onRemove={() => onRemove(a.id)} />
        ))}
        <span style={{ flexBasis: '100%', fontSize: '11px', color: '#8b949e' }}>
          {attachments.some(a => a.status === 'uploading')
            ? '上传中，传完再按回车'
            : '回车时路径会和输入框里的文字一起发出；点卡片可以放大检查'}
        </span>
      </div>
      {open && <AttachmentPreview a={open} onClose={() => setOpenId(null)} />}
    </>
  );
}

const STATUS_COLOR: Record<AttachmentStatus, string> = { uploading: '#58a6ff', ready: '#3fb950', error: '#f85149' };
const STATUS_TEXT: Record<AttachmentStatus, string> = { uploading: '上传中…', ready: '已上传', error: '失败' };

interface AttachmentCardProps {
  a: ComposerAttachment;
  onOpen: () => void;
  onRemove: () => void;
}

function AttachmentCard({ a, onOpen, onRemove }: AttachmentCardProps) {
  const canOpen = a.kind === 'image' || a.kind === 'text';
  return (
    <div
      role="listitem" data-status={a.status}
      title={a.status === 'error' ? `${a.name}：${a.error}` : (a.path || a.name)}
      style={{
        position: 'relative', display: 'flex', alignItems: 'center', gap: '8px',
        padding: '4px 22px 4px 4px', borderRadius: '6px', maxWidth: '260px',
        background: '#0d1117', border: `1px solid ${a.status === 'error' ? 'rgba(248,81,73,0.6)' : 'rgba(255,255,255,0.12)'}`,
      }}
    >
      <button
        type="button" onClick={onOpen} disabled={!canOpen}
        aria-label={canOpen ? `预览 ${a.name}` : a.name}
        onPointerDown={e => e.preventDefault()}   // 别抢走输入框的焦点
        style={{
          width: '56px', height: '56px', flexShrink: 0, padding: 0, overflow: 'hidden',
          borderRadius: '4px', border: 'none', background: '#161b22', color: '#8b949e',
          cursor: canOpen ? 'zoom-in' : 'default', fontSize: '22px',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
        }}
      >
        {a.kind === 'image'
          ? <img src={a.previewUrl} alt={a.name} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
          : (a.kind === 'text' ? '📄' : '📎')}
      </button>
      <div style={{ minWidth: 0, fontSize: '12px', lineHeight: '16px', color: '#e6edf3' }}>
        <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{a.name}</div>
        <div style={{ color: '#8b949e' }}>{formatSize(a.size)}</div>
        <div style={{ color: STATUS_COLOR[a.status] }}>{a.status === 'error' ? `失败：${a.error}` : STATUS_TEXT[a.status]}</div>
      </div>
      <button
        type="button" onClick={onRemove} aria-label={`移除 ${a.name}`}
        onPointerDown={e => e.preventDefault()}
        style={{
          position: 'absolute', top: '2px', right: '2px', width: '18px', height: '18px', minWidth: 0, minHeight: 0,
          padding: 0, border: 'none', borderRadius: '50%', cursor: 'pointer',
          background: 'rgba(255,255,255,0.12)', color: '#e6edf3', fontSize: '11px', lineHeight: '18px',
        }}
      >✕</button>
    </div>
  );
}

function AttachmentPreview({ a, onClose }: { a: ComposerAttachment; onClose: () => void }) {
  return (
    <div
      role="dialog" aria-label={`预览 ${a.name}`}
      onClick={e => e.target === e.currentTarget && onClose()}
      style={{
        position: 'fixed', inset: 0, zIndex: 200, background: 'rgba(0,0,0,0.8)',
        display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: '24px', gap: '10px',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '12px', color: '#e6edf3', fontSize: '13px', maxWidth: '90vw' }}>
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{a.name} · {formatSize(a.size)}</span>
        <button
          type="button" onClick={onClose}
          style={{
            padding: '4px 12px', borderRadius: '6px', cursor: 'pointer', fontSize: '12px',
            background: 'transparent', border: '1px solid rgba(255,255,255,0.3)', color: '#e6edf3',
          }}
        >关闭</button>
      </div>
      {a.kind === 'image' ? (
        <img src={a.previewUrl} alt={a.name} style={{ maxWidth: '92vw', maxHeight: '82vh', objectFit: 'contain', borderRadius: '6px', background: '#0d1117' }} />
      ) : (
        <pre style={{
          margin: 0, width: 'min(900px, 92vw)', maxHeight: '82vh', overflow: 'auto', padding: '14px 16px',
          borderRadius: '6px', background: '#0d1117', color: '#e6edf3', border: '1px solid rgba(255,255,255,0.12)',
          fontSize: '13px', lineHeight: '19px', fontFamily: '"JetBrains Mono", monospace', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere',
        }}>{a.text}{a.textTruncated ? '\n\n…（只显示开头一部分）' : ''}</pre>
      )}
    </div>
  );
}

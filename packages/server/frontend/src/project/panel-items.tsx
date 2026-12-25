import { useCallback, useRef, useState } from 'react';
import { failureOf } from '../feishu-client';
import type { Failure } from '../feishu';

/** The todos and documents a folder keeps on the relay: send an edit, and show that one is on its way or was refused. */
export function usePanelItems(folderId: string, token: string) {
  const [busy, setBusy] = useState(false), [error, setError] = useState<Failure | null>(null);
  const post = useCallback(async (body: object, create = false): Promise<boolean> => {
    setError(null);
    try {
      const response = await fetch(`/api/project-folders/${encodeURIComponent(folderId)}/${create ? 'documents' : 'items'}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (!response.ok) throw await response.json();
      return true;
    } catch (error) { setError(failureOf(error)); return false; }
  }, [folderId, token]);
  // 发请求期间控件不用 disabled：那会把焦点踢走，连着输入几条待办就得每条点一次。输入框只读，其余的在这里挡住
  const sending = useRef(false);
  const send = useCallback(async (body: object, create = false): Promise<boolean> => {
    if (sending.current) return false;
    sending.current = true; setBusy(true);
    const ok = await post(body, create);
    sending.current = false; setBusy(false);
    return ok;
  }, [post]);
  return { busy, error, setError, send, post };
}
export type PanelItems = ReturnType<typeof usePanelItems>;

export function EditText({ value, label, save, busy }: { value: string; label: string; save: (value: string, expectedText: string) => Promise<boolean>; busy: boolean }) {
  const [draft, setDraft] = useState<{ text: string; base: string } | null>(null);
  // 长待办折行显示全文；存的仍是一行：回车是保存，粘贴进来的换行变成空格
  return <textarea rows={1} aria-label={label} className="project-todo-edit" readOnly={busy} value={draft ? draft.text : value}
    onFocus={() => setDraft(d => d && { ...d, base: value })}
    onChange={e => setDraft({ text: e.target.value.replace(/\s*\n\s*/g, ' '), base: draft ? draft.base : value })}
    onBlur={async () => {
      if (draft && (draft.text === draft.base || await save(draft.text, draft.base))) setDraft(null);
    }}
    onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); e.currentTarget.blur(); } }} />;
}

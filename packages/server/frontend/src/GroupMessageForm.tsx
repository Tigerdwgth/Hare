import { useRef, useState, type FormEvent } from 'react';
import { useT } from './i18n/react';
import { describeServerMessage } from './i18n/server-errors';
import { makeInputBase, useTheme } from './theme';
import { describeReason } from './session-messages';
import type { Notify } from './session-action-feedback';

interface Draft { to: string; text: string }

type Props = {
  token: string;
  notify: Notify;
  folders: { id: string; name: string }[] | null;
  sessions: { machineId: string; sessionId: string; folderId?: string | null }[];
  /** Keeps what was written while the form is not on the page */
  draft?: { current: Draft };
};

export default function GroupMessageForm({ token, folders, sessions, notify, draft }: Props) {
  const t = useT();
  const T = useTheme();
  const own = useRef<Draft>({ to: '@pinned', text: '' }), kept = draft ?? own;
  const [{ to, text }, show] = useState(kept.current);
  const write = (part: Partial<Draft>) => { kept.current = { ...kept.current, ...part }; show(kept.current); };
  const [pending, setPending] = useState(false);
  const options = new Map<string, string>();
  const names = new Map(folders?.map(folder => [folder.id, folder.name]));
  for (const s of sessions) {
    if (s.folderId && names.has(s.folderId)) options.set(`@folder:${s.machineId}/${s.folderId}`, `${names.get(s.folderId)} · ${s.machineId}`);
  }
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setPending(true);
    try {
      const res = await fetch('/api/messages/send', { method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ to: [to], text }) });
      const result = await res.json();
      if (!res.ok) throw new Error(describeServerMessage(result, t('messages.sendFailed')));
      const replies: { status: string; to: string; reason?: string }[] = result.messages;
      if (!replies.length) {
        notify(t('messages.emptyRecipients'), 'error');
        return;
      }
      const failed = replies.filter(m => ['denied', 'undeliverable', 'rejected'].includes(m.status));
      const accepted = replies.length - failed.length;
      if (failed.length) {
        const targets = failed.map(m => t('messages.targetFailure', {
          target: m.to, reason: m.reason ? describeReason(m.reason) : t('messages.recipientUnavailable'),
        })).join(', ');
        notify(t('messages.groupPartial', { count: accepted, targets }), 'error');
      } else notify(t('messages.groupSent', { count: accepted }), 'info');
      if (accepted && kept.current.text === text) write({ text: '' });
    } catch (err) {
      notify(err instanceof Error ? err.message : t('messages.sendFailed'), 'error');
    } finally {
      setPending(false);
    }
  };
  const field = { ...makeInputBase(T), minWidth: 0 };
  return <form onSubmit={submit} style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', gap: T.space2, padding: '8px 12px', borderBottom: `1px solid ${T.border}` }}>
    <label style={{ gridColumn: '1 / -1', display: 'flex', alignItems: 'center', gap: T.space2, color: T.textSecondary, fontSize: T.fontCaption }}>
      {t('messages.recipient')}
      <select aria-label={t('messages.recipient')} value={to} onChange={e => write({ to: e.target.value })} style={{ ...field, flex: 1 }}>
        <option value="@pinned">{t('messages.pinnedGroup')}</option>
        {[...options].map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        {sessions.map(s => { const ref = `${s.machineId}/${s.sessionId}`; return <option key={ref} value={ref}>{ref}</option>; })}
      </select>
    </label>
    <textarea aria-label={t('messages.messageText')} placeholder={t('messages.messageText')} value={text} onChange={e => write({ text: e.target.value })} rows={2} style={field} />
    <button disabled={pending || !text.trim()} type="submit" style={{ ...field, cursor: 'pointer' }}>{t('messages.send')}</button>
  </form>;
}

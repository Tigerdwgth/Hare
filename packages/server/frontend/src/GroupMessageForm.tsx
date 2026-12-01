import { useState, type FormEvent } from 'react';
import { useT } from './i18n/react';
import { describeServerMessage } from './i18n/server-errors';
import { useTheme } from './theme';

type Props = {
  token: string;
  folders: { id: string; name: string }[] | null;
  sessions: { machineId: string; sessionId: string; folderId?: string | null }[];
};

export default function GroupMessageForm({ token, folders, sessions }: Props) {
  const t = useT();
  const T = useTheme();
  const [to, setTo] = useState('@pinned');
  const [text, setText] = useState('');
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState('');
  const options = new Map<string, string>();
  const names = new Map(folders?.map(folder => [folder.id, folder.name]));
  for (const s of sessions) {
    if (s.folderId && names.has(s.folderId)) options.set(`@folder:${s.machineId}/${s.folderId}`, `${names.get(s.folderId)} · ${s.machineId}`);
  }
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setPending(true);
    setNotice('');
    try {
      const res = await fetch('/api/messages/send', { method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ to: [to], text }) });
      const result = await res.json();
      if (!res.ok) throw new Error(describeServerMessage(result, t('messages.sendFailed')));
      const failed = result.messages.filter((m: { status: string }) => ['denied', 'undeliverable', 'rejected'].includes(m.status));
      const accepted = result.messages.length - failed.length;
      setNotice(failed.length ? t('messages.groupPartial', { count: accepted, targets: failed.map((m: { to: string }) => m.to).join(', ') })
        : t('messages.groupSent', { count: accepted }));
      if (accepted) setText('');
    } catch (err) {
      setNotice(err instanceof Error ? err.message : t('messages.sendFailed'));
    } finally {
      setPending(false);
    }
  };
  const field = { color: T.textPrimary, background: T.bgCard, border: `1px solid ${T.border}`, borderRadius: T.radiusSm, padding: 6, minWidth: 0 };
  return <form onSubmit={submit} style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', gap: 6, padding: '8px 12px', borderBottom: `1px solid ${T.border}` }}>
    <select aria-label={t('messages.recipient')} value={to} onChange={e => setTo(e.target.value)} style={{ ...field, gridColumn: '1 / -1' }}>
      <option value="@pinned">{t('messages.pinnedGroup')}</option>
      {[...options].map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      {sessions.map(s => { const ref = `${s.machineId}/${s.sessionId}`; return <option key={ref} value={ref}>{ref}</option>; })}
    </select>
    <textarea aria-label={t('messages.messageText')} placeholder={t('messages.messageText')} value={text} onChange={e => setText(e.target.value)} rows={2} style={field} />
    <button disabled={pending || !text.trim()} type="submit" style={{ ...field, cursor: 'pointer' }}>{t('messages.send')}</button>
    {notice && <div role="status" style={{ gridColumn: '1 / -1', color: T.textSecondary, fontSize: '0.75rem', overflowWrap: 'anywhere' }}>{notice}</div>}
  </form>;
}

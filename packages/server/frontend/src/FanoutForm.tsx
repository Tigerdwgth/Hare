import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { useTheme } from './theme';
import { useT } from './i18n/react';
import { Icon } from './icons';
import { sessionKey } from './session-key';
import { sessionAddress } from './session-list-utils';
import { assignableSessions, isTerminalStatus, TASK_TITLE_MAX, TASK_BODY_MAX } from './tasks';
import { taskFormStyles } from './task-ui';
import { closeOnEscape } from './useDialogFocus';
import { useReturnFocus } from './useReturnFocus';
import type { BoardTask, SessionRef } from './OrchestrationTree';

interface Row { key: string; title: string; body: string; target: string; blockedBy: string[]; review: boolean }
const row = (id: number): Row => ({ key: 'child-' + id, title: '', body: '', target: '', blockedBy: [], review: true });
interface Props {
  tasks: { list: BoardTask[]; sessionLabel(ref: SessionRef): string; fanout(fields: object, callbacks: object): string | null };
  activeSessions: SessionRef[]; large?: boolean; onClose(): void;
}

export default function FanoutForm({ tasks, activeSessions, large = false, onClose }: Props) {
  const t = useT();
  const T = useTheme();
  const sequence = useRef(1);
  const form = useReturnFocus<HTMLFormElement>();
  useEffect(() => { form.current!.focus({ preventScroll: true }); }, [form]);
  const [parentId, setParent] = useState('');
  const [title, setTitle] = useState('');
  const [rows, setRows] = useState<Row[]>([row(1)]);
  const [sending, setSending] = useState(false);
  const { input, label } = taskFormStyles(T, large);
  const sessions: SessionRef[] = assignableSessions(activeSessions);
  const valid = (parentId || title.trim()) && rows.every(r => r.title.trim()
    && (!r.target || sessions.some(s => sessionKey(s.machineId, s.sessionId) === r.target)));
  const button = { color: T.textPrimary, background: T.bgCard, border: `1px solid ${T.border}`, borderRadius: T.radiusSm,
    padding: '5px 10px', cursor: 'pointer', minHeight: large ? 44 : 28, fontFamily: T.fontSans };
  const change = (key: string, patch: Partial<Row>) => setRows(prev => prev.map(r => r.key === key ? { ...r, ...patch } : r));
  const candidates = tasks.list.filter(task => !isTerminalStatus(task.status));
  function submit(event: FormEvent) {
    event.preventDefault();
    if (!valid || sending) return;
    const children = rows.map(r => {
      const selected = sessions.find(s => sessionKey(s.machineId, s.sessionId) === r.target);
      return { key: r.key, title: r.title.trim(), body: r.body.trim(), reviewer: r.review ? 'human' : null,
        assignTo: selected ? { machineId: selected.machineId, sessionId: selected.sessionId } : 'auto', blockedBy: r.blockedBy };
    });
    if (tasks.fanout({ ...(parentId ? { parentId } : { title: title.trim() }), children }, {
      onDone: onClose, onFail: () => setSending(false),
    })) setSending(true);
  }

  return <form ref={form} tabIndex={-1} onKeyDown={closeOnEscape(onClose)} onSubmit={submit} role="dialog" aria-label={t('tasks.fanout')} style={{ outline: 'none', display: 'grid', gap: 9, padding: large ? '8px 14px 14px' : 14,
    color: T.textPrimary, background: T.bgPanel, overflowY: 'auto', minHeight: 0,
    ...(!large && { position: 'absolute', top: 44, left: '50%', transform: 'translateX(-50%)', zIndex: 41,
      width: 'min(520px, calc(100% - 24px))', maxHeight: 'calc(100% - 56px)', borderRadius: T.radiusMd, border: `1px solid ${T.border}`,
      background: T.material, backdropFilter: 'blur(16px)', boxShadow: T.shadow }) }}>
    <div style={{ display: 'flex', alignItems: 'center' }}>
      <strong style={{ flex: 1 }}>{t('tasks.fanout')}</strong>
      {large && <button type="button" aria-label={t('common.close')} onClick={onClose}
        style={{ background: 'none', border: 0, color: T.textMuted, display: 'grid', placeItems: 'center', minWidth: 44, minHeight: 44 }}><Icon name="close" size={18} /></button>}
    </div>
    <label style={label}>{t('tasks.parentTask')}
      <select style={input} value={parentId} onChange={e => setParent(e.target.value)}>
        <option value="">{t('tasks.newParent')}</option>
        {candidates.map(task => <option key={task.id} value={task.id}>{task.id} · {task.title}</option>)}
      </select>
    </label>
    {!parentId && <label style={label}>{t('tasks.fieldTitle')}<input style={input} required value={title}
      maxLength={TASK_TITLE_MAX} onChange={e => setTitle(e.target.value)} /></label>}
    {rows.map((r, i) => <fieldset key={r.key} style={{ display: 'grid', gap: 6, minWidth: 0, margin: 0, border: `1px solid ${T.border}`, borderRadius: T.radiusSm }}>
      <legend>{t('tasks.childNumber', { n: i + 1 })}</legend>
      <label style={label}>{t('tasks.fieldTitle')}<input required style={input} maxLength={TASK_TITLE_MAX} value={r.title}
        onChange={e => change(r.key, { title: e.target.value })} /></label>
      <label style={label}>{t('tasks.fieldBody')}<textarea style={input} rows={2} maxLength={TASK_BODY_MAX} value={r.body}
        onChange={e => change(r.key, { body: e.target.value })} /></label>
      <label style={label}>{t('tasks.assignToSession')}
        <select style={input} value={r.target} onChange={e => change(r.key, { target: e.target.value })}>
          <option value="">{t('tasks.autoAssign')}</option>
          {sessions.map(s => <option key={sessionKey(s.machineId,s.sessionId)} value={sessionKey(s.machineId,s.sessionId)} title={sessionAddress(s)}>{tasks.sessionLabel(s)}</option>)}
        </select>
      </label>
      <label style={label}>{t('tasks.dependencies')}
        <select style={input} multiple value={r.blockedBy} size={2} onChange={e => change(r.key, { blockedBy: Array.from(e.target.selectedOptions, o => o.value) })}>
          {rows.map((other, index) => other !== r && <option key={other.key} value={other.key}>
            {t('tasks.childNumber', { n: index + 1 })} {other.title}</option>)}
          {tasks.list.filter(task => task.id !== parentId).map(task => <option key={task.id} value={task.id}>{task.id} · {task.title}</option>)}
        </select>
      </label>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <label><input type="checkbox" checked={r.review} onChange={e => change(r.key, { review: e.target.checked })} /> {t('tasks.needMyReview')}</label>
        {rows.length > 1 && <button type="button" style={button} onClick={() => setRows(prev =>
          prev.filter(s => s.key !== r.key).map(s => ({ ...s, blockedBy: s.blockedBy.filter(k => k !== r.key) })))}>{t('common.delete')}</button>}
      </div>
    </fieldset>)}
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
      <button type="button" style={button} onClick={() => setRows([...rows, row(++sequence.current)])}>{t('tasks.addChild')}</button>
      <span style={{ flex: 1 }} />
      <button type="button" style={button} onClick={onClose}>{t('common.cancel')}</button>
      <button type="submit" disabled={sending || !valid}
        style={{ ...button, background: T.accentFill, color: T.onAccent }}>{t('tasks.dispatchChildren')}</button>
    </div>
  </form>;
}

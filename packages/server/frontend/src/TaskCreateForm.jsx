import { useEffect, useMemo, useRef, useState } from 'react';
import { useTheme } from './theme';
import { sessionKey } from './session-key';
import { sessionAddress } from './session-list-utils';
import { TASK_PRIORITIES, DEFAULT_PRIORITY, TASK_TITLE_MAX, TASK_BODY_MAX, assignableSessions, buildCreatePayload } from './tasks';
import { taskFormStyles } from './task-ui';
import { useT } from './i18n/react';
import { Icon } from './icons';
import { RelationFields } from './TaskRelations';
import { closeOnEscape } from './useDialogFocus';
import { useReturnFocus } from './useReturnFocus';

// 看板顶部「新建任务」（docs/agent-tasks.md 6.1）：标题、正文、优先级、「需要我审」（默认勾 → reviewer:"human"，
// 设计 2.2 节：人派出去的活多半想自己过目）、指派 / 自动派 / 先不派、cwd 与 agent 要求。
// 提交后等 relay 回 task_result 再关；被拒时表单留着，内容不丢（错误由 useTasks 提示）。
// 手机版（docs/agent-tasks.md 6.2）用同一个表单，large = true：不浮在看板上，铺在底部面板里，字号与点按区域放大。

const AGENTS = ['claude', 'codex', 'opencode'];
const DISPATCH_CHOICES = [['none', 'tasks.dispatchNone'], ['assign', 'tasks.dispatchAssign'], ['auto', 'tasks.autoAssign']];

/**
 * @param {{tasks:object, activeSessions:object[], presetTarget:{machineId:string,sessionId:string}|null,
 *          onClose:()=>void, large?:boolean}} props
 */
export default function TaskCreateForm({ tasks, activeSessions, presetTarget, onClose, large = false }) {
  const T = useTheme();
  const t = useT();
  const sessions = useMemo(() => assignableSessions(activeSessions), [activeSessions]);
  const [form, setForm] = useState(() => ({
    title: '', body: '', priority: DEFAULT_PRIORITY, needReview: true,
    dispatch: presetTarget ? 'assign' : 'none',
    targetKey: presetTarget ? sessionKey(presetTarget.machineId, presetTarget.sessionId) : '',
    cwd: '', agent: '', parentId: null, blockedBy: [],
  }));
  const [submitting, setSubmitting] = useState(false);
  const formRef = useReturnFocus();
  const titleRef = useRef(null);
  useEffect(() => { titleRef.current?.focus(); }, []);

  const set = (patch) => setForm(f => ({ ...f, ...patch }));
  // 预设的目标会话可能不在「能接活」的列表里（比如 agent 还没报上来），也要能选中它
  const targets = useMemo(() => {
    if (!presetTarget || sessions.some(s => sessionKey(s.machineId, s.sessionId) === form.targetKey)) return sessions;
    return [{ machineId: presetTarget.machineId, sessionId: presetTarget.sessionId }, ...sessions];
  }, [sessions, presetTarget, form.targetKey]);
  const target = targets.find(s => sessionKey(s.machineId, s.sessionId) === form.targetKey) || null;
  const canSubmit = form.title.trim() && !submitting && (form.dispatch !== 'assign' || target);

  function submit(e) {
    e.preventDefault();
    if (!canSubmit) return;
    const payload = buildCreatePayload({ ...form, target });
    if (form.parentId) payload.parentId = form.parentId;
    if (form.blockedBy.length) payload.blockedBy = form.blockedBy;
    const requestId = tasks.create(payload, {
      onDone: () => onClose(),
      onFail: () => setSubmitting(false),
    });
    if (requestId) setSubmitting(true);
  }

  const { input, label, choice, box } = taskFormStyles(T, large);
  const footBtn = large ? { flex: 1, minHeight: '44px', fontSize: T.fontBody } : {};

  return (
    <form
      ref={formRef} role="dialog" aria-label={t('tasks.newTask')} onSubmit={submit}
      tabIndex={-1} onKeyDown={closeOnEscape(onClose)}
      style={large ? {
        outline: 'none', minHeight: 0, overflowY: 'auto', WebkitOverflowScrolling: 'touch',
        display: 'flex', flexDirection: 'column', gap: '10px', padding: '8px 14px 10px',
      } : {
        outline: 'none', position: 'absolute', top: '48px', left: '50%', transform: 'translateX(-50%)', zIndex: 41,
        width: 'min(520px, calc(100% - 24px))', maxHeight: 'calc(100% - 60px)', overflowY: 'auto',
        display: 'flex', flexDirection: 'column', gap: '10px', padding: '14px',
        background: T.material, backdropFilter: 'blur(16px)', border: `1px solid ${T.border}`, borderRadius: T.radiusMd, boxShadow: T.shadow,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center' }}>
        <span style={{ flex: 1, fontSize: large ? '0.95rem' : '0.86rem', fontWeight: 700 }}>{t('tasks.newTask')}</span>
        <button
          type="button" aria-label={t('tasks.closeNewTask')} title={t('tasks.closeNewTask')} onClick={onClose}
          style={{ background: 'none', border: 'none', color: T.textMuted, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', ...(large ? { minWidth: '44px', minHeight: '44px' } : {}) }}
        ><Icon name="close" size={large ? 18 : 15} /></button>
      </div>
      <div>
        <label style={label} htmlFor="task-title">{t('tasks.fieldTitle')}</label>
        <input id="task-title" ref={titleRef} maxLength={TASK_TITLE_MAX} value={form.title} onChange={e => set({ title: e.target.value })} style={input} />
      </div>
      <div>
        <label style={label} htmlFor="task-body">{t('tasks.fieldBody')}</label>
        <textarea id="task-body" maxLength={TASK_BODY_MAX} rows={5} value={form.body} onChange={e => set({ body: e.target.value })} style={{ ...input, resize: 'vertical' }} />
      </div>
      <div style={{ display: 'flex', gap: '12px', alignItems: 'center', flexWrap: 'wrap' }}>
        <label style={{ fontSize: large ? '0.86rem' : T.fontCaption, color: T.textSecondary }}>
          {t('tasks.fieldPriority')}{' '}
          <select aria-label={t('tasks.fieldPriority')} value={form.priority} onChange={e => set({ priority: e.target.value })} style={{ ...input, width: 'auto' }}>
            {TASK_PRIORITIES.map(p => <option key={p} value={p}>{p}</option>)}
          </select>
        </label>
        <label style={{ fontSize: T.fontCaption, color: T.textSecondary, ...choice }}>
          <input type="checkbox" aria-label={t('tasks.needMyReview')} checked={form.needReview} onChange={e => set({ needReview: e.target.checked })} style={box} />
          {t('tasks.needMyReview')}
        </label>
      </div>
      <fieldset style={{ border: `1px solid ${T.border}`, borderRadius: T.radiusSm, padding: '8px 10px', margin: 0 }}>
        <legend style={{ fontSize: label.fontSize, color: T.textMuted }}>{t('tasks.dispatchLegend')}</legend>
        <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', fontSize: T.fontCaption, color: T.textSecondary }}>
          {DISPATCH_CHOICES.map(([v, key]) => (
            <label key={v} style={choice}>
              <input type="radio" name="task-dispatch" value={v} checked={form.dispatch === v} onChange={() => set({ dispatch: v })} style={box} />
              {t(key)}
            </label>
          ))}
        </div>
        {form.dispatch === 'assign' && (
          <select aria-label={t('tasks.assignToSession')} value={form.targetKey} onChange={e => set({ targetKey: e.target.value })} style={{ ...input, marginTop: '6px' }}>
            <option value="">{t('tasks.pickSession')}</option>
            {targets.map(s => {
              const k = sessionKey(s.machineId, s.sessionId);
              return <option key={k} value={k} title={sessionAddress(s)}>{tasks.sessionLabel(s)}</option>;
            })}
          </select>
        )}
        {form.dispatch === 'auto' && (
          <div style={{ marginTop: '6px', fontSize: large ? '0.76rem' : T.fontCaption, color: T.textMuted }}>{t('tasks.autoAssignHint')}</div>
        )}
      </fieldset>
      {tasks.list.length > 0 && <RelationFields large={large} list={tasks.list} links={form} set={set} />}
      <div style={{ display: 'flex', gap: '8px', flexWrap: large ? 'wrap' : undefined }}>
        <div style={{ flex: 2, minWidth: large ? '100%' : undefined }}>
          <label style={label} htmlFor="task-cwd">{t('tasks.fieldCwd')}</label>
          <input id="task-cwd" value={form.cwd} onChange={e => set({ cwd: e.target.value })} placeholder="/home/you/project" style={{ ...input, fontFamily: T.fontMono }} />
        </div>
        <div style={{ flex: 1 }}>
          <label style={label} htmlFor="task-agent">{t('tasks.fieldAgent')}</label>
          <select id="task-agent" value={form.agent} onChange={e => set({ agent: e.target.value })} style={input}>
            <option value="">{t('tasks.anyAgent')}</option>
            {AGENTS.map(a => <option key={a} value={a}>{a}</option>)}
          </select>
        </div>
      </div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
        <button type="button" onClick={onClose} style={{ background: 'none', border: `1px solid ${T.border}`, color: T.textSecondary, borderRadius: T.radiusSm, padding: '5px 14px', cursor: 'pointer', ...footBtn }}>{t('common.cancel')}</button>
        <button type="submit" disabled={!canSubmit} style={{
          background: canSubmit ? T.accentFill : T.bgHover, color: canSubmit ? T.onAccent : T.textMuted, border: 'none',
          borderRadius: T.radiusSm, padding: '5px 16px', cursor: canSubmit ? 'pointer' : 'not-allowed', fontWeight: 600, ...footBtn,
        }}>{submitting ? t('tasks.submitting') : t('tasks.submitCreate')}</button>
      </div>
    </form>
  );
}

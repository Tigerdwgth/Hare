import { useId, useState } from 'react';
import { useTheme } from '../theme';
import { TASK_PRIORITIES, TASK_TITLE_MAX, TASK_BODY_MAX, editFormFromTask, buildEditPatch } from '../tasks';
import { taskFormStyles, reviewerText } from '../task-ui';
import { useT } from '../i18n/react';

// 手机任务详情里的「编辑」（docs/agent-tasks.md 6.2）：标题、正文、优先级、审核人（我 / 不需要）、备注，
// 一次 update_task 发出去（relay 合成一次提交，version 只加 1），只带改了的字段。
//
// ifVersion 用**打开表单时**的版本：编辑期间别人（agent、另一个标签页）改过任务，relay 回 conflict 并推最新任务，
// 表单留着、内容不丢，提示一句；再点保存就以最新版本为基准覆盖。等 task_result 再关（与新建表单同一套）。

const REVIEWER_OPTIONS = [['human', 'mobile.reviewerMe'], ['none', 'mobile.reviewerNone']];   // [取值, 词条键]

/**
 * @param {{task:object, tasks:object, onClose:()=>void}} props
 */
export default function MobileTaskEdit({ task, tasks, onClose }) {
  const T = useTheme();
  const t = useT();
  const id = useId();
  const [base] = useState(() => task);                      // 打开时的快照：算「改了什么」、带 ifVersion
  const [form, setForm] = useState(() => editFormFromTask(task));
  const [submitting, setSubmitting] = useState(false);
  const [conflicted, setConflicted] = useState(false);
  const set = (patch) => setForm(f => ({ ...f, ...patch }));

  const patch = buildEditPatch(base, form);
  const canSubmit = !!form.title.trim() && Object.keys(patch).length > 0 && !submitting;
  const { input, label, choice, box } = taskFormStyles(T, true);

  function submit(e) {
    e.preventDefault();
    if (!canSubmit) return;
    // 冲突过一次之后，以 relay 推来的最新版本为基准（用户已看到提示，再点就是要覆盖）
    const version = conflicted ? task.version : base.version;
    // 失败提示里的动作名用 tasks.update 的默认值（「修改任务」）
    const requestId = tasks.update({ id: task.id, version }, patch, {
      onDone: () => onClose(),
      onFail: (err) => { setSubmitting(false); if (err?.code === 'conflict') setConflicted(true); },
    });
    if (requestId) setSubmitting(true);
  }

  const btn = { flex: 1, minHeight: '44px', borderRadius: T.radiusSm, fontSize: T.fontBody, fontFamily: T.fontSans, cursor: 'pointer' };

  return (
    <form
      role="dialog" aria-label={t('mobile.editTaskAria', { id: task.id })} onSubmit={submit}
      style={{ minHeight: 0, overflowY: 'auto', WebkitOverflowScrolling: 'touch', display: 'flex', flexDirection: 'column', gap: '10px', padding: '8px 14px 10px' }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
        <button type="button" aria-label={t('mobile.backToTaskDetail')} onClick={onClose} style={{ minWidth: '44px', minHeight: '44px', background: 'none', border: 'none', color: T.textSecondary, fontSize: '1.2rem' }}>‹</button>
        <span style={{ flex: 1, fontSize: '0.95rem', fontWeight: 700 }}>{t('mobile.editTaskTitle', { id: task.id })}</span>
      </div>
      {conflicted && (
        <div role="alert" style={{ fontSize: T.fontCaption, color: T.warning }}>
          {t('mobile.editConflict')}
        </div>
      )}
      <div>
        <label style={label} htmlFor={`${id}-title`}>{t('mobile.fieldTitle')}</label>
        <input id={`${id}-title`} aria-label={t('mobile.fieldTitle')} maxLength={TASK_TITLE_MAX} value={form.title} onChange={e => set({ title: e.target.value })} style={input} />
      </div>
      <div>
        <label style={label} htmlFor={`${id}-body`}>{t('mobile.fieldBodyLabel')}</label>
        <textarea id={`${id}-body`} aria-label={t('mobile.fieldBody')} maxLength={TASK_BODY_MAX} rows={5} value={form.body} onChange={e => set({ body: e.target.value })} style={{ ...input, resize: 'vertical' }} />
      </div>
      <label style={{ fontSize: '0.86rem', color: T.textSecondary }}>
        {t('mobile.fieldPriority')}{' '}
        <select aria-label={t('mobile.fieldPriority')} value={form.priority} onChange={e => set({ priority: e.target.value })} style={{ ...input, width: 'auto' }}>
          {TASK_PRIORITIES.map(p => <option key={p} value={p}>{p}</option>)}
        </select>
      </label>
      <fieldset style={{ border: `1px solid ${T.border}`, borderRadius: T.radiusSm, padding: '6px 10px', margin: 0 }}>
        <legend style={{ fontSize: label.fontSize, color: T.textMuted }}>{t('mobile.fieldReview')}</legend>
        <div style={{ display: 'flex', gap: '14px', flexWrap: 'wrap', color: T.textSecondary }}>
          {REVIEWER_OPTIONS.map(([v, textKey]) => (
            <label key={v} style={choice}>
              <input type="radio" name={`${id}-reviewer`} value={v} checked={form.reviewer === v} onChange={() => set({ reviewer: v })} style={box} />
              {t(textKey)}
            </label>
          ))}
          {/* 会话审核人是 agent 设的：界面上只能保持或改成「我 / 不需要」 */}
          {base.reviewer?.sessionId && (
            <label style={choice}>
              <input type="radio" name={`${id}-reviewer`} value="session" checked={form.reviewer === 'session'} onChange={() => set({ reviewer: 'session' })} style={box} />
              {t('mobile.sessionReviews', { reviewer: reviewerText(base, tasks) })}
            </label>
          )}
        </div>
      </fieldset>
      <div>
        <label style={label} htmlFor={`${id}-note`}>{t('mobile.fieldNoteLabel')}</label>
        <textarea id={`${id}-note`} aria-label={t('mobile.fieldNote')} maxLength={TASK_BODY_MAX} rows={2} value={form.note} onChange={e => set({ note: e.target.value })} style={{ ...input, resize: 'vertical' }} />
      </div>
      <div style={{ display: 'flex', gap: '8px' }}>
        <button type="button" onClick={onClose} style={{ ...btn, background: 'none', border: `1px solid ${T.border}`, color: T.textSecondary }}>{t('common.cancel')}</button>
        <button type="submit" disabled={!canSubmit} style={{
          ...btn, border: 'none', fontWeight: 600,
          background: canSubmit ? T.accentFill : T.bgHover, color: canSubmit ? T.onAccent : T.textMuted, cursor: canSubmit ? 'pointer' : 'not-allowed',
        }}>{submitting ? t('common.saving') : t('common.save')}</button>
      </div>
    </form>
  );
}

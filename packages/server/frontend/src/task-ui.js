// 任务看板界面上的小规则（不是组件，单独成文件：组件文件只导出组件，热更新才可用）。

import { useEffect } from 'react';
import { t } from './i18n';

/**
 * 详情打开着时保持事件时间线是最新的：relay 对任务变化只推摘要，还没有事件、或事件落后于任务版本时用 get_task 取。
 */
export function useTaskHistory(task, getTask) {
  useEffect(() => {
    if (!task.events || task.eventsVersion < task.version) getTask(task.id);
  }, [task, getTask]);
}

/** 优先级的颜色：P0 红、P1 橙、P2 主色、P3 灰。卡片左边的色条与优先级标签共用。 */
export function priorityColor(T, priority) {
  switch (priority) {
    case 'P0': return T.danger;
    case 'P1': return T.warning;
    case 'P3': return T.textMuted;
    default: return T.accent;
  }
}

/** reviewer 的显示：「我」/ 某个会话 / 空串（不需要审）。tasks 是 useTasks 的返回值（拿会话名）。 */
export function reviewerText(task, tasks) {
  if (task.reviewer === 'human') return t('tasks.reviewerMe');
  if (task.reviewer?.sessionId) return tasks.sessionLabel(task.reviewer);
  return '';
}

/**
 * 任务表单（新建 / 编辑）的输入框与标签样式。large = 手机：字号 16px（再小 iOS Safari 一聚焦就整页放大）、
 * 输入框至少 44px 高（手指点得准）。
 */
export function taskFormStyles(T, large = false) {
  return {
    input: {
      width: '100%', padding: large ? '10px 12px' : '6px 8px', borderRadius: T.radiusSm, border: `1px solid ${T.border}`,
      background: T.bgInput, color: T.textPrimary, fontSize: large ? '16px' : '0.78rem', fontFamily: T.fontSans,
      ...(large ? { minHeight: '44px' } : {}),
    },
    label: { fontSize: large ? '0.76rem' : T.fontCaption, color: T.textMuted, marginBottom: '3px', display: 'block' },
    /** 单选 / 复选框连同文字的那一块：手机上整块至少 40px 高、框放大，点文字也能选中 */
    choice: large
      ? { display: 'inline-flex', alignItems: 'center', gap: '8px', minHeight: '40px', fontSize: '0.86rem' }
      : { display: 'inline-flex', alignItems: 'center', gap: '4px' },
    box: large ? { width: '20px', height: '20px' } : undefined,
  };
}

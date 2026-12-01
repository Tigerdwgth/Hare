import { useState } from 'react';
import { useTheme } from '../theme';
import QuestionCards from '../QuestionCards';
import { useT } from '../i18n/react';
import { Icon } from '../icons';

// 手机版：agent 的提问。盖在内容区顶上（绝对定位，不进 flex 布局 —— 进了会把终端挤矮、触发 tmux resize）。
// 默认展开；收起后是右上角一枚红色小签，有新问题进来自动展开。

export default function MobileQuestions({ questions, answering, onAnswer, sessionLabel, onOpenSession, overlay }) {
  const T = useTheme();
  const t = useT();
  const [collapsedAt, setCollapsedAt] = useState(null);
  if (!questions.length) return null;
  const collapsed = collapsedAt !== null && questions.length <= collapsedAt;
  const toggle = (
    <button
      type="button"
      onClick={() => setCollapsedAt(collapsed ? null : questions.length)}
      aria-expanded={!collapsed}
      style={{
        alignSelf: 'flex-end', minHeight: 44, padding: '6px 12px', borderRadius: T.radiusMd, border: 0,
        display: 'inline-flex', alignItems: 'center', gap: '6px',
        background: T.bgCard, color: T.danger, fontSize: T.fontBody, fontFamily: T.fontSans,
        boxShadow: collapsed && overlay ? T.shadow : 'none',
      }}
    >{t('mobile.questionsWaiting', { count: questions.length })}<Icon name={collapsed ? 'chevron-down' : 'chevron-up'} size={14} /></button>
  );
  if (collapsed) {
    return <div style={{ ...(overlay ? { position: 'absolute', top: 8, right: 8, zIndex: 44 } : { justifyContent: 'flex-end', padding: '4px 12px' }), display: 'flex' }}>{toggle}</div>;
  }
  return (
    <div style={{
      position: 'absolute', top: 0, left: 0, right: 0, zIndex: 44, maxHeight: '75%', overflowY: 'auto',
      display: 'flex', flexDirection: 'column', gap: '10px', padding: '10px',
      background: T.material, backdropFilter: 'blur(16px)', borderBottom: `1px solid ${T.border}`, boxShadow: T.shadow,
    }}>
      {toggle}
      <QuestionCards
        questions={questions} answering={answering} onAnswer={onAnswer}
        sessionLabel={sessionLabel} onOpenSession={(ref) => { setCollapsedAt(questions.length); onOpenSession(ref); }}
        size="md"
      />
    </div>
  );
}

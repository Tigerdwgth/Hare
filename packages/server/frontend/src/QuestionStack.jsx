import { useState } from 'react';
import { useTheme } from './theme';
import { useT } from './i18n/react';
import QuestionCards from './QuestionCards';
import { Icon } from './icons';

// 桌面版：agent 的提问浮在右上角（NoticeStack 在右下角）。不拦截下面终端的鼠标：容器 pointerEvents:none，
// 只有卡片本身可点。问题多了可以收起成一行，收起后有新问题进来会自动展开。

export default function QuestionStack({ questions, answering, onAnswer, sessionLabel, onOpenSession }) {
  const T = useTheme();
  const t = useT();
  const [collapsedAt, setCollapsedAt] = useState(null);   // 收起时的问题数：之后多出新问题就重新展开
  if (!questions.length) return null;
  const collapsed = collapsedAt !== null && questions.length <= collapsedAt;
  return (
    <div style={{
      position: 'fixed', right: '14px', top: '56px', zIndex: 91, width: 'min(380px, 60vw)',
      maxHeight: '70vh', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '8px',
      pointerEvents: 'none',
    }}>
      <button
        type="button"
        onClick={() => setCollapsedAt(collapsed ? null : questions.length)}
        aria-expanded={!collapsed}
        style={{
          pointerEvents: 'auto', alignSelf: 'flex-end', display: 'inline-flex', alignItems: 'center', gap: '6px',
          padding: '4px 12px', borderRadius: T.radiusPill, border: `1px solid ${T.border}`, background: T.material, backdropFilter: 'blur(12px)',
          color: T.danger, fontSize: '0.72rem', fontFamily: T.fontSans, cursor: 'pointer',
        }}
      >{t('messages.pendingQuestions', { count: questions.length })}<Icon name={collapsed ? 'chevron-right' : 'chevron-down'} size={12} /></button>
      {!collapsed && (
        <QuestionCards
          questions={questions} answering={answering} onAnswer={onAnswer}
          sessionLabel={sessionLabel} onOpenSession={onOpenSession}
        />
      )}
    </div>
  );
}

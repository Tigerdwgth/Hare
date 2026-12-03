import { useTheme } from './theme';
import { useT } from './i18n/react';
import QuestionCards, { useQuestionCollapse } from './QuestionCards';
import { Icon } from './icons';

export default function QuestionStack({ questions, answering, onAnswer, sessionLabel, onOpenSession }) {
  const T = useTheme();
  const t = useT();
  const { collapsed, toggle } = useQuestionCollapse(questions);
  if (!questions.length) return null;
  return (
    <section data-question-dock aria-label={t('messages.pendingQuestions', { count: questions.length })} style={{
      maxHeight: '34%', minHeight: 0, overflowY: 'auto', flex: '0 1 auto',
      padding: '6px 12px', borderBottom: `1px solid ${T.border}`, background: T.bgPanel,
    }}>
      <button
        type="button"
        onClick={toggle}
        aria-expanded={!collapsed}
        style={{
          display: 'inline-flex', alignItems: 'center', gap: 6,
          padding: '4px 10px', borderRadius: T.radiusPill, border: `1px solid ${T.border}`, background: T.bgCard,
          color: T.accent, fontSize: T.fontCaption, fontFamily: T.fontSans, cursor: 'pointer',
        }}
      >{t('messages.pendingQuestions', { count: questions.length })}<Icon name={collapsed ? 'chevron-right' : 'chevron-down'} size={12} /></button>
      {!collapsed && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 310px), 1fr))', gap: 8, marginTop: 6 }}>
          <QuestionCards
          questions={questions} answering={answering} onAnswer={onAnswer}
          sessionLabel={sessionLabel} onOpenSession={onOpenSession}
          />
        </div>
      )}
    </section>
  );
}

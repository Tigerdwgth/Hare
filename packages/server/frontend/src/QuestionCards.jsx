import { useState } from 'react';
import { useTheme } from './theme';
import { useT } from './i18n/react';

// agent 向人提的问题（relay 的 agent-questions.js，docs/session-messaging.md 3.7 节）：一张卡片一个问题，
// 选项是按钮，也可以不选、自己写一句。答完 relay 把回答粘回提问的会话，卡片随 session_question(removed) 消失。
// 桌面和手机在主区顶部共用同一套回答交互。

// 回答失败的原因：relay 的 session_question_result.error（码），offline 是本地没发出去
const ERROR_KEYS = {
  already_answered: 'messages.answerAlreadyAnswered',
  not_found: 'messages.answerNotFound',
  bad_choice: 'messages.answerBadChoice',
  bad_answer: 'messages.answerBadAnswer',
  offline: 'messages.answerOffline',
};

/** 回答没送成时给人看的那句话。 */
export const answerErrorText = (t, error) => (ERROR_KEYS[error] ? t(ERROR_KEYS[error]) : t('messages.answerFailed', { error }));

export function useQuestionCollapse(questions) {
  const [hiddenIds, setHiddenIds] = useState(() => new Set());
  const collapsed = questions.every(q => hiddenIds.has(q.id));
  const collapse = () => setHiddenIds(new Set(questions.map(q => q.id)));
  const toggle = () => collapsed ? setHiddenIds(new Set()) : collapse();
  return { collapsed, collapse, toggle };
}

/**
 * @param {{
 *   questions: object[], answering: Map<string, {pending?: boolean, error?: string}>,
 *   onAnswer: (q: object, answer: {choice?: number, text?: string}) => void,
 *   sessionLabel: (ref: {machineId, sessionId}) => string,
 *   onOpenSession?: (ref: {machineId, sessionId}) => void,
 *   size?: 'sm' | 'md',
 * }} props
 */
export default function QuestionCards({ questions, answering, onAnswer, sessionLabel, onOpenSession, size = 'sm' }) {
  if (!questions.length) return null;
  return questions.map(q => (
    <QuestionCard
      key={q.id} q={q} state={answering.get(q.id)} onAnswer={onAnswer}
      sessionLabel={sessionLabel} onOpenSession={onOpenSession} size={size}
    />
  ));
}

function QuestionCard({ q, state, onAnswer, sessionLabel, onOpenSession, size }) {
  const T = useTheme();
  const t = useT();
  const [text, setText] = useState('');
  const md = size === 'md';
  const pending = !!state?.pending;
  const submitText = () => {
    const answer = text.trim();
    if (answer && !pending) onAnswer(q, { text: answer });
  };
  const btn = {
    padding: md ? '8px 12px' : '4px 10px', borderRadius: T.radiusSm, cursor: pending ? 'default' : 'pointer',
    border: `1px solid ${T.borderAccent}`, background: T.accentDim, color: T.textPrimary,
    fontSize: md ? '0.88rem' : '0.76rem', fontFamily: T.fontSans, textAlign: 'left', opacity: pending ? 0.6 : 1,
  };
  return (
    <div
      role="group"
      aria-label={t('messages.questionFrom', { session: sessionLabel(q.from) })}
      style={{
        pointerEvents: 'auto', display: 'flex', flexDirection: 'column', gap: md ? '8px' : '6px',
        padding: md ? '12px' : '10px 12px', borderRadius: T.radiusMd, background: T.bgCard,
        border: `1px solid ${T.border}`,
        fontFamily: T.fontSans, color: T.textPrimary, wordBreak: 'break-word',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: md ? '0.78rem' : T.fontCaption, color: T.textSecondary }}>
        <span style={{ width: '7px', height: '7px', borderRadius: '50%', background: T.danger, flexShrink: 0 }} />
        {onOpenSession ? (
          <button
            type="button" onClick={() => onOpenSession(q.from)} title={t('messages.openAskerTerminal')}
            style={{ background: 'none', border: 'none', padding: 0, color: T.accent, cursor: 'pointer', fontSize: 'inherit', fontFamily: 'inherit', textAlign: 'left' }}
          >{sessionLabel(q.from)}</button>
        ) : <span>{sessionLabel(q.from)}</span>}
        <span style={{ whiteSpace: 'nowrap' }}>{t('messages.asksYou')}</span>
      </div>
      <div style={{ fontSize: md ? '0.92rem' : '0.82rem', lineHeight: 1.5, whiteSpace: 'pre-wrap', maxHeight: '12em', overflowY: 'auto' }}>
        {q.question}
      </div>
      {q.options.length > 0 && (
        <div style={{ display: 'flex', flexDirection: md ? 'column' : 'row', flexWrap: 'wrap', gap: '6px' }}>
          {q.options.map((o, i) => (
            <button key={o} type="button" disabled={pending} onClick={() => onAnswer(q, { choice: i })} style={btn}>{o}</button>
          ))}
        </div>
      )}
      <div style={{ display: 'flex', gap: '6px' }}>
        <input
          value={text} onChange={(e) => setText(e.target.value)} disabled={pending} maxLength={2000}
          aria-label={t('messages.answerWritePlaceholder')}
          placeholder={q.options.length ? t('messages.answerOrWritePlaceholder') : t('messages.answerWritePlaceholder')}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); submitText(); } }}
          style={{
            flex: 1, minWidth: 0, padding: md ? '8px 10px' : '4px 8px', borderRadius: T.radiusSm,
            border: `1px solid ${T.border}`, background: T.bgInput, color: T.textPrimary,
            fontSize: md ? '16px' : '0.76rem', fontFamily: T.fontSans,
          }}
        />
        <button type="button" disabled={pending || !text.trim()} onClick={submitText} style={{ ...btn, flexShrink: 0 }}>{t('messages.send')}</button>
      </div>
      {state?.error && (
        <div role="alert" style={{ fontSize: T.fontCaption, color: T.danger }}>{answerErrorText(t, state.error)}</div>
      )}
    </div>
  );
}

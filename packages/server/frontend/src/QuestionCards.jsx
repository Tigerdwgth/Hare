import { useLayoutEffect, useRef, useState } from 'react';
import { useTheme } from './theme';
import { useT } from './i18n/react';

// agent 向人提的问题（relay 的 agent-questions.js，docs/session-messaging.md 3.7 节）：一张卡片一个问题，
// 选项是按钮，也可以不选、自己写一句。答完 relay 把回答粘回提问的会话，卡片随 session_question(removed) 消失。
// 这里是手机的卡片，和两端共用的规则（收起、回答、防误点）；桌面那一条更薄，在 QuestionStack.jsx。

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
  // 手动摊开那一刻新的在前；之后来的一律排在最后，正在看的那张不挪地方
  const [opened, setOpened] = useState(/** @type {string[]} */ ([]));
  // 收起过的不会因为来了新问题又自己摊开
  const shown = [
    ...opened.flatMap(id => questions.filter(q => q.id === id)),
    ...questions.filter(q => !hiddenIds.has(q.id) && !opened.includes(q.id)),
  ];
  const collapse = () => { setHiddenIds(new Set(questions.map(q => q.id))); setOpened([]); };
  const expand = () => { setHiddenIds(new Set()); setOpened(questions.map(q => q.id).reverse()); };
  return { collapse, expand, shown };
}

const MOVED_MS = 500;
/**
 * 答完一个、来了一个，别的卡片就换了位置。这之后半秒内的点击是冲着原来那个位置去的（双击的第二下），不算数。
 * @returns {() => boolean} 卡片刚挪过
 */
export function useJustMoved(questions) {
  const movedAt = useRef(0);
  const ids = questions.map(q => q.id).join();
  useLayoutEffect(() => { movedAt.current = performance.now(); }, [ids]);
  return () => performance.now() - movedAt.current < MOVED_MS;
}

/**
 * 自己写的那一句：回车或「发送」交出去，等回执时不能再交
 * @param {Map<string, string>} [kept] 每个问题写到哪儿了：卡片不在页面上时也留着
 */
export function useWrittenAnswer(q, state, onAnswer, kept) {
  const [text, setText] = useState(kept?.get(q.id) ?? '');
  const pending = !!state?.pending, answer = text.trim();
  const submit = () => { if (answer && !pending) onAnswer(q, { text: answer }); };
  const field = {
    value: text, onChange: e => { kept?.set(q.id, e.target.value); setText(e.target.value); }, disabled: pending, maxLength: 2000,
    onKeyDown: e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); submit(); } },
  };
  return { pending, submit, field, empty: !answer };
}

/**
 * @param {{
 *   questions: object[], answering: Map<string, {pending?: boolean, error?: string}>,
 *   onAnswer: (q: object, answer: {choice?: number, text?: string}) => void,
 *   sessionLabel: (ref: {machineId, sessionId}) => string,
 *   onOpenSession: (ref: {machineId, sessionId}) => void, written: Map<string, string>,
 * }} props
 */
export default function QuestionCards({ questions, answering, onAnswer, sessionLabel, onOpenSession, written }) {
  const justMoved = useJustMoved(questions);
  return questions.map(q => (
    <QuestionCard
      key={q.id} q={q} state={answering.get(q.id)} onAnswer={onAnswer} justMoved={justMoved}
      sessionLabel={sessionLabel} onOpenSession={onOpenSession} written={written}
    />
  ));
}

function QuestionCard({ q, state, onAnswer, justMoved, sessionLabel, onOpenSession, written }) {
  const T = useTheme();
  const t = useT();
  const { pending, submit, field, empty } = useWrittenAnswer(q, state, onAnswer, written);
  const btn = {
    padding: '8px 12px', borderRadius: T.radiusSm, cursor: pending ? 'default' : 'pointer',
    border: `1px solid ${T.borderAccent}`, background: T.accentDim, color: T.textPrimary,
    fontSize: T.fontBody, fontFamily: T.fontSans, textAlign: 'left', opacity: pending ? 0.6 : 1,
  };
  return (
    <div
      role="group"
      aria-label={t('messages.questionFrom', { session: sessionLabel(q.from) })}
      style={{
        pointerEvents: 'auto', display: 'flex', flexDirection: 'column', gap: '8px',
        padding: '12px', borderRadius: T.radiusMd, background: T.bgCard,
        border: `1px solid ${T.border}`,
        fontFamily: T.fontSans, color: T.textPrimary, wordBreak: 'break-word',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: T.fontCaption, color: T.textSecondary }}>
        <span style={{ width: '7px', height: '7px', borderRadius: '50%', background: T.danger, flexShrink: 0 }} />
        <button
          type="button" onClick={() => onOpenSession(q.from)} title={t('messages.openAskerTerminal')}
          style={{ background: 'none', border: 'none', padding: 0, color: T.accent, cursor: 'pointer', fontSize: 'inherit', fontFamily: 'inherit', textAlign: 'left' }}
        >{sessionLabel(q.from)}</button>
        <span style={{ whiteSpace: 'nowrap' }}>{t('messages.asksYou')}</span>
      </div>
      <div data-question style={{ fontSize: '0.92rem', lineHeight: 1.5, whiteSpace: 'pre-wrap', maxHeight: '12em', overflowY: 'auto' }}>
        {q.question}
      </div>
      {q.options.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
          {q.options.map((o, i) => (
            <button key={o} type="button" disabled={pending} onClick={() => { if (!justMoved()) onAnswer(q, { choice: i }); }} style={btn}>{o}</button>
          ))}
        </div>
      )}
      <div style={{ display: 'flex', gap: '6px' }}>
        <input
          {...field}
          aria-label={t('messages.answerWritePlaceholder')}
          placeholder={q.options.length ? t('messages.answerOrWritePlaceholder') : t('messages.answerWritePlaceholder')}
          style={{
            flex: 1, minWidth: 0, padding: '8px 10px', borderRadius: T.radiusSm,
            border: `1px solid ${T.border}`, background: T.bgInput, color: T.textPrimary,
            fontSize: '16px', fontFamily: T.fontSans,
          }}
        />
        <button type="button" disabled={pending || empty} onClick={submit} style={{ ...btn, flexShrink: 0 }}>{t('messages.send')}</button>
      </div>
      {state?.error && (
        <div role="alert" style={{ fontSize: T.fontCaption, color: T.danger }}>{answerErrorText(t, state.error)}</div>
      )}
    </div>
  );
}

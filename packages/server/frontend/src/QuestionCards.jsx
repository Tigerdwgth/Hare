import { useState } from 'react';
import { useTheme } from './theme';

// agent 向人提的问题（relay 的 agent-questions.js，docs/session-messaging.md 3.7 节）：一张卡片一个问题，
// 选项是按钮，也可以不选、自己写一句。答完 relay 把回答粘回提问的会话，卡片随 session_question(removed) 消失。
// 桌面版（右上角浮层）与手机版（会话列表顶上）共用；外层的定位由调用方决定。

const ERRORS = {
  already_answered: '这个问题已经有人答过了',
  not_found: '这个问题已经不在了（答过了，或会话停了）',
  bad_choice: '选项不存在',
  bad_answer: '回答不能为空，也不能超过 2000 字',
  offline: '还没连上服务器，稍后再试',
};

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
  const [text, setText] = useState('');
  const md = size === 'md';
  const pending = !!state?.pending;
  const submitText = () => {
    const t = text.trim();
    if (t && !pending) onAnswer(q, { text: t });
  };
  const btn = {
    padding: md ? '8px 12px' : '4px 10px', borderRadius: T.radiusSm, cursor: pending ? 'default' : 'pointer',
    border: `1px solid ${T.borderAccent}`, background: T.accentDim, color: T.textPrimary,
    fontSize: md ? '0.88rem' : '0.76rem', fontFamily: T.fontSans, textAlign: 'left', opacity: pending ? 0.6 : 1,
  };
  return (
    <div
      role="group"
      aria-label={`${sessionLabel(q.from)} 的提问`}
      style={{
        pointerEvents: 'auto', display: 'flex', flexDirection: 'column', gap: md ? '8px' : '6px',
        padding: md ? '12px' : '10px 12px', borderRadius: T.radiusMd, background: T.bgCard,
        border: `1px solid ${T.danger}`, boxShadow: '0 4px 16px rgba(0,0,0,0.3)',
        fontFamily: T.fontSans, color: T.textPrimary, wordBreak: 'break-word',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: md ? '0.78rem' : '0.7rem', color: T.textSecondary }}>
        <span style={{ width: '7px', height: '7px', borderRadius: '50%', background: T.danger, flexShrink: 0 }} />
        {onOpenSession ? (
          <button
            type="button" onClick={() => onOpenSession(q.from)} title="打开这个会话的终端"
            style={{ background: 'none', border: 'none', padding: 0, color: T.accent, cursor: 'pointer', fontSize: 'inherit', fontFamily: 'inherit' }}
          >{sessionLabel(q.from)}</button>
        ) : <span>{sessionLabel(q.from)}</span>}
        <span>问你</span>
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
          placeholder={q.options.length ? '或者写一句…' : '写下你的回答…'}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); submitText(); } }}
          style={{
            flex: 1, minWidth: 0, padding: md ? '8px 10px' : '4px 8px', borderRadius: T.radiusSm,
            border: `1px solid ${T.border}`, background: T.bgInput, color: T.textPrimary,
            fontSize: md ? '16px' : '0.76rem', fontFamily: T.fontSans,
          }}
        />
        <button type="button" disabled={pending || !text.trim()} onClick={submitText} style={{ ...btn, flexShrink: 0 }}>发送</button>
      </div>
      {state?.error && (
        <div role="alert" style={{ fontSize: '0.72rem', color: T.danger }}>{ERRORS[state.error] || `回答没送出去：${state.error}`}</div>
      )}
    </div>
  );
}

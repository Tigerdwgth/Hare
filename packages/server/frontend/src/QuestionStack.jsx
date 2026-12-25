import { useState } from 'react';
import { useTheme } from './theme';
import { useT } from './i18n/react';
import { answerErrorText, useJustMoved, useQuestionCollapse, useWrittenAnswer } from './QuestionCards';
import { Icon } from './icons';

// 桌面主区顶上的提问条（docs/session-messaging.md 3.7 节）。它占终端的高度，所以一个问题只有两行：
// 谁问的什么（最多两行，点一下看全文），下面是选项和「写一句…」。收起后只剩一枚写着几个问题的按钮。

// auto-fill：列宽不随问题的个数变，来了新问题，原来那张的选项还在原处
const COLUMNS = 'repeat(auto-fill, minmax(min(100%, 400px), 1fr))';

export default function QuestionStack({ questions, answering, onAnswer, sessionLabel, onOpenSession }) {
  const T = useTheme();
  const t = useT();
  const { shown, collapse, expand } = useQuestionCollapse(questions);
  const justMoved = useJustMoved(shown);
  if (!questions.length) return null;
  const folded = questions.length - shown.length;
  return (
    <section
      data-question-dock aria-label={t('messages.pendingQuestions', { count: questions.length })}
      onClickCapture={e => { if (justMoved()) e.stopPropagation(); }}
      style={{
        display: 'grid', gap: 4, maxHeight: '34%', minHeight: 0, overflowY: 'auto', flex: '0 1 auto',
        padding: '4px 8px', borderBottom: `1px solid ${T.border}`, background: T.bgPanel,
      }}
    >
      {shown.length > 0 && <div style={{ display: 'grid', gridTemplateColumns: COLUMNS, gap: 8 }}>
        {shown.map((q, i) => <BarCard key={q.id} q={q} state={answering.get(q.id)} onAnswer={onAnswer}
          sessionLabel={sessionLabel} onOpenSession={onOpenSession} onFold={i ? undefined : collapse} />)}
      </div>}
      {folded > 0 && <button type="button" onClick={expand} aria-expanded={false} style={{
        justifySelf: 'start', display: 'inline-flex', alignItems: 'center', gap: 6,
        padding: '4px 10px', borderRadius: T.radiusPill, border: `1px solid ${T.border}`, background: T.bgCard,
        color: T.accent, fontSize: T.fontCaption, fontFamily: T.fontSans, cursor: 'pointer',
      }}>{t('messages.pendingQuestions', { count: folded })}<Icon name="chevron-right" size={12} /></button>}
    </section>
  );
}

// 一行字 20px 高，点得到的地方上下各多 4px：用透明边框，不用内边距，否则被截掉的第三行会从里面露出来
const TALL_TARGET = { minHeight: 0, border: '0 solid transparent', borderWidth: '4px 0', margin: '-4px 0', padding: 0, background: 'none', cursor: 'pointer', font: 'inherit', textAlign: 'left' };
const TWO_LINES = { display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 2, overflow: 'hidden' };

function BarCard({ q, state, onAnswer, sessionLabel, onOpenSession, onFold }) {
  const T = useTheme();
  const t = useT();
  const { pending, submit, field, empty } = useWrittenAnswer(q, state, onAnswer);
  const [whole, setWhole] = useState(false);
  // 没有选项的问题直接给输入框；自己不抢焦点，点「写一句…」打开的才放进光标
  const [writing, setWriting] = useState(!q.options.length);
  const session = sessionLabel(q.from);
  const button = {
    minHeight: T.controlSize, padding: '3px 10px', borderRadius: T.radiusSm, border: `1px solid ${T.borderAccent}`, background: 'none',
    color: T.textPrimary, fontSize: T.fontCaption, fontFamily: T.fontSans, textAlign: 'left',
    cursor: pending ? 'default' : 'pointer', opacity: pending ? 0.6 : 1,
  };
  // 只展开、不收回：展开后就是普通文字，能拖选、能双击选词，选项也不会挪到指针下面来。整条收起再打开又是两行
  const expandable = !whole && {
    role: 'button', tabIndex: 0, 'aria-expanded': false,
    onClick: () => { if (getSelection().isCollapsed) setWhole(true); },
    onKeyDown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setWhole(true); } },
  };
  return (
    <div role="group" aria-label={t('messages.questionFrom', { session })} style={{
      display: 'flex', gap: 8, padding: '4px 4px 4px 10px', borderRadius: T.radiusMd, background: T.bgCard,
      border: `1px solid ${T.border}`, fontFamily: T.fontSans, color: T.textPrimary,
    }}>
      <div style={{ flex: 1, minWidth: 0, display: 'grid', alignContent: 'start', gap: 4 }}>
        <div style={{ display: 'flex', gap: 6, fontSize: T.fontBody, lineHeight: '20px' }}>
          <span aria-hidden="true" style={{ width: 7, height: 7, marginTop: 7, borderRadius: '50%', background: T.danger, flexShrink: 0 }} />
          <button type="button" onClick={() => onOpenSession(q.from)} title={`${session}\n${t('messages.openAskerTerminal')}`}
            style={{ ...TALL_TARGET, alignSelf: 'flex-start', flexShrink: 0, maxWidth: '35%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: T.accent }}>{session}</button>
          <div data-question tabIndex={-1} {...expandable}
            style={{ ...TALL_TARGET, flex: 1, minWidth: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', ...(whole ? { cursor: 'text' } : TWO_LINES) }}>{q.question}</div>
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          {q.options.map((option, i) => <button key={option} type="button" disabled={pending} onClick={() => onAnswer(q, { choice: i })} style={button}>{option}</button>)}
          {writing ? <span style={{ flex: '1 1 220px', minWidth: 0, display: 'flex', gap: 6 }}>
            <input {...field} autoFocus={q.options.length > 0} aria-label={t('messages.answerWritePlaceholder')} placeholder={t('messages.answerWritePlaceholder')} style={{
              flex: 1, minWidth: 0, minHeight: T.controlSize, padding: '3px 8px', borderRadius: T.radiusSm,
              border: `1px solid ${T.border}`, background: T.bgInput, color: T.textPrimary, fontSize: T.fontCaption, fontFamily: T.fontSans,
            }} />
            <button type="button" disabled={pending || empty} onClick={submit} style={{ ...button, flexShrink: 0 }}>{t('messages.send')}</button>
          </span> : <button type="button" disabled={pending} onClick={() => setWriting(true)} style={{ ...button, borderColor: T.borderHover, color: T.textSecondary }}>{t('messages.answerWrite')}</button>}
        </div>
        {state?.error && <div role="alert" style={{ fontSize: T.fontCaption, color: T.danger }}>{answerErrorText(t, state.error)}</div>}
      </div>
      {onFold && <button type="button" onClick={onFold} aria-expanded aria-label={t('messages.foldQuestions')} title={t('messages.foldQuestions')} style={{
        alignSelf: 'flex-start', flexShrink: 0, width: T.controlSize, height: T.controlSize, padding: 0, border: 0, borderRadius: T.radiusSm,
        background: 'none', color: T.textMuted, cursor: 'pointer', display: 'grid', placeItems: 'center',
      }}><Icon name="chevron-down" size={14} /></button>}
    </div>
  );
}

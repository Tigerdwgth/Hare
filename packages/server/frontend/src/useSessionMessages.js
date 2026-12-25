import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { isSameSession, sessionKey } from './session-key';
import { useLocale } from './i18n/react';
import { sessionRefLabel } from './session-list-utils';
import {
  EMPTY_MESSAGE_STATE, LIST_LIMIT, applyMessageEvent, sortedMessages, groupThreads,
  sessionBadges, totalUnread, readReceipts, applyQuestionEvent, sortedQuestions,
} from './session-messages';

// 会话间消息的连接侧：桌面版 Dashboard 与手机版 useRelay 共用（逻辑本体在 session-messages.js）。
//
// 用法：连接回调里先把消息交给 handleMessage（认识就吃掉、返回 true）；连上（wsReady 变真）时
// 这里自己发一次 list_session_messages —— 重连后也会重拉一份全量，断线期间漏掉的推送就补回来了。
// handleMessage 只用函数式更新、不读闭包，建连那一刻拿到的引用一直可用。

/**
 * @param {(payload: object) => boolean} send 连接开着才发，返回是否发出去了（须是稳定引用）
 * @param {boolean} wsReady
 * @param {object[]} activeSessions 当前用户看得见的会话（判断「接收会话是不是自己的」、显示会话名）
 */
export default function useSessionMessages(send, wsReady, activeSessions) {
  const [state, setState] = useState(EMPTY_MESSAGE_STATE);
  const sentReceiptsRef = useRef(new Set());
  // agent 向人提的问题（id → question）与回答的回执（questionId → { pending } | { error }）
  const [questionMap, setQuestionMap] = useState(() => new Map());
  const [answering, setAnswering] = useState(() => new Map());
  const connection = useRef(0);

  const handleMessage = useCallback((msg) => {
    if (msg.type === 'session_questions' || msg.type === 'session_question') {
      setQuestionMap(prev => applyQuestionEvent(prev, msg));
      if (msg.type === 'session_questions') {
        const current = connection.current;
        setAnswering(prev => new Map([...prev].filter(([, entry]) => entry.connection === current)));
      }
      return true;
    }
    if (msg.type === 'session_question_result') {
      setAnswering(prev => {
        const next = new Map(prev);
        if (msg.error) next.set(msg.questionId, { error: msg.error, connection: connection.current });
        else next.delete(msg.questionId);
        return next;
      });
      return true;
    }
    if (msg.type !== 'session_messages' && msg.type !== 'session_message') return false;
    setState(prev => applyMessageEvent(prev, msg));
    return true;
  }, []);

  /** 重拉一份全量列表（连上时自动调；可见范围变了也要调 —— relay 切范围时不重推消息列表）。 */
  const refresh = useCallback(() => {
    send({ type: 'list_session_questions' });   // 旧 relay 不认，静默丢弃
    return send({ type: 'list_session_messages', limit: LIST_LIMIT });
  }, [send]);

  /** 回答一个问题：choice = 选项下标，或 text = 自己写的一句话。结果由 session_question / _result 推回。 */
  const answerQuestion = useCallback((q, { choice, text }) => {
    const sent = send({
      type: 'answer_session_question', requestId: q.id, machineId: q.from.machineId, sessionId: q.from.sessionId,
      questionId: q.id, ...(Number.isInteger(choice) ? { choice } : { text }),
    });
    const entry = { connection: connection.current, ...(sent ? { pending: true } : { error: 'offline' }) };
    setAnswering(prev => new Map(prev).set(q.id, entry));
  }, [send]);

  useEffect(() => {
    if (wsReady) refresh();
    else {
      connection.current++;
      sentReceiptsRef.current.clear();
    }
  }, [wsReady, refresh]);

  useEffect(() => {
    for (const id of sentReceiptsRef.current) {
      const message = state.byId.get(id);
      if (!message || message.seen) sentReceiptsRef.current.delete(id);
    }
  }, [state.byId]);

  const previousLabels = useRef(new Map());
  const labels = useMemo(() => {
    const map = new Map();
    for (const s of activeSessions) map.set(sessionKey(s.machineId, s.sessionId), sessionRefLabel(s, s));
    const previous = previousLabels.current;
    if (previous.size === map.size && [...map].every(([key, label]) => previous.get(key) === label)) return previous;
    return map;
  }, [activeSessions]);
  useLayoutEffect(() => { previousLabels.current = labels; }, [labels]);

  const canSee = useCallback(
    (machineId, sessionId) => labels.has(sessionKey(machineId, sessionId)),
    [labels]
  );

  // 徽标里的排队原因（queuedReasons）是按当前语言取好的文字：换语言要重算
  const locale = useLocale();
  const messages = useMemo(() => sortedMessages(state), [state]);
  const threads = useMemo(() => groupThreads(messages), [messages]);
  const previousBadges = useRef(new Map());
  const badges = useMemo(
    () => sessionBadges(messages, canSee, state.hasMore ? state.serverUnread : null, previousBadges.current),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- locale 不进函数体，换语言时让排队原因重新取词
    [messages, canSee, state.hasMore, state.serverUnread, locale]
  );
  useLayoutEffect(() => { previousBadges.current = badges; }, [badges]);
  const unreadTotal = useMemo(() => totalUnread(badges), [badges]);

  /** 「机器短名/会话名」：会话还在列表里就用列表里的标题，不在了用 sessionId 去前缀。 */
  const sessionLabel = useCallback(
    (ref) => labels.get(sessionKey(ref.machineId, ref.sessionId)) ?? sessionRefLabel(null, ref),
    [labels]
  );

  /** 提问卡片上的会话名。卡片是自己弹出来的，和通知一样不带 agent 的标题（它概括的是用户的提问）。 */
  const questionLabel = useCallback((ref) => {
    const session = activeSessions.find(s => isSameSession(s, ref.machineId, ref.sessionId));
    return sessionRefLabel(session && { ...session, title: undefined }, ref);
  }, [activeSessions]);

  /** 用户在页面上看到了这些消息：给其中发往自己会话、还没看过的发已读。 */
  const markSeen = useCallback((list) => {
    for (const r of readReceipts(list, canSee)) {
      const messageIds = r.messageIds.filter(id => !sentReceiptsRef.current.has(id));
      if (messageIds.length && send({ type: 'mark_messages_seen', ...r, messageIds })) {
        for (const id of messageIds) sentReceiptsRef.current.add(id);
      }
    }
  }, [canSee, send]);

  const questions = useMemo(() => sortedQuestions(questionMap), [questionMap]);

  return {
    available: state.loaded,
    messages, threads, badges, unreadTotal, hasMore: state.hasMore,
    handleMessage, markSeen, sessionLabel, questionLabel, canSee, refresh,
    questions, answering, answerQuestion,
  };
}

import { useEffect, useState } from 'react';
import { parseWsMessage } from './ws-message';
import { describeServerMessage } from './i18n/server-errors';
import { t } from './i18n';

export type SkillContext = {
  ws: WebSocket | null;
  machineId: string;
  sessionId: string;
  harness?: string;
  supportsSkills: boolean;
};
export type AgentSkill = {
  name: string; description: string; descriptionZh?: string; invocation?: 'codex-skill' | 'gemini-skill';
};
export type Targets = { sessions: { machineId: string; sessionId: string }[]; machines: string[] };
type Reply = { skills: AgentSkill[] } | Targets | { error: string };
export type Trigger = '/' | '@' | '#';

export function useMenuData({ ws, machineId, sessionId, harness, supportsSkills }: SkillContext, trigger: Trigger) {
  const [reply, setReply] = useState<Reply | null>(null);
  const response = trigger === '/' ? 'agent_skills' : 'composer_targets';
  useEffect(() => {
    setReply(null);
    if (response === 'agent_skills' && (!supportsSkills || harness === 'shell')) return;
    const disconnected = () => setReply({ error: t('dashboard.notConnected') });
    if (!ws || ws.readyState !== WebSocket.OPEN) { disconnected(); return; }
    const requestId = crypto.getRandomValues(new Uint32Array(4)).join('-');
    const receive = (event: MessageEvent) => {
      const msg = parseWsMessage(event);
      if (msg?.type !== response || msg.requestId !== requestId || msg.machineId !== machineId || msg.sessionId !== sessionId) return;
      setReply(msg.code ? { error: describeServerMessage(msg, t('dashboard.unknownError')) } : msg);
    };
    ws.addEventListener('message', receive);
    ws.addEventListener('close', disconnected);
    ws.send(JSON.stringify({
      type: response === 'agent_skills' ? 'list_agent_skills' : 'list_composer_targets', machineId, sessionId, requestId,
    }));
    return () => {
      ws.removeEventListener('message', receive);
      ws.removeEventListener('close', disconnected);
    };
  }, [ws, machineId, sessionId, harness, supportsSkills, response]);
  return reply;
}

export interface MenuToken { trigger: Trigger; query: string; start: number; end: number }
export function tokenAt(input: HTMLTextAreaElement): MenuToken | null {
  const { value, selectionStart: caret, selectionEnd } = input;
  if (caret !== selectionEnd) return null;
  const match = /(?:^|\s)([/@#])([^\s]*)$/u.exec(value.slice(0, caret));
  if (!match) return null;
  const query = match[2];
  const tail = /^\S*/u.exec(value.slice(caret))![0];
  return { trigger: match[1] as Trigger, query, start: caret - query.length - 1, end: caret + tail.length };
}

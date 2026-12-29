// Switching the model and the effort of the agent in a terminal, the way each of them takes it (docs/session-messaging.md, "Model and effort").
// Nothing here interrupts: Claude Code and Codex run these commands at once, also in the middle of a turn. So no Ctrl+C or Esc
// goes first, as it does before /clear. Ctrl+U only empties the line of the agent's own box: what stood there would be sent with the command.
import { useEffect, useState } from 'react';
import { describeServerMessage } from './i18n/server-errors';
import { t } from './i18n';
import { pasteBlock } from './terminal-io';
import { parseWsMessage } from './ws-message';

export interface AgentModels {
  model?: string; name?: string; effort?: string; effortFixedBy?: string;
  models: { id: string; name: string; efforts: string[] }[];
}
export interface ModelContext { ws: WebSocket | null; machineId: string; sessionId: string; harness?: string; supportsModel: boolean }

const CTRL_U = '\x15';

/** Agents whose commands take no value: these open their own lists. OpenCode's keys are its defaults, a leader and M, and Ctrl+T. */
export const OWN_PICKERS: Record<string, { model: string; effort: string }> = {
  opencode: { model: '\x18m', effort: '\x14' },
  agy: { model: `${CTRL_U}/model\r`, effort: `${CTRL_U}/effort\r` },
};

export const hasModelKey = ({ harness, supportsModel }: Pick<ModelContext, 'harness' | 'supportsModel'>): boolean =>
  !!harness && (harness in OWN_PICKERS || (supportsModel && (harness === 'claude' || harness === 'codex')));

const codexLine = (command: string) => `${CTRL_U}${pasteBlock(command)}\r`;

/** Codex takes both at once, and the effort in use stays when the new model knows it. */
export function modelInput(harness: string, id: string, { models, effort }: AgentModels): string {
  if (harness !== 'codex') return `${CTRL_U}/model ${id}\r`;
  const keeps = effort && models.find(m => m.id === id)?.efforts.includes(effort);
  return codexLine(`/model ${id}${keeps ? ` --reasoning=${effort}` : ''}`);
}

export const effortInput = (harness: string, effort: string): string =>
  (harness === 'codex' ? codexLine(`/model --reasoning=${effort}`) : `${CTRL_U}/effort ${effort}\r`);

/** Asked every time the choices open: the agent can be switched from its own terminal too. */
export function useAgentModels({ ws, machineId, sessionId, harness }: ModelContext): AgentModels | { error: string } | null {
  const [reply, setReply] = useState<AgentModels | { error: string } | null>(null);
  useEffect(() => {
    setReply(null);
    if (!harness || harness in OWN_PICKERS) return undefined;
    const disconnected = () => setReply({ error: t('dashboard.notConnected') });
    if (!ws || ws.readyState !== WebSocket.OPEN) { disconnected(); return undefined; }
    const requestId = crypto.getRandomValues(new Uint32Array(4)).join('-');
    const receive = (event: MessageEvent) => {
      const msg = parseWsMessage(event);
      if (msg?.type !== 'agent_model' || msg.requestId !== requestId) return;
      setReply(msg.code ? { error: describeServerMessage(msg, t('dashboard.unknownError')) } : msg);
    };
    ws.addEventListener('message', receive);
    ws.addEventListener('close', disconnected);
    ws.send(JSON.stringify({ type: 'read_agent_model', machineId, sessionId, requestId }));
    return () => {
      ws.removeEventListener('message', receive);
      ws.removeEventListener('close', disconnected);
    };
  }, [ws, machineId, sessionId, harness]);
  return reply;
}

// lib/messaging/index.js
// 把会话间消息挂到 daemon 的机器连接（WsClient）上：本机 socket 服务 + 投递器 + 读输出。
//
// WsClient 只负责两件事：收到这几类 relay 消息时交给这里（handleRelayMessage），
// 以及把 hook 事件 / 人工输入 / 连接状态通知过来。判定逻辑都不在 ws-client 里。
const { createMessagingEndpoint } = require('./daemon-endpoint');
const { createDelivery } = require('./delivery');
const { captureSession } = require('./capture');
const { getMessagingSocketPath } = require('./socket-path');
const { MessagingError } = require('./protocol');
const { loadConfig } = require('../config');

/** relay → 开发机的消息里归这里处理的类型（ws-client 据此分发）。 */
const RELAY_TYPES = new Set(['relay_hello', 'agent_result', 'msg_deliver', 'msg_cancel', 'pty_capture']);

/**
 * @param {import('../ws-client').WsClient} wsClient
 * @param {{ socketPath?: string, loadConfig?: Function }} opts
 */
function attachMessaging(wsClient, opts = {}) {
  const socketPath = opts.socketPath || getMessagingSocketPath();
  const readConfig = opts.loadConfig || loadConfig;
  const send = (msg) => wsClient._sendIfOpen(msg);
  const connected = () => wsClient.isConnected();

  const delivery = createDelivery({
    send,
    connected,
    hookOf: (sessionId) => wsClient.hookInfo(sessionId),
    humanInputAt: (sessionId, real) => wsClient.humanInputAt(sessionId, real),
    renaming: () => wsClient.renaming,
  });

  const endpoint = createMessagingEndpoint({
    socketPath,
    send,
    connected,
    localInfo: ({ sessionId }) => ({
      agent: wsClient.hookInfo(sessionId)?.agent,
      turnMessageIds: delivery.turnMessageIds(sessionId),
    }),
  });

  async function onCapture(msg) {
    let result;
    try {
      result = await captureSession({
        sessionId: msg.sessionId,
        lines: msg.lines,
        pane: msg.pane,
        agentPane: wsClient.hookInfo(msg.sessionId)?.pane,
        config: readConfig(),
        sessionEntries: () => wsClient.sessionEntries(),
      });
    } catch (e) {
      const err = e instanceof MessagingError ? e : new MessagingError('internal', e.message);
      return send({ type: 'pty_capture_result', requestId: msg.requestId, error: err.toJSON() });
    }
    send({ type: 'pty_capture_result', requestId: msg.requestId, ...result, phase: wsClient.hookInfo(msg.sessionId)?.phase || 'unknown' });
  }

  const hub = {
    socketPath,
    RELAY_TYPES,
    listen: () => endpoint.listen(),
    close: () => { delivery.stop(); return endpoint.close(); },

    handleRelayMessage(msg) {
      if (msg.type === 'relay_hello') endpoint.onRelayHello(msg);
      else if (msg.type === 'agent_result') endpoint.onAgentResult(msg);
      else if (msg.type === 'msg_deliver') delivery.enqueue(msg);
      else if (msg.type === 'msg_cancel') delivery.cancel(msg.messageId);
      else if (msg.type === 'pty_capture') void onCapture(msg);
    },
    firstPrompt: (sessionId, agent, first) => delivery.first(sessionId, agent, first),
    onHookEvent: (evt) => delivery.onHookEvent(evt),
    onHumanInput: (sessionId) => delivery.onHumanInput(sessionId),
    rename: (oldId, newId) => delivery.rename(oldId, newId),
    onSessionsChanged: () => delivery.onSessionsChanged(),
    onDisconnected() {
      endpoint.onDisconnected();
      delivery.onDisconnected();
    },
    _delivery: delivery,
    _endpoint: endpoint,
  };
  wsClient.attachMessaging(hub);
  return hub;
}

module.exports = { attachMessaging, RELAY_TYPES };

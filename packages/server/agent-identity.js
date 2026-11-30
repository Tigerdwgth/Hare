// packages/server/agent-identity.js
// agent 发起的请求的代理身份与判权（docs/session-messaging.md 4.2 节；docs/agent-tasks.md 2.4 节）。
// 会话间消息（agent-messaging.js）与任务看板（agent-tasks.js）共用这一份，不各写一套。
//
// 身份：请求只能经开发机连接进来，machineId 由台账决定（relay.js authenticateMachine），
// 调用方会话必须在这台机器最近一次 active_sessions 里；**代理身份 = 该会话在归属台账里的主人**，
// 无主会话按机器的 defaultOwner（machine-tokens.js），都没有就拒绝（no_owner）。
// 判权一律走 session-owners.canAccess 且按 ownOnly（隐藏他人会话）语义 —— 管理员的 agent 也碰不到别人的会话。
const owners = require('./session-owners');
const machineTokens = require('./machine-tokens');
const { getRole } = require('./auth');

class AgentError extends Error {
  /** @param extra 附加进 error 对象的字段（如 conflict 的 status / assignee / version） */
  constructor(code, message, hint, extra) {
    super(message);
    this.code = code;
    this.hint = hint;
    this.extra = extra;
  }
}

const str = (v) => typeof v === 'string' && v.length > 0;
const sessionIdOf = (s) => s?.sessionId || s?.id || null;

/** 无主会话按机器的 defaultOwner 认定；返回 { owner, source } 或 null。 */
function effectiveOwner(machineId, sessionId) {
  const ledger = owners.getOwner(machineId, sessionId);
  if (ledger) return { owner: ledger, source: 'ledger' };
  const def = machineTokens.getDefaultOwner(machineId);
  return def ? { owner: def, source: 'defaultOwner' } : null;
}

/**
 * 被「共用账号只能触达本机」挡住时给的出路。relay 侧的错误 / 结果里带着它，只升级 relay 就能看到
 * （CLI 里同样的话在 lib/messaging/cli.js，要随 daemon 部署）。
 */
const SHARED_ACCOUNT_HINT = '这台机器上有多个用户的会话共用一个 Unix 账号，它发起的 agent 请求只能触达本机会话。'
  + '要触达其他机器：让管理员在 Dashboard 的开发机面板（🖥）为这台机器打开「信任共用账号」'
  + '（PUT /api/machines/<机器>/trust-shared-account，只在这些用户互相信任时打开），或给每个用户用独立的系统账号与 daemon';

/**
 * 这台机器上的会话属于不止一个人（纯检测，不看信任开关）：同一 Unix 账号下的进程能互相冒充（消息设计 4.2 节）。
 * 迁移目标的硬条件（migrations.js）与机器面板的状态提示用它。
 */
function isSharedAccount(relay, machineId) {
  const set = new Set();
  for (const s of relay.machines.get(machineId)?.sessions || []) {
    const eff = effectiveOwner(machineId, sessionIdOf(s));
    if (eff) set.add(eff.owner);
    if (set.size > 1) return true;
  }
  return false;
}

/** 这台机器发起的 agent 请求是否只能触达本机：被判为共用账号，且管理员没有信任它（machine-tokens.js）。 */
function isRestrictedToLocal(relay, machineId) {
  return !machineTokens.getTrustSharedAccount(machineId) && isSharedAccount(relay, machineId);
}

/** 认定调用方：会话必须在这台机器最近一次上报的列表里，且有主人（台账或 defaultOwner）。 */
function resolveCaller(relay, machineId, msg) {
  const sessionId = msg.fromSessionId;
  const m = relay.machines.get(machineId);
  if (!str(sessionId) || !m?.sessionsKnown || !relay._machineHasSession(machineId, sessionId)) {
    throw new AgentError('not_in_session', '调用方会话不在这台机器最近一次上报的会话列表里',
      '新建的会话要等几秒才出现在列表里，稍后重试');
  }
  const eff = effectiveOwner(machineId, sessionId);
  const role = eff && getRole(eff.owner);
  if (!eff || !role) {
    throw new AgentError('no_owner', '这个会话没有主人，无法认定代理身份',
      '在 Dashboard 打开 / 认领这个会话，或让管理员给这台机器配置默认主人（PUT /api/machines/<机器>/default-owner）');
  }
  return {
    machineId, sessionId, principal: eff.owner, ownerSource: eff.source,
    user: { username: eff.owner, role }, shared: isRestrictedToLocal(relay, machineId),
  };
}

/**
 * 调用方的代理身份能不能触达这个会话（不看会话是否存在）。
 * caller.shared = 只能触达本机（共用账号且未被信任）；信任后只剩下面按主人身份的 ownOnly 判权，一条不放松。
 */
function canReach(caller, machineId, sessionId) {
  if (caller.shared && machineId !== caller.machineId) return false;
  if (!owners.getOwner(machineId, sessionId)) {
    const def = machineTokens.getDefaultOwner(machineId);
    if (def) return def === caller.principal || owners.getShares(machineId, sessionId).includes(caller.principal);
  }
  return owners.canAccess(caller.user, machineId, sessionId, { ownOnly: true });
}

/** 这次够不着是不是被「共用账号只能触达本机」挡的；是就返回出路提示。只看机器，不透露目标会话是否存在。 */
function reachHint(caller, machineId) {
  return caller.shared && machineId !== caller.machineId ? SHARED_ACCOUNT_HINT : undefined;
}

module.exports = {
  AgentError, effectiveOwner, isSharedAccount, isRestrictedToLocal, resolveCaller, canReach, reachHint, sessionIdOf,
  SHARED_ACCOUNT_HINT,
};

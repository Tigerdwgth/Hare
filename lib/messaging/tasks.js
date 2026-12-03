// lib/messaging/tasks.js
// 任务看板（docs/agent-tasks.md 第 3 节）在开发机这一侧的请求构造：本机 socket 的 task_* / suggest_target 方法
// → 发给 relay 的 agent_task_* / agent_suggest_target 消息体（线上字段以三方契约 §2 为准）。
//
// 与消息方法（daemon-endpoint.js 的 BUILDERS）同一个写法：这里只做参数解析与收口（任务号、ref、取值范围），
// 判权、状态机、限流全在 relay（packages/server/agent-tasks.js），入口不做任何判定。
const P = require('./protocol');

const str = (v) => typeof v === 'string' && v.length > 0;
const bad = (message, hint) => new P.MessagingError('bad_request', message, hint);

function taskId(p) {
  if (!str(p.id)) throw bad('缺少任务号（例如 T-42）', '用 `hare task ls` 查看任务号');
  return p.id;
}

function requiredWorkerName(name) {
  if (!P.workerSessionName(name)) {
    throw bad('请给 worker 起一个说明用途的会话名（name），例如 --name "登录页修复"');
  }
  return name;
}

function optText(v, name) {
  if (v == null) return undefined;
  if (typeof v !== 'string') throw bad(`${name} 必须是字符串`);
  if (v.length > P.MAX_TEXT) throw bad(`${name} 超过 ${P.MAX_TEXT} 字（当前 ${v.length}）`);
  return v;
}

function optEnum(v, values, name) {
  if (v == null) return undefined;
  if (!values.includes(v)) throw bad(`${name} 只能是 ${values.join(' / ')}: ${v}`);
  return v;
}

function optBool(v, name) {
  if (v == null) return undefined;
  if (typeof v !== 'boolean') throw bad(`${name} 必须是 true / false`);
  return v;
}

/** 字符串列表：数组或逗号分隔的字符串（命令行 --status todo,in_progress）。 */
function strList(v, name) {
  if (v == null) return [];
  const list = Array.isArray(v) ? v : String(v).split(',').map(s => s.trim()).filter(Boolean);
  if (!list.every(str)) throw bad(`${name} 必须是字符串列表`);
  return list;
}

/** requirements：{ machine?, agent?, cwd?, gpu?: { minFreeMB } }。字段的取值由 relay 校验，这里只认形状。 */
function optRequirements(v) {
  if (v == null) return undefined;
  if (typeof v !== 'object' || Array.isArray(v)) throw bad('requirements 必须是对象');
  return v;
}

function graphFields(p) {
  const fields = {};
  if (p.parentId !== undefined) {
    if (p.parentId !== null && !str(p.parentId)) throw bad('parentId 必须是任务号或 null');
    fields.parentId = p.parentId;
  }
  if (p.blockedBy !== undefined) fields.blockedBy = strList(p.blockedBy, 'blockedBy');
  return fields;
}

const TASK_BUILDERS = {
  task_list: (p) => {
    const status = strList(p.status, 'status');
    for (const s of status) optEnum(s, P.TASK_STATUSES, 'status');
    return {
      type: 'agent_task_list',
      filter: {
        status: status.length ? status : undefined,
        mine: optBool(p.mine, 'mine'),
        query: str(p.query) ? p.query : undefined,
        includeDone: optBool(p.includeDone, 'includeDone'),
      },
    };
  },
  task_get: (p) => ({ type: 'agent_task_get', id: taskId(p) }),
  task_create: (p) => {
    if (!str(p.title) || !p.title.trim()) throw bad('任务标题不能为空');
    if (p.title.length > P.MAX_TITLE) throw bad(`任务标题超过 ${P.MAX_TITLE} 字`);
    return {
      type: 'agent_task_create',
      title: p.title,
      body: optText(p.body, 'body'),
      assignTo: p.assignTo == null ? undefined : P.parseAssignTarget(p.assignTo),
      reviewer: P.parseReviewer(p.reviewer),
      priority: optEnum(p.priority, P.PRIORITIES, 'priority'),
      requirements: optRequirements(p.requirements),
      auto: optBool(p.auto, 'auto'),
      ...graphFields(p),
    };
  },
  task_fanout: (p) => {
    if (!Array.isArray(p.children) || !p.children.length) throw bad('children 必须是非空子任务列表');
    const children = p.children.map(child => {
      if (!child || !str(child.key)) throw bad('每个子任务都需要 key');
      const { type, ...task } = TASK_BUILDERS.task_create(child);
      return { ...task, key: child.key };
    });
    return { type: 'agent_task_fanout', title: p.title, parentId: p.parentId, children };
  },
  spawn: (p) => ({ type: 'agent_spawn', taskId: taskId({ id: p.taskId }), name: requiredWorkerName(p.name) }),
  task_claim: (p) => {
    const allowMultiple = optBool(p.allowMultiple, 'allowMultiple');
    if (p.next === true) {
      return { type: 'agent_task_claim', next: true, filter: { query: str(p.query) ? p.query : undefined }, allowMultiple };
    }
    return { type: 'agent_task_claim', id: taskId(p), allowMultiple };
  },
  task_update: (p) => {
    if (p.ifVersion != null && !Number.isInteger(p.ifVersion)) throw bad('ifVersion 必须是整数');
    return {
      type: 'agent_task_update',
      id: taskId(p),
      status: optEnum(p.status, P.TASK_STATUSES, 'status'),
      note: optText(p.note, 'note'),
      result: optText(p.result, 'result'),
      reviewer: P.parseReviewer(p.reviewer),
      handoffTo: p.handoffTo == null ? undefined : P.parseRef(p.handoffTo),
      ifVersion: p.ifVersion ?? undefined,
      ...graphFields(p),
    };
  },
  task_review: (p) => {
    if (!P.VERDICTS.includes(p.verdict)) throw bad(`verdict 只能是 ${P.VERDICTS.join(' / ')}`);
    return { type: 'agent_task_review', id: taskId(p), verdict: p.verdict, note: optText(p.note, 'note') };
  },
  task_suggest: (p) => (str(p.id)
    ? { type: 'agent_task_suggest', id: p.id }
    : { type: 'agent_task_suggest', requirements: optRequirements(p.requirements) || {} }),
  task_worker: (p) => {
    if (typeof p.on !== 'boolean') throw bad('on 必须是 true / false');
    return { type: 'agent_task_worker', on: p.on };
  },
  suggest_target: (p) => ({
    type: 'agent_suggest_target',
    purpose: optEnum(p.purpose, P.PURPOSES, 'purpose') || 'new_session',
    requirements: optRequirements(p.requirements),
  }),
};

module.exports = { TASK_BUILDERS, strList, requiredWorkerName };

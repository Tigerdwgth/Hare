// These are the agent-facing entry points. The protocol contract test checks
// their methods, MCP routes and arguments against the daemon's actual tables.
type Argument = string | string[] | number | boolean | Record<string, string | string[]>[];

function action<Id extends string>(
  id: Id, method: string, cli: string, args: Record<string, Argument> = {}, tool = `hare_${method}`,
) {
  return { id, method, tool, cli: `hare ${cli}`, args };
}

const a2a = [
  action('show', 'show', 'show "{path}"', { target: '{path}' }),
  action('docsAttach', 'docs', 'docs attach "{path}"', { action: 'attach', target: '{path}' }),
  action('docsList', 'docs', 'docs ls', { action: 'list' }),
  action('docsDetach', 'docs', 'docs detach "{path}"', { action: 'detach', target: '{path}' }),
  action('project', 'project', 'project'),
  action('whoami', 'whoami', 'msg whoami'),
  action('sessions', 'list_sessions', 'msg ls'),
  action('send', 'send', 'msg send @ -m "{message}"', { to: ['@'], text: '{message}' }),
  action('read', 'read_output', 'msg read @', { target: '@' }),
  action('waitReply', 'wait', 'msg wait "{messageId}"', { messages: ['{messageId}'] }),
  action('waitSession', 'wait', 'msg wait --session @ --until idle', { session: '@', until: 'idle' }),
  action('inbox', 'inbox', 'msg inbox'),
  action('reply', 'reply', 'msg reply "{messageId}" -m "{message}"', { id: '{messageId}', text: '{message}' }),
  action('ask', 'ask', 'msg ask -m "{question}"', { question: '{question}' }),
  action('sendPinned', 'send', 'msg send @pinned -m "{message}"', { to: ['@pinned'], text: '{message}' }),
  action('sendFolder', 'send', 'msg send "@folder:{folder}" -m "{message}"', { to: ['@folder:{folder}'], text: '{message}' }),
];

const orchestration = [
  action('taskList', 'task_list', 'task ls'),
  action('taskGet', 'task_get', 'task show "{taskId}"', { id: '{taskId}' }),
  action('taskCreate', 'task_create', 'task new -t "{title}"', { title: '{title}' }),
  action('taskAssign', 'task_create', 'task new -t "{title}" --assign @', { title: '{title}', assignTo: '@' }),
  action('taskAuto', 'task_create', 'task new -t "{title}" --assign auto', { title: '{title}', assignTo: 'auto' }),
  action('taskSubtask', 'task_create', 'task new -t "{title}" --parent "{taskId}" --assign auto', { title: '{title}', parentId: '{taskId}', assignTo: 'auto' }),
  action('taskFanout', 'task_fanout', 'task fanout -t "{title}" --children \'{children}\'', {
    title: '{title}',
    children: [{ key: 'a', title: '{title}', assignTo: '@' }, { key: 'b', title: '{title}', assignTo: 'auto', blockedBy: ['a'] }],
  }),
  action('taskLinks', 'task_update', 'task links "{taskId}" --blocked-by "{blockers}"', { id: '{taskId}', blockedBy: ['{blockers}'] }),
  action('spawn', 'spawn', 'task spawn "{taskId}" --name "{workerName}"', { taskId: '{taskId}', name: '{workerName}' }),
  action('taskClaim', 'task_claim', 'task claim "{taskId}"', { id: '{taskId}' }),
  action('taskNext', 'task_claim', 'task claim --next', { next: true }),
  action('taskNote', 'task_update', 'task note "{taskId}" -m "{note}"', { id: '{taskId}', note: '{note}' }),
  action('taskDone', 'task_update', 'task done "{taskId}" -m "{result}"', { id: '{taskId}', status: 'done', result: '{result}' }),
  action('taskReview', 'task_update', 'task review "{taskId}" --to @', { id: '{taskId}', status: 'in_review', reviewer: '@' }),
  action('taskHandoff', 'task_update', 'task handoff "{taskId}" --to @ -m "{note}"', { id: '{taskId}', handoffTo: '@', note: '{note}' }),
  action('taskRelease', 'task_update', 'task release "{taskId}"', { id: '{taskId}', status: 'todo' }),
  action('taskCancel', 'task_update', 'task cancel "{taskId}"', { id: '{taskId}', status: 'canceled' }),
  action('taskApprove', 'task_review', 'task approve "{taskId}"', { id: '{taskId}', verdict: 'approve' }),
  action('taskReject', 'task_review', 'task reject "{taskId}" -m "{changes}"', { id: '{taskId}', verdict: 'changes', note: '{changes}' }),
  action('taskSuggest', 'task_suggest', 'task suggest "{taskId}"', { taskId: '{taskId}' }, 'hare_suggest_target'),
  action('taskWait', 'wait', 'task wait "{taskId}" --until changed', { tasks: ['{taskId}'], until: 'task_changed' }),
  action('taskWaitDone', 'wait', 'task wait "{taskId}" --until done', { tasks: ['{taskId}'], until: 'task_done' }),
  action('workerOn', 'task_worker', 'task worker on', { on: true }),
  action('workerOff', 'task_worker', 'task worker off', { on: false }),
  action('machines', 'list_sessions', 'machines', { limit: 1 }),
  action('suggest', 'suggest_target', 'machines --suggest new', { purpose: 'new_session' }),
  action('migrationPlan', 'migrate', 'agents migrate @ --to # --dry-run', { action: 'plan', session: '@', to: '#' }),
  action('migrationStart', 'migrate', 'agents migrate @ --to #', { action: 'plan', session: '@', to: '#' }),
  action('migrationList', 'migrate', 'agents migrate status', { action: 'status' }),
  action('migrationStatus', 'migrate', 'agents migrate status "{migrationId}"', { action: 'status', id: '{migrationId}' }),
  action('migrationCancel', 'migrate', 'agents migrate cancel "{migrationId}"', { action: 'cancel', id: '{migrationId}' }),
  action('migrationRetry', 'migrate', 'agents migrate retry "{migrationId}"', { action: 'retry', id: '{migrationId}' }),
  action('annotationList', 'annotation', 'annotations list --machine # --path "{path}"', { action: 'list', machine: '#', path: '{path}' }, 'hare_annotation'),
  action('annotationRead', 'annotation', 'annotations read --machine # --path "{path}" --thread "{thread}"',
    { action: 'read', machine: '#', path: '{path}', thread: '{thread}' }, 'hare_annotation'),
  action('annotationReply', 'annotation', 'annotations reply --machine # --path "{path}" --thread "{thread}" -m "{message}"',
    { action: 'reply', machine: '#', path: '{path}', thread: '{thread}', text: '{message}' }, 'hare_annotation'),
  action('annotationResolve', 'annotation', 'annotations resolve --machine # --path "{path}" --thread "{thread}"',
    { action: 'resolve', machine: '#', path: '{path}', thread: '{thread}' }, 'hare_annotation'),
];

export const hareActions = [
  ...a2a.map(row => ({ ...row, group: 'a2a' as const })),
  ...orchestration.map(row => ({ ...row, group: 'orchestration' as const })),
];

export type HareAction = typeof hareActions[number];

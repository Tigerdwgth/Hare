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
  action('reply', 'reply', 'msg reply "{messageId}" -m "{message}"', { id: '{messageId}', text: '{message}' }),
];

const orchestration = [
  action('spawn', 'spawn', 'msg spawn "{workerName}" -m "{message}"', { name: '{workerName}', text: '{message}' }),
  action('machines', 'list_sessions', 'machines', { limit: 1 }),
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

import cli from './cli.js';
import protocol from './protocol.js';

const usage = 'hare project [--json]          这个会话所在的项目：项目文档、没做完的事、谁在做什么\n';

interface Place { machine: string; path: string; here: boolean; text?: string; truncated?: boolean; problem?: string }
interface Project {
  project: { name: string } | null;
  document: Place | { url: string; name: string; text?: string; truncated?: boolean; problem?: string } | { elsewhere: true; hint: string } | null;
  tasks: { id: string; title: string; status: string; assignee: string | null }[]; todos?: string[]; sharedAccountHint?: string;
  sessions: { ref: string; title: string; phase: string; self?: true }[]; directories: { machine: string; path: string }[];
}

function describe(document: Project['document']): string {
  if (!document) return '项目文档：还没有选，在项目页上选';
  if ('elsewhere' in document) return `项目文档不在这台机器上\n${document.hint}`;
  const { text, truncated, problem } = document;
  const place = 'url' in document ? `${document.name} ${document.url}` : document.here ? document.path : `${document.machine} 上的 ${document.path}`;
  if (problem) return `项目文档：${place}（读不到：${problem}）`;
  return text === undefined ? `项目文档：${place}` : `项目文档：${place}\n\n${text}${truncated ? '\n…（后面还有，看原文件）' : ''}\n`;
}

function render({ project, document, tasks, todos = [], sharedAccountHint, sessions, directories }: Project): string {
  if (!project) return '这个会话不在任何项目文件夹里';
  const block = (title: string, rows: string[]) => rows.length ? [`${title}：`, ...rows.map(row => `  ${row}`)] : [];
  return [
    `项目：${project.name}`, describe(document),
    ...block('没做完的任务', tasks.map(t => `${t.id}  ${t.status}  ${t.title}${t.assignee ? `  → ${t.assignee}` : ''}`)),
    ...block('待办', todos),
    ...block('会话', sessions.map(s => `${s.self ? '*' : ' '} ${s.ref}  ${s.phase}  「${s.title}」`)),
    ...block('目录', directories.map(d => `${d.machine}: ${d.path}`)),
    ...(sharedAccountHint ? [`待办和别的机器上的内容没有给出：${sharedAccountHint}`] : []),
  ].join('\n');
}

export function run(argv: string[]) {
  const commands = {
    show: ({ positional, opts }: { positional: string[]; opts: Record<string, string> }) => {
      if (positional.length || Object.keys(opts).some(flag => flag !== 'json')) throw new protocol.MessagingError('bad_request', usage.trim());
      return { method: 'project', params: {}, render };
    },
  };
  return cli.execute({ commands, usage, argv, defaultSub: 'show' });
}

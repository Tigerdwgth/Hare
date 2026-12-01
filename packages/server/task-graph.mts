import { AgentError } from './agent-identity.js';

interface TaskLinks {
  id: string;
  parentId: string | null;
  blockedBy: string[];
}

/** A parent cannot finish until its children finish, so both kinds of edges participate in cycle detection. */
export function validateGraph(existing: TaskLinks[], changes: TaskLinks[]): void {
  const tasks = new Map(existing.map(t => [t.id, t]));
  for (const t of changes) tasks.set(t.id, t);
  const waiting = new Map<string, number>();
  const unlocks = new Map<string, string[]>();
  for (const id of tasks.keys()) {
    waiting.set(id, 0);
    unlocks.set(id, []);
  }
  function edge(from: string, to: string) {
    if (!tasks.has(from) || !tasks.has(to)) throw new AgentError('not_found', '任务不存在或无权访问', undefined, undefined);
    waiting.set(to, waiting.get(to)! + 1);
    unlocks.get(from)!.push(to);
  }
  for (const t of tasks.values()) {
    if (t.parentId !== null) edge(t.id, t.parentId);
    for (const id of t.blockedBy) edge(id, t.id);
  }
  const ready = [...tasks.keys()].filter(id => waiting.get(id) === 0);
  let visited = 0;
  while (ready.length) {
    const id = ready.pop()!;
    visited++;
    for (const next of unlocks.get(id)!) {
      const count = waiting.get(next)! - 1;
      waiting.set(next, count);
      if (!count) ready.push(next);
    }
  }
  if (visited !== tasks.size) throw new AgentError('dependency_cycle', '子任务或依赖关系形成了环', undefined, undefined);
}

interface Report { id: string; title: string; result: string | null; latestReport: string | null }
export function childReports(parent: Report, children: Report[], limit: number): string[] {
  const heading = `# ${parent.id} ${parent.title}\n子任务全部完成`;
  const parts: string[] = [];
  let current = heading;
  for (const child of children) {
    const reports = [child.result, child.latestReport].filter((s): s is string => !!s);
    const line = `\n- ${child.id} ${child.title}${reports.length ? '：' + reports.map(s => s.slice(0, 500)).join(' / ') : ''}`;
    if (current.length + line.length > limit) { parts.push(current); current = heading; }
    current += line;
  }
  parts.push(current);
  return parts;
}

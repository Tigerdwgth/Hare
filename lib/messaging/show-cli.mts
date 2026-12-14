import cli from './cli.js';
import protocol from './protocol.js';

const usage = 'hare show <目标> [--title 标题] [--json]\n';

export function run(argv: string[]) {
  const commands = {
    show: ({ positional, opts }: { positional: string[]; opts: Record<string, string> }) => {
      if (positional.length !== 1 || Object.keys(opts).some(flag => !['title', 'json'].includes(flag))) {
        throw new protocol.MessagingError('bad_request', usage.trim());
      }
      return {
        method: 'show',
        params: { target: positional[0], title: opts.title },
        render: (result: { displayed: boolean }) => result.displayed ? '已在浏览器显示' : '已记下，打开会话时显示',
      };
    },
  };
  const help = argv.length === 1 && ['--help', '-h'].includes(argv[0]);
  return cli.execute({ commands, usage, argv: help ? argv : ['show', ...argv], valueFlags: new Set(['title']) });
}

export const DOCS_USAGE = `hare docs [ls] [--json]                       列出挂在本会话上的文档
hare docs attach <目标> [--title 标题] [--json]  把文档挂到本会话（不弹出展示）
hare docs detach <目标> [--json]               从本会话取下
`;

type Doc = { kind: string; target: string; title: string };
const listing = ({ documents }: { documents: Doc[] }) => documents.length
  ? documents.map(d => `${d.title}\t${d.target}`).join('\n') : '这个会话还没有挂文档';

export function runDocs(argv: string[]) {
  const one = (action: 'attach' | 'detach', flags: string[]) =>
    ({ positional, opts }: { positional: string[]; opts: Record<string, string> }) => {
      if (positional.length !== 1 || Object.keys(opts).some(flag => !flags.includes(flag))) {
        throw new protocol.MessagingError('bad_request', DOCS_USAGE.trim());
      }
      return {
        method: 'docs',
        params: { action, target: positional[0], ...(opts.title !== undefined && { title: opts.title }) },
        render: (result: { documents: Doc[] }) => `${action === 'attach' ? '已挂上' : '已取下'}\n${listing(result)}`,
      };
    };
  const ls = ({ positional, opts }: { positional: string[]; opts: Record<string, string> }) => {
    if (positional.length || Object.keys(opts).some(flag => flag !== 'json')) throw new protocol.MessagingError('bad_request', DOCS_USAGE.trim());
    return { method: 'docs', params: { action: 'list' }, render: listing };
  };
  const commands = { ls, list: ls, attach: one('attach', ['title', 'json']), detach: one('detach', ['json']) };
  return cli.execute({ commands, usage: DOCS_USAGE, argv, valueFlags: new Set(['title']), defaultSub: 'ls' });
}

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

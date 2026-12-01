import cli from './cli.js';
const usage = `hare annotations <list|read|reply|resolve> --machine workbox --path /home/alice/project/README.md [--thread ID] [-m TEXT] [--json]\n`;
export function run(argv: string[]) {
  const commands = Object.fromEntries(
    ['list', 'read', 'reply', 'resolve'].map((action) => [
      action,
      async ({ opts, positional }: { opts: Record<string, any>; positional: string[] }, io: any) => ({
        method: 'annotation',
        params: { action, ...opts, text: action === 'reply' ? await cli.bodyText(opts, positional, io) : undefined },
        render: (result: unknown) => JSON.stringify(result, null, 2),
      }),
    ]),
  );
  return cli.execute({ commands, usage, argv, valueFlags: new Set(['machine', 'path', 'thread', 'm', 'text']) });
}

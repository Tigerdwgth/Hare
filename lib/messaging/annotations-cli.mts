import cli from './cli.js';
const usage = `hare annotations <list|read|reply|resolve> --machine workbox --path /home/alice/project/README.md [--thread ID] [-m TEXT] [--json]\n`;
export function run(argv: string[]) {
  const commands = Object.fromEntries(
    ['list', 'read', 'reply', 'resolve'].map((action) => [
      action,
      async ({ opts, positional }: { opts: Record<string, any>; positional: string[] }, io: any) => ({
        method: 'annotation',
        params: {
          action,
          machine: opts.machine,
          path: opts.path,
          thread: opts.thread,
          text: action === 'reply' ? await cli.bodyText(opts, positional, io) : undefined,
        },
        render: ({
          threads,
        }: {
          threads: {
            id: string;
            resolved: boolean;
            quote: { exact: string };
            comments: { author: { name: string }; text: string }[];
          }[];
        }) =>
          threads
            .map((t) =>
              [
                t.id + (t.resolved ? ' [resolved]' : ''),
                '> ' + t.quote.exact,
                ...t.comments.map((c) => c.author.name + ': ' + c.text),
              ].join('\n'),
            )
            .join('\n\n') || 'No unresolved annotations.',
      }),
    ]),
  );
  return cli.execute({ commands, usage, argv, valueFlags: new Set(['machine', 'path', 'thread', 'm', 'text']) });
}

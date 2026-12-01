import cli from './cli.js';
import client from './client.js';
import identity from './identity.js';
import paths from '../paths.js';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function claimReply(dir: string, key: string) {
  // Each overlapping invocation owns its reply. A retry adopts an interrupted writer's
  // marker with a rename, so competing retries cannot both claim that same operation.
  for (const name of fs.readdirSync(dir)) {
    const [signature, operationId, pid] = name.split('.');
    if (signature !== key) continue;
    try {
      process.kill(Number(pid), 0);
      continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
    const marker = path.join(dir, `${key}.${operationId}.${process.pid}`);
    try {
      fs.renameSync(path.join(dir, name), marker);
      return { marker, operationId };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  const operationId = randomUUID();
  const marker = path.join(dir, `${key}.${operationId}.${process.pid}`);
  fs.closeSync(fs.openSync(marker, 'wx', 0o600));
  return { marker, operationId };
}

async function send(method: string, params: Record<string, string>) {
  if (params.action !== 'reply') return client.request(method, params);
  const caller = identity.resolveCaller();
  const key = createHash('sha256').update(JSON.stringify([caller.tmuxSession, params.machine, params.path, params.thread, params.text])).digest('hex');
  const dir = path.join(paths.getBaseDir(), 'pending-annotation-replies');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const { marker, operationId } = claimReply(dir, key);
  try {
    const result = await client.request(method, { ...params, operationId }, { caller });
    fs.rmSync(marker, { force: true });
    return result;
  } catch (err) {
    const { code } = err as { code: string };
    if (!['daemon_unavailable', 'relay_unavailable', 'timeout', 'cancelled', 'bad_response'].includes(code)) {
      fs.rmSync(marker, { force: true });
    }
    throw err;
  }
}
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
  return cli.execute({ commands, usage, argv, io: { request: send }, valueFlags: new Set(['machine', 'path', 'thread', 'm', 'text']) });
}

// A real relay with the real build, two sessions of alice and one of bob, where a test decides what happens to requests for single files.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import path from 'node:path';
import taskRelay from '../../packages/server/tests/helpers/test-relay.js';
import type { FixtureCleanup } from './fixture-cleanup.mts';
import { serveFrontend } from './serve-frontend.mts';

type Answer = (req: IncomingMessage, res: ServerResponse) => void;
export const drop: Answer = req => { req.socket.destroy(); };

export async function startWithheldFiles(cleanup: FixtureCleanup) {
  const relay = await taskRelay.startRelay({ users: [['alice', 'password'], ['bob', 'password']], machines: ['workbox'] });
  cleanup.defer(() => relay.stop());
  const dist = await serveFrontend(relay.server, relay.dataDir), assets = path.join(dist, 'assets');
  const [serve] = relay.server.listeners('request') as RequestListener[];
  /** What happens to requests for these paths instead of an answer from the relay */
  const instead = new Map<string | RegExp, Answer>();
  /** Every path asked for so far */
  const asked: string[] = [];
  relay.server.removeListener('request', serve);
  relay.server.on('request', (req, res) => {
    asked.push(req.url!);
    const [, answer = serve] = [...instead].find(([path]) => typeof path === 'string' ? path === req.url : path.test(req.url!)) ?? [];
    answer(req, res);
  });
  const machine = await relay.machine('workbox', [taskRelay.S('notes', { conversationId: 'conversation-1' }), taskRelay.S('plans'), taskRelay.S('site')], { capabilities: ['migrate/2'] });
  for (const [session, owner] of [['notes', 'alice'], ['plans', 'alice'], ['site', 'bob']]) relay.owners.setOwner('workbox', session, owner);
  return {
    relay, machine, instead, serve, asked, dist, origin: `http://127.0.0.1:${relay.port}`,
    /** The path of the one built file that contains this text. */
    fileWith(text: string, extension: string) {
      const files = readdirSync(assets).filter(file => file.endsWith(extension) && readFileSync(path.join(assets, file), 'utf8').includes(text));
      assert.equal(files.length, 1, `files with ${text}: ${files}`);
      return `/assets/${files[0]}`;
    },
  };
}

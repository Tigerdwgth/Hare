// `npm test` of the repository root: `node --test` with the arguments given here (`npm test -- --test-shard=1/2`: half of the files), plus one frontend build shared by its test files.
// The build is made when the first browser test asks for it. This process makes it, so test files never wait for each other's locks.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { SharedPage } from './helpers/frontend-build.mts';
import { removeDir } from './helpers/remove-dir.mts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-frontend-'));
const page = new SharedPage(dir);
const server = http.createServer((_req, res) => {
  page.dist().then(dist => res.end(dist), error => { res.statusCode = 500; res.end(String(error.stack)); });
});
await once(server.listen(0, '127.0.0.1'), 'listening');

// The reporter that prints why an assertion or a wait failed; without a terminal Node 22 takes TAP, which says only "waitFor() timed out"
const given = process.argv.slice(2), isOption = (arg: string) => arg.startsWith('--');
// npm puts its own arguments last, and Node ignores options that come after the files
const tests = spawn(process.execPath, ['--test', '--test-reporter=spec', ...given.filter(isOption), ...given.filter(arg => !isOption(arg))], {
  stdio: 'inherit',
  env: { ...process.env, HARE_TEST_FRONTEND: `http://127.0.0.1:${(server.address() as AddressInfo).port}` },
});
// esbuild hands large code over in temporary files, which an interruption leaves where they are: in here they are removed with the build.
// Set after the start of the tests, which keep the caller's directory.
process.env.TMPDIR = dir;
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => tests.kill(signal));
const [code, signal] = await once(tests, 'close') as [number | null, NodeJS.Signals | null];
removeDir(dir);
process.exit(code ?? 128 + os.constants.signals[signal!]);

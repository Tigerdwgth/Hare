// Run in a fresh process per build. Pass a production dist and a JSON output path.
import fs from 'node:fs';
import { createRuntimeEnv } from './runtime-env.mts';
import { reactProbeScript, runReact } from './runtime-react.mts';

const [dist, output] = process.argv.slice(2);
const env = await createRuntimeEnv(dist);
try {
  const page = await env.openPage(reactProbeScript);
  const events = [];
  const metrics = await runReact(env, page, events);
  fs.writeFileSync(output, JSON.stringify({ events, metrics }, null, 2) + '\n');
} finally {
  await env.close();
}

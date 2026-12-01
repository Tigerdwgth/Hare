import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { createRuntimeEnv } from './runtime-env.mts';
import { reactProbeScript, runReact } from './runtime-react.mts';
import { runStream, runXterm, runXtermCounts } from './runtime-xterm.mts';
import { runSoak } from './runtime-soak.mts';

const { positionals: [dist, output, screenshot], values } = parseArgs({ allowPositionals: true, options: {
  'counts-only': { type: 'boolean' }, 'stream-only': { type: 'boolean' },
} });
const env = await createRuntimeEnv(dist);
try {
  const metrics: Record<string, number> = {};
  const scenarios = values['counts-only']
    ? { react: (env, page) => runReact(env, page, [], true), xterm: runXtermCounts }
    : values['stream-only'] ? { stream: runStream } : { react: runReact, xterm: runXterm, soak: runSoak };
  for (const [scenario, measure] of Object.entries(scenarios)) {
    const page = await env.openPage(scenario === 'react' ? reactProbeScript : undefined);
    try {
      Object.assign(metrics, await measure(env, page));
      if (screenshot && (scenario === 'react' || scenario === 'soak')) {
        await page.shot(path.join(screenshot, scenario + '.png'));
      }
      assert.deepEqual(page.logs.filter(entry => entry.type === 'exception'), []);
      console.error('Measured ' + scenario);
    } finally {
      await page.close();
    }
  }
  fs.writeFileSync(output, JSON.stringify(metrics));
} finally {
  await env.close();
}

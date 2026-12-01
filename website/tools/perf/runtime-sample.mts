import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRuntimeEnv } from './runtime-env.mts';
import { reactProbeScript, runReact } from './runtime-react.mts';
import { runXterm } from './runtime-xterm.mts';
import { runSoak } from './runtime-soak.mts';

const [dist, output, screenshot] = process.argv.slice(2);
const env = await createRuntimeEnv(dist);
try {
  const metrics: Record<string, number> = {};
  for (const [scenario, measure] of Object.entries({ react: runReact, xterm: runXterm, soak: runSoak })) {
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

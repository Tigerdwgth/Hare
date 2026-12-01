// From the repository root:
// DESIGN_DIST=/path/to/build CHROME_PATH=/path/to/chrome node website/tools/demo-screenshots/design-regression.mts OUTPUT before|after [SUITE] [WIDTH] [THEME]
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const [output, phase, onlySuite, onlyWidth, onlyTheme] = process.argv.slice(2);
const widths = { auth: [1440,1024,390], workspace: [1440,1024], panels: [1440,1024,390], mobile: [390] };
assert(output && ['before','after'].includes(phase), 'Supply output directory and before or after');
assert(!onlySuite || Object.hasOwn(widths,onlySuite), 'Unknown suite');
assert(!onlyTheme || ['dark','light'].includes(onlyTheme), 'Unknown theme');
const directory = path.dirname(fileURLToPath(import.meta.url));

async function capture(suite: string, width: number, theme: string) {
  // Answering questions and creating sessions mutate the demo. Start a fresh one for each run.
  const privateDir = await fs.mkdtemp(path.join(os.tmpdir(),'hare-ui-'));
  const demoDir = path.join(privateDir, 'demo'), home = path.join(privateDir, 'home');
  await fs.mkdir(home);
  const env = { ...process.env, HOME: home, CODEX_HOME:path.join(home,'.codex') };
  delete env.TMUX;
  const demo = spawn(process.execPath,[path.join(directory,'demo-env.js'),demoDir,'design',phase === 'after' ? suite : ''],{
    env, stdio:['ignore','pipe','inherit'],
  });
  const stopped = once(demo,'exit');
  const lines = readline.createInterface({input:demo.stdout});
  try {
    let ready = false;
    for await (const line of lines) {
      if (line.startsWith('READY port=')) { ready = true; break; }
    }
    assert(ready,'Demo exited before registering its private machines');
    const child = spawn(process.execPath,[path.join(directory,'design-driver.mts'),demoDir,path.resolve(output),phase,suite,String(width),theme],{
      env, stdio:['ignore','inherit','inherit'],
    });
    const [code] = await once(child,'exit');
    assert.equal(code,0,`${suite} ${width} ${theme} failed`);
    console.log(`${suite} ${width} ${theme} passed`);
  } finally {
    lines.close();
    if (demo.exitCode === null && demo.signalCode === null) demo.kill('SIGTERM');
    await stopped;
    await fs.rm(privateDir,{recursive:true,force:true});
  }
}

let count = 0;
for (const [suite,sizes] of Object.entries(widths)) {
  if (onlySuite && onlySuite !== suite) continue;
  for (const width of sizes) for (const theme of onlyTheme ? [onlyTheme] : ['dark','light']) {
    if (onlyWidth && width !== Number(onlyWidth)) continue;
    await capture(suite,width,theme);
    count++;
  }
}
assert(count,'No matching viewport');

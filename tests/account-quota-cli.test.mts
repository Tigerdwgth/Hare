import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
const cli = fileURLToPath(new URL('../bin/cli.js',import.meta.url));

test('hare quota --once prints only normalized data for the local machine', async t => {
  const home = await mkdtemp(join(tmpdir(),'quota-cli-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const dir = join(home,'.claude');
  await mkdir(dir);
  await writeFile(join(home,'.claude.json'),JSON.stringify({oauthAccount:{accountUuid:'alice',emailAddress:'alice@example.com'}}));
  await writeFile(join(dir,'.credentials.json'),JSON.stringify({claudeAiOauth:{accessToken:'never-in-output',expiresAt:1,subscriptionType:'pro'}}));
  const run = promisify(execFile)(process.execPath,[cli,'quota','--once'],{env:{HOME:home,PATH:'',HARE_MACHINE_ID:'workbox',CLAUDE_CONFIG_DIR:undefined}});
  run.child.stdin!.end();
  const {stdout,stderr} = await run;
  const rows = JSON.parse(stdout);
  assert.equal(rows.length,1);
  assert.equal(rows[0].error.code,'expired');
  assert.equal(rows[0].accountKey,'alice');
  assert.doesNotMatch(stdout+stderr,/never-in-output/);
});

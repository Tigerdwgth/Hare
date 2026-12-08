// Claude Code /api/oauth/usage response; openai/codex rust-v0.144.3
// app-server-protocol/src/protocol/v2/account.rs (camelCase on the wire).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { quotaGet } from '../lib/account-quota/shared.mts';
import { collectClaude, parseClaudeUsage, keychainService } from '../lib/account-quota/claude.mts';
import { collectCodex, parseCodexUsage } from '../lib/account-quota/codex.mts';
import { parseAgyUsage } from '../lib/account-quota/agy.mts';
import { collectGrokBot } from '../lib/account-quota/grok.mts';

test('Claude preserves returned model windows and subtracts used utilization', () => {
  const w = { utilization: 23.5, resets_at: '2026-12-13T12:00:00Z' };
  const {windows} = parseClaudeUsage({ seven_day: w, seven_day_opus: w, five_hour: w, seven_day_sonnet: null, extra_usage: { is_enabled: false } });
  assert.deepEqual(windows.map(x => [x.id, x.minutes, x.remainingPercent, x.resetsAt]), [
    ['seven_day',10080,76.5,Date.parse(w.resets_at)], ['seven_day_opus',10080,76.5,Date.parse(w.resets_at)], ['five_hour',300,76.5,Date.parse(w.resets_at)],
  ]);
  assert.equal(keychainService({}), 'Claude Code-credentials');
  assert.match(keychainService({CLAUDE_CONFIG_DIR:'/example/claude'}), /^Claude Code-credentials-[a-f0-9]{8}$/);
});

test('Claude includes modern session, weekly and per-model limits once when both wire formats are present', () => {
  const time = '2030-01-01T00:00:00Z';
  const limits = [
    { kind:'session', group:'session', percent:10, resets_at:time },
    { kind:'weekly_all', group:'weekly', percent:28, resets_at:time },
    { kind:'weekly_scoped', group:'weekly', percent:93, resets_at:time, scope:{model:{display_name:'Sonnet'}} },
    { kind:'weekly_scoped', group:'weekly', percent:48, resets_at:time, scope:{surface:{display_name:'Research'}} },
  ];
  const { windows } = parseClaudeUsage({five_hour:{utilization:10,resets_at:time}, seven_day_sonnet:{utilization:93,resets_at:time}, limits});
  assert.deepEqual(windows.map(w => [w.minutes,w.label,w.remainingPercent]).sort(), [
    [300,'',90],[10080,'',72],[10080,'Sonnet',7],[10080,'Research',52],
  ].sort());
});

// 2026-12 线上 /api/oauth/usage 的真实形状（数值改过）：一堆为 null 的新字段，seven_day 带精确值与金额字段，
// 还有同前缀但不是窗口的 seven_day_breakdown（各产品占比）
test('Claude skips same-prefix fields that are not quota windows in the live response', () => {
  const at = '2030-01-01T00:00:00.758737+00:00';
  const { windows } = parseClaudeUsage({
    five_hour: null, seven_day_opus: null, seven_day_sonnet: null, tangelo: null, pace: null, usage_scopes: null,
    seven_day: { utilization: 60, utilization_precise: 59.4, resets_at: at, limit_dollars: null, used_dollars: null, remaining_dollars: null, locked_reason: null },
    extra_usage: { is_enabled: false, monthly_limit: null, used_credits: null, utilization: null, currency: null },
    limits: [
      { kind: 'weekly_all', group: 'weekly', percent: 60, severity: 'normal', resets_at: at, scope: null, is_active: true, percent_precise: 59.4 },
      { kind: 'weekly_scoped', group: 'weekly', percent: 99, severity: 'critical', resets_at: at,
        scope: { model: { id: null, display_name: 'Fable' }, surface: null }, is_active: true, percent_precise: 98.8 },
    ],
    spend: { used: { amount_minor: 0, currency: 'USD', exponent: 2 }, limit: null, percent: 0 },
    member_dashboard_available: false,
    seven_day_breakdown: { as_of: at, window_started_at: at, rows: [{ key: 'claude_code', display_name: 'Claude Code', percent: 100, percent_of_limit: 60 }] },
    weekly_scoped_shares: [{ limit_index: 1, used_percent_of_weekly: 50, allowance_percent_of_weekly: 50 }],
  });
  assert.deepEqual(windows.map(w => [w.id, w.label, w.minutes, w.remainingPercent]), [
    ['seven_day', '', 10080, 40], ['seven_day_fable', 'Fable', 10080, 1],
  ]);
});

test('Claude expired credential bytes stay unchanged and gateway or signed-out accounts are omitted', async t => {
  const home = await mkdtemp(join(tmpdir(),'quota-claude-'));
  t.after(() => rm(home,{recursive:true,force:true}));
  const dir = join(home,'profile');
  await mkdir(dir);
  const env = {CLAUDE_CONFIG_DIR:dir};
  const ctx = {home,machineId:'workbox',env};
  await writeFile(join(dir,'.claude.json'),JSON.stringify({oauthAccount:{accountUuid:'account-id',emailAddress:'alice@example.com'}}));
  assert.deepEqual(await collectClaude(ctx),[]);
  const file = join(dir,'.credentials.json');
  const bytes = JSON.stringify({claudeAiOauth:{accessToken:'sample',refreshToken:'unused',expiresAt:1,subscriptionType:'pro',scopes:['user:profile','user:inference']}},null,2);
  await writeFile(file,bytes);
  const [row] = await collectClaude(ctx);
  assert.equal(row.error?.code,'expired');
  assert.equal(row.accountKey,'account-id');
  assert.equal(row.accountLabel,'alice@example.com');
  assert.equal(await readFile(file,'utf8'),bytes);
  assert.deepEqual(await collectClaude({...ctx, env:{...env,CLAUDE_CODE_USE_GATEWAY:'1'}}),[]);
  await writeFile(join(dir,'settings.json'),JSON.stringify({env:{ANTHROPIC_BASE_URL:'https://relay.example.com'}}));
  assert.deepEqual(await collectClaude(ctx),[]);
});

test('Codex reads primary, secondary and additional named limits without duplicating the main bucket', () => {
  const snap = { limitId:'codex', limitName:null, primary:{usedPercent:44,windowDurationMins:300,resetsAt:600},secondary:{usedPercent:68,windowDurationMins:10080,resetsAt:700},planType:'plus',credits:{hasCredits:true,unlimited:false,balance:'123.45'} };
  const result = parseCodexUsage({rateLimits:snap,rateLimitsByLimitId:{codex:snap,spark:{...snap,limitId:'spark',limitName:'Spark',primary:null}}});
  assert.equal(result.plan,'plus');
  assert.deepEqual(result.credits,snap.credits);
  assert.deepEqual(result.windows.map(w=>[w.minutes,w.remainingPercent,w.resetsAt]),[[300,56,600000],[10080,32,700000],[10080,32,700000]]);
});

test('Codex omits API key and custom providers before starting the client', async t => {
  const home = await mkdtemp(join(tmpdir(),'quota-codex-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const ctx = {home,machineId:'workbox',env:{CODEX_HOME:home,PATH:''}};
  const auth = join(home,'auth.json');
  await writeFile(auth,JSON.stringify({auth_mode:'apikey',OPENAI_API_KEY:'unused'}));
  assert.deepEqual(await collectCodex(ctx),[]);
  await writeFile(join(home,'config.toml'),'profile="example"\n[profiles.example]\nmodel_provider="example"\n');
  await writeFile(auth,JSON.stringify({auth_mode:'chatgpt',tokens:{account_id:'account-id',id_token:'unused'}}));
  const before = await readFile(auth);
  assert.deepEqual(await collectCodex(ctx),[]);
  assert.deepEqual(await readFile(auth),before);
});

test('agy parses the supplied CLI usage response, preserving model groups and unstarted windows', async () => {
  const usage = JSON.parse(await readFile(new URL('./fixtures/account-quota/agy-usage.json',import.meta.url),'utf8'));
  const {windows} = parseAgyUsage(usage);
  assert.deepEqual(windows.map(w=>[w.id,w.minutes,w.resetsAt]), [
    ['gemini-weekly',10080,Date.parse('2026-12-13T05:38:00Z')],['gemini-5h',300,Date.parse('2026-12-07T13:17:44Z')],['3p-weekly',10080,null],['3p-5h',300,null],
  ]);
  assert.equal(Math.round(windows[0].remainingPercent),98);
  assert.equal(windows[2].label,'Claude and GPT models');
});

test('Grok Bot reads the active account weekly usage cache without touching encrypted secrets', async t => {
  const home = await mkdtemp(join(tmpdir(),'quota-grokbot-'));
  t.after(() => rm(home,{recursive:true,force:true}));
  const ctx = {home,machineId:'laptop-a',env:{}};
  assert.deepEqual(await collectGrokBot(ctx),[]);
  const dir = join(home,'Library','Application Support','Grok Bot','sand-client-persistence');
  await mkdir(dir,{recursive:true});
  // base32(lowercase, unpadded) of the slice keys "sand.client.slice.client-meta.account-slot"
  // and "sand.client.slice.account.google-oauth2%7Cuser_alice.weekly-usage.cache".
  const slotFile = join(dir,'onqw4zbomnwgszlooqxhg3djmnss4y3mnfsw45bnnvsxiyjomfrwg33vnz2c243mn52a.blob');
  const usageFile = join(dir,'onqw4zbomnwgszlooqxhg3djmnss4yldmnxxk3tufztw633hnrss233bov2gqmrfg5bxk43fojpwc3djmnss453fmvvwy6jnovzwcz3ffzrwcy3imu.blob');
  await writeFile(join(dir,'..','sand-secrets.json'),'{"cursor-accounts":"not json"}');
  await writeFile(slotFile,JSON.stringify({schemaVersion:1,value:'google-oauth2|user_alice'}));
  assert.deepEqual(await collectGrokBot(ctx),[]);
  await writeFile(usageFile,JSON.stringify({schemaVersion:3,value:{kind:'present',selectedTeamId:null,reading:{usage:{
    percentUsed:3.5,nextResetMs:1797227437873,isSandTrial:false,hasNonZeroIncludedLimit:true,grokPlanLabel:'Grok Bot Plan',unifiedPlanName:'Premium',
  },readAtMs:1796732500870},expiresAtMs:1796818902457}}));
  assert.deepEqual(await collectGrokBot(ctx),[{
    provider:'grok',accountKey:'grok-bot:google-oauth2|user_alice',accountLabel:'Grok Bot',plan:'Premium',
    windows:[{id:'weekly',label:'',minutes:10080,remainingPercent:96.5,resetsAt:1797227437873}],fetchedAt:1796732500870,
  }]);
  await writeFile(usageFile,JSON.stringify({schemaVersion:3,value:{kind:'absent'}}));
  assert.deepEqual(await collectGrokBot(ctx),[]);
  await writeFile(usageFile,JSON.stringify({schemaVersion:3,value:{kind:'present',reading:{usage:{}}}}));
  await assert.rejects(collectGrokBot(ctx));
});

test('quota HTTP only issues GET, never follows redirects or refreshes after rejection, and honors Retry-After', async t => {
  const requests:string[] = [];
  const server = createServer((req,res)=>{
    requests.push(req.method+' '+req.url);
    if(req.url==='/limited') res.writeHead(429,{'Retry-After':'120'});
    else if(req.url==='/redirect') res.writeHead(307,{Location:'/other'});
    else res.writeHead(401);
    res.end('private upstream error');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server[Symbol.asyncDispose]());
  const base = 'http://127.0.0.1:'+(server.address() as AddressInfo).port;
  const headers = {Authorization:'Bearer sample'};
  await assert.rejects(quotaGet(base+'/usage',headers),{code:'unauthorized'});
  const now = Date.now();
  await assert.rejects(quotaGet(base+'/limited',headers),(e:any)=>e.code==='rate_limited' && e.retryAt>=now+120000);
  await assert.rejects(quotaGet(base+'/redirect',headers),{code:'request_failed'});
  assert.deepEqual(requests,['GET /usage','GET /limited','GET /redirect']);
});

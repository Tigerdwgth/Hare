// lib/usage-collector.js
// 用 ccusage 采集本机的 Claude Code / Codex 用量，归一化后上报给 Dashboard。
//
// 为什么要归一化：ccusage 两个子命令的 JSON schema 并不一致 ——
//   claude:  { daily: [{ ..., totalCost, modelBreakdowns: [{ modelName, cost, ... }] }] }
//   codex:   { daily: [{ ..., costUSD,  models: { "<name>": { ... } }, reasoningOutputTokens }] }
// 一个用数组一个用字典、成本字段名不同、codex 多一个 reasoning。台账要能把两边放在
// 一张表里比，就必须在采集端先摊平成同一种 record。

const { execFile } = require('node:child_process');
const os = require('node:os');
const { resolveServerUrls } = require('./join');
// 与 daemon 连 relay 同一套证书规则与 SOCKS5 代理（lib/relay-http.mts）
const relayHttp = require('./relay-http.mts');

const DEFAULT_LOOKBACK_DAYS = 7;
const EXEC_TIMEOUT_MS = 600_000;
const EXEC_MAX_BUFFER = 64 * 1024 * 1024;
// 与 relay 的 /api/usage/report 单次上限一致：补全部历史时一台机器可能有上千条
const REPORT_BATCH = 2000;

/**
 * 跑哪个 ccusage。默认用 Hare 自己依赖里那份（package.json 锁了版本），拿当前 node 跑它的入口：
 * 不用每台机器另装，也不受定时任务 PATH 里有没有 node 影响。config.usage.ccusageCmd 写了就用写的。
 */
function ccusageCommand(ccusageCmd) {
  if (ccusageCmd) return { cmd: ccusageCmd, args: [] };
  return { cmd: process.execPath, args: [require.resolve('ccusage/src/cli.js')] };
}

/** YYYYMMDD —— ccusage --since 要这个格式 */
function toCompactDate(d) {
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
}

function sinceDaysAgo(days, now = new Date()) {
  const d = new Date(now);
  d.setDate(d.getDate() - days);
  return toCompactDate(d);
}

/**
 * 跑一条 ccusage 命令并解析 JSON。
 * ccusage 会把进度/警告写到 stdout 之外，但真出问题时 stdout 可能夹杂非 JSON 前缀，
 * 所以从第一个 `{` 开始截。
 */
function runCcusage(command, args, env = {}) {
  const label = `ccusage ${args.join(' ')}`;
  return new Promise((resolve, reject) => {
    // nice：ccusage 要把会话日志全扫一遍，daemon 每小时跑一次，别和机器上的正事抢 CPU（小内存机器尤其）
    execFile('nice', ['-n', '19', command.cmd, ...command.args, ...args], {
      timeout: EXEC_TIMEOUT_MS,
      maxBuffer: EXEC_MAX_BUFFER,
      env: { ...process.env, ...env },
    }, (err, stdout, stderr) => {
      if (err && !stdout) {
        return reject(new Error(`${label} 失败: ${err.message}${stderr ? ` | ${stderr.slice(0, 300)}` : ''}`));
      }
      const start = stdout.indexOf('{');
      if (start < 0) return reject(new Error(`${label} 没有输出 JSON: ${stdout.slice(0, 200)}`));
      try {
        resolve(JSON.parse(stdout.slice(start)));
      } catch (e) {
        reject(new Error(`解析 ${label} 输出失败: ${e.message}`));
      }
    });
  });
}

const n = (v) => (Number.isFinite(v) ? v : 0);

function baseRecord(username, machineId, agent, date, model) {
  return {
    username, machineId, agent, date, model,
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
    cacheCreationTokens: 0, reasoningTokens: 0, totalTokens: 0, costUSD: 0,
  };
}

/**
 * ccusage `claude daily` / `opencode daily` 共用的 schema（modelBreakdowns 数组，
 * 模型级有独立 cost）→ records。
 * 按 modelBreakdowns 逐模型摊平；没有 breakdown 的老格式退化成单条 unknown。
 */
function normalizeBreakdownDaily(json, { username, machineId, agent }) {
  const out = [];
  for (const day of json?.daily || []) {
    const breakdowns = day.modelBreakdowns?.length
      ? day.modelBreakdowns
      : [{ modelName: day.modelsUsed?.[0] || 'unknown', ...day, cost: day.totalCost }];
    for (const b of breakdowns) {
      const r = baseRecord(username, machineId, agent, day.date, b.modelName || 'unknown');
      r.inputTokens = n(b.inputTokens);
      r.outputTokens = n(b.outputTokens);
      r.cacheReadTokens = n(b.cacheReadTokens);
      r.cacheCreationTokens = n(b.cacheCreationTokens);
      r.totalTokens = r.inputTokens + r.outputTokens + r.cacheReadTokens + r.cacheCreationTokens;
      r.costUSD = n(b.cost);
      out.push(r);
    }
  }
  return out;
}

/** ccusage claude daily --json（Claude Code）→ records */
function normalizeClaudeDaily(json, ctx) {
  return normalizeBreakdownDaily(json, { ...ctx, agent: 'claude' });
}

/** ccusage opencode daily --json（OpenCode）→ records，schema 与 claude 一致 */
function normalizeOpenCodeDaily(json, ctx) {
  return normalizeBreakdownDaily(json, { ...ctx, agent: 'opencode' });
}

/**
 * ccusage codex daily --json → records
 * models 是字典而非数组；成本只在天级别给（costUSD），模型级没有单独成本字段，
 * 所以按该模型的 totalTokens 占比把当天成本分摊下去 —— 否则多模型的天会丢掉成本。
 */
function normalizeCodexDaily(json, { username, machineId }) {
  const out = [];
  for (const day of json?.daily || []) {
    const models = day.models && Object.keys(day.models).length
      ? day.models
      : { unknown: day };
    const dayTotal = Object.values(models).reduce((s, m) => s + n(m.totalTokens), 0);
    for (const [name, m] of Object.entries(models)) {
      const r = baseRecord(username, machineId, 'codex', day.date, name);
      r.inputTokens = n(m.inputTokens);
      r.outputTokens = n(m.outputTokens);
      r.cacheReadTokens = n(m.cacheReadTokens);
      r.cacheCreationTokens = n(m.cacheCreationTokens);
      r.reasoningTokens = n(m.reasoningOutputTokens);
      r.totalTokens = n(m.totalTokens);
      r.costUSD = dayTotal > 0 ? n(day.costUSD) * (r.totalTokens / dayTotal) : n(day.costUSD);
      out.push(r);
    }
  }
  return out;
}

// Anthropic / OpenAI 官方模型的金额是按 API 价目估出来的，有 token 就不该是 0。是 0 说明 ccusage 没拿到
// 这个模型的价格（价格表要联网拉，拉不到就按 0 算，--json 下连警告都没有）。这种记录报上去会把之前算对的
// 金额覆盖成 0，所以这次先不报，等下次拉到价格再报（拉不到时给 usage.proxy）。
// 经 Claude Code 跑的自部署模型（如 qwen4-…）、OpenCode 的免费模型（如 big-pickle）本来就是 0，照报。
const OFFICIAL_MODEL = { claude: /^claude-/, codex: /^gpt-/ };

/** 拆出「官方模型有 token 却没算出金额」的记录 */
function splitUnpriced(records) {
  const priced = [];
  const unpricedModels = new Set();
  for (const r of records) {
    if (OFFICIAL_MODEL[r.agent]?.test(r.model) && r.totalTokens > 0 && r.costUSD === 0) unpricedModels.add(r.model);
    else priced.push(r);
  }
  return { priced, unpricedModels: [...unpricedModels] };
}

/**
 * 采集本机用量。某一路 agent 挂掉不影响另一路 —— 机器上可能只装了其中一个 CLI。
 * @returns {Promise<{records:Array, errors:Array<{agent:string,message:string}>}>}
 */
async function collect({
  ccusageCmd,
  lookbackDays = DEFAULT_LOOKBACK_DAYS,
  username = os.userInfo().username,
  machineId = os.hostname(),
  codexHome,
  proxy,
  now = new Date(),
} = {}) {
  const command = ccusageCommand(ccusageCmd);
  // ccusage 联网拉价格表走这个代理（拉不到价格表时新模型金额是 0，见 splitUnpriced）
  const proxyEnv = proxy ? { HTTPS_PROXY: proxy, HTTP_PROXY: proxy } : {};
  // lookbackDays 为 null：不带 --since，取本机全部历史（daemon 第一次上报时用）
  const sinceArgs = lookbackDays === null ? [] : ['--since', sinceDaysAgo(lookbackDays, now)];
  const records = [];
  const errors = [];

  // ccusage 20 起，裸 `daily` 变成「所有 agent 合并」，Claude 专用挪到了 `claude daily`；
  // 19 及以前没有 `claude` 子命令，裸 `daily` 才是 Claude。两种写法依次试，谁先成功用谁，
  // 这样同一份采集器在新旧版本的机器上都能跑。两代的 JSON schema 实测一致。
  const jobs = [
    {
      agent: 'claude',
      attempts: [['claude', 'daily'], ['daily']],
      normalize: normalizeClaudeDaily,
    },
    {
      agent: 'codex',
      attempts: [['codex', 'daily']],
      normalize: normalizeCodexDaily,
    },
    {
      agent: 'opencode',
      attempts: [['opencode', 'daily']],
      normalize: normalizeOpenCodeDaily,
    },
  ];

  for (const job of jobs) {
    const env = { ...proxyEnv, ...(job.agent === 'codex' && codexHome ? { CODEX_HOME: codexHome } : {}) };
    let lastErr = null;
    let done = false;
    for (const prefix of job.attempts) {
      try {
        const json = await runCcusage(command, [...prefix, '--json', ...sinceArgs], env);
        const { priced, unpricedModels } = splitUnpriced(job.normalize(json, { username, machineId }));
        records.push(...priced);
        if (unpricedModels.length) {
          errors.push({ agent: job.agent, message: `ccusage 没算出 ${unpricedModels.join(', ')} 的金额（价格表没拉到？），这些记录这次不报` });
        }
        done = true;
        break;
      } catch (e) {
        lastErr = e;
      }
    }
    if (!done) errors.push({ agent: job.agent, message: lastErr?.message || '未知错误' });
  }
  return { records, errors };
}

/**
 * ws://host:3000/ws → http://host:3000/api/usage/report。
 * 反代前缀要留着（wss://host/proxy/3000/ws → https://host/proxy/3000/api/usage/report）：
 * join 支持这种地址，从前直接把 pathname 换掉，经反代装的机器用量报到了别处。
 * 与装机用同一个解析，HTTP 前缀不会两边各算各的。
 */
function reportUrlFrom(centralServerUrl) {
  return `${resolveServerUrls(centralServerUrl).httpBase}/api/usage/report`;
}

/**
 * @param {object} opts
 * @param {object} [opts.centralServer] 证书规则（caFile / insecureSkipTlsVerify）与 SOCKS5 代理从这里取
 */
async function report(records, opts) {
  let written = 0;
  for (let i = 0; i < records.length; i += REPORT_BATCH) {
    written += (await reportBatch(records.slice(i, i + REPORT_BATCH), opts)).written;
  }
  return { ok: true, written };
}

async function reportBatch(records, { url, machineToken, centralServer = {} }) {
  let res;
  try {
    res = await relayHttp.relayRequest(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-machine-token': machineToken },
      body: JSON.stringify({ records }),
      tls: relayHttp.relayTlsOptions(centralServer),
      agent: relayHttp.socksAgent(relayHttp.socksProxy({ centralServer })),
      timeoutMs: 60_000,
    });
  } catch (e) {
    const code = relayHttp.tlsVerifyCode(e);
    if (!code) throw e;
    throw new Error(`${relayHttp.describeTlsFailure(code, url)}。二选一：\n${relayHttp.tlsFixes()}`);
  }
  if (res.status < 200 || res.status >= 300) throw new Error(`上报失败 HTTP ${res.status}: ${res.text.slice(0, 300)}`);
  return JSON.parse(res.text);
}

/**
 * 本机以哪个机器名上报：与 daemon 连 relay 时报的同一个（centralServer.machineId，没写就是顶层
 * machineId，再没有才是 hostname）。上报口按机器令牌核对名字，报成别的名字会被 403。
 */
function reportMachineId(config) {
  return config.centralServer?.machineId || config.machineId || os.hostname();
}

/**
 * 采集 + 上报一条龙，daemon 定时器（lib/usage-reporter.mts）和 `hare --usage-report` 共用。
 * @param {object} config ~/.hare/config.json 的内容
 * @param {{lookbackDays?: number|null, relayUrl?: string}} [opts]
 *   lookbackDays 覆盖配置（null = 全部历史）；relayUrl 是 daemon 当前连着的 relay（ws 地址），默认用配置里的
 */
async function collectAndReport(config, opts = {}) {
  const central = config?.centralServer;
  if (!central?.url || !central?.machineToken) {
    throw new Error('config.centralServer.url / machineToken 未配置，先跑 `hare` 安装向导');
  }
  const usageCfg = config.usage || {};
  const machineId = reportMachineId(config);
  const { records, errors } = await collect({
    ccusageCmd: usageCfg.ccusageCmd,
    lookbackDays: opts.lookbackDays !== undefined ? opts.lookbackDays : (usageCfg.lookbackDays || DEFAULT_LOOKBACK_DAYS),
    username: usageCfg.username || machineId,
    machineId,
    codexHome: usageCfg.codexHome,
    proxy: usageCfg.proxy,
  });

  if (errors.length && !records.length) {
    throw new Error(`采集全部失败: ${errors.map(e => `${e.agent}: ${e.message}`).join(' | ')}`);
  }
  const url = usageCfg.reportUrl || reportUrlFrom(opts.relayUrl || central.url);
  const result = records.length
    ? await report(records, { url, machineToken: central.machineToken, centralServer: central })
    : { ok: true, written: 0 };
  return { ...result, collected: records.length, errors, url };
}

module.exports = {
  collect, collectAndReport, report, reportUrlFrom, reportMachineId, ccusageCommand,
  normalizeClaudeDaily, normalizeCodexDaily, normalizeOpenCodeDaily, sinceDaysAgo, splitUnpriced,
};

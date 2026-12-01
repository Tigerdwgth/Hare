// packages/server/usage-store.js
// Claude Code / Codex 的用量台账。
//
// 与 users / session_owners 同库（复用 auth.js 的 getDb），理由和 session_owners
// 一样：不开第二个 SQLite 文件、不引入第二套备份路径。
//
// 幂等模型：采集器每小时上报「当天累计值」，同一 (username, machine_id, agent,
// date, model) 反复覆盖。所以主键就是这五元组，写入用 INSERT OR REPLACE —— 重复
// 上报不会把当天的量翻倍，漏报一轮下轮也能自动补齐。

const { getDb, saveDb } = require('./auth');

const AGENTS = new Set(['claude', 'codex', 'opencode']);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

async function initUsageTable() {
  const db = await getDb();
  db.run(`CREATE TABLE IF NOT EXISTS usage_records (
    username TEXT NOT NULL,
    machine_id TEXT NOT NULL,
    agent TEXT NOT NULL,
    date TEXT NOT NULL,
    model TEXT NOT NULL,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
    reasoning_tokens INTEGER NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (username, machine_id, agent, date, model)
  )`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_usage_date ON usage_records (date)`);
  return db;
}

/**
 * 校验单条上报记录。返回 null 表示合法，否则返回错误说明。
 * 之所以逐条校验而不是信任采集器：这个接口用 machineToken 鉴权，
 * token 一旦泄漏，脏数据会直接污染所有人的统计。
 */
function validateRecord(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return { code: 'usage_record_object', error: '记录必须是对象' };
  // 文本字段必须是字符串：数组会被 sql.js 当 blob 写进去，对象则在绑定时抛错 ——
  // 那时同一批里前面的记录已经写进内存库，下一次落盘会把半批数据带上
  for (const k of ['username', 'machineId', 'agent', 'date', 'model']) {
    if (r[k] != null && typeof r[k] !== 'string') return { code: 'usage_field_text', field: k, error: `${k} 必须是字符串` };
    if (!r[k]) return { code: 'usage_field_required', field: k, error: `${k} 不能为空` };
  }
  if (!AGENTS.has(r.agent)) return { code: 'usage_unknown_agent', field: 'agent', error: 'agent 必须是 claude、codex 或 opencode' };
  if (!DATE_RE.test(r.date)) return { code: 'usage_date_format', field: 'date', error: 'date 必须是 YYYY-MM-DD' };
  for (const k of ['inputTokens', 'outputTokens', 'cacheReadTokens',
    'cacheCreationTokens', 'reasoningTokens', 'totalTokens', 'costUSD']) {
    const v = r[k];
    if (v != null && (!Number.isFinite(v) || v < 0)) return { code: 'usage_nonnegative_number', field: k, error: `${k} 必须是非负数` };
  }
  return null;
}

const num = (v) => (Number.isFinite(v) ? v : 0);

/**
 * 幂等写入一批记录。整批只 saveDb 一次 —— 单条落盘 = 一次全库 export + 写文件，
 * 一次上报几十条的话逐条存会把磁盘打满。
 * @returns {{written:number}}
 */
async function upsertRecords(records, now = Date.now()) {
  const db = await initUsageTable();
  for (const r of records) {
    db.run(
      `INSERT OR REPLACE INTO usage_records
       (username, machine_id, agent, date, model, input_tokens, output_tokens,
        cache_read_tokens, cache_creation_tokens, reasoning_tokens, total_tokens,
        cost_usd, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [r.username, r.machineId, r.agent, r.date, r.model,
        num(r.inputTokens), num(r.outputTokens), num(r.cacheReadTokens),
        num(r.cacheCreationTokens), num(r.reasoningTokens), num(r.totalTokens),
        num(r.costUSD), now]
    );
  }
  if (records.length) saveDb(db);
  return { written: records.length };
}

function rowsOf(result) {
  if (!result.length) return [];
  const { columns, values } = result[0];
  return values.map(v => Object.fromEntries(columns.map((c, i) => [c, v[i]])));
}

/**
 * 按所选维度与机器筛选做 SQL 聚合；机器拆分用于展开详情。
 * availableMachines 保留日期 / 用户范围内的全部选项，不受机器勾选影响。
 * @param {{since?:string, until?:string, days?:number, username?:string, machineIds?:string[], groupBy?:string}} opts
 *   username 传了就只看这个人；普通用户由路由层强制传自己，避免越权看到别人。
 */
async function querySummary({ since = null, until = null, days, username, machineIds = [], groupBy = 'machine' } = {}) {
  const db = await initUsageTable();
  const where = [];
  const params = [];
  if (since) { where.push('date >= ?'); params.push(since); }
  if (until) { where.push('date <= ?'); params.push(until); }
  if (username) { where.push('username = ?'); params.push(username); }
  const availableClause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const availableMachines = rowsOf(db.exec(`SELECT DISTINCT machine_id AS machineId FROM usage_records ${availableClause} ORDER BY machine_id`, params));
  if (machineIds.length) {
    where.push(`machine_id IN (${machineIds.map(() => '?').join(',')})`); params.push(...machineIds);
  }
  if (days) {
    const scope = where.length ? `WHERE ${where.join(' AND ')}` : '';
    [{ since, until }] = rowsOf(db.exec(
      `SELECT date(MAX(date), ?) AS since, MAX(date) AS until FROM usage_records ${scope}`,
      [`-${days - 1} days`, ...params]));
    where.push('date BETWEEN ? AND ?');
    params.push(since, until);
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const agg = `SUM(input_tokens) AS inputTokens,
               SUM(output_tokens) AS outputTokens,
               SUM(cache_read_tokens) AS cacheReadTokens,
               SUM(cache_creation_tokens) AS cacheCreationTokens,
               SUM(reasoning_tokens) AS reasoningTokens,
               SUM(total_tokens) AS totalTokens,
               SUM(cost_usd) AS costUSD`;

  const dimension = { machine: 'machine_id', user: 'username', harness: 'agent', model: 'model' }[groupBy];
  const grouped = (columns, order = 'costUSD DESC') => rowsOf(db.exec(
    `SELECT ${columns}, ${agg} FROM usage_records ${clause} GROUP BY ${columns} ORDER BY ${order}`, params));
  return {
    since, until,
    availableMachines,
    groups: rowsOf(db.exec(`SELECT ${dimension} AS key, ${agg} FROM usage_records ${clause} GROUP BY ${dimension} ORDER BY costUSD DESC`, params)),
    trend: rowsOf(db.exec(`SELECT date, ${dimension} AS key, ${agg} FROM usage_records ${clause} GROUP BY date, ${dimension} ORDER BY date`, params)),
    byMachine: grouped('machine_id').map(({ machine_id, ...row }) => ({ machineId: machine_id, ...row })),
    byAgent: grouped('agent'),
    machineHarnesses: grouped('machine_id, agent'),
    machineModels: grouped('machine_id, model'),
    machineDates: grouped('machine_id, date, agent', 'date'),
    totals: rowsOf(db.exec(
      `SELECT ${agg} FROM usage_records ${clause}`, params))[0] || null,
  };
}

module.exports = { initUsageTable, upsertRecords, querySummary, validateRecord };

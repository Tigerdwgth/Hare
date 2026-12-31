// lib/join.js
// 装机：拿一个一次性邀请码，从 dashboard 换回这台机器自己的长期 token，写进配置。
//
// 这替掉的是「照抄 40 行 config.json + 让管理员去改 dashboard 的 systemd unit 加一条
// MACHINE_TOKENS 再重启服务」那套流程。装一台机器现在只要两样东西：服务器地址 + 邀请码。
//
// 写配置只写三个字段（machineId / centralServer.url / centralServer.machineToken），
// 其余全部吃 lib/config.js 的默认值 —— 配置文件越短，下一台机器越不容易抄错
// （见 config.js 里关于逐层合并的那段）。

const { createHash } = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const { readRawConfig, saveConfig, getConfigPath, loadConfig, getMachineId } = require('./config');
// 证书校验与 HTTP 请求（lib/relay-http.mts）：全局 fetch 不认自定义 CA，所以这里不用它
const relayHttp = require('./relay-http.mts');

/**
 * 把用户给的服务器地址解析成「HTTP 接口前缀」和「WS 地址」两份。
 *
 * 这两份必须从同一个输入推出来，否则装机时写进配置的 ws 地址和实际换 token 的
 * 那台服务器可能不是一台。接受的写法（都是实际会被贴进来的形态）：
 *   ws://host:3000/ws · wss://host/ws · http://host:3000 · https://host/proxy/3000/ws · host:3000
 *
 * @param {string} input
 * @returns {{httpBase: string, wsUrl: string}}
 */
function resolveServerUrls(input) {
  const raw = String(input || '').trim();
  if (!raw) throw new Error('服务器地址不能为空');
  // 没写协议时按 http 处理：内网 dashboard 现在就是 http
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;

  let url;
  try {
    url = new URL(withScheme);
  } catch {
    throw new Error(`服务器地址无法解析: ${input}`);
  }
  const secure = url.protocol === 'https:' || url.protocol === 'wss:';
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) {
    throw new Error(`不支持的协议: ${url.protocol}（用 http/https/ws/wss）`);
  }

  // 路径里的 /ws 是 WS 端点，不属于 HTTP 接口前缀；其余路径（反代前缀）要保留
  const pathname = url.pathname.replace(/\/+$/, '');
  const prefix = pathname.endsWith('/ws') ? pathname.slice(0, -3).replace(/\/+$/, '') : pathname;

  const host = url.host;
  return {
    httpBase: `${secure ? 'https' : 'http'}://${host}${prefix}`,
    wsUrl: `${secure ? 'wss' : 'ws'}://${host}${prefix}/ws`,
  };
}

/**
 * 这台机器的默认名字：主机名的第一段。
 * 完整主机名常带域（`workbox.tailnet-example.ts.net`），而 machineId 会出现在机器列表、
 * 日志和归属台账里，短名才读得懂。要别的名字用 --machine-id 指定。
 */
function defaultMachineId() {
  return String(os.hostname() || '').split('.')[0] || 'unknown';
}

/** 配置里的 relay 就是这个地址时，配置里 centralServer 那一段；不是、或还没有 relay 时为 null。 */
function savedRelay(server) {
  const { httpBase } = resolveServerUrls(server);
  const saved = loadConfig().centralServer || {};
  try {
    return saved.url && resolveServerUrls(saved.url).httpBase === httpBase ? saved : null;
  } catch {
    return null;   // 配置里的地址打错了、还是文档里的占位符：正要用给的这个换掉它
  }
}

/**
 * 发给 relay 的 HTTP 请求，和 daemon 连它走同一条路：配了 SOCKS5 代理就经它（没有 Tailscale 网卡的容器只有这一条），
 * 证书按参数给的规则校验；参数没给、又是配置里那个 relay 时，按配置里的。
 * @param {string} server
 * @param {{ caFile?: string, insecureSkipTlsVerify?: boolean }} given
 */
function makeRelayFetch(server, given, proxy = relayHttp.socksProxy()) {
  const tls = relayHttp.relayTlsOptions(Object.keys(given).length ? given : savedRelay(server) || {});
  const agent = relayHttp.socksAgent(proxy);
  return (url, init) => relayHttp.relayFetch(url, { ...init, tls, agent });
}

/** 命令行给的证书规则。写进配置的是绝对路径：daemon 的工作目录不是敲命令时的目录。 */
function givenTls({ caFile, insecureSkipTlsVerify }) {
  return { ...(caFile ? { caFile: path.resolve(caFile) } : {}), ...(insecureSkipTlsVerify ? { insecureSkipTlsVerify: true } : {}) };
}

/** 证书没通过校验时，把两种修法（按 join / invite 的参数写）附在错误后面。 */
function unreachable(httpBase, e) {
  const code = relayHttp.tlsVerifyCode(e);
  if (!code) return new Error(`连不上 ${httpBase}：${e.message}`);
  const err = new Error(`${relayHttp.describeTlsFailure(code, httpBase)}。二选一：\n${relayHttp.tlsFixes({ flags: true })}`);
  err.code = 'RELAY_TLS_VERIFY';
  return err;
}

/**
 * 用邀请码完成装机，或者给已经加入的机器换一把令牌。
 *
 * @param {object} opts
 * @param {string} opts.server    dashboard 地址（见 resolveServerUrls 支持的写法）
 * @param {string} opts.code      一次性邀请码
 * @param {string} [opts.machineId] 这台机器的名字。默认取主机名第一段。没写、配置里又有令牌时，把令牌的 sha256 带上：relay 认得出
 *   它是自己的哪台开发机，就照旧用原来的名字；码是给别的机器签的就不换（回 other_machine，码没有用掉），多半是命令贴错了终端，
 *   换了会把那一台顶掉。不靠地址认：同一个 relay 常有好几个地址。别的 relay 拿到这个 sha256 也没有用
 * @param {string} [opts.label]   备注，只显示在管理员的机器列表里
 * @param {string} [opts.caFile]  额外信任的 CA 证书（自签 / 内网 CA 的 relay），写进 centralServer.caFile
 * @param {boolean} [opts.insecureSkipTlsVerify] 不校验 relay 的证书，写进 centralServer.insecureSkipTlsVerify
 * @param {string} [opts.tailcatAddress] 配对后 daemon 要重建的隧道
 * @param {Function} [opts.fetchImpl] 注入点，单测不必起真服务器
 * @returns {Promise<{machineId: string, wsUrl: string, configPath: string}>}
 */
async function join({ server, code, machineId, label, caFile, insecureSkipTlsVerify = false, fetchImpl, tailcatAddress } = {}) {
  if (!code) throw new Error('缺少邀请码（--code），找管理员在 Dashboard 上签发一个');
  const { httpBase, wsUrl } = resolveServerUrls(server);
  const saved = savedRelay(server);
  const asked = String(machineId || '').trim();
  const held = asked ? undefined : loadConfig().centralServer?.machineToken;
  const id = asked || (saved?.machineToken ? saved.machineId || getMachineId() : defaultMachineId());   // 令牌被撤销过的，还用 daemon 报的那个名字
  const tlsSettings = givenTls({ caFile, insecureSkipTlsVerify });
  const socks5Proxy = tailcatAddress ? null : relayHttp.socksProxy();
  const doFetch = fetchImpl || makeRelayFetch(server, tlsSettings, socks5Proxy);

  let res;
  try {
    res = await doFetch(`${httpBase}/api/machines/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: String(code).trim(), machineId: id, tokenHash: held && createHash('sha256').update(held).digest('hex'), label: label || null }),
    });
  } catch (e) {
    throw unreachable(httpBase, e);
  }

  const body = await res.json().catch(() => null);
  if (!res.ok) {
    // 服务端的 error 文案是给装机的人看的（码过期 / 机器已登记要怎么办），原样透出
    throw Object.assign(new Error(body?.error || `换取 token 失败（HTTP ${res.status}）`), { code: body?.code });
  }
  if (!body?.machineToken || !body?.machineId) {
    throw new Error('服务端没有返回 machineToken，确认它已升级到支持邀请码装机的版本');
  }

  const config = readRawConfig();
  const centralServer = { ...config.centralServer, enabled: true, url: wsUrl, machineToken: body.machineToken };
  delete centralServer.machineId;   // 它会盖过换来的名字
  // 换到另一个 relay 时，原来那个的证书规则和隧道不带过去；还是同一个就照旧。命令行给了证书规则就整套换掉：不校验的开关留着，给的 CA 就白给了
  if (!saved || Object.keys(tlsSettings).length) for (const key of ['caFile', 'insecureSkipTlsVerify']) delete centralServer[key];
  if (!saved) delete centralServer.tailcatAddress;
  // 代理也记下：由系统托管的 daemon 看不到这个 shell 里的 TAILSCALE_SOCKS5
  Object.assign(centralServer, tlsSettings, tailcatAddress && { tailcatAddress }, socks5Proxy && { socks5Proxy });
  saveConfig({ ...config, machineId: body.machineId, centralServer });

  return { machineId: body.machineId, wsUrl, configPath: getConfigPath() };
}

/**
 * 让 dashboard 签发一个一次性邀请码（管理员操作）。
 *
 * 走 HTTP 而不是直接读 users.db：dashboard 跑着的时候，sql.js 是「整库导出 + 覆写文件」，
 * 另一个进程同时写同一个库，谁后保存谁的改动留下 —— 刚签发的码会无声消失。
 * 走接口还顺带让这条命令能从任何一台机器上执行，不必 ssh 到服务器。
 *
 * @param {object} opts
 * @param {string} opts.server dashboard 地址
 * @param {string} opts.username 管理员用户名
 * @param {string} opts.password 管理员密码
 * @param {string} [opts.machineId] 指名给某台机器（也是给已有机器换 token 的唯一途径）
 * @param {string} [opts.label] 备注
 * @param {number} [opts.ttlMinutes] 有效期，默认由服务端定（30 分钟）
 * @param {string} [opts.caFile] / [opts.insecureSkipTlsVerify] 同 join；都没给时用本机配置里的（这台机器已经 join 过同一个 relay 时）
 * @param {Function} [opts.fetchImpl]
 * @returns {Promise<{code: string, expiresAt: number, machineId: string|null, install?: string, server?: string, httpBase: string, wsUrl: string}>}
 */
async function requestInvite({ server, username, password, machineId, label, ttlMinutes, caFile, insecureSkipTlsVerify = false, fetchImpl } = {}) {
  const { httpBase, wsUrl } = resolveServerUrls(server);
  if (!username || !password) throw new Error('需要管理员用户名和密码');
  const doFetch = fetchImpl || makeRelayFetch(server, givenTls({ caFile, insecureSkipTlsVerify }));

  const post = async (pathname, body, token) => {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    let res;
    try {
      res = await doFetch(`${httpBase}${pathname}`, { method: 'POST', headers, body: JSON.stringify(body) });
    } catch (e) {
      throw unreachable(httpBase, e);
    }
    const json = await res.json().catch(() => null);
    if (!res.ok) throw new Error(json?.error || `${pathname} 失败（HTTP ${res.status}）`);
    return json;
  };

  const { token } = await post('/api/login', { username, password });
  if (!token) throw new Error('登录没有返回 token');
  const invite = await post('/api/machines/invite', {
    machineId: machineId || null, label: label || null, ttlMinutes: ttlMinutes || undefined,
  }, token);
  return { ...invite, httpBase, wsUrl };
}

module.exports = { join, requestInvite, resolveServerUrls, savedRelay, defaultMachineId };

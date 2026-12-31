// packages/server/index.js
const express = require('express');
const path = require('node:path');
const { createUser, verifyPassword, generateToken, authMiddleware, listUsers, updatePassword, isAdmin, getProfile, updateProfile } = require('./auth');
const { validateNickname, validateAvatar, validateLanguage, validateAccent } = require('./profile-rules');
const owners = require('./session-owners');
const pins = require('./session-pins');
const projectFolders = require('./session-folders.mts');
const machineTokens = require('./machine-tokens');
const { isSharedAccount } = require('./agent-identity');
const { sessionIdOf, hasMachineToken, authenticateMachine } = require('./relay');
const versionInfo = require('../../lib/version-info.mts');
const { installCommand } = require('../../lib/release-source.mts');
const { RELAY_HEADER } = require('../../lib/http-proxy.mts');
const usage = require('./usage-store');
const { createStaticHandler, applyPageSecurityHeaders } = require('./static-assets');
const { loginThrottle, LoginLockedError, AuthBusyError } = require('./login-guard.mts');
const notifyStore = require('./notify-store');
const notifyDelivery = require('./notify-delivery');

const app = express();
// 安全头（static-assets.js 的 PAGE_SECURITY_HEADERS）：排在所有路由前面，/api 与页面都带；/preview 有自己的一套隔离头
app.use((req, res, next) => {
  if (req.path !== '/preview' && !req.path.startsWith('/preview/')) applyPageSecurityHeaders(res);
  next();
});
// 默认 100kb 装不下一次全量用量上报（几十天 × 多模型），放宽到 2mb。
// inflate: false：没有客户端压缩请求体；解压流的迟到错误曾让一个不带凭据的请求打挂整个进程（GHSA-27r3-jxmh-p828）
app.use(express.json({ limit: '2mb', inflate: false }));
require('./feishu-http.mts').registerFeishuRoutes(app, authMiddleware, () => global.relayServer ? global.relayServer.feishu : null);
app.get('/api/doc-annotation-bridge.js', (_req, res) => {
  res.set('Access-Control-Allow-Origin', '*').set('Cross-Origin-Resource-Policy','cross-origin').type('application/javascript').send(require('./annotation-bridge.mts').bridgeJavascript);
});
require('./folder-panel-http.mts').registerFolderPanelRoutes(app, authMiddleware, () => global.relayServer);
require('./project-pages-http.mts').registerProjectPageRoutes(app, authMiddleware, () => global.relayServer);
app.get('/api/show/frame-policy', authMiddleware, asyncRoute(async (req, res) => {
  res.set('Cache-Control', 'no-store').json(await require('./show-frame-policy.mts').inspectFrame(req.query.url, req.query.origin));
}));

app.post('/api/messages/send', authMiddleware, (req, res, next) => {
  try {
    res.json(global.relayServer._agents.sendFromDashboard(req.user, req.body));
  } catch (error) {
    if (!(error instanceof require('./agent-identity').AgentError)) return next(error);
    return fail(res, error.code === 'rate_limited' ? 429 : 400, error.code, error.message);
  }
});

/**
 * 回一个错误：中文 error 照旧（旧前端直接显示它），另带稳定的 code（和可选的 params），
 * 新前端按当前界面语言渲染（docs/i18n.md 第 5 节）。只给用户在界面上碰得到的错误加 code。
 */
function fail(res, status, code, error, params) {
  return res.status(status).json(params ? { error, code, params } : { error, code });
}

// 仅管理员：会话归属的查看与转交
function adminMiddleware(req, res, next) {
  if (!isAdmin(req.user)) return fail(res, 403, 'admin_required', '需要管理员权限');
  next();
}

/**
 * async 路由的统一出口。Express 4 不接 async 处理器抛出的异常：Promise 被拒绝后无人处理，
 * Node 直接退出进程 —— 一个类型不对的登录请求就能让整个 relay 挂掉。这里兜成 500。
 */
/** 429：带 Retry-After 头（秒），params.retryAfter 给前端拼提示。 */
function tooMany(res, retryAfterMs, send) {
  const retryAfter = Math.max(1, Math.ceil(retryAfterMs / 1000));
  res.set('Retry-After', String(retryAfter));
  return send(retryAfter);
}

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch((e) => {
    // bcrypt 排队超时（login-guard.mts）：登录、注册、改密码、建用户都可能遇到
    if (e instanceof AuthBusyError && !res.headersSent) {
      return tooMany(res, e.retryAfterMs, retryAfter => fail(res, 429, 'auth_busy', '服务器正忙，请稍后再试', { retryAfter }));
    }
    console.error(`[http] ${req.method} ${req.path} 处理失败:`, e);
    if (!res.headersSent) fail(res, 500, 'server_internal', '服务器内部错误');
  });
}

/** 请求体里这些字段必须是字符串（缺省由各路由自己判空）；类型不对回 400 并返回 false。 */
function requireStrings(body, fields, res) {
  const bad = fields.filter(f => body[f] !== undefined && body[f] !== null && typeof body[f] !== 'string');
  if (!bad.length) return true;
  res.status(400).json({ error: `字段类型错误（应为字符串）: ${bad.join(', ')}` });
  return false;
}

/** 转交归属前校验目标用户存在；不存在时直接回 404 并返回 false。 */
async function ensureUserExists(owner, res) {
  const users = await listUsers();
  if (users.some(u => u.username === owner)) return true;
  fail(res, 404, 'user_not_found', `用户不存在: ${owner}`, { username: owner });
  return false;
}

// 直接浏览 HTML 看板（docs/project-docs.md 第 11 节）：/preview/<预览凭据>/<项目里的路径>，由 relay 转给开发机分块读。
// 必须排在静态前端与 SPA fallback 之前；鉴权靠路径里的预览凭据（不是登录票），隔离头与出错页都在 site-preview.mts 里
app.use('/preview', (req, res) => {
  if (!global.relayServer) return res.status(503).type('text/plain').send('Relay not available');
  global.relayServer.site.handleHttp(req, res);
});

// 静态前端：预压缩（.br/.gz）协商 + 带哈希的 /assets 长缓存、入口页 no-cache（见 static-assets.js）
const serveFrontend = createStaticHandler(path.join(__dirname, 'frontend/dist'));
function serveEntry(file) {
  return (req, res, next) => {
    const originalUrl = req.url;
    req.url = file;
    serveFrontend(req, res, err => {
      req.url = originalUrl;
      next(err);
    });
  };
}
const desktopEntry = serveEntry('/index.html');
/** 跟随者本机出的静态资源带上这个头（值是本节点 id），排查时能分清页面资源是哪台出的 */
const LOCAL_ASSET_HEADER = 'x-hare-asset-node';
const isAssetRequest = (req) => (req.method === 'GET' || req.method === 'HEAD') && (req.url || '').startsWith('/assets/');
app.get('/', desktopEntry);
app.use(serveFrontend);

// ── 前端版本号 ────────────────────────────────────────────────
// dist/index.html 的 mtime。菜单栏程序拿它确认一个地址后面是不是 Hare；以前打开的旧页面还在轮询它。
// 现在的页面自己比对入口页里的主文件名（frontend/src/useBuildWatch.js），不问这里。
// 必须**按请求现算**而不是启动时算一次 —— 部署前端只是 rsync 一份新 dist，不重启服务。
// stat 结果缓存 10 秒，避免多个标签页轮询把它变成 stat 风暴。
const INDEX_HTML = path.join(__dirname, 'frontend/dist/index.html');
let _buildCache = { id: null, at: 0 };
app.get('/api/build', (req, res) => {
  const now = Date.now();
  if (now - _buildCache.at > 10_000) {
    let id = 'unknown';
    try { id = String(require('node:fs').statSync(INDEX_HTML).mtimeMs); } catch { /* dist 还没构建 */ }
    _buildCache = { id, at: now };
  }
  // 这条接口自己绝不能被缓存，否则轮询永远拿到同一个答案
  res.set('Cache-Control', 'no-store');
  res.json({ buildId: _buildCache.id });
});

// 注册仅在空库开放；管理员建号走下方独立入口。
app.post('/api/register', asyncRoute(async (req, res) => {
  const { username, password } = req.body || {};
  if (!requireStrings(req.body || {}, ['username', 'password'], res)) return;
  if (!username || !password) return fail(res, 400, 'credentials_required', '用户名和密码不能为空');
  if (username.length < 2) return fail(res, 400, 'username_too_short', '用户名至少2个字符', { min: 2 });
  if (password.length < 6) return fail(res, 400, 'password_too_short', '密码至少6个字符', { min: 6 });
  try {
    const user = await createUser(username, password, null, { onlyIfEmpty: true });
    if (!user) return fail(res, 403, 'registration_closed', '注册已关闭，请联系管理员');
    const token = generateToken(user);
    res.json({ token, username: user.username });
  } catch (e) {
    if (e instanceof AuthBusyError) throw e;
    if (e.message?.includes('UNIQUE')) return fail(res, 409, 'username_taken', '用户名已存在');
    fail(res, 500, 'register_failed', '注册失败');
  }
}));

// 管理员创建用户
app.post('/api/admin/users', authMiddleware, adminMiddleware, asyncRoute(async (req, res) => {
  const { username, password } = req.body || {};
  if (!requireStrings(req.body || {}, ['username', 'password'], res)) return;
  if (!username || !password) return fail(res, 400, 'credentials_required', '用户名和密码不能为空');
  if (password.length < 6) return fail(res, 400, 'password_too_short', '密码至少6个字符', { min: 6 });
  try {
    const user = await createUser(username, password);
    res.json({ id: user.id, username: user.username });
  } catch (e) {
    if (e instanceof AuthBusyError) throw e;
    if (e.message?.includes('UNIQUE')) return fail(res, 409, 'username_taken', '用户名已存在');
    fail(res, 500, 'create_user_failed', '创建失败');
  }
}));

// 登录
app.post('/api/login', asyncRoute(async (req, res) => {
  const { username, password } = req.body || {};
  if (!requireStrings(req.body || {}, ['username', 'password'], res)) return;
  if (!username || !password) return fail(res, 400, 'credentials_required', 'Missing fields');
  // 按用户名的失败计数与锁定（login-guard.mts）：失败名额在比对密码之前就占上，成功再清零
  const locked = (ms) => tooMany(res, ms, retryAfter => fail(res, 429, 'login_locked', '失败次数过多，请稍后再试', { retryAfter }));
  if (loginThrottle.lockedFor(username)) return locked(loginThrottle.lockedFor(username));
  let user;
  try {
    user = await verifyPassword(username, password, () => loginThrottle.reserve(username));
  } catch (e) {
    if (e instanceof LoginLockedError) return locked(e.retryAfterMs);
    throw e;
  }
  if (!user) return fail(res, 401, 'invalid_credentials', 'Invalid credentials');
  loginThrottle.succeed(username);
  notifyStore.transferEnrolledDevice(user.username, req.body.subscription);
  const token = generateToken(user);
  res.json({ token, username: user.username });
}));

// 滑动续期：凭一张仍有效的 token 换一张新的 30 天票，载荷与登录一致。
// role 在这里重新取自库 —— 它平时只认票里的值，续期就是它跟上库里变更的时机；
// 用户已被删时 getProfile 为空，同样回 401。票已过期 / 已被撤销则在 authMiddleware 就被拒了。
app.post('/api/session/refresh', authMiddleware, asyncRoute(async (req, res) => {
  const profile = await getProfile(req.user.username);
  if (!profile) return fail(res, 401, 'user_gone', '用户已不存在，请重新登录');
  const { id, username, role } = profile;
  res.json({ token: generateToken({ id, username, role, tv: req.user.tv ?? 0 }), username });
}));

// 当前用户信息。
// role 仍取自 JWT（授权判定的单一真源就是这张票，和 WS 的 whoami 保持一致）；
// nickname / avatar / language / accent 则每次查库 —— token 要隔很久才续期，改完昵称不能等到那时才生效。
// language（界面语言）与 accent（强调色）没存过时是 null，但字段总在响应里：前端据「有没有这个字段」判断 relay 认不认它们
// （docs/i18n.md、docs/appearance.md）。
app.get('/api/me', authMiddleware, asyncRoute(async (req, res) => {
  const profile = await getProfile(req.user.username);
  if (!profile) return fail(res, 401, 'user_gone', '用户已不存在，请重新登录');
  res.json({
    username: profile.username,
    role: req.user.role || 'user',
    nickname: profile.nickname,
    avatar: profile.avatar,
    language: profile.language,
    accent: profile.accent,
    defaultMachine: profile.defaultMachine,
    defaultHarness: profile.defaultHarness,
    maxAutoWorkers: profile.maxAutoWorkers,
    migration: profile.migration,
  });
}));

// New sessions are available on every registered machine; session ownership is separate.
// Only expose IDs and availability here, not the administrative machine ledger.
function launchMachines() {
  const online = global.relayServer ? [...global.relayServer.machines.keys()] : [];
  const ids = machineTokens.launchMachineIds(online);
  return [...ids].map(machineId => ({ machineId, online: online.includes(machineId) }));
}
app.get('/api/launch-machines', authMiddleware, (req, res) => res.json(launchMachines()));

// 修改自己的个人信息（昵称 / 头像 / 界面语言 / 强调色）。只改自己，没有按用户名指定目标的入口。
// 字段语义：不传 = 不动，传 null / '' = 清空并回落默认（默认头像、以用户名当昵称）。
app.patch('/api/profile', authMiddleware, asyncRoute(async (req, res) => {
  const body = req.body || {};
  const patch = {};

  if ('nickname' in body) {
    const checked = validateNickname(body.nickname);
    if (!checked.ok) return fail(res, 400, checked.code, checked.error, checked.params);
    patch.nickname = checked.value;
  }
  if ('avatar' in body) {
    const checked = validateAvatar(body.avatar);
    if (!checked.ok) return fail(res, 400, checked.code, checked.error, checked.params);
    patch.avatar = checked.value;
  }
  if ('language' in body) {
    const checked = validateLanguage(body.language);
    if (!checked.ok) return fail(res, 400, checked.code, checked.error, checked.params);
    patch.language = checked.value;
  }
  if ('accent' in body) {
    const checked = validateAccent(body.accent);
    if (!checked.ok) return fail(res, 400, checked.code, checked.error, checked.params);
    patch.accent = checked.value;
  }
  if ('defaultMachine' in body) {
    const value = body.defaultMachine;
    if (value === null || value === '') patch.defaultMachine = null;
    else if (typeof value !== 'string' || !launchMachines().some(m => m.machineId === value)) {
      return fail(res, 400, 'invalid_default_machine', '请选择已登记的开发机');
    } else patch.defaultMachine = value;
  }
  if ('maxAutoWorkers' in body) {
    if (!Number.isSafeInteger(body.maxAutoWorkers) || body.maxAutoWorkers < 0) return fail(res, 400, 'invalid_worker_limit', '自动 worker 上限必须是非负整数');
    patch.maxAutoWorkers = body.maxAutoWorkers;
  }
  if ('defaultHarness' in body) {
    if (!['claude', 'codex', 'opencode'].includes(body.defaultHarness)) return fail(res, 400, 'invalid_default_harness', '请选择支持的 agent');
    patch.defaultHarness = body.defaultHarness;
  }
  if ('migration' in body) {
    if (typeof body.migration?.allowAgents !== 'boolean') return fail(res, 400, 'invalid_migration_setting', '迁移设置必须是布尔值');
    patch.migration = { allowAgents: body.migration.allowAgents };
  }
  if (!Object.keys(patch).length) {
    return fail(res, 400, 'no_profile_fields', '没有要修改的字段（nickname / avatar / language / accent / defaultMachine）');
  }

  try {
    const profile = await updateProfile(req.user.username, patch);
    if ('language' in patch) global.relayServer?.notifyStreams.changed();
    res.json({
      username: profile.username,
      role: req.user.role || 'user',
      nickname: profile.nickname,
      avatar: profile.avatar,
      language: profile.language,
      accent: profile.accent,
      defaultMachine: profile.defaultMachine,
      defaultHarness: profile.defaultHarness,
      maxAutoWorkers: profile.maxAutoWorkers,
      migration: profile.migration,
    });
  } catch (e) {
    if (e.message === 'User not found') {
      return fail(res, 401, 'user_gone', '用户已不存在，请重新登录');
    }
    console.error('[profile] 保存失败:', e);
    fail(res, 500, 'save_failed', '保存失败');
  }
}));

// ── 通知（手机 Web Push / 飞书机器人，docs/notifications.md）──────────────
// 只管自己的设置：没有按用户名指定目标的入口。
app.get('/api/notify', authMiddleware, (req, res) => {
  res.json(notifyStore.publicView(req.user.username));
});

app.put('/api/notify/kinds', authMiddleware, (req, res) => {
  const err = notifyStore.setKinds(req.user.username, req.body?.kinds);
  if (err) return res.status(400).json({ error: err });
  global.relayServer?.notifyStreams.changed();
  res.json(notifyStore.publicView(req.user.username));
});

app.put('/api/notify/feishu', authMiddleware, (req, res) => {
  const err = notifyStore.setFeishu(req.user.username, req.body || {});
  // 地址不在白名单（outbound-guard.mts）：带 code；其余校验错误还是中文原文
  if (err?.code === 'feishu_webhook_not_allowed') return fail(res, 400, 'feishu_webhook_not_allowed', err.error, err.params);
  if (err) return res.status(400).json({ error: err });
  res.json(notifyStore.publicView(req.user.username));
});

app.delete('/api/notify/feishu', authMiddleware, (req, res) => {
  notifyStore.clearFeishu(req.user.username);
  res.json(notifyStore.publicView(req.user.username));
});

// 这台设备订阅了推送：subscription = PushSubscription.toJSON()，base = 点通知要打开的页面（…/m 或 …/）
app.post('/api/notify/devices', authMiddleware, (req, res) => {
  const err = notifyStore.addDevice(req.user.username, req.body || {});
  if (err?.code === 'push_endpoint_not_allowed') return fail(res, 400, 'push_endpoint_not_allowed', err.error, err.params);
  if (err) return res.status(400).json({ error: err });
  res.json(notifyStore.publicView(req.user.username));
});

app.delete('/api/notify/devices', authMiddleware, (req, res) => {
  // 幂等：推送服务回过 410 时服务端已经删了它，设备上再点「关闭」照样成功
  const endpoint = req.body?.endpoint;
  if (typeof endpoint !== 'string') return res.status(400).json({ error: 'endpoint 必须是字符串' });
  notifyStore.removeDevice(req.user.username, endpoint);
  res.json(notifyStore.publicView(req.user.username));
});

// 发一条测试通知：channel = push（可带 endpoint 只发这台设备）、feishu，或 app（此刻连着的手机 App）
app.post('/api/notify/test', authMiddleware, asyncRoute(async (req, res) => {
  const { channel, endpoint } = req.body || {};
  if (channel === 'app') {
    const connections = await global.relayServer?.notifyStreams.sendTest(req.user.username);
    if (!connections) return fail(res, 404, 'app_not_connected', '没有手机 App 连着，请先在 App 里打开通知');
    return res.json({ results: [{ channel, ok: true, connections }], ...notifyStore.publicView(req.user.username) });
  }
  if (channel !== 'push' && channel !== 'feishu') return res.status(400).json({ error: 'channel 须是 push、feishu 或 app' });
  const results = await notifyDelivery.deliver(req.user.username, { kind: 'test' }, { channel, endpoint });
  if (!results.length) {
    return channel === 'push' ? fail(res, 404, 'push_not_subscribed', '这台设备还没订阅推送') : fail(res, 404, 'feishu_not_configured', '还没配飞书机器人');
  }
  res.json({ results, ...notifyStore.publicView(req.user.username) });
}));

// ── 流量统计（仅管理员，只读，docs/traffic-stats.md）────────────
// 最近 N 小时（默认 24，最多 30 天）的逐小时汇总 + 当前这一小时到现在为止的计数。只有方向、类型、字节数、机器、用户，没有内容。
app.get('/api/admin/traffic', authMiddleware, adminMiddleware, (req, res) => {
  const relay = global.relayServer;
  if (!relay) return fail(res, 503, 'relay_unavailable', 'Relay not available');
  const hours = Math.min(24 * 30, Math.max(1, Number.parseInt(String(req.query.hours ?? '24'), 10) || 24));
  res.set('Cache-Control', 'no-store');
  res.json({ window: hours, ...relay.traffic.recent(hours) });
});

// ── 会话归属管理（仅管理员）────────────────────────────────
// 列出 relay 当前已知的全部会话及其归属，无主会话 owner 为 null
app.get('/api/session-owners', authMiddleware, adminMiddleware, (req, res) => {
  const relay = global.relayServer;
  if (!relay) return fail(res, 503, 'relay_unavailable', 'Relay not available');
  const sessions = relay.getAllSessions().map(s => {
    const sessionId = sessionIdOf(s);
    return { machineId: s.machineId, sessionId, cwd: s.cwd || '', owner: owners.getOwner(s.machineId, sessionId) };
  });
  res.json({ sessions, ledger: owners.listOwners(), folderLedger: owners.listFolderOwners() });
});

// 转交单个会话归属
app.post('/api/session-owners', authMiddleware, adminMiddleware, asyncRoute(async (req, res) => {
  const { machineId, sessionId, owner } = req.body || {};
  if (!requireStrings(req.body || {}, ['machineId', 'sessionId', 'owner'], res)) return;
  if (!machineId || !sessionId || !owner) {
    return res.status(400).json({ error: 'machineId / sessionId / owner 不能为空' });
  }
  if (!await ensureUserExists(owner, res)) return;
  owners.setOwner(machineId, sessionId, owner);
  global.relayServer?.refreshSessionLists();
  res.json({ ok: true, machineId, sessionId, owner });
}));

// 批量认领：把指定机器上（不传则全部机器）当前所有会话归给某用户。
// onlyUnowned=true 时只登记无主会话，不动已有归属 —— 存量迁移的安全默认。
app.post('/api/session-owners/claim-all', authMiddleware, adminMiddleware, asyncRoute(async (req, res) => {
  const { owner, machineId, onlyUnowned = true } = req.body || {};
  if (!requireStrings(req.body || {}, ['owner', 'machineId'], res)) return;
  if (!owner) return res.status(400).json({ error: 'owner 不能为空' });
  if (!await ensureUserExists(owner, res)) return;
  const relay = global.relayServer;
  if (!relay) return fail(res, 503, 'relay_unavailable', 'Relay not available');

  const claimed = [];
  for (const s of relay.getAllSessions()) {
    if (machineId && s.machineId !== machineId) continue;
    const sessionId = sessionIdOf(s);
    if (!sessionId) continue;
    if (onlyUnowned && owners.getOwner(s.machineId, sessionId)) continue;
    claimed.push({ machineId: s.machineId, sessionId });
  }
  // 批量登记只落一次盘（单条 setOwner = 一次全库 export + 写文件）
  owners.setOwners(claimed.map(c => ({ machineId: c.machineId, id: c.sessionId, owner })));
  relay.refreshSessionLists();
  res.json({ ok: true, owner, count: claimed.length, claimed });
}));

// 单个窗口的共享名单。收件人获得该终端的查看和操作权限，归属保持不变。
function sharingTarget(req, res, next) {
  const { machineId, sessionId } = req.method === 'GET' ? req.query : (req.body || {});
  if (typeof machineId !== 'string' || !machineId || typeof sessionId !== 'string' || !sessionId) {
    return res.status(400).json({ error: 'machineId / sessionId 不能为空' });
  }
  if (!owners.canManageSharing(req.user, machineId, sessionId)) {
    return fail(res, 403, 'share_forbidden', '只有窗口所有者或管理员可以管理共享');
  }
  const exists = owners.getOwner(machineId, sessionId) || global.relayServer?.getAllSessions()
    .some(s => s.machineId === machineId && sessionIdOf(s) === sessionId);
  if (!exists) return fail(res, 404, 'session_not_found', '窗口不存在');
  req.sharingTarget = { machineId, sessionId };
  next();
}

function sharingState(machineId, sessionId) {
  return { machineId, sessionId, owner: owners.getOwner(machineId, sessionId), users: owners.getShares(machineId, sessionId) };
}

app.get('/api/session-shares', authMiddleware, sharingTarget, asyncRoute(async (req, res) => {
  const { machineId, sessionId } = req.sharingTarget;
  const users = await listUsers();
  res.json({ ...sharingState(machineId, sessionId), availableUsers: users.map(u => u.username) });
}));

app.post('/api/session-shares', authMiddleware, sharingTarget, asyncRoute(async (req, res) => {
  const { machineId, sessionId } = req.sharingTarget;
  const { username } = req.body;
  if (typeof username !== 'string' || !username) return fail(res, 400, 'share_user_required', '请选择共享用户');
  if (!await ensureUserExists(username, res)) return;
  owners.addShare(machineId, sessionId, username);
  global.relayServer?.refreshSessionLists();
  res.json(sharingState(machineId, sessionId));
}));

app.delete('/api/session-shares', authMiddleware, sharingTarget, (req, res) => {
  const { machineId, sessionId } = req.sharingTarget;
  const { username } = req.body;
  if (typeof username !== 'string' || !username) return fail(res, 400, 'unshare_user_required', '请选择取消共享的用户');
  owners.removeShare(machineId, sessionId, username);
  global.relayServer?.refreshSessionLists();
  res.json(sharingState(machineId, sessionId));
});

// 修改密码
app.post('/api/change-password', authMiddleware, asyncRoute(async (req, res) => {
  const { oldPassword, newPassword } = req.body || {};
  if (!requireStrings(req.body || {}, ['oldPassword', 'newPassword'], res)) return;
  if (!oldPassword || !newPassword) {
    return fail(res, 400, 'passwords_required', '旧密码和新密码不能为空');
  }
  if (newPassword.length < 6) {
    return fail(res, 400, 'password_too_short', '新密码至少6个字符', { min: 6 });
  }

  try {
    const updated = await updatePassword(req.user.username, oldPassword, newPassword);
    // updatePassword 让所有旧票作废，给当前设备补发一张新的，否则它自己也掉线。
    // 已建立的 WS 在响应送出之后再踢：先让新票到达前端，前端收到 4001 才有票可续。
    res.on('finish', () => global.relayServer?.disconnectUser(updated.username));
    res.json({ success: true, message: '密码修改成功', token: generateToken(updated) });
  } catch (e) {
    if (e instanceof AuthBusyError) throw e;
    if (e.message.includes('Invalid old password')) {
      return fail(res, 401, 'wrong_old_password', '旧密码错误');
    }
    fail(res, 500, 'change_password_failed', '修改失败');
  }
}));

// 获取指定机器的目录列表
app.get('/api/machines/:machineId/directories', authMiddleware, asyncRoute(async (req, res) => {
  const { machineId } = req.params;
  const { path: dirPath } = req.query;

  if (dirPath !== undefined && typeof dirPath !== 'string')
    return fail(res, 400, 'invalid_message_field', 'Expected a directory path', { field: 'path' });
  const relay = global.relayServer;
  if (!relay) return fail(res, 503, 'relay_unavailable', 'Relay not available');

  const controller = new AbortController();
  res.once('close', () => controller.abort());
  try {
    const result = await relay.listDirectory(machineId, dirPath, controller.signal);
    if (result.error) {
      const status = { access_denied: 403, file_not_found: 404, not_a_directory: 400 }[result.code] || 502;
      return fail(res, status, result.code, result.error, result.params);
    }
    res.json({ path: result.directory, entries: result.entries });
  } catch (error) {
    if (res.destroyed) return;
    if (error.code === 'machine_offline') return fail(res, 404, error.code, error.message, { machineId });
    if (error.code === 'directory_no_response') return fail(res, 504, error.code, error.message);
    throw error;
  }
}));

// ── 开发机装机（邀请码 → 绑定机器的长期 token）────────────────
// 装一台机器以前要：改 dashboard 的 systemd unit 加一条 MACHINE_TOKENS、重启服务
// （打断所有浏览器连接）、再把那串明文 token 抄进部署文档。现在：管理员发一个一次性码，
// 机器自己换一把只属于它的 token，零重启；撤销就是删一行。台账见 machine-tokens.js。

// 签发一次性邀请码。machineId 可选：给定则此码只能换成那台机器的 token
// （也是给已有机器换新 token 的唯一途径），留空则装机时由客户端提出自己的名字。
app.post('/api/machines/invite', authMiddleware, adminMiddleware, (req, res) => {
  if (!requireStrings(req.body || {}, ['machineId', 'label'], res)) return;
  const { machineId = null, label = null, ttlMinutes } = req.body || {};
  const ttlMs = Number(ttlMinutes) > 0 ? Number(ttlMinutes) * 60_000 : undefined;
  const name = machineId ? String(machineId).trim() : null;
  const bad = name && machineTokens.badMachineName(name);
  if (bad) return fail(res, 400, 'invalid_machine_name', bad, { machineId: name });
  machineTokens.pruneInvites();
  const invite = machineTokens.createInvite({
    machineId: name,
    label: label ? String(label).trim() : null,
    createdBy: req.user.username,
    ttlMs,
  });
  // code 是明文，只在这一次响应里出现（库里只有它的 sha256）。install：新机器上还没有 hare 时用的安装命令。
  // server：页面从开发机自己的入口打开时才有，是 relay 的地址。页面自己的网址是那台开发机，写进它的配置，它就会连自己
  res.json({ ...invite, install: installCommand(versionInfo.buildInfo()), server: req.headers[RELAY_HEADER] });
});

// 用邀请码换 token。**不带 JWT** —— 新机器上还没有任何账号凭据，码本身就是凭据。
app.post('/api/machines/join', (req, res) => {
  // 不带凭据的接口：对象当 code 会让 String() 抛错，对象当 machineId 会被登记成 "[object Object]"
  if (!requireStrings(req.body || {}, ['code', 'machineId', 'label'], res)) return;
  const { code, machineId = null, keepName, label = null } = req.body || {};
  if (!code) return res.status(400).json({ error: 'code 不能为空' });
  const result = machineTokens.redeemInvite(code, {
    machineId: machineId ? String(machineId).trim() : null,
    keepName: keepName === true,
    label: label ? String(label).trim() : null,
  });
  if (result.error) {
    // 码不对/过期/已用 一律 401：别让调用方据此区分「这个码存在过」。
    // 名字的问题不是凭据问题：和已登记的对不上是 409，不能用是 400，都给出可操作的提示。
    const status = { machine_exists: 409, other_machine: 409, missing_machine_id: 400, invalid_machine_name: 400 }[result.code] || 401;
    return res.status(status).json({ error: result.error, code: result.code });
  }
  console.log(`[machines] ${result.machineId} 用邀请码完成装机`);
  // 新 token 此刻才签出，还没有任何连接用它：这台机器名下现有的连接一定是凭旧凭据建立的
  // （换 token 正是因为旧的不能再用），鉴权只发生在握手那一刻，不踢它会一直挂着。
  global.relayServer?.disconnectMachine(result.machineId, 'machine token rotated');
  res.json({ machineToken: result.machineToken, machineId: result.machineId });
});

// 开发机问 relay「你认不认我、看不看得到我在线、我报的是哪个版本」（docs/install.md 第 5、7 节）：
// `hare doctor` 查令牌与连通性，`hare upgrade` 据此确认新版本真的连上了。鉴权与 WebSocket 握手同一套（authenticateMachine）。
app.get('/api/machines/self', (req, res) => {
  const auth = authenticateMachine(req.headers['x-machine-token'], req.headers['x-machine-id']);
  if (!auth) return res.status(401).json({ error: '机器令牌无效或已被撤销' });
  const m = global.relayServer?.machines.get(auth.machineId);
  res.json({
    machineId: auth.machineId, bound: auth.bound, online: !!m,
    daemon: m?.daemon || null, relay: versionInfo.buildInfo(),
  });
});

// 台账 + 在线状态。不含任何 token 材料。
// sharedAccount：这台机器此刻是否被判为共用账号（在线会话的主人不止一人；离线为 false），
// 面板据此提示管理员「它发起的 agent 请求现在只能触达本机」，配合 trustSharedAccount 开关看。
app.get('/api/machines', authMiddleware, adminMiddleware, (req, res) => {
  const relay = global.relayServer;
  const online = new Set(relay ? [...relay.machines.keys()] : []);
  const machines = machineTokens.listMachines().map(m => ({
    ...m, online: online.has(m.machineId), sharedAccount: relay ? isSharedAccount(relay, m.machineId) : false,
    // 在线机器的 daemon 自报的代码版本 / Node / 终端后端（旧 daemon 不报，为 null）
    daemon: relay?.machines.get(m.machineId)?.daemon || null,
    // 「可接任」（docs/multi-relay.md 第 8 节）：在不在集群名单里、daemon 最近报的节点状态
    relayNode: relay?.clusterJoin ? {
      member: relay.cluster.members().some(x => x.machineId === m.machineId),
      status: relay.clusterJoin.status(m.machineId),
    } : null,
  }));
  // 还在用旧全局 token 的机器不在台账里，但它们确实在线 —— 列出来才知道还剩几台没换装
  const legacy = [...online].filter(id => !machineTokens.hasMachine(id)).map(machineId => ({ machineId }));
  res.json({ machines, legacyMachines: legacy, pendingInvites: machineTokens.listPendingInvites(), cluster: !!relay?.cluster });
});

// 撤销一台机器：token 立刻失效，并把它已经建立的连接踢掉
// （鉴权只在握手那一刻发生，不踢的话它能一直挂着）。
app.delete('/api/machines/:machineId', authMiddleware, adminMiddleware, (req, res) => {
  const { machineId } = req.params;
  const revoked = machineTokens.revokeMachine(machineId);
  if (!revoked) return fail(res, 404, 'machine_not_registered', `机器未登记: ${machineId}`, { machineId });
  // 可接任的机器（docs/multi-relay.md 第 8 节）：移出成员名单，在线就先让它停节点、删数据，再断开
  global.relayServer?.clusterJoin?.setStandby(machineId, false);
  const disconnected = global.relayServer?.removeMachine(machineId) || false;
  res.json({ ok: true, machineId, disconnected });
});

// 设置 / 清除一台机器的默认主人（会话间消息：这台机器上的无主会话按它认定代理身份，见 docs/session-messaging.md 第 11 节）。
// body: { owner: "<用户名>" } 设置；{ owner: null } 清除。只对台账里的机器生效（旧全局 token 的机器没有台账行）。
app.put('/api/machines/:machineId/default-owner', authMiddleware, adminMiddleware, asyncRoute(async (req, res) => {
  const { machineId } = req.params;
  if (!requireStrings(req.body || {}, ['owner'], res)) return;
  const owner = req.body?.owner || null;
  if (!machineTokens.hasMachine(machineId)) return fail(res, 404, 'machine_not_registered', `机器未登记: ${machineId}`, { machineId });
  if (owner && !await ensureUserExists(owner, res)) return;
  machineTokens.setDefaultOwner(machineId, owner);
  global.relayServer?.notifyStreams.changed();
  res.json({ ok: true, machineId, defaultOwner: owner });
}));

// 打开 / 关闭一台机器的「信任共用账号」（docs/session-messaging.md 4.2 节）。
// body: { trusted: true | false }。默认关：机器上的会话主人不止一人（共用一个 Unix 账号，进程能互相冒充）时，
// 它发起的 agent 请求只能触达本机；打开后不再有这条限制，其余判权（按会话主人 ownOnly）照旧。
// 判权每次请求现算、直接读台账缓存，改完对已连接的机器立即生效。只对台账里的机器生效（旧全局 token 的机器没有台账行）。
app.put('/api/machines/:machineId/trust-shared-account', authMiddleware, adminMiddleware, (req, res) => {
  const { machineId } = req.params;
  const trusted = req.body?.trusted;
  if (typeof trusted !== 'boolean') return res.status(400).json({ error: 'trusted 必须是 true 或 false' });
  if (!machineTokens.hasMachine(machineId)) return fail(res, 404, 'machine_not_registered', `机器未登记: ${machineId}`, { machineId });
  machineTokens.setTrustSharedAccount(machineId, trusted);
  console.log(`[machines] ${req.user.username} 把 ${machineId} 的「信任共用账号」${trusted ? '打开' : '关闭'}`);
  const relay = global.relayServer;
  res.json({
    ok: true, machineId, trustSharedAccount: trusted, sharedAccount: relay ? isSharedAccount(relay, machineId) : false,
  });
});

// 打开 / 关闭一台机器的「可接任」（docs/multi-relay.md 第 8 节）。body: { enabled: true | false }。
// 打开：它的 daemon 自检能跑 relay 后在本机起一个 relay 节点加入集群，同步一份账号库，所有 relay 都挂了时能当主。
// 关闭：移出集群名单，daemon 停掉节点、删掉本机的集群数据。只在集群模式下有（单机 relay 没有可接任一说）。
app.put('/api/machines/:machineId/relay-standby', authMiddleware, adminMiddleware, (req, res) => {
  const { machineId } = req.params;
  const enabled = req.body?.enabled;
  if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'enabled 必须是 true 或 false' });
  const relay = global.relayServer;
  if (!relay?.clusterJoin) return fail(res, 409, 'not_cluster', '这个 relay 没有组成集群（docs/multi-relay.md），没有「可接任」');
  if (!machineTokens.hasMachine(machineId)) return fail(res, 404, 'machine_not_registered', `机器未登记: ${machineId}`, { machineId });
  machineTokens.setRelayStandby(machineId, enabled);
  relay.clusterJoin.setStandby(machineId, enabled);
  console.log(`[machines] ${req.user.username} 把 ${machineId} 的「可接任」${enabled ? '打开' : '关闭'}`);
  res.json({ ok: true, machineId, relayStandby: enabled, status: relay.clusterJoin.status(machineId) });
});

// ── 用量台账（Claude Code / Codex）────────────────────────────
// 上报口用 machineToken 鉴权而不是 JWT：采集器跑在 cron 里，24h 就过期的 JWT
// 没法无人值守续期；machineToken 和 WS 握手共用同一份名单，装机时已经配好了。
app.post('/api/usage/report', asyncRoute(async (req, res) => {
  const token = req.headers['x-machine-token'];
  if (!hasMachineToken(token)) {
    return fail(res, 401, 'usage_invalid_token', 'invalid machine token');
  }
  const { records } = req.body || {};
  if (!Array.isArray(records)) return fail(res, 400, 'usage_records_array', 'records 必须是数组');
  if (records.length > 2000) return fail(res, 413, 'usage_report_limit', 'records 单次上限 2000 条', { max: 2000 });
  for (const [index, r] of records.entries()) {
    const err = usage.validateRecord(r);
    if (err) return fail(res, 400, err.code, `records[${index}]: ${err.error}`, { index, field: err.field });
    const identity = authenticateMachine(token, r.machineId);
    if (!identity || identity.machineId !== r.machineId) {
      return fail(res, 403, 'usage_machine_mismatch', `records[${index}]: 无权上报该机器的用量`, { index, field: 'machineId' });
    }
  }
  try {
    const { written } = await usage.upsertRecords(records);
    res.json({ ok: true, written });
  } catch (e) {
    console.error('[usage] 上报写入失败:', e);
    fail(res, 500, 'usage_write_failed', '用量写入失败');
  }
}));

// 查询口用 JWT。普通用户被强制限定成自己，只有管理员能看全员、并用 ?username= 下钻。
app.get('/api/usage/summary', authMiddleware, asyncRoute(async (req, res) => {
  // ?since=a&since=b 会被解析成数组，绑进 SQL 时 sql.js 抛错（或被当成 blob）
  if (['since', 'until', 'days', 'username', 'groupBy'].some(key => req.query[key] !== undefined && typeof req.query[key] !== 'string')) {
    return fail(res, 400, 'usage_invalid_filter', '用量筛选参数无效');
  }
  const { days, since, until } = req.query;
  if (days !== undefined && (!['1', '7', '30'].includes(days) || since !== undefined || until !== undefined)) {
    return fail(res, 400, 'usage_invalid_filter', '用量筛选参数无效');
  }
  const groupBy = req.query.groupBy || 'machine';
  const machineIds = req.query.machineId === undefined ? [] : (Array.isArray(req.query.machineId) ? req.query.machineId : [req.query.machineId]);
  if (!['machine', 'user', 'harness', 'model'].includes(groupBy) || !machineIds.every(id => typeof id === 'string' && id.length > 0)) {
    return fail(res, 400, 'usage_invalid_filter', '用量筛选参数无效');
  }
  const admin = isAdmin(req.user);
  const username = admin ? (req.query.username || undefined) : req.user.username;
  try {
    const data = await usage.querySummary({
      since, until, days: days && Number(days), username, machineIds, groupBy,
    });
    res.json({ ...data, scope: admin ? 'all' : 'self', username: username || null });
  } catch (e) {
    console.error('[usage] 查询失败:', e);
    fail(res, 500, 'usage_query_failed', '查询失败');
  }
}));

// ── 手机版入口 ────────────────────────────────────────────────
// /m 与 /m/* 都吐 frontend/dist/mobile.html（Vite 的第二个入口，独立的一棵 React 应用，
// 不是桌面版的响应式变体）。**必须排在下面的 SPA fallback 之前** —— app.get('*')
// 会把 /m 一起吞掉，用户点进来看到的会是桌面版。
// /m/* 同样指向它，让手机版将来加前端路由时刷新不会 404。
app.get(['/m', '/m/*'], serveEntry('/mobile.html'), (req, res) => {
  res.status(503).send('<h1>Mobile frontend not built yet. Run: cd packages/server/frontend && npm run build</h1>');
});

// SPA fallback
app.get('*', desktopEntry, (req, res) => {
  res.send('<h1>Frontend not built yet. Run: cd frontend && npm run build</h1>');
});

/**
 * 兜底错误出口，必须挂在所有路由之后。Express 自带的处理器在 NODE_ENV 不是 production 时
 * 把完整堆栈（含服务器上的绝对路径、依赖版本）写进 HTML 回给客户端 —— 一个坏 JSON 请求体、
 * 不带任何凭据就能拿到。这里统一回 JSON，不带内部细节：4xx（请求体解析失败、超长）
 * 说明是请求的问题，5xx 只记日志。
 */
app.use((err, req, res, next) => {
  const status = Number.isInteger(err.status) && err.status >= 400 && err.status < 500 ? err.status : 500;
  if (status === 500) console.error(`[http] ${req.method} ${req.path} 处理失败:`, err);
  // 响应已经发出一半时只能交给 Express 断开连接
  if (res.headersSent) return next(err);
  res.status(status).json({ error: status === 413 ? '请求体过大' : status < 500 ? '请求格式错误' : '服务器内部错误' });
});

const PORT = process.env.PORT || 3000;

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === '--create-user') {
    const username = args[1];
    if (!username) {
      console.error('Usage: node index.js --create-user <username> [--admin]');
      process.exit(1);
    }
    const role = args.includes('--admin') ? 'admin' : null;
    const readline = require('node:readline');
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(`Password for ${username}: `, async (password) => {
      rl.close();
      const user = await createUser(username, password, role);
      console.log(`User "${username}" created (role=${user.role}).`);
      process.exit(0);
    });
    return;
  }
  // 启动只有 startServer 一条路径：以前 main 和它各抄一份 relay 构造 + 证书探测 +
  // http/https 分支 + 台账初始化，两边时序还不一致。
  startServer({ port: PORT });
}

/**
 * 启动 server（CLI --server start 与直接运行都走这里）
 * @param {{ port?: number, host?: string, machineTokens?: string[], useHttps?: boolean }} opts
 */
function startServer(opts = {}) {
  const port = opts.port || process.env.PORT || 3000;
  const host = opts.host || process.env.HOST || '0.0.0.0';
  const fs = require('node:fs');
  const { addMachineTokens } = require('./relay');
  if (opts.machineTokens?.length) addMachineTokens(opts.machineTokens);
  const dataDir = path.dirname(process.env.DB_PATH || path.join(__dirname, 'users.db'));

  // 检查是否启用 HTTPS
  const certPath = process.env.SSL_CERT || path.join(__dirname, '../../certs/cert.pem');
  const keyPath = process.env.SSL_KEY || path.join(__dirname, '../../certs/key.pem');
  const useHttps = opts.useHttps !== false && fs.existsSync(certPath) && fs.existsSync(keyPath);
  const scheme = useHttps ? 'https' : 'http';

  // 多入口 relay（docs/multi-relay.md）：数据目录里有 cluster.json 时，先由集群决定本节点当主还是跟随；
  // 只有当主时才起完整的 relay，跟随时把请求转给主。没有 cluster.json 就是单机，直接起。
  const { loadClusterConfig } = require('./cluster-config.mts');
  const clusterCfg = loadClusterConfig(dataDir);
  let cluster = null;
  let relay = null;
  const upgrades = new (require('node:events').EventEmitter)();
  // 跟随者（入口）上，带内容哈希的 /assets/* 本机 dist 里有就本机出，没有才转给主：同名即同内容，
  // 和主出的入口页对得上；页面的大头（JS / CSS）不必每次从主那边拉。入口页、/api/build 仍由主答，版本以主为准。
  const localAssets = express();
  localAssets.disable('x-powered-by');
  localAssets.use((req, res, next) => { res.setHeader(LOCAL_ASSET_HEADER, cluster.cfg.self); next(); });
  localAssets.use(serveFrontend);
  localAssets.use((req, res) => {
    res.removeHeader(LOCAL_ASSET_HEADER);
    if (!cluster.handleRequest(req, res)) app(req, res);
  });
  const { httpsEntry, listenLoopback, redirectToHttps } = require('../../lib/https-entry.mts');
  const { isForwarded } = require('./cluster-proxy.mts');
  const httpsPage = httpsEntry(require('../../lib/config').loadConfig().server);
  const handler = (req, res) => {
    // 跟随者转来的请求由那台入口自己决定跳不跳：跳到这台的地址会把人带离他选的入口
    if (!isForwarded(req) && redirectToHttps(httpsPage, req, res)) return;
    if (cluster && !cluster.serving && isAssetRequest(req)) return localAssets(req, res);
    if (cluster && cluster.handleRequest(req, res)) return;
    app(req, res);
  };
  const server = useHttps
    ? require('node:https').createServer({ cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath) }, handler)
    : require('node:http').createServer(handler);
  const onUpgrade = (req, socket, head) => {
    if (cluster && cluster.handleUpgrade(req, socket, head)) return;
    if (upgrades.listenerCount('upgrade')) upgrades.emit('upgrade', req, socket, head);
    else socket.destroy();
  };
  server.on('upgrade', onUpgrade);
  let loopback = null;
  server.once('listening', () => {
    if (!useHttps) loopback = listenLoopback(httpsPage, host, () => require('node:http').createServer(handler).on('upgrade', onUpgrade), console.error);
  });

  const startRelay = async () => {
    const { RelayServer } = require('./relay');
    relay = new RelayServer({ preview: opts.preview });
    relay.cluster = cluster;
    if (cluster) {
      // 管理员标为「可接任」的开发机加入集群（docs/multi-relay.md 第 8 节）
      const { ClusterJoin, RELAY_NODE_CAPABILITY } = require('./cluster-join.mts');
      relay.clusterJoin = new ClusterJoin({
        cluster,
        send: (machineId, msg) => relay._toMachine(machineId, msg),
        isStandby: (machineId) => machineTokens.getRelayStandby(machineId),
        canRunNode: (machineId) => !!relay.machines.get(machineId)?.capabilities.includes(RELAY_NODE_CAPABILITY),
      });
      // 成员变了：在线的开发机重新拿一次地址表，所有固定节点都挂了时才知道能换到哪台开发机节点
      cluster.onNodesChanged(() => { for (const machineId of relay.machines.keys()) relay._agents.onMachineConnected(machineId); });
    }
    global.relayServer = relay;
    await loadLedgers(relay, dataDir);
    relay.attachToHttpServer(upgrades);
    await relay.initFeishu();
  };

  if (clusterCfg) {
    const { Cluster } = require('./cluster.mts');
    cluster = new Cluster({
      cfg: clusterCfg, dataDir, jwtSecret: require('./auth').jwtSecret,
      onPromote: startRelay,
      onDemote: () => {
        // 带着本机内存里的台账继续跑会和新主分叉：退出，由 systemd / launchd 拉起后以跟随者身份加入
        relay?.closeAll(1012, 'relay switching');
        setTimeout(() => { relay?.flushSessionStatus(); process.exit(75); }, 500);
      },
    });
    server.listen(port, host, () => {
      console.log(`Server running on ${scheme}://${host}:${port}（集群节点 ${clusterCfg.self}）`);
      cluster.start();
    });
  } else {
    startRelay().then(() => server.listen(port, host, () => console.log(`Server running on ${scheme}://${host}:${port}`)));
  }
  // 被 systemd / launchd 停掉或重启时：先告诉所有连接「服务重启」（1012），开发机据此带抖动地很快重连，
  // 不会当成网络故障按长间隔退避；给关闭帧半秒发出去再退出
  const shutdown = (signal) => {
    console.log(`[relay] 收到 ${signal}，以 1012 关闭全部连接后退出`);
    cluster?.stop();
    relay?.closeAll(1012, 'service restart');
    relay?.traffic.flush();   // 这一小时没满的部分也写下去（重启后同一小时会再有一行，接口按小时合并）
    server.close();
    loopback?.close();
    // closeAll 已经把攒着的会话状态写了；关闭帧发出去的这半秒里还可能收到开发机的状态消息，退出前再补写一次
    setTimeout(() => { relay?.flushSessionStatus(); process.exit(0); }, 500);
  };
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
  return server;
}

/**
 * 开始接受连接之前把各台账载入内存。
 * 先载入归属台账再开始监听：台账为空时所有会话都会被判为无主，普通用户会在这个窗口内看到空列表。
 * （同一次 getDb 也把 token_version 载入内存，verifyToken 在此之前一律拒绝，所以握手必须排在它后面。）
 */
async function loadLedgers(relay, dataDir) {
  const count = await owners.init();
  console.log(`[relay] 会话归属台账已载入 ${count} 条，文件夹 ${owners.folderLedgerSize()} 条`);
  // 机器台账同样要在开始接受握手之前载入：空台账会让所有装过机的机器退回旧名单判定，
  // 那条路不绑 machineId。
  const machineCount = await machineTokens.init();
  console.log(`[relay] 开发机台账已载入 ${machineCount} 台`);
  // 置顶记录也要先载入：晚于握手的话，重连上来的浏览器第一份列表里置顶组是空的
  console.log(`[relay] 会话置顶已载入 ${await pins.init()} 条`);
  relay._notifier.init(dataDir);
  // 项目文件夹（project-folders.json，与 users.db 同目录）同理：晚于握手的话，第一份列表里会话全是没归类的
  relay.localDocs.store.init(dataDir);
  relay.shows.init(dataDir);
  const folderCounts = projectFolders.init(dataDir);
  console.log(`[relay] 项目文件夹已载入 ${folderCounts.folders} 个、归属 ${folderCounts.assignments} 条`);
  console.log(`[relay] 项目页已载入 ${await require('./project-pages.mts').init()} 个`);
  // 通知设置与 VAPID 密钥（第一次启动时生成）：晚于握手的话，最早几条通知会按「没配置」丢掉
  console.log(`[relay] 通知设置已载入 ${await notifyStore.init()} 个用户`);
  relay.initSpawns(dataDir);
  // 对话迁移记录与租约（migrations.jsonl，同目录）：中途重启的迁移在这里转回滚，等相关机器重连后执行
  const migrations = await relay.initMigrations(dataDir);
  console.log(`[relay] 迁移记录已载入 ${migrations.migrations} 条`);
  // 流量统计（traffic.jsonl，同目录）：每个整点追加一行上一小时的汇总
  const traffic = relay.initTraffic(dataDir);
  console.log(`[relay] 流量统计已载入 ${traffic.records} 小时${traffic.truncatedBytes ? `（丢弃了不完整的末行 ${traffic.truncatedBytes} 字节）` : ''}`);
}

// 仅直接运行时执行 main()，被 require 时跳过
if (require.main === module) {
  main().catch(console.error);
}
module.exports = { app, startServer };

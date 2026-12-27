// @vitest-environment node
//
// 服务端与前端词条的对拍（docs/i18n.md 第 5 节）：
//   - relay 发给人看的每一个 code，errors 功能域里都有词条（漏了的话英文界面会显示中文原文）；
//   - 服务端认的界面语言与前端的 LOCALES 一致（服务端 profile-rules.js 是 CommonJS，直接 require 真模块）。
// code 从服务端源码里按写法收集：HTTP 接口是 fail(res, 状态码, 'code', …)，WebSocket 回执与校验结果是 code: 'code'。
import { test, expect } from 'vitest';
import { CATALOGS } from './support/catalogs';
import { LOCALES } from '../src/i18n/types';
import { readServerSource as read, requireServer, requireLib } from './support/server-source.js';

// 已有的、不走 errors 功能域的 code：
//   not_found —— task_error / migration_error 里 error: { code, message } 的协议码，前端 tasks.js / migrations.js 各有自己的说法表
const PROTOCOL_CODES = new Set(['not_found', 'assignee_not_owner', 'bad_request', 'bad_state', 'bad_transition',
  'busy', 'conflict', 'denied', 'offline', 'rate_limited', 'unsupported_daemon']);

function serverCodes(): Set<string> {
  const codes = new Set<string>();
  for (const m of read('index.js').matchAll(/fail\(res, \d+, '([a-z_]+)'/g)) codes.add(m[1]);
  for (const file of ['relay.js', 'profile-rules.js', 'usage-store.js', 'session-show.mts']) {
    for (const m of read(file).matchAll(/\bcode: '([a-z_]+)'/g)) codes.add(m[1]);
  }
  for (const file of ['doc-annotations.mts', 'local-docs.mts']) {
    for (const m of read(file).matchAll(/'(annotation_[a-z_]+)'/g)) codes.add(m[1]);
  }
  codes.delete('not_found');
  for (const file of ['agent-tasks.js', 'task-graph.mts', 'migrations.js']) {
    for (const m of read(file).matchAll(/new AgentError\('([a-z_]+)'/g)) {
      if (!PROTOCOL_CODES.has(m[1])) codes.add(m[1]);
    }
  }
  // sync_invalid_field：页面自己拼错了请求才有，不给人看
  for (const m of read('project-pages.mts').matchAll(/new SyncError\('([a-z_]+)'/g)) if (m[1] !== 'sync_invalid_field') codes.add(m[1]);
  for (const file of ['placement.js', 'migrations.js', 'agent-tasks.js']) {
    for (const m of read(file).matchAll(/'(place_[a-z_]+)'/g)) codes.add(m[1]);
  }
  for (const m of read('worker-spawns.mts').matchAll(/\bcode: '([a-z_]+)'/g)) codes.add(m[1]);
  return codes;
}

/** 开发机 daemon 发出的 code：从 lib/daemon-errors.mts 导出的常量直接读（加一个 code 就各补一条词条）。 */
function daemonCodes(): Set<string> {
  const mod = requireLib('daemon-errors.mts');
  return new Set(mod.DAEMON_ERROR_CODES);
}

test('relay 发出的每个给人看的 code 都有两种语言的词条', () => {
  const codes = serverCodes();
  expect(codes.size).toBeGreaterThan(30);
  const zh = Object.keys(CATALOGS['zh-CN'].errors);
  const en = Object.keys(CATALOGS.en.errors);
  expect([...codes].filter((c) => !zh.includes(c))).toEqual([]);
  expect([...codes].filter((c) => !en.includes(c))).toEqual([]);
});

test('开发机 daemon 发出的每个 code 都有两种语言的词条', () => {
  const codes = daemonCodes();
  expect(codes.size).toBeGreaterThan(0);
  const zh = Object.keys(CATALOGS['zh-CN'].errors);
  const en = Object.keys(CATALOGS.en.errors);
  expect([...codes].filter((c) => !zh.includes(c))).toEqual([]);
  expect([...codes].filter((c) => !en.includes(c))).toEqual([]);
});

test('errors 功能域里没有服务端不再发的 code（删了服务端那条，词条也要删）', () => {
  const codes = new Set([...serverCodes(), ...daemonCodes()]);
  expect(Object.keys(CATALOGS['zh-CN'].errors).filter((c) => !codes.has(c))).toEqual([]);
});

test('服务端认的界面语言与前端一致', () => {
  const rules = requireServer('profile-rules.js');
  expect(rules.LANGUAGES).toEqual([...LOCALES]);
  for (const locale of LOCALES) expect(rules.validateLanguage(locale)).toEqual({ ok: true, value: locale });
});

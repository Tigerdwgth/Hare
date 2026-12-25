import { test, expect } from 'vitest';
import { createRequire } from 'node:module';
import { distinctIdPart, getRunningSessionTitle, sanitizeSessionName } from '../src/session-list-utils';
import { shortMachineId } from '../src/machine-name';

const server = createRequire(import.meta.url)('../../session-phase.js');
// SessionTitleTests.swift 读的也是它
const names = createRequire(import.meta.url)('../../../menubar-macos/Tests/session-names.json');
const { sanitizeTmuxName } = createRequire(import.meta.url)('../../../../lib/messaging/protocol.js');

test('改名时的会话名规整与开发机一致', () => {
  for (const name of ['', '  ', 'fix bug', ' a.b:c ', '--x--', 'v1.2.3', 'tab\tname', '中文 名字', '..', 'ok-name']) {
    expect(sanitizeSessionName(name)).toBe(sanitizeTmuxName(name));
  }
});

test('改名待确认时标题显示新名', () => {
  expect(getRunningSessionTitle({ sessionId: 'old', cwd: '/w', pendingName: 'new-name' })).toBe('new-name');
});
test('带着 agent 标题的会话：页面显示标题，服务端（通知用）照旧给原来的名字', () => {
  for (const sessionId of ['fix-bug', 'new-claude-1766490001234']) {
    const plain = { sessionId, cwd: '/home/a/proj' };
    const titled = { ...plain, title: 'Fix the login page', titleSource: 'auto', agentTitle: 'Fix the login page' };
    expect(getRunningSessionTitle(titled)).toBe('Fix the login page');
    expect(server.runningSessionTitle(titled)).toBe(server.runningSessionTitle(plain));
    expect(getRunningSessionTitle({ ...plain, agentTitle: 'Fix the login page' })).toBe(server.runningSessionTitle(plain));
    expect(getRunningSessionTitle({ ...titled, pendingName: 'api' })).toBe('api');
  }
});
test('会话名、分清重名的那一段、机器短名：页面、通知和 macOS 应用用同一张表', () => {
  for (const { name, idPart, ...session } of names.sessions) {
    expect(server.runningSessionTitle(session), session.sessionId).toBe(name);
    expect(getRunningSessionTitle(session), session.sessionId).toBe(name);
    expect(distinctIdPart(session), session.sessionId).toBe(idPart);
  }
  for (const [machineId, short] of Object.entries(names.machines)) {
    expect(server.shortMachineId(machineId)).toBe(short);
    expect(shortMachineId(machineId)).toBe(short);
  }
});

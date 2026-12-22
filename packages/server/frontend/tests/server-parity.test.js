import { test, expect } from 'vitest';
import { createRequire } from 'node:module';
import { getRunningSessionTitle, sanitizeSessionName } from '../src/session-list-utils';
import { shortMachineId } from '../src/machine-name';

const server = createRequire(import.meta.url)('../../session-phase.js');
const { sanitizeTmuxName } = createRequire(import.meta.url)('../../../../lib/messaging/protocol.js');

test('改名时的会话名规整与开发机一致', () => {
  for (const name of ['', '  ', 'fix bug', ' a.b:c ', '--x--', 'v1.2.3', 'tab\tname', '中文 名字', '..', 'ok-name']) {
    expect(sanitizeSessionName(name)).toBe(sanitizeTmuxName(name));
  }
});

test('改名待确认时标题显示新名', () => {
  expect(getRunningSessionTitle({ sessionId: 'old', cwd: '/w', pendingName: 'new-name' })).toBe('new-name');
});
test('会话名、机器短名一致', () => {
  const ids = ['', 'fix-bug', 'cc-1712345678', 'new-codex-17', 'codex-abc', '0f8fad5b-d9cb-469f-a165-70867728950e', 'bash-1'];
  const cwds = ['', '/', '/home/a/proj', '  /w/x/ ', 'rel'];
  for (const sessionId of ids) for (const cwd of cwds) {
    expect(server.runningSessionTitle({ sessionId, cwd })).toBe(getRunningSessionTitle({ sessionId, cwd }));
  }
  for (const sessionId of ['cc-parser', 'new-codex-check']) {
    const worker = { sessionId, cwd: '/workspace', autoSpawned: true };
    expect(getRunningSessionTitle(worker)).toBe(sessionId);
    expect(server.runningSessionTitle(worker)).toBe(sessionId);
  }
  for (const mid of ['', 'local', 'laptop-a.example.ts.net', 'gpu-node-05', '.weird']) {
    expect(server.shortMachineId(mid)).toBe(shortMachineId(mid));
  }
});

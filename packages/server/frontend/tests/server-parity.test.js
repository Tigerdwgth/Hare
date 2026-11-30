// 服务端通知用的阶段判据与会话名（packages/server/session-phase.js，CommonJS）必须与前端这份逐条一致 ——
// 菜单栏灯、Dashboard 小镇、手机 / 飞书通知说的是同一件事。这里把所有输入组合对拍一遍。
import { test, expect } from 'vitest';
import { createRequire } from 'node:module';
import { phaseFromRunning, phaseFromHook } from '../src/pixel-office/sessionPhase';
import { getRunningSessionTitle } from '../src/session-list-utils';
import { shortMachineId } from '../src/machine-name';

const server = createRequire(import.meta.url)('../../session-phase.js');
const PHASES = [undefined, 'working', 'permission', 'done', 'idle'];

test('phaseFromRunning 全组合一致', () => {
  for (const cur of PHASES) for (const was of [undefined, true, false]) for (const running of [true, false]) {
    expect(server.phaseFromRunning(cur, was, running)).toBe(phaseFromRunning(cur, was, running));
  }
});

test('phaseFromHook 全组合一致', () => {
  const events = ['UserPromptSubmit', 'PermissionRequest', 'PreToolUse', 'Notification', 'Stop', 'StopFailure', 'Interrupt', 'SessionEnd', 'PostToolUse', undefined];
  const types = [undefined, '', 'permission_prompt', 'elicitation_dialog', 'ask_user', 'idle_prompt', 'auth_success'];
  for (const cur of PHASES) for (const hookEvent of events) for (const notificationType of types) {
    const hook = { hookEvent, notificationType };
    expect(server.phaseFromHook(cur, hook)).toBe(phaseFromHook(cur, hook));
  }
});

test('会话名、机器短名一致', () => {
  const ids = ['', 'fix-bug', 'cc-1712345678', 'new-codex-17', 'codex-abc', '0f8fad5b-d9cb-469f-a165-70867728950e', 'bash-1'];
  const cwds = ['', '/', '/home/a/proj', '  /w/x/ ', 'rel'];
  for (const sessionId of ids) for (const cwd of cwds) {
    expect(server.runningSessionTitle({ sessionId, cwd })).toBe(getRunningSessionTitle({ sessionId, cwd }));
  }
  for (const mid of ['', 'local', 'laptop-a.example.ts.net', 'gpu-node-05', '.weird']) {
    expect(server.shortMachineId(mid)).toBe(shortMachineId(mid));
  }
});

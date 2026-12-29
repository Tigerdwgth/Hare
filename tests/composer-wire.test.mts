import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import WebSocket from 'ws';
import { createDaemonRig, until } from './helpers/daemon-rig.mts';
import type { BrowserMessage, BrowserSocket } from './helpers/legacy.mts';
import { createIsolatedZmx } from './helpers/isolated-zmx.mts';

const require = createRequire(import.meta.url);
const machineId = 'workbox';
const sessionId = 'new-cc-notes';
interface Reply extends BrowserMessage {
  requestId?: string;
  code?: string;
  skills?: { name: string; description: string }[];
  models?: { id: string }[];
}
function request(browser: BrowserSocket, type: string, requestId: string, extra = {}) {
  browser.send(JSON.stringify({ type, requestId, machineId, sessionId, ...extra }));
  return until(() => (browser.msgs as Reply[]).find(msg => msg.requestId === requestId), requestId);
}

test('composer discovery uses the live session directory and returns only to its authorized browser', async t => {
  const zmx = createIsolatedZmx('hare-skills-');
  if (!zmx) return t.skip('zmx unavailable');
  const rig = await createDaemonRig({ machine: machineId, prefix: 'hare-skills-', zmx, owned: [sessionId] });
  const observers: BrowserSocket[] = [];
  t.after(async () => {
    for (const browser of observers) browser.close();
    await rig.close();
    zmx.kill();
  });
  const project = path.join(rig.home, 'notes');
  const commandDir = path.join(project, '.claude', 'commands');
  fs.mkdirSync(commandDir, { recursive: true });
  fs.writeFileSync(path.join(commandDir, 'summarize.md'), '---\ndescription: Summarize changes\n---\nList the changes.');
  rig.writeConfig();
  zmx.start(sessionId, ['sleep', '600'], { cwd: project });
  zmx.start('review', ['sleep', '600'], { cwd: project });
  zmx.start('scratch', ['sleep', '600'], { cwd: project });
  const owners = require('../packages/server/session-owners.js');
  owners.setOwner(machineId, 'review', 'bob');
  await rig.startDaemon({
    CLAUDE_CONFIG_DIR: undefined, CODEX_HOME: undefined, XDG_CONFIG_HOME: undefined,
  });
  await until(() => rig.sessionOf(sessionId), 'live session on the relay');
  await until(() => rig.browser.msgs.some(m => m.type === 'machine_list'
    && m.machines?.some(machine => machine.machineId === machineId && machine.capabilities.includes('agent-skills/1'))), 'agent-skills capability');
  const observer = await rig.relay.openAdminBrowser();
  observers.push(observer);
  const skills = await request(rig.browser, 'list_agent_skills', 'project-skills', { cwd: rig.home, harness: 'codex' });
  assert.equal(skills.type, 'agent_skills');
  assert.ok(skills.skills?.some(s => s.name === 'summarize' && s.description === 'Summarize changes'));
  const targets = await request(observer, 'list_composer_targets', 'targets');
  assert.deepEqual(targets.sessions?.map(s => s.sessionId).sort(), [sessionId, 'scratch'].sort(), 'agent permissions apply to admins viewing the whole dashboard');
  assert.deepEqual(targets.machines, [machineId]);
  assert.ok(!(observer.msgs as Reply[]).some(m => m.requestId === 'project-skills'));

  // The admin browser can hide other owners. An unauthorized discovery must leave its open terminal alone.
  observer.send(JSON.stringify({ type: 'set_visibility_scope', ownOnly: true }));
  for (const [type, answer] of [['list_agent_skills', 'agent_skills'], ['list_composer_targets', 'composer_targets'], ['read_agent_model', 'agent_model']]) {
    const denied = await request(observer, type, 'denied-' + type, { sessionId: 'review' });
    assert.equal(denied.code, 'session_forbidden');
    assert.equal(denied.type, answer);
    assert.equal(denied.models, undefined);
    assert.equal(denied.skills, undefined);
    assert.equal(denied.sessions, undefined);
  }
  owners.addShare(machineId, 'review', 'admin');
  const shared = await request(observer, 'list_composer_targets', 'shared-targets');
  assert.deepEqual(shared.sessions?.map(s => s.sessionId).sort(), [sessionId, 'review', 'scratch'].sort());
  assert.equal((await request(observer, 'list_composer_targets', 'unowned', { sessionId: 'scratch' })).code, 'composer_session_no_owner');

  await require('../packages/server/auth.js').createUser('bob', 'test-password', 'user');
  const login = await rig.relay.request('POST', '/api/login', { body: { username: 'bob', password: 'test-password' } });
  const ws = new WebSocket(rig.relay.wsUrl + '?token=' + encodeURIComponent(login.body.token));
  const msgs: BrowserMessage[] = [];
  ws.on('message', data => msgs.push(JSON.parse(data.toString())));
  const bob = Object.assign(ws, { msgs });
  observers.push(bob);
  await once(ws, 'open');
  assert.equal((await request(bob, 'list_agent_skills', 'private')).code, 'session_forbidden');
  owners.addShare(machineId, sessionId, 'bob');
  const sharedSkills = await request(bob, 'list_agent_skills', 'shared-skills');
  assert.ok(sharedSkills.skills?.some(s => s.name === 'summarize'));
  const sharedTargets = await request(bob, 'list_composer_targets', 'visible-and-reachable');
  assert.deepEqual(sharedTargets.sessions?.map(s => s.sessionId).sort(), [sessionId, 'review'].sort());
  await t.test('the model of a session: from the conversation its agent is in, and only to who asked', async () => {
    assert.equal((await request(observer, 'read_agent_model', 'not-an-agent', { sessionId: 'review' })).code, 'agent_model_unsupported');
    const conversation = '11111111-2222-4333-8444-555555555555';
    const transcript = path.join(rig.home, '.claude', 'projects', '-notes', `${conversation}.jsonl`);
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(transcript, JSON.stringify({ type: 'assistant', effort: 'xhigh', message: { model: 'claude-opus-5-6', content: [] } }) + '\n');
    rig.hookFrom({ ZMX_SESSION: sessionId, ZMX_DIR: zmx.dir }, { hook_event_name: 'UserPromptSubmit', session_id: conversation, transcript_path: transcript, cwd: project, prompt: 'hi' });
    await until(() => (rig.sessionOf(sessionId) as { agent?: string } | undefined)?.agent === 'claude', 'the relay knows the agent');
    const { models, ...reply } = await request(rig.browser, 'read_agent_model', 'opus');
    assert.deepEqual(reply, { type: 'agent_model', sessionId, machineId, requestId: 'opus', model: 'opus', name: 'Opus 5.6', effort: 'xhigh' });
    assert.deepEqual(models?.map(m => m.id), ['fable', 'opus', 'sonnet', 'haiku']);
    assert.ok(!(observer.msgs as Reply[]).some(m => m.requestId === 'opus'));
  });
  await t.test('discovery errors keep malformed user configuration private from shared viewers', async () => {
    const userCommands = path.join(rig.home, '.claude', 'commands');
    fs.mkdirSync(userCommands, { recursive: true });
    fs.writeFileSync(path.join(userCommands, 'draft.md'), '---\ndescription: [private draft\n---\n');
    const reply = await request(bob, 'list_agent_skills', 'broken-user-command');
    assert.deepEqual(reply, { type: 'agent_skills', sessionId, machineId, requestId: 'broken-user-command', code: 'agent_skills_read_failed' });
  });
});

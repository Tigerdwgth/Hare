// What model and effort a session uses, read from conversations in the shape Claude Code 2.1.358 and Codex 0.179.0 write them.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import { readAgentModel } from '../lib/agent-model.mts';

const ID = '11111111-2222-4333-8444-555555555555';
const answer = (model: string, effort?: string, extra = {}) => ({ type: 'assistant', isSidechain: false, ...(effort && { effort }), message: { role: 'assistant', model, content: [] }, ...extra });
const said = (text: string, type = 'system') => (type === 'system' ? { type, subtype: 'local_command', content: `<local-command-stdout>${text}</local-command-stdout>` }
  : { type, message: { role: 'user', content: `<local-command-stdout>${text}</local-command-stdout>` } });

function home(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-model-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('Claude Code', () => {
  async function read(t: TestContext, rows: object[], { settings, tail = '' }: { settings?: object; tail?: string } = {}) {
    const dir = home(t), file = path.join(dir, 'projects', '-work-shop', `${ID}.jsonl`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, rows.map(row => JSON.stringify(row) + '\n').join('') + tail);
    if (settings) fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(settings));
    const { models, ...now } = await readAgentModel('claude', { conversationId: ID, configDir: dir });
    assert.deepEqual(models.map(m => m.id), ['fable', 'opus', 'sonnet', 'haiku']);
    assert.ok(models.every(m => m.efforts.join() === 'low,medium,high,xhigh,max'));
    return now;
  }

  test('the last answer of the main conversation counts, not one of a subagent and not text Claude Code wrote itself', async t => {
    assert.deepEqual(await read(t, [answer('claude-sonnet-5-6', 'low'), answer('claude-opus-5-6', 'high'),
      answer('claude-haiku-5-5', 'max', { isSidechain: true }), answer('<synthetic>')], { tail: '{"type":"assistant","mess' }),
    { model: 'opus', name: 'Opus 5.6', effort: 'high' });
  });

  test('a switch shows before the next answer; the effort of the model before it is not carried over', async t => {
    const rows = [answer('claude-haiku-5-5', 'high'), said('Set model to `Sonnet 5.6` and saved as your default for new sessions', 'user')];
    assert.deepEqual(await read(t, rows), { model: 'sonnet', name: 'Sonnet 5.6' });
    assert.deepEqual(await read(t, [...rows, said('Set effort level to max (this session only): Maximum capability')]), { model: 'sonnet', name: 'Sonnet 5.6', effort: 'max' });
    assert.deepEqual(await read(t, [answer('claude-opus-5-6', 'high'), said('Set effort level to low (saved as your default for new sessions): Quick')]),
      { model: 'opus', name: 'Opus 5.6', effort: 'low' });
  });

  test('somebody quoting such a line changes nothing', async t => {
    assert.deepEqual(await read(t, [answer('claude-opus-5-6', 'high'), { type: 'user', message: { role: 'user', content: 'It says: Set model to `Haiku 5.5` and saved' } }]),
      { model: 'opus', name: 'Opus 5.6', effort: 'high' });
  });

  test('an effort fixed in the settings is reported, with the variable that fixes it', async t => {
    const fixed = { env: { CLAUDE_CODE_EFFORT_LEVEL: 'high' } };
    assert.deepEqual(await read(t, [answer('claude-opus-5-6', 'high'), said('CLAUDE_CODE_EFFORT_LEVEL=high overrides this session — clear it and low takes over')], { settings: fixed }),
      { model: 'opus', name: 'Opus 5.6', effort: 'high', effortFixedBy: 'CLAUDE_CODE_EFFORT_LEVEL' });
    assert.deepEqual(await read(t, [], { settings: { effortLevel: 'high' } }), {});
  });

  test('finds the last answer behind megabytes of tool output', async t => {
    const output = { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'x'.repeat(200_000) }] } };
    assert.deepEqual(await read(t, [answer('claude-fable-5-2', 'xhigh'), ...Array.from({ length: 20 }, () => output)]), { model: 'fable', name: 'Fable 5.2', effort: 'xhigh' });
  });

  test('nothing is claimed about a conversation that is not known or has no file yet', async t => {
    const dir = home(t);
    for (const conversation of [null, { conversationId: ID, configDir: dir }]) {
      const now = await readAgentModel('claude', conversation, { HOME: dir });
      assert.deepEqual(Object.keys(now), ['models']);
    }
  });
});

test('Codex: its own list, and what the conversation noted last', { skip: spawnSync('codex', ['--version']).status !== 0 && 'Codex is not installed' }, async t => {
  const dir = home(t), root = path.join(dir, '.codex'), day = path.join(root, 'sessions', '2026', '12', '29');
  fs.mkdirSync(day, { recursive: true });
  const file = path.join(day, `rollout-2026-12-29T08-00-00-${ID}.jsonl`);
  const applied = (model: string, reasoning_effort: string) => ({ type: 'event_msg', payload: { type: 'thread_settings_applied', thread_id: ID, thread_settings: { model, reasoning_effort } } });
  const rows: object[] = [{ type: 'turn_context', payload: { cwd: '/work/shop', model: 'gpt-6-sol', effort: 'medium' } }];
  const read = () => {
    fs.writeFileSync(file, rows.map(row => JSON.stringify(row) + '\n').join(''));
    return readAgentModel('codex', { conversationId: ID }, { ...process.env, HOME: dir, CODEX_HOME: root });
  };
  const first = await read();
  assert.deepEqual([first.model, first.effort], ['gpt-6-sol', 'medium']);
  assert.ok(first.models.length > 0);
  for (const m of first.models) assert.ok(m.id && m.name && m.efforts.length > 0, JSON.stringify(m));
  rows.push(applied('gpt-6-luna', 'xhigh'));
  const second = await read();
  assert.deepEqual([second.model, second.effort], ['gpt-6-luna', 'xhigh']);
});

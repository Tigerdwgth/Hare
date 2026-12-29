// lib/agent-model.mts
// Which model and effort a session uses, and what it can be switched to (docs/session-messaging.md, "Model and effort").
//
// The current values come from the conversation the agent writes, never from what Hare sent: a switch can wait for an answer
// in the terminal, or be refused. Checked with Claude Code 2.1.358 and Codex 0.179.0:
//   - Claude notes model and effort with every answer, and the result of /model and /effort as soon as they ran;
//   - Codex notes both when a turn starts and as soon as /model has changed them.
// OpenCode and agy have no command that takes a value. The page opens their own pickers and asks for nothing here.
import fs from 'node:fs/promises';
import path from 'node:path';
import { withCodexAppServer } from './agent-hooks.js';
import { agentRoot, transcripts } from './terminal/conversation-record.mts';

/** This daemon answers read_agent_model. */
export const AGENT_MODEL_CAPABILITY = 'agent-model/1';

/** id: what /model takes. */
export type ModelChoice = { id: string; name: string; efforts: string[] };
/** model: the id of one of the models, or the agent's own name for one that is not among them. */
export type CurrentModel = { model?: string; name?: string; effort?: string };
/** effortFixedBy: the setting that overrides /effort, so changing it does nothing. */
export type AgentModel = CurrentModel & { models: ModelChoice[]; effortFixedBy?: string };
type Conversation = { conversationId: string; configDir?: string };

const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
/** The aliases of https://code.claude.com/docs/en/model-config: each is the newest model of its family. */
const CLAUDE_MODELS: ModelChoice[] = ['Fable', 'Opus', 'Sonnet', 'Haiku'].map(name => ({ id: name.toLowerCase(), name, efforts: CLAUDE_EFFORTS }));
const EFFORT_VARIABLE = 'CLAUDE_CODE_EFFORT_LEVEL';

const FIRST_READ = 256 * 1024;
const MAX_READ = 16 * 1024 * 1024;

type Row = Record<string, any>;

/** 'claude-opus-5-6' and 'Opus 5.6 (1M context)' are both the alias opus. */
function claudeModel(raw: string): CurrentModel {
  const id = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?!\d)/.exec(raw);
  const name = id ? `${id[1]![0]!.toUpperCase()}${id[1]!.slice(1)} ${id[2]}${id[3] ? `.${id[3]}` : ''}` : raw;
  const family = name.split(' ')[0]!.toLowerCase();
  return { model: CLAUDE_MODELS.some(m => m.id === family) ? family : raw, name };
}

/** What one record says. A subagent has a model of its own; '<synthetic>' marks text Claude Code wrote itself. */
function claudeRow(row: Row): CurrentModel {
  if (row.isSidechain) return {};
  if (row.type === 'assistant') {
    const model = row.message?.model;
    if (typeof model !== 'string' || model === '<synthetic>') return {};
    return { ...claudeModel(model), ...(typeof row.effort === 'string' && { effort: row.effort }) };
  }
  const text = row.type === 'system' ? row.content : row.type === 'user' ? row.message?.content : null;
  if (typeof text !== 'string' || !text.startsWith('<local-command-stdout>')) return {};
  const said = text.slice('<local-command-stdout>'.length).replace(/\x1b\[[\d;]*m/g, '');
  const model = /^Set model to `?(.+?)`?(?= and saved| for this session|<\/)/.exec(said);
  const effort = /^Set effort level to (\w+)/.exec(said);
  return { ...(model && claudeModel(model[1]!)), ...(effort && { effort: effort[1] }) };
}

function codexRow({ type, payload }: Row): CurrentModel {
  const said = type === 'turn_context' ? payload
    : type === 'event_msg' && payload?.type === 'thread_settings_applied' ? payload.thread_settings : null;
  if (typeof said?.model !== 'string') return {};
  const effort = said.effort ?? said.reasoning_effort;
  return { model: said.model, ...(typeof effort === 'string' && { effort }) };
}

/**
 * The newest model, and the effort noted with it or after it. An older effort belongs to the model before: each has its own.
 * The first line can be cut, the last one half written.
 */
function currentIn(lines: string[], rowSays: (row: Row) => CurrentModel): CurrentModel {
  let effort: string | undefined;
  for (let i = lines.length - 1; i >= 0; i--) {
    let row: Row;
    try { row = JSON.parse(lines[i]!); } catch { continue; }
    const said = rowSays(row);
    effort ??= said.effort;
    if (said.model) return { ...said, ...(effort && { effort }) };
  }
  return effort ? { effort } : {};
}

/** Reads from the end, further back while something is missing: one answer can be followed by megabytes of tool output. */
async function currentOf(file: string, rowSays: (row: Row) => CurrentModel): Promise<CurrentModel> {
  const handle = await fs.open(file, 'r');
  try {
    const { size } = await handle.stat();
    for (let length = FIRST_READ; ; length *= 8) {
      const part = Math.min(length, size);
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(part), 0, part, size - part);
      const found = currentIn(buffer.toString('utf8', 0, bytesRead).split('\n'), rowSays);
      if (found.model || part === size || length >= MAX_READ) return found;
    }
  } finally { await handle.close(); }
}

/** The effort the settings fix with an environment variable, which wins over /effort. */
async function claudeEffortFixed(root: string): Promise<string | undefined> {
  let text: string;
  try {
    text = await fs.readFile(path.join(root, 'settings.json'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  return JSON.parse(text).env?.[EFFORT_VARIABLE] || undefined;
}

/** The list Codex shows in its own /model, from its app server. */
async function codexModels(codexHome: string, env: NodeJS.ProcessEnv): Promise<ModelChoice[]> {
  return withCodexAppServer({ home: path.dirname(codexHome), codexHome, env }, async request => {
    const models: ModelChoice[] = [];
    let cursor: string | null = null;
    do {
      const page: { data: Row[]; nextCursor?: string | null } = await request('model/list', { cursor });
      for (const m of page.data) if (!m.hidden) models.push({ id: m.model, name: m.displayName, efforts: m.supportedReasoningEfforts.map((e: Row) => e.reasoningEffort) });
      cursor = page.nextCursor ?? null;
    } while (cursor);
    return models;
  });
}

/** conversation null: the agent has not told Hare yet which one it is in, so nothing is known about now. */
export async function readAgentModel(agent: 'claude' | 'codex', conversation: Conversation | null, env: NodeJS.ProcessEnv = process.env): Promise<AgentModel> {
  const root = (agent === 'claude' && conversation?.configDir) || agentRoot(agent, env);
  const current = async (): Promise<CurrentModel> => {
    const files = conversation ? transcripts(agent, conversation.conversationId, root) : [];
    // A new conversation has no file yet; one that is not unique, or packed away, cannot be the one being written
    if (files.length !== 1 || !files[0]!.endsWith('.jsonl')) return {};
    return currentOf(files[0]!, agent === 'claude' ? claudeRow : codexRow);
  };
  if (agent === 'codex') {
    const [now, models] = await Promise.all([current(), codexModels(root, env)]);
    return { ...now, models };
  }
  const [now, fixed] = await Promise.all([current(), claudeEffortFixed(root)]);
  return { ...now, models: CLAUDE_MODELS, ...(fixed && { effortFixedBy: EFFORT_VARIABLE, ...(CLAUDE_EFFORTS.includes(fixed) && { effort: fixed }) }) };
}

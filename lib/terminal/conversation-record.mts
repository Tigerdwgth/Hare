import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { createZstdDecompress } from 'node:zlib';
import agents from '../migration/agents.js';

export type Agent = 'claude' | 'codex' | 'opencode';

/** Where an agent keeps its conversations: a directory, for OpenCode the database file. */
export function agentRoot(agent: Agent | 'agy', env: NodeJS.ProcessEnv): string {
  const home = env.HOME || os.homedir();
  if (agent === 'agy') return path.join(home, '.gemini', 'antigravity-cli');
  if (agent === 'claude') return env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  if (agent === 'codex') return env.CODEX_HOME || path.join(home, '.codex');
  return env.OPENCODE_DB || path.join(env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'opencode', 'opencode.db');
}

export function transcripts(agent: 'claude' | 'codex', id: string, root: string): string[] {
  return agent === 'claude' ? agents.findClaudeTranscripts(id, root) : agents.findCodexRollouts(id, root);
}

export async function* records(file: string): AsyncGenerator<Record<string, any>> {
  const input = fs.createReadStream(file);
  const stream = file.endsWith('.zst') ? input.pipe(createZstdDecompress()) : input;
  if (stream !== input) input.on('error', err => stream.destroy(err));
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) if (line.trim()) yield JSON.parse(line);
  } finally { lines.close(); stream.destroy(); input.destroy(); }
}

/** Read the last working directory belonging to this conversation, including turns after a move. */
export async function recoveryCwd(agent: Agent, id: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const root = agentRoot(agent, env);
  let cwd: unknown;
  if (agent === 'opencode') {
    const db = new DatabaseSync(root, { readOnly: true });
    try {
      cwd = db.prepare('SELECT directory FROM session WHERE id = ?').get(id)?.directory;
    } finally { db.close(); }
  } else {
    const files = transcripts(agent, id, root);
    if (files.length !== 1) throw new Error('未找到唯一的对话记录 / No unique conversation record');
    let foundMetadata = false;
    for await (const row of records(files[0])) {
      if (agent === 'claude') {
        if (row.sessionId === id && !row.isSidechain && row.cwd !== undefined) cwd = row.cwd;
      } else if (row.type === 'session_meta') {
        if (row.payload?.id !== id) throw new Error('Codex 对话 ID 不符 / Rollout ID mismatch');
        foundMetadata = true;
        cwd = row.payload.cwd;
      } else if (foundMetadata && row.type === 'turn_context' && row.payload?.cwd !== undefined) {
        cwd = row.payload.cwd;
      }
    }
  }
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) {
    throw new Error('对话记录缺少工作目录 / Missing session working directory');
  }
  if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`工作目录不存在 / Working directory does not exist: ${cwd}`);
  }
  return cwd;
}

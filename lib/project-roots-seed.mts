// lib/project-roots-seed.mts
// Run once in a process of its own: how many tool calls the open Claude conversations have made in which directory, from their
// records. `node project-roots-seed.mts <time> <record>…` prints {conversation: {cwd: calls}}; calls after that time are
// counted by the hooks (project-roots.mts).
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

export async function callsIn(file: string, before: number): Promise<Record<string, number>> {
  const calls: Record<string, number> = {};
  for await (const line of readline.createInterface({ input: fs.createReadStream(file, { highWaterMark: 1 << 20 }), crlfDelay: Infinity })) {
    if (!line.includes('"type":"tool_use"')) continue;   // quotes inside a text are escaped, so this is a call
    let record;
    try { record = JSON.parse(line); } catch { continue; }   // the last line may be half written
    if (record.type !== 'assistant' || typeof record.cwd !== 'string' || !(Date.parse(record.timestamp) < before)) continue;
    calls[record.cwd] = (calls[record.cwd] ?? 0) + record.message.content.filter((part: { type: string }) => part.type === 'tool_use').length;
  }
  return calls;
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  const [before, ...files] = process.argv.slice(2), found: Record<string, Record<string, number>> = {};
  for (const file of files) found[path.basename(file, '.jsonl')] = await callsIn(file, Number(before)).catch(() => ({}));   // cleared away meanwhile
  process.stdout.write(JSON.stringify(found));
}

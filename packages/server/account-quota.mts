import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import atomic from '../../lib/atomic-file.js';
import { PROVIDERS, QUOTA_CODES, percent, type QuotaRecord } from '../../lib/account-quota/shared.mts';

const nonempty = z.string().min(1);
const timestamp = z.int().min(0).max(8.64e15); // JavaScript Date range, in milliseconds
const window = z.object({
  id: nonempty, label: z.string(), minutes: z.number().positive().nullable(),
  remainingPercent: percent, resetsAt: timestamp.nullable(),
});
const record = z.object({
  provider: z.enum(PROVIDERS), accountKey: nonempty, accountLabel: nonempty, plan: nonempty.optional(),
  fetchedAt: timestamp, windows: z.array(window),
  credits: z.object({ hasCredits: z.boolean(), unlimited: z.boolean(), balance: z.string().nullable() }).optional(),
  error: z.object({ code: z.enum(QUOTA_CODES), retryAt: timestamp.optional() }).optional(),
}).refine(row => (!row.error || row.windows.length === 0) && unique(row.windows.map(w => w.id)));

function key(row: QuotaRecord) { return JSON.stringify([row.provider, row.accountKey]); }
function unique(values: string[]) { return new Set(values).size === values.length; }

const snapshot = z.array(record).refine(rows => unique(rows.map(key)));
export function parseQuotaSnapshot(value: unknown) {
  const parsed = snapshot.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

// A machine's latest report may be an error. Keep its last success alongside
// that error so filtering out a different machine cannot lose or leak values.
type Observation = { latest: QuotaRecord; lastSuccess?: QuotaRecord };
const observation = z.object({ latest: record, lastSuccess: record.optional() }).refine(({ latest, lastSuccess }) =>
  !lastSuccess || (latest.error && !lastSuccess.error && lastSuccess.fetchedAt <= latest.fetchedAt && key(lastSuccess) === key(latest)));
const machine = z.object({ machineId: nonempty, accounts: z.array(observation).refine(rows => unique(rows.map(row => key(row.latest)))) });
const fileSchema = z.object({ version: z.literal(1), machines: z.array(machine).refine(rows => unique(rows.map(row => row.machineId))) });

function observe(incoming: QuotaRecord, previous?: Observation): Observation {
  const latest = previous && previous.latest.fetchedAt > incoming.fetchedAt ? previous.latest : incoming;
  if (!latest.error) return { latest };
  let lastSuccess = previous && (previous.latest.error ? previous.lastSuccess : previous.latest);
  if (!incoming.error && (!lastSuccess || incoming.fetchedAt >= lastSuccess.fetchedAt)) lastSuccess = incoming;
  return lastSuccess ? { latest, lastSuccess } : { latest };
}

type MachineReport = { machineId: string; observation: Observation };
function aggregate(reports: MachineReport[]) {
  let best: QuotaRecord | undefined;
  const errors = [];
  const machines = [];
  for (const { machineId, observation } of reports) {
    machines.push(machineId);
    const { latest, lastSuccess } = observation;
    if (latest.error) errors.push({ machineId, ...latest.error, fetchedAt: latest.fetchedAt });
    const candidate = lastSuccess ?? latest;
    if (!best || (best.error && !candidate.error)
      || (!!best.error === !!candidate.error && candidate.fetchedAt > best.fetchedAt)) best = candidate;
  }
  const { error: _machineError, ...data } = best!;
  return { ...data, machines, errors };
}

export class AccountQuotaStore {
  private file: string;
  private machines = new Map<string, Map<string, Observation>>();

  constructor(dataDir: string) {
    this.file = path.join(dataDir, 'account-quota.json');
    let json: string;
    try {
      json = fs.readFileSync(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    const saved = fileSchema.parse(JSON.parse(json));
    for (const row of saved.machines) {
      this.machines.set(row.machineId, new Map(row.accounts.map(item => [key(item.latest), item])));
    }
  }

  has(machineId: string) { return this.machines.has(machineId); }

  replace(machineId: string, accounts: QuotaRecord[]) {
    const previous = this.machines.get(machineId);
    if (!previous && accounts.length === 0) return false;
    const next = new Map(this.machines);
    if (accounts.length) {
      next.set(machineId, new Map(accounts.map(row => {
        const id = key(row);
        return [id, observe(row, previous?.get(id))];
      })));
    } else next.delete(machineId);
    const machines = Array.from(next, ([machineId, rows]) => ({ machineId, accounts: [...rows.values()] }));
    atomic.writeFileAtomic(this.file, JSON.stringify({ version: 1, machines }));
    this.machines = next;
    return true;
  }

  visible(allowedMachines: Set<string> | null) {
    const groups = new Map<string, MachineReport[]>();
    for (const machineId of [...this.machines.keys()].sort()) {
      if (allowedMachines && !allowedMachines.has(machineId)) continue;
      for (const [id, observation] of this.machines.get(machineId)!) {
        const group = groups.get(id);
        const entry = { machineId, observation };
        if (group) group.push(entry);
        else groups.set(id, [entry]);
      }
    }
    return [...groups.keys()].sort().map(id => aggregate(groups.get(id)!));
  }
}

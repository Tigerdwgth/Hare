import type { AgentPhase } from './types.js'

export function effectiveSessionPhase(session: { statusPhase?: AgentPhase }): AgentPhase {
  // Offline tabs can outlive their live session snapshot.
  return session.statusPhase ?? 'idle'
}

export const phasesByAttention: AgentPhase[] = ['permission', 'question', 'done', 'working', 'idle']

export function rosterRank(phase: AgentPhase, offline: boolean): number {
  return offline ? phasesByAttention.length : phasesByAttention.indexOf(phase)
}

export interface RosterEntry {
  key: string
  label: string
  machine: string
  phase: AgentPhase
  offline: boolean
}

/** 按档位排，同档按名字、再按机器排（结果与输入顺序无关，列表不会跟着刷新抖动） */
export function sortRoster<T extends RosterEntry>(entries: T[]): T[] {
  return [...entries].sort((a, b) =>
    rosterRank(a.phase, a.offline) - rosterRank(b.phase, b.offline)
    || a.label.localeCompare(b.label)
    || a.machine.localeCompare(b.machine)
    || a.key.localeCompare(b.key),
  )
}

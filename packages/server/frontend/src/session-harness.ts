import type { IconName } from './icons';

export interface HarnessSession { agent?: string | null; tool?: string | null }
const HARNESSES = {
  claude: { labelKey: 'sessions.harnessClaude', icon: 'sun', color: 'warning' },
  codex: { labelKey: 'sessions.harnessCodex', icon: 'terminal', color: 'success' },
  opencode: { labelKey: 'sessions.harnessOpenCode', icon: 'book', color: 'accent' },
  gemini: { labelKey: 'sessions.harnessGemini', icon: 'chart', color: 'danger' },
  shell: { labelKey: 'sessions.harnessTerminal', icon: 'keyboard', color: 'textSecondary' },
} as const satisfies Record<string, { labelKey: string; icon: IconName; color: string }>;

function known(value: string | null | undefined): keyof typeof HARNESSES | null {
  switch (value) {
    case 'claude': case 'codex': case 'opencode': case 'gemini': case 'shell': return value;
    case 'sh': case 'bash': case 'zsh': case 'fish': case 'dash': case 'ksh': return 'shell';
    default: return null;
  }
}

/** Live hook identity wins, including an explicit return to shell. History only supplies tool. */
export function sessionHarness(session: HarnessSession) {
  const id = known(session.agent) ?? known(session.tool);
  return id ? { id, ...HARNESSES[id] } : null;
}

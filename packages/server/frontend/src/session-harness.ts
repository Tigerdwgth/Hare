import type { IconName } from './icons';
import type { Provider } from './account-quota';

export interface HarnessSession { agent?: string | null; tool?: string | null }
// agent 用和顶部额度条同一套品牌标志（ProviderLogo）；普通终端没有品牌，用键盘图标。
const HARNESSES = {
  claude: { labelKey: 'sessions.harnessClaude', logo: 'claude', color: 'warning' },
  codex: { labelKey: 'sessions.harnessCodex', logo: 'codex', color: 'success' },
  opencode: { labelKey: 'sessions.harnessOpenCode', logo: 'opencode', color: 'accent' },
  agy: { labelKey: 'sessions.harnessAgy', logo: 'agy', color: 'danger' },
  shell: { labelKey: 'sessions.harnessTerminal', icon: 'keyboard', color: 'textSecondary' },
} as const satisfies Record<string, { labelKey: string; color: string } & ({ logo: Provider } | { icon: IconName })>;

function known(value: string | null | undefined): keyof typeof HARNESSES | null {
  switch (value) {
    case 'claude': case 'codex': case 'opencode': case 'agy': case 'shell': return value;
    case 'sh': case 'bash': case 'zsh': case 'fish': case 'dash': case 'ksh': return 'shell';
    default: return null;
  }
}

/** Live hook identity wins, including an explicit return to shell. */
export function sessionHarness(session: HarnessSession) {
  const id = known(session.agent) ?? known(session.tool);
  return id ? { id, ...HARNESSES[id] } : null;
}

import { describe, it, expect } from 'vitest';
import { sessionHarness } from '../src/session-harness';

describe('session harness identity', () => {
  for (const agent of ['claude', 'codex', 'opencode', 'gemini', 'shell']) {
    for (const tool of ['claude', 'codex', 'opencode', 'gemini', 'bash', 'zsh', 'unknown', undefined]) {
      it(`${agent} hook takes precedence over ${tool}`, () => {
        expect(sessionHarness({ agent, tool })?.id).toBe(agent);
      });
    }
  }
  for (const tool of ['claude', 'codex', 'opencode', 'gemini']) {
    it(`unknown or absent hook falls back to ${tool}, including history`, () => {
      expect(sessionHarness({ agent: 'unknown', tool })?.id).toBe(tool);
      expect(sessionHarness({ tool })?.id).toBe(tool);
    });
  }
  for (const tool of ['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'shell']) {
    it(`${tool} is a terminal`, () => expect(sessionHarness({ tool })?.id).toBe('shell'));
  }
  it('shell → Claude → shell changes with hook identity, even with old launch metadata', () => {
    expect(['shell', 'claude', 'shell'].map(agent => sessionHarness({ agent, tool: 'claude' })?.id))
      .toEqual(['shell', 'claude', 'shell']);
  });
  it('does not invent an identity', () => {
    for (const session of [{}, { agent: 'unknown' }, { tool: 'vim' }, { agent: 'unknown', tool: 'node' }]) {
      expect(sessionHarness(session)).toBeNull();
    }
  });
});

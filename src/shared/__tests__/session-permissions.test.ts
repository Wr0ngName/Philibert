import { describe, it, expect } from 'vitest';

import { cliRuleString, entryInForce, normalizeSessionEntry, sessionEntryTitle } from '../session-permissions';
import type { SessionPermissionEntry } from '../types';

describe('cliRuleString', () => {
  it('is the tool alone without content', () => {
    expect(cliRuleString('WebSearch')).toBe('WebSearch');
    expect(cliRuleString('Bash', '')).toBe('Bash');
  });

  // The escaping CLI 2.1.280 writes and reads back: `\`, `(` and `)`.
  it.each([
    ['npm test *', 'Bash(npm test *)'],
    ['touch "(x) y, z"', 'Bash(touch "\\(x\\) y, z")'],
    ['echo a\\b', 'Bash(echo a\\\\b)'],
    ['echo \\(', 'Bash(echo \\\\\\()'],
  ])('escapes %s', (content, rule) => {
    expect(cliRuleString('Bash', content)).toBe(rule);
  });

  it('round-trips through the CLI\'s own unescaping', () => {
    // Akr/Tkr in the CLI 2.1.280 bundle: `\(` → `(`, `\)` → `)`, then `\\` → `\`.
    const unescape = (raw: string) => raw.replaceAll('\\(', '(').replaceAll('\\)', ')').replaceAll('\\\\', '\\');
    for (const content of ['touch "(x) y"', 'grep -E "a|(b)" f', 'C:\\temp\\(1)']) {
      const rule = cliRuleString('Bash', content);
      expect(unescape(rule.slice('Bash('.length, -1))).toBe(content);
    }
  });
});

describe('normalizeSessionEntry', () => {
  it('keeps a directory of today\'s shape, and drops one with nothing in it', () => {
    expect(normalizeSessionEntry({ id: 'd', kind: 'directory', directory: '/h', description: '', grantedAt: 1, sandboxed: true }))
      .toEqual({ id: 'd', kind: 'directory', directory: '/h', description: '', grantedAt: 1, sandboxed: true });
    expect(normalizeSessionEntry({ id: 'd', kind: 'directory', directory: '' })).toBeNull();
  });

  it('drops a permission mode, however it was saved: the mode is the discussion\'s setting, never a grant', () => {
    expect(normalizeSessionEntry({ id: 'm', kind: 'mode', mode: 'acceptEdits', description: '', grantedAt: 1 })).toBeNull();
    expect(normalizeSessionEntry({ id: 'x', toolName: 'mode:acceptEdits' })).toBeNull();
    expect(normalizeSessionEntry({ id: 'y', toolName: '*' })).toBeNull();
  });

  it('marks a rule sandboxed only when it says so', () => {
    expect(normalizeSessionEntry({ id: 'r', kind: 'rule', toolName: 'Bash', sandboxed: 'yes' })).not.toHaveProperty('sandboxed');
  });
});

describe('entryInForce', () => {
  const rule = (sandboxed?: boolean): SessionPermissionEntry => ({
    id: 'r', kind: 'rule', toolName: 'Bash', description: '', grantedAt: 0, ...(sandboxed ? { sandboxed } : {}),
  });

  it('holds a grant made outside the sandbox either way, and one made inside only inside', () => {
    expect([entryInForce(rule(), false), entryInForce(rule(), true)]).toEqual([true, true]);
    expect([entryInForce(rule(true), false), entryInForce(rule(true), true)]).toEqual([false, true]);
  });

  it('holds a directory made inside the sandbox only inside, as a rule', () => {
    const directory: SessionPermissionEntry = { id: 'd', kind: 'directory', directory: '/home/u', description: '', grantedAt: 0, sandboxed: true };
    expect([entryInForce(directory, false), entryInForce(directory, true)]).toEqual([false, true]);
  });
});

describe('sessionEntryTitle', () => {
  it('names each kind', () => {
    expect(sessionEntryTitle({ id: 'a', kind: 'rule', toolName: 'Bash', ruleContent: 'ls', description: '', grantedAt: 0 })).toBe('Bash (ls)');
    expect(sessionEntryTitle({ id: 'b', kind: 'rule', toolName: 'WebSearch', description: '', grantedAt: 0 })).toBe('WebSearch');
    expect(sessionEntryTitle({ id: 'd', kind: 'directory', directory: '/a', description: '', grantedAt: 0 })).toBe('Directory: /a');
  });

  it('names the rule opening every host as what it does', () => {
    expect(sessionEntryTitle({ id: 'e', kind: 'rule', toolName: 'WebFetch', ruleContent: 'domain:*', description: '', grantedAt: 0 })).toBe('All network access');
    expect(sessionEntryTitle({ id: 'f', kind: 'rule', toolName: 'WebFetch', ruleContent: 'domain:example.com', description: '', grantedAt: 0 })).toBe('WebFetch (domain:example.com)');
  });
});

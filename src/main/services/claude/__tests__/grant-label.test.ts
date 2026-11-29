/**
 * What an approval card's option says it allows, written from exactly what
 * it grants (grant-label).
 */

import type { PermissionUpdate } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it } from 'vitest';

import { grantLabel } from '../grant-label';

const allow = (destination: PermissionUpdate['destination'], ...rules: Array<{ toolName: string; ruleContent?: string }>): PermissionUpdate =>
  ({ type: 'addRules', rules, behavior: 'allow', destination });

describe('grantLabel', () => {
  it('says how far a grant reaches', () => {
    expect(grantLabel([allow('session', { toolName: 'Bash' })], 'session')).toBe('Allow any Bash command in this discussion');
    expect(grantLabel([allow('localSettings', { toolName: 'Bash' })], 'project')).toBe('Allow any Bash command in every discussion of this project');
    expect(grantLabel([allow('userSettings', { toolName: 'Bash' })], 'global')).toBe('Allow any Bash command in every project');
  });

  it('names a command, a prefix, a site and a folder in plain words', () => {
    expect(grantLabel([allow('session', { toolName: 'Bash', ruleContent: 'make' })], 'session', { command: 'make' })).toBe('Allow this exact command in this discussion');
    expect(grantLabel([allow('session', { toolName: 'Bash', ruleContent: 'npm test *' })], 'session')).toBe('Allow commands starting with "npm test" in this discussion');
    expect(grantLabel([allow('session', { toolName: 'WebFetch', ruleContent: 'domain:example.com' })], 'session')).toBe('Allow commands and web fetches to reach example.com in this discussion');
    expect(grantLabel([allow('session', { toolName: 'Read', ruleContent: '//tmp/**' })], 'session')).toBe('Allow reading files in /tmp in this discussion');
    expect(grantLabel([{ type: 'addDirectories', directories: ['/tmp'], destination: 'session' }], 'session')).toBe('Add /tmp to the folders Claude may change in this discussion');
  });

  it("says a file tool's whole grant reaches the folders Claude may change only: outside, it asks all the same", () => {
    expect(grantLabel([allow('session', { toolName: 'Write' })], 'session')).toBe('Allow writing files in the folders Claude may change in this discussion');
  });

  it('says what a wider option carries at a narrower reach besides, with that reach — and not what the wider grant covers already', () => {
    const updates: PermissionUpdate[] = [
      allow('session', { toolName: 'Bash' }, { toolName: 'Read', ruleContent: '//tmp/**' }),
      allow('localSettings', { toolName: 'Bash' }),
    ];
    expect(grantLabel(updates, 'project')).toBe('Allow any Bash command in every discussion of this project, and reading files in /tmp in this discussion');
  });

  it('grants nothing by a mode, so says none', () => {
    expect(grantLabel([{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }, allow('session', { toolName: 'WebSearch' })], 'session'))
      .toBe('Allow web searches in this discussion');
  });
});

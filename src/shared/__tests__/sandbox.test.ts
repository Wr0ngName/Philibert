/**
 * The sandbox settings the CLI is started with, and what the app's lists
 * take: what the probes against CLI 2.1.280 showed each setting to do is
 * recorded where they are defined (@shared/sandbox).
 */

import { describe, it, expect } from 'vitest';

import {
  cleanSandboxLists,
  cleanSandboxPreferences,
  cliSandboxSettings,
  defaultSandboxPreferences,
  isSandboxDomain,
  isSandboxPath,
  networkRuleContent,
  sandboxListLines,
} from '../sandbox';

describe('cliSandboxSettings', () => {
  it('confines a sandboxed discussion with no way out, every command still asked, and no start without it', () => {
    expect(cliSandboxSettings(true, { enabledByDefault: true, editWithoutAskingByDefault: false, readAnywhereByDefault: false, allowedDomains: ['example.com'], allowWrite: ['~/.npm'] })).toEqual({
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: false,
      network: { allowedDomains: ['example.com'] },
      filesystem: { allowWrite: ['~/.npm'] },
    });
  });

  it('adds the project\'s own sites and folders to the app\'s, each once', () => {
    const app = { enabledByDefault: true, editWithoutAskingByDefault: false, readAnywhereByDefault: false, allowedDomains: ['example.com'], allowWrite: ['~/.npm'] };
    expect(cliSandboxSettings(true, app, { allowedDomains: ['a.example', 'example.com'], allowWrite: ['/srv/a'] })).toMatchObject({
      network: { allowedDomains: ['example.com', 'a.example'] },
      filesystem: { allowWrite: ['~/.npm', '/srv/a'] },
    });
    expect(cliSandboxSettings(false, app, { allowedDomains: ['a.example'], allowWrite: [] })).toEqual({ enabled: false });
  });

  it('turns the sandbox off for an unsandboxed one, rather than leaving it to other settings', () => {
    expect(cliSandboxSettings(false, { enabledByDefault: true, editWithoutAskingByDefault: false, readAnywhereByDefault: false, allowedDomains: ['example.com'], allowWrite: [] })).toEqual({ enabled: false });
  });
});

describe('the sandbox lists', () => {
  it('take host names, subdomains with *., and * alone for every host', () => {
    expect(['example.com', 'registry.npmjs.org', '*.github.com', 'localhost', '*'].every(isSandboxDomain)).toBe(true);
    expect(['https://example.com', 'example.com/x', 'example.com:443', '*example.com', 'a..b', '', '**', '*.'].some(isSandboxDomain)).toBe(false);
  });

  it('take absolute paths and paths from the home folder', () => {
    expect(['/srv/cache', '~/.npm', '~', 'C:\\cache', 'D:/cache'].every(isSandboxPath)).toBe(true);
    expect(['relative', './here', '~user/x'].some(isSandboxPath)).toBe(false);
  });

  it('are read one entry a line, blank lines left out, and a project\'s cleaned as the app\'s, whatever was stored', () => {
    expect(sandboxListLines(' a.com \n\n  \n*.b.org')).toEqual(['a.com', '*.b.org']);
    expect(cleanSandboxLists({ allowedDomains: [' a.com', 'a.com', 3, 'nope/'], allowWrite: 'not a list' }))
      .toEqual({ allowedDomains: ['a.com'], allowWrite: [] });
  });

  it('are cleaned: trimmed, once each, the invalid left out', () => {
    expect(cleanSandboxPreferences({ enabledByDefault: true, editWithoutAskingByDefault: false, readAnywhereByDefault: false, allowedDomains: [' a.com', 'a.com', 'nope/'], allowWrite: ['/x', '/x ', 'y'] }))
      .toEqual({ enabledByDefault: true, editWithoutAskingByDefault: false, readAnywhereByDefault: false, allowedDomains: ['a.com'], allowWrite: ['/x'] });
  });
});

describe('the defaults', () => {
  it('sandbox new discussions, with nothing more allowed', () => {
    expect(defaultSandboxPreferences()).toEqual({ enabledByDefault: true, editWithoutAskingByDefault: false, readAnywhereByDefault: false, allowedDomains: [], allowWrite: [] });
  });

  it('grant a host as the WebFetch domain rule the CLI opens it for', () => {
    expect(networkRuleContent('example.com')).toBe('domain:example.com');
  });
});

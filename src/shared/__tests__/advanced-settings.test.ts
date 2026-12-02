/**
 * The advanced settings changed from their defaults (@shared/advanced-settings):
 * what the "Advanced settings" switch says while they are hidden, still in force.
 */

import { describe, it, expect } from 'vitest';

import { changedAdvancedSettings } from '../advanced-settings';
import { DEFAULT_CONFIG } from '../types';

describe('changedAdvancedSettings', () => {
  it('names none for the defaults', () => {
    expect(changedAdvancedSettings(DEFAULT_CONFIG)).toEqual([]);
  });

  it('names each advanced setting changed, and no basic one', () => {
    expect(changedAdvancedSettings({
      ...DEFAULT_CONFIG,
      theme: 'dark',
      enableNotifications: false,
      customInstructions: 'Answer in French.',
      sandbox: { ...DEFAULT_CONFIG.sandbox, enabledByDefault: false, allowedDomains: ['example.com'] },
      effortLevel: 'max',
      logLevel: 'debug',
    })).toEqual(['Instructions for every discussion', 'Sites allowed without asking', 'Reasoning effort', 'Log level']);
  });

  it('counts the archive delay, not archiving switched off, which is everyone\'s', () => {
    expect(changedAdvancedSettings({ ...DEFAULT_CONFIG, autoArchiveDays: 0 })).toEqual([]);
    expect(changedAdvancedSettings({ ...DEFAULT_CONFIG, autoArchiveDays: 90 })).toEqual(['Archive delay']);
  });

  it('counts a dictation model other than the one picked for the language', () => {
    const dictating = { ...DEFAULT_CONFIG, speechEnabled: true };
    expect(changedAdvancedSettings({ ...dictating, speechLanguage: 'fr', speechModel: 'base' })).toEqual([]);
    expect(changedAdvancedSettings({ ...dictating, speechLanguage: 'fr', speechModel: 'small' })).toEqual(['Dictation model']);
    expect(changedAdvancedSettings({ ...dictating, speechLanguage: 'fr', speechModel: 'small.en' })).toEqual(['Dictation model']);
    // The default, as dictation set up before the language picker has it: never picked.
    expect(changedAdvancedSettings({ ...dictating, speechLanguage: 'auto', speechModel: DEFAULT_CONFIG.speechModel })).toEqual([]);
  });
});

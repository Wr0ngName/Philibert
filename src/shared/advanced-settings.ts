/**
 * The advanced settings: shown only once "Advanced settings" is on (the
 * switch under the settings tabs, AppConfig.advancedSettings). Their defaults
 * suit most people; switched off, they are hidden, not reset — so the switch
 * says how many of them differ from their defaults, and which, rather than
 * leave a change in force out of sight.
 *
 * Advanced: the instructions and system prompt, the sandbox's lists of sites
 * and folders, the archive delay, how long a usage limit's reset is waited
 * for, the dictation model, the model menu's thinking, effort and session
 * rows, the execution mode, the update channel and the log level — and,
 * outside the app's own settings, the Tools tab, a project's tools and
 * instructions and sandbox lists, and Claude Code's session retention.
 */

import { whisperModelForLanguage } from './speech';
import { DEFAULT_CONFIG, type AppConfig } from './types';

/** An advanced setting the app keeps, and whether a config has it changed from its default. */
interface AdvancedSetting {
  /** What the switch names it by when it differs. */
  label: string;
  differs: (config: AppConfig) => boolean;
}

const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

const ADVANCED_SETTINGS: readonly AdvancedSetting[] = [
  { label: 'System prompt', differs: (c) => c.claudeCodePrompt !== DEFAULT_CONFIG.claudeCodePrompt },
  { label: 'Instructions for every discussion', differs: (c) => c.customInstructions !== DEFAULT_CONFIG.customInstructions },
  { label: "Projects' instructions", differs: (c) => Object.keys(c.projectSystemPrompts).length > 0 },
  { label: 'Sites allowed without asking', differs: (c) => !sameList(c.sandbox.allowedDomains, DEFAULT_CONFIG.sandbox.allowedDomains) },
  { label: 'Folders Claude may change', differs: (c) => !sameList(c.sandbox.allowWrite, DEFAULT_CONFIG.sandbox.allowWrite) },
  { label: "Projects' sites and folders", differs: (c) => Object.keys(c.projectSandboxes).length > 0 },
  // The switch is for everyone; how long only once it is on.
  { label: 'Archive delay', differs: (c) => c.autoArchiveDays !== 0 && c.autoArchiveDays !== DEFAULT_CONFIG.autoArchiveDays },
  { label: 'Usage limit wait', differs: (c) => c.usageLimitWaitDays !== DEFAULT_CONFIG.usageLimitWaitDays },
  // Picked for everyone: the default size, in the variant that fits the
  // language. The default itself too, as dictation set up before the
  // language picker still has it.
  {
    label: 'Dictation model',
    differs: (c) => c.speechEnabled && c.speechModel !== DEFAULT_CONFIG.speechModel
      && c.speechModel !== whisperModelForLanguage(DEFAULT_CONFIG.speechModel, c.speechLanguage),
  },
  { label: 'Extended thinking', differs: (c) => c.thinkingMode !== DEFAULT_CONFIG.thinkingMode },
  { label: 'Reasoning effort', differs: (c) => c.effortLevel !== DEFAULT_CONFIG.effortLevel },
  { label: 'Continue on another model', differs: (c) => c.switchModelsOnFlag !== DEFAULT_CONFIG.switchModelsOnFlag },
  { label: 'Use this model for everything', differs: (c) => c.strictModelEnforcement !== DEFAULT_CONFIG.strictModelEnforcement },
  { label: 'Execution mode', differs: (c) => c.executionMode !== DEFAULT_CONFIG.executionMode },
  { label: 'Update channel', differs: (c) => c.updateChannel !== DEFAULT_CONFIG.updateChannel },
  { label: 'Log level', differs: (c) => c.logLevel !== DEFAULT_CONFIG.logLevel },
];

/** The advanced settings a config has changed from their defaults, by name. */
export function changedAdvancedSettings(config: AppConfig): string[] {
  return ADVANCED_SETTINGS.filter((setting) => setting.differs(config)).map((setting) => setting.label);
}

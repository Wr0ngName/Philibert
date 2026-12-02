/**
 * Settings store - manages app configuration
 */

import { defineStore } from 'pinia';
import { ref, computed, toRaw } from 'vue';

import { cleanSandboxLists, cleanSandboxPreferences, type ProjectSandboxLists, type SandboxPreferences } from '@shared/sandbox';
import type { ClaudeCodePromptMode, ProjectSystemPrompt } from '@shared/system-prompt';
import type { AppConfig, AutoArchiveDays, CompletionNotifications, EffortLevel, ExecutionMode, LogLevel, ModalSize, SidebarLayout, ThinkingMode, UpdateChannel, UsageLimitWaitDays, WhisperModelId } from '@shared/types';
import { DEFAULT_CONFIG } from '@shared/types';

import { useEventCleanup } from '../composables/useEventCleanup';
import { useWindowsSandbox } from '../composables/useWindowsSandbox';
import { logger } from '../utils/logger';

export const useSettingsStore = defineStore('settings', () => {
  // State
  const config = ref<AppConfig>({ ...DEFAULT_CONFIG });
  const isLoading = ref(true);
  const isSaving = ref(false);
  const error = ref<string | null>(null);

  // Use centralized cleanup management
  const { addCleanup, cleanup } = useEventCleanup();

  // Getters
  const hasApiKey = computed(() => !!config.value.apiKey);
  const hasOAuthToken = computed(() => !!config.value.oauthToken);
  const hasAuth = computed(() => hasApiKey.value || hasOAuthToken.value);
  const workingDirectory = computed(() => config.value.workingDirectory);
  const theme = computed(() => config.value.theme);
  const selectedModel = computed(() => config.value.selectedModel);
  const hasCompletedInitialSetup = computed(() => config.value.hasCompletedInitialSetup);
  const showHistorySidebar = computed(() => config.value.showHistorySidebar);
  const showFilesSidebar = computed(() => config.value.showFilesSidebar);
  const enableNotifications = computed(() => config.value.enableNotifications);
  const updateChannel = computed(() => config.value.updateChannel);
  const executionMode = computed(() => config.value.executionMode);
  const thinkingMode = computed(() => config.value.thinkingMode);
  const effortLevel = computed(() => config.value.effortLevel);
  const speechEnabled = computed(() => config.value.speechEnabled);
  const speechModel = computed(() => config.value.speechModel);
  const speechLanguage = computed(() => config.value.speechLanguage);
  /** Whether the advanced settings are shown: see @shared/advanced-settings. */
  const advancedSettings = computed(() => config.value.advancedSettings);
  const switchModelsOnFlag = computed(() => config.value.switchModelsOnFlag);
  const strictModelEnforcement = computed(() => config.value.strictModelEnforcement);
  const autoContinueAtUsageLimit = computed(() => config.value.autoContinueAtUsageLimit);
  const sandbox = computed(() => config.value.sandbox);
  const usageLimitWaitDays = computed(() => config.value.usageLimitWaitDays);
  const needsSetup = computed(() => !workingDirectory.value || !hasAuth.value);
  const isDarkMode = computed(() => {
    if (config.value.theme === 'system') {
      return window.matchMedia('(prefers-color-scheme: dark)').matches;
    }
    return config.value.theme === 'dark';
  });

  // Actions
  async function loadConfig(): Promise<void> {
    isLoading.value = true;
    error.value = null;
    try {
      const loadedConfig = await window.electron.config.get();
      config.value = loadedConfig;
    } catch (err) {
      logger.error('Failed to load config', err);
      error.value = 'Failed to load configuration';
    } finally {
      isLoading.value = false;
    }
  }

  async function saveConfig(updates: Partial<AppConfig>): Promise<void> {
    isSaving.value = true;
    error.value = null;
    try {
      await window.electron.config.set(updates);
      // Update local state
      Object.assign(config.value, updates);
    } catch (err) {
      logger.error('Failed to save config', err);
      error.value = 'Failed to save configuration';
      throw err;
    } finally {
      isSaving.value = false;
    }
  }

  async function setApiKey(apiKey: string): Promise<void> {
    await saveConfig({ apiKey });
  }

  async function setWorkingDirectory(directory: string): Promise<void> {
    await saveConfig({ workingDirectory: directory });
  }

  async function setTheme(newTheme: 'light' | 'dark' | 'system'): Promise<void> {
    await saveConfig({ theme: newTheme });
    applyTheme(newTheme);
  }

  async function setFontSize(fontSize: number): Promise<void> {
    await saveConfig({ fontSize });
    applyFontSize(fontSize);
  }

  async function setLineHeight(lineHeight: number): Promise<void> {
    await saveConfig({ lineHeight });
    applyLineHeight(lineHeight);
  }

  async function setLogLevel(logLevel: LogLevel): Promise<void> {
    await saveConfig({ logLevel });
  }

  async function setSelectedModel(model: string): Promise<void> {
    await saveConfig({ selectedModel: model });
  }

  async function setHasCompletedInitialSetup(completed: boolean): Promise<void> {
    await saveConfig({ hasCompletedInitialSetup: completed });
  }

  async function setShowHistorySidebar(show: boolean): Promise<void> {
    await saveConfig({ showHistorySidebar: show });
  }

  async function setShowFilesSidebar(show: boolean): Promise<void> {
    await saveConfig({ showFilesSidebar: show });
  }

  async function setSidebarLayout(layout: SidebarLayout): Promise<void> {
    await saveConfig({ sidebarLayout: layout });
  }

  async function setAutoArchiveDays(days: AutoArchiveDays): Promise<void> {
    await saveConfig({ autoArchiveDays: days });
  }

  async function setHistorySidebarWidth(width: number): Promise<void> {
    await saveConfig({ historySidebarWidth: width });
  }

  async function setFilesSidebarWidth(width: number): Promise<void> {
    await saveConfig({ filesSidebarWidth: width });
  }

  /** Remember a dialog's size, or forget it with null so it opens at its preset. */
  async function setModalSize(key: string, size: ModalSize | null): Promise<void> {
    // Raw: the sizes already saved are reactive proxies in `config`, which
    // cannot be sent to the main process.
    const modalSizes = { ...toRaw(config.value.modalSizes) };
    if (size) modalSizes[key] = size;
    else delete modalSizes[key];
    await saveConfig({ modalSizes });
  }

  async function setEnableNotifications(enabled: boolean): Promise<void> {
    await saveConfig({ enableNotifications: enabled });
  }

  async function setCompletionNotifications(mode: CompletionNotifications): Promise<void> {
    await saveConfig({ completionNotifications: mode });
  }

  async function setUpdateChannel(channel: UpdateChannel): Promise<void> {
    await saveConfig({ updateChannel: channel });
  }

  async function setExecutionMode(mode: ExecutionMode): Promise<void> {
    await saveConfig({ executionMode: mode });
  }

  async function setThinkingMode(mode: ThinkingMode): Promise<void> {
    await saveConfig({ thinkingMode: mode });
  }

  async function setEffortLevel(level: EffortLevel): Promise<void> {
    await saveConfig({ effortLevel: level });
  }

  async function setSpeechEnabled(enabled: boolean): Promise<void> {
    await saveConfig({ speechEnabled: enabled });
  }

  async function setSpeechModel(model: WhisperModelId): Promise<void> {
    await saveConfig({ speechModel: model });
  }

  async function setSpeechLanguage(language: string): Promise<void> {
    await saveConfig({ speechLanguage: language });
  }

  async function setAdvancedSettings(shown: boolean): Promise<void> {
    await saveConfig({ advancedSettings: shown });
  }

  async function setSwitchModelsOnFlag(enabled: boolean): Promise<void> {
    await saveConfig({ switchModelsOnFlag: enabled });
  }

  async function setStrictModelEnforcement(enabled: boolean): Promise<void> {
    await saveConfig({ strictModelEnforcement: enabled });
  }

  async function setAutoContinueAtUsageLimit(enabled: boolean): Promise<void> {
    await saveConfig({ autoContinueAtUsageLimit: enabled });
  }

  /** The shell sandbox's preferences, kept as the sandbox takes them (cleanSandboxPreferences). */
  async function setSandbox(preferences: SandboxPreferences): Promise<void> {
    await saveConfig({ sandbox: cleanSandboxPreferences(preferences) });
  }

  async function setUsageLimitWaitDays(days: UsageLimitWaitDays): Promise<void> {
    await saveConfig({ usageLimitWaitDays: days });
  }

  async function setClaudeCodePrompt(mode: ClaudeCodePromptMode): Promise<void> {
    await saveConfig({ claudeCodePrompt: mode });
  }

  async function setCustomInstructions(instructions: string): Promise<void> {
    await saveConfig({ customInstructions: instructions.trim() });
  }

  /**
   * Change a project's own system prompt settings: `claudeCodePrompt` null
   * follows the general setting again, as empty instructions leave none. A
   * project left with neither is forgotten.
   */
  async function setProjectSystemPrompt(
    directory: string,
    change: { claudeCodePrompt?: ProjectSystemPrompt['claudeCodePrompt'] | null; instructions?: string },
  ): Promise<void> {
    // Raw: the settings already saved are reactive proxies, which cannot be
    // sent to the main process.
    const all = { ...toRaw(config.value.projectSystemPrompts) };
    const project: ProjectSystemPrompt = { ...toRaw(all[directory]) };
    if (change.claudeCodePrompt === null) delete project.claudeCodePrompt;
    else if (change.claudeCodePrompt) project.claudeCodePrompt = change.claudeCodePrompt;
    if (change.instructions !== undefined) {
      const instructions = change.instructions.trim();
      if (instructions) project.instructions = instructions;
      else delete project.instructions;
    }
    if (Object.keys(project).length > 0) all[directory] = project;
    else delete all[directory];
    await saveConfig({ projectSystemPrompts: all });
  }

  /**
   * Save a project's own sandbox additions (ProjectSandboxLists), as the
   * sandbox takes them; a project left with none is forgotten. Its
   * discussions run under them from their next message.
   */
  async function setProjectSandbox(directory: string, lists: ProjectSandboxLists): Promise<void> {
    const all = { ...toRaw(config.value.projectSandboxes) };
    const clean = cleanSandboxLists(lists);
    if (clean.allowedDomains.length > 0 || clean.allowWrite.length > 0) all[directory] = clean;
    else delete all[directory];
    await saveConfig({ projectSandboxes: all });
  }

  function applyFontSize(size: number): void {
    if (typeof document !== 'undefined' && document.documentElement?.style) {
      document.documentElement.style.setProperty('--chat-font-size', `${size}px`);
    }
  }

  function applyLineHeight(height: number): void {
    if (typeof document !== 'undefined' && document.documentElement?.style) {
      document.documentElement.style.setProperty('--chat-line-height', String(height));
    }
  }

  function applyTheme(themeToApply: 'light' | 'dark' | 'system'): void {
    const html = document.documentElement;

    if (themeToApply === 'dark') {
      html.classList.add('dark');
    } else if (themeToApply === 'light') {
      html.classList.remove('dark');
    } else {
      // System preference
      if (window.matchMedia('(prefers-color-scheme: dark)').matches) {
        html.classList.add('dark');
      } else {
        html.classList.remove('dark');
      }
    }
  }

  function clearError(): void {
    error.value = null;
  }

  // Initialize
  function initialize(): void {
    // Whether Claude Code offers its sandbox here, read once at start: on
    // Windows, discussions run sandboxed only if it does.
    void useWindowsSandbox().known();
    loadConfig().then(() => {
      applyTheme(config.value.theme);
      applyFontSize(config.value.fontSize);
      applyLineHeight(config.value.lineHeight);
    });

    // Listen for config changes from main process
    addCleanup(window.electron.config.onChange((updates) => {
      Object.assign(config.value, updates);
      if (updates.theme) {
        applyTheme(updates.theme);
      }
      if (updates.fontSize !== undefined) {
        applyFontSize(updates.fontSize);
      }
      if (updates.lineHeight !== undefined) {
        applyLineHeight(updates.lineHeight);
      }
    }));

    // Listen for system theme changes
    const systemThemeMediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    const systemThemeHandler = (): void => {
      if (config.value.theme === 'system') {
        applyTheme('system');
      }
    };
    systemThemeMediaQuery.addEventListener('change', systemThemeHandler);
    addCleanup(() => systemThemeMediaQuery.removeEventListener('change', systemThemeHandler));
  }

  return {
    // State
    config,
    isLoading,
    isSaving,
    error,

    // Getters
    hasApiKey,
    hasOAuthToken,
    hasAuth,
    workingDirectory,
    theme,
    selectedModel,
    hasCompletedInitialSetup,
    showHistorySidebar,
    showFilesSidebar,
    enableNotifications,
    updateChannel,
    executionMode,
    thinkingMode,
    effortLevel,
    speechEnabled,
    speechModel,
    speechLanguage,
    advancedSettings,
    setAdvancedSettings,
    switchModelsOnFlag,
    strictModelEnforcement,
    autoContinueAtUsageLimit,
    sandbox,
    usageLimitWaitDays,
    isDarkMode,
    needsSetup,

    // Actions
    loadConfig,
    saveConfig,
    setApiKey,
    setWorkingDirectory,
    setTheme,
    setFontSize,
    setLineHeight,
    setLogLevel,
    setSelectedModel,
    setHasCompletedInitialSetup,
    setShowHistorySidebar,
    setShowFilesSidebar,
    setSidebarLayout,
    setAutoArchiveDays,
    setUsageLimitWaitDays,
    setClaudeCodePrompt,
    setCustomInstructions,
    setProjectSystemPrompt,
    setProjectSandbox,
    setHistorySidebarWidth,
    setFilesSidebarWidth,
    setModalSize,
    setEnableNotifications,
    setCompletionNotifications,
    setUpdateChannel,
    setExecutionMode,
    setThinkingMode,
    setEffortLevel,
    setSpeechEnabled,
    setSpeechModel,
    setSpeechLanguage,
    setSwitchModelsOnFlag,
    setStrictModelEnforcement,
    setAutoContinueAtUsageLimit,
    setSandbox,
    applyTheme,
    applyFontSize,
    applyLineHeight,
    clearError,
    initialize,
    cleanup,
  };
});

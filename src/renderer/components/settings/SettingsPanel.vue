<script setup lang="ts">
/**
 * Settings, one dialog in tabs, listed in two groups: the general ones, the
 * same in every project (the account, how the app looks, the discussions,
 * the tools every project has and what this installation is made of), then,
 * apart, the projects — the open
 * discussion's first, marked current, then those of the discussions not
 * archived — each an entry of its own, for what that project has of its own.
 *
 * Every tab stays mounted, hidden when not shown, so Save writes what was
 * changed on any of them, Cancel forgets all of it, and the sign-in form
 * keeps its state while another tab is looked at.
 *
 * Under the tabs, "Advanced settings" shows what most people never need to
 * change (@shared/advanced-settings): the Tools tab, and rows of the other
 * tabs, each in the tab it belongs to. It is applied at once, not on Save:
 * it shows settings rather than being one.
 */

import type { AutoArchiveDays, CompletionNotifications, ExecutionMode, LogLevel, SessionRetention, SidebarLayout, UpdateChannel, UsageLimitWaitDays, WhisperModelId, ToolGrant } from '@shared/types';
import { AUTO_ARCHIVE_DAYS, CLAUDE_DEFAULT_SESSION_RETENTION_DAYS, DEFAULT_CONFIG, SESSION_RETENTION_STOPS, USAGE_LIMIT_WAIT_DAYS } from '@shared/types';
import type { SettingsTab } from '@shared/settings-tabs';
import { ADVANCED_SETTINGS_TABS, GENERAL_SETTINGS_TABS, SETTINGS_TABS } from '@shared/settings-tabs';
import { changedAdvancedSettings } from '@shared/advanced-settings';
import { sandboxListLines, unsandboxedByDefaultWarning } from '@shared/sandbox';
import { SHELL_TOOLS } from '@shared/session-permissions';
import {
  DEFAULT_WHISPER_MODEL, WHISPER_AUTO_LANGUAGE, WHISPER_LANGUAGES,
  whisperLanguageForLocale, whisperLanguageName, whisperModelForLanguage, whisperModelsFor, whisperModelsToKeep,
} from '@shared/speech';
import type { ModelDownloadProgress } from '@shared/speech';
import type { ClaudeCodePromptMode } from '@shared/system-prompt';
import { ref, computed, nextTick, watch, onUnmounted } from 'vue';
import { storeToRefs } from 'pinia';

import { SETTINGS_DIALOG_SIZE } from '../../constants/layout';
import { useWindowsSandbox } from '../../composables/useWindowsSandbox';
import { useMcpStore } from '../../stores/mcp';
import { useSettingsStore } from '../../stores/settings';
import { useUiStore } from '../../stores/ui';
import { logger } from '../../utils/logger';
import { baseName } from '../../utils/path';
import { maxUsageLimitWaitDays } from '../../utils/usage-limit';
import Button from '../shared/Button.vue';
import Icon from '../shared/Icon.vue';
import Modal from '../shared/Modal.vue';
import AuthForm from '../shared/AuthForm.vue';
import ToggleSwitch from '../shared/ToggleSwitch.vue';
import WindowsSandboxSetup from '../shared/WindowsSandboxSetup.vue';
import AboutSection from './AboutSection.vue';
import GlobalToolsPanel from './GlobalToolsPanel.vue';
import ProjectSettingsPanel from './ProjectSettingsPanel.vue';
import SandboxListFields from './SandboxListFields.vue';
import SystemPromptFields from './SystemPromptFields.vue';
import { choiceClasses } from './choice-classes';
import { GENERAL_PROMPT_MODES } from './prompt-modes';

interface Props {
  open: boolean;
}

const props = defineProps<Props>();

const emit = defineEmits<{
  (e: 'close'): void;
}>();

const settingsStore = useSettingsStore();
const uiStore = useUiStore();
const { config, isSaving } = storeToRefs(settingsStore);

const TAB_LABELS: Record<SettingsTab, string> = {
  account: 'Account',
  appearance: 'Appearance',
  discussions: 'Discussions',
  tools: 'Tools',
  project: 'Project',
  about: 'About',
};

const mcpStore = useMcpStore();
const { projectDir, projectChoices } = storeToRefs(mcpStore);

/**
 * An entry of the list: a general tab, or one project. Every project has its
 * own entry, named after its folder and never renamed: which one a page is
 * about is the entry selected, not a choice made on the page.
 */
interface NavEntry {
  id: string;
  tab: SettingsTab;
  /** The project's folder; null for a general tab, or for the project entry when there is none. */
  dir: string | null;
  label: string;
}

/** A folder's name, with its parent's when another project has the same name. */
function projectLabel(dir: string, dirs: string[]): string {
  const name = baseName(dir);
  if (dirs.filter((other) => baseName(other) === name).length < 2) return name;
  const parent = dir.replace(/[\\/]+$/, '').split(/[\\/]/).slice(-2, -1)[0];
  return parent ? `${parent}/${name}` : name;
}

/** Whether the advanced settings are shown (@shared/advanced-settings). */
const advanced = computed(() => config.value.advancedSettings);

/** The advanced settings changed from their defaults: said by the switch, as they stay in force hidden. */
const changedAdvanced = computed(() => changedAdvancedSettings(config.value));

function setAdvanced(shown: boolean): void {
  void settingsStore.setAdvancedSettings(shown);
}

/**
 * The general tabs: an advanced one only once the advanced settings are
 * shown — or while it is the one open, as a command (`/mcp`) opens it.
 */
const generalEntries = computed<NavEntry[]>(() => GENERAL_SETTINGS_TABS
  .filter((tab) => advanced.value || !ADVANCED_SETTINGS_TABS.includes(tab) || tab === activeTab.value)
  .map((tab) => ({ id: `settings-tab-${tab}`, tab, dir: null, label: TAB_LABELS[tab] })));

/** The projects, the working folder's first; with none, one entry saying so. */
const projectEntries = computed<NavEntry[]>(() => {
  const dirs = projectChoices.value;
  if (dirs.length === 0) return [{ id: 'settings-tab-project-0', tab: 'project', dir: null, label: 'No project yet' }];
  return dirs.map((dir, index) => ({
    id: `settings-tab-project-${index}`, tab: 'project', dir, label: projectLabel(dir, dirs),
  }));
});

/** The tab shown; kept between opens, so settings reopens where it was left. */
const activeTab = ref<SettingsTab>(SETTINGS_TABS[0]);

const entries = computed(() => [...generalEntries.value, ...projectEntries.value]);
const pageScroller = ref<HTMLElement | null>(null);

const tabId = (tab: SettingsTab) => `settings-tab-${tab}`;
const pageId = (tab: SettingsTab) => `settings-page-${tab}`;

function isSelected(entry: NavEntry): boolean {
  if (entry.tab !== activeTab.value) return false;
  return entry.tab !== 'project' || entry.dir === projectDir.value;
}

/** The entry selected: what labels the page shown. */
const selectedEntry = computed(() => entries.value.find(isSelected) ?? entries.value[0]);

/** Whether a project is the open discussion's: the one its folder button opens. */
function isCurrentProject(entry: NavEntry): boolean {
  return entry.dir !== null && entry.dir === settingsStore.workingDirectory;
}

function showTab(tab: SettingsTab): void {
  activeTab.value = tab;
}

function showEntry(entry: NavEntry): void {
  if (entry.tab === 'project') mcpStore.pickProject(isCurrentProject(entry) ? null : entry.dir);
  showTab(entry.tab);
}

// Each tab is read from its top: one scrolled down is no place to start another.
watch(activeTab, () => {
  if (pageScroller.value) pageScroller.value.scrollTop = 0;
});

/*
 * The Tools and Project pages are mounted once first shown: each checks its
 * tools by starting Claude Code for a few seconds, which opening Settings for
 * anything else should not cost.
 */
const toolsOpened = ref(false);
const projectOpened = ref(false);
watch(
  [activeTab, () => props.open] as const,
  ([tab, open]) => {
    if (!open) return;
    if (tab === 'tools') toolsOpened.value = true;
    if (tab === 'project') projectOpened.value = true;
  },
  { immediate: true },
);

/** Arrow keys, Home and End move between entries, as a vertical tab list does. */
function onTabKeydown(event: KeyboardEvent): void {
  const list = entries.value;
  const index = list.indexOf(selectedEntry.value);
  const last = list.length - 1;
  const targets: Record<string, number> = {
    ArrowDown: index === last ? 0 : index + 1,
    ArrowUp: index === 0 ? last : index - 1,
    Home: 0,
    End: last,
  };
  const target = targets[event.key];
  if (target === undefined) return;
  event.preventDefault();
  const entry = list[target];
  showEntry(entry);
  void nextTick(() => document.getElementById(entry.id)?.focus());
}

// A command that opens settings for one of its tabs (`/login`, `/mcp`) turns
// to it; consumed, so a later open does not turn to it again.
watch(
  () => props.open,
  (open) => {
    if (!open) return;
    const tab = uiStore.takeSettingsTab();
    if (tab) showTab(tab);
  },
  { immediate: true },
);

/** An entry's classes, selected or not. */
function entryClasses(entry: NavEntry): string[] {
  return [
    'px-3 py-2 rounded-lg text-left text-sm transition-colors',
    isSelected(entry)
      ? 'bg-primary-50 dark:bg-primary-900/20 text-primary-700 dark:text-primary-300 font-medium'
      : 'text-surface-600 dark:text-surface-400 hover:bg-surface-100 dark:hover:bg-surface-700',
  ];
}

/** The classes of a choice among several, chosen or not. */
// Local form state
const localTheme = ref<'light' | 'dark' | 'system'>('system');
const localSidebarLayout = ref<SidebarLayout>(DEFAULT_CONFIG.sidebarLayout);
const localAutoArchiveDays = ref<AutoArchiveDays>(DEFAULT_CONFIG.autoArchiveDays);
const localFontSize = ref(14);
const localLineHeight = ref(1.6);
const localLogLevel = ref<LogLevel>('info');
const localEnableNotifications = ref(true);
const localClaudeCodePrompt = ref<ClaudeCodePromptMode>(DEFAULT_CONFIG.claudeCodePrompt);
const localCustomInstructions = ref(DEFAULT_CONFIG.customInstructions);
const localCompletionNotifications = ref<CompletionNotifications>('all-done');
const localAutoContinueAtUsageLimit = ref(true);
const localUsageLimitWaitDays = ref<UsageLimitWaitDays>(DEFAULT_CONFIG.usageLimitWaitDays);
const localUpdateChannel = ref<UpdateChannel>('stable');
const localExecutionMode = ref<ExecutionMode>('sdk');
const localSpeechEnabled = ref(false);
const localSpeechModel = ref<WhisperModelId>(DEFAULT_WHISPER_MODEL);
const localSpeechLanguage = ref(WHISPER_AUTO_LANGUAGE);
const localSandboxDefault = ref(DEFAULT_CONFIG.sandbox.enabledByDefault);
const localEditDefault = ref(DEFAULT_CONFIG.sandbox.editWithoutAskingByDefault);
const localReadDefault = ref(DEFAULT_CONFIG.sandbox.readAnywhereByDefault);
/** Starting new discussions unsandboxed, waiting for its confirming: what it would let through (unsandboxedByDefaultWarning). */
const sandboxDefaultOffWarning = ref<string | null>(null);

/**
 * The shells allowed whole that new discussions out of the sandbox would
 * run unasked, and in how many projects: the rules saved everywhere, and
 * those of each project with a discussion, archived ones too.
 */
async function wholeToolGrantsForNewDiscussions(): Promise<{ grants: ToolGrant[]; projects: number }> {
  const folders = await window.electron.conversation.projectFolders(settingsStore.config.autoArchiveDays);
  const [everywhere, ...perProject] = await Promise.all([
    window.electron.claude.getToolGrants(null),
    ...[...folders.active, ...folders.archived].map((dir) => window.electron.claude.getToolGrants(dir)),
  ]);
  // Any command: a saved rule for some commands is said by the card that saved it.
  const whole = (grants: ToolGrant[]) => grants.filter((g) => !g.ruleContent && SHELL_TOOLS.has(g.toolName));
  const inProjects = perProject.map((grants) => whole(grants).filter((g) => g.scope === 'project'));
  return { grants: [...whole(everywhere), ...inProjects.flat()], projects: inProjects.filter((grants) => grants.length > 0).length };
}

/**
 * Sandbox new discussions or not, as saved with the rest. Not sandboxing
 * them while a shell is allowed whole asks first: their commands would run
 * unasked, anywhere.
 */
async function setSandboxDefault(value: boolean): Promise<void> {
  if (!value && sandboxDefaultOffWarning.value === null) {
    try {
      const { grants, projects } = await wholeToolGrantsForNewDiscussions();
      sandboxDefaultOffWarning.value = unsandboxedByDefaultWarning(grants, projects);
    } catch (err) {
      // Not knowing what is allowed, it is not changed unasked either.
      logger.error('Failed to read the shell grants before starting discussions unsandboxed', { error: err });
      sandboxDefaultOffWarning.value = "Claude's allowed commands could not be read. Not sandboxed, a command can change or delete any of your files, anywhere on this computer.";
    }
    if (sandboxDefaultOffWarning.value !== null) return;
  }
  sandboxDefaultOffWarning.value = null;
  localSandboxDefault.value = value;
}
/** The sandbox's lists as edited: one entry a line. */
const localSandboxDomains = ref('');
const localSandboxWrite = ref('');
const isWindows = window.electron.platform === 'win32';
const isLinux = window.electron.platform === 'linux';
/** Whether the sandbox can be used here; where it cannot, its default shows off (useWindowsSandbox). */
const sandboxUsable = computed(() => useWindowsSandbox().usable());

const authFormRef = ref<InstanceType<typeof AuthForm>>();

/** Whether this build ships a whisper binary, and which models are cached. */
const speechAvailable = ref(false);
const downloadedModels = ref<WhisperModelId[]>([]);
/** What the downloaded models take on disk. */
const downloadedModelBytes = ref(0);
/** The download of the model dictation uses, started on Save, while it runs. */
const modelDownload = ref<ModelDownloadProgress | null>(null);
/** Why that download failed, until the next one; the first dictation tries again. */
const modelDownloadError = ref<string | null>(null);

/** The model dictation transcribes with, as saved; none while it is off. */
const modelInUse = computed(() => whisperModelsToKeep(config.value)[0] ?? null);

const stopModelProgress = window.electron.speech.onModelProgress((progress) => {
  if (progress.model !== modelInUse.value) return;
  const complete = progress.totalBytes !== null && progress.receivedBytes >= progress.totalBytes;
  modelDownload.value = complete ? null : progress;
});
onUnmounted(stopModelProgress);

/**
 * Download the model dictation will use now, rather than at the first
 * dictation, which then had to wait for it. In the background: Save does
 * not wait, and its progress shows under Dictation.
 */
function prepareModelInUse(model: WhisperModelId): void {
  modelDownloadError.value = null;
  window.electron.speech.prepareModel(model)
    .then(() => loadSpeechAvailability())
    .catch((error: unknown) => {
      logger.warn('Could not download the speech model ahead of use', { model, error });
      modelDownloadError.value = error instanceof Error ? error.message : String(error);
    })
    .finally(() => { modelDownload.value = null; });
}

/** The languages dictation takes, each named in the user's own language, detected first. */
const speechLanguageOptions = computed(() => {
  const languages = WHISPER_LANGUAGES
    .map((code) => ({ value: code, label: whisperLanguageName(code, navigator.language) }))
    .sort((a, b) => a.label.localeCompare(b.label, navigator.language));
  // One set by hand before this list, which it does not hold: kept, as typed.
  const own = localSpeechLanguage.value;
  const unlisted = own !== WHISPER_AUTO_LANGUAGE && !WHISPER_LANGUAGES.includes(own) ? [{ value: own, label: own }] : [];
  return [{ value: WHISPER_AUTO_LANGUAGE, label: 'Detect automatically' }, ...unlisted, ...languages];
});

/**
 * The models to pick from, once the advanced settings are shown: those that
 * fit the language (whisperModelsFor) — English-only for English, the
 * multilingual ones otherwise — one a size. The other variant would never be
 * the right one for it.
 */
const speechModels = computed(() => whisperModelsFor(localSpeechLanguage.value));

/** A model's name, its variant left out: the language says which it is. */
function speechModelName(label: string): string {
  return label.replace(/\s*\(.*\)$/, '');
}

/** Another language picked: the model follows it, at the same size. */
function setSpeechLanguage(language: string): void {
  localSpeechLanguage.value = language;
  localSpeechModel.value = whisperModelForLanguage(localSpeechModel.value, language);
}

/**
 * Dictation turned on as it was never set up: in the computer's language
 * when whisper has it, with the model that fits it, rather than English and
 * detection whatever was spoken.
 */
function setSpeechEnabled(on: boolean): void {
  localSpeechEnabled.value = on;
  const untouched = localSpeechModel.value === DEFAULT_CONFIG.speechModel && localSpeechLanguage.value === DEFAULT_CONFIG.speechLanguage;
  if (on && untouched) {
    const language = whisperLanguageForLocale(navigator.language);
    localSpeechLanguage.value = language;
    localSpeechModel.value = whisperModelForLanguage(localSpeechModel.value, language);
  }
}

/** Read at each opening: models are downloaded by dictating, and deleted by saving. */
async function loadSpeechAvailability(): Promise<void> {
  const availability = await window.electron.speech.getAvailability();
  speechAvailable.value = availability.available;
  downloadedModels.value = availability.downloadedModels;
  downloadedModelBytes.value = availability.downloadedBytes;
}

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) void loadSpeechAvailability();
  },
  { immediate: true },
);

/** Download size as whole megabytes — exact bytes are noise at this scale. */
function formatModelSize(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

const isOAuthUser = computed(() =>
  authFormRef.value?.authStatus?.method === 'oauth' &&
  authFormRef.value?.authStatus?.isAuthenticated === true
);

/** The sidebar layouts, each with a sketch of the row: D discussions, F files, the conversation between bars. */
const sidebarLayoutOptions: { value: SidebarLayout; label: string; sketch: string }[] = [
  { value: 'left', label: 'Both left', sketch: 'D F | Chat' },
  { value: 'split', label: 'Either side', sketch: 'D | Chat | F' },
  { value: 'right', label: 'Both right', sketch: 'Chat | F D' },
];

/** A number of days as the sliders say it. */
const DAY_LABELS: Record<number, string> = {
  1: '1 day',
  7: '1 week',
  14: '2 weeks',
  30: '1 month',
  60: '2 months',
  90: '3 months',
  180: '6 months',
  365: '1 year',
  730: '2 years',
  3650: '10 years',
};
function daysLabel(days: number): string {
  return DAY_LABELS[days] ?? `${days} days`;
}

/** The archive slider's stops, a week to a year; 0, never, is the switch beside it. */
type ArchiveAfter = Exclude<AutoArchiveDays, 0>;
const archiveStops = AUTO_ARCHIVE_DAYS.filter((days): days is ArchiveAfter => days !== 0);

/**
 * The delay last set on the slider, so turning archiving off and back on
 * returns to it rather than to the default.
 */
const lastArchiveAfter = ref<ArchiveAfter>(DEFAULT_CONFIG.autoArchiveDays as ArchiveAfter);

const autoArchiveOn = computed({
  get: () => localAutoArchiveDays.value !== 0,
  set: (on: boolean) => {
    localAutoArchiveDays.value = on ? lastArchiveAfter.value : 0;
    if (on) keepSessionsLongerThanArchive();
  },
});

/** The slider's position: an index into archiveStops. */
const archiveStopIndex = computed({
  get: () => archiveStops.indexOf(lastArchiveAfter.value),
  set: (index: number) => {
    lastArchiveAfter.value = archiveStops[index];
    localAutoArchiveDays.value = lastArchiveAfter.value;
    keepSessionsLongerThanArchive();
  },
});

/*
 * How long Claude Code keeps sessions (`cleanupPeriodDays`, in its own user
 * settings). A discussion whose session it deleted has nothing left to
 * continue and is archived for good, so archiving is only of use before
 * then: the two sliders move each other to keep archiving the shorter.
 */
/** As read when the dialog opened; null until then. */
const sessionRetention = ref<SessionRetention | null>(null);
const localRetentionDays = ref<number>(CLAUDE_DEFAULT_SESSION_RETENTION_DAYS);
/** Why the retention could not be saved, shown until the next try. */
const retentionError = ref<string | null>(null);

/** The retention slider's stops; one set outside the app that is not among them becomes one. */
const retentionStops = computed(() => {
  const loaded = sessionRetention.value?.status === 'unreadable' ? undefined : sessionRetention.value?.days;
  const stops: number[] = [...SESSION_RETENTION_STOPS];
  if (loaded !== undefined && !stops.includes(loaded)) stops.push(loaded);
  return stops.sort((a, b) => a - b);
});

const retentionStopIndex = computed({
  get: () => retentionStops.value.indexOf(localRetentionDays.value),
  set: (index: number) => {
    localRetentionDays.value = retentionStops.value[index];
    archiveBeforeSessionsGo();
  },
});

/** Archiving set to the session retention or later: the archived could never be brought back. */
const archiveOutlivesSessions = computed(
  () => autoArchiveOn.value && sessionRetention.value?.status !== 'unreadable' && localAutoArchiveDays.value >= localRetentionDays.value,
);

/** Archiving moved past the retention: the retention goes to the next stop after it. */
function keepSessionsLongerThanArchive(): void {
  if (sessionRetention.value?.status === 'unreadable') return;
  if (localAutoArchiveDays.value < localRetentionDays.value) return;
  const longer = retentionStops.value.find((days) => days > localAutoArchiveDays.value);
  if (longer !== undefined) localRetentionDays.value = longer;
}

/** The retention moved down to archiving: archiving goes to the last stop before it, or off. */
function archiveBeforeSessionsGo(): void {
  if (!autoArchiveOn.value || localAutoArchiveDays.value < localRetentionDays.value) return;
  const shorter = [...archiveStops].reverse().find((days) => days < localRetentionDays.value);
  if (shorter === undefined) {
    localAutoArchiveDays.value = 0;
    return;
  }
  lastArchiveAfter.value = shorter;
  localAutoArchiveDays.value = shorter;
}

async function loadSessionRetention(): Promise<void> {
  retentionError.value = null;
  try {
    sessionRetention.value = await window.electron.claude.getSessionRetention();
  } catch (error) {
    logger.warn("Failed to read Claude Code's session retention", { error });
    sessionRetention.value = { status: 'unreadable' };
  }
  if (sessionRetention.value.status !== 'unreadable') localRetentionDays.value = sessionRetention.value.days;
}

/** Write the retention when it was changed. @returns false when that failed. */
async function saveSessionRetention(): Promise<boolean> {
  const loaded = sessionRetention.value;
  if (!loaded || loaded.status === 'unreadable' || loaded.days === localRetentionDays.value) return true;
  try {
    sessionRetention.value = await window.electron.claude.setSessionRetention(localRetentionDays.value);
    retentionError.value = null;
    return true;
  } catch (error) {
    logger.error("Failed to set Claude Code's session retention", { error });
    retentionError.value = "Claude Code's settings could not be written; nothing was changed there.";
    return false;
  }
}

/*
 * How far ahead a usage limit's reset may be and still be waited for. No
 * further than the archive delay (maxUsageLimitWaitDays): archiving it
 * shorter brings the wait down with it.
 */
const longestUsageLimitWait = computed(() => maxUsageLimitWaitDays(localAutoArchiveDays.value));
const usageLimitWaitIndex = computed({
  get: () => USAGE_LIMIT_WAIT_DAYS.indexOf(localUsageLimitWaitDays.value),
  set: (index: number) => {
    localUsageLimitWaitDays.value = USAGE_LIMIT_WAIT_DAYS[Math.min(index, USAGE_LIMIT_WAIT_DAYS.indexOf(longestUsageLimitWait.value))];
  },
});
watch(longestUsageLimitWait, (longest) => {
  if (localUsageLimitWaitDays.value > longest) localUsageLimitWaitDays.value = longest;
});

/** Take the archive setting from the config, slider position included. */
function loadAutoArchive(days: AutoArchiveDays): void {
  localAutoArchiveDays.value = days;
  if (days !== 0) lastArchiveAfter.value = days;
}

// Log level options for the selector
const logLevelOptions: { value: LogLevel; label: string; description: string }[] = [
  { value: 'error', label: 'Error', description: 'Only errors' },
  { value: 'warn', label: 'Warning', description: 'Warnings and errors' },
  { value: 'info', label: 'Info', description: 'General information' },
  { value: 'debug', label: 'Debug', description: 'Detailed debugging' },
];

const completionNotificationOptions: { value: CompletionNotifications; label: string; description: string }[] = [
  {
    value: 'all-done',
    label: 'When everything is done',
    description: 'Once Claude has finished and no background task is still running',
  },
  {
    value: 'each',
    label: 'Each reply and task',
    description: 'Every time Claude finishes replying, and every time a background task ends',
  },
];

const executionModeOptions: { value: ExecutionMode; label: string; description: string }[] = [
  { value: 'sdk', label: 'SDK', description: 'Credit pool billing, full features' },
  { value: 'channel', label: 'Channel', description: 'Subscription billing, no credit cap' },
];

const updateChannelOptions: { value: UpdateChannel; label: string; description: string }[] = [
  { value: 'stable', label: 'Stable', description: 'Production releases only' },
  { value: 'rc', label: 'Release Candidate', description: 'Test upcoming versions early' },
];

/** Put every field back to what the config says. */
function loadFromConfig(): void {
  const saved = config.value;
  localTheme.value = saved.theme;
  localSidebarLayout.value = saved.sidebarLayout;
  loadAutoArchive(saved.autoArchiveDays);
  localFontSize.value = saved.fontSize;
  localLineHeight.value = saved.lineHeight;
  localLogLevel.value = saved.logLevel;
  localEnableNotifications.value = saved.enableNotifications;
  localClaudeCodePrompt.value = saved.claudeCodePrompt;
  localCustomInstructions.value = saved.customInstructions;
  localCompletionNotifications.value = saved.completionNotifications;
  localAutoContinueAtUsageLimit.value = saved.autoContinueAtUsageLimit;
  localUsageLimitWaitDays.value = saved.usageLimitWaitDays;
  localUpdateChannel.value = saved.updateChannel;
  localExecutionMode.value = saved.executionMode;
  localSpeechEnabled.value = saved.speechEnabled;
  localSpeechModel.value = saved.speechModel;
  localSpeechLanguage.value = saved.speechLanguage;
  localSandboxDefault.value = saved.sandbox.enabledByDefault;
  localEditDefault.value = saved.sandbox.editWithoutAskingByDefault;
  localReadDefault.value = saved.sandbox.readAnywhereByDefault;
  sandboxDefaultOffWarning.value = null;
  localSandboxDomains.value = saved.sandbox.allowedDomains.join('\n');
  localSandboxWrite.value = saved.sandbox.allowWrite.join('\n');
}

// Sync with the store whenever the config changes
watch(() => config.value, loadFromConfig, { immediate: true });

// Refresh auth status when the dialog opens
watch(
  () => props.open,
  async (isOpen) => {
    if (isOpen) {
      await authFormRef.value?.refreshAuthStatus();
      authFormRef.value?.resetState();
    }
  }
);

// Read afresh at each opening: it is Claude Code's, and can change outside the app.
watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) void loadSessionRetention();
  },
  { immediate: true },
);

// The projects, read at each opening too: discussions are archived and restored in between.
watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) void mcpStore.loadProjects();
  },
  { immediate: true },
);

async function saveSettings() {
  // First, and alone if it fails: the dialog stays open on the reason.
  if (!(await saveSessionRetention())) return;
  // Save theme (also applies it), font size, and log level
  await settingsStore.setTheme(localTheme.value);
  await settingsStore.setSidebarLayout(localSidebarLayout.value);
  await settingsStore.setAutoArchiveDays(localAutoArchiveDays.value);
  await settingsStore.setFontSize(localFontSize.value);
  await settingsStore.setLineHeight(localLineHeight.value);
  await settingsStore.setLogLevel(localLogLevel.value);
  await settingsStore.setEnableNotifications(localEnableNotifications.value);
  await settingsStore.setClaudeCodePrompt(localClaudeCodePrompt.value);
  await settingsStore.setCustomInstructions(localCustomInstructions.value);
  await settingsStore.setCompletionNotifications(localCompletionNotifications.value);
  await settingsStore.setAutoContinueAtUsageLimit(localAutoContinueAtUsageLimit.value);
  await settingsStore.setUsageLimitWaitDays(localUsageLimitWaitDays.value);
  await settingsStore.setSandbox({
    enabledByDefault: localSandboxDefault.value,
    editWithoutAskingByDefault: localEditDefault.value,
    readAnywhereByDefault: localReadDefault.value,
    allowedDomains: sandboxListLines(localSandboxDomains.value),
    allowWrite: sandboxListLines(localSandboxWrite.value),
  });
  await settingsStore.setUpdateChannel(localUpdateChannel.value);
  const effectiveMode = config.value.authMethod === 'oauth' ? localExecutionMode.value : 'sdk';
  await settingsStore.setExecutionMode(effectiveMode);
  await settingsStore.setSpeechEnabled(localSpeechEnabled.value);
  await settingsStore.setSpeechModel(localSpeechModel.value);
  await settingsStore.setSpeechLanguage(localSpeechLanguage.value);
  // Only the model dictation uses stays on disk, none with it off; that
  // one is downloaded now, if it is not yet.
  const keep = whisperModelsToKeep({
    speechEnabled: localSpeechEnabled.value,
    speechModel: localSpeechModel.value,
    speechLanguage: localSpeechLanguage.value,
  });
  try {
    await window.electron.speech.removeModelsExcept(keep);
  } catch (error) {
    logger.warn('Could not delete the unused whisper models', { error });
  }
  if (keep[0] && speechAvailable.value && !downloadedModels.value.includes(keep[0])) prepareModelInUse(keep[0]);

  emit('close');
}

function cancel() {
  loadFromConfig();
  retentionError.value = null;
  if (sessionRetention.value && sessionRetention.value.status !== 'unreadable') {
    localRetentionDays.value = sessionRetention.value.days;
  }
  authFormRef.value?.resetState();
  emit('close');
}
</script>

<template>
  <Modal
    :open="open"
    title="Settings"
    size="3xl"
    resize-key="settings"
    :default-size="SETTINGS_DIALOG_SIZE"
    @close="cancel"
  >
    <!-- Two columns, each scrolling on its own: a long list of projects
         scrolls the list, never the page beside it. -->
    <div class="flex h-full min-h-0 gap-6">
      <div class="settings-nav w-44 shrink-0 flex flex-col min-h-0">
        <div
          role="tablist"
          aria-label="Settings"
          aria-orientation="vertical"
          class="settings-nav-list flex-1 min-h-0 overflow-y-auto flex flex-col gap-1"
          data-testid="settings-nav-list"
        >
          <div
            class="settings-nav-heading"
            aria-hidden="true"
          >
            General
          </div>
          <button
            v-for="entry in generalEntries"
            :id="entry.id"
            :key="entry.id"
            type="button"
            role="tab"
            :aria-selected="isSelected(entry)"
            :aria-controls="pageId(entry.tab)"
            :tabindex="isSelected(entry) ? 0 : -1"
            :class="entryClasses(entry)"
            @click="showEntry(entry)"
            @keydown="onTabKeydown"
          >
            {{ entry.label }}
          </button>

          <!-- Apart, under their own heading: settings of one project, not of the app. -->
          <div
            class="settings-nav-separator"
            aria-hidden="true"
          />
          <div
            class="settings-nav-heading"
            aria-hidden="true"
          >
            Projects
          </div>
          <button
            v-for="entry in projectEntries"
            :id="entry.id"
            :key="entry.id"
            type="button"
            role="tab"
            :aria-label="isCurrentProject(entry) ? `${entry.label} (current project)` : entry.label"
            :aria-selected="isSelected(entry)"
            :aria-controls="pageId('project')"
            :tabindex="isSelected(entry) ? 0 : -1"
            :title="entry.dir ?? undefined"
            :class="[entryClasses(entry), 'settings-project-entry flex items-start gap-2']"
            @click="showEntry(entry)"
            @keydown="onTabKeydown"
          >
            <Icon
              name="folder"
              size="sm"
              class="shrink-0 mt-0.5"
            />
            <!-- The name in full, wrapping rather than cut; the current one says so under it. -->
            <span class="min-w-0">
              <span class="settings-project-name">{{ entry.label }}</span>
              <span
                v-if="isCurrentProject(entry)"
                class="settings-project-current"
                aria-hidden="true"
              >Current project</span>
            </span>
          </button>
        </div>

        <!-- What most people never need to change, shown on demand. Applied at
             once: it shows settings rather than being one. Under the list,
             never scrolled away with it. -->
        <div class="settings-advanced-switch shrink-0 mt-3 pt-3 border-t border-surface-200 dark:border-surface-700 flex items-center gap-2 px-3">
          <span class="text-sm text-surface-600 dark:text-surface-400 whitespace-nowrap">Advanced</span>
          <!-- Hidden, still in force: how many, named on hover — one line. -->
          <span
            v-if="!advanced && changedAdvanced.length > 0"
            class="advanced-settings-changed px-1.5 rounded-full text-xs bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300"
            :title="`Changed from the default${changedAdvanced.length > 1 ? 's' : ''}, still in force: ${changedAdvanced.join(', ')}`"
            :aria-label="`${changedAdvanced.length} advanced setting${changedAdvanced.length > 1 ? 's' : ''} changed from the default${changedAdvanced.length > 1 ? 's' : ''}: ${changedAdvanced.join(', ')}`"
          >{{ changedAdvanced.length }}</span>
          <ToggleSwitch
            class="ml-auto"
            :model-value="advanced"
            label="Toggle advanced settings"
            data-testid="advanced-settings-toggle"
            @update:model-value="setAdvanced"
          />
        </div>
      </div>

      <div
        ref="pageScroller"
        class="flex-1 min-w-0 overflow-y-auto pr-1"
      >
        <!-- Account -->
        <div
          v-show="activeTab === 'account'"
          :id="pageId('account')"
          role="tabpanel"
          :aria-labelledby="tabId('account')"
          class="space-y-6"
        >
          <AuthForm
            ref="authFormRef"
            :show-title="true"
          />

          <!-- Usage limit -->
          <div>
            <label class="block text-sm font-medium text-surface-700 dark:text-surface-300 mb-2">
              Usage Limit
            </label>
            <div class="flex items-center justify-between gap-4 p-3 rounded-lg border border-surface-300 dark:border-surface-600">
              <div class="flex-1">
                <div class="text-sm font-medium text-surface-700 dark:text-surface-300">
                  Continue automatically at usage limit
                </div>
                <div class="text-xs text-surface-500 dark:text-surface-400 mt-1">
                  When a claude.ai usage limit stops a task, wait for the limit to reset and continue
                  it. When off, the wait is offered as a choice instead.
                </div>
              </div>
              <ToggleSwitch
                v-model="localAutoContinueAtUsageLimit"
                label="Toggle continuing automatically at usage limit"
              />
            </div>
            <div
              v-if="advanced"
              class="usage-limit-wait mt-3 p-3 rounded-lg border border-surface-300 dark:border-surface-600"
            >
              <label
                for="usage-limit-wait"
                class="block text-sm text-surface-700 dark:text-surface-300 mb-2"
              >
                Wait for a reset up to {{ daysLabel(localUsageLimitWaitDays) }} ahead
              </label>
              <input
                id="usage-limit-wait"
                v-model.number="usageLimitWaitIndex"
                type="range"
                min="0"
                :max="USAGE_LIMIT_WAIT_DAYS.length - 1"
                step="1"
                :aria-valuetext="daysLabel(localUsageLimitWaitDays)"
                class="w-full h-2 bg-surface-200 dark:bg-surface-700 rounded-lg appearance-none cursor-pointer"
              >
              <div class="flex justify-between text-xs text-surface-400 mt-1">
                <span>{{ daysLabel(USAGE_LIMIT_WAIT_DAYS[0]) }}</span>
                <span>{{ daysLabel(USAGE_LIMIT_WAIT_DAYS[USAGE_LIMIT_WAIT_DAYS.length - 1]) }}</span>
              </div>
              <div class="text-xs text-surface-500 dark:text-surface-400 mt-2">
                A limit resetting later is not waited for. Philibert has to be running when the limit
                resets: a continue that comes due while it is closed is not done, and you are told so
                at the next start.
                <span
                  v-if="longestUsageLimitWait < USAGE_LIMIT_WAIT_DAYS[USAGE_LIMIT_WAIT_DAYS.length - 1]"
                  class="usage-limit-wait-capped"
                >
                  No longer than discussions are kept out of the archive: {{ daysLabel(longestUsageLimitWait) }}.
                </span>
              </div>
            </div>
          </div>

          <!-- Execution Mode (OAuth/Pro/Max users only) -->
          <div
            v-if="advanced && isOAuthUser"
            class="settings-execution-mode"
          >
            <label class="block text-sm font-medium text-surface-700 dark:text-surface-300 mb-2">
              Execution Mode
            </label>
            <div class="flex gap-2">
              <button
                v-for="option in executionModeOptions"
                :key="option.value"
                :class="['flex-1 px-4 py-2 rounded-lg border text-sm font-medium transition-colors text-left', choiceClasses(localExecutionMode === option.value)]"
                @click="localExecutionMode = option.value"
              >
                <div class="font-medium">
                  {{ option.label }}
                </div>
                <div class="text-xs opacity-75">
                  {{ option.description }}
                </div>
              </button>
            </div>
            <div
              v-if="localExecutionMode === 'channel'"
              class="mt-2 p-3 rounded-lg bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 text-xs text-amber-800 dark:text-amber-200"
            >
              Channel mode uses your Pro/Max subscription for billing with no credit cap.
              Trade-offs: no real-time streaming (replies arrive complete), no mid-session model switching.
              Takes effect on the next new conversation.
            </div>
          </div>
        </div>

        <!-- Appearance -->
        <div
          v-show="activeTab === 'appearance'"
          :id="pageId('appearance')"
          role="tabpanel"
          :aria-labelledby="tabId('appearance')"
          class="space-y-6"
        >
          <div>
            <label class="block text-sm font-medium text-surface-700 dark:text-surface-300 mb-2">
              Theme
            </label>
            <div class="flex gap-2">
              <button
                v-for="option in ['light', 'dark', 'system'] as const"
                :key="option"
                :class="['flex-1 px-4 py-2 rounded-lg border text-sm font-medium capitalize transition-colors', choiceClasses(localTheme === option)]"
                @click="localTheme = option"
              >
                {{ option }}
              </button>
            </div>
          </div>

          <!-- Where the sidebars sit -->
          <div>
            <label
              id="sidebar-layout-label"
              class="block text-sm font-medium text-surface-700 dark:text-surface-300 mb-2"
            >
              Layout
            </label>
            <div
              class="flex gap-2"
              role="radiogroup"
              aria-labelledby="sidebar-layout-label"
            >
              <button
                v-for="option in sidebarLayoutOptions"
                :key="option.value"
                role="radio"
                :aria-checked="localSidebarLayout === option.value"
                :class="['flex-1 px-3 py-2 rounded-lg border text-sm transition-colors', choiceClasses(localSidebarLayout === option.value)]"
                @click="localSidebarLayout = option.value"
              >
                <span class="block font-mono text-xs mb-1">{{ option.sketch }}</span>
                <span class="block font-medium">{{ option.label }}</span>
              </button>
            </div>
          </div>

          <div>
            <label
              for="font-size"
              class="block text-sm font-medium text-surface-700 dark:text-surface-300 mb-2"
            >
              Font Size: {{ localFontSize }}px
            </label>
            <input
              id="font-size"
              v-model.number="localFontSize"
              type="range"
              min="12"
              max="20"
              step="1"
              class="w-full h-2 bg-surface-200 dark:bg-surface-700 rounded-lg appearance-none cursor-pointer"
            >
            <div class="flex justify-between text-xs text-surface-400 mt-1">
              <span>12px</span>
              <span>20px</span>
            </div>
          </div>

          <div>
            <label
              for="line-height"
              class="block text-sm font-medium text-surface-700 dark:text-surface-300 mb-2"
            >
              Line Spacing: {{ localLineHeight.toFixed(1) }}
            </label>
            <input
              id="line-height"
              v-model.number="localLineHeight"
              type="range"
              min="1.0"
              max="2.4"
              step="0.1"
              class="w-full h-2 bg-surface-200 dark:bg-surface-700 rounded-lg appearance-none cursor-pointer"
            >
            <div class="flex justify-between text-xs text-surface-400 mt-1">
              <span>Compact</span>
              <span>Spacious</span>
            </div>
          </div>
        </div>

        <!-- Discussions -->
        <div
          v-show="activeTab === 'discussions'"
          :id="pageId('discussions')"
          role="tabpanel"
          :aria-labelledby="tabId('discussions')"
          class="space-y-6"
        >
          <!-- What Claude is told before the first message -->
          <div v-if="advanced">
            <label class="block text-sm font-medium text-surface-700 dark:text-surface-300 mb-2">
              Instructions
            </label>
            <div class="p-3 rounded-lg border border-surface-300 dark:border-surface-600">
              <SystemPromptFields
                v-model:mode="localClaudeCodePrompt"
                v-model:instructions="localCustomInstructions"
                id-prefix="general-prompt"
                :mode-options="GENERAL_PROMPT_MODES"
                instructions-label="Instructions for every discussion"
                instructions-hint="Told to Claude after the system prompt, in every project. A project can add its own, in its settings."
              />
            </div>
          </div>

          <!-- What Claude may change: the sandbox, the edit mode, the folders and sites -->
          <div data-testid="sandbox-settings">
            <label class="block text-sm font-medium text-surface-700 dark:text-surface-300 mb-2">
              What Claude may change
            </label>
            <div class="p-3 rounded-lg border border-surface-300 dark:border-surface-600 space-y-4">
              <div class="flex items-center justify-between gap-4">
                <div class="flex-1">
                  <div class="text-sm font-medium text-surface-700 dark:text-surface-300">
                    Sandbox new discussions
                  </div>
                  <div class="text-xs text-surface-500 dark:text-surface-400 mt-1">
                    Claude's shell commands (Bash, PowerShell) can change files only in the discussion's folder and the
                    folders you allow, and reach only the sites you allow — asked for any other: the operating system
                    enforces it. Not sandboxed, a command can change any of your files.
                  </div>
                  <WindowsSandboxSetup v-if="isWindows" />
                  <div
                    v-else-if="isLinux"
                    class="text-xs text-surface-500 dark:text-surface-400 mt-1"
                  >
                    On Linux it needs bubblewrap and socat installed (for example: <code>sudo apt install bubblewrap socat</code>).
                  </div>
                </div>
                <ToggleSwitch
                  :model-value="localSandboxDefault && sandboxUsable"
                  :disabled="!sandboxUsable"
                  label="Toggle sandboxing new discussions"
                  data-testid="sandbox-default-toggle"
                  @update:model-value="setSandboxDefault"
                />
              </div>
              <div class="flex items-center justify-between gap-4">
                <div class="flex-1">
                  <div class="text-sm font-medium text-surface-700 dark:text-surface-300">
                    Edit without asking in new discussions
                  </div>
                  <div class="text-xs text-surface-500 dark:text-surface-400 mt-1">
                    Claude changes files in the discussion's folder and the folders below without asking first; commands
                    that move or delete files there (rm, mv, cp…) too. Outside them, it always asks first. Off, every
                    change asks.
                  </div>
                </div>
                <ToggleSwitch
                  v-model="localEditDefault"
                  label="Toggle editing without asking in new discussions"
                  data-testid="edit-default-toggle"
                />
              </div>
              <div class="flex items-center justify-between gap-4">
                <div class="flex-1">
                  <div class="text-sm font-medium text-surface-700 dark:text-surface-300">
                    Read anywhere without asking in new discussions
                  </div>
                  <div class="text-xs text-surface-500 dark:text-surface-400 mt-1">
                    Claude reads any file on this computer without asking first. Off, it reads the discussion's folder
                    and the folders below without asking, and asks for any other file.
                  </div>
                </div>
                <ToggleSwitch
                  v-model="localReadDefault"
                  label="Toggle reading anywhere without asking in new discussions"
                  data-testid="read-default-toggle"
                />
              </div>
              <p class="text-xs text-surface-500 dark:text-surface-400">
                Each discussion can change all three in its permissions menu (the shield).
              </p>
              <div
                v-if="sandboxDefaultOffWarning"
                role="alert"
                data-testid="sandbox-default-off-confirm"
              >
                <p class="text-xs text-red-600 dark:text-red-400">
                  {{ sandboxDefaultOffWarning }}
                </p>
                <div class="flex gap-2 mt-1.5">
                  <Button
                    size="sm"
                    variant="danger"
                    data-testid="sandbox-default-off"
                    @click="setSandboxDefault(false)"
                  >
                    Start them unsandboxed
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    data-testid="sandbox-default-keep"
                    @click="sandboxDefaultOffWarning = null"
                  >
                    Keep them sandboxed
                  </Button>
                </div>
              </div>
              <template v-if="advanced">
                <SandboxListFields
                  v-model:domains="localSandboxDomains"
                  v-model:write="localSandboxWrite"
                  id-prefix="sandbox"
                  whose="sandboxed commands"
                  folders-label="Folders Claude may change, besides the discussion's own"
                />
                <p class="text-xs text-surface-500 dark:text-surface-400">
                  For every project. A project can add its own sites and folders, for its discussions only, in its settings.
                </p>
              </template>
            </div>
          </div>

          <!-- Archiving inactive discussions -->
          <div>
            <label class="block text-sm font-medium text-surface-700 dark:text-surface-300 mb-2">
              Archive
            </label>
            <div class="p-3 rounded-lg border border-surface-300 dark:border-surface-600">
              <div class="flex items-center justify-between gap-4">
                <div class="flex-1">
                  <div class="text-sm font-medium text-surface-700 dark:text-surface-300">
                    Archive inactive discussions
                  </div>
                  <div class="text-xs text-surface-500 dark:text-surface-400 mt-1">
                    They move to Archived in the discussions list. Bring one back from there to write in it again.
                  </div>
                </div>
                <ToggleSwitch
                  v-model="autoArchiveOn"
                  label="Toggle archiving inactive discussions"
                />
              </div>
              <div
                v-if="autoArchiveOn && advanced"
                class="mt-4"
              >
                <label
                  for="auto-archive-after"
                  class="block text-sm text-surface-700 dark:text-surface-300 mb-2"
                >
                  After {{ daysLabel(lastArchiveAfter) }} without a message
                </label>
                <input
                  id="auto-archive-after"
                  v-model.number="archiveStopIndex"
                  type="range"
                  min="0"
                  :max="archiveStops.length - 1"
                  step="1"
                  :aria-valuetext="daysLabel(lastArchiveAfter)"
                  class="w-full h-2 bg-surface-200 dark:bg-surface-700 rounded-lg appearance-none cursor-pointer"
                >
                <div class="flex justify-between text-xs text-surface-400 mt-1">
                  <span>{{ daysLabel(archiveStops[0]) }}</span>
                  <span>{{ daysLabel(archiveStops[archiveStops.length - 1]) }}</span>
                </div>
              </div>

              <!-- How long Claude Code keeps sessions -->
              <div
                v-if="advanced"
                class="session-retention mt-4 pt-4 border-t border-surface-200 dark:border-surface-700"
              >
                <div class="text-sm font-medium text-surface-700 dark:text-surface-300">
                  Keep Claude's sessions
                </div>
                <div class="text-xs text-surface-500 dark:text-surface-400 mt-1">
                  Claude Code deletes a session after this long without use. A discussion whose session is gone
                  can't be continued: it is archived for good. This is Claude Code's own setting, so it also
                  applies to Claude Code in a terminal.
                </div>
                <p
                  v-if="sessionRetention?.status === 'unreadable'"
                  class="retention-unreadable mt-3 text-xs text-amber-700 dark:text-amber-300"
                >
                  Claude Code's settings file could not be read, so this can't be shown or changed here.
                </p>
                <div
                  v-else-if="sessionRetention"
                  class="mt-3"
                >
                  <label
                    for="session-retention"
                    class="block text-sm text-surface-700 dark:text-surface-300 mb-2"
                  >
                    For {{ daysLabel(localRetentionDays) }}{{ sessionRetention.status === 'default' && localRetentionDays === sessionRetention.days ? " (Claude Code's default)" : '' }}
                  </label>
                  <input
                    id="session-retention"
                    v-model.number="retentionStopIndex"
                    type="range"
                    min="0"
                    :max="retentionStops.length - 1"
                    step="1"
                    :aria-valuetext="daysLabel(localRetentionDays)"
                    class="w-full h-2 bg-surface-200 dark:bg-surface-700 rounded-lg appearance-none cursor-pointer"
                  >
                  <div class="flex justify-between text-xs text-surface-400 mt-1">
                    <span>{{ daysLabel(retentionStops[0]) }}</span>
                    <span>{{ daysLabel(retentionStops[retentionStops.length - 1]) }}</span>
                  </div>
                  <p
                    v-if="archiveOutlivesSessions"
                    class="archive-outlives-sessions mt-3 text-xs text-amber-700 dark:text-amber-300"
                  >
                    Discussions are archived after {{ daysLabel(localAutoArchiveDays) }}, when Claude Code has
                    deleted their session or is about to: they could not be brought back. Keep sessions longer,
                    or archive sooner.
                  </p>
                </div>
                <p
                  v-if="retentionError"
                  class="retention-error mt-3 text-xs text-red-600 dark:text-red-400"
                  role="alert"
                >
                  {{ retentionError }}
                </p>
              </div>
            </div>
          </div>

          <!-- Notifications -->
          <div>
            <label class="block text-sm font-medium text-surface-700 dark:text-surface-300 mb-2">
              System Notifications
            </label>
            <div class="flex items-center justify-between gap-4 p-3 rounded-lg border border-surface-300 dark:border-surface-600">
              <div class="flex-1">
                <div class="text-sm font-medium text-surface-700 dark:text-surface-300">
                  Desktop Notifications
                </div>
                <div class="text-xs text-surface-500 dark:text-surface-400 mt-1">
                  Show notifications when window is not focused
                </div>
              </div>
              <ToggleSwitch
                v-model="localEnableNotifications"
                label="Toggle desktop notifications"
              />
            </div>
            <div
              v-if="localEnableNotifications"
              class="flex gap-2 mt-2"
              role="radiogroup"
              aria-label="When to notify that Claude has finished"
            >
              <button
                v-for="option in completionNotificationOptions"
                :key="option.value"
                :class="['flex-1 px-4 py-2 rounded-lg border text-sm font-medium transition-colors text-left', choiceClasses(localCompletionNotifications === option.value)]"
                role="radio"
                :aria-checked="localCompletionNotifications === option.value"
                @click="localCompletionNotifications = option.value"
              >
                <div class="font-medium">
                  {{ option.label }}
                </div>
                <div class="text-xs opacity-75">
                  {{ option.description }}
                </div>
              </button>
            </div>
          </div>

          <!-- Dictation. Hidden entirely when this build has no whisper binary,
               rather than offered and failing on click. -->
          <div v-if="speechAvailable">
            <label class="block text-sm font-medium text-surface-700 dark:text-surface-300 mb-2">
              Dictation
            </label>
            <div class="flex items-center justify-between gap-4 mb-3">
              <div class="flex-1">
                <div class="text-sm text-surface-700 dark:text-surface-300">
                  Microphone input
                </div>
                <div class="text-xs text-surface-500 dark:text-surface-400">
                  Transcribed on this machine — the recording is never uploaded.
                  The first use downloads the model; turning dictation off or changing the model deletes it.
                  <span
                    v-if="modelDownload"
                    class="speech-downloading"
                  >Downloading the model: {{ formatModelSize(modelDownload.receivedBytes) }}{{ modelDownload.totalBytes ? ` of ${formatModelSize(modelDownload.totalBytes)}` : '' }}…</span>
                  <span
                    v-else-if="downloadedModelBytes > 0"
                    class="speech-downloaded"
                  >Downloaded now: {{ formatModelSize(downloadedModelBytes) }}.</span>
                  <span
                    v-if="modelDownloadError"
                    class="speech-download-error block text-red-600 dark:text-red-400"
                    role="alert"
                  >{{ modelDownloadError }}. Dictating will try again.</span>
                </div>
              </div>
              <ToggleSwitch
                :model-value="localSpeechEnabled"
                label="Toggle microphone input"
                @update:model-value="setSpeechEnabled"
              />
            </div>

            <template v-if="localSpeechEnabled">
              <label
                for="speech-language"
                class="block text-xs font-medium text-surface-600 dark:text-surface-400 mb-1"
              >
                Language you speak
              </label>
              <select
                id="speech-language"
                :value="localSpeechLanguage"
                class="input-base mb-3"
                @change="setSpeechLanguage(($event.target as HTMLSelectElement).value)"
              >
                <option
                  v-for="option in speechLanguageOptions"
                  :key="option.value"
                  :value="option.value"
                >
                  {{ option.label }}
                </option>
              </select>

              <!-- The model: picked for the language (whisperModelForLanguage) —
                   which one, only once the advanced settings are shown. -->
              <p
                v-if="!advanced"
                class="speech-model-hint text-xs text-surface-500 dark:text-surface-400"
              >
                Not accurate enough? Pick a larger model in the advanced settings.
              </p>
              <template v-else>
                <label class="block text-xs font-medium text-surface-600 dark:text-surface-400 mb-1">
                  Model
                </label>
                <!-- One size a column, on one line: the models that fit the language. -->
                <div class="grid grid-cols-3 gap-2">
                  <button
                    v-for="model in speechModels"
                    :key="model.id"
                    :class="['speech-model px-3 py-2 rounded-lg border text-sm font-medium transition-colors text-left', choiceClasses(localSpeechModel === model.id)]"
                    @click="localSpeechModel = model.id"
                  >
                    <div class="font-medium whitespace-nowrap">
                      {{ speechModelName(model.label) }}
                      <span class="text-xs font-normal opacity-75">· {{ formatModelSize(model.approxBytes) }}{{ downloadedModels.includes(model.id) ? ', downloaded' : '' }}</span>
                    </div>
                    <div class="text-xs opacity-75">
                      {{ model.description }}
                    </div>
                  </button>
                </div>
              </template>
            </template>
          </div>
        </div>

        <!-- The tools every project has -->
        <div
          v-show="activeTab === 'tools'"
          :id="pageId('tools')"
          role="tabpanel"
          :aria-labelledby="tabId('tools')"
        >
          <GlobalToolsPanel v-if="toolsOpened" />
        </div>

        <!-- One project's own settings -->
        <div
          v-show="activeTab === 'project'"
          :id="pageId('project')"
          role="tabpanel"
          :aria-labelledby="selectedEntry.id"
        >
          <ProjectSettingsPanel
            v-if="projectOpened"
            @open-global="showTab('tools')"
          />
        </div>

        <!-- About -->
        <div
          v-show="activeTab === 'about'"
          :id="pageId('about')"
          role="tabpanel"
          :aria-labelledby="tabId('about')"
        >
          <AboutSection :active="open && activeTab === 'about'" />
          <div
            v-if="advanced"
            class="settings-about-advanced mt-6 space-y-6"
          >
            <div>
              <label class="block text-sm font-medium text-surface-700 dark:text-surface-300 mb-2">
                Update Channel
              </label>
              <div class="flex gap-2">
                <button
                  v-for="option in updateChannelOptions"
                  :key="option.value"
                  :class="['flex-1 px-4 py-2 rounded-lg border text-sm font-medium transition-colors text-left', choiceClasses(localUpdateChannel === option.value)]"
                  @click="localUpdateChannel = option.value"
                >
                  <div class="font-medium">
                    {{ option.label }}
                  </div>
                  <div class="text-xs opacity-75">
                    {{ option.description }}
                  </div>
                </button>
              </div>
            </div>

            <div>
              <label class="block text-sm font-medium text-surface-700 dark:text-surface-300 mb-2">
                Log Level
              </label>
              <div class="grid grid-cols-2 gap-2">
                <button
                  v-for="option in logLevelOptions"
                  :key="option.value"
                  :class="['px-3 py-2 rounded-lg border text-sm font-medium transition-colors text-left', choiceClasses(localLogLevel === option.value)]"
                  @click="localLogLevel = option.value"
                >
                  <div class="font-medium">
                    {{ option.label }}
                  </div>
                  <div class="text-xs opacity-75">
                    {{ option.description }}
                  </div>
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <template #footer>
      <Button
        variant="ghost"
        @click="cancel"
      >
        Cancel
      </Button>
      <Button
        variant="primary"
        :loading="isSaving"
        @click="saveSettings"
      >
        Save Changes
      </Button>
    </template>
  </Modal>
</template>

<style scoped>
@reference "../../assets/styles/main.css";
.settings-nav-heading {
  @apply px-3 pt-1 pb-1 text-xs font-semibold uppercase tracking-wide text-surface-400 dark:text-surface-500;
}

/* The projects start apart: the line says what follows is not the app's. */
.settings-nav-separator {
  @apply my-3 mx-3 border-t border-surface-200 dark:border-surface-700;
}

.settings-project-name {
  @apply block [overflow-wrap:anywhere];
}

.settings-project-current {
  @apply block text-xs font-normal text-surface-500 dark:text-surface-400;
}
</style>

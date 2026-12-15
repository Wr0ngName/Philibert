<script setup lang="ts">
/**
 * The discussion's permissions menu, behind the shield in the header.
 *
 * At the top, how the discussion runs, each a switch: its sandbox — whether
 * its shell commands are confined to the folders Claude may change
 * (DiscussionSettings.sandboxed) — and its edit mode — whether Claude edits
 * there without asking (DiscussionSettings.editWithoutAsking) — and whether
 * it reads any file on the computer without asking
 * (DiscussionSettings.readAnywhere). The shield's colour says how far
 * changes go unasked at a glance (shieldState), and it pulses when that
 * changes: a read changes nothing, so reading anywhere is said by its own
 * switch's line, not by the colour.
 *
 * Below, the permissions in force, each in the approval card's sentence for
 * it (@shared/grant-label): the discussion's own (held in the main process)
 * and the project's (its `.claude/settings.local.json` and
 * `.claude/settings.json`). The discussion's and the local project's can be
 * taken back one by one; the shared file's (usually committed) are listed
 * read-only.
 */

import { folderItem, ruleItem } from '@shared/grant-label';
import { leavingSandboxWarning, SANDBOX_NOT_AVAILABLE_CAUTION, SANDBOXED_SHELL_SUMMARY, UNSANDBOXED_SHELL_SUMMARY } from '@shared/sandbox';
import { entryInForce, FILE_WRITE_TOOL_SET, SHELL_TOOLS } from '@shared/session-permissions';
import type { ProjectPermissionEntry, SessionPermissionEntry, ToolGrant } from '@shared/types';
import { ref, computed, onMounted, onUnmounted, watch } from 'vue';

import { useWindowsSandbox } from '../../composables/useWindowsSandbox';
import { useChatStore } from '../../stores/chat';
import { useConversationsStore } from '../../stores/conversations';
import { useMcpStore } from '../../stores/mcp';
import { useSettingsStore } from '../../stores/settings';
import { useUiStore } from '../../stores/ui';
import { formatTime } from '../../utils/date';
import { baseName } from '../../utils/path';
import { userMessage } from '../../utils/ipc-error';
import { logger } from '../../utils/logger';
import { projectEntryItem, projectEntrySourceLabel } from '../../utils/project-permissions';
import Button from './Button.vue';
import ToggleSwitch from './ToggleSwitch.vue';
import TransitionFade from './TransitionFade.vue';
import WindowsSandboxSetup from './WindowsSandboxSetup.vue';

/** Project settings files whose changes can alter the project permissions. */
const PROJECT_SETTINGS_FILE = /[\\/]\.claude[\\/]settings(\.local)?\.json$/;

const chatStore = useChatStore();

/**
 * A permissions change not applied to the discussion's session yet: what
 * runs there that applying it would stop. The previous permissions stay in
 * force until then (main: ClaudeCodeService.requestRestart).
 */
const pendingChange = computed((): string | null => chatStore.permissionsPending);

/** "Stop and apply now": ends the session, what runs in it too; the next message resumes it. */
async function applyNow(): Promise<void> {
  const id = conversationsStore.currentConversationId;
  if (!id) return;
  await window.electron.claude.applyPermissionsNow(id).catch((err: unknown) => {
    logger.error('Failed to apply the permissions change now', { error: err });
  });
}
const conversationsStore = useConversationsStore();
const settingsStore = useSettingsStore();
const mcpStore = useMcpStore();

const isOpen = ref(false);
const dropdownRef = ref<HTMLDivElement | null>(null);
const projectPermissions = ref<ProjectPermissionEntry[]>([]);

// Computed: current conversation's session permissions
const permissions = computed(() => chatStore.sessionPermissions);
const hasSessionPermissions = computed(() => chatStore.hasSessionPermissions);
const hasProjectPermissions = computed(() => projectPermissions.value.length > 0);
const permissionCount = computed(() => chatStore.sessionPermissionCount + projectPermissions.value.length);
const hasPermissions = computed(() => permissionCount.value > 0);

/** Whether a discussion is open whose sandbox can be set (with none, there is nothing to set it on). */
const hasDiscussion = computed(() => !!conversationsStore.currentConversationId);
const sandboxed = computed(() => conversationsStore.currentSettings.sandboxed);
/** Whether the sandbox can be used here; where it cannot, the switch stays off (useWindowsSandbox). */
const sandboxUsable = computed(() => useWindowsSandbox().usable());
/** Not usable, only for want of its one-time setup, which can be done from here. */
const sandboxSettable = computed(() => useWindowsSandbox().settable());

/** Leaving the sandbox, waiting for its confirming: what it would let through (leavingSandboxWarning). */
const leaveWarning = ref<string | null>(null);

/**
 * The shells allowed whole that a discussion out of the sandbox would run
 * unasked: this session's grants made outside the sandbox (one made inside
 * it is not in force out of it, see shellReach), and the rules saved for
 * the project or everywhere.
 */
async function wholeToolGrantsOutside(): Promise<ToolGrant[]> {
  const session = permissions.value.flatMap((p): ToolGrant[] =>
    p.kind === 'rule' && SHELL_TOOLS.has(p.toolName) && !p.ruleContent && !p.sandboxed ? [{ toolName: p.toolName, scope: 'session' }] : []);
  const workingDirectory = settingsStore.workingDirectory;
  // Any command: a saved rule for some commands is said by the card that saved it.
  const saved = (workingDirectory ? await window.electron.claude.getToolGrants(workingDirectory) : []).filter((g) => !g.ruleContent && SHELL_TOOLS.has(g.toolName));
  return [...session, ...saved];
}

/**
 * Run the discussion's shell commands in the sandbox or not, from its next
 * message on. Leaving it while a shell is allowed whole asks first: out of
 * it, those commands run unasked, anywhere.
 */
async function setSandboxed(value: boolean): Promise<void> {
  if (!value && leaveWarning.value === null) {
    try {
      leaveWarning.value = leavingSandboxWarning(await wholeToolGrantsOutside());
    } catch (err) {
      // Not knowing what is allowed, it is not left unasked either.
      logger.error('Failed to read the shell grants before leaving the sandbox', { error: err });
      leaveWarning.value = `Claude's allowed commands could not be read. ${UNSANDBOXED_SHELL_SUMMARY}`;
    }
    if (leaveWarning.value !== null) return;
  }
  leaveWarning.value = null;
  try {
    await conversationsStore.setCurrentSettings({ sandboxed: value });
  } catch (err) {
    logger.error('Failed to change the discussion sandbox', { error: err });
  }
}

/** Stay in the sandbox: the leaving is dropped. */
function stayInSandbox(): void {
  leaveWarning.value = null;
}

/** Whether the discussion edits without asking (DiscussionSettings.editWithoutAsking). */
const editWithoutAsking = computed(() => conversationsStore.currentSettings.editWithoutAsking);

/** The mode Claude Code last reported for the discussion's session, when it is one the switch has no position for. */
const otherMode = computed(() => {
  const id = conversationsStore.currentConversationId;
  const mode = id ? conversationsStore.reportedModes.get(id) : undefined;
  return mode && mode !== 'default' && mode !== 'acceptEdits' ? mode : null;
});

/** Edit without asking, or not: at once, in a running session too. */
async function setEditWithoutAsking(value: boolean): Promise<void> {
  try {
    await conversationsStore.setCurrentSettings({ editWithoutAsking: value });
  } catch (err) {
    logger.error('Failed to change the discussion edit mode', { error: err });
  }
}

/** Whether the discussion reads any file without asking (DiscussionSettings.readAnywhere). */
const readAnywhere = computed(() => conversationsStore.currentSettings.readAnywhere);

/** Read anywhere without asking, or not: at once, in a running session too. */
async function setReadAnywhere(value: boolean): Promise<void> {
  try {
    await conversationsStore.setCurrentSettings({ readAnywhere: value });
  } catch (err) {
    logger.error('Failed to change reading anywhere', { error: err });
  }
}

/**
 * The permissions saved everywhere that let something change without asking
 * — shell commands and file tools, in Claude Code's user settings
 * (ProjectPermissionService.changeGrants). The project's are its listed
 * permissions (projectPermissions). Read with them, and again each time the
 * menu opens.
 */
const savedChangeGrants = ref<ToolGrant[]>([]);

async function loadSavedChangeGrants(): Promise<void> {
  try {
    savedChangeGrants.value = (await window.electron.claude.getToolGrants(null)).filter((g) => g.scope === 'global');
  } catch (err) {
    logger.warn('Failed to read the saved permissions', { error: err });
  }
}

/** The rules in force for this discussion that let something change without asking, wherever they come from. */
const unaskedRules = computed((): Array<{ toolName: string }> => [
  ...permissions.value.flatMap((p) => (p.kind === 'rule' && entryInForce(p, sandboxed.value) ? [p] : [])),
  ...projectPermissions.value.flatMap((e) => (e.kind === 'rule' ? [{ toolName: e.toolName ?? e.value }] : [])),
  ...savedChangeGrants.value,
]);

/**
 * How far something can change without asking — the shield's colour:
 * - `anywhere` (red): a Bash or PowerShell command allowed without asking
 *   runs unsandboxed, so it can change any file;
 * - `folders` (amber): something changes without asking, but only in the
 *   folders Claude may change — editing without asking, a file tool
 *   allowed (its writes elsewhere ask: claude/allowedFolders), or a command
 *   allowed in the sandbox;
 * - `asks` (green): every change asks first, sandboxed or not.
 */
const shieldState = computed((): 'none' | 'anywhere' | 'folders' | 'asks' => {
  if (!hasDiscussion.value) return 'none';
  const shell = unaskedRules.value.some((r) => SHELL_TOOLS.has(r.toolName));
  if (shell && !sandboxed.value) return 'anywhere';
  const fileTool = unaskedRules.value.some((r) => FILE_WRITE_TOOL_SET.has(r.toolName));
  return shell || fileTool || editWithoutAsking.value ? 'folders' : 'asks';
});

const SHIELD_TONE = {
  none: '',
  anywhere: 'text-red-500 dark:text-red-400',
  folders: 'text-amber-500 dark:text-amber-400',
  asks: 'text-emerald-600 dark:text-emerald-400',
} as const;

/** What the colour says, on the shield and at the top of the menu. */
const SHIELD_TITLE = {
  none: '',
  anywhere: 'Some Bash/PowerShell commands run unasked, outside the sandbox',
  folders: 'Some changes happen unasked, only in the allowed folders',
  asks: 'Every change asks first',
} as const;

/** The shield pulses for a moment when its state changes (not with reduced motion: see the style). */
const pulsing = ref(false);
let pulseTimer: ReturnType<typeof setTimeout> | null = null;
watch(shieldState, (now, before) => {
  if (before === undefined || now === before || now === 'none') return;
  pulsing.value = false;
  if (pulseTimer) clearTimeout(pulseTimer);
  requestAnimationFrame(() => { pulsing.value = true; });
  pulseTimer = setTimeout(() => { pulsing.value = false; }, 900);
});

/** A permission of the discussion's, in the approval card's sentence for it. */
/** The project the project list belongs to, by its folder's name, for its heading. */
const projectName = computed((): string => baseName(settingsStore.workingDirectory));

function sessionItem(perm: SessionPermissionEntry): string {
  return perm.kind === 'rule' ? ruleItem(perm) : folderItem(perm.directory);
}

/**
 * How far a session grant reaches, as its badge says. Out of the sandbox, a
 * grant made inside it for a shell command — its rule, or the mode and
 * directories that came with it — is "inactive": not given to the session
 * (entryInForce). A shell rule otherwise reaches inside the sandbox while
 * the discussion runs in it ("sandboxed"), anywhere while it does not
 * ("not sandboxed"). Null for any other grant: the sandbox does not confine it.
 */
function shellReach(perm: SessionPermissionEntry): { label: string; title: string; tone: string } | null {
  if (!sandboxed.value && perm.sandboxed) {
    return {
      label: 'stopped',
      title: 'Allowed while the discussion was sandboxed: not in force out of the sandbox. What it allowed asks again.',
      tone: 'bg-surface-200 text-surface-600 dark:bg-surface-700 dark:text-surface-300',
    };
  }
  if (perm.kind !== 'rule' || !SHELL_TOOLS.has(perm.toolName)) return null;
  if (sandboxed.value) {
    return { label: 'sandboxed', title: SANDBOXED_SHELL_SUMMARY, tone: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300' };
  }
  return { label: 'not sandboxed', title: UNSANDBOXED_SHELL_SUMMARY, tone: 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-300' };
}

/** Settings → Project: this project's tools and what it allows without asking. */
function openProjectSettings(): void {
  isOpen.value = false;
  useUiStore().openProjectSettings();
}

/**
 * Revoke a permission
 */
async function revokePermission(permissionId: string): Promise<void> {
  const currentConvId = conversationsStore.currentConversationId;
  if (!currentConvId) return;
  try {
    await window.electron.claude.revokeSessionPermission(currentConvId, permissionId);
  } catch (err) {
    revokeFailed(err);
    logger.error('Failed to revoke session permission', { error: err });
  }
}

/** A removal that failed — or the putting back of one kept — said in the discussion's error toast as any failure there is. */
function revokeFailed(err: unknown): void {
  const conversationId = conversationsStore.currentConversationId;
  if (conversationId) chatStore.setError(conversationId, `The permission change failed: ${userMessage(err)}`);
}

/**
 * Remove a project entry from `.claude/settings.local.json`
 */
async function revokeProjectPermission(entry: ProjectPermissionEntry): Promise<void> {
  const workingDirectory = settingsStore.workingDirectory;
  if (!workingDirectory) return;
  try {
    projectPermissions.value = await window.electron.claude.revokeProjectPermission(
      workingDirectory,
      entry.kind,
      entry.value,
    );
  } catch (err) {
    revokeFailed(err);
    logger.error('Failed to revoke project permission', { error: err });
  }
}

/**
 * Re-read the project permissions of the current working directory
 */
async function loadProjectPermissions(): Promise<void> {
  const workingDirectory = settingsStore.workingDirectory;
  void loadSavedChangeGrants();
  if (!workingDirectory) {
    projectPermissions.value = [];
    return;
  }
  try {
    projectPermissions.value = await window.electron.claude.getProjectPermissions(workingDirectory);
  } catch (err) {
    logger.warn('Failed to load project permissions', { error: err });
  }
}

/**
 * Load permissions when conversation changes
 */
watch(
  () => conversationsStore.currentConversationId,
  async (newId) => {
    if (newId) {
      try {
        const perms = await window.electron.claude.getSessionPermissions(newId);
        chatStore.updateSessionPermissions(newId, perms);
      } catch (err) {
        logger.warn('Failed to load session permissions', { error: err });
      }
    }
  },
  { immediate: true }
);

watch(() => settingsStore.workingDirectory, loadProjectPermissions, { immediate: true });

function toggleDropdown(): void {
  isOpen.value = !isOpen.value;
  if (isOpen.value) {
    void loadProjectPermissions();
  }
}

function handleClickOutside(event: MouseEvent): void {
  if (dropdownRef.value && !dropdownRef.value.contains(event.target as Node)) {
    isOpen.value = false;
  }
}

// "Allow in project" is persisted by the CLI after the approval returns, and
// users edit these files by hand too, so follow the working-directory watcher.
let stopWatchingFiles: (() => void) | null = null;

onMounted(() => {
  document.addEventListener('click', handleClickOutside);
  stopWatchingFiles = window.electron.files.onChange((changes) => {
    if (changes.some((change) => PROJECT_SETTINGS_FILE.test(change.path))) {
      void loadProjectPermissions();
    }
  });
});

onUnmounted(() => {
  if (pulseTimer) clearTimeout(pulseTimer);
  document.removeEventListener('click', handleClickOutside);
  stopWatchingFiles?.();
  stopWatchingFiles = null;
});
</script>

<template>
  <div
    ref="dropdownRef"
    class="relative"
  >
    <!-- Shield button with badge -->
    <button
      class="btn-icon relative"
      :class="[{ 'bg-surface-200 dark:bg-surface-700': isOpen }, SHIELD_TONE[shieldState]]"
      :title="[pendingChange ? 'Changes not applied yet' : '', SHIELD_TITLE[shieldState], hasPermissions
        ? `${permissionCount} permission${permissionCount !== 1 ? 's' : ''} in force`
        : 'No permissions in force'].filter(Boolean).join(' — ')"
      :data-state="shieldState"
      data-testid="permissions-shield"
      @click.stop="toggleDropdown"
    >
      <svg
        :class="['w-5 h-5', { 'shield-pulse': pulsing }]"
        fill="none"
        stroke="currentColor"
        viewBox="0 0 24 24"
      >
        <path
          stroke-linecap="round"
          stroke-linejoin="round"
          stroke-width="2"
          d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z"
        />
      </svg>
      <!-- A change waiting to be applied to the session -->
      <span
        v-if="pendingChange"
        class="absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full bg-amber-500 ring-2 ring-white dark:ring-surface-800 animate-pulse"
        data-testid="permissions-pending-dot"
      />
      <!-- Badge showing count -->
      <span
        v-if="hasPermissions"
        class="absolute -top-1 -right-1 w-4 h-4 bg-blue-500 text-white text-[10px] font-bold rounded-full flex items-center justify-center"
      >
        {{ permissionCount > 9 ? '9+' : permissionCount }}
      </span>
    </button>

    <!-- Dropdown -->
    <TransitionFade type="scale">
      <div
        v-if="isOpen"
        class="absolute right-0 top-full mt-1 z-50 w-[27rem] max-w-[calc(100vw-1rem)] rounded-lg shadow-lg border border-surface-200 dark:border-surface-700 bg-white dark:bg-surface-800 py-1 overflow-hidden"
      >
        <!-- Header -->
        <div class="px-3 py-2 border-b border-surface-200 dark:border-surface-700">
          <h3 class="text-sm font-medium text-surface-800 dark:text-surface-200">
            Permissions
          </h3>
          <p
            v-if="shieldState !== 'none'"
            :class="['text-xs mt-0.5', SHIELD_TONE[shieldState]]"
            data-testid="shield-level"
          >
            {{ SHIELD_TITLE[shieldState] }}
          </p>
        </div>

        <!-- A change not applied yet: what it waits for, and applying it now -->
        <div
          v-if="pendingChange"
          class="px-3 py-2 border-b border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20 text-xs text-amber-800 dark:text-amber-300"
          role="status"
          data-testid="permissions-pending"
        >
          <p>
            Changes not applied yet: {{ pendingChange }}. Until it ends, the previous permissions stay in force.
          </p>
          <div class="flex justify-end mt-1.5">
            <Button
              variant="secondary"
              size="sm"
              data-testid="apply-permissions-now"
              @click="applyNow"
            >
              Stop and apply now
            </Button>
          </div>
        </div>

        <!-- The discussion's sandbox -->
        <div
          v-if="hasDiscussion"
          class="px-3 py-2 border-b border-surface-200 dark:border-surface-700"
          data-testid="sandbox-section"
        >
          <div class="flex items-center justify-between gap-2">
            <span class="text-sm font-medium text-surface-800 dark:text-surface-200">Sandbox Bash/PowerShell</span>
            <ToggleSwitch
              :model-value="sandboxed"
              :disabled="!sandboxUsable"
              label="Sandbox Bash/PowerShell"
              data-testid="sandbox-toggle"
              @update:model-value="setSandboxed"
            />
          </div>
          <!-- Not usable here: one line, what it means for the user, and the setup if that is all it lacks; why is in Settings. -->
          <template v-if="!sandboxUsable">
            <p
              class="text-xs mt-1 text-amber-700 dark:text-amber-300"
              data-testid="sandbox-summary"
            >
              <strong>{{ sandboxSettable ? 'Sandbox not set up.' : 'Sandbox not available.' }}</strong>
              {{ SANDBOX_NOT_AVAILABLE_CAUTION }}
            </p>
            <WindowsSandboxSetup
              v-if="sandboxSettable"
              compact
            />
          </template>
          <div
            v-else-if="leaveWarning"
            class="mt-1"
            role="alert"
            data-testid="sandbox-leave-confirm"
          >
            <p class="text-xs text-red-600 dark:text-red-400">
              {{ leaveWarning }}
            </p>
            <div class="flex gap-2 mt-1.5">
              <Button
                size="sm"
                variant="danger"
                data-testid="sandbox-leave"
                @click="setSandboxed(false)"
              >
                Leave the sandbox
              </Button>
              <Button
                size="sm"
                variant="secondary"
                data-testid="sandbox-stay"
                @click="stayInSandbox"
              >
                Stay sandboxed
              </Button>
            </div>
          </div>
          <template v-else>
            <p
              class="text-xs mt-1 text-surface-500 dark:text-surface-400"
              data-testid="sandbox-summary"
            >
              {{ sandboxed ? SANDBOXED_SHELL_SUMMARY : UNSANDBOXED_SHELL_SUMMARY }}
            </p>
            <p class="text-xs text-surface-400 dark:text-surface-500 mt-0.5">
              From the next message.
            </p>
          </template>
          <!-- Its edit mode, right by the sandbox -->
          <div class="flex items-center justify-between gap-2 mt-3">
            <span class="text-sm font-medium text-surface-800 dark:text-surface-200">Edit without asking</span>
            <ToggleSwitch
              :model-value="editWithoutAsking"
              label="Edit without asking"
              data-testid="edit-toggle"
              @update:model-value="setEditWithoutAsking"
            />
          </div>
          <p
            :class="['text-xs mt-1', editWithoutAsking ? 'text-amber-700 dark:text-amber-300' : 'text-surface-500 dark:text-surface-400']"
            data-testid="edit-summary"
          >
            {{ editWithoutAsking
              ? 'Edits, and rm/mv/cp, in the allowed folders: unasked.'
              : 'Every edit asks.' }}
          </p>
          <p
            v-if="otherMode"
            class="text-xs mt-1 text-surface-500 dark:text-surface-400"
            data-testid="edit-other-mode"
          >
            {{ otherMode === 'plan'
              ? 'Claude Code is planning: it changes nothing until you approve its plan.'
              : `Claude Code runs in its ${otherMode} mode.` }}
          </p>
          <!-- What it reads without asking, right under what it edits -->
          <div class="flex items-center justify-between gap-2 mt-3">
            <span class="text-sm font-medium text-surface-800 dark:text-surface-200">Read anywhere without asking</span>
            <ToggleSwitch
              :model-value="readAnywhere"
              label="Read anywhere without asking"
              data-testid="read-toggle"
              @update:model-value="setReadAnywhere"
            />
          </div>
          <p
            :class="['text-xs mt-1', readAnywhere ? 'text-amber-700 dark:text-amber-300' : 'text-surface-500 dark:text-surface-400']"
            data-testid="read-summary"
          >
            {{ readAnywhere
              ? 'Any file on this computer: read unasked.'
              : 'Reads outside the allowed folders ask.' }}
          </p>
        </div>

        <!-- Empty state -->
        <div
          v-if="!hasPermissions"
          class="px-3 py-4 text-sm text-surface-500 dark:text-surface-400 text-center"
        >
          <svg
            class="w-6 h-6 mx-auto mb-2 opacity-30"
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
          >
            <path
              stroke-linecap="round"
              stroke-linejoin="round"
              stroke-width="2"
              d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z"
            />
          </svg>
          <p>Nothing allowed beyond asking</p>
          <p class="text-xs mt-1">
            What you allow from an approval card's other ways to allow (Allow's arrow) is listed here
          </p>
        </div>

        <!-- Permission lists -->
        <div
          v-else
          class="max-h-[300px] overflow-y-auto"
        >
          <template v-if="hasSessionPermissions">
            <div
              data-testid="session-permissions-heading"
              class="px-3 py-1.5 text-xs font-semibold text-surface-800 dark:text-surface-100 bg-surface-100 dark:bg-surface-700/60 border-y border-surface-200 dark:border-surface-600"
            >
              Allowed in this discussion
            </div>
            <!-- A row's remove button floats over the end of its first line, on
                 hover or focus: no room is kept for it while it is hidden. -->
            <div
              v-for="perm in permissions"
              :key="perm.id"
              class="relative flex items-center gap-2 px-3 py-2 hover:bg-surface-50 dark:hover:bg-surface-700 group"
            >
              <div class="shrink-0">
                <span
                  class="inline-block w-2 h-2 rounded-full bg-blue-400"
                  title="Session scope"
                />
              </div>
              <div class="flex-1 min-w-0">
                <!-- The sentence takes the line; its chip stands at the end of it -->
                <div class="text-sm text-surface-800 dark:text-surface-200 flex items-start gap-1.5">
                  <span
                    class="flex-1 min-w-0"
                    data-testid="session-permission"
                  >{{ sessionItem(perm) }}</span>
                  <span
                    v-if="shellReach(perm)"
                    :class="['shrink-0 text-[10px] font-semibold px-1.5 py-0.5 rounded-sm', shellReach(perm)!.tone]"
                    :title="shellReach(perm)!.title"
                    data-testid="shell-reach"
                  >{{ shellReach(perm)!.label }}</span>
                </div>
                <div class="text-xs text-surface-400 dark:text-surface-500">
                  Allowed at {{ formatTime(perm.grantedAt) }}
                </div>
              </div>
              <button
                class="absolute right-2 top-1.5 p-1 rounded-sm bg-surface-50 dark:bg-surface-700 hover:bg-red-100 dark:hover:bg-red-900/30 text-surface-400 hover:text-red-500 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity"
                title="Revoke this permission"
                @click="revokePermission(perm.id)"
              >
                <svg
                  class="w-4 h-4"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                >
                  <path
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    stroke-width="2"
                    d="M6 18L18 6M6 6l12 12"
                  />
                </svg>
              </button>
            </div>
          </template>

          <template v-if="hasProjectPermissions">
            <div
              data-testid="project-permissions-heading"
              class="px-3 py-1.5 text-xs font-semibold text-surface-800 dark:text-surface-100 bg-surface-100 dark:bg-surface-700/60 border-y border-surface-200 dark:border-surface-600"
            >
              Allowed in project <span class="font-mono">{{ projectName }}</span>
            </div>
            <div
              v-for="entry in projectPermissions"
              :key="`${entry.source}:${entry.kind}:${entry.value}`"
              data-testid="project-permission"
              class="relative flex items-center gap-2 px-3 py-2 hover:bg-surface-50 dark:hover:bg-surface-700 group"
            >
              <div class="shrink-0">
                <span
                  class="inline-block w-2 h-2 rounded-full bg-yellow-400"
                  title="Project scope"
                />
              </div>
              <div class="flex-1 min-w-0">
                <div class="text-sm text-surface-800 dark:text-surface-200">
                  {{ projectEntryItem(entry) }}
                </div>
                <div class="text-xs text-surface-400 dark:text-surface-500 truncate">
                  {{ projectEntrySourceLabel(entry) }}
                </div>
              </div>
              <button
                v-if="entry.source === 'local'"
                data-testid="revoke-project-permission"
                class="absolute right-2 top-1.5 p-1 rounded-sm bg-surface-50 dark:bg-surface-700 hover:bg-red-100 dark:hover:bg-red-900/30 text-surface-400 hover:text-red-500 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity"
                title="Remove from .claude/settings.local.json"
                @click="revokeProjectPermission(entry)"
              >
                <svg
                  class="w-4 h-4"
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                >
                  <path
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    stroke-width="2"
                    d="M6 18L18 6M6 6l12 12"
                  />
                </svg>
              </button>
            </div>
          </template>
        </div>

        <!-- Everything this project has of its own, in one place: not for one Settings does not list. -->
        <button
          v-if="mcpStore.currentProjectListed"
          type="button"
          data-testid="open-project-settings"
          class="w-full px-3 py-2 border-t border-surface-200 dark:border-surface-700 text-left text-xs text-primary-600 dark:text-primary-400 hover:bg-surface-50 dark:hover:bg-surface-700"
          @click="openProjectSettings"
        >
          Open Project settings
        </button>
      </div>
    </TransitionFade>
  </div>
</template>

<style scoped>
/* The shield's pulse when the discussion's sandbox or edit mode changes. */
.shield-pulse {
  animation: shield-pulse 0.9s ease-out;
}

@keyframes shield-pulse {
  0% { transform: scale(1); filter: drop-shadow(0 0 0 currentColor); }
  35% { transform: scale(1.3); filter: drop-shadow(0 0 6px currentColor); }
  100% { transform: scale(1); filter: drop-shadow(0 0 0 currentColor); }
}

@media (prefers-reduced-motion: reduce) {
  .shield-pulse {
    animation: none;
  }
}
</style>

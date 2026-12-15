<script setup lang="ts">
/**
 * An approval card: what Claude wants to do, and its answers — Allow (this
 * once), Deny with an optional reason told to Claude, and the other ways to allow, in a menu from Allow's arrow:
 * each a sentence saying exactly what it allows and how far (PermissionScopeOption.label, written in the main
 * process from what the option grants). A broad option asks to be confirmed
 * where it reaches discussions not sandboxed, saying what is at risk.
 *
 * On a file tool's ask, "edit without asking" switches the discussion's own
 * setting — the switch in its permissions menu — before allowing the write
 * once; adding a folder for the project puts it in the project's list of
 * folders Claude may change, where it can be seen and taken out.
 */

import { computed, onMounted, onUnmounted, ref, watch } from 'vue';

import { SANDBOXED_SHELL_SUMMARY, sandboxedWholeShellWarning, UNSANDBOXED_SHELL_SUMMARY, unsandboxedWholeShellWarning } from '@shared/sandbox';
import type { PendingAction, FileEditDetails, BashCommandDetails, GenericToolDetails, PermissionOptionVariant, PermissionScope, PermissionScopeOption, PermissionContext } from '@shared/types';
import type { IconName } from '../shared/Icon.vue';

import { useConversationsStore } from '../../stores/conversations';
import { useSettingsStore } from '../../stores/settings';
import { logger } from '../../utils/logger';
import Button from '../shared/Button.vue';
import ContextMenu, { type ContextMenuItem } from '../shared/ContextMenu.vue';
import Icon from '../shared/Icon.vue';
import Modal from '../shared/Modal.vue';

interface Props {
  /** The pending action requiring user approval */
  action: PendingAction;
}

const props = defineProps<Props>();

const emit = defineEmits<{
  (e: 'approve', actionId: string, alwaysAllow?: boolean, chosenScope?: PermissionScope, chosenVariant?: PermissionOptionVariant): void;
  (e: 'reject', actionId: string, reason?: string): void;
}>();

/**
 * Why the user denies, typed beside Deny: Claude is told it with the
 * refusal, and goes on from it. Not offered on an ask answered by allow or
 * deny alone (PendingAction.verdictOnly), which would drop it.
 */
const reason = ref('');
const reasonRef = ref<HTMLInputElement | null>(null);

function deny() {
  const said = props.action.verdictOnly ? '' : reason.value.trim();
  if (said) emit('reject', props.action.id, said);
  else emit('reject', props.action.id);
}

const conversations = useConversationsStore();
const settings = useSettingsStore();

// For focus management
const cardRef = ref<HTMLElement | null>(null);

/**
 * The options besides allowing once. "Edit without asking" is left out
 * where the discussion edits without asking already.
 */
const moreOptions = computed((): PermissionScopeOption[] => {
  if (props.action.onceOnly) return [];
  const editing = conversations.currentSettings.editWithoutAsking;
  return (props.action.permissionInfo?.scopeOptions ?? []).filter((o) => !(o.variant === 'edit-mode' && editing));
});

/**
 * The menu of the other ways to allow, opened from Allow's arrow: where it
 * stands (above the buttons, over the window — the card's own box is too
 * short to hold it), or null while closed.
 */
const optionsMenu = ref<{ x: number; y: number } | null>(null);
const allowGroupRef = ref<HTMLElement | null>(null);

function toggleOptionsMenu(): void {
  const rect = allowGroupRef.value?.getBoundingClientRect();
  optionsMenu.value = optionsMenu.value || !rect ? null : { x: rect.left, y: rect.top };
}

/** Each option, as the menu lists it: one sentence saying what it allows, and how far. */
const optionItems = computed((): ContextMenuItem[] =>
  moreOptions.value.map((option) => ({ label: option.label, onSelect: () => choose(option) })));

/**
 * What a broad grant lets through, for its second click: every host
 * (allNetworkGrant), or a shell tool whole from a discussion running
 * unsandboxed — for this session, or saved for the project or everywhere.
 * Null when the option needs no confirming here: a narrow one (this
 * command), a tool that is not a shell, or a shell allowed from inside the
 * sandbox, where its commands still reach only the sandbox — saved for the
 * project or everywhere, that one is looked at further (savedFromSandbox);
 * leaving the sandbox with it allowed asks too (SessionPermissionsDropdown,
 * leavingSandboxWarning).
 */
function broadGrant(option: PermissionScopeOption): string | null {
  if (option.variant === 'all-network') return allNetworkGrant(option);
  const shell = props.action.shell;
  if (!shell || shell.sandboxed || option.variant) return null;
  return unsandboxedWholeShellWarning({ toolName: props.action.toolName, scope: option.scope });
}

/**
 * What allowing every host lets through, on a sandboxed command's network
 * ask: commands and web fetches reaching any site, unasked — for this
 * discussion, or saved for every discussion of the project.
 */
function allNetworkGrant(option: PermissionScopeOption): string {
  const where = option.scope === 'session'
    ? 'in this discussion'
    : 'in every discussion of this project — saved, not only for this discussion';
  return `This lets commands and web fetches reach any site on the internet without asking, ${where}. Files stay as sandboxed as before.`;
}

/**
 * What a shell allowed whole from inside the sandbox and saved, for the
 * project or everywhere, lets through: the discussions it reaches that run
 * unsandboxed — any now, and new ones where they start so
 * (sandboxedWholeShellWarning). Null where none does.
 */
async function savedFromSandbox(option: PermissionScopeOption): Promise<string | null> {
  const grant = { toolName: props.action.toolName, scope: option.scope };
  try {
    const unsandboxed = await conversations.unsandboxedDiscussionCount(option.scope === 'project' ? settings.workingDirectory : null);
    return sandboxedWholeShellWarning(grant, unsandboxed, !settings.sandbox.enabledByDefault);
  } catch (err) {
    // Not knowing which run unsandboxed, it is not saved unasked either.
    logger.error('Failed to read which discussions run unsandboxed', { error: err });
    return `Claude will run any ${grant.toolName} command without asking in ${option.scope === 'project' ? 'every discussion of this project' : 'every discussion'}, and which of them are not sandboxed could not be read: there, a command can change or delete any of your files, anywhere on this computer.`;
  }
}

/** Whether an option is a shell allowed whole from inside the sandbox and saved: see savedFromSandbox. */
function isSavedFromSandbox(option: PermissionScopeOption): boolean {
  return !!props.action.shell?.sandboxed && !option.variant && option.scope !== 'session';
}

/**
 * The option waiting for a second click, with what it lets through. A click
 * made while savedFromSandbox looks is a first click too: it was made before
 * any warning was shown.
 */
const confirming = ref<{ option: PermissionScopeOption; warning: string } | null>(null);

/** Allow this once. */
function allowOnce(): void {
  emit('approve', props.action.id, false);
}

/**
 * Allow by one of the options. One that grants broadly — a whole shell,
 * every host — asks to be confirmed first (broadGrant, savedFromSandbox).
 * "Edit without asking" switches the discussion's setting, then allows this
 * once; a folder for the project goes in the project's list first.
 */
async function choose(option: PermissionScopeOption): Promise<void> {
  if (option.variant === 'edit-mode') {
    await conversations.setCurrentSettings({ editWithoutAsking: true });
    allowOnce();
    return;
  }
  if (option.variant === 'folder' && option.scope === 'project') {
    const folder = settings.workingDirectory;
    const own = settings.config.projectSandboxes[folder] ?? { allowedDomains: [], allowWrite: [] };
    await settings.setProjectSandbox(folder, { ...own, allowWrite: [...new Set([...own.allowWrite, ...(option.folders ?? [])])] });
    // And for this discussion now: the project's list reaches its session from its next start.
    emit('approve', props.action.id, true, 'session', 'folder');
    return;
  }
  if (confirming.value?.option !== option) {
    let warning = broadGrant(option);
    if (warning === null && isSavedFromSandbox(option)) warning = await savedFromSandbox(option);
    if (warning) {
      confirming.value = { option, warning };
      return;
    }
  }
  confirming.value = null;
  emit('approve', props.action.id, true, option.scope, option.variant);
}

/**
 * Enter allows once, Escape denies — while the card has the focus. In the
 * reason field, Enter denies with the reason: what is being typed there is
 * a refusal, never an Allow.
 */
function handleKeydown(event: KeyboardEvent) {
  if (!cardRef.value?.contains(document.activeElement) && document.activeElement !== cardRef.value) return;
  // The options menu or the confirming dialog has the keys while open (the
  // menu closing on Escape has handled it first), and a focused button its
  // own Enter: Deny focused is not Allow.
  if (event.defaultPrevented || optionsMenu.value || confirming.value || timedOut.value) return;
  if (document.activeElement instanceof HTMLButtonElement) return;
  // An input method's Enter picks its candidate: it answers nothing.
  if (event.isComposing) return;
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    if (document.activeElement === reasonRef.value) deny();
    else allowOnce();
  } else if (event.key === 'Escape') {
    event.preventDefault();
    deny();
  }
}

/**
 * How long a network ask has been waiting, counted in the card's corner: the
 * command behind it gives up after its own timeout, which nobody can tell
 * beforehand. Once no command is left waiting (the main process's
 * RunningCommands) the ask is `expired`: the corner says "Timed out", the
 * answers go, and the card closes by itself shortly after (useClaudeChat).
 */
const now = ref(Date.now());
let ticking: ReturnType<typeof setInterval> | undefined;
const timedOut = computed((): boolean => props.action.status === 'expired');
const waitedFor = computed((): string => {
  const seconds = Math.max(0, Math.floor((now.value - props.action.timestamp) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
});
watch(timedOut, (expired) => {
  if (!expired) return;
  clearInterval(ticking);
  optionsMenu.value = null;
  confirming.value = null;
});

onMounted(() => {
  document.addEventListener('keydown', handleKeydown);
  // Focus the card when it appears, for keyboard accessibility — unless the
  // user is answering another card: taken from its reason field mid-typing,
  // their Enter would allow this one.
  if (!document.activeElement?.closest('.action-card')) cardRef.value?.focus();
  if (props.action.networkHost) ticking = setInterval(() => { now.value = Date.now(); }, 1000);
});

onUnmounted(() => {
  document.removeEventListener('keydown', handleKeydown);
  clearInterval(ticking);
});

const isFileAction = computed(() =>
  ['file-edit', 'file-create', 'file-delete'].includes(props.action.type)
);

const isBashAction = computed(() => props.action.type === 'bash-command');
const isGenericToolAction = computed(() => props.action.type === 'generic-tool');

const fileDetails = computed(() => {
  if (isFileAction.value) {
    return props.action.details as FileEditDetails;
  }
  return null;
});

const bashDetails = computed(() => {
  if (isBashAction.value) {
    return props.action.details as BashCommandDetails;
  }
  return null;
});

const genericToolDetails = computed((): GenericToolDetails | null => {
  if (isGenericToolAction.value) {
    return props.action.details as GenericToolDetails;
  }
  return null;
});

const showRawInput = ref(false);

const rawInputJson = computed(() => {
  const details = genericToolDetails.value;
  if (!details) return '';
  try {
    return JSON.stringify(details.rawInput, null, 2);
  } catch {
    return '[unserializable]';
  }
});

const actionIcon = computed((): IconName => {
  switch (props.action.type) {
    case 'file-edit':
      return 'edit';
    case 'file-create':
      return 'document';
    case 'file-delete':
      return 'trash';
    case 'bash-command':
      return 'terminal';
    case 'generic-tool':
      return 'terminal';
    default:
      return 'info';
  }
});

const actionColor = computed(() => {
  switch (props.action.type) {
    case 'file-delete':
      return 'text-red-500';
    case 'bash-command':
    case 'generic-tool':
      return 'text-yellow-500';
    default:
      return 'text-blue-500';
  }
});

/** Permission context from SDK (blockedPath, decisionReason) */
const permissionContext = computed((): PermissionContext | undefined => {
  return props.action.permissionContext;
});

/** Whether we have permission context to display */
const hasPermissionContext = computed(() => {
  return permissionContext.value?.blockedPath || permissionContext.value?.decisionReason;
});

/**
 * Friendlier rewrite of common SDK decisionReason text.
 *
 * The SDK's auto-classifier reports `Command contains malformed syntax that
 * cannot be parsed: Command too long for parsing (X bytes). Maximum supported
 * length is Y bytes.` when a Bash/PowerShell command exceeds the parser's
 * size cap. That phrasing reads as "Claude is asking to run malformed code"
 * — but the command itself is fine; the *classifier* just bailed out. Reword
 * to make the actual situation clear.
 */
const displayedDecisionReason = computed((): string => {
  const raw = permissionContext.value?.decisionReason ?? '';
  const tooLongMatch = raw.match(/Command too long for parsing \((\d+)\s*bytes?\)\.\s*Maximum supported length is (\d+)\s*bytes?/i);
  if (tooLongMatch) {
    const [, actual, limit] = tooLongMatch;
    return `Auto-approval skipped: command is ${actual} bytes (SDK classifier limit ${limit}). Review and approve manually.`;
  }
  return raw;
});

/**
 * The inputDescription is already woven into the card title (e.g.
 * `PowerShell: Re-run parse...`), so we don't show it a second time as a
 * subtitle. We only render it separately if it's somehow missing from the
 * title (e.g. very long descriptions that got truncated with `…`).
 */
const showInputDescription = computed((): boolean => {
  const details = genericToolDetails.value;
  if (!details?.inputDescription) return false;
  return !props.action.description.includes(details.inputDescription.slice(0, 40));
});

</script>

<template>
  <div
    ref="cardRef"
    class="action-card animate-slide-up outline-hidden focus:ring-2 focus:ring-primary-500 focus:ring-offset-2 dark:focus:ring-offset-surface-800"
    role="alertdialog"
    :aria-labelledby="`action-title-${action.id}`"
    :aria-describedby="`action-desc-${action.id}`"
    tabindex="0"
  >
    <!-- Header -->
    <div class="flex items-start gap-3 mb-3">
      <div
        :class="['shrink-0 w-8 h-8 rounded-full flex items-center justify-center bg-yellow-100 dark:bg-yellow-900/30', actionColor]"
        aria-hidden="true"
      >
        <Icon
          :name="actionIcon"
          size="sm"
          aria-hidden="true"
        />
      </div>
      <div class="flex-1">
        <h4
          :id="`action-title-${action.id}`"
          class="font-medium text-surface-900 dark:text-surface-100"
        >
          {{ action.description }}
        </h4>
        <p
          :id="`action-desc-${action.id}`"
          class="sr-only"
        >
          Enter allows it once, Escape denies it.
        </p>
      </div>
      <!-- A network ask: how long it has waited, then that it timed out -->
      <span
        v-if="action.networkHost"
        :class="['shrink-0 text-xs font-medium tabular-nums', timedOut
          ? 'text-surface-500 dark:text-surface-400'
          : 'text-amber-700 dark:text-amber-300']"
        role="timer"
        data-testid="network-timer"
      >{{ timedOut ? 'Timed out' : waitedFor }}</span>
    </div>

    <!-- How a shell command runs: in the sandbox, or anywhere -->
    <div
      v-if="action.shell"
      :class="['rounded-lg p-2.5 mb-2 text-xs border', action.shell.sandboxed
        ? 'bg-emerald-50 dark:bg-emerald-900/20 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-300'
        : 'bg-red-50 dark:bg-red-900/20 border-red-200 dark:border-red-800 text-red-800 dark:text-red-300']"
      data-testid="shell-sandbox-banner"
    >
      <div>{{ action.shell.sandboxed ? SANDBOXED_SHELL_SUMMARY : UNSANDBOXED_SHELL_SUMMARY }}</div>
      <div
        v-if="action.shell.escapeRefused"
        class="mt-1"
        data-testid="shell-escape-refused"
      >
        Claude asked to run this outside the sandbox. This discussion does not allow that, so it runs inside.
        To let commands out, turn the sandbox off for this discussion in its permissions menu (the shield).
      </div>
    </div>

    <!-- A sandboxed command asking for a host -->
    <div
      v-if="action.networkHost"
      class="rounded-lg p-2.5 mb-2 text-xs border bg-amber-50 dark:bg-amber-900/20 border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300"
      data-testid="network-host-banner"
    >
      <template v-if="timedOut">
        No answer before the command that asked had finished, so <span class="font-mono">{{ action.networkHost }}</span> was not allowed.
        A command that tries again will ask again.
      </template>
      <template v-else>
        A running command wants to connect to <span class="font-mono">{{ action.networkHost }}</span>.
      </template>
    </div>

    <!-- Permission context (why this was triggered) -->
    <div
      v-if="hasPermissionContext"
      class="bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded-lg p-2.5 mb-2 text-xs"
    >
      <div
        v-if="displayedDecisionReason"
        class="text-amber-800 dark:text-amber-300"
      >
        {{ displayedDecisionReason }}
      </div>
      <div
        v-if="permissionContext?.blockedPath"
        class="text-amber-700 dark:text-amber-400 mt-1 font-mono truncate"
      >
        Blocked path: {{ permissionContext.blockedPath }}
      </div>
    </div>

    <!-- Details -->
    <div class="bg-surface-50 dark:bg-surface-900 rounded-lg p-3 mb-2">
      <!-- File details -->
      <template v-if="fileDetails">
        <div class="flex items-center gap-2 text-sm text-surface-600 dark:text-surface-400 mb-2">
          <Icon
            name="document"
            size="sm"
          />
          <span class="font-mono text-xs truncate">{{ fileDetails.filePath }}</span>
        </div>
        <div
          v-if="fileDetails.diff"
          class="code-block text-xs max-h-40 overflow-y-auto"
        >
          <pre>{{ fileDetails.diff }}</pre>
        </div>
      </template>

      <!-- Bash command details -->
      <template v-if="bashDetails">
        <div class="code-block text-xs font-mono whitespace-pre-wrap">
          {{ bashDetails.command }}
        </div>
        <div
          v-if="bashDetails.workingDirectory"
          class="text-xs text-surface-500 dark:text-surface-400 mt-2"
        >
          Working directory: {{ bashDetails.workingDirectory }}
        </div>
      </template>

      <!-- Generic tool details (MCP tools, Task, WebFetch, …) -->
      <template v-if="genericToolDetails">
        <div
          v-if="genericToolDetails.truncated"
          class="text-[11px] text-amber-700 dark:text-amber-300 mb-2"
        >
          Input was truncated by the channel preview limit.
        </div>

        <div
          v-if="showInputDescription"
          class="text-sm text-surface-700 dark:text-surface-200 mb-2 italic"
        >
          {{ genericToolDetails.inputDescription }}
        </div>

        <div
          v-if="genericToolDetails.primaryText"
          class="mb-2"
        >
          <div class="text-[11px] uppercase tracking-wider text-surface-500 dark:text-surface-400 mb-1">
            {{ genericToolDetails.primaryText.label }}
          </div>
          <pre class="code-block text-xs font-mono whitespace-pre-wrap max-h-60 overflow-auto">{{ genericToolDetails.primaryText.content }}</pre>
        </div>

        <div
          v-if="genericToolDetails.secondaryFields.length > 0"
          class="space-y-1.5"
        >
          <div
            v-for="field in genericToolDetails.secondaryFields"
            :key="field.label"
            class="text-xs"
          >
            <span class="text-surface-500 dark:text-surface-400 font-medium">{{ field.label }}:</span>
            <pre
              v-if="field.multiline"
              class="code-block font-mono whitespace-pre-wrap mt-1 max-h-40 overflow-auto"
            >{{ field.value }}</pre>
            <span
              v-else
              class="font-mono ml-1 break-all text-surface-700 dark:text-surface-200"
            >{{ field.value }}</span>
          </div>
        </div>

        <div
          v-if="genericToolDetails.jsonFields.length > 0"
          class="space-y-1.5 mt-2"
        >
          <div
            v-for="field in genericToolDetails.jsonFields"
            :key="field.label"
            class="text-xs"
          >
            <span class="text-surface-500 dark:text-surface-400 font-medium">{{ field.label }}:</span>
            <pre class="code-block font-mono whitespace-pre-wrap mt-1 max-h-40 overflow-auto">{{ field.json }}</pre>
          </div>
        </div>

        <button
          type="button"
          class="mt-2 text-[11px] text-surface-500 dark:text-surface-400 hover:text-surface-700 dark:hover:text-surface-200 underline"
          @click="showRawInput = !showRawInput"
        >
          {{ showRawInput ? 'Hide raw input' : 'Show raw input' }}
        </button>
        <pre
          v-if="showRawInput"
          class="code-block font-mono text-[11px] whitespace-pre-wrap mt-1 max-h-60 overflow-auto"
        >{{ rawInputJson }}</pre>
      </template>
    </div>

    <!-- The answers: this once, not, or one of the options below — none once timed out -->
    <div
      v-if="!timedOut"
      class="flex gap-2 justify-end items-center flex-wrap"
    >
      <input
        v-if="!action.verdictOnly"
        ref="reasonRef"
        v-model="reason"
        type="text"
        class="input-base flex-1 min-w-40 text-xs py-1!"
        placeholder="Reason to deny (optional)"
        aria-label="Reason to deny, told to Claude"
        data-testid="action-deny-reason"
      >
      <Button
        variant="secondary"
        size="sm"
        data-testid="action-deny"
        @click="deny"
      >
        Deny
      </Button>
      <!-- Allow this once; its arrow opens the other ways to allow -->
      <div
        ref="allowGroupRef"
        class="inline-flex"
      >
        <Button
          variant="success"
          size="sm"
          :class="moreOptions.length > 0 ? 'rounded-r-none!' : ''"
          data-testid="action-allow"
          @click="allowOnce"
        >
          Allow
        </Button>
        <Button
          v-if="moreOptions.length > 0"
          variant="success"
          size="sm"
          class="rounded-l-none! px-2! border-l border-green-700/60"
          aria-label="Other ways to allow"
          aria-haspopup="menu"
          :aria-expanded="optionsMenu !== null"
          data-testid="action-more"
          @click="toggleOptionsMenu"
        >
          <Icon
            name="chevron-down"
            size="xs"
          />
        </Button>
      </div>
    </div>
    <ContextMenu
      :open="optionsMenu !== null"
      :x="optionsMenu?.x ?? 0"
      :y="optionsMenu?.y ?? 0"
      :items="optionItems"
      above
      wrap
      @close="optionsMenu = null"
    />
    <!-- A broad option, waiting for a second click: in a dialog of its own,
         over the window, not squeezed into the card -->
    <Modal
      :open="confirming !== null"
      title="Allow this?"
      size="md"
      @close="confirming = null"
    >
      <div
        v-if="confirming"
        class="space-y-3 text-sm"
        role="alert"
        data-testid="broad-grant-confirm"
      >
        <p class="font-medium text-surface-900 dark:text-surface-100">
          {{ confirming.option.label }}
        </p>
        <p class="text-red-800 dark:text-red-300">
          {{ confirming.warning }}
        </p>
      </div>
      <template #footer>
        <div class="flex gap-2 justify-end">
          <Button
            variant="secondary"
            size="sm"
            @click="confirming = null"
          >
            Cancel
          </Button>
          <Button
            variant="danger"
            size="sm"
            data-testid="broad-grant-confirm-yes"
            @click="confirming && choose(confirming.option)"
          >
            Allow it
          </Button>
        </div>
      </template>
    </Modal>
  </div>
</template>

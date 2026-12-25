<script setup lang="ts">
/**
 * The two lists as typed, one entry a line: the sites sandboxed commands
 * may reach without asking, and the folders Claude may change besides a
 * discussion's own (claude/allowedFolders). What the sandbox would not take
 * is said under its box, and not saved (@shared/sandbox cleans it out). A
 * folder that commands still could not write to, being Claude Code's own, is
 * said too, and saved: Claude's file tools do write there.
 *
 * The app's lists in Settings, and a project's own in its settings, which
 * saves each box as it is left (`commit`).
 */

import { computed, ref, watch } from 'vue';

import { isSandboxDomain, isSandboxPath, sandboxListLines } from '@shared/sandbox';

import { logger } from '../../utils/logger';

const props = defineProps<{
  /** Unique per page: the boxes' ids start with it. */
  idPrefix: string;
  /** For whom: "sandboxed commands", "this project's sandboxed commands". */
  whose: string;
  /** The folders' box's label. */
  foldersLabel: string;
}>();

const domains = defineModel<string>('domains', { required: true });
const write = defineModel<string>('write', { required: true });

const emit = defineEmits<{
  /** A box was left: its lists as typed, to save. */
  (e: 'commit'): void;
}>();

const invalidDomains = computed(() => sandboxListLines(domains.value).filter((d) => !isSandboxDomain(d)));
const invalidWrite = computed(() => sandboxListLines(write.value).filter((p) => !isSandboxPath(p)));

/** The folders listed that Claude Code keeps read-only for sandboxed commands. */
const keptReadOnly = ref<string[]>([]);
watch(write, async (text) => {
  const folders = sandboxListLines(text);
  let kept: string[] = [];
  try {
    if (folders.length > 0) kept = await window.electron.sandbox.foldersKeptReadOnly(folders);
  } catch (err) {
    logger.error('Failed to check the listed folders', { error: err });
  }
  // Typed further meanwhile: a later check answers for what is there now.
  if (text === write.value) keptReadOnly.value = kept;
}, { immediate: true });

const domainsId = computed(() => `${props.idPrefix}-domains`);
const writeId = computed(() => `${props.idPrefix}-write`);
</script>

<template>
  <div>
    <label
      :for="domainsId"
      class="block text-sm text-surface-700 dark:text-surface-300 mb-1"
    >
      Sites {{ whose }} may reach without asking
    </label>
    <textarea
      :id="domainsId"
      v-model="domains"
      rows="3"
      class="input-base font-mono text-xs"
      placeholder="registry.npmjs.org&#10;*.github.com"
      @blur="emit('commit')"
    />
    <div class="text-xs text-surface-500 dark:text-surface-400 mt-1">
      One a line: a host name, <code>*.</code> and a domain for its subdomains, or <code>*</code> alone for every host.
    </div>
    <div
      v-if="invalidDomains.length > 0"
      class="text-xs text-red-600 dark:text-red-400 mt-1"
      role="alert"
    >
      Not a host name, and not saved: {{ invalidDomains.join(', ') }}
    </div>
  </div>
  <div>
    <label
      :for="writeId"
      class="block text-sm text-surface-700 dark:text-surface-300 mb-1"
    >
      {{ foldersLabel }}
    </label>
    <textarea
      :id="writeId"
      v-model="write"
      rows="3"
      class="input-base font-mono text-xs"
      placeholder="~/.npm&#10;~/.cache"
      @blur="emit('commit')"
    />
    <div class="text-xs text-surface-500 dark:text-surface-400 mt-1">
      One a line: an absolute path, or one starting with <code>~/</code>. It must exist already. Sandboxed commands
      may write there, and Claude edits there as in the discussion's own folder.
    </div>
    <div
      v-if="invalidWrite.length > 0"
      class="text-xs text-red-600 dark:text-red-400 mt-1"
      role="alert"
    >
      Not an absolute path, and not saved: {{ invalidWrite.join(', ') }}
    </div>
    <div
      v-if="keptReadOnly.length > 0"
      class="text-xs text-amber-600 dark:text-amber-400 mt-1"
      role="status"
      data-testid="folders-kept-read-only"
    >
      Sandboxed commands still cannot write to {{ keptReadOnly.join(', ') }}: Claude Code keeps its own folders
      read-only for them. Claude's file tools can.
    </div>
  </div>
</template>

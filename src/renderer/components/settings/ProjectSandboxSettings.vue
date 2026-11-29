<script setup lang="ts">
/**
 * A project's own additions to the shell sandbox (ProjectSandboxLists):
 * sites its discussions' sandboxed commands may reach without asking, and
 * folders outside the project they may write to — on top of the ones in
 * Settings, for this project's discussions only. Saved as each box is left,
 * as the rest of a project's page.
 */

import { computed, ref, watch } from 'vue';

import { cleanSandboxLists, sandboxListLines } from '@shared/sandbox';

import { useMcpStore } from '../../stores/mcp';
import { useSettingsStore } from '../../stores/settings';
import { logger } from '../../utils/logger';
import SandboxListFields from './SandboxListFields.vue';

const mcpStore = useMcpStore();
const settingsStore = useSettingsStore();

const domains = ref('');
const write = ref('');
const error = ref<string | null>(null);

const saved = computed(() => (mcpStore.projectDir ? settingsStore.config.projectSandboxes[mcpStore.projectDir] : undefined));

watch(saved, (lists) => {
  domains.value = (lists?.allowedDomains ?? []).join('\n');
  write.value = (lists?.allowWrite ?? []).join('\n');
}, { immediate: true });

async function save(): Promise<void> {
  const dir = mcpStore.projectDir;
  if (!dir) return;
  // As the sandbox takes them: a line it would not take changes nothing saved.
  const lists = cleanSandboxLists({ allowedDomains: sandboxListLines(domains.value), allowWrite: sandboxListLines(write.value) });
  const unchanged = JSON.stringify(lists) === JSON.stringify({
    allowedDomains: saved.value?.allowedDomains ?? [],
    allowWrite: saved.value?.allowWrite ?? [],
  });
  if (unchanged) return;
  error.value = null;
  try {
    await settingsStore.setProjectSandbox(dir, lists);
  } catch (err) {
    logger.error("Failed to save the project's sandbox lists", { error: err });
    error.value = "This project's sandbox sites and folders could not be saved.";
  }
}
</script>

<template>
  <div
    class="project-sandbox"
    data-testid="project-sandbox-settings"
  >
    <h3 class="text-sm font-medium text-surface-700 dark:text-surface-300 mb-2">
      What Claude may change
    </h3>
    <p
      v-if="error"
      class="mb-2 text-xs text-red-700 dark:text-red-300"
      role="alert"
    >
      {{ error }}
    </p>
    <div class="p-3 rounded-lg border border-surface-300 dark:border-surface-600 space-y-4">
      <p class="text-xs text-surface-500 dark:text-surface-400">
        Added to the sites and folders in Settings, for this project's discussions only: a discussion in another
        project does not get them. Claude can always change files inside the project's own folder.
      </p>
      <SandboxListFields
        v-model:domains="domains"
        v-model:write="write"
        id-prefix="project-sandbox"
        whose="this project's sandboxed commands"
        folders-label="Folders Claude may change in this project's discussions, besides the project's own"
        @commit="save"
      />
    </div>
  </div>
</template>

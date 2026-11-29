<script setup lang="ts">
/**
 * The Windows sandbox's one-time setup: whether it is set up on this
 * computer, and a button that sets it up (useWindowsSandbox). Claude Code
 * does the setup; Windows asks the user for administrator permission once,
 * and that is all the user does.
 *
 * `compact`, in a discussion's permissions menu, shown there only while the
 * setup can be done: the button and how the last try went, nothing else —
 * the menu says the state in one line, and Settings explains.
 */

import { onMounted } from 'vue';

import { useWindowsSandbox } from '../../composables/useWindowsSandbox';
import Button from './Button.vue';

defineProps<{ compact?: boolean }>();

const { status, installing, result, refresh, install } = useWindowsSandbox();

onMounted(refresh);
</script>

<template>
  <!-- In the permissions menu: the button alone, and how the last try went. -->
  <div
    v-if="compact"
    class="mt-2 space-y-1"
    data-testid="windows-sandbox-setup"
  >
    <div class="flex items-center gap-3">
      <Button
        size="sm"
        variant="secondary"
        :loading="installing"
        data-testid="windows-sandbox-install"
        @click="install"
      >
        Set up the sandbox
      </Button>
      <span
        v-if="installing"
        class="text-xs text-surface-500 dark:text-surface-400"
      >
        Choose Yes when Windows asks.
      </span>
    </div>
    <p
      v-if="result && result.status !== 'ok'"
      class="text-xs text-amber-700 dark:text-amber-300"
      data-testid="windows-sandbox-result"
    >
      {{ result.status === 'cancelled' ? 'Setup cancelled at the Windows prompt.' : 'Setup did not finish; see Settings.' }}
    </p>
  </div>

  <div
    v-else
    class="mt-2 space-y-2"
    data-testid="windows-sandbox-setup"
  >
    <p class="text-xs text-surface-500 dark:text-surface-400">
      On Windows the sandbox runs commands as a separate Windows account, kept to the allowed sites by network filters.
      Both are created once for this computer; Windows asks for administrator permission to do it.
    </p>

    <p
      v-if="status === null"
      class="text-xs text-surface-500 dark:text-surface-400"
      data-testid="windows-sandbox-state"
    >
      Checking whether it is set up…
    </p>
    <p
      v-else-if="status.installed === true"
      class="text-xs text-green-700 dark:text-green-400"
      data-testid="windows-sandbox-state"
    >
      Set up on this computer.
    </p>
    <template v-else-if="status.available === false">
      <p
        class="text-xs text-amber-700 dark:text-amber-300"
        data-testid="windows-sandbox-state"
      >
        Claude Code does not offer its sandbox on this computer: on Windows it is still experimental, and not turned
        on here. Until it is, shell commands run unsandboxed — each still asked for unless you allow it.
      </p>
      <p
        v-if="status.reasons.length > 0"
        class="text-xs text-surface-500 dark:text-surface-400"
        data-testid="windows-sandbox-reasons"
      >
        Claude Code says: {{ status.reasons.join(' ') }}
      </p>
    </template>
    <p
      v-else-if="status.policyLocked"
      class="text-xs text-amber-700 dark:text-amber-300"
      data-testid="windows-sandbox-state"
    >
      Not set up, and your administrator manages it: ask them to set up the Claude Code sandbox.
    </p>
    <template v-else>
      <p
        class="text-xs text-amber-700 dark:text-amber-300"
        data-testid="windows-sandbox-state"
      >
        {{ status.installed === false
          ? 'Not set up on this computer yet. Until it is, shell commands run unsandboxed — each still asked for unless you allow it.'
          : 'Could not tell whether it is set up on this computer. Until it can, shell commands run unsandboxed.' }}
      </p>
      <div class="flex items-center gap-3">
        <Button
          size="sm"
          variant="secondary"
          :loading="installing"
          data-testid="windows-sandbox-install"
          @click="install"
        >
          Set up the sandbox
        </Button>
        <span
          v-if="installing"
          class="text-xs text-surface-500 dark:text-surface-400"
        >
          Choose Yes when Windows asks for permission…
        </span>
      </div>
    </template>

    <p
      v-if="result && result.status === 'cancelled'"
      class="text-xs text-amber-700 dark:text-amber-300"
      data-testid="windows-sandbox-result"
    >
      The Windows permission prompt was declined, so the setup did not finish. Try again and choose Yes.
    </p>
    <p
      v-else-if="result && result.status !== 'ok'"
      class="text-xs text-red-600 dark:text-red-400"
      data-testid="windows-sandbox-result"
    >
      The setup did not finish. Claude Code said: {{ result.message }}
    </p>
  </div>
</template>

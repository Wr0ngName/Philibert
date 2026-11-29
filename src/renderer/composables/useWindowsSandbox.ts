/**
 * The Windows sandbox's one-time setup, as the app knows it: one state for
 * every place that shows it — Settings, and a discussion's permissions menu —
 * so setting it up in one shows it set up in the other.
 *
 * Claude Code does the setup (`claude sandbox install`, see windowsSandbox in
 * the main process); Windows asks the user for administrator permission once.
 */

import { ref } from 'vue';

import type { WindowsSandboxInstallResult, WindowsSandboxStatus } from '@shared/sandbox';

import { logger } from '../utils/logger';

/** null until asked. */
const status = ref<WindowsSandboxStatus | null>(null);
const installing = ref(false);
/** How the last setup went, said until the next one. */
const result = ref<WindowsSandboxInstallResult | null>(null);

async function refresh(): Promise<void> {
  try {
    status.value = await window.electron.sandbox.windowsStatus();
  } catch (err) {
    logger.error('Failed to read the Windows sandbox status', { error: err });
    status.value = { installed: null, policyLocked: false, reasons: [] };
  }
}

async function install(): Promise<void> {
  if (installing.value) return;
  installing.value = true;
  result.value = null;
  try {
    result.value = await window.electron.sandbox.installWindows();
  } catch (err) {
    logger.error('Failed to set the Windows sandbox up', { error: err });
    result.value = { status: 'error', message: err instanceof Error ? err.message : String(err) };
  } finally {
    installing.value = false;
  }
  await refresh();
}

/** Forget what was learnt, as at app start; for tests, which each start one. */
export function resetWindowsSandboxState(): void {
  status.value = null;
  installing.value = false;
  result.value = null;
}

export function useWindowsSandbox() {
  return { status, installing, result, refresh, install };
}

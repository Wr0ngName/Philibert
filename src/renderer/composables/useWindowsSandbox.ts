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
    status.value = { available: null, installed: null, policyLocked: false, reasons: [] };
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

/** A read of the status under way, shared by whoever waits for it. */
let reading: Promise<void> | null = null;

/**
 * The status, read if it is not known yet — or could not be told last time:
 * what a message sent on Windows waits for, so it does not go out on a guess
 * about the sandbox.
 */
function known(): Promise<void> {
  if (window.electron.platform !== 'win32') return Promise.resolve();
  if (status.value !== null && status.value.installed !== null) return Promise.resolve();
  reading ??= refresh().finally(() => { reading = null; });
  return reading;
}

/** Forget what was learnt, as at app start; for tests, which each start one. */
export function resetWindowsSandboxState(): void {
  status.value = null;
  installing.value = false;
  result.value = null;
  reading = null;
}

/**
 * Whether the sandbox can be used here: everywhere but on Windows, where only
 * once it is set up — not where Claude Code does not offer it, nor before its
 * one-time setup, nor while its status cannot be told. Where it cannot,
 * discussions run unsandboxed and the switches for it are off and cannot be
 * turned on. Reactive: it reads the status.
 */
function usable(): boolean {
  return window.electron.platform !== 'win32' || status.value?.installed === true;
}

/** Whether it is not set up but can be, here and now: offered, and not managed by an administrator. */
function settable(): boolean {
  const s = status.value;
  return window.electron.platform === 'win32' && s !== null && s.available === true && s.installed === false && !s.policyLocked;
}

export function useWindowsSandbox() {
  return { status, installing, result, usable, settable, known, refresh, install };
}

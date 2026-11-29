/**
 * IPC handlers for the Windows sandbox's one-time setup (windowsSandbox).
 */

import { ipcMain } from 'electron';

import type { WindowsSandboxInstallResult, WindowsSandboxStatus } from '../../shared/sandbox';
import { IPC_CHANNELS } from '../../shared/types';
import { installWindowsSandbox, windowsSandboxStatus } from '../services/claude/windowsSandbox';

export function setupSandboxIPC(): void {
  ipcMain.handle(IPC_CHANNELS.SANDBOX_WINDOWS_STATUS, (): Promise<WindowsSandboxStatus> => windowsSandboxStatus());
  ipcMain.handle(IPC_CHANNELS.SANDBOX_WINDOWS_INSTALL, (): Promise<WindowsSandboxInstallResult> => installWindowsSandbox());
}

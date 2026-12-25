/**
 * IPC handlers for the sandbox: the Windows one's one-time setup
 * (windowsSandbox), and the listed folders it keeps read-only
 * (protectedFolders).
 */

import { ipcMain } from 'electron';

import type { WindowsSandboxInstallResult, WindowsSandboxStatus } from '../../shared/sandbox';
import { IPC_CHANNELS } from '../../shared/types';
import { foldersKeptReadOnly } from '../services/claude/protectedFolders';
import { installWindowsSandbox, windowsSandboxStatus } from '../services/claude/windowsSandbox';

export function setupSandboxIPC(): void {
  ipcMain.handle(IPC_CHANNELS.SANDBOX_WINDOWS_STATUS, (): Promise<WindowsSandboxStatus> => windowsSandboxStatus());
  ipcMain.handle(IPC_CHANNELS.SANDBOX_WINDOWS_INSTALL, (): Promise<WindowsSandboxInstallResult> => installWindowsSandbox());
  ipcMain.handle(IPC_CHANNELS.SANDBOX_FOLDERS_KEPT_READ_ONLY, (_event, folders: unknown): string[] => foldersKeptReadOnly(folders));
}

/**
 * The file-protection check itself, with nothing of the app's around it:
 * whether a call of one of Claude Code's file-writing tools writes inside
 * the folders Claude may change. Used by the SDK sessions' hook
 * (allowedFolders.fileProtectionHook) and by channel mode's command hook
 * (channel/file-protection-hook), which runs as a script of its own.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { FileWriteTool } from '../../../shared/session-permissions';

/** Claude Code's tools that write files (FILE_WRITE_TOOL_NAMES), and where each takes the file's path. */
export const FILE_WRITE_TOOLS: Readonly<Record<string, string>> = {
  Write: 'file_path',
  Edit: 'file_path',
  NotebookEdit: 'notebook_path',
} satisfies Record<FileWriteTool, string>;

/** The hook matcher for FILE_WRITE_TOOLS. */
export const FILE_WRITE_TOOLS_MATCHER = Object.keys(FILE_WRITE_TOOLS).join('|');

/** Why the hook asks, as Claude Code passes it on to the approval card. */
export const OUTSIDE_FOLDERS_REASON = 'Outside the folders Claude may change in this discussion';

/** `~/x` as the folder in the user's home; anything else as given. */
export function expandHome(folder: string, home: string = os.homedir()): string {
  return folder === '~' ? home : folder.startsWith('~/') ? path.join(home, folder.slice(2)) : folder;
}

/**
 * A path as the file system has it: `..` and `.` resolved, and symbolic
 * links followed as far as the path exists — a file to be created is its
 * folder's real path and its own name.
 */
export function canonicalPath(target: string): string {
  let existing = path.resolve(target);
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(existing), ...rest);
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) return path.resolve(target);
      rest.unshift(path.basename(existing));
      existing = parent;
    }
  }
}

/** Whether `file` is `folder` or inside it; without regard to case where the file system usually has none. */
export function isInside(file: string, folder: string, platform: NodeJS.Platform = process.platform): boolean {
  const fold = (p: string) => (platform === 'win32' || platform === 'darwin' ? p.toLowerCase() : p);
  const relative = path.relative(fold(folder), fold(file));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/** The path a file tool's call writes to, resolved against the discussion's folder; null for another tool, or no path. */
export function writtenPath(toolName: string, input: unknown, workingDirectory: string): string | null {
  const key = FILE_WRITE_TOOLS[toolName];
  if (!key) return null;
  const value = (input as Record<string, unknown> | null)?.[key];
  return typeof value === 'string' && value.length > 0 ? path.resolve(workingDirectory, value) : null;
}

/**
 * The verdict on one call: 'ask' for a file tool writing outside `folders`
 * (canonical paths, see canonicalPath) or with no path to look at, null
 * otherwise — another tool, or a write inside.
 */
export function protectionVerdict(toolName: string, input: unknown, workingDirectory: string, folders: readonly string[]): 'ask' | null {
  if (!FILE_WRITE_TOOLS[toolName]) return null;
  const file = writtenPath(toolName, input, workingDirectory);
  if (file === null) return 'ask';
  const real = canonicalPath(file);
  return folders.some((folder) => isInside(real, folder)) ? null : 'ask';
}

/** The hook's answer that makes Claude Code ask. */
export const ASK_OUTSIDE_FOLDERS = {
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    permissionDecision: 'ask',
    permissionDecisionReason: OUTSIDE_FOLDERS_REASON,
  },
} as const;

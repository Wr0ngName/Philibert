/**
 * The folders Claude may change in a discussion, and the protection that
 * keeps its file tools inside them.
 *
 * The folders: the discussion's own, the ones listed in Settings and in the
 * project's settings (SandboxPreferences.allowWrite, ProjectSandboxLists),
 * the ones added to the discussion from an approval card (its session's
 * directory grants), and the ones Claude Code itself keeps for the project
 * or the user (`permissions.additionalDirectories` in its settings files),
 * which it treats as its own either way. The sandbox lets shell commands
 * write in them, and "edit without asking" (Claude Code's acceptEdits) is
 * bounded by them — measured on CLI 2.1.332: a Write or `rm` inside them
 * runs unasked, outside them asks.
 *
 * A saved rule for a whole file tool ("Write") lets the tool write anywhere
 * unasked, whatever the mode or sandbox (measured). The protection is a
 * PreToolUse hook on Claude Code's file-writing tools (file-protection) that
 * answers "ask" for a path outside the folders: Claude Code then asks the
 * user, even under such a rule, in acceptEdits, or in bypassPermissions, and
 * for a write by one of Claude's agents (all measured on CLI 2.1.332). Inside
 * the folders it decides nothing, and the mode and rules apply as they would.
 *
 * Shell commands are not looked at here: where an arbitrary command writes
 * cannot be told from its text. The sandbox is what confines those.
 */

import path from 'node:path';

import type { HookCallback } from '@anthropic-ai/claude-agent-sdk';

import logger from '../../utils/logger';
import ProjectPermissionService from '../ProjectPermissionService';

import { userSettingsFile } from './claude-files';
import { ASK_OUTSIDE_FOLDERS, canonicalPath, expandHome, protectionVerdict, writtenPath } from './file-protection';

/** Where the folders of a discussion come from. */
export interface FolderSources {
  workingDirectory: string;
  /** Settings' list and the project's, as typed: absolute, or starting with `~/`. */
  listed: readonly string[];
  /** Added to the discussion from an approval card, and in force (SessionPermissionCache.directories). */
  added: readonly string[];
}

/**
 * The folders Claude Code keeps itself (`permissions.additionalDirectories`)
 * for this project and for the user. A file that cannot be read gives none:
 * the protection then asks rather than lets through.
 */
export function savedFolders(workingDirectory: string, userSettings: string = userSettingsFile()): string[] {
  try {
    return new ProjectPermissionService().savedDirectories(workingDirectory, userSettings);
  } catch (error) {
    logger.warn("Could not read Claude Code's saved folders; writes there will ask", { workingDirectory, error });
    return [];
  }
}

/** Every folder Claude may change in a discussion, as the file system has them, each once. */
export function allowedFolders(sources: FolderSources, userSettings: string = userSettingsFile()): string[] {
  const all = [
    sources.workingDirectory,
    ...sources.listed.map((f) => expandHome(f)),
    ...sources.added,
    ...savedFolders(sources.workingDirectory, userSettings),
  ];
  return [...new Set(all.map((f) => canonicalPath(path.resolve(sources.workingDirectory, f))))];
}

/**
 * The folders handed to Claude Code besides its working directory (its
 * `additionalDirectories`): what "edit without asking" covers, and where the
 * sandbox lets commands write. Claude Code reads the ones it keeps itself.
 */
export function additionalFolders(sources: FolderSources): string[] {
  const own = canonicalPath(sources.workingDirectory);
  return [...new Set([...sources.listed.map((f) => expandHome(f)), ...sources.added])]
    .filter((f) => canonicalPath(f) !== own);
}

/**
 * The PreToolUse hook for an SDK session: see the module's comment. The
 * folders are read at each call, so a folder added or removed counts from
 * the next write on.
 */
export function fileProtectionHook(sourcesNow: () => Promise<FolderSources>): HookCallback {
  return async (input) => {
    const call = input as { tool_name?: string; tool_input?: unknown };
    const toolName = call.tool_name ?? '';
    const sources = await sourcesNow();
    if (protectionVerdict(toolName, call.tool_input, sources.workingDirectory, allowedFolders(sources)) !== 'ask') return {};
    logger.info('File write outside the allowed folders: Claude Code asks', {
      toolName,
      path: writtenPath(toolName, call.tool_input, sources.workingDirectory),
    });
    return ASK_OUTSIDE_FOLDERS;
  };
}

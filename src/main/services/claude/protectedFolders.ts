/**
 * The folders of its own that Claude Code keeps read-only for sandboxed
 * commands, even listed as writable (SandboxPreferences.allowWrite): in its
 * sandbox a denied path outranks an allowed one, inside it too. Its file
 * tools, which run outside the sandbox, still write there.
 *
 * Measured on CLI 2.1.356, each folder of its config folder listed and
 * written to by a sandboxed command: these refused, and folders inside them;
 * the others (`plans`, `tasks`, …) took it. The same with the list in the
 * user's settings, as an `Edit` rule, or naming the parent. For the project's
 * memory (`projects/<project>/memory`) this is
 * https://github.com/anthropics/claude-code/issues/111786.
 */

import os from 'node:os';
import path from 'node:path';

import { isSandboxPath } from '../../../shared/sandbox';

import { cliConfigDir } from './cliCredentials';
import { canonicalPath, expandHome, isInside } from './file-protection';

const KEPT_READ_ONLY = [
  'agents', 'backups', 'cache', 'commands', 'debug', 'file-history', 'hooks', 'ide', 'jobs', 'output-styles', 'plugins',
  'projects', 'rules', 'session-env', 'sessions', 'shell-snapshots', 'skills', 'statsig', 'telemetry', 'todos', 'workflows',
];

/** Those of `folders`, as typed, that sandboxed commands cannot write to although they are listed. */
export function foldersKeptReadOnly(folders: unknown, configDir: string = cliConfigDir(), home: string = os.homedir()): string[] {
  if (!Array.isArray(folders)) return [];
  const kept = KEPT_READ_ONLY.map((name) => canonicalPath(path.join(configDir, name)));
  return folders.filter((folder): folder is string => {
    if (typeof folder !== 'string' || !isSandboxPath(folder)) return false;
    const listed = canonicalPath(expandHome(folder, home));
    return kept.some((own) => isInside(listed, own));
  });
}

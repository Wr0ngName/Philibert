/**
 * How a saved project permission reads, wherever it is listed: the session
 * permissions dropdown, and Settings → Project.
 */

import { folderItem, ruleItem } from '@shared/grant-label';
import type { ProjectPermissionEntry } from '@shared/types';

/** A project entry, as its list names it under the project's heading (@shared/grant-label). */
export function projectEntryItem(entry: ProjectPermissionEntry): string {
  return entry.kind === 'rule'
    ? ruleItem({ toolName: entry.toolName ?? entry.value, ...(entry.ruleContent ? { ruleContent: entry.ruleContent } : {}) })
    : folderItem(entry.value);
}

/** Which file it is kept in: the local one can be revoked, the shared one is read-only. */
export function projectEntrySourceLabel(entry: ProjectPermissionEntry): string {
  return entry.source === 'local'
    ? '.claude/settings.local.json'
    : '.claude/settings.json (shared, read-only)';
}

/**
 * How a saved project permission reads, wherever it is listed: the session
 * permissions dropdown, and Settings → Project.
 */

import { folderSentence, ruleSentence } from '@shared/grant-label';
import type { ProjectPermissionEntry } from '@shared/types';

/** A project entry in the approval card's sentence for it (@shared/grant-label). */
export function projectEntrySentence(entry: ProjectPermissionEntry): string {
  return entry.kind === 'rule'
    ? ruleSentence({ toolName: entry.toolName ?? entry.value, ...(entry.ruleContent ? { ruleContent: entry.ruleContent } : {}) }, 'project')
    : folderSentence(entry.value, 'project');
}

/** Which file it is kept in: the local one can be revoked, the shared one is read-only. */
export function projectEntrySourceLabel(entry: ProjectPermissionEntry): string {
  return entry.source === 'local'
    ? '.claude/settings.local.json'
    : '.claude/settings.json (shared, read-only)';
}

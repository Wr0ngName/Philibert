/**
 * Whether the thinking switch means anything for a model.
 *
 * Newer models always think: asked not to, Claude Code sends them the same
 * request as ever, so a switch reading "Disabled" would be untrue. Which
 * models those are travels on the model rows (`supportsThinkingOff`).
 */

import { findModelRow } from './effort';
import type { ModelInfo } from './types';

/** The row for what Claude Code picks when no model is pinned. */
const DEFAULT_ROW = 'default';

/**
 * Whether thinking can be turned off for the model `selection` names. With
 * none pinned, that is the model `running`, or the default before any runs.
 * True where nothing is known: the choice stays the user's.
 */
export function canTurnThinkingOff(
  models: readonly ModelInfo[],
  selection: string,
  running?: string | null,
): boolean {
  return findModelRow(models, selection || running || DEFAULT_ROW)?.supportsThinkingOff ?? true;
}

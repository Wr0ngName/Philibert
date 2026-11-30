/**
 * How to describe work that quitting — or starting a discussion's session
 * again — would stop, or null when there is none.
 *
 * Separated from the dialog so the wording and the decision can be asserted
 * without Electron: whether to warn at all is the part that matters, and it
 * must be silent when nothing is running.
 */
export function describeRunningWork(work: { turns: number; tasks: number }): string | null {
  const parts: string[] = [];
  if (work.turns > 0) {
    parts.push(`${work.turns} conversation${work.turns === 1 ? '' : 's'} still working`);
  }
  if (work.tasks > 0) {
    parts.push(`${work.tasks} background task${work.tasks === 1 ? '' : 's'} still running`);
  }
  return parts.length > 0 ? parts.join(' and ') : null;
}

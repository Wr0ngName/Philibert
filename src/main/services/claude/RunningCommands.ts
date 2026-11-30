/**
 * Whether any of a session's commands is still running — and so whether one
 * can still be waiting on a sandbox network ask.
 *
 * A sandboxed command that connects to a host not allowed yet is held at the
 * sandbox's proxy while Claude Code asks (SANDBOX_NETWORK_TOOL). Claude Code
 * waits for the answer for as long as it takes; the command does not: it
 * gives up after its own timeout (pip after its retries, curl after
 * --max-time). Measured on CLI 2.1.332, sandbox on, a fake API:
 *
 *   - the ask outlives the command: curl gave up (exit 28) and the turn
 *     ended with the ask still pending, never cancelled nor aborted;
 *   - the ask names no command: its tool_use_id is a fresh id of its own, so
 *     which command waits on it cannot be told — only whether any still runs;
 *   - a command's call gets its result when it ends, or when it goes to the
 *     background — and then its task is in the live set (background_tasks_
 *     changed) before that result arrives, whether it was started in the
 *     background or sent there while running;
 *   - a background task that ends, even with the session idle, leaves the
 *     live set at once (background_tasks_changed with it gone);
 *   - answering the ask once no command waits releases it: the next
 *     connection to that host asks again, anew.
 *
 * So once no command call is open and no background task is live, nothing
 * can be waiting on an ask: it has expired. Any live task counts, an agent
 * or a watcher too, since its commands may be the ones waiting.
 */
export class RunningCommands {
  /** Calls with a command (Bash, PowerShell, Monitor…) not answered by a result yet. */
  private readonly calls = new Set<string>();
  private liveTasks = 0;

  /** @param onNoneRunning Called each time the last running command ends. */
  constructor(private readonly onNoneRunning: () => void) {}

  /** Claude called a tool with a command. */
  started(toolUseId: string): void {
    this.calls.add(toolUseId);
  }

  /** A call's result came in: it ended, or went on in the background as a task. */
  ended(toolUseId: string): void {
    if (this.calls.delete(toolUseId)) this.check();
  }

  /** The session's live background tasks, as the SDK reports the whole set. */
  tasksLive(count: number): void {
    const before = this.liveTasks;
    this.liveTasks = count;
    if (count < before) this.check();
  }

  /**
   * The session went idle: no call of a turn is open any more — one left
   * without a result was interrupted.
   */
  idle(): void {
    this.calls.clear();
    this.check();
  }

  /** Whether a command may still be running. */
  get anyRunning(): boolean {
    return this.calls.size > 0 || this.liveTasks > 0;
  }

  private check(): void {
    if (!this.anyRunning) this.onNoneRunning();
  }
}

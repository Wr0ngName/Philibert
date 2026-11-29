/**
 * SDK Message Handler for Claude Code
 *
 * Processes messages from the Claude Code SDK and emits events to the renderer.
 * Extracted from ClaudeCodeService for better separation of concerns.
 */

import type {
  SDKMessage,
  SDKAssistantMessage,
  SDKRateLimitInfo,
  SDKResultMessage,
} from '@anthropic-ai/claude-agent-sdk';

import { SEND_MESSAGE_TOOL } from '../../../shared/send-message';
import { describeToolUse } from '../../../shared/tool-description';
import type { AgentRun, SlashCommandInfo, TaskNotification, BackgroundTaskStatus, LiveBackgroundTask, SessionUsage, TaskListSnapshotItem, ToolCaptureData, UsageLimitStop, UsageWarning } from '../../../shared/types';
import logger from '../../utils/logger';

import { toolResultParts, type ExtractedImage } from './tool-result-images';

/**
 * System messages whose raw copy is logged at debug, not info: progress that
 * streams in by the dozen, and kinds that already have a line of their own
 * ("Task started", "Task notification received", "Task updated",
 * "[turn] session state", "SDK init received").
 *
 * At info, every system message took 13 lines, and these made up 51% of
 * main.log: 4,087 of 4,364 entries in a capture from 2026-11-04, task_progress
 * alone 2,315 of them. With a 5 MB file and one rotated copy, that left about
 * ten hours of history, and minutes under load. A discussion that "got wiped"
 * came within one rotation of having no trace at all.
 */
const ROUTINE_SYSTEM_SUBTYPES: ReadonlySet<string> = new Set([
  'task_progress',
  'thinking_tokens',
  'session_state_changed',
  'task_started',
  'task_notification',
  'task_updated',
  'init',
]);

/**
 * Best-effort extraction of an error string from an SDK result message.
 *
 * The SDK exposes errors as `errors: string[]` on SDKResultError (sdk.d.ts:3304).
 * Older builds used a singular `error: string`. Use whichever is populated;
 * join multi-entry arrays so the caller sees the full failure context.
 */
export function resolveResultError(
  result: { error?: string; errors?: string[] },
): string {
  if (Array.isArray(result.errors) && result.errors.length > 0) {
    return result.errors.filter((s) => typeof s === 'string').join('; ');
  }
  if (typeof result.error === 'string') return result.error;
  return '';
}

/**
 * The usage-limit stop a rate-limit status describes, or null when it is not
 * one worth waiting for.
 *
 * The same test interactive Claude Code applies before it offers to wait: the
 * limit rejected the request, its reset time is known, and the account is not
 * drawing on extra usage — a rejection while on extra usage is not something
 * a reset cures. `resetsAt` arrives in epoch seconds.
 */
export function usageLimitStopFrom(info: SDKRateLimitInfo | null): UsageLimitStop | null {
  if (!info || info.status !== 'rejected') return null;
  if (info.resetsAt === undefined || !Number.isFinite(info.resetsAt)) return null;
  if (info.isUsingOverage === true || info.overageInUse === true) return null;
  return {
    resetsAt: info.resetsAt * 1000,
    ...(info.rateLimitType ? { limitType: info.rateLimitType } : {}),
  };
}

/**
 * The usage warning a rate-limit status carries, or null when it carries none.
 *
 * `allowed_warning` is the server saying usage has passed one of its
 * thresholds; interactive Claude Code shows it as "You've used 80% of your
 * session limit". Any other status ends the warning: `allowed` is back under
 * the threshold (a reset), and `rejected` is the limit itself, which the
 * usage-limit stop covers. `resetsAt` arrives in epoch seconds.
 */
export function usageWarningFrom(info: SDKRateLimitInfo): UsageWarning | null {
  if (info.status !== 'allowed_warning') return null;
  return {
    ...(typeof info.utilization === 'number' && Number.isFinite(info.utilization) && { utilization: info.utilization }),
    ...(info.rateLimitType && { limitType: info.rateLimitType }),
    ...(typeof info.resetsAt === 'number' && Number.isFinite(info.resetsAt) && { resetsAt: info.resetsAt * 1000 }),
    ...(typeof info.surpassedThreshold === 'number' && { surpassedThreshold: info.surpassedThreshold }),
  };
}

/**
 * Origin kinds that represent harness-driven activity rather than a turn the
 * user is waiting on: a finished background task delivered back into the
 * session, an auto-continuation, an observer digest.
 *
 * `SDKMessageOrigin.kind` (sdk.d.ts) is one of: 'human' | 'channel' | 'peer' |
 * 'task-notification' | 'coordinator' | 'observer' | 'auto-continuation' |
 * 'observer-activity'.
 *
 * This is deliberately a denylist, not an allowlist of 'human'. An allowlist
 * makes every unrecognised or absent origin suppress turn completion, which
 * strands the spinner with no turn running — the SDK notes that origin is
 * absent on older CLIs and that an unstamped message is "unattributed", so
 * unknown values are common. Failing towards "the turn ended" is recoverable;
 * failing towards "still running" is not.
 */
const BACKGROUND_ORIGIN_KINDS = new Set([
  'task-notification',
  'auto-continuation',
  'observer',
  'observer-activity',
]);

/**
 * Whether a `result` message ends the turn the user is waiting on.
 *
 * Background agents produce their own `result` messages when the harness
 * delivers their completion back into the session. Treating those as the end
 * of the main turn drops the spinner while the main conversation is still
 * working and fires a "Query Complete" notification for work the user never
 * started — misleading, and noisy with several agents running.
 */
export function isHumanOriginatedResult(message: { origin?: { kind?: string } }): boolean {
  const kind = message.origin?.kind;
  if (!kind) return true;
  return !BACKGROUND_ORIGIN_KINDS.has(kind);
}

/**
 * Whether a `result` message ends the turn WE started — by the CLI's own join
 * key rather than by guessing.
 *
 * Every user message we push carries a `uuid`, and the CLI echoes it on the
 * result for the turn that message started: `user_message_uuid`, plus
 * `user_message_uuids` listing every send folded into one turn when several
 * were coalesced. A background agent's result carries neither. So an exact
 * answer is available and this is it.
 *
 * Measured against the real CLI (2.1.278), one session, one background task:
 *
 *   result @3.6s   user_message_uuid = <the uuid we sent>   → our turn
 *   result @24.7s  user_message_uuid absent,
 *                  origin {kind:'task-notification'}        → not our turn
 *
 * The origin classification below it was the only signal before, and it is a
 * guess in both directions: `origin` is a nine-member union of which two
 * members (`coordinator`, `unclassified`) the SDK does not document at all, so
 * neither an allow-list nor a deny-list of kinds can be right about them, and
 * a kind added later lands on whichever side the list defaults to. It stays as
 * the fallback for a CLI that echoes no uuid at all, which is the only case
 * where there is nothing better to go on.
 *
 * `session_state_changed`, which the code below treats as the authoritative
 * turn-over signal, is only emitted when the CLI runs with
 * CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS set — it was never seen in either
 * probe, which ran without it. The app sets it now, and the result stays what
 * ends a turn: 'idle' only clears one whose result never came.
 */
export function resultEndsOurTurn(
  message: {
    origin?: { kind?: string };
    user_message_uuid?: string;
    user_message_uuids?: string[];
  },
  ourTurnUuid: string | null,
): boolean {
  const echoed = message.user_message_uuid;
  const echoedAll = message.user_message_uuids;
  const carriesEcho = echoed !== undefined || echoedAll !== undefined;

  if (ourTurnUuid && carriesEcho) {
    return echoed === ourTurnUuid || (echoedAll ?? []).includes(ourTurnUuid);
  }

  return isHumanOriginatedResult(message);
}

/** A job CronCreate made (CronCreateOutput): what the Stop hook's list does not say of it. */
export interface CreatedCronJob {
  id: string;
  humanSchedule: string;
  durable: boolean;
}

/** A tool call's result, as the handler hands it on (onToolResult). */
export interface HandledToolResult {
  toolUseBlockId: string;
  content: string;
  /** A TaskCreate's task id, from its structured result. */
  taskListId?: string;
  /** A TaskList's whole list, from its structured result. */
  taskList?: TaskListSnapshotItem[];
  /** The job a CronCreate made, from its structured result. */
  cronJob?: CreatedCronJob;
  agent?: AgentRun;
  /** A SendMessage's: the running agent it left a message for. See queuedForAgentOf. */
  queuedForAgent?: string;
  /** The Agent call whose agent made this call, for a call made inside an agent. */
  parentToolUseId?: string;
  /**
   * Images the tool produced, as bytes. The handler does not store them —
   * it has no conversation to store them against — so the caller writes
   * them to the image store and keeps only the references.
   */
  images?: ExtractedImage[];
}

/**
 * Callbacks for emitting events to the renderer
 */
export interface MessageHandlerCallbacks {
  onChunk: (chunk: string) => void;
  onSlashCommands: (commands: SlashCommandInfo[]) => void;
  onTaskNotification: (notification: TaskNotification) => void;
  /**
   * The SDK's authoritative live-task list, pushed whenever the set changes.
   * REPLACE semantics: this is every live task, not a delta.
   */
  onLiveBackgroundTasks?: (tasks: LiveBackgroundTask[]) => void;
  onUsageUpdate: (usage: SessionUsage) => void;
  onSystemNote: (note: string) => void;
  onToolUseCapture?: (capture: ToolCaptureData) => void;
  onToolResult?: (result: HandledToolResult) => void;
  onSessionId?: (sessionId: string) => void;
  onAuthError?: () => void;
  /**
   * The account's usage warning, on every rate-limit status: a limit is close,
   * or (null) it no longer is. Account-wide, whichever session reported it.
   */
  onUsageWarning?: (warning: UsageWarning | null) => void;
  /**
   * The model the CLI reports it is actually running, as seen on the `init`
   * system message and on each assistant frame. The caller compares this
   * against the user's selection so a substitution can never pass unnoticed.
   *
   * `source` distinguishes the main conversation from a sub-agent: assistant
   * frames emitted by a sub-agent carry `parent_tool_use_id`. A sub-agent may
   * legitimately run a different model (an explicit `model:` in its
   * `.claude/agents/*.md` frontmatter wins over the main model — that is
   * Claude Code's documented behaviour), but the user still gets told.
   */
  onModelReported?: (model: string, source: ModelReportSource) => void;
  /**
   * The CLI swapped models mid-session. Emitted for the `model_refusal_fallback`
   * notice (safety classifier flagged the turn and it was retried on another
   * model — the swap is persistent for the session) and for
   * `model_refusal_no_fallback` (refused with no retry, so `fallbackModel` is
   * null). In an embedded host like this one the CLI performs the swap without
   * a dialog, so this notice is the only signal the user gets.
   */
  onModelSubstituted?: (event: ModelSubstitutionEvent) => void;
  /**
   * The CLI reports the session is idle and awaiting input. Used as a backstop
   * to clear the busy indicator when no turn-ending `result` arrives, so the
   * spinner can never outlive the work it represents.
   */
  onSessionIdle?: () => void;
  /**
   * The conversation was compacted — after which the CLI records the system
   * prompt anew, the one the session was started on, whether the compaction
   * kept recent messages beside its summary or not (CLI 2.1.332, pinned in
   * system-prompt-options.cli.test.ts; 2.1.280 carried the recorded prompt
   * over a compaction that kept recent messages).
   */
  onCompacted?: () => void;
  /**
   * The permission mode the CLI runs in, as it reports it: at start (its
   * init message) and each time it changes (a status message carrying
   * `permissionMode` — measured on CLI 2.1.332 after setPermissionMode).
   */
  onPermissionMode?: (mode: string) => void;
  /**
   * The CLI reports a turn starting — one the user sent, or one it began by
   * itself because a background task finished.
   */
  onSessionRunning?: () => void;
  /**
   * Output of the main conversation — an assistant frame or a streamed delta,
   * not a sub-agent's. A turn is running, whether or not the CLI said so:
   * `running` is only reported when the session leaves idle, and after a
   * turn's result the CLI can go straight on to a turn of its own, answering
   * a background task that finished meanwhile, without ever going idle.
   */
  onMainThreadOutput?: () => void;
  /**
   * A message sent into the session changed state: 'queued', 'started' (the
   * model has it), 'completed' or 'cancelled'.
   */
  onCommandLifecycle?: (uuid: string, state: string) => void;
  /**
   * Model and token spend for one frame produced by a sub-agent, attributed to
   * the tool_use that spawned it. Emitted per frame; the consumer accumulates.
   */
  onSubagentActivity?: (activity: SubagentActivity) => void;
}

/** One sub-agent frame's model and token cost. */
export interface SubagentActivity {
  /** tool_use ID of the Task/Agent call that spawned the sub-agent. */
  parentToolUseId: string;
  /** Model that produced this frame, when the frame reported one. */
  model?: string;
  /** Input tokens for this frame, including cache reads. */
  inputTokens: number;
  /** Output tokens for this frame. */
  outputTokens: number;
}

/** Where an observed model reading came from. */
export type ModelReportSource = 'init' | 'main' | 'subagent';

/**
 * A mid-session model change reported by the CLI.
 */
export interface ModelSubstitutionEvent {
  /** The model that was asked for and refused. */
  originalModel: string;
  /** The model the turn was retried on, or null when no retry ran. */
  fallbackModel: string | null;
  /** Refusal category from the API, e.g. 'cyber', 'bio'. Open string. */
  category?: string | null;
  /** Human-readable explanation from the API. Display only — never parse. */
  explanation?: string | null;
}

/**
 * Result of processing SDK messages
 */
export interface MessageProcessingResult {
  /** Whether the query completed successfully */
  querySucceeded: boolean;
  /** Cached slash commands from init message */
  slashCommands: SlashCommandInfo[];
}

/**
 * Handles messages from the Claude Code SDK
 */
export class SDKMessageHandler {
  private callbacks: MessageHandlerCallbacks;
  private querySucceeded = false;
  /**
   * Commands for this session, as the SDK reports them.
   *
   * Starts empty on purpose. It used to be seeded from a hand-written table so
   * that something was available "immediately", but a session's handler is
   * constructed when the session starts — too late to help the prompt box at
   * app start, which is what actually needed it — and the seed then shadowed
   * the SDK's own rows. ClaudeCodeService.getSlashCommands() answers the
   * startup case properly, from the SDK.
   */
  private cachedSlashCommands: SlashCommandInfo[] = [];
  /** Tracks when the last user message was a slash command for output handling */
  private lastMessageWasSlashCommand = false;
  /**
   * Whether this turn's reply text has reached the renderer, streamed or as a
   * slash command's whole reply. The result text repeats that reply, so it is
   * shown only when nothing was.
   */
  private hasEmittedText = false;
  /**
   * Type of the last content block seen in the stream, and the tail of the
   * text streamed so far. Both feed `needsBlockSeparator` — see
   * processStreamEvent.
   */
  private lastStreamedBlockType: string | null = null;
  private streamedTail = '';
  /** Maps tool_use IDs to background task IDs (from SDK user messages with tool results) */
  private toolUseToTaskId = new Map<string, string>();
  /** Maps tool_use IDs to their tool name so tool_result handlers know which
   *  parser to apply (e.g. TaskCreate → extract task list ID from response). */
  private toolUseIdToName = new Map<string, string>();
  /** The session's status as the CLI last said it; see the status handling. */
  private status: string | null = null;
  /** tool_use id → the tool_use id of the agent whose frame made the call. */
  private toolUseParent = new Map<string, string>();
  /** An agent's spawning tool_use id → its task id. */
  private agentTaskByToolUse = new Map<string, string>();
  /**
   * tool_use id → a command call (any tool with a `command` line: Bash,
   * PowerShell), for the task it may become. Commands only: their input is
   * a line, unlike a Write's whole file.
   */
  private commandCalls = new Map<string, { toolName: string; toolInput: Record<string, unknown> }>();
  /** Task id → the file its output is written to, as soon as it is known. */
  private taskOutputFiles = new Map<string, string>();
  /** The account's latest rate-limit status, as the CLI last reported it. */
  private rateLimitInfo: SDKRateLimitInfo | null = null;
  /** Whether the main thread of the current turn was refused by a rate limit. */
  private turnHitRateLimit = false;

  constructor(callbacks: MessageHandlerCallbacks) {
    this.callbacks = callbacks;
    // No onSlashCommands emit here. The renderer REPLACES its list with
    // whatever this channel sends — that is the SDK's documented contract for
    // the mid-session push — so emitting the empty starting value would clear
    // a list the renderer had already fetched.
  }

  /**
   * Reset state for a new query
   */
  reset(): void {
    this.querySucceeded = false;
    this.lastMessageWasSlashCommand = false;
    this.hasEmittedText = false;
    this.lastStreamedBlockType = null;
    this.streamedTail = '';
    this.turnHitRateLimit = false;
  }

  /**
   * The usage-limit stop that ended this turn, if one did — and forget it, so
   * a later turn cannot report it again.
   *
   * Asked when a turn ends. Both signals are needed: the assistant frame's
   * `rate_limit` error says this turn was refused, and the rate-limit status
   * says by which limit and until when. A rejected status on its own is not
   * enough, since a turn can carry on past one (a per-model weekly limit with
   * a fallback model, for instance).
   */
  takeUsageLimitStop(): UsageLimitStop | null {
    const hit = this.turnHitRateLimit;
    this.turnHitRateLimit = false;
    if (!hit) return null;

    const stop = usageLimitStopFrom(this.rateLimitInfo);
    if (!stop) {
      logger.warn('Turn refused by a rate limit with no reset time to wait for', {
        status: this.rateLimitInfo?.status ?? '(no status received)',
        rateLimitType: this.rateLimitInfo?.rateLimitType,
        isUsingOverage: this.rateLimitInfo?.isUsingOverage,
      });
    }
    return stop;
  }

  /**
   * The file a task writes its output to, when the CLI has said so in a
   * structured field: an agent's `outputFile` (its live transcript) when it
   * starts, any task's `output_file` when it ends. A running command's is
   * stated nowhere; see locateTaskOutput.
   */
  getTaskOutputFile(taskId: string): string | undefined {
    return this.taskOutputFiles.get(taskId);
  }

  /**
   * The agent task that started a task, from the tool_use it was started by:
   * that call came in a frame of some agent, and that agent's spawning
   * tool_use names its task. Undefined for the main conversation's own.
   */
  private parentTaskOf(toolUseId: string | undefined): string | undefined {
    if (!toolUseId) return undefined;
    const parentToolUse = this.toolUseParent.get(toolUseId);
    return parentToolUse ? this.agentTaskByToolUse.get(parentToolUse) : undefined;
  }

  /**
   * Mark that the last message sent was a slash command.
   * Used to handle command output specially since it may come as assistant messages.
   */
  markSlashCommandSent(): void {
    this.lastMessageWasSlashCommand = true;
    logger.debug('Marked last message as slash command');
  }

  /**
   * Replace the session's command list with what the SDK reports.
   *
   * A replacement, not a merge. The SDK's push is documented as authoritative
   * ("Clients should REPLACE their cached command list with this payload"), and
   * it already contains Claude Code's own commands alongside the project's,
   * plugins' and MCP servers'. Merging a local table over it was what hid
   * `/rewind`: the table did not list it, and listing commands by hand cannot
   * keep up with the CLI.
   *
   * Rows sharing a name are kept rather than collapsed — the SDK allows it and
   * defines which one a typed name runs (see findCommand in
   * shared/slash-commands.ts), so discarding one here would break that rule.
   */
  updateSlashCommands(commands: SlashCommandInfo[]): void {
    this.cachedSlashCommands = commands;
    logger.info('Updated slash commands from SDK', { count: commands.length });
  }

  /**
   * Check if the query succeeded
   */
  didQuerySucceed(): boolean {
    return this.querySucceeded;
  }

  /**
   * Get cached slash commands
   */
  getSlashCommands(): SlashCommandInfo[] {
    return this.cachedSlashCommands;
  }

  /**
   * Handle a message from the Claude Code SDK
   */
  async handleMessage(message: SDKMessage): Promise<void> {
    // Log all SDK messages for debugging
    logger.debug('SDK message received', {
      type: message.type,
      subtype: (message as { subtype?: string }).subtype,
      hasContent: !!(message as SDKAssistantMessage).message?.content,
    });

    // Where each message sent into the session stands: queued, started (the
    // model has it), completed, or cancelled. Not in the SDK's message union,
    // but sent by the CLI for every message carrying a uuid — measured on
    // 2.1.280: one sent mid-turn is 'queued' at once and 'started' at the
    // turn's next step, which is when Claude reads it.
    const lifecycle = message as { type: string; command_uuid?: unknown; state?: unknown };
    if (lifecycle.type === 'command_lifecycle') {
      if (typeof lifecycle.command_uuid === 'string' && typeof lifecycle.state === 'string') {
        logger.debug('Command lifecycle', { uuid: lifecycle.command_uuid, state: lifecycle.state });
        this.callbacks.onCommandLifecycle?.(lifecycle.command_uuid, lifecycle.state);
      }
      return;
    }

    // Before the output itself, so the turn it belongs to is known to be
    // running by the time its first text is forwarded.
    if ((message.type === 'assistant' || message.type === 'stream_event')
      && !(message as { parent_tool_use_id?: string | null }).parent_tool_use_id) {
      this.callbacks.onMainThreadOutput?.();
    }

    switch (message.type) {
      case 'assistant':
        await this.processAssistantMessage(message as SDKAssistantMessage);
        break;

      case 'result':
        this.processResultMessage(message as SDKResultMessage);
        break;

      case 'stream_event':
        this.processStreamEvent(message);
        break;

      case 'system':
        this.processSystemMessage(message);
        break;

      case 'user':
        this.processUserMessage(message);
        break;

      // A heartbeat for a tool still running — the CLI sends one every 30
      // seconds for as long as a command takes. Nothing in the UI reads it,
      // and leaving it to the default case wrote a 12-line "unhandled" entry
      // to main.log twice a minute for every long command.
      case 'tool_progress':
        logger.debug('Tool still running', {
          toolName: message.tool_name,
          toolUseId: message.parent_tool_use_id ?? message.tool_use_id,
          elapsedSeconds: message.elapsed_time_seconds,
        });
        break;

      // The account's rate-limit status, sent whenever it changes. Passed on
      // as the usage warning it carries, and kept for the end of the turn,
      // when it says whether a refusal is worth waiting out and until when —
      // see takeUsageLimitStop.
      case 'rate_limit_event':
        this.rateLimitInfo = message.rate_limit_info;
        logger.info('Rate limit status', {
          status: message.rate_limit_info.status,
          rateLimitType: message.rate_limit_info.rateLimitType,
          resetsAt: message.rate_limit_info.resetsAt,
          utilization: message.rate_limit_info.utilization,
          isUsingOverage: message.rate_limit_info.isUsingOverage,
        });
        this.callbacks.onUsageWarning?.(usageWarningFrom(message.rate_limit_info));
        break;

      default:
        logger.info('Unhandled SDK message type', {
          type: message.type,
          subtype: (message as { subtype?: string }).subtype,
          allKeys: Object.keys(message),
          raw: JSON.stringify(message).slice(0, 500),
        });
    }
  }

  /**
   * Process assistant message and extract text/tool use
   * Note: Text content is streamed via handleStreamEvent's content_block_delta events.
   * We do NOT emit text here because with includePartialMessages:true we get multiple
   * assistant messages (partial and final) which would cause duplication.
   *
   * EXCEPTION: Slash command responses may come as assistant messages without streaming,
   * so we emit those directly when lastMessageWasSlashCommand is true.
   */
  private async processAssistantMessage(message: SDKAssistantMessage): Promise<void> {
    const content = message.message.content;
    // SDK sets parent_tool_use_id on messages emitted from a sub-agent.
    // Forward it on tool captures so the renderer can group sub-agent activity
    // under the Agent/Task tool that spawned them.
    const parentToolUseId = message.parent_tool_use_id ?? undefined;

    // The API refused this turn over a rate limit. Only the main thread's
    // refusal stops the turn the user is waiting on; a sub-agent's is the
    // agent's own failure, reported through its tool result.
    if (message.error === 'rate_limit' && !parentToolUseId) {
      this.turnHitRateLimit = true;
      logger.warn('Turn refused by a rate limit', {
        rateLimitStatus: this.rateLimitInfo?.status ?? '(none yet)',
        resetsAt: this.rateLimitInfo?.resetsAt,
      });
    }

    // Report the model that actually produced this frame. Sub-agent frames
    // carry parent_tool_use_id, so the caller can tell a background agent
    // running a different model apart from the main conversation drifting.
    const frameModel = message.message.model;
    if (frameModel) {
      this.callbacks.onModelReported?.(frameModel, parentToolUseId ? 'subagent' : 'main');
    }

    // Attribute the frame's model and token spend to the sub-agent that
    // produced it, so an agent's own detail view can show what it ran on and
    // what it cost rather than folding both into the conversation totals.
    if (parentToolUseId) {
      const frameUsage = (message.message as { usage?: {
        input_tokens?: number;
        output_tokens?: number;
        cache_read_input_tokens?: number;
        cache_creation_input_tokens?: number;
      } }).usage;
      this.callbacks.onSubagentActivity?.({
        parentToolUseId,
        ...(frameModel ? { model: frameModel } : {}),
        inputTokens: (frameUsage?.input_tokens ?? 0) + (frameUsage?.cache_read_input_tokens ?? 0),
        outputTokens: frameUsage?.output_tokens ?? 0,
      });
    }

    // Log message content for debugging
    logger.debug('Assistant message content', {
      blockCount: content.length,
      blockTypes: content.map(b => b.type),
      isSlashCommandResponse: this.lastMessageWasSlashCommand,
      parentToolUseId,
    });

    // Special handling for slash command responses
    // These may not stream, so we emit the text directly
    if (this.lastMessageWasSlashCommand) {
      for (const block of content) {
        if (block.type === 'text' && block.text.trim()) {
          logger.debug('Emitting slash command response', {
            textLength: block.text.length,
            preview: block.text.slice(0, 100),
          });
          this.callbacks.onChunk(block.text);
          this.hasEmittedText = true;
        }
      }
      this.lastMessageWasSlashCommand = false;
      return;
    }

    for (const block of content) {
      // Detect background tool launches to emit "running" notifications.
      // Any tool (Bash, Task, etc.) can have run_in_background: true.
      if (block.type === 'tool_use') {
        const toolBlock = block as { type: 'tool_use'; id: string; name: string; input: unknown };
        const input = (toolBlock.input || {}) as Record<string, unknown>;

        logger.info('Tool use block detected', {
          toolUseId: toolBlock.id,
          toolName: toolBlock.name,
          parentToolUseId,
          runInBackground: !!input.run_in_background,
          inputKeys: Object.keys(input),
          inputPreview: JSON.stringify(input).slice(0, 200),
        });

        this.toolUseIdToName.set(toolBlock.id, toolBlock.name);
        if (parentToolUseId) this.toolUseParent.set(toolBlock.id, parentToolUseId);
        if (typeof input.command === 'string') {
          this.commandCalls.set(toolBlock.id, { toolName: toolBlock.name, toolInput: input });
        }

        this.callbacks.onToolUseCapture?.({
          toolUseBlockId: toolBlock.id,
          toolName: toolBlock.name,
          input,
          description: describeToolUse(toolBlock.name, input),
          ...(parentToolUseId && { parentToolUseId }),
        });

        if (input.run_in_background) {
          // Extract description from tool input
          const description = (input.description as string)
            || (input.prompt as string)
            || (input.command as string)
            || `Background ${toolBlock.name}`;
          logger.info('Background tool_use detected', {
            toolUseId: toolBlock.id,
            toolName: toolBlock.name,
            description: description.slice(0, 100),
          });
          // Named as the call's task — the call is the task's row in the
          // discussion. Without toolUseId the renderer could not tell, and
          // drew the task a second row of its own next to the call.
          this.callbacks.onTaskNotification({
            taskId: toolBlock.id,
            toolUseId: toolBlock.id,
            status: 'running',
            description,
            backgrounded: true,
            ...this.commandCalls.get(toolBlock.id),
          });
        }
      }
    }
  }

  /**
   * Process user messages (tool results) to extract background task IDs.
   *
   * When a tool runs in background, the SDK sends a user message with tool_use_result
   * containing the background task ID and output file. We use this to:
   * 1. Map tool_use IDs to background task IDs (for matching task_notifications later)
   * 2. Update the running task notification with the real task ID
   */
  private processUserMessage(message: SDKMessage): void {
    const userMsg = message as {
      type: 'user';
      message?: { role: string; content?: Array<{ tool_use_id?: string; type?: string; content?: string }> | string };
      tool_use_result?: unknown;
      uuid?: string;
      isSynthetic?: boolean;
      origin?: { kind?: string };
      /** Set on the results of calls an agent made (SDKUserMessage). */
      parent_tool_use_id?: string | null;
    };
    const parentToolUseId = userMsg.parent_tool_use_id ?? undefined;

    // A user message's content is a string for a typed turn and an array of
    // blocks when it carries tool results.
    //
    // A turn's rewind target is not read here: the CLI files its checkpoint
    // under the uuid we sent it with, and echoes typed turns back only under
    // --replay-user-messages, which the SDK does not pass — see sendMessage.
    const contentBlocks = Array.isArray(userMsg.message?.content)
      ? userMsg.message.content
      : undefined;

    // Extract tool result content for the detail view
    if (contentBlocks) {
      for (const block of contentBlocks) {
        if (block.tool_use_id && block.type === 'tool_result') {
          const resultBlock = block as { tool_use_id: string; content?: unknown };
          // Text and images, separated. Joining the blocks with
          // `b.text || ''` folded an image into an empty string, so a Read of
          // an image file showed a blank result; the bytes are carried out
          // here instead and stored by the caller.
          const { text: content, images } = toolResultParts(
            resultBlock.content,
            userMsg.tool_use_result,
          );
          // The task list's ids, from SDKUserMessage.tool_use_result — the
          // SDK's structured companion to tool_result.content, which is prose
          // for these tools and never read. TaskCreate's gives the id the
          // renderer re-keys its pending entry to; TaskList's, the whole list.
          const toolName = this.toolUseIdToName.get(block.tool_use_id);
          let taskListId: string | undefined;
          if (toolName === 'TaskCreate') {
            taskListId = extractTaskCreateId(userMsg.tool_use_result);
            if (!taskListId) {
              logger.warn('TaskCreate result: no task id in its structured result', {
                toolUseBlockId: block.tool_use_id,
                toolUseResultPreview: JSON.stringify(userMsg.tool_use_result ?? null).slice(0, 300),
              });
            }
          }
          const taskList = toolName === 'TaskList' ? extractTaskListSnapshot(userMsg.tool_use_result) : undefined;
          const cronJob = toolName === 'CronCreate' ? extractCronJob(userMsg.tool_use_result) : undefined;
          if (toolName === 'TaskList' && !taskList) {
            logger.warn('TaskList result: no task list in its structured result', {
              toolUseBlockId: block.tool_use_id,
              toolUseResultPreview: JSON.stringify(userMsg.tool_use_result ?? null).slice(0, 300),
            });
          }
          const agent = toolName === 'Agent' || toolName === 'Task'
            ? agentRunOf(userMsg.tool_use_result)
            : undefined;
          const queuedForAgent = toolName === SEND_MESSAGE_TOOL
            ? queuedForAgentOf(userMsg.tool_use_result)
            : undefined;
          this.callbacks.onToolResult?.({
            toolUseBlockId: block.tool_use_id,
            content,
            ...(taskListId && { taskListId }),
            ...(taskList && { taskList }),
            ...(cronJob && { cronJob }),
            ...(agent && { agent }),
            ...(queuedForAgent && { queuedForAgent }),
            ...(parentToolUseId && { parentToolUseId }),
            ...(images.length > 0 && { images }),
          });
        }
      }
    }

    // Extract background task info from tool_use_result.
    // When a tool runs in background, the CLI sets backgroundTaskId on the tool_use_result.
    // We use this to map tool_use IDs (toolu_*) → background task IDs (b*) for
    // proper matching when task_notification messages arrive later.
    const toolResult = userMsg.tool_use_result as {
      backgroundTaskId?: string;
      backgroundedByUser?: boolean;
      /**
       * Set when a foreground command hit its `timeout` and the CLI moved it
       * to the background rather than killing it — the timeout value in ms
       * (BashOutput.timedOutAfterMs in the SDK's tool schema). This is how a
       * command the model gave a five-minute timeout ends up in the panel
       * hours later: the timeout is what backgrounded it, not a limit it is
       * still under.
       */
      timedOutAfterMs?: number;
      /** A backgrounded agent's id and live transcript file. */
      agentId?: string;
      outputFile?: string;
    } | undefined;

    if (toolResult?.agentId && toolResult.outputFile) {
      this.taskOutputFiles.set(toolResult.agentId, toolResult.outputFile);
    }

    if (toolResult?.backgroundTaskId) {
      const toolUseId = contentBlocks?.[0]?.tool_use_id;
      const backgroundTaskId = toolResult.backgroundTaskId;

      if (toolUseId) {
        logger.info('Background task ID mapping from user message', {
          toolUseId,
          backgroundTaskId,
          autoBackgroundedAfterMs: toolResult.timedOutAfterMs,
        });

        // Store mapping for later task_notification matching
        this.toolUseToTaskId.set(toolUseId, backgroundTaskId);

        // Re-emit running notification with the real background task ID
        // and previousTaskId so renderer can remap the existing entry
        // A result names a backgroundTaskId only for a call whose task now
        // runs in the background — launched there, moved there by the user,
        // or moved there by reaching its timeout.
        this.callbacks.onTaskNotification({
          taskId: backgroundTaskId,
          status: 'running',
          previousTaskId: toolUseId,
          backgrounded: true,
          ...(typeof toolResult.timedOutAfterMs === 'number'
            ? { timedOutAfterMs: toolResult.timedOutAfterMs }
            : {}),
        });
      }
    }
  }

  /**
   * Process result message
   */
  private processResultMessage(message: SDKResultMessage): void {
    // Extract result text and usage data from result message
    // The SDK provides detailed token usage in success and error result messages
    const resultMessage = message as {
      subtype?: string;
      result?: string;
      /**
       * Per sdk.d.ts:3304 (SDKResultError) the SDK exposes this as `errors: string[]`.
       * We keep `error` as a defensive read for older SDKs, but `errors[]` is the
       * canonical source — see resolvedError() below.
       */
      error?: string;
      errors?: string[];
      num_turns?: number;
      duration_ms?: number;
      total_cost_usd?: number;
      session_id?: string;
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
        cache_read_input_tokens?: number;
        cache_creation_input_tokens?: number;
      };
      modelUsage?: Record<string, {
        inputTokens?: number;
        outputTokens?: number;
        cacheReadInputTokens?: number;
        cacheCreationInputTokens?: number;
        webSearchRequests?: number;
        costUSD?: number;
        contextWindow?: number;
        maxOutputTokens?: number;
      }>;
    };

    const errorText = resolveResultError(resultMessage);

    // Log full result details for debugging
    logger.info('SDK result message', {
      subtype: resultMessage.subtype,
      numTurns: resultMessage.num_turns,
      duration: resultMessage.duration_ms,
      hasResult: !!resultMessage.result,
      resultPreview: resultMessage.result?.slice(0, 200),
      error: errorText,
      totalCostUSD: resultMessage.total_cost_usd,
      hasUsage: !!resultMessage.usage,
    });

    // Extract and emit usage data (available on both success and error results)
    if (resultMessage.usage || resultMessage.modelUsage) {
      const sessionUsage: SessionUsage = {
        totalCostUSD: resultMessage.total_cost_usd || 0,
        usage: {
          inputTokens: resultMessage.usage?.input_tokens || 0,
          outputTokens: resultMessage.usage?.output_tokens || 0,
          cacheReadInputTokens: resultMessage.usage?.cache_read_input_tokens || 0,
          cacheCreationInputTokens: resultMessage.usage?.cache_creation_input_tokens || 0,
        },
        modelUsage: {},
        numTurns: resultMessage.num_turns || 0,
        durationMs: resultMessage.duration_ms || 0,
      };

      // Process per-model usage if available
      if (resultMessage.modelUsage) {
        for (const [modelName, modelData] of Object.entries(resultMessage.modelUsage)) {
          sessionUsage.modelUsage[modelName] = {
            inputTokens: modelData.inputTokens || 0,
            outputTokens: modelData.outputTokens || 0,
            cacheReadInputTokens: modelData.cacheReadInputTokens || 0,
            cacheCreationInputTokens: modelData.cacheCreationInputTokens || 0,
            webSearchRequests: modelData.webSearchRequests || 0,
            costUSD: modelData.costUSD || 0,
            contextWindow: modelData.contextWindow || 0,
            maxOutputTokens: modelData.maxOutputTokens || 0,
          };
        }
      }

      logger.info('Emitting session usage', {
        totalCostUSD: sessionUsage.totalCostUSD,
        inputTokens: sessionUsage.usage.inputTokens,
        outputTokens: sessionUsage.usage.outputTokens,
        modelCount: Object.keys(sessionUsage.modelUsage).length,
      });

      this.callbacks.onUsageUpdate(sessionUsage);
    }

    if (message.subtype === 'success') {
      // Only emit session_id from SUCCESSFUL results — error results (e.g. failed --resume)
      // contain ephemeral session IDs that would create a chain of stale IDs if persisted.
      if (resultMessage.session_id && this.callbacks.onSessionId) {
        this.callbacks.onSessionId(resultMessage.session_id);
      }
      // Mark query as succeeded - used to handle process exit errors gracefully
      this.querySucceeded = true;

      // Only emit result text if the reply wasn't already shown.
      // Regular messages stream via content_block_delta events, and a slash
      // command's reply can arrive whole as an assistant message; either way
      // the result repeats it. A reply that came neither way needs it here.
      if (!this.hasEmittedText && resultMessage.result?.trim()) {
        logger.debug('Emitting result text (no streamed content)', {
          resultLength: resultMessage.result.length,
        });
        this.callbacks.onChunk(resultMessage.result);
      }
    } else {
      logger.warn('Query ended with non-success', { subtype: message.subtype, error: errorText });
      const resultError = errorText.toLowerCase();
      if (resultError.includes('401') ||
          resultError.includes('unauthorized') ||
          resultError.includes('invalid bearer') ||
          resultError.includes('invalid token')) {
        this.callbacks.onAuthError?.();
      }
    }
  }

  /**
   * Process streaming events for real-time text updates
   */
  private processStreamEvent(message: SDKMessage): void {
    const partial = message as {
      parent_tool_use_id?: string | null;
      event?: { type?: string; index?: number; content_block?: { type?: string }; delta?: { type?: string; text?: string } };
    };

    // Deltas from a sub-agent carry parent_tool_use_id. Streaming them into
    // onChunk would splice background-agent tokens into the main assistant
    // response. Sub-agent activity is surfaced through tool captures and task
    // notifications instead.
    if (partial.parent_tool_use_id) return;

    const event = partial.event;

    // A separator between text blocks — but only where one belongs.
    //
    // This used to emit '\n\n' on EVERY text `content_block_start` once
    // anything had streamed, "so responses don't run together". That broke
    // replies apart at arbitrary points, reported as line breaks everywhere,
    // even inside words:
    //
    //     The chat bat
    //
    //     ch has started another test run
    //
    // Removing it outright was wrong too, which only captured CLI output
    // showed (see the fixtures in __tests__/fixtures, taken from 2.1.280 with
    // --include-partial-messages):
    //
    //  - a plain three-paragraph answer arrives as ONE text block whose own
    //    '\n\n' are inside the deltas. Inserting anything here is the bug
    //    above;
    //  - a turn that talks, runs a tool, talks, runs another, talks arrives as
    //    three text blocks, NONE starting with a newline. Concatenated
    //    verbatim that reads "I'm about to check.It printed "hi"." — the
    //    running-together this separator was added for.
    //
    // What distinguishes them is what the renderer does. At a tool use it
    // starts a new message (`splitStreamingForTool`), so those three blocks
    // are already three separate messages on screen and a separator would
    // only put a blank line at the top of one. Blocks split by anything else
    // — thinking, most often — stay in the same message, and there a
    // separator is the only thing keeping them apart.
    //
    // So: separate consecutive text in one message, and only when the text so
    // far has actually finished a sentence. A block boundary that falls
    // mid-word or mid-clause is the model carrying on, and nothing may be
    // inserted into it.
    if (event?.type === 'content_block_start') {
      const blockType = event.content_block?.type;
      if (blockType === 'text' && this.hasEmittedText && this.needsBlockSeparator()) {
        this.callbacks.onChunk('\n\n');
      }
      this.lastStreamedBlockType = blockType ?? null;
    }

    if (event?.type === 'content_block_delta' && event?.delta?.type === 'text_delta') {
      const text = event.delta.text || '';
      this.hasEmittedText = true;
      // Only the tail matters, and only for the check above.
      if (text) this.streamedTail = (this.streamedTail + text).slice(-8);
      this.callbacks.onChunk(text);
    }
  }

  /**
   * Whether a text block starting now should be separated from the text
   * before it. See processStreamEvent for why each condition is here.
   */
  private needsBlockSeparator(): boolean {
    // The renderer already started a new message at the tool call.
    if (this.lastStreamedBlockType === 'tool_use') return false;
    // Already separated by the model's own newline.
    if (/\n\s*$/.test(this.streamedTail)) return false;
    // Mid-word or mid-clause: the model is continuing, not starting again.
    return /[.!?:;)\]}"'”’]\s*$/.test(this.streamedTail);
  }

  /**
   * Process system messages (init, status, task lifecycle, etc.)
   *
   * IMPORTANT: The SDK uses snake_case for all message fields.
   * We must use snake_case field names when reading from SDK messages.
   */
  private processSystemMessage(message: SDKMessage): void {
    const systemMsg = message as {
      subtype?: string;
      message?: string;
      slash_commands?: string[];
      tools?: string[];
      model?: string;
      // The permission mode in force: on 'init', and on 'status' when it changed.
      permissionMode?: string;
      // Used by both 'status' subtype (SDKStatus) and 'task_notification' subtype (task status)
      status?: string;
      // Task notification fields (SDK uses snake_case)
      task_id?: string;
      description?: string;
      summary?: string;
      output_file?: string;
      session_id?: string;
      error?: string;
      uuid?: string;
      // session_state_changed fields
      state?: 'idle' | 'running' | 'requires_action';
      // task_updated fields
      patch?: {
        status?: 'pending' | 'running' | 'completed' | 'failed' | 'killed';
        description?: string;
        error?: string;
        is_backgrounded?: boolean;
      };
      // task_progress fields
      last_tool_name?: string;
      usage?: { total_tokens?: number; tool_uses?: number; duration_ms?: number };
      // task_started / task_progress fields
      subagent_type?: string;
      // task_started: set when an agent, not the main conversation, started
      // the task. Not in sdk.d.ts; seen on the wire (2.1.280).
      owned_by_subagent?: boolean;
      // task_started, an agent's: 1 when the main conversation spawned it,
      // one more per agent above it.
      spawn_depth?: number;
      // compact_boundary: what of the conversation the compaction kept (SDKCompactBoundaryMessage)
      compact_metadata?: {
        preserved_segment?: unknown;
        preserved_messages?: unknown;
      };
      // background_tasks_changed: every live task after the change
      tasks?: {
        task_id: string;
        task_type: string;
        description: string;
        ambient?: boolean;
      }[];
      // model_refusal_fallback / model_refusal_no_fallback fields
      // (SDKModelRefusalFallbackMessage / SDKModelRefusalNoFallbackMessage)
      original_model?: string;
      fallback_model?: string;
      api_refusal_category?: string | null;
      api_refusal_explanation?: string | null;
      // task_started fields
      task_type?: string;
      skip_transcript?: boolean;
      // Set for commands and agents: false when the spawning call blocks on
      // the task (the foreground), true when it runs in the background.
      is_backgrounded?: boolean;
      // Present on task_started / task_notification / task_progress when the task
      // was spawned by a tool_use (e.g. Task/Agent tool). Links the task back to
      // its tool_use indicator so the renderer can dedupe.
      tool_use_id?: string;
    };

    // Every system message, raw, for tracing task flow — at info only for the
    // kinds nothing else logs. See ROUTINE_SYSTEM_SUBTYPES.
    const level = ROUTINE_SYSTEM_SUBTYPES.has(systemMsg.subtype ?? '') ? 'debug' : 'info';
    logger[level]('System message received', {
      subtype: systemMsg.subtype,
      allKeys: Object.keys(message),
      rawPreview: JSON.stringify(message).slice(0, 500),
    });

    // Handle init message - capture available slash commands and session ID
    if (systemMsg.subtype === 'init') {
      logger.info('SDK init received', {
        slashCommandCount: systemMsg.slash_commands?.length || 0,
        slashCommands: systemMsg.slash_commands,
        model: systemMsg.model,
        session_id: systemMsg.session_id,
      });

      // Emit session ID if present (for conversation continuity)
      // SDK uses snake_case: session_id
      if (systemMsg.session_id && this.callbacks.onSessionId) {
        logger.info('SDK session ID received', { session_id: systemMsg.session_id });
        this.callbacks.onSessionId(systemMsg.session_id);
      }

      // Report the model the CLI actually resolved for this session. This is
      // the authoritative answer to "what am I really running" — the caller
      // reconciles it against the user's selection.
      if (systemMsg.model) {
        this.callbacks.onModelReported?.(systemMsg.model, 'init');
      }

      // Process slash commands if present.
      //
      // The init message carries names only — no descriptions, aliases or
      // builtin markers — so this is a preliminary list that gets the names
      // into the autocomplete immediately. supportedCommands() follows with
      // the full rows and replaces it wholesale via updateSlashCommands().
      // Existing rows are therefore kept as they are: they may already be the
      // detailed ones, and overwriting them with a bare name would throw away
      // a description the user is reading.
      if (systemMsg.slash_commands) {
        const commandMap = new Map<string, SlashCommandInfo>();

        for (const cmd of this.cachedSlashCommands) {
          commandMap.set(cmd.name, cmd);
        }

        for (const name of systemMsg.slash_commands) {
          if (!commandMap.has(name)) {
            commandMap.set(name, { name, description: '', argumentHint: '' });
          }
        }

        this.cachedSlashCommands = Array.from(commandMap.values());
        logger.info('Recorded slash command names from init', {
          total: this.cachedSlashCommands.length,
          sdkCount: systemMsg.slash_commands.length,
        });
        // Emit slash commands to renderer
        this.callbacks.onSlashCommands(this.cachedSlashCommands);
      }
    }

    // Status messages: a note (a separator, not inline text) when the
    // session enters a status worth saying — compacting — and not again while
    // it stays there. A status is a state the CLI repeats, not an event: it
    // says "compacting" again every 30 s of a long compaction (a user's log,
    // CLI 2.1.280: three in 89 s, one note each), and ends it with `null`
    // and its `compact_result`. "requesting" is not said: the reply that
    // follows says it.
    if (systemMsg.subtype === 'status') {
      const status = systemMsg.status ?? null;
      if (status && status !== 'requesting' && status !== this.status) {
        this.callbacks.onSystemNote(status);
      }
      this.status = status;
    }

    if (systemMsg.subtype === 'compact_boundary') this.callbacks.onCompacted?.();

    if ((systemMsg.subtype === 'init' || systemMsg.subtype === 'status') && typeof systemMsg.permissionMode === 'string') {
      this.callbacks.onPermissionMode?.(systemMsg.permissionMode);
    }

    // The CLI swapped models because a safety classifier flagged the turn.
    // Interactive Claude Code shows a "Switch to <model>?" dialog here; an
    // embedded SDK consumer has no dialog host, so the CLI swaps silently and
    // this notice is the ONLY signal. The swap is persistent for the session.
    if (systemMsg.subtype === 'model_refusal_fallback') {
      const originalModel = systemMsg.original_model || '(unknown)';
      const fallbackModel = systemMsg.fallback_model || '(unknown)';
      logger.warn('Model substituted by CLI after refusal', {
        originalModel,
        fallbackModel,
        category: systemMsg.api_refusal_category,
        explanation: systemMsg.api_refusal_explanation,
      });
      this.callbacks.onModelSubstituted?.({
        originalModel,
        fallbackModel,
        category: systemMsg.api_refusal_category,
        explanation: systemMsg.api_refusal_explanation,
      });
    }

    // Refused with no retry — no fallback model configured, or per-category
    // routing declined it. The turn produced nothing; the model is unchanged.
    if (systemMsg.subtype === 'model_refusal_no_fallback') {
      const originalModel = systemMsg.original_model || '(unknown)';
      logger.warn('Model refused the turn with no fallback', {
        originalModel,
        category: systemMsg.api_refusal_category,
        explanation: systemMsg.api_refusal_explanation,
      });
      this.callbacks.onModelSubstituted?.({
        originalModel,
        fallbackModel: null,
        category: systemMsg.api_refusal_category,
        explanation: systemMsg.api_refusal_explanation,
      });
    }

    // Handle task notifications (background tasks/agents)
    // SDK sends task_notification when a background task completes/fails/stops
    if (systemMsg.subtype === 'task_notification' && systemMsg.task_id) {
      logger.info('Task notification received', {
        taskId: systemMsg.task_id,
        toolUseId: systemMsg.tool_use_id,
        status: systemMsg.status,
        description: systemMsg.description,
        summary: systemMsg.summary,
        error: systemMsg.error,
        outputFile: systemMsg.output_file,
      });

      const statusMap: Record<string, BackgroundTaskStatus> = {
        'running': 'running',
        'completed': 'completed',
        'failed': 'failed',
        'stopped': 'stopped',
      };

      // An empty string for a foreground task with no file of its own.
      if (systemMsg.output_file) this.taskOutputFiles.set(systemMsg.task_id, systemMsg.output_file);

      this.callbacks.onTaskNotification({
        taskId: systemMsg.task_id,
        status: statusMap[systemMsg.status || 'completed'] || 'completed',
        description: systemMsg.description,
        summary: systemMsg.summary,
        outputFile: systemMsg.output_file,
        sessionId: systemMsg.session_id,
        error: systemMsg.error,
        uuid: systemMsg.uuid,
        ...(systemMsg.tool_use_id && { toolUseId: systemMsg.tool_use_id }),
        ...(systemMsg.usage?.total_tokens !== undefined && { totalTokens: systemMsg.usage.total_tokens }),
        ...(systemMsg.usage?.tool_uses !== undefined && { toolUses: systemMsg.usage.tool_uses }),
      });
    }

    // Handle task_started — authoritative task start signal from SDK stream
    if (systemMsg.subtype === 'task_started' && systemMsg.task_id) {
      logger.info('Task started', {
        taskId: systemMsg.task_id,
        toolUseId: systemMsg.tool_use_id,
        description: systemMsg.description,
        taskType: systemMsg.task_type,
        skipTranscript: systemMsg.skip_transcript,
        ownedBySubagent: systemMsg.owned_by_subagent,
        spawnDepth: systemMsg.spawn_depth,
      });
      const isAgent = systemMsg.task_type === 'local_agent';
      if (isAgent && systemMsg.tool_use_id) {
        this.agentTaskByToolUse.set(systemMsg.tool_use_id, systemMsg.task_id);
      }
      if (!systemMsg.skip_transcript) {
        const parentTaskId = this.parentTaskOf(systemMsg.tool_use_id);
        // The CLI says so for a command (owned_by_subagent) and for an agent
        // (spawn_depth past 1), whether or not the agent itself is known here.
        const startedByAgent = systemMsg.owned_by_subagent === true || (systemMsg.spawn_depth ?? 1) > 1;
        this.callbacks.onTaskNotification({
          taskId: systemMsg.task_id,
          status: 'running',
          description: systemMsg.description,
          ...(systemMsg.tool_use_id && { toolUseId: systemMsg.tool_use_id }),
          ...(systemMsg.task_type && { taskType: isAgent ? 'agent' : 'command' }),
          ...(typeof systemMsg.is_backgrounded === 'boolean' && { backgrounded: systemMsg.is_backgrounded }),
          ...(systemMsg.subagent_type && { agentType: systemMsg.subagent_type }),
          ...(parentTaskId && { parentTaskId }),
          ...((parentTaskId || startedByAgent) && { startedByAgent: true }),
          ...(!isAgent && systemMsg.tool_use_id && this.commandCalls.get(systemMsg.tool_use_id)),
        });
      }
    }

    // Handle task_progress — the task's live row: what it is doing now, and
    // how far it has got.
    //
    // `description` here is the activity ("Reading notes.txt"), not what the
    // task is for, and `summary` is the model-written progress line when
    // agentProgressSummaries is on. Both used to be written over the task's
    // own description and summary, so the row lost what the task was and the
    // final summary slot held a progress line.
    if (systemMsg.subtype === 'task_progress' && systemMsg.task_id) {
      logger.debug('Task progress', {
        taskId: systemMsg.task_id,
        toolUseId: systemMsg.tool_use_id,
        description: systemMsg.description,
        summary: systemMsg.summary,
        lastToolName: systemMsg.last_tool_name,
        usage: systemMsg.usage,
      });
      const activity = systemMsg.summary || systemMsg.description;
      this.callbacks.onTaskNotification({
        taskId: systemMsg.task_id,
        status: 'running',
        ...(activity && { activity }),
        ...(systemMsg.subagent_type && { agentType: systemMsg.subagent_type }),
        ...(systemMsg.usage?.total_tokens !== undefined && { totalTokens: systemMsg.usage.total_tokens }),
        ...(systemMsg.usage?.tool_uses !== undefined && { toolUses: systemMsg.usage.tool_uses }),
        ...(systemMsg.tool_use_id && { toolUseId: systemMsg.tool_use_id }),
      });
    }

    // Handle background_tasks_changed — the authoritative live-task set.
    //
    // The incremental notifications above are the normal path, but any one of
    // them can be missed: the session is replaced, the subprocess is swapped,
    // or the ID remapping does not line up. Nothing then moves the task out of
    // 'running', and the panel shows it running forever — the symptom being a
    // task with a duration measured in hours. This message exists to close
    // that hole, and carries REPLACE semantics.
    if (systemMsg.subtype === 'background_tasks_changed' && Array.isArray(systemMsg.tasks)) {
      const tasks: LiveBackgroundTask[] = systemMsg.tasks.map((task) => ({
        taskId: task.task_id,
        taskType: task.task_type,
        description: task.description,
        ambient: task.ambient === true,
      }));
      logger.debug('Live background tasks changed', {
        count: tasks.length,
        taskIds: tasks.map((t) => t.taskId),
      });
      this.callbacks.onLiveBackgroundTasks?.(tasks);
    }

    // Handle task_updated — patch-style status changes
    if (systemMsg.subtype === 'task_updated' && systemMsg.task_id && systemMsg.patch) {
      const patch = systemMsg.patch;
      logger.info('Task updated', { taskId: systemMsg.task_id, patch });
      const statusMap: Record<string, BackgroundTaskStatus> = {
        'running': 'running',
        'completed': 'completed',
        'failed': 'failed',
        'killed': 'stopped',
      };
      const backgrounded = typeof patch.is_backgrounded === 'boolean'
        ? { backgrounded: patch.is_backgrounded }
        : {};
      if (patch.status && statusMap[patch.status]) {
        this.callbacks.onTaskNotification({
          taskId: systemMsg.task_id,
          status: statusMap[patch.status],
          ...(patch.description && { description: patch.description }),
          ...(patch.error && { error: patch.error }),
          ...backgrounded,
        });
      } else if (patch.is_backgrounded === true) {
        // A foreground task moved to the background, which the CLI sends as
        // a patch of that flag alone. Only a running task can be moved, so
        // the task is running.
        this.callbacks.onTaskNotification({
          taskId: systemMsg.task_id,
          status: 'running',
          backgrounded: true,
        });
      }
    }

    // Handle session_state_changed — authoritative turn-over signal.
    //
    // Backstop for the spinner. Turn completion is normally driven by `result`
    // messages, but any result we decline to treat as turn-ending (background
    // origin) or that never arrives (interrupt, error, a harness path that
    // closes the turn without one) would otherwise leave the UI spinning with
    // nothing running. 'idle' means the CLI considers the session finished and
    // is waiting on input, so it is safe to clear the busy state — quietly,
    // without the "Query Complete" notification, which stays tied to a real
    // user-originated result.
    if (systemMsg.subtype === 'session_state_changed') {
      logger.info('[turn] session state', { state: systemMsg.state });
      if (systemMsg.state === 'idle') {
        this.callbacks.onSessionIdle?.();
      } else if (systemMsg.state === 'running') {
        this.callbacks.onSessionRunning?.();
      }
    }

    // Emit other system messages as system notes
    if (systemMsg.message) {
      this.callbacks.onSystemNote(systemMsg.message);
    }
  }

}

/**
 * The agent an Agent/Task call ran, from the call's structured result
 * (AgentOutput): its id, and whether it was launched into the background or
 * ran to completion in the foreground. Undefined for any other outcome — a
 * remote launch, say — which ran no agent here to show.
 */
export function agentRunOf(toolUseResult: unknown): AgentRun | undefined {
  if (!toolUseResult || typeof toolUseResult !== 'object') return undefined;
  const { agentId, status } = toolUseResult as { agentId?: unknown; status?: unknown };
  if (typeof agentId !== 'string' || !agentId) return undefined;
  if (status === 'completed') return { id: agentId, background: false };
  if (status === 'async_launched') return { id: agentId, background: true };
  return undefined;
}

/**
 * The running agent a SendMessage left its message for, to read at its next
 * tool round, from the call's structured result; undefined when it left none
 * waiting.
 *
 * Not typed by the SDK; measured on CLI 2.1.280. A message to a running
 * agent is answered `{ success: true, pin: { id } }`, `id` the agent's (its
 * task's) id, and waits until the agent's next tool round. One to an agent
 * that had finished resumes it with the message as its prompt — read at once
 * — and is answered with `resumedAgentId` as well: nothing waits. Its
 * `message` is prose, never read.
 */
export function queuedForAgentOf(toolUseResult: unknown): string | undefined {
  if (!toolUseResult || typeof toolUseResult !== 'object') return undefined;
  const { success, pin, resumedAgentId } = toolUseResult as { success?: unknown; pin?: { id?: unknown }; resumedAgentId?: unknown };
  if (success !== true || resumedAgentId !== undefined) return undefined;
  return typeof pin?.id === 'string' && pin.id ? pin.id : undefined;
}

/**
 * Extract the SDK-assigned task ID from a TaskCreate tool_result content field.
 *
 * Handles the shapes tool_result content can take:
 *  - a plain object (from `JSON.stringify(...)` fallback in the SDK)
 *  - an array of text blocks whose concatenated text is JSON
 *  - a plain JSON string
 *  - a plain human-readable string like `"Task #3 created successfully: <subject>"`
 *
 * The CLI currently delivers the human-readable form (matches the SDK's
 * TaskCreateOutput type at the API level but is flattened to text in the
 * tool_result wire), so the text-pattern fallback is the load-bearing path in
 * practice — without it every TaskUpdate misses its target (item stays keyed
 * by tool_use_id, TaskUpdate looks up by "3", panel is stuck at 0/N done).
 */
export function extractTaskCreateId(toolUseResult: unknown): string | undefined {
  if (!toolUseResult || typeof toolUseResult !== 'object') return undefined;
  const task = (toolUseResult as { task?: { id?: unknown } }).task;
  return task && typeof task.id === 'string' ? task.id : undefined;
}

/**
 * The job a CronCreate call made, from its structured result
 * (CronCreateOutput: `{ id, humanSchedule, recurring, durable? }`).
 */
export function extractCronJob(toolUseResult: unknown): CreatedCronJob | undefined {
  if (!toolUseResult || typeof toolUseResult !== 'object') return undefined;
  const { id, humanSchedule, durable } = toolUseResult as { id?: unknown; humanSchedule?: unknown; durable?: unknown };
  if (typeof id !== 'string' || typeof humanSchedule !== 'string') return undefined;
  return { id, humanSchedule, durable: durable === true };
}

const TASK_LIST_STATUSES: ReadonlySet<string> = new Set(['pending', 'in_progress', 'completed']);

/**
 * Claude Code's task list, from a TaskList call's structured result
 * (TaskListOutput: `{ tasks: [{ id, subject, status, … }] }`). Undefined
 * unless that is what it is: a task without a string id and subject, or
 * with a status the tool does not state, makes the whole answer unusable
 * rather than a partial list the panel would take for the whole.
 */
export function extractTaskListSnapshot(toolUseResult: unknown): TaskListSnapshotItem[] | undefined {
  if (!toolUseResult || typeof toolUseResult !== 'object') return undefined;
  const tasks = (toolUseResult as { tasks?: unknown }).tasks;
  if (!Array.isArray(tasks)) return undefined;
  const items: TaskListSnapshotItem[] = [];
  for (const task of tasks as Array<{ id?: unknown; subject?: unknown; status?: unknown }>) {
    if (typeof task?.id !== 'string' || typeof task.subject !== 'string'
      || typeof task.status !== 'string' || !TASK_LIST_STATUSES.has(task.status)) {
      return undefined;
    }
    items.push({ id: task.id, subject: task.subject, status: task.status as TaskListSnapshotItem['status'] });
  }
  return items;
}

export default SDKMessageHandler;

/**
 * Shared types used across main, preload, and renderer processes
 */

import { defaultSandboxPreferences, type ProjectSandboxLists, type SandboxPreferences } from './sandbox';
import type { ClaudeCodePromptMode, ProjectSystemPrompt, SystemPromptChoice } from './system-prompt';

/**
 * Role of a message in the chat conversation
 * - user: Message from the user
 * - assistant: Message from Claude AI
 * - system: System notification or instruction
 */
export type MessageRole = 'user' | 'assistant' | 'system';

/**
 * Information about a slash command from the Claude SDK
 */
export interface SlashCommandInfo {
  /** Command name (without leading slash) */
  name: string;
  /** Description of what the command does */
  description: string;
  /** Hint for command arguments */
  argumentHint: string;
  /**
   * Alternate names that resolve to this command, from the SDK row — e.g.
   * `/cost` and `/stats` both resolve to `/usage`. Kept so the autocomplete
   * can offer an alias the user types and so resolution matches the CLI's.
   */
  aliases?: string[];
  /**
   * True when the command is Claude Code's own; absent for one defined by a
   * user, project, plugin or MCP server. Rows can share a name, and a marked
   * row wins — see findCommand in shared/slash-commands.ts, which implements
   * the SDK's documented rule.
   */
  builtin?: boolean;
}

/**
 * A subagent the current session can delegate to, as the SDK reports it.
 *
 * Covers Claude Code's own agents, the project's `.claude/agents/*.md`, your
 * personal ones and any a plugin defines — the same single source of truth
 * that SlashCommandInfo comes from. The SDK does not report where an agent is
 * defined, so a file path has to be resolved separately when one is needed.
 */
export interface AgentInfo {
  /** Agent type identifier, e.g. "Explore". */
  name: string;
  /** When to use this agent. */
  description: string;
  /**
   * Model it runs on: an alias, a model ID, or 'inherit' for the parent's.
   * Absent means the configured default subagent model, else the parent's.
   */
  model?: string;
}

/**
 * Information about an available Claude model from the SDK
 */
export interface ModelInfo {
  /** Model identifier to use in API calls */
  value: string;
  /**
   * Canonical wire model ID this row resolves to (e.g. `opus` → `claude-opus-4-8`).
   * Supplied by the SDK so a host can match a persisted alias against the
   * concrete model the CLI actually reports running.
   */
  resolvedModel?: string;
  /** Human-readable display name */
  displayName: string;
  /** Description of the model's capabilities */
  description?: string;
  /**
   * Whether this model accepts a reasoning-effort level at all. Reported by
   * the SDK, or by the main process's model catalog for the versions it leaves
   * out; absent on a version neither knows, which @shared/effort treats as
   * "unknown", not "no".
   */
  supportsEffort?: boolean;
  /**
   * The effort levels this model accepts, from the same source. The set is
   * genuinely per-model: `xhigh` arrived with Opus 4.7, and Haiku 4.5 takes no
   * effort at all.
   */
  supportedEffortLevels?: EffortLevel[];
  /**
   * Whether this model can be asked not to think. False for the models that
   * always do; absent when nothing is known about it. See @shared/thinking.
   */
  supportsThinkingOff?: boolean;
}

/**
 * Inline tool use indicator shown in the message stream.
 * Links to a PendingAction for approval status tracking.
 */
export interface ToolUseInfo {
  /** The action ID (links to PendingAction) */
  actionId: string;
  /** Tool name (e.g., 'Bash', 'Read', 'Write', 'Edit') */
  toolName: string;
  /** Short description (e.g., "Read file: /path/to/file.ts") */
  description: string;
  /**
   * Current status. `expired`: an ask nobody answered while the command
   * behind it waited (a sandbox network ask, RunningCommands) — answered
   * "not allowed" for the user, never rejected by them.
   */
  status: 'pending' | 'approved' | 'rejected' | 'expired' | 'executed' | 'failed';
  /** SDK tool_use block ID (toolu_xxx) — correlates with tool_result */
  toolUseBlockId?: string;
  /** Raw input parameters from the tool_use block */
  input?: Record<string, unknown>;
  /** Path to temp file containing tool output (lazy-loaded on click) */
  outputFile?: string;
  /** SDK tool_use ID of the parent Agent/Task tool that spawned this sub-agent.
   *  Set on tool_use messages emitted from inside a sub-agent so the renderer
   *  can group them under the parent agent invocation. */
  parentToolUseId?: string;
  /**
   * The task this call ran, as a task record: an Agent/Task call's agent (its
   * id is `agentId` on the call's structured result), or a command running
   * in the background — launched there, or moved there once it had started.
   * How it stands as of the last save, brought up to date from the tracked
   * task the way a task row is.
   *
   * The call is the task's one row in the discussion: it shows how the task
   * stands, and clicking it opens the task's view — an agent's transcript, a
   * command's output. The tracked task does not outlive the app, so without
   * this a reopened conversation could not say how such a task ended: its
   * call finishes as soon as the task is launched.
   */
  task?: BackgroundTaskInfo;
  /**
   * When the user approved the call, for one that waited on approval: it ran
   * from then, not from when Claude made it. A call that needed no approval
   * started when its message was made (the message's timestamp).
   */
  startedAt?: number;
  /**
   * When the call finished: reported executed or failed, or its result came
   * back, whichever first. Absent while it runs, on one that never ran, and
   * on calls saved before this was recorded.
   */
  completedAt?: number;
  /** On a call the user denied: the reason they gave Claude, if any. */
  denyReason?: string;
}

/** Data emitted for every tool_use block in assistant messages */
export interface ToolCaptureData {
  toolUseBlockId: string;
  toolName: string;
  input: Record<string, unknown>;
  description: string;
  /** SDK parent_tool_use_id — present on tool_use blocks emitted from sub-agents */
  parentToolUseId?: string;
}

/** The agent an Agent/Task call ran; see ToolResultData.agent. */
export interface AgentRun {
  id: string;
  background: boolean;
}

/** Data emitted when a tool result is captured and written to disk */
export interface ToolResultData {
  toolUseBlockId: string;
  outputFile: string;
  /** SDK-assigned task ID when this result belongs to a TaskCreate call.
   *  Extracted in the main process from the raw structured tool result and
   *  passed here so the renderer can key its task-list state deterministically
   *  without re-parsing joined text. */
  taskListId?: string;
  /**
   * Claude Code's task list as a TaskList call answered it, from the call's
   * structured result: every task, with the id Claude Code gave it. Its text
   * is prose ("#16 [completed] …"), never read.
   */
  taskList?: TaskListSnapshotItem[];
  /**
   * The agent an Agent/Task call ran, from its structured result: its id,
   * and whether it was launched into the background (`async_launched`)
   * rather than run to completion in the foreground (`completed`).
   * See ToolUseInfo.task.
   */
  agent?: AgentRun;
  /**
   * A SendMessage's: the id of the running agent it left its message for,
   * which the agent reads at its next tool round. Absent when nothing waits —
   * a message to a finished agent resumes it, the message its prompt.
   */
  queuedForAgent?: string;
  /** SDK parent_tool_use_id — present on the results of calls made inside sub-agents. */
  parentToolUseId?: string;
  /**
   * Images this tool produced — a Read of an image file, a rendered PDF page.
   * References, not bytes: they were stored in the main process before this
   * was sent, and the renderer fetches the bytes by id when it draws them.
   */
  images?: MessageImage[];
}

/**
 * Inline background task indicator shown in the message stream.
 *
 * The stored record of a task, not its live state: while the app tracks the
 * task, the row is displayed from the store's BackgroundTask, and it is
 * brought up to date from it whenever the conversation is saved. The fields
 * below are what the row still has to say once nothing tracks the task any
 * more — after a restart.
 */
export interface BackgroundTaskInfo {
  /** The task ID (links to BackgroundTask in store) */
  taskId: string;
  /** Short description of the task */
  description: string;
  /** Status as of the last save */
  status: BackgroundTaskStatus;
  /** Summary text when completed */
  summary?: string;
  /** Error message when failed */
  error?: string;
  /** Output file path, so the details can still show the output */
  outputFile?: string;
  /** Unix timestamps bounding the task, so the details can give its duration */
  startedAt?: number;
  completedAt?: number;
  /**
   * tool_use block id of the tool that spawned this task, when it had one.
   *
   * Carried so this row can stand in for that tool_use as a parent. Tool calls
   * made by the task name it in their `parentToolUseId`, and if nothing in the
   * message list provides it they are orphaned — which used to mean they were
   * promoted into the main conversation and read as Claude's own work.
   */
  toolUseId?: string;
}

/**
 * Represents a single message in the chat conversation
 */
/** The image media types the Anthropic API accepts. */
export const IMAGE_MEDIA_TYPES = [
  'image/jpeg', 'image/png', 'image/gif', 'image/webp',
] as const;
export type ImageMediaType = (typeof IMAGE_MEDIA_TYPES)[number];

/**
 * An image belonging to a message — a REFERENCE to it, never its bytes.
 *
 * The bytes live in the image store on disk (see ImageStore) and are fetched
 * by id when something actually needs to show them. That split is not
 * incidental: a screenshot is one to three megabytes of base64, a
 * conversation file is read and parsed whole on every `get()` — which
 * `update()` does before every write — and the renderer holds a window of
 * messages whose size is deliberately bounded. Putting bytes on a message
 * would undo all of that on every save.
 */
export interface MessageImage {
  /** Identifies the bytes in the conversation's image store. */
  id: string;
  mediaType: ImageMediaType;
  /** Size of the stored bytes, for showing and for limits. */
  byteSize: number;
  width?: number;
  height?: number;
  /**
   * Where it came from: the user attached it, or a tool produced it (a Read
   * of an image file, a rendered PDF page). Shown differently, and only the
   * user's are sent back up as input.
   */
  origin: 'user' | 'tool';
  /** For a tool image, the path or name it came from, when known. */
  label?: string;
}

export interface ChatMessage {
  /** Unique identifier for the message */
  id: string;
  /** Role of the message sender */
  role: MessageRole;
  /** Text content of the message */
  content: string;
  /**
   * Images attached to this message, as references. Absent on the
   * overwhelming majority of messages, so it costs nothing to carry.
   */
  images?: MessageImage[];
  /** Unix timestamp when the message was created */
  timestamp: number;
  /** Whether the message is currently being streamed */
  isStreaming?: boolean;
  /** If set, this message represents an inline tool use indicator */
  toolUse?: ToolUseInfo;
  /** If set, this message represents an inline background task indicator */
  backgroundTask?: BackgroundTaskInfo;
  /**
   * For a user message that started a turn, the uuid it was sent under —
   * which Claude Code files that turn's file checkpoint under.
   *
   * It is what a rewind targets, so only messages carrying one can be rewound
   * to — which excludes slash commands and messages sent into a running turn
   * (neither gets a checkpoint), and anything sent before the send returned
   * this uuid.
   */
  turnUuid?: string;
  /**
   * When the conversation was rewound to a point before this message: Claude
   * Code no longer has it, and the discussion shows it greyed. Kept rather
   * than removed, so what happened can still be read. Never a point to
   * rewind to. A message rewound away twice keeps the first time.
   */
  rewoundAt?: number;
  /** On the prompt a rewind went back to: what that rewind did. */
  rewind?: RewindRecord;
}

/**
 * A rewind of the conversation, as the discussion says it happened: kept on
 * the prompt it went back to, where the discussion draws a divider.
 */
export interface RewindRecord {
  at: number;
  /**
   * The files restored with it; absent when files were not asked for —
   * empty when none differed from the checkpoint.
   */
  files?: {
    changed: string[];
    insertions: number;
    deletions: number;
    /** Left alone as links or unreadable backups: the restore was partial. */
    skippedLinks?: number;
  };
}

// Tool use / Action types

/**
 * Type of action that can be performed by Claude
 * - file-edit: Modify an existing file
 * - file-create: Create a new file
 * - file-delete: Delete an existing file
 * - bash-command: Execute a bash command
 * - read-file: Read the contents of a file
 * - ask-user-question: Claude is asking the user a multiple-choice question
 */
export type ActionType = 'file-edit' | 'file-create' | 'file-delete' | 'bash-command' | 'read-file' | 'ask-user-question' | 'generic-tool';

/**
 * Current status of an action in its lifecycle
 * - pending: Waiting for user approval
 * - approved: User has approved the action
 * - rejected: User has rejected the action
 * - expired: Not answered while it could still matter (a network ask whose
 *   command finished): its card says "Timed out", then closes
 * - executed: Action has been successfully executed
 * - failed: Action execution failed
 */
export type ActionStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'executed' | 'failed';

/** A call's status once its ask is allowed: see IPC_CHANNELS.CLAUDE_TOOL_ALLOWED. */
export type AllowedToolStatus = Extract<ToolUseInfo['status'], 'approved' | 'executed'>;

/**
 * Details for editing an existing file
 */
export interface FileEditDetails {
  /** Path to the file to edit */
  filePath: string;
  /** Original content of the file before editing */
  originalContent?: string;
  /** New content to write to the file */
  newContent: string;
  /** Visual diff of the changes */
  diff?: string;
}

/**
 * Details for creating a new file
 */
export interface FileCreateDetails {
  /** Path where the new file will be created */
  filePath: string;
  /** Content to write to the new file */
  content: string;
}

/**
 * Details for deleting a file
 */
export interface FileDeleteDetails {
  /** Path to the file to delete */
  filePath: string;
}

/**
 * Details for executing a bash command
 */
export interface BashCommandDetails {
  /** The bash command to execute */
  command: string;
  /** Directory where the command should be executed */
  workingDirectory: string;
}

/**
 * Details for reading a file
 */
export interface ReadFileDetails {
  /** Path to the file to read */
  filePath: string;
}

/**
 * A single selectable option in an AskUserQuestion.
 * Mirrors the SDK's AskUserQuestionInput option shape.
 */
export interface AskUserQuestionOption {
  /** Display label shown on the button */
  label: string;
  /** Explanation of the option's implication */
  description: string;
  /** Optional preview content (markdown or html). Renders in side-by-side preview pane. */
  preview?: string;
}

/**
 * A single question in an AskUserQuestion call.
 * Mirrors the SDK's AskUserQuestionInput question shape.
 */
export interface AskUserQuestionEntry {
  /** Complete question text */
  question: string;
  /** Short chip-style header (≤12 chars) */
  header: string;
  /** Available options (2-4 entries) */
  options: AskUserQuestionOption[];
  /** Whether multiple options can be selected */
  multiSelect: boolean;
}

/**
 * Details for an AskUserQuestion action.
 *
 * When `truncated` is true, the underlying channel-mode payload was clipped by
 * Claude Code's 200-char input_preview limit and we couldn't reconstruct the
 * structured questions/options. UI should fall back to showing `description`
 * with a free-text answer field.
 */
export interface AskUserQuestionDetails {
  /** The structured questions (empty when truncated) */
  questions: AskUserQuestionEntry[];
  /** Whether the payload was truncated by the channel preview limit */
  truncated: boolean;
  /** Fallback description shown when truncated (from Claude Code's `description` field) */
  fallbackDescription?: string;
}

/**
 * A single answer the user selected for an AskUserQuestion.
 * - For non-multiSelect: a single label, or free-text from "Other".
 * - For multiSelect: comma-separated labels (matching the SDK's expected shape).
 */
export interface AskUserQuestionAnswer {
  /** The question text (matches the question field, used as key in the SDK output) */
  question: string;
  /** The answer string (single label, free text, or comma-separated for multiSelect) */
  answer: string;
  /** Optional preview content of the chosen option */
  preview?: string;
  /** Optional free-text notes the user added */
  notes?: string;
}

/**
 * A scalar/string field extracted from a tool input for compact display.
 */
export interface GenericToolField {
  /** Display label (e.g. "file_path", "path") */
  label: string;
  /** String value (already coerced) */
  value: string;
  /** True when the value is multi-line and should render as a `<pre>` block */
  multiline: boolean;
}

/**
 * Details for a generic tool that isn't one of the well-known built-ins
 * (Edit/Write/Bash/Read/Glob/Grep). Replaces the old behaviour of stuffing
 * `JSON.stringify(input)` into the bash-command template.
 *
 * The parser extracts a primary text field (command/script/query/prompt/...),
 * the input's own `description` string (if any), and the remaining scalar
 * fields as `secondaryFields`. The full raw object is preserved in `rawInput`
 * for an optional "show raw" disclosure.
 */
export interface GenericToolDetails {
  /** Original tool input object (unmodified) */
  rawInput: Record<string, unknown>;
  /** Tool description from the input.description field, if any */
  inputDescription?: string;
  /** Primary content (the "command", "script", "prompt", "query"…) */
  primaryText?: { label: string; content: string };
  /** Other scalar inputs (file paths, URLs, IDs…) */
  secondaryFields: GenericToolField[];
  /** Complex (object/array) fields rendered as compact JSON */
  jsonFields: { label: string; json: string }[];
  /** True when the source payload was truncated (channel-mode preview cap) */
  truncated?: boolean;
}

/**
 * Renderer → main response for an AskUserQuestion request.
 * Sent over CLAUDE_USER_QUESTION_ANSWER IPC.
 */
export interface AskUserQuestionResponse {
  /** Conversation the question belongs to */
  conversationId: string;
  /** ID of the pending action being answered */
  actionId: string;
  /** Per-question answers in the same order as the original questions */
  answers: AskUserQuestionAnswer[];
  /** Whether the user cancelled (no answer provided) */
  cancelled?: boolean;
}

/**
 * Union type of all possible action details
 */
export type ActionDetails = FileEditDetails | FileCreateDetails | FileDeleteDetails | BashCommandDetails | ReadFileDetails | AskUserQuestionDetails | GenericToolDetails;

/**
 * The scope at which a permission rule applies
 * - session: Only for the current session (temporary)
 * - project: For this project directory (stored in project settings)
 * - global: For all projects (stored in user settings)
 */
export type PermissionScope = 'session' | 'project' | 'global';

/**
 * A single scope option presented to the user in the permission approval UI.
 * Each option maps to a set of SDK PermissionUpdate suggestions for that scope.
 */
/**
 * Which of a scope's options: the whole tool (default, absent), `narrow` —
 * only what the CLI itself suggested, e.g. this exact command — or, on a
 * sandboxed command's network ask, `all-network`: every host, where the
 * scope's default option is the host asked for (ALL_NETWORK_RULE_CONTENT).
 * On a file tool's ask: `folder` — the file's folder added to the folders
 * Claude may change (PermissionScopeOption.folders) — and `edit-mode`:
 * switching the discussion to edit without asking, which the renderer does
 * in the open (DiscussionSettings.editWithoutAsking) before allowing the
 * write once.
 */
export const PERMISSION_OPTION_VARIANTS = ['narrow', 'all-network', 'folder', 'edit-mode'] as const;
export type PermissionOptionVariant = typeof PERMISSION_OPTION_VARIANTS[number];

export interface PermissionScopeOption {
  /** How far the option reaches */
  scope: PermissionScope;
  /** Which kind of option: see PermissionOptionVariant. */
  variant?: PermissionOptionVariant;
  /**
   * What it allows, in a sentence written from exactly what it grants
   * (claude/grant-label): "Allow any Bash command in this discussion".
   */
  label: string;
  /** A `folder` option's folders. */
  folders?: string[];
}

/** The options an ask offers besides allowing it once (claude/PermissionManager). */
export interface PermissionSuggestionInfo {
  /** Narrower first; each one item of the menu from the card's Allow arrow. */
  scopeOptions: PermissionScopeOption[];
}

/**
 * Something Claude Code will do later in a discussion's session: a cron job
 * (CronCreate, /loop) or a one-shot wake-up (ScheduleWakeup). As the SDK's
 * Stop hook lists it at the end of every turn (`session_crons`), with what
 * the call that made it said, when this app saw it.
 */
export interface SessionSchedule {
  id: string;
  /**
   * Cron expression in local time ("*\/5 * * * *"). A one-shot wake-up's
   * encodes its single fire time ("54 1 * * *").
   */
  schedule: string;
  /** False for a one-shot wake-up, true for a job firing on every match. */
  recurring: boolean;
  /** What it sends when it fires (capped by the CLI at 1000 characters). */
  prompt: string;
  /**
   * When it was first listed, in epoch milliseconds. A one-shot's expression
   * matches every day ("54 1 * * *"): it fires at the first match after this.
   */
  since: number;
  /** How CronCreate described it ("Every 5 minutes"). */
  humanSchedule?: string;
  /** Kept by Claude Code across restarts of the session (CronCreate durable). */
  durable?: boolean;
  /**
   * No Claude process runs the discussion: nothing fires until it runs
   * again. Only durable jobs are kept then — the others ended with it.
   */
  paused?: boolean;
}

interface SessionPermissionBase {
  /** Unique identifier for this cached permission */
  id: string;
  /** Human-readable description of the permission */
  description: string;
  /** When this permission was granted */
  grantedAt: number;
  /**
   * Granted while the discussion ran sandboxed, in answer to a shell command
   * (Bash, PowerShell): it is in force inside the sandbox only, so not while
   * the discussion runs without it (entryInForce). A shell rule allows
   * commands that were confined when it was given; a directory given with
   * it — the folder the command wrote to — lets such commands change files
   * there unasked once out of it.
   */
  sandboxed?: boolean;
}

/**
 * A permission granted "for this session" in a discussion, as the main
 * process keeps it (SessionPermissionCache) and the discussion saves it.
 *
 * - `rule`: an allow rule, which the CLI matches: the whole tool without
 *   `ruleContent`, otherwise only what the rule covers (`Bash(npm test *)`).
 * - `directory`: a directory added to the session's working directories.
 */
export type SessionPermissionEntry =
  | (SessionPermissionBase & {
    kind: 'rule';
    /** The tool the rule allows (e.g., 'Bash', 'WebFetch') */
    toolName: string;
    /** What of the tool it allows, in the CLI's rule syntax; absent for the whole tool */
    ruleContent?: string;
  })
  | (SessionPermissionBase & {
    kind: 'directory';
    directory: string;
  });

/**
 * A tool allowed without asking, and where: for this discussion ('session'),
 * saved for its project, or everywhere. Without `ruleContent`, the tool
 * whole — any command of a shell; with it, what the rule covers
 * (`npm test *`).
 */
export interface ToolGrant {
  toolName: string;
  ruleContent?: string;
  scope: PermissionScope;
}

/**
 * Which project settings file a project permission lives in.
 * - local: `.claude/settings.local.json` — per-user, where "Allow in project" writes
 * - shared: `.claude/settings.json` — usually committed, so it is shown but not edited
 */
export type ProjectPermissionSource = 'local' | 'shared';

/**
 * A project-scoped allow entry read from a project settings file.
 * `value` is the string exactly as stored, and together with `kind` and
 * `source` it identifies the entry for revocation.
 */
export interface ProjectPermissionEntry {
  /** `rule` comes from `permissions.allow`, `directory` from `permissions.additionalDirectories` */
  kind: 'rule' | 'directory';
  /** Raw stored value, e.g. `Bash(npm test)`, `Write` or `/srv/data` */
  value: string;
  /** Tool the rule applies to (rules only) */
  toolName?: string;
  /** Rule specifier inside the parentheses, if any (rules only) */
  ruleContent?: string;
  source: ProjectPermissionSource;
}

/**
 * Context about WHY a permission was requested (from SDK CanUseTool options).
 * Helps the user understand what triggered the permission prompt.
 */
export interface PermissionContext {
  /** The specific path that was blocked (e.g., "/etc/passwd") */
  blockedPath?: string;
  /** Human-readable reason from the SDK (e.g., "Bash command tries to access path outside allowed directories") */
  decisionReason?: string;
}

/**
 * Base interface for all action types
 */
interface BaseAction {
  /** Unique identifier for the action */
  id: string;
  /** Name of the tool used for this action */
  toolName: string;
  /** Human-readable description of the action */
  description: string;
  /** Raw input parameters for the action */
  input: Record<string, unknown>;
  /** Current status of the action */
  status: ActionStatus;
  /** Unix timestamp when the action was created */
  timestamp: number;
  /** Info about what "always allow" will do (from SDK suggestions) */
  permissionInfo?: PermissionSuggestionInfo;
  /** Context about why this permission was requested */
  permissionContext?: PermissionContext;
  /**
   * The tool_use block this ask is about (the SDK's `toolUseID`): the one
   * call in the discussion whose row the ask belongs to. Absent where the
   * asker does not say (channel mode's terminal prompt). A sandbox network
   * ask carries an id of its own, matching no call.
   */
  toolUseBlockId?: string;
  /**
   * Answered by allow or deny alone: no reason can go with a deny, so the
   * card offers none (channel mode: Claude Code's permission verdict carries
   * only the behavior).
   */
  verdictOnly?: boolean;
  /**
   * The CLI asked that this be allowed once at most, with no "don't ask
   * again" choice: the rule it would write grants more than this action
   * (the SDK's `suppressAlwaysAllowRule`).
   */
  onceOnly?: boolean;
  /** Set for a shell command (Bash, PowerShell): how it will run. See ShellRunContext. */
  shell?: ShellRunContext;
  /**
   * Set when a sandboxed command asks to reach a host not allowed yet
   * (SANDBOX_NETWORK_TOOL): the host.
   */
  networkHost?: string;
}

/**
 * How a shell command the card asks about will run: in the discussion's
 * sandbox (only its folder writable, only allowed hosts reachable) or not
 * (as the user, anywhere on the computer). See @shared/sandbox.
 */
export interface ShellRunContext {
  sandboxed: boolean;
  /**
   * Claude asked to run it outside the sandbox (`dangerouslyDisableSandbox`).
   * A sandboxed discussion does not allow that: it runs inside all the same.
   */
  escapeRefused?: boolean;
}

/**
 * Action for editing an existing file
 */
export interface FileEditAction extends BaseAction {
  type: 'file-edit';
  details: FileEditDetails;
}

/**
 * Action for creating a new file
 */
export interface FileCreateAction extends BaseAction {
  type: 'file-create';
  details: FileCreateDetails;
}

/**
 * Action for deleting a file
 */
export interface FileDeleteAction extends BaseAction {
  type: 'file-delete';
  details: FileDeleteDetails;
}

/**
 * Action for executing a bash command
 */
export interface BashCommandAction extends BaseAction {
  type: 'bash-command';
  details: BashCommandDetails;
}

/**
 * Action for reading a file
 */
export interface ReadFileAction extends BaseAction {
  type: 'read-file';
  details: ReadFileDetails;
}

/**
 * Action for a tool that has no dedicated specialised renderer (most MCP
 * tools, custom commands, etc.). Replaces the legacy default-case behaviour
 * of dumping `JSON.stringify(input)` into a bash-command card.
 */
export interface GenericToolAction extends BaseAction {
  type: 'generic-tool';
  details: GenericToolDetails;
}

/**
 * Action for surfacing an AskUserQuestion to the user.
 *
 * Unlike permission actions, this is NOT an approval gate — the user must
 * provide an answer, not just allow/deny. The renderer responds via
 * CLAUDE_USER_QUESTION_ANSWER (not CLAUDE_APPROVE/REJECT).
 */
export interface AskUserQuestionAction extends BaseAction {
  type: 'ask-user-question';
  details: AskUserQuestionDetails;
}

/**
 * Discriminated union of all possible pending actions
 * Allows type-safe narrowing based on the 'type' field
 */
export type PendingAction = FileEditAction | FileCreateAction | FileDeleteAction | BashCommandAction | ReadFileAction | AskUserQuestionAction | GenericToolAction;

/**
 * Response from renderer for action approval
 */
export interface ActionResponse {
  /** Conversation ID this action belongs to */
  conversationId: string;
  /** ID of the action being responded to */
  actionId: string;
  /** Whether the user approved the action */
  approved: boolean;
  /** Modified input parameters if user edited them */
  updatedInput?: Record<string, unknown>;
  /** Whether to automatically approve similar actions in the future */
  alwaysAllow?: boolean;
  /** Which permission scope the user chose (session/project/global).
   *  When set, only suggestions matching this scope are applied. */
  chosenScope?: PermissionScope;
  /** Which of that scope's options, when it has two. */
  chosenVariant?: PermissionOptionVariant;
  /**
   * On a deny: the user's reason, typed beside the Deny button — what Claude
   * is told to do instead. See PermissionManager's deniedMessage.
   */
  denyMessage?: string;
}

// File system types

/**
 * Type of file system node
 * - file: Regular file
 * - directory: Directory/folder
 */
export type FileNodeType = 'file' | 'directory';

/**
 * Represents a node in the file system tree
 */
export interface FileNode {
  /** Name of the file or directory */
  name: string;
  /** Full path to the file or directory */
  path: string;
  /** Type of the node */
  type: FileNodeType;
  /**
   * A directory's entries, once they have been read. The tree is read a
   * level at a time, as directories are opened, so a directory not opened
   * yet has none: undefined means not read, not empty.
   */
  children?: FileNode[];
}

// Authentication types

/**
 * Method used for authenticating with Claude API
 * - oauth: OAuth token from claude CLI
 * - api-key: Direct API key
 * - none: No authentication configured
 */
export type AuthMethod = 'oauth' | 'api-key' | 'none';

/**
 * Current authentication status
 */
export interface AuthStatus {
  /** Whether the user is currently authenticated */
  isAuthenticated: boolean;
  /** Authentication method being used */
  method: AuthMethod;
  /** Display name for the authenticated account (OAuth only) */
  displayName?: string;
}

/**
 * The account a Claude login belongs to, as the CLI reports it.
 *
 * Shown so the user can check which account the app is actually using. Each
 * field is absent when the CLI does not report it — an API key has no email.
 */
export interface ClaudeAccount {
  email?: string;
  organization?: string;
  /** The plan, e.g. "Claude Max". */
  subscriptionType?: string;
  /**
   * The login is a bare token (from `setup-token`, before Philibert used
   * `auth login`), which does not say whose account it is.
   */
  tokenOnly?: boolean;
}

// Configuration types

/**
 * Theme mode for the application UI
 * - light: Light theme
 * - dark: Dark theme
 * - system: Follow system preference
 */
export type ThemeMode = 'light' | 'dark' | 'system';

/**
 * Log level for application logging
 * - error: Only errors
 * - warn: Warnings and errors
 * - info: Info, warnings, and errors
 * - debug: All log messages including debug
 */
export type LogLevel = 'error' | 'warn' | 'info' | 'debug';

/** A renderer log line on its way to main.log. */
export interface RendererLogEntry {
  level: 'warn' | 'error';
  message: string;
  /** Already serialised, so nothing in it can fail to cross IPC. */
  data?: string;
}

/**
 * Update channel for auto-updates
 * - stable: Only stable releases (e.g., v1.0.0)
 * - rc: Include release candidates (e.g., v1.0.0-rc.1)
 */
export type UpdateChannel = 'stable' | 'rc';

/**
 * Execution mode for Claude integration.
 * - sdk: Claude Agent SDK — billed against a separate capped credit pool
 * - channel: Claude Code in PTY with MCP channel — billed against subscription (Pro/Max)
 */
export type ExecutionMode = 'sdk' | 'channel';

export type ThinkingMode = 'auto' | 'disabled';

/**
 * When a desktop notification says Claude has finished.
 *
 * - 'all-done': once, when a turn ends with none of the conversation's
 *   background tasks still running — so not when Claude has only started a
 *   build, but when it has answered the build finishing.
 * - 'each': at the end of every turn, and whenever a background task ends.
 */
export type CompletionNotifications = 'all-done' | 'each';

/**
 * What became of a message sent while a turn was running: 'started' when
 * Claude read it, at the turn's next step; 'cancelled' when it never will be —
 * the session ended first.
 */
export type PromptDeliveryState = 'started' | 'cancelled';

/**
 * Reasoning-effort level, mirroring the SDK's `EffortLevel`.
 *
 * Which of these a given model accepts differs per model and is reported by
 * the SDK — see `ModelInfo.supportedEffortLevels` and @shared/effort. `max` is
 * session-only: the CLI never writes it to a settings file.
 */
export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/**
 * How a discussion runs: its own model, reasoning effort and thinking mode.
 *
 * Each discussion has its own: they used to be app settings, so a change
 * made in one discussion reached every other at its next message. The app's
 * settings of the same names are now only what a new discussion starts with
 * — the last ones picked. Every send carries the discussion's, and the main
 * process starts or adjusts that discussion's session to them only.
 */
export interface DiscussionSettings {
  /** '' for Claude Code's default. */
  model: string;
  effortLevel: EffortLevel;
  thinkingMode: ThinkingMode;
  /**
   * Whether its shell commands (Bash, PowerShell) run in the sandbox: able to
   * change files only inside its folder and reach only the hosts allowed
   * (@shared/sandbox). The app's `sandbox.enabledByDefault` is what a new
   * discussion starts with; changing one discussion's leaves it as it is.
   */
  sandboxed: boolean;
  /**
   * Whether Claude edits files without asking, in the folders it may change
   * (claude/allowedFolders): Claude Code's acceptEdits mode, which also lets
   * its file commands (`rm`, `mv`, `cp`…) run unasked there — and asks for
   * anything outside them (measured on CLI 2.1.332). Off, every edit asks.
   * The app's `sandbox.editWithoutAskingByDefault` is what a new discussion
   * starts with.
   */
  editWithoutAsking: boolean;
  /**
   * Whether Claude reads any file on this computer without asking. Inside
   * the folders it may change, Claude Code reads without asking anyway; off,
   * a read anywhere else asks. Given to the CLI as allow rules
   * (READ_ANYWHERE_RULES). The app's `sandbox.readAnywhereByDefault` is what
   * a new discussion starts with.
   */
  readAnywhere: boolean;
}

/**
 * A whisper.cpp GGML model offered for local dictation. The catalogue, with
 * sizes and download URLs, lives in @shared/speech.
 */
export type WhisperModelId =
  | 'tiny'
  | 'tiny.en'
  | 'base'
  | 'base.en'
  | 'small'
  | 'small.en';

/**
 * Where the two sidebars sit beside the discussion: both on its left
 * (discussions outermost), discussions left and files right, or both on its
 * right (discussions outermost).
 */
export type SidebarLayout = 'left' | 'split' | 'right';

/**
 * The choices for archiving inactive discussions, in days: 0 is never, the
 * others are the slider's stops from a week to a year, shortest first.
 */
export const AUTO_ARCHIVE_DAYS = [0, 7, 14, 30, 60, 90, 180, 365] as const;
export type AutoArchiveDays = (typeof AUTO_ARCHIVE_DAYS)[number];

/** How long Claude Code keeps session transcripts when its settings do not say (`cleanupPeriodDays`). */
export const CLAUDE_DEFAULT_SESSION_RETENTION_DAYS = 30;

/**
 * The stops of the setting for how long Claude Code keeps sessions, in days,
 * shortest first: a week to ten years. A value set outside the app that is
 * not one of them is shown as a stop of its own.
 */
export const SESSION_RETENTION_STOPS = [7, 14, 30, 60, 90, 180, 365, 730, 3650] as const;

/**
 * How long Claude Code keeps session transcripts, from its user settings
 * (`cleanupPeriodDays`): set there, Claude Code's default, or not known — the
 * file is not JSON, or the value is not a whole number of days.
 */
export type SessionRetention =
  | { status: 'set'; days: number }
  | { status: 'default'; days: number }
  | { status: 'unreadable' };

/** A dialog's size as the user dragged it, in pixels. */
export interface ModalSize {
  width: number;
  height: number;
}

/**
 * Application configuration settings
 */
export interface AppConfig {
  /** Direct API key for Claude API */
  apiKey: string;
  /** OAuth access token from the claude CLI login */
  oauthToken: string;
  /** Authentication method being used */
  authMethod: AuthMethod;
  /** Current working directory for file operations */
  workingDirectory: string;
  /** UI theme mode */
  theme: ThemeMode;
  /** Font size for the chat interface */
  fontSize: number;
  /** Line height for the chat interface (unitless multiplier) */
  lineHeight: number;
  /** Log level for application logging */
  logLevel: LogLevel;
  /** Selected Claude model (empty means SDK default) */
  selectedModel: string;
  /** Whether the user has completed the initial setup wizard */
  hasCompletedInitialSetup: boolean;
  /** Whether to show the conversation history sidebar */
  showHistorySidebar: boolean;
  /** Whether to show the file browser sidebar */
  showFilesSidebar: boolean;
  /** Where the sidebars sit beside the discussion. */
  sidebarLayout: SidebarLayout;
  /** Width of the conversation history sidebar, in pixels, as the user dragged it. */
  historySidebarWidth: number;
  /** Width of the file browser sidebar, in pixels, as the user dragged it. */
  filesSidebarWidth: number;
  /**
   * Sizes the user gave resizable dialogs, by dialog. A dialog not listed
   * opens at its preset size.
   */
  modalSizes: Record<string, ModalSize>;
  /** Whether to show native OS notifications when window is not focused */
  enableNotifications: boolean;
  /** When a notification says Claude has finished; see CompletionNotifications. */
  completionNotifications: CompletionNotifications;
  /** ID of the last active conversation (for auto-restore on startup) */
  lastConversationId: string;
  /** Auto-update channel: 'stable' for releases only, 'rc' to include release candidates */
  updateChannel: UpdateChannel;
  /** Execution mode: 'sdk' for Agent SDK (credit pool), 'channel' for PTY/MCP (subscription) */
  executionMode: ExecutionMode;
  /** Extended thinking mode: 'auto' lets Claude decide, 'disabled' saves tokens */
  thinkingMode: ThinkingMode;
  /**
   * Reasoning effort requested for the selected model. Clamped at use time to
   * what that model actually accepts, since the supported set varies per model
   * — see @shared/effort.
   */
  effortLevel: EffortLevel;
  /**
   * Whether the microphone dictation button is offered. Off by default: the
   * first use downloads a model of 75MB or more, which should be a choice
   * rather than a surprise.
   */
  speechEnabled: boolean;
  /** Whisper model used for dictation — see @shared/speech. */
  speechModel: WhisperModelId;
  /** Dictation language, or 'auto' to let whisper detect it. */
  speechLanguage: string;
  /**
   * Whether Claude Code may switch models by itself when a safety classifier
   * flags a message. Mirrors the CLI's own `switchModelsOnFlag` setting; when
   * false the session pauses instead of silently moving to another model.
   */
  switchModelsOnFlag: boolean;
  /**
   * Restrict the entire session — sub-agents included — to the selected model
   * via the CLI's `availableModels` allowlist. Stricter than stock Claude Code,
   * which lets a sub-agent run the model named in its own definition.
   */
  strictModelEnforcement: boolean;
  /**
   * When a claude.ai usage limit stops a turn, wait for the limit to reset and
   * continue the task automatically. Mirrors the CLI's own
   * `autoContinueAtUsageLimit`, which only applies to its interactive mode;
   * when false the wait is offered as a choice instead.
   */
  autoContinueAtUsageLimit: boolean;
  /**
   * How far ahead, in days, a usage limit's reset may be and still be waited
   * for (USAGE_LIMIT_WAIT_DAYS). No longer than the archive delay, which a
   * wait pushes back as well (isArchived in @shared/conversation-list).
   */
  usageLimitWaitDays: UsageLimitWaitDays;
  /**
   * Days without a message after which a discussion is listed as archived;
   * 0 never archives one by itself. See isArchived in @shared/conversation-list.
   */
  autoArchiveDays: AutoArchiveDays;
  /**
   * Whether discussions start on Claude Code's own system prompt: 'auto' in
   * git repositories only. See @shared/system-prompt.
   */
  claudeCodePrompt: ClaudeCodePromptMode;
  /** Told to Claude in every discussion, after the system prompt; '' for none. */
  customInstructions: string;
  /** Each project's own system prompt settings, by folder; a folder not listed follows the general ones. */
  projectSystemPrompts: Record<string, ProjectSystemPrompt>;
  /** The shell sandbox: whether new discussions start in it, and what it lets commands do (@shared/sandbox). */
  sandbox: SandboxPreferences;
  /** Each project's own additions to the sandbox, by folder; a folder not listed adds none. */
  projectSandboxes: Record<string, ProjectSandboxLists>;
  /**
   * Whether the advanced settings are shown (@shared/advanced-settings). Off,
   * they are hidden, not reset: what was set stays in force.
   */
  advancedSettings: boolean;
}

/**
 * Default configuration values
 */
export const DEFAULT_CONFIG: AppConfig = {
  apiKey: '',
  oauthToken: '',
  authMethod: 'none',
  workingDirectory: '',
  theme: 'system',
  fontSize: 14,
  lineHeight: 1.6,
  logLevel: 'warn',
  selectedModel: '', // Empty means use SDK default
  hasCompletedInitialSetup: false,
  showHistorySidebar: true,
  showFilesSidebar: true,
  sidebarLayout: 'split',
  historySidebarWidth: 240,
  filesSidebarWidth: 280,
  modalSizes: {},
  enableNotifications: true,
  completionNotifications: 'all-done',
  lastConversationId: '',
  updateChannel: 'stable',
  executionMode: 'sdk',
  thinkingMode: 'auto',
  effortLevel: 'high',
  speechEnabled: false,
  // Literals rather than the constants in @shared/speech: that module imports
  // WhisperModelId from here, so importing it back would be a cycle. Same
  // reason effortLevel is spelled out above. A test asserts both stay in step
  // with their source of truth.
  speechModel: 'base.en',
  speechLanguage: 'auto',
  switchModelsOnFlag: true,
  strictModelEnforcement: false,
  autoContinueAtUsageLimit: true,
  usageLimitWaitDays: 3,
  // Inside Claude Code's own default session retention (30 days,
  // CLAUDE_DEFAULT_SESSION_RETENTION_DAYS): an archived discussion can still
  // be brought back. At 30, every one was archived as its session went.
  autoArchiveDays: 14,
  claudeCodePrompt: 'auto',
  customInstructions: '',
  projectSystemPrompts: {},
  sandbox: defaultSandboxPreferences(),
  projectSandboxes: {},
  advancedSettings: false,
};

// Conversation types

/**
 * Represents a saved conversation with Claude
 */
export interface Conversation {
  /** Unique identifier for the conversation */
  id: string;
  /** User-facing title of the conversation */
  title: string;
  /** Whether the title was manually set by the user (vs auto-generated) */
  customTitle?: boolean;
  /** Working directory context for this conversation */
  workingDirectory: string;
  /** All messages in the conversation */
  messages: ChatMessage[];
  /** Unix timestamp when the conversation was created */
  createdAt: number;
  /** Unix timestamp when the conversation was last updated */
  updatedAt: number;
  /** SDK session ID for resuming conversation context */
  sdkSessionId?: string;
  /**
   * The system prompt Claude Code recorded for the discussion, as its first
   * session started: what it sends from then on, on every resume and through
   * compaction, whatever the settings say since (@shared/system-prompt).
   * Absent on a discussion started before it was kept: it is not known.
   */
  recordedSystemPrompt?: SystemPromptChoice;
  /**
   * The settings' system prompt the user chose to go on with this discussion
   * under, its own differing ("Continue as is"): the difference is not
   * pointed out again until the settings change from it.
   */
  systemPromptKeptUnder?: SystemPromptChoice;
  /**
   * How this discussion runs (DiscussionSettings): its own model ('' for
   * Claude Code's default), reasoning effort and thinking mode. Each is absent
   * on a discussion saved before it existed: it is given the app's setting
   * when the discussion is opened, and keeps it from then on.
   */
  model?: string;
  effortLevel?: EffortLevel;
  thinkingMode?: ThinkingMode;
  /**
   * Whether its shell commands run sandboxed (DiscussionSettings.sandboxed).
   * Absent on a discussion saved before it existed: it is given the app's
   * default when opened, as the settings above are.
   */
  sandboxed?: boolean;
  /** Whether it edits without asking (DiscussionSettings.editWithoutAsking); absent likewise. */
  editWithoutAsking?: boolean;
  /** Whether it reads anywhere without asking (DiscussionSettings.readAnywhere); absent likewise. */
  readAnywhere?: boolean;
  /**
   * Execution mode this conversation was started in. The SDK and channel CLI
   * keep separate session stores, so a conversation started in one mode can't
   * resume in the other. The UI uses this to block sends and prompt the user
   * before silently failing on a mode switch.
   *
   * Optional for backwards compatibility — conversations saved before this
   * field existed get the current mode populated on load (graceful migration).
   */
  executionMode?: ExecutionMode;
  /**
   * Last known session usage snapshot (context tokens, cost, per-model usage).
   * Persisted so the context-usage bar can render the previous turn's value
   * immediately when the user opens a pre-existing conversation, instead of
   * waiting for a new query to populate it. Overwritten on every save.
   */
  lastSessionUsage?: SessionUsage;
  /**
   * When something last arrived from Claude in this discussion — streamed
   * text, a tool call or its result, a background task's outcome, the end of
   * a turn. Saved so the discussion still says when it last heard from Claude
   * after a restart, rather than when it was opened. Absent on a discussion
   * nothing has arrived in since it existed.
   */
  lastReceivedAt?: number;
  /**
   * Session-scoped permissions granted in this discussion ("Always allow for
   * this session"). Persisted per-conversation so grants survive app restarts
   * — otherwise the user has to re-approve everything after every relaunch.
   * Seeded back into the main-process SessionPermissionCache on load.
   */
  sessionPermissions?: SessionPermissionEntry[];
  /**
   * The model's task list as the panel last showed it.
   *
   * Saved so a restart resumes on the same list — every item's status,
   * wording and last change, in the same order — instead of an empty panel
   * next to work that is half finished. It was renderer-only state, which
   * also meant the model's next `TaskUpdate` referred to a task the app no
   * longer knew and was dropped.
   *
   * Includes `deleted` items: the panel hides them, but their ids are how a
   * later update resolves.
   *
   * Absent on conversations saved before this existed: their panel starts
   * empty, and is filled by Claude's next TaskList (ToolResultData.taskList).
   */
  taskList?: TaskListItem[];
  /**
   * When the user archived it. It stays archived until it is brought back
   * (restoredAt), or something newer happens in it — a background task
   * reporting, say: a message after this time brings it back by itself. The
   * user cannot write in it while it is archived. See isArchived in
   * @shared/conversation-list.
   */
  archivedAt?: number;
  /**
   * When the user brought it back from the archive. Counts as activity, so
   * one archived for being inactive is not archived again straight away.
   */
  restoredAt?: number;
  /** A usage limit stopped its last turn, and this is what is to happen about it. */
  usageLimitWait?: UsageLimitWait;
  /**
   * The Claude Code session it continues (`sdkSessionId`) is no longer on
   * disk — Claude Code cleaned it up after its retention period, say — or it
   * has no session id although Claude replied in it (an older version
   * dropped the id when a resume failed), so there is nothing left to
   * continue: it is archived for good, and cannot be brought back (isArchived,
   * ConversationService.setArchived). Continuing it would answer with a
   * Claude that remembers none of it. One with no session yet and no reply,
   * just started, has not lost one.
   *
   * Worked out by the main process each time it hands the discussion out
   * (list entries, the opened window), never stored: the session's files
   * are Claude Code's, and can go at any time. The renderer also learns it
   * when a send finds the session gone (CLAUDE_SESSION_GONE).
   */
  sessionGone?: true;
}

/**
 * A change to a stored conversation, expressed as a change rather than as the
 * whole thing.
 *
 * The renderer used to save by sending the entire message list, which made
 * every write cost the whole conversation twice over — a JSON round-trip to
 * strip Vue reactivity, then another copy across IPC. Measured on a realistic
 * mix, a 12,000-message conversation is ~21 MB in memory and the save alone
 * allocated ~42 MB more, at the end of every turn.
 *
 * Worse than the cost: it made the file only as complete as the renderer's
 * memory. Anything the renderer did not hold was erased on the next save, so
 * memory could never be bounded without risking exactly the data loss this
 * app has already shipped once.
 *
 * So writes are now expressed as this: metadata, messages to add or update
 * keyed by id. A conversation on disk can only grow: a rewind marks the turns
 * it went back over rather than removing them (ChatMessage.rewoundAt).
 */
export interface ConversationUpdate {
  id: string;
  /**
   * Messages to add, or to replace in place when their id is already stored.
   *
   * Upsert rather than append, because edits legitimately reach messages that
   * are already saved: a streaming flag cleared when a turn ends, a tool
   * result arriving after the message that requested it, an inline task
   * indicator being enriched. Pure appending would silently keep the stale
   * copy of each.
   */
  upsert: ChatMessage[];
  /**
   * Every stored message from this one on was rewound away at `at`: marked
   * so (ChatMessage.rewoundAt), those this update does not carry included —
   * a window can stop short of the end of what is stored. One already marked
   * keeps the time it was first rewound away.
   */
  rewound?: { fromId: string; at: number };
  workingDirectory: string;
  updatedAt: number;
  title?: string;
  customTitle?: boolean;
  createdAt?: number;
  sdkSessionId?: string;
  /** See Conversation.recordedSystemPrompt. */
  recordedSystemPrompt?: SystemPromptChoice;
  /** See Conversation.systemPromptKeptUnder. */
  systemPromptKeptUnder?: SystemPromptChoice;
  /** See Conversation.model. */
  model?: string;
  effortLevel?: EffortLevel;
  thinkingMode?: ThinkingMode;
  sandboxed?: boolean;
  editWithoutAsking?: boolean;
  readAnywhere?: boolean;
  executionMode?: ExecutionMode;
  lastSessionUsage?: SessionUsage;
  lastReceivedAt?: number;
  sessionPermissions?: SessionPermissionEntry[];
  taskList?: TaskListItem[];
}

/**
 * What the discussions list shows of a conversation: everything but its
 * messages and session state. Read from an index the main process keeps, so
 * listing does not read every conversation file.
 */
/**
 * The folders of the discussions, by whether any can be written in: those
 * with a discussion not archived, the most recently active first, and those
 * whose discussions are all archived. A folder with no discussion is in
 * neither.
 */
export interface ProjectFolders {
  active: string[];
  archived: string[];
}

export type ConversationSummary = Pick<
  Conversation,
  | 'id'
  | 'title'
  | 'customTitle'
  | 'workingDirectory'
  | 'createdAt'
  | 'updatedAt'
  | 'executionMode'
  | 'archivedAt'
  | 'restoredAt'
  | 'usageLimitWait'
  | 'sessionGone'
  | 'sandboxed'
>;

/** A discussion's sandbox choice as saved (Conversation.sandboxed: absent for the app's default), and its folder. */
export type DiscussionSandboxChoice = Pick<Conversation, 'id' | 'workingDirectory' | 'sandboxed'>;

/** Where a page of the discussions list starts: after this entry, in newest-first order. */
export interface ConversationListCursor {
  updatedAt: number;
  id: string;
}

export interface ConversationListRequest {
  /** The archived discussions, or the others. */
  archived: boolean;
  /** The user's setting; see isArchived in @shared/conversation-list. */
  autoArchiveDays: AutoArchiveDays;
  /** Absent for the first page. */
  after?: ConversationListCursor;
  limit: number;
}

export interface ConversationListPage {
  conversations: ConversationSummary[];
  /** Whether more entries follow the last one. */
  hasMore: boolean;
}

/**
 * A conversation's recent messages plus what was left behind.
 *
 * Opening a conversation reads only its tail, so a long one costs the window
 * rather than its whole history. `olderCount` is what the renderer shows as
 * "earlier messages" and asks for a page at a time.
 */
export interface ConversationWindow {
  conversation: Conversation;
  /** Messages stored before the ones in `conversation.messages`. */
  olderCount: number;
}

/**
 * One hit returned by conversation:search — already truncated server-side
 * so the renderer doesn't ship entire messages around.
 */
export interface ConversationSearchResult {
  conversationId: string;
  conversationTitle: string;
  messageId: string;
  role: MessageRole;
  snippet: string;
  timestamp: number;
}

export type ConversationSearchScope = 'current' | 'all';

// Git types

/**
 * Git repository status information
 */
/** A row of a hex comparison: 16 bytes at an offset, before and after. */
export interface HexRow {
  offset: number;
  /** The bytes as hex pairs, or null where that side has none at this offset. */
  before: string[] | null;
  after: string[] | null;
}

/**
 * How one file's change is shown: as a patch, as two pictures, or as the
 * bytes that differ.
 */
export type FileChangeView =
  | {
    kind: 'text';
    patch: string;
    /**
     * Set when only the start of the patch is shown: how many lines are, and
     * the size of the whole change — lines added and removed when git counts
     * them, else the file's size.
     */
    truncated?: { shownLines: number; added: number | null; removed: number | null; bytes: number | null };
  }
  | {
    kind: 'image';
    mediaType: string;
    /** Base64 of each version, null where it did not exist or is too large to show. */
    before: string | null;
    after: string | null;
    beforeBytes: number | null;
    afterBytes: number | null;
  }
  | {
    kind: 'binary';
    beforeBytes: number | null;
    afterBytes: number | null;
    /** Rows that differ, with a row of context around them; `skipped` stands for identical rows left out. */
    rows: Array<HexRow | { skipped: number }>;
    /** Set when the comparison stopped before the end of the files. */
    truncated: boolean;
  };

/**
 * What has changed in one file, for the file panel's "Show changes":
 * what is not committed yet, or else the last commit that touched it.
 * Outside a git repository the renderer shows Claude's own edits instead.
 */
export type FileChanges =
  | { source: 'uncommitted'; view: FileChangeView }
  | {
    source: 'last-commit';
    view: FileChangeView;
    commit: { hash: string; shortHash: string; subject: string; author: string; date: string };
  }
  /** In a repository, with nothing uncommitted and no commit touching it. */
  | { source: 'none' }
  | { source: 'not-a-repository' };

export interface GitStatus {
  /** Whether the working directory is a git repository */
  isGitRepo: boolean;
  /** Current branch name */
  branch: string;
  /** Count of uncommitted changes (staged + unstaged + untracked) */
  dirty: number;
  /** Commits ahead of remote tracking branch */
  ahead: number;
  /** Commits behind remote tracking branch */
  behind: number;
}

/**
 * Git branch metadata returned by {@link IPC_CHANNELS.GIT_LIST_BRANCHES}.
 */
export interface GitBranch {
  /** Short display name. For locals: "main". For remotes: "origin/main". */
  name: string;
  /** True for refs under refs/remotes/. */
  isRemote: boolean;
  /** Configured upstream short name for local branches (e.g. "origin/main"). Empty if none. */
  upstream: string;
}

/**
 * Git asking for a login during a push or pull — what it named in its
 * credential request ({@link IPC_CHANNELS.GIT_CREDENTIAL_REQUEST}).
 */
export interface GitCredentialRequest {
  requestId: string;
  /** e.g. "https" */
  protocol: string;
  /** e.g. "gitlab.example.com" (with ":port" when not the default) */
  host: string;
  /** A username git already has for this host, to start from. */
  username?: string;
  /**
   * What will keep the login once it works: the user's git credential
   * helpers for this host, by name, and whether any keeps it beyond a while
   * in memory. Absent when it could not be read.
   */
  keeping?: { helpers: string[]; remembered: boolean };
}

/** The login the user gave for a {@link GitCredentialRequest}. */
export interface GitCredentialAnswer {
  username: string;
  /** A password or an access token. */
  password: string;
}

/**
 * What a push or pull came to. A failure caused by the login carries
 * `auth`: the user cancelled the sign-in, or the server refused the login.
 */
export type GitRemoteResult =
  | { ok: true; output: string }
  | { ok: false; error: string; auth?: { host: string; reason: 'cancelled' | 'rejected' } };

// Update types

// Background Task types

/**
 * Status of a background task
 * - running: Task is currently executing
 * - completed: Task finished successfully
 * - failed: Task execution failed
 * - stopped: Task was manually stopped/aborted
 */
export type BackgroundTaskStatus = 'running' | 'completed' | 'failed' | 'stopped';

/**
 * One entry in the model's SDK-managed todo list, reconstructed on the
 * renderer from TaskCreate / TaskUpdate / TaskList tool calls.
 */
/** One task of Claude Code's list, as its TaskList tool states it. */
export interface TaskListSnapshotItem {
  id: string;
  subject: string;
  status: 'pending' | 'in_progress' | 'completed';
}

export interface TaskListItem {
  /** SDK-assigned task ID (from TaskCreate's response). Falls back to the
   *  tool_use block ID during the brief window before the result arrives. */
  id: string;
  /** Short title */
  subject: string;
  /** Detail body */
  description?: string;
  /** Present-continuous form shown while in_progress (e.g. "Running tests") */
  activeForm?: string;
  /** Current status */
  status: 'pending' | 'in_progress' | 'completed' | 'deleted';
  /** Local timestamp of the last mutation */
  updatedAt: number;
  /**
   * Created, and Claude Code has not answered with its id yet: `id` is the
   * TaskCreate call's block id, which Claude never uses, so it is not shown.
   */
  awaitingId?: boolean;
}

/**
 * Represents a background task (subagent or background command)
 */
export interface BackgroundTask {
  /** Unique identifier for the task */
  id: string;
  /**
   * Ids this task was tracked under before being re-keyed — its tool_use id,
   * typically, until the SDK's own id is known. A row in the discussion keeps
   * the id it was created with, so these are what still connect it to the
   * task.
   */
  formerIds?: string[];
  /** Short description of the task */
  description: string;
  /** Current status of the task */
  status: BackgroundTaskStatus;
  /** Unix timestamp when the task started */
  startedAt: number;
  /** Unix timestamp when the task completed (if finished) */
  completedAt?: number;
  /** Summary of the task result (if completed) */
  summary?: string;
  /** Output file path (if applicable) */
  outputFile?: string;
  /** Session ID the task belongs to */
  sessionId?: string;
  /** Error message if task failed */
  error?: string;
  /**
   * The timeout, in ms, that this command hit before the CLI auto-backgrounded
   * it (`timedOutAfterMs` on the Bash tool result).
   *
   * A foreground Bash command that reaches its `timeout` is not killed — the
   * CLI moves it to the background, which is how a task with a five-minute
   * timeout comes to be in this panel hours later. Recorded so the detail view
   * can say that, instead of showing a timeout the task is visibly ignoring.
   */
  timedOutAfterMs?: number;
  /** SDK tool_use ID of the tool that spawned this task (e.g. the Task/Agent
   *  tool). When set, the inline tool_use indicator already represents this
   *  task in the chat — no separate inline backgroundTask entry is created. */
  toolUseId?: string;
  /** Kind of background task: 'agent' for Task/Agent tool spawns, 'command'
   *  for backgrounded Bash commands and other tools. Derived at creation from
   *  the parent tool_use name and used by the panel to render a distinctive icon. */
  taskType?: 'agent' | 'command';
  /** Model this agent actually ran on. A sub-agent uses the model named in its
   *  own definition when it has one, and otherwise inherits the main model, so
   *  it can legitimately differ from the conversation's. */
  model?: string;
  /** Tokens this agent consumed, accumulated across its frames. Kept separate
   *  from the conversation totals so an agent's cost is attributable to it. */
  inputTokens?: number;
  outputTokens?: number;
  /** The agent's type, e.g. 'general-purpose' or a project agent's name. */
  agentType?: string;
  /**
   * What the task is doing right now, in one line — the CLI's progress line
   * for the task's row ("Reworking fetchItem in useCrudStore.ts"). Kept apart
   * from `description`, which says what the task is for.
   */
  activity?: string;
  /** Tokens the agent has used so far, as the CLI counts them for its row. */
  totalTokens?: number;
  /** Tool calls the agent has made so far. */
  toolUses?: number;
  /**
   * The agent task that started this one, when an agent started it. Absent
   * for a task the main conversation started.
   */
  parentTaskId?: string;
  /**
   * Whether an agent, not the main conversation, started this task, as the
   * CLI states it — said even when which agent did is not known here, so the
   * details can still say the task came from an agent.
   */
  startedByAgent?: boolean;
  /**
   * The tool call a command task runs — its tool ('Bash', 'PowerShell') and
   * input, command line included. Carried on the task because a command an
   * agent started is a call in the agent's transcript, not in the
   * discussion, where the detail view would otherwise look for it.
   */
  toolName?: string;
  toolInput?: Record<string, unknown>;
  /**
   * False while the task runs in the foreground, its tool call waiting on it.
   *
   * The CLI opens a task for every command and agent, foreground ones
   * included, and says which it is (`is_backgrounded` on task_started; a
   * later move to the background arrives as a task_updated patch). Only
   * background tasks belong in the background tasks list, and only they are
   * in the CLI's live background set. Absent means background: the CLI sets
   * the flag only for commands and agents, and every other kind of task runs
   * in the background.
   */
  backgrounded?: boolean;
}

/** A slice of a background task's output, read from a byte offset. */
export interface TaskOutputChunk {
  /** The text from the offset asked for (or from where the cap starts) to the end. */
  text: string;
  /** Where the next read should start. */
  nextByte: number;
  /** Bytes after the offset asked for that were left out to fit the cap. */
  skippedBytes: number;
}

/**
 * Notification from the SDK about a background task status change
 */
/**
 * One entry of the SDK's authoritative live-task list.
 *
 * The SDK pushes `system/background_tasks_changed` carrying every background
 * task that is still live, with REPLACE semantics — the payload is the whole
 * set, not a delta. It exists precisely so a host cannot drift out of sync by
 * missing an incremental notification, which is how a finished task ends up
 * displayed as running indefinitely.
 */
export interface LiveBackgroundTask {
  /** SDK task identifier. */
  taskId: string;
  /** Friendly task-type label, e.g. 'shell', 'subagent', 'monitor'. */
  taskType: string;
  /** Free-text description, as the SDK reports it. */
  description: string;
  /**
   * True for tasks that are not user-visible activity — watchers and anything
   * flagged skip_transcript. The SDK asks hosts to keep these out of activity
   * indicators, so they are never adopted as visible tasks; they still count
   * as live, so a task of ours matching one is not retired.
   */
  ambient: boolean;
}

export interface TaskNotification {
  /** Task identifier */
  taskId: string;
  /** New status of the task */
  status: BackgroundTaskStatus;
  /** Task description */
  description?: string;
  /** Summary of the result */
  summary?: string;
  /** Output file path */
  outputFile?: string;
  /** Session ID */
  sessionId?: string;
  /** Error message if failed */
  error?: string;
  /** UUID of the task */
  uuid?: string;
  /** Previous task ID when remapping (e.g., tool_use ID → background task ID) */
  previousTaskId?: string;
  /** SDK tool_use ID of the tool that spawned this task (e.g. Task/Agent).
   *  Used by the renderer to deduplicate against the inline tool_use indicator. */
  toolUseId?: string;
  /**
   * Set when the CLI auto-backgrounded this command because it hit its
   * timeout; the timeout value in ms. See BackgroundTask.timedOutAfterMs.
   */
  timedOutAfterMs?: number;
  /** What kind of task this is, when the CLI said (its `task_type`). */
  taskType?: 'agent' | 'command';
  /**
   * Whether the task runs in the background; see BackgroundTask.backgrounded.
   * Absent when this notification does not say.
   */
  backgrounded?: boolean;
  /** Live progress fields; see BackgroundTask. */
  agentType?: string;
  activity?: string;
  totalTokens?: number;
  toolUses?: number;
  parentTaskId?: string;
  /** See BackgroundTask.startedByAgent. */
  startedByAgent?: boolean;
  /** The tool call a command task runs; see BackgroundTask.toolInput. */
  toolName?: string;
  toolInput?: Record<string, unknown>;
}

// Channel mode types

/**
 * Status of the channel execution mode
 */
export interface ChannelStatus {
  mode: ExecutionMode;
  bridgeHealthy: boolean;
  sessionRunning: boolean;
}

/**
 * Per-model token counts and cost for channel mode usage tracking
 */
export interface ChannelModelTokens {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  costUsd: number;
}

/**
 * Aggregated usage data from Claude Code's session JSONL files.
 * Used in channel mode to provide token/cost visibility despite
 * subscription billing.
 */
export interface ChannelUsageData {
  models: Record<string, ChannelModelTokens>;
  totals: ChannelModelTokens;
}

// Context/Usage types

/**
 * Token usage information from the SDK
 */
export interface TokenUsage {
  /** Input tokens used */
  inputTokens: number;
  /** Output tokens generated */
  outputTokens: number;
  /** Tokens read from cache */
  cacheReadInputTokens: number;
  /** Tokens written to cache */
  cacheCreationInputTokens: number;
}

/**
 * Per-model usage breakdown
 */
export interface ModelUsageInfo {
  /** Input tokens used */
  inputTokens: number;
  /** Output tokens generated */
  outputTokens: number;
  /** Tokens read from cache */
  cacheReadInputTokens: number;
  /** Tokens written to cache */
  cacheCreationInputTokens: number;
  /** Number of web search requests */
  webSearchRequests: number;
  /** Cost in USD */
  costUSD: number;
  /** Context window size for this model */
  contextWindow: number;
  /** Maximum output tokens for this model */
  maxOutputTokens: number;
}

/**
 * A turn stopped by a claude.ai usage limit that will reset at a known time.
 *
 * Interactive Claude Code waits for the reset and continues by itself
 * ("Usage limit reached · continuing automatically at 7:50pm"). That wait is
 * gated on the CLI being interactive, so an SDK session like ours just ends
 * the turn — this is what the renderer needs to do the waiting itself.
 */
export interface UsageLimitStop {
  /** When the limit resets, in epoch milliseconds. */
  resetsAt: number;
  /** Which limit was hit, e.g. 'five_hour' or 'seven_day', when the CLI said. */
  limitType?: string;
}

/**
 * A discussion whose last turn a usage limit stopped (UsageLimitStop), and
 * what is to happen about it. Saved with the discussion (Conversation.
 * usageLimitWait), so a wait outlives the app being closed.
 */
export interface UsageLimitWait {
  /** When the limit resets, in epoch milliseconds. */
  resetsAt: number;
  /**
   * When to continue, in epoch milliseconds — or null when nothing is
   * scheduled: automatic continue is off, the user cancelled it, the reset is
   * too far out to wait for, or the continue was missed.
   */
  resumeAt: number | null;
  /** Which limit was hit, when the CLI said. */
  limitType?: string;
  /**
   * When the user was told the continue was missed: it came due while the
   * app was closed, so it was not done, and the task waits on the user
   * (ConversationService.restoreUsageLimitWaits). Absent unless missed.
   */
  missedAt?: number;
}

/**
 * The choices of how far ahead a usage limit's reset may be and still be
 * waited for, in days (AppConfig.usageLimitWaitDays). Interactive Claude Code
 * waits a day at most; here the waiting is the app's own, so it can be longer.
 */
export const USAGE_LIMIT_WAIT_DAYS = [1, 2, 3, 4, 5, 6, 7] as const;

/** The usage-limit waits found saved at launch (ConversationService.restoreUsageLimitWaits). */
export interface RestoredUsageLimitWaits {
  /** The list entries of the discussions with one still to be handled, each with it (`usageLimitWait`). */
  conversations: ConversationSummary[];
  /** The discussions among them whose continue was missed just now, while the app was closed. */
  missed: string[];
}
export type UsageLimitWaitDays = (typeof USAGE_LIMIT_WAIT_DAYS)[number];

/**
 * A claude.ai usage limit getting close: what interactive Claude Code shows as
 * "You've used 80% of your session limit · resets 7pm". The server reports it
 * (status `allowed_warning`) once usage passes one of its thresholds.
 */
export interface UsageWarning {
  /** How much of the limit is used, from 0 to 1, when the server said. */
  utilization?: number;
  /** Which limit, e.g. 'five_hour' or 'seven_day', when the server said. */
  limitType?: string;
  /** When the limit resets, in epoch milliseconds, when the server said. */
  resetsAt?: number;
  /** The threshold passed (0 to 1): a new one is a new warning. */
  surpassedThreshold?: number;
}

/**
 * Session usage information sent to the renderer
 */
export interface SessionUsage {
  /** Total cost in USD for this session */
  totalCostUSD: number;
  /** Aggregated token usage */
  usage: TokenUsage;
  /** Per-model usage breakdown */
  modelUsage: Record<string, ModelUsageInfo>;
  /** Number of turns in the conversation */
  numTurns: number;
  /** Duration of the query in milliseconds */
  durationMs: number;
  /** Current context window occupation in tokens (from SDK getContextUsage) */
  contextTokens?: number;
  /** Context window maximum in tokens (from SDK getContextUsage) */
  contextMaxTokens?: number;
}

// Update types

/**
 * Information about an available application update
 */
export interface UpdateInfo {
  /** Version number of the update */
  version: string;
  /** Release notes for the update */
  releaseNotes?: string;
  /** Date the update was released */
  releaseDate?: string;
}

/** Why a check for an update found none to offer, short of the app being up to date. */
export type UpdateCheckFailure =
  /** No release on the update channel. */
  | 'no-release'
  /** The updater does not update this kind of install (electron-updater answered null). */
  | 'unsupported-install'
  /** The newest release has no update feed for this platform. */
  | 'no-feed'
  /** The check itself failed: the network, the server. */
  | 'error';

/** What a check for an update found. */
export type UpdateCheckResult =
  /** A newer release, offered: the update banner shows it. */
  | { status: 'available'; update: UpdateInfo }
  /** On the newest release of the channel, or newer. */
  | { status: 'up-to-date'; latestVersion: string }
  /** An update already being downloaded, or downloaded and waiting to be installed: not checked again. */
  | { status: 'pending'; version: string; downloaded: boolean }
  /** None found, and why; `version` is the release found, when one was. */
  | { status: 'failed'; reason: UpdateCheckFailure; version?: string; message?: string };

/**
 * Progress information for downloading an update
 */
/**
 * What came of asking for the downloaded update to be installed. Installed,
 * the app quits to finish, so the answer is only ever seen when it was not:
 * on Linux, for one, when the password prompt could not be shown.
 */
export type UpdateInstallResult =
  | { installed: true }
  /** Asked first, with work in flight that restarting stops, the user kept working: nothing was installed. */
  | { installed: false; reason: 'kept-working' }
  | {
    installed: false;
    reason: 'failed';
    /** Why, as the installer said it. */
    error: string;
    /** The downloaded package, already on disk. */
    downloadedFile: string | null;
    /** A command that installs it by hand, for a .deb or an .rpm. */
    installCommand: string | null;
    /** The release's page, to download it from by hand. */
    releaseUrl: string | null;
  };

export interface UpdateProgress {
  /** Download progress as a percentage (0-100) */
  percent: number;
  /** Current download speed in bytes per second */
  bytesPerSecond: number;
  /** Total size of the download in bytes */
  total: number;
  /** Number of bytes transferred so far */
  transferred: number;
}

// IPC Event types

/**
 * Maximum number of concurrent SDK queries allowed
 * Each query spawns a Node.js child process (~50-100MB RAM)
 */
export const MAX_CONCURRENT_QUERIES = 5;

/**
 * Map of IPC event names to their handler signatures
 * These events are sent from main process to renderer process
 * All Claude events include conversationId for multi-conversation support
 */
export type IpcMainEvents = {
  /** Streaming chunk of text from Claude */
  'claude:chunk': (conversationId: string, chunk: string) => void;
  /** Claude is requesting approval for a tool use action */
  'claude:tool-use': (conversationId: string, action: PendingAction) => void;
  /** An error occurred during Claude interaction */
  'claude:error': (conversationId: string, error: string) => void;
  /** Claude has finished processing the current request */
  'claude:done': (conversationId: string) => void;
  /** File system changes detected */
  'files:changed': (changes: FileChange[]) => void;
  /** Application configuration has changed */
  'config:changed': (config: Partial<AppConfig>) => void;
  /** A new application update is available */
  'update:available': (info: UpdateInfo) => void;
  /** Update download progress */
  'update:progress': (progress: UpdateProgress) => void;
  /** Update has been downloaded and is ready to install */
  'update:downloaded': () => void;
  /** Background task notification from Claude */
  'claude:task-notification': (conversationId: string, notification: TaskNotification) => void;
  /** Session usage update (tokens, cost) */
  'claude:usage-update': (conversationId: string, usage: SessionUsage) => void;
  /** Slash commands available from SDK */
  'claude:slash-commands': (conversationId: string, commands: SlashCommandInfo[]) => void;
  /** Active query count changed */
  'claude:active-queries': (count: number, maxCount: number) => void;
  /** Git status changed (event-driven from file watchers) */
  'git:status-changed': (status: GitStatus) => void;
  /** Stored credentials were invalidated (e.g. 401 from API) — UI should prompt re-login */
  'auth:invalidated': () => void;
};

/**
 * Represents a detected change to a file
 */
/**
 * Versions and environment facts shown in the About dialog.
 *
 * Every field is read from the running installation rather than from build
 * constants, so it describes what is actually present: the bundled CLI's
 * installed package version, the whisper binary's own reported version, and
 * the runtime's own numbers. A field is null when it genuinely cannot be
 * determined, which is itself worth showing — "unknown" is information when
 * a component is meant to be bundled.
 */
export interface AboutInfo {
  /** The app's own version, from Electron. */
  appVersion: string;
  /** Installed @anthropic-ai/claude-agent-sdk version, or null if unreadable. */
  agentSdkVersion: string | null;
  /** Installed @anthropic-ai/claude-code version, or null if unreadable. */
  claudeCodeVersion: string | null;
  /** Version reported by the bundled whisper binary, or null when absent. */
  whisperVersion: string | null;
  /** Where the whisper binary was found, for diagnosing a build without one. */
  whisperBinaryPath: string | null;
  electronVersion: string;
  chromeVersion: string;
  nodeVersion: string;
  /** 'linux' | 'win32' | … as reported by the process. */
  platform: string;
  arch: string;
  /** 'online' or 'offline' for Windows bundles; null elsewhere. */
  bundleType: string | null;
  /** Repository URL from the manifest. */
  repositoryUrl: string | null;
  license: string | null;
  /** Directory holding config, logs and the whisper model cache. */
  userDataPath: string;
  /** Where the app's log file lives, for bug reports. */
  logPath: string;
}

/**
 * What a rewind should restore.
 *
 * The CLI offers the same three, and they are genuinely different operations:
 * code is `Query.rewindFiles()`, conversation is resuming the session at an
 * earlier user message, and neither implies the other.
 */
export type RewindScope = 'code' | 'conversation' | 'both';

/**
 * What a rewind would do, from a dry run. Shown before anything is written,
 * because restoring files is not undoable from inside the app.
 */
export interface RewindPreview {
  /** False when there is nothing to restore, or checkpointing cannot serve it. */
  canRewind: boolean;
  /** Why not, when canRewind is false. */
  error?: string;
  /** Paths that differ from the checkpoint and would be restored. */
  filesChanged: string[];
  /** Lines that would be added by restoring. */
  insertions: number;
  /** Lines that would be removed by restoring. */
  deletions: number;
}

/** What a rewind actually did. */
export interface RewindOutcome {
  /** False when the rewind was refused; `error` then says why. */
  ok: boolean;
  error?: string;
  /** What was restored. Empty for a conversation-only rewind. */
  filesChanged: string[];
  insertions: number;
  deletions: number;
  /**
   * Tracked files left alone because the path was a symlink or hard link, its
   * parent no longer resolves where it did, or the backup could not be read
   * safely. Surfaced rather than swallowed: the restore was partial, and the
   * user is the only one who can judge whether that matters.
   */
  skippedLinks?: number;
  /** True when the conversation was rewound and the session will restart. */
  conversationRewound: boolean;
}

export interface FileChange {
  /** Type of change that occurred */
  type: 'add' | 'change' | 'unlink';
  /** Path to the file that changed */
  path: string;
  /** What the path is, when it still exists ('add' and 'change'). */
  kind?: FileNodeType;
}

/**
 * IPC channel names used for communication between main and renderer processes
 * Using 'as const' ensures type safety and prevents modification
 */
// MCP server management types

/**
 * Transport an MCP server speaks. `stdio` launches a local program and talks to
 * it over its standard input/output; `http` and `sse` talk to a remote URL.
 */
export type McpTransport = 'stdio' | 'http' | 'sse';

/**
 * Why a configured stdio command cannot be run, as reported by
 * {@link IPC_CHANNELS.MCP_CHECK_COMMAND}.
 *
 * - `not-absolute`: a bare name like `npx` that depends on PATH. Philibert only
 *   augments PATH on Windows (and only with the Git Bash directories), so a
 *   bare name usually fails in the packaged app even when it works in a shell.
 * - `no-package-runner`: specifically `npx`/`npm`/`pnpm`/`yarn`/`uvx`/`pipx`.
 *   Philibert bundles a bare `node.exe` and no package manager, so these can
 *   never resolve on a machine that only has Philibert installed.
 * - `not-found`: absolute path that does not exist.
 * - `not-executable`: the file exists but is not marked executable.
 */
export type McpCommandProblem =
  | 'not-absolute'
  | 'no-package-runner'
  | 'not-found'
  | 'not-executable';

/**
 * Result of checking whether a stdio command can actually be launched.
 */
export interface McpCommandCheck {
  /** True when the command looks runnable. */
  ok: boolean;
  /** Machine-readable reason when {@link ok} is false. */
  problem?: McpCommandProblem;
  /** Sentence shown under the field in the UI. Always set when not ok. */
  message?: string;
}

/**
 * Facts about the host that the MCP settings UI needs in order to give
 * accurate guidance without the renderer touching the filesystem.
 */
/**
 * A claude.ai connector, as the CLI reports it for a project.
 *
 * Connectors are the MCP servers set up on the claude.ai account the CLI is
 * logged in with (Gmail, Google Drive, …). The CLI fetches and connects them
 * by itself in every session; one waiting for authorisation offers Claude
 * only tools to authorise it, which is how they come up mid-conversation.
 * Authorising happens on claude.ai. Turning one off is per project, as
 * `/mcp disable` does it.
 */
/** What Claude Code names a claude.ai connector: `claude.ai <its name on claude.ai>`. */
export const CLAUDE_AI_CONNECTOR_PREFIX = 'claude.ai ';

/**
 * One of the tools every project has — a claude.ai connector, or a
 * user-wide MCP server — as a Claude Code session reports it.
 */
export interface GlobalToolStatus {
  /** The server's name as the CLI reports it, e.g. "claude.ai Gmail". */
  name: string;
  kind: 'connector' | 'user';
  /** 'disabled' is off in the session's project; 'needs-auth' waits for authorising on claude.ai. */
  status: 'connected' | 'needs-auth' | 'failed' | 'pending' | 'disabled';
  /** Why it failed, when it did. */
  error?: string;
  /** How many tools it gives Claude, when connected. */
  toolCount?: number;
}

/** The tools every project has, for Settings → Tools. */
export interface GlobalTools {
  /**
   * As a session started in no project of the user's reports them; null when
   * none can start (not signed in). One off everywhere is not among them:
   * Claude Code does not list it.
   */
  statuses: GlobalToolStatus[] | null;
  /** The user-wide servers' definitions, each `enabled` unless off everywhere. */
  userServers: McpServerEntry[];
  /** The names turned off everywhere (deniedMcpServers). */
  offEverywhere: string[];
}

/** The tools every project has, as one project has them, for Settings → Project. */
export interface ProjectTools {
  /** As a session in the project reports them; null when none can start. */
  statuses: GlobalToolStatus[] | null;
  /** The user-wide servers' names. */
  userServers: string[];
  /** The names turned off everywhere: not listed in `statuses`, and not to be switched on here. */
  offEverywhere: string[];
}

export interface McpRuntimeInfo {
  /** `process.platform` of the main process. */
  platform: string;
  /**
   * Absolute path to the Node binary Philibert bundles, or null when none is
   * bundled (every platform but Windows). Offered as a one-click fill so users
   * can run a vendored `.js` server without installing Node themselves.
   */
  bundledNodePath: string | null;
}

/**
 * One MCP server as presented to the settings UI: its definition from
 * `.mcp.json` plus the approval state derived from
 * `.claude/settings.local.json`.
 */
export interface McpServerEntry {
  /** Server name — the key in `.mcp.json` and the `mcp__<name>__*` prefix. */
  name: string;
  /** Transport this entry declares. */
  transport: McpTransport;
  /** stdio: program to launch. */
  command?: string;
  /** stdio: arguments passed to the program. */
  args?: string[];
  /** stdio: environment variables set for the program. */
  env?: Record<string, string>;
  /** http/sse: server URL. */
  url?: string;
  /** http/sse: request headers, typically carrying an API token. */
  headers?: Record<string, string>;
  /**
   * Whether Claude Code will actually load this server. False means it sits in
   * `.mcp.json` but is not approved, so it contributes no tools.
   */
  enabled: boolean;
  /** Result of checking {@link command}; undefined for http/sse entries. */
  check?: McpCommandCheck;
}

/**
 * The subset of {@link McpServerEntry} the renderer sends when creating or
 * updating a server. Approval state and command checks are derived by the main
 * process, never supplied by the UI.
 */
export interface McpServerInput {
  name: string;
  transport: McpTransport;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

export const IPC_CHANNELS = {
  // Claude operations
  /** Send a message to Claude */
  CLAUDE_SEND: 'claude:send',
  /** Receive streaming chunk from Claude */
  CLAUDE_CHUNK: 'claude:chunk',
  /** Claude is requesting tool use approval */
  CLAUDE_TOOL_USE: 'claude:tool-use',
  /** Approve a pending action */
  CLAUDE_APPROVE: 'claude:approve',
  /** Reject a pending action */
  CLAUDE_REJECT: 'claude:reject',
  /** Error occurred during Claude interaction */
  CLAUDE_ERROR: 'claude:error',
  /** Claude finished processing */
  CLAUDE_DONE: 'claude:done',
  /** The CLI started a turn nobody sent, its answer to a background task finishing */
  CLAUDE_TURN_STARTED: 'claude:turn-started',
  /** Send a message into the turn running now, for Claude to read at its next step */
  CLAUDE_SEND_DURING_TURN: 'claude:send-during-turn',
  /** Take back a message sent into the running turn, before Claude reads it */
  CLAUDE_CANCEL_DURING_TURN: 'claude:cancel-during-turn',
  /** A message sent during a turn reached Claude, or never will */
  CLAUDE_PROMPT_DELIVERY: 'claude:prompt-delivery',
  /** Abort current Claude request */
  CLAUDE_ABORT: 'claude:abort',
  /** Stop one running background task */
  CLAUDE_STOP_TASK: 'claude:stop-task',
  /** Send one task running in the foreground to the background */
  CLAUDE_BACKGROUND_TASK: 'claude:background-task',
  /** A new discussion's CLI recorded the system prompt it started on, for good (conversationId, SystemPromptChoice). */
  CLAUDE_SYSTEM_PROMPT_RECORDED: 'claude:system-prompt-recorded',
  /** Read a background task's output, by task id, from a byte offset */
  CLAUDE_READ_TASK_OUTPUT: 'claude:read-task-output',
  /** An agent task's transcript, as chat messages */
  CLAUDE_GET_AGENT_TRANSCRIPT: 'claude:get-agent-transcript',
  /** Send action approval/rejection response */
  CLAUDE_ACTION_RESPONSE: 'claude:action-response',
  /** Available slash commands from SDK */
  CLAUDE_SLASH_COMMANDS: 'claude:slash-commands',
  /** Get available slash commands */
  CLAUDE_GET_COMMANDS: 'claude:get-commands',
  /** Subagents the session can delegate to. */
  CLAUDE_GET_AGENTS: 'claude:get-agents',
  /** Dry run: what a rewind to a given user message would restore. */
  CLAUDE_REWIND_PREVIEW: 'claude:rewind-preview',
  /** Perform the rewind. */
  CLAUDE_REWIND_APPLY: 'claude:rewind-apply',
  /** Built-in command action (clear, compact, etc.) */
  /** Get available models from SDK */
  CLAUDE_GET_MODELS: 'claude:get-models',
  /** Model changed event */
  CLAUDE_MODEL_CHANGED: 'claude:model-changed',
  /** The model the CLI reports it is actually running for a conversation */
  CLAUDE_ACTIVE_MODEL: 'claude:active-model',
  /** Model + token spend attributed to a background agent */
  CLAUDE_SUBAGENT_ACTIVITY: 'claude:subagent-activity',
  /** Background task notification */
  CLAUDE_TASK_NOTIFICATION: 'claude:task-notification',
  /** Authoritative live background-task list (REPLACE semantics) */
  CLAUDE_BACKGROUND_TASKS_CHANGED: 'claude:background-tasks-changed',
  /** Whether local dictation is available, and which models are cached */
  SPEECH_GET_AVAILABILITY: 'speech:get-availability',
  /** Transcribe a WAV buffer to text */
  SPEECH_TRANSCRIBE: 'speech:transcribe',
  /** Progress of a whisper model download */
  SPEECH_MODEL_PROGRESS: 'speech:model-progress',
  /** Delete the downloaded whisper models but those kept (SpeechService.removeModelsExcept) */
  SPEECH_REMOVE_MODELS_EXCEPT: 'speech:remove-models-except',
  /** Download a whisper model now, ahead of its first use (SpeechService.ensureModel) */
  SPEECH_PREPARE_MODEL: 'speech:prepare-model',
  /** Versions and environment facts for the About dialog */
  ABOUT_GET_INFO: 'about:get-info',
  /** Session usage update (token counts, cost) */
  CLAUDE_USAGE_UPDATE: 'claude:usage-update',
  /** Active query count changed */
  CLAUDE_ACTIVE_QUERIES: 'claude:active-queries',
  /** Get current active query status */
  CLAUDE_GET_ACTIVE_QUERIES: 'claude:get-active-queries',
  /** SDK session ID for conversation continuity */
  CLAUDE_SESSION_ID: 'claude:session-id',
  /** Get session permissions for a conversation */
  CLAUDE_GET_SESSION_PERMISSIONS: 'claude:get-session-permissions',
  /** Revoke a session permission */
  CLAUDE_REVOKE_SESSION_PERMISSION: 'claude:revoke-session-permission',
  /** Clear all session permissions for a conversation */
  CLAUDE_CLEAR_SESSION_PERMISSIONS: 'claude:clear-session-permissions',
  /** Seed the main-process cache from persisted per-conversation permissions on load */
  CLAUDE_SEED_SESSION_PERMISSIONS: 'claude:seed-session-permissions',
  /** Session permissions changed event */
  CLAUDE_SESSION_PERMISSIONS_CHANGED: 'claude:session-permissions-changed',
  /** A discussion's session schedules, as its last turn ended (SessionSchedule[]) */
  CLAUDE_SESSION_SCHEDULES: 'claude:session-schedules',
  /** Whether a Claude Code session's transcript is still on disk (boolean) */
  CLAUDE_SESSION_EXISTS: 'claude:session-exists',
  /** A discussion's Claude Code session turned out gone: seen deleted, or found so on resuming (conversationId) */
  CLAUDE_SESSION_GONE: 'claude:session-gone',
  /** How long Claude Code keeps sessions (SessionRetention) */
  CLAUDE_GET_SESSION_RETENTION: 'claude:get-session-retention',
  /** Set how long Claude Code keeps sessions, in days (SessionRetention) */
  CLAUDE_SET_SESSION_RETENTION: 'claude:set-session-retention',
  /** List allow rules and directories from the project's settings files */
  CLAUDE_GET_PROJECT_PERMISSIONS: 'claude:get-project-permissions',
  /** Remove an allow rule or directory from `.claude/settings.local.json` */
  CLAUDE_REVOKE_PROJECT_PERMISSION: 'claude:revoke-project-permission',
  CLAUDE_GET_CHANGE_GRANTS: 'claude:get-change-grants',
  /** Main → renderer: the permission mode Claude Code reports a discussion's session runs in. */
  CLAUDE_PERMISSION_MODE: 'claude:permission-mode',
  /** Renderer → main: edit without asking, or not, in a discussion's running session, now. */
  CLAUDE_SET_EDIT_WITHOUT_ASKING: 'claude:set-edit-without-asking',
  CLAUDE_SET_READ_ANYWHERE: 'claude:set-read-anywhere',
  /**
   * Main → renderer: a permissions change waits to be applied to a
   * discussion's session (what runs there, that applying would stop), or
   * null once applied — see ClaudeCodeService.requestRestart.
   */
  CLAUDE_PERMISSIONS_PENDING: 'claude:permissions-pending',
  /** Renderer → main: apply a discussion's pending permissions change now, stopping what runs. */
  CLAUDE_APPLY_PERMISSIONS_NOW: 'claude:apply-permissions-now',
  /** Renderer → main: a discussion's settings changed — its sandbox may need a new start of its session. */
  CLAUDE_DISCUSSION_SETTINGS_CHANGED: 'claude:discussion-settings-changed',
  /** System status note (compaction, model change, etc.) — rendered as a separator, not inline text */
  CLAUDE_SYSTEM_NOTE: 'claude:system-note',
  /** A turn was stopped by a claude.ai usage limit with a known reset time */
  CLAUDE_USAGE_LIMIT: 'claude:usage-limit',
  /** A claude.ai usage limit is close (UsageWarning), or no longer is (null) */
  CLAUDE_USAGE_WARNING: 'claude:usage-warning',
  /** Tool use captured from assistant message (all tools, including auto-approved) */
  CLAUDE_TOOL_CAPTURE: 'claude:tool-capture',
  /** Tool result written to disk (output file path) */
  CLAUDE_TOOL_RESULT: 'claude:tool-result',
  /**
   * An ask was allowed — by the user, or by a permission granted meanwhile —
   * and its card goes. Its call's status comes with it: 'approved' where the
   * call's result follows (CLAUDE_TOOL_RESULT ends it), 'executed' in channel
   * mode, where none does.
   */
  CLAUDE_TOOL_ALLOWED: 'claude:tool-allowed',
  /** A network ask expired: no command was left waiting on it (RunningCommands). Its card goes. */
  CLAUDE_ACTION_EXPIRED: 'claude:action-expired',
  /**
   * Asks still open when their turn was stopped or their session ended:
   * answered "cancelled" in the main process. Their cards go, and their calls,
   * which never ran, read not allowed.
   */
  CLAUDE_ASKS_WITHDRAWN: 'claude:asks-withdrawn',
  /** Channel mode status update (bridge health, session running) */
  CLAUDE_CHANNEL_STATUS: 'claude:channel-status',
  /** Claude wants to ask the user a multiple-choice question (AskUserQuestion tool) */
  CLAUDE_ASK_USER_QUESTION: 'claude:ask-user-question',
  /** Renderer sends the user's answer back to main for an AskUserQuestion */
  CLAUDE_USER_QUESTION_ANSWER: 'claude:user-question-answer',

  // Git operations
  /** Get git repository status */
  GIT_STATUS: 'git:status',
  /** What has changed in one file: uncommitted, or its last commit */
  GIT_FILE_CHANGES: 'git:file-changes',
  /** Commit all changes */
  GIT_COMMIT: 'git:commit',
  /** Pull from remote */
  GIT_PULL: 'git:pull',
  /** Push to remote */
  GIT_PUSH: 'git:push',
  /** Fetch from remote (background, updates tracking refs) */
  GIT_FETCH: 'git:fetch',
  /** List local + remote-tracking branches */
  GIT_LIST_BRANCHES: 'git:list-branches',
  /** Checkout an existing branch (or DWIM-create local from a remote ref) */
  GIT_CHECKOUT: 'git:checkout',
  /** Create a new branch from HEAD and (optionally) check it out */
  GIT_CREATE_BRANCH: 'git:create-branch',
  /** Git status changed (event from main to renderer) */
  GIT_STATUS_CHANGED: 'git:status-changed',
  /** Get local + global git user.name and user.email */
  GIT_GET_IDENTITY: 'git:get-identity',
  /** Write user.name and user.email to local repo or global config */
  GIT_SET_IDENTITY: 'git:set-identity',
  /** Git needs a login for a push or pull (event from main to renderer) */
  GIT_CREDENTIAL_REQUEST: 'git:credential-request',
  /** The user's answer to a credential request: a login, or null to cancel */
  GIT_CREDENTIAL_RESPOND: 'git:credential-respond',

  // File operations
  /** Open directory picker dialog */
  FILES_SELECT_DIR: 'files:select-directory',
  /** The entries of one directory of the working directory, one level deep */
  FILES_LIST_DIRECTORY: 'files:list-directory',
  /** Read contents of a file */
  FILES_READ: 'files:read',
  /** Read an image file a message points at by path, for display */
  FILES_READ_IMAGE: 'files:read-image',
  /** File system changes detected */
  FILES_CHANGED: 'files:changed',
  /** Open a file in the system's default application */
  FILES_OPEN: 'files:open',
  /** Show a file or folder selected in the system's file manager */
  FILES_SHOW_IN_FOLDER: 'files:show-in-folder',

  // MCP server management
  /** List the MCP servers declared in the project's .mcp.json */
  MCP_LIST: 'mcp:list',
  /** Create or update one server entry */
  MCP_SAVE: 'mcp:save',
  /** Delete a server entry */
  MCP_REMOVE: 'mcp:remove',
  /** Enable or disable a server without deleting it */
  MCP_SET_ENABLED: 'mcp:set-enabled',
  /** Check whether a stdio command is runnable on this machine */
  MCP_CHECK_COMMAND: 'mcp:check-command',
  /** Runtime facts the UI needs (bundled Node path, platform) */
  MCP_GET_RUNTIME_INFO: 'mcp:get-runtime-info',
  /** Open a file picker for choosing a server executable */
  MCP_PICK_EXECUTABLE: 'mcp:pick-executable',
  /** Open a file picker for choosing a credentials/JSON file */
  MCP_PICK_FILE: 'mcp:pick-file',
  /** The tools every project has (connectors, user-wide servers) and how each stands */
  MCP_GLOBAL_TOOLS: 'mcp:global-tools',
  /** Turn one of them off everywhere, or back on */
  MCP_SET_OFF_EVERYWHERE: 'mcp:set-off-everywhere',
  /** Create or update a user-wide server */
  MCP_USER_SAVE: 'mcp:user-save',
  /** Remove a user-wide server */
  MCP_USER_REMOVE: 'mcp:user-remove',
  /** The tools every project has, as one project has them */
  MCP_PROJECT_TOOLS: 'mcp:project-tools',
  /** Turn one of them on or off in a project */
  MCP_SET_ENABLED_IN_PROJECT: 'mcp:set-enabled-in-project',
  /** Open the claude.ai page that authorises one connector */
  MCP_CONNECTOR_AUTHORIZE: 'mcp:connector-authorize',

  // Config operations
  /** Get current configuration */
  CONFIG_GET: 'config:get',
  /** Update configuration */
  CONFIG_SET: 'config:set',
  /** Whether the Windows sandbox is set up on this computer (`claude sandbox status`) */
  SANDBOX_WINDOWS_STATUS: 'sandbox:windows-status',
  /** Set the Windows sandbox up (`claude sandbox install`, one administrator prompt) */
  SANDBOX_WINDOWS_INSTALL: 'sandbox:windows-install',
  /** Which listed folders sandboxed commands still cannot write to (Claude Code's own) */
  SANDBOX_FOLDERS_KEPT_READ_ONLY: 'sandbox:folders-kept-read-only',
  /** Configuration changed event */
  CONFIG_CHANGED: 'config:changed',

  // Conversation operations
  /** A page of the discussions list, active or archived; see ConversationListRequest. */
  CONVERSATION_LIST_PAGE: 'conversation:list-page',
  /** How many discussions are archived, by hand or for being inactive. */
  CONVERSATION_ARCHIVED_COUNT: 'conversation:archived-count',
  CONVERSATION_PROJECT_FOLDERS: 'conversation:project-folders',
  /** One discussion's list entry, or null when there is no such discussion. */
  CONVERSATION_SUMMARY: 'conversation:summary',
  CONVERSATION_SANDBOX_CHOICES: 'conversation:sandbox-choices',
  /** Archive a discussion, or bring it back. */
  CONVERSATION_SET_ARCHIVED: 'conversation:set-archived',
  CONVERSATION_SET_USAGE_LIMIT_WAIT: 'conversation:set-usage-limit-wait',
  CONVERSATION_RESTORE_USAGE_LIMIT_WAITS: 'conversation:restore-usage-limit-waits',
  /** Apply a ConversationUpdate — the renderer's only way to write. */
  CONVERSATION_UPDATE: 'conversation:update',
  /** Read a conversation's tail plus how much is older. */
  CONVERSATION_GET_WINDOW: 'conversation:get-window',
  /** Read a page of messages older than the ones already held. */
  CONVERSATION_GET_OLDER: 'conversation:get-older',
  /** Store image bytes against a conversation, returning a reference. */
  IMAGE_SAVE: 'image:save',
  /** Read stored image bytes back, by conversation and image id. */
  IMAGE_READ: 'image:read',
  /** Read a page of messages newer than the ones already held. */
  CONVERSATION_GET_NEWER: 'conversation:get-newer',
  /** Read the stretch of a conversation around one message. */
  CONVERSATION_GET_AROUND: 'conversation:get-around',
  /** Find the stored message holding a tool call, wherever it is in the conversation. */
  CONVERSATION_FIND_TOOL_CALL: 'conversation:find-tool-call',
  /** Rename a conversation */
  CONVERSATION_RENAME: 'conversation:rename',
  /** Delete a conversation */
  CONVERSATION_DELETE: 'conversation:delete',
  /** Search messages within one or all conversations */
  CONVERSATION_SEARCH: 'conversation:search',

  // Update operations
  /** Check for application updates */
  UPDATE_CHECK: 'update:check',
  /** Download available update */
  UPDATE_DOWNLOAD: 'update:download',
  /** Install downloaded update */
  UPDATE_INSTALL: 'update:install',
  /** Update is available */
  UPDATE_AVAILABLE: 'update:available',
  /** Update download progress */
  UPDATE_PROGRESS: 'update:progress',
  /** Update download completed */
  UPDATE_DOWNLOADED: 'update:downloaded',

  // Authentication operations
  /** Get current authentication status */
  AUTH_GET_STATUS: 'auth:get-status',
  /**
   * The account the current login belongs to — its email, organization and
   * plan. Separate from the status because answering means asking the CLI,
   * which takes a moment; the status stays instant.
   */
  AUTH_GET_ACCOUNT: 'auth:get-account',
  /** Start OAuth flow */
  AUTH_START_OAUTH: 'auth:start-oauth',
  /** Complete OAuth flow */
  AUTH_COMPLETE_OAUTH: 'auth:complete-oauth',
  /** Abandon a login in progress, ending the CLI process waiting for its code */
  AUTH_CANCEL_OAUTH: 'auth:cancel-oauth',
  /** Log out and clear credentials */
  AUTH_LOGOUT: 'auth:logout',
  /** Fired when stored credentials are invalidated (e.g. 401 from API) */
  AUTH_INVALIDATED: 'auth:invalidated',

  // Window operations
  /** Minimize application window */
  WINDOW_MINIMIZE: 'window:minimize',
  /** Maximize/restore application window */
  WINDOW_MAXIMIZE: 'window:maximize',
  /** Close application window */
  WINDOW_CLOSE: 'window:close',
  /**
   * Main → renderer: the window is closing; persist anything unsaved now.
   *
   * The renderer's own save-on-teardown hangs off `onUnmounted`, which is not
   * a reliable hook for a window actually closing, so the close is held open
   * for this instead of hoping.
   */
  WINDOW_FLUSH_BEFORE_CLOSE: 'window:flush-before-close',
  /** Renderer → main: finished persisting; the close may proceed. */
  WINDOW_FLUSH_COMPLETE: 'window:flush-complete',
  /**
   * Renderer → main: whether an ask for permission or a question waits on
   * the user, so the window can flash in the taskbar while they are elsewhere.
   */
  WINDOW_ATTENTION: 'window:attention',

  // Logging
  /**
   * Renderer → main: a warning or error, written to main.log.
   *
   * The renderer's console is only visible with devtools open, so a failure
   * that happened entirely in the renderer — a send that threw before main
   * saw it — left nothing in the one log a user can hand over.
   */
  LOG_WRITE: 'log:write',

  // Clipboard
  /**
   * Write text to the system clipboard through the main process.
   *
   * Not `navigator.clipboard`: in the renderer that write sits behind
   * Chromium's permission and focus gates, and this window denies every
   * permission except media, so a refusal there is indistinguishable from a
   * button that does nothing. Electron's own clipboard has no such gates.
   */
  CLIPBOARD_WRITE_TEXT: 'clipboard:write-text',
} as const;

/**
 * Type-safe IPC channel name derived from IPC_CHANNELS constant
 */
export type IpcChannelName = typeof IPC_CHANNELS[keyof typeof IPC_CHANNELS];

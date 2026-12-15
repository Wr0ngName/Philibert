/**
 * Permission Manager for Claude Code SDK
 *
 * Handles tool permission requests and user approval flow.
 * Extracted from ClaudeCodeService for better separation of concerns.
 */

import path from 'node:path';

import type {
  CanUseTool,
  PermissionResult,
  PermissionUpdate,
} from '@anthropic-ai/claude-agent-sdk';

import {
  ASK_USER_QUESTION_TOOL,
  parseAskUserQuestionEntries,
  type AskUserQuestionResultPayload,
} from '../../../shared/ask-user-question';
import { grantLabel } from '../../../shared/grant-label';
import { generateId, ID_PREFIXES } from '../../../shared/id';
import { ALL_NETWORK_RULE_CONTENT, networkRuleContent, SANDBOX_NETWORK_TOOL } from '../../../shared/sandbox';
import { SHELL_TOOLS } from '../../../shared/session-permissions';
import {
  PendingAction,
  ActionResponse,
  PermissionSuggestionInfo,
  PermissionScope,
  PermissionScopeOption,
  PermissionOptionVariant,
  PermissionContext,
  AskUserQuestionAction,
  AskUserQuestionDetails,
  AskUserQuestionEntry,
  AskUserQuestionResponse,
  AskUserQuestionAnswer,
} from '../../../shared/types';
import logger from '../../utils/logger';
import type ConfigService from '../ConfigService';

import type { SessionPermissionCache } from './SessionPermissionCache';
import type { CanUseToolRequest } from './can-use-tool-requests';
import { FILE_WRITE_TOOLS, OUTSIDE_FOLDERS_REASON } from './file-protection';
import { parseGenericToolInput, buildGenericToolDescription } from './tool-input-parser';


/**
 * What a network ask from a sandboxed command can grant, for the session or
 * the project: the host, as the WebFetch domain rule the CLI suggests for it
 * and opens the host for (P14), or every host (ALL_NETWORK_RULE_CONTENT) —
 * the session's kept by Philibert and given to the CLI as its other session
 * rules are. Not "the whole tool": neither a rule for the asking tool (P15)
 * nor for WebFetch as a whole (P16) opens any host.
 */
function networkSuggestions(ruleContent: string): PermissionUpdate[] {
  const rules = [{ toolName: 'WebFetch', ruleContent }];
  return [
    { type: 'addRules', rules, behavior: 'allow', destination: 'session' },
    { type: 'addRules', rules, behavior: 'allow', destination: 'localSettings' },
  ];
}

/** How far each scope reaches: a wider one covers the narrower. */
const SCOPE_PRIORITY: Record<PermissionScope, number> = { session: 0, project: 1, global: 2 };

/**
 * Why a session must start again, resuming, before its next message once a
 * network ask is allowed — or null. Claude Code keeps every host an ask was
 * allowed for in its own memory, for the rest of the session, whatever the
 * answer granted, and nothing takes one out but a new start (measured, CLI
 * 2.1.332: a host allowed once was not asked again; nor after its rules were
 * removed). And a settings-file rule does not reach the running session's
 * sandbox: "any site" saved for the project left the next host asked, even
 * seconds later; a new start reads it.
 *
 * - Allowed once: not kept past this command's turn — without the new start,
 *   "Allow" kept the host for the whole session.
 * - Any site, saved for the project or everywhere: in force from the next
 *   message.
 * - A host or any site for the session: its rule is in the session's flag
 *   settings, live (P21) — nothing to do.
 */
export function networkRestartReason(host: string, granted: PermissionUpdate[], scope: PermissionScope | undefined): string | null {
  if (!scope) return `network access allowed once: ${host}`;
  return savedAllSitesRules(granted).length > 0 ? `any site allowed for the ${scope === 'global' ? 'user' : 'project'}` : null;
}

/** "Any site" as granted saved for the project or the user, as a settings file writes the rule: none, or that one. */
function savedAllSitesRules(granted: PermissionUpdate[]): string[] {
  const saved = granted.some((u) => u.type === 'addRules' && u.behavior === 'allow' && u.destination !== 'session'
    && u.rules.some((r) => r.toolName === 'WebFetch' && r.ruleContent === ALL_NETWORK_RULE_CONTENT));
  return saved ? [`WebFetch(${ALL_NETWORK_RULE_CONTENT})`] : [];
}

/** Prefix used by Claude Code for user messages that answer an AskUserQuestion */
export const ASK_USER_QUESTION_PREFIX = '[User answered AskUserQuestion]:';

/**
 * Internal representation of a pending permission request
 */
/**
 * What an ask's options are built from: Claude Code's suggestions, made into
 * the project and session options (withProjectScopeSuggestions), and its own
 * narrower rules for the project and the session.
 */
interface OfferedGrants {
  suggestions: PermissionUpdate[];
  narrowProject?: PermissionUpdate[];
  narrowSession?: PermissionUpdate[];
}

interface PendingPermission {
  actionId: string;
  toolName: string;
  input: Record<string, unknown>;
  resolve: (result: PermissionResult) => void;
  reject: (error: Error) => void;
  /** What the options are built from: see OfferedGrants. */
  offered?: OfferedGrants;
  /** The options the card offered: an answer grants only one of these (optionUpdates). */
  options?: PermissionScopeOption[];
  /** Allowed once at most: see PendingAction.onceOnly. */
  onceOnly?: boolean;
  /** Only the person may answer it: see noteCanUseToolRequest. */
  manualApprovalRequired?: boolean;
  /** Cleanup function to remove the abort event listener */
  cleanupAbortHandler?: () => void;
}

/**
 * Internal representation of a pending AskUserQuestion request.
 *
 * Unlike a normal permission, AskUserQuestion needs the user to *answer*, not
 * just allow/deny. We hold the canUseTool resolver until the answer arrives,
 * then short-circuit the tool execution with a synthetic result and inject a
 * follow-up `[User answered AskUserQuestion]:` user message — matching the
 * CLI's documented convention so the model treats the answer as direct user
 * intent.
 */
interface PendingQuestion {
  actionId: string;
  questions: AskUserQuestionEntry[];
  resolve: (result: PermissionResult) => void;
  cleanupAbortHandler?: () => void;
}

/**
 * What Claude is told of a call the user denied, as its result: Claude Code's
 * own words for a rejected call (CLI 2.1.332), with the user's reason after
 * them when one was given. Without one, Claude Code goes on to "STOP what you
 * are doing and wait": not said here, as the turn does not stop.
 */
export const DENIED_MESSAGE = "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file).";

export function deniedMessage(reason?: string): string {
  const said = reason?.trim();
  return said ? `${DENIED_MESSAGE} To tell you how to proceed, the user said:\n${said}` : DENIED_MESSAGE;
}

/**
 * Callback for emitting tool use events to the renderer
 */
type ToolUseEmitter = (action: PendingAction) => void;

/**
 * Callback for telling the renderer an ask was allowed by a permission
 * granted meanwhile: its card goes, its call goes on running.
 */
type ToolAllowedEmitter = (actionId: string) => void;

/**
 * Callback for pushing a follow-up `[User answered AskUserQuestion]:` SDKUserMessage
 * into the conversation's input channel after the user answers a question.
 */
type AskUserQuestionFollowUpEmitter = (text: string) => void;

/**
 * What the permission manager needs from the session it answers for, to
 * grant something "for this session".
 */
export interface SessionGrantHooks {
  /**
   * Give the CLI the session's grants as they now are (see
   * ClaudeCodeService.syncSessionGrants). Awaited before the approved tool is
   * let run, so that the CLI has the rule when the next call comes.
   */
  sync(): Promise<void>;
  /** Whether the session runs its shell commands sandboxed. */
  sandboxed(): boolean;
  /**
   * Start the session again, resuming it, once no turn nor background task
   * runs in it: for what only a new start takes in — see
   * networkRestartReason. Never over running work: nothing is lost for it.
   */
  restartWhenIdle(reason: string): Promise<void>;
  /**
   * Give the running session, among its session rules, rules just saved for
   * the project or the user that it reads only once it starts again: see
   * savedRulesUntilRestart. Given to the CLI by the next sync.
   */
  keepSavedRulesUntilRestart(rules: string[]): void;
}

/** An allow rule for this session: kept by Philibert, given to the CLI by syncSessionGrants. */
function isSessionAllowRule(update: PermissionUpdate): update is Extract<PermissionUpdate, { type: 'addRules' | 'replaceRules' }> {
  return (update.type === 'addRules' || update.type === 'replaceRules')
    && update.behavior === 'allow'
    && (update.destination === 'session' || update.destination === 'cliArg');
}

/**
 * Manages tool permission requests and user approval flow
 */
export class PermissionManager {
  private configService: ConfigService;
  private pendingPermissions: Map<string, PendingPermission> = new Map();
  private pendingQuestions: Map<string, PendingQuestion> = new Map();
  /** Tool uses whose ask the CLI said only a person may approve, not yet asked. */
  private manualApprovalToolUses = new Set<string>();
  private emitToolUse: ToolUseEmitter;
  private emitToolAllowed?: ToolAllowedEmitter;
  private emitQuestionFollowUp?: AskUserQuestionFollowUpEmitter;

  constructor(
    configService: ConfigService,
    emitToolUse: ToolUseEmitter,
    private sessionPermissionCache?: SessionPermissionCache,
    private conversationId?: string,
    emitToolAllowed?: ToolAllowedEmitter,
    emitQuestionFollowUp?: AskUserQuestionFollowUpEmitter,
    private sessionGrants?: SessionGrantHooks,
  ) {
    this.configService = configService;
    this.emitToolUse = emitToolUse;
    this.emitToolAllowed = emitToolAllowed;
    this.emitQuestionFollowUp = emitQuestionFollowUp;
  }

  /**
   * What the CLI said about an ask that the SDK does not pass to canUseTool
   * (see can-use-tool-requests.ts), noted before canUseTool is called for it.
   *
   * An ask a safety check requires a person to approve — `rm -rf /`, a
   * variable that may be empty in `rm -f $P/*` — comes whatever is allowed,
   * and no rule can stop it coming. So it is allowed once or denied: no
   * "allow for this session/project" that would not do what it says, and
   * neither this app's own session grants nor another ask's "always" answer
   * it in the person's place.
   */
  noteCanUseToolRequest(request: CanUseToolRequest): void {
    if (request.manualApprovalRequired) this.manualApprovalToolUses.add(request.toolUseId);
  }

  /**
   * Create the canUseTool callback for custom permission handling
   * This is called by the SDK when Claude wants to use a tool
   */
  createCanUseToolCallback(): CanUseTool {
    return async (toolName, input, options): Promise<PermissionResult> => {
      const actionId = generateId(ID_PREFIXES.ACTION);
      const manualApprovalRequired = this.manualApprovalToolUses.delete(options.toolUseID);
      // Neither ask may be remembered: allowed once, at most.
      const onceOnly = manualApprovalRequired || !!options.suppressAlwaysAllowRule;

      // Why the CLI asked and what it offers decide what the card can offer —
      // and are what a "it keeps asking" report has to be traced from.
      logger.info('Tool permission requested', {
        actionId,
        toolName,
        input,
        decisionReason: options.decisionReason,
        suggestions: options.suggestions,
        ...(options.suppressAlwaysAllowRule ? { suppressAlwaysAllowRule: true } : {}),
        ...(manualApprovalRequired ? { manualApprovalRequired: true } : {}),
      });

      // Check if operation was aborted
      if (options.signal.aborted) {
        return {
          behavior: 'deny',
          message: 'Operation was cancelled',
          interrupt: true,
        };
      }

      // AskUserQuestion intercept: surface the question in the UI and await
      // the user's answer. We short-circuit the SDK's built-in TTY renderer
      // (which would otherwise fail in the pipe-stdio SDK subprocess) and
      // inject the answer back via a `[User answered AskUserQuestion]:`
      // user message (CLI convention).
      if (toolName === ASK_USER_QUESTION_TOOL) {
        return this.handleAskUserQuestionRequest(actionId, options.toolUseID, input, options.signal);
      }

      // Auto-approve read operations if configured — but not an ask only the
      // person may answer.
      const config = await this.configService.getConfig();
      if (!manualApprovalRequired && config.autoApproveReads && this.isReadOnlyTool(toolName)) {
        logger.debug('Auto-approving read operation', { toolName });
        return {
          behavior: 'allow',
          updatedInput: input,
        };
      }

      // In a sandboxed discussion a command cannot leave the sandbox
      // (allowUnsandboxedCommands: false): asked to, the CLI runs it inside
      // all the same (P12, P19). The flag is taken off what is approved, and
      // the card says so, rather than approving a request that reads as
      // "outside" and runs inside.
      const sandboxed = this.sessionGrants?.sandboxed() ?? false;
      const isShell = SHELL_TOOLS.has(toolName);
      const escapeRefused = sandboxed && isShell && input.dangerouslyDisableSandbox === true;
      if (escapeRefused) {
        input = Object.fromEntries(Object.entries(input).filter(([key]) => key !== 'dangerouslyDisableSandbox'));
      }
      const networkHost = toolName === SANDBOX_NETWORK_TOOL && typeof input.host === 'string' && input.host
        ? input.host
        : undefined;

      // No check of the session's own grants here: the CLI has them as rules
      // (SessionGrantHooks.sync) and matches them itself, so an ask that
      // reaches this point is one none of them covers. Answering it from the
      // grants by tool name allowed every command of a tool that was granted
      // one command of it.

      // Create pending action for UI (include permission info from SDK suggestions)
      // When the CLI says this ask must not offer "don't ask again" — the rule
      // it would write grants more than this one action — or that only the
      // person may approve it, the card offers allowing it once, and nothing
      // more.
      const isFileTool = !!FILE_WRITE_TOOLS[toolName];
      const offered: OfferedGrants | undefined = onceOnly
        ? undefined
        : networkHost
          ? { suggestions: networkSuggestions(networkRuleContent(networkHost)) }
          : isFileTool
            ? { suggestions: options.suggestions ?? [] }
            : this.withProjectScopeSuggestions(toolName, options.suggestions);
      const permissionInfo = !offered
        ? undefined
        : networkHost
          ? this.networkPermissionInfo(networkHost, offered)
          : isFileTool
            ? this.fileToolPermissionInfo(offered.suggestions, toolName, input, options.decisionReason)
            : this.describePermissionSuggestions(toolName, offered, input);
      const permissionContext: PermissionContext | undefined =
        (options.blockedPath || options.decisionReason)
          ? {
            blockedPath: options.blockedPath,
            decisionReason: options.decisionReason,
          }
          : undefined;
      const created = this.createPendingAction(actionId, toolName, input, permissionInfo, permissionContext);
      const action = created && {
        ...created,
        toolUseBlockId: options.toolUseID,
        ...(onceOnly ? { onceOnly: true } : {}),
        ...(isShell ? { shell: { sandboxed, ...(escapeRefused ? { escapeRefused: true } : {}) } } : {}),
        ...(networkHost ? { networkHost, description: `Network access: ${networkHost}` } : {}),
      };
      if (!action) {
        logger.warn('Could not create action for tool', { toolName });
        return {
          behavior: 'deny',
          message: `Unknown tool: ${toolName}`,
        };
      }

      // Send to renderer for user approval
      this.emitToolUse(action);

      // Create promise that will be resolved when user responds
      return new Promise<PermissionResult>((resolve, reject) => {
        const pendingPermission: PendingPermission = {
          actionId,
          toolName,
          input,
          resolve,
          reject,
          ...(offered ? { offered } : {}),
          ...(permissionInfo ? { options: permissionInfo.scopeOptions } : {}),
          ...(onceOnly ? { onceOnly: true } : {}),
          ...(manualApprovalRequired ? { manualApprovalRequired: true } : {}),
        };

        // Set up named abort handler so it can be removed after resolution
        const abortHandler = () => {
          const pending = this.pendingPermissions.get(actionId);
          if (pending) {
            this.pendingPermissions.delete(actionId);
            resolve({
              behavior: 'deny',
              message: 'Operation was cancelled',
              interrupt: true,
            });
          }
        };

        pendingPermission.cleanupAbortHandler = () => {
          // Guard: signal may not support removeEventListener in test environments
          if (typeof options.signal.removeEventListener === 'function') {
            options.signal.removeEventListener('abort', abortHandler);
          }
        };

        this.pendingPermissions.set(actionId, pendingPermission);
        options.signal.addEventListener('abort', abortHandler);
      });
    };
  }

  /**
   * Surface an AskUserQuestion to the user and await their answer.
   *
   * Returns a PermissionResult that short-circuits the SDK's built-in
   * tool execution. We resolve the canUseTool promise with `behavior: 'deny'`
   * carrying a synthetic result that mirrors AskUserQuestionOutput so the
   * model has a structured tool_result to read. Independently, we push a
   * follow-up `[User answered AskUserQuestion]:` user message via the
   * emitQuestionFollowUp callback — matching the CLI convention so the
   * model treats the answer as direct user intent.
   */
  private handleAskUserQuestionRequest(
    actionId: string,
    toolUseBlockId: string,
    input: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<PermissionResult> {
    const questions = parseAskUserQuestionEntries(input);

    if (questions.length === 0) {
      logger.warn('AskUserQuestion called with no parseable questions', { input });
      return Promise.resolve({
        behavior: 'deny',
        message: 'AskUserQuestion was called with an invalid or empty questions payload.',
        interrupt: false,
      });
    }

    const details: AskUserQuestionDetails = {
      questions,
      truncated: false,
    };

    const action: AskUserQuestionAction = {
      id: actionId,
      toolUseBlockId,
      type: 'ask-user-question',
      toolName: ASK_USER_QUESTION_TOOL,
      input,
      description: questions[0].question,
      status: 'pending',
      timestamp: Date.now(),
      details,
    };

    this.emitToolUse(action);

    return new Promise<PermissionResult>((resolve) => {
      const pending: PendingQuestion = {
        actionId,
        questions,
        resolve,
      };

      const abortHandler = () => {
        if (this.pendingQuestions.delete(actionId)) {
          resolve({
            behavior: 'deny',
            message: 'AskUserQuestion was cancelled.',
            interrupt: true,
          });
        }
      };

      pending.cleanupAbortHandler = () => {
        if (typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', abortHandler);
        }
      };

      this.pendingQuestions.set(actionId, pending);
      signal.addEventListener('abort', abortHandler);
    });
  }

  /**
   * Handle the user's answer to an AskUserQuestion.
   *
   * Returns true if an answer was applied, false if the actionId wasn't pending
   * (e.g. already cancelled).
   */
  handleQuestionAnswer(response: AskUserQuestionResponse): boolean {
    const pending = this.pendingQuestions.get(response.actionId);
    if (!pending) {
      logger.warn('No pending question for action', { actionId: response.actionId });
      return false;
    }

    this.pendingQuestions.delete(response.actionId);
    pending.cleanupAbortHandler?.();

    if (response.cancelled) {
      logger.info('User cancelled AskUserQuestion', { actionId: response.actionId });
      pending.resolve({
        behavior: 'deny',
        message: 'User cancelled the question.',
        interrupt: false,
      });
      return true;
    }

    const syntheticResult = this.buildSyntheticQuestionResult(pending.questions, response.answers);

    logger.info('User answered AskUserQuestion', {
      actionId: response.actionId,
      answerCount: response.answers.length,
    });

    // Resolve canUseTool with deny + structured payload so the model has a
    // tool_result even though we suppressed the built-in tool execution.
    pending.resolve({
      behavior: 'deny',
      message: JSON.stringify(syntheticResult),
      interrupt: false,
    });

    // Inject the prefixed user message so the model treats the answer as
    // direct user intent (CLI convention from `[User answered AskUserQuestion]:`).
    if (this.emitQuestionFollowUp) {
      const followUp = this.formatFollowUpMessage(pending.questions, response.answers);
      this.emitQuestionFollowUp(followUp);
    }

    return true;
  }

  /**
   * Build the synthetic AskUserQuestionOutput-shaped payload returned as the
   * tool_result (via canUseTool deny message). Mirrors the SDK's
   * AskUserQuestionOutput type.
   */
  private buildSyntheticQuestionResult(
    questions: AskUserQuestionEntry[],
    answers: AskUserQuestionAnswer[],
  ): AskUserQuestionResultPayload {
    const answersMap: Record<string, string> = {};
    const annotations: Record<string, { preview?: string; notes?: string }> = {};

    for (const a of answers) {
      answersMap[a.question] = a.answer;
      if (a.preview || a.notes) {
        annotations[a.question] = {
          ...(a.preview ? { preview: a.preview } : {}),
          ...(a.notes ? { notes: a.notes } : {}),
        };
      }
    }

    const result: AskUserQuestionResultPayload = {
      questions,
      answers: answersMap,
    };
    if (Object.keys(annotations).length > 0) {
      result.annotations = annotations;
    }
    return result;
  }

  /**
   * Format the `[User answered AskUserQuestion]:` follow-up user message.
   *
   * For a single question, uses a compact `<question>: <answer>` form.
   * For multiple questions, lists each on its own line.
   */
  private formatFollowUpMessage(
    questions: AskUserQuestionEntry[],
    answers: AskUserQuestionAnswer[],
  ): string {
    const answeredByQuestion = new Map(answers.map((a) => [a.question, a]));
    const lines: string[] = [];

    for (const q of questions) {
      const a = answeredByQuestion.get(q.question);
      if (!a) continue;
      const note = a.notes ? ` (${a.notes})` : '';
      lines.push(`${q.question} ${a.answer}${note}`);
    }

    const body = lines.length === 0
      ? '(user provided no answer)'
      : lines.length === 1
        ? lines[0]
        : lines.map((l) => `- ${l}`).join('\n');

    return `${ASK_USER_QUESTION_PREFIX} ${body}`;
  }

  /**
   * Check if a tool is read-only (safe to auto-approve)
   */
  private isReadOnlyTool(toolName: string): boolean {
    const readOnlyTools = ['Read', 'Glob', 'Grep', 'LS', 'ListFiles'];
    return readOnlyTools.includes(toolName);
  }

  /**
   * Map SDK PermissionUpdateDestination to our PermissionScope.
   * Defaults to 'session' for unknown destinations (defensive).
   */
  private mapDestinationToScope(destination: string): PermissionScope {
    switch (destination) {
      case 'userSettings':
        return 'global';
      case 'projectSettings':
      case 'localSettings':
        return 'project';
      case 'session':
      case 'cliArg':
      default:
        return 'session';
    }
  }

  /**
   * The project-scope grant: the same as "this session" — the requesting
   * tool, whatever its input — remembered for the project.
   *
   * "Allow <tool> this session" allows the whole tool (handleActionResponse
   * grants the tool with no rule content). The project option used to pass on the CLI's own `localSettings` suggestion instead,
   * and for a command tool that is the exact command line: "Allow PowerShell
   * (Get-ChildItem -Force | Select-Object …) in project" saved a rule only
   * that one command would ever match. The two options granted different
   * things under the same wording.
   *
   * So the project option is built here, from what the session and project
   * suggestions grant:
   * - allow rules → an allow rule for each of their tools, with no rule
   *   content; `setMode: acceptEdits` (file edits) with no rule → one for the
   *   requesting tool. Not the mode: a persisted mode would change the
   *   project's default mode for every tool;
   * - `addDirectories` → the same directories;
   * all with destination `localSettings`, where the CLI keeps "don't ask
   * again in this project" (`.claude/settings.local.json`); the SDK writes
   * them there when they come back through `updatedPermissions`. The CLI's
   * own narrower project rules are replaced by it. Global suggestions are
   * left as they are, and alone they do not make a project option.
   *
   * With no suggestion at all, the project option is the requesting tool,
   * as "this session" is. The CLI suggests its rules one command at a time
   * and leaves out what it cannot write one for — a pipeline in a compound
   * PowerShell command, an argument it cannot check — so such a request came
   * with no suggestion, and offered "this session" but nothing for the
   * project. Not a refusal: that is `suppressAlwaysAllowRule`, which never
   * reaches here. And the CLI checks what comes back anyway, dropping a
   * whole-tool rule for a tool that must not have one.
   *
   * No project option when nothing is granted: only a deny, or a mode that
   * is not a tool grant (the plan-mode exits).
   *
   * The CLI's narrower rules are offered for the session too
   * (`narrowSession`): the same rules, kept for this session only. The CLI
   * suggests them for a settings file alone — for a command, "this command"
   * or a prefix — so without this option the only way not to be asked again
   * in the session was to allow the whole tool.
   */
  private withProjectScopeSuggestions(
    toolName: string,
    suggestions?: PermissionUpdate[]
  ): { suggestions: PermissionUpdate[]; narrowProject?: PermissionUpdate[]; narrowSession?: PermissionUpdate[] } {
    if (!suggestions || suggestions.length === 0) {
      return {
        suggestions: [{ type: 'addRules', rules: [{ toolName }], behavior: 'allow', destination: 'localSettings' }],
      };
    }

    const isProject = (s: PermissionUpdate) => this.mapDestinationToScope(s.destination) === 'project';
    // The CLI's own narrower project rules (this exact command, a prefix, a
    // domain): offered as the project's second option.
    const narrowRules = suggestions.filter((s) =>
      isProject(s) && s.type === 'addRules' && s.behavior === 'allow' && s.rules.some((r) => r.ruleContent));
    const local = suggestions.filter((s) => this.mapDestinationToScope(s.destination) !== 'global');
    const wholeTools = (rules: { toolName: string }[]) => this.wholeToolsFor(toolName, rules);
    const tools = wholeTools(local.flatMap((s) => (s.type === 'addRules' && s.behavior === 'allow' ? s.rules : [])));
    if (tools.length === 0 && local.some((s) => s.type === 'setMode' && s.mode === 'acceptEdits')) {
      tools.push(toolName);
    }
    const directories = [...new Set(local.flatMap((s) => (s.type === 'addDirectories' ? s.directories : [])))];
    if (tools.length === 0 && directories.length === 0) return { suggestions };

    // "This session" grants the whole tool, as its label says, so its rules go
    // to the CLI as the whole tool; the CLI's narrower rules are the
    // session's narrow option (narrowSession). The CLI may
    // suggest a path for a file outside the project ("Read(//c/…/tasks/**)"),
    // and passing that on named the option after a rule it did not keep to.
    const isSession = (s: PermissionUpdate) => this.mapDestinationToScope(s.destination) === 'session';
    const isSessionAllow = (s: PermissionUpdate): s is Extract<PermissionUpdate, { type: 'addRules' }> =>
      isSession(s) && s.type === 'addRules' && s.behavior === 'allow';
    // Decided over all the session's rules at once: a request for one tool
    // can come with rules for several.
    const sessionRuleTools = suggestions.filter(isSessionAllow).flatMap((s) => s.rules);
    const sessionTools = wholeTools(sessionRuleTools);
    const sessionSwapped = sessionRuleTools.length > 0 && !sessionRuleTools.some((r) => r.toolName === toolName);
    const kept = suggestions
      .filter((s) => !(isProject(s) && (s.type === 'addRules' || s.type === 'addDirectories')))
      .map((s): PermissionUpdate => (isSessionAllow(s)
        ? {
          ...s,
          rules: (sessionSwapped ? sessionTools : [...new Set(s.rules.map((r) => r.toolName))])
            .map((tool) => ({ toolName: tool })),
        }
        : s));
    const projectDirectories: PermissionUpdate[] = directories.length > 0
      ? [{ type: 'addDirectories', directories, destination: 'localSettings' }]
      : [];
    const project: PermissionUpdate[] = [];
    if (tools.length > 0) {
      project.push({ type: 'addRules', rules: tools.map((tool) => ({ toolName: tool })), behavior: 'allow', destination: 'localSettings' });
    }
    project.push(...projectDirectories);
    return {
      suggestions: [...kept, ...project],
      ...(narrowRules.length > 0
        ? {
          narrowProject: [...narrowRules, ...projectDirectories],
          narrowSession: narrowRules.map((rule): PermissionUpdate => ({ ...rule, destination: 'session' })),
        }
        : {}),
    };
  }

  /**
   * The tools a whole-tool grant names, from the rules the CLI suggested:
   * those rules' tools — unless none of them is the tool asking, in which
   * case the tool asking.
   *
   * Monitor asks with Bash rules (its commands go through the shell's
   * permission check), and measured on CLI 2.1.280: a project `Bash` rule
   * does not cover Monitor — it asked again for every Monitor command — while
   * `Monitor`, or the CLI's own `Bash(<that command>)`, does. So "Allow Bash
   * in project" saved a rule that never applied to what was being approved.
   */
  private wholeToolsFor(toolName: string, rules: { toolName: string }[]): string[] {
    const named = [...new Set(rules.map((r) => r.toolName))];
    return named.length === 0 || named.includes(toolName) ? named : [toolName];
  }

  /**
   * The options an ask offers besides "Allow" (once), each labelled from
   * exactly what it grants (grant-label, optionUpdates). Narrower first:
   *
   * - for a scope with the CLI's own narrower rules (this command, a prefix,
   *   a path): those rules (`narrow`);
   * - the scope's whole grant: the tool whole, and what the CLI suggested
   *   with it for that scope (folders, other rules);
   *
   * for this discussion ("session"), the project, and every project where
   * the CLI suggests one. An option that would grant nothing is left out —
   * a mode alone is not a grant (DiscussionSettings.editWithoutAsking).
   */
  private describePermissionSuggestions(
    toolName: string,
    offered: OfferedGrants,
    input?: Record<string, unknown>,
  ): PermissionSuggestionInfo {
    const scopes = (['session', 'project', 'global'] as const).filter((scope) =>
      scope === 'session' || offered.suggestions.some((s) => this.mapDestinationToScope(s.destination) === scope));
    const candidates: Array<Omit<PermissionScopeOption, 'label'>> = scopes.flatMap((scope) => [
      ...((scope === 'session' && offered.narrowSession) || (scope === 'project' && offered.narrowProject)
        ? [{ scope, variant: 'narrow' as const }]
        : []),
      { scope },
    ]);
    const scopeOptions = candidates.flatMap((option): PermissionScopeOption[] => {
      const updates = this.optionUpdates(toolName, offered, option);
      return updates.length > 0 ? [{ ...option, label: grantLabel(updates, option.scope, input) }] : [];
    });
    return { scopeOptions };
  }

  /**
   * A network ask's options, host first: the host asked for, and every host
   * (`all-network`), confirmed on the card before it is granted — for this
   * discussion and for the project.
   */
  private networkPermissionInfo(host: string, offered: OfferedGrants): PermissionSuggestionInfo {
    const scopeOptions = (['session', 'project'] as const).flatMap((scope): PermissionScopeOption[] =>
      ([undefined, 'all-network'] as const).map((variant) => {
        const option = { scope, ...(variant ? { variant } : {}) };
        return { ...option, label: grantLabel(this.optionUpdates(SANDBOX_NETWORK_TOOL, offered, option), scope, { host }) };
      }));
    return { scopeOptions };
  }

  /**
   * The options of an ask by one of Claude's file-writing tools: switching
   * the discussion to "edit without asking" (the renderer does that, then
   * allows this one write), and — for a file outside the folders — adding
   * its folder to the folders Claude may change, for this discussion or the
   * project. Never the tool whole: a rule for Write lets it write anywhere
   * unasked.
   *
   * The folder is the one Claude Code suggests when it asks itself (the
   * file's: `/tmp` for `/tmp/toto.test`, main.log 2026-11-29 21:37:41);
   * when the file protection is what asks, Claude Code suggests nothing
   * (measured on CLI 2.1.332), and it is the file's folder likewise.
   */
  private fileToolPermissionInfo(
    suggestions: PermissionUpdate[] | undefined,
    toolName: string,
    input: Record<string, unknown>,
    decisionReason: string | undefined,
  ): PermissionSuggestionInfo {
    const suggested = [...new Set((suggestions ?? []).flatMap((s) => (s.type === 'addDirectories' ? s.directories : [])))];
    // As Claude wrote it: absolute, as its file tools take a path. A relative
    // one is not resolved here, away from the discussion's folder: no folder
    // is offered for it.
    const file = decisionReason === OUTSIDE_FOLDERS_REASON ? input[FILE_WRITE_TOOLS[toolName]] : undefined;
    const folders = suggested.length > 0 ? suggested : typeof file === 'string' && path.isAbsolute(file) ? [path.dirname(file)] : [];
    const scopeOptions: PermissionScopeOption[] = [
      { scope: 'session', variant: 'edit-mode', label: 'Edit without asking in the allowed folders, in this discussion' },
      ...(folders.length > 0
        ? (['session', 'project'] as const).map((scope): PermissionScopeOption => ({
          scope,
          variant: 'folder',
          folders,
          // A project's goes in the project's list (the renderer puts it
          // there), which every discussion of the project gets.
          label: grantLabel([{ type: 'addDirectories', directories: folders, destination: scope === 'project' ? 'localSettings' : 'session' }], scope),
        }))
        : []),
    ];
    return { scopeOptions };
  }

  /**
   * Create a PendingAction from tool info for UI display
   */
  private createPendingAction(
    actionId: string,
    toolName: string,
    input: Record<string, unknown>,
    permissionInfo?: PermissionSuggestionInfo,
    permissionContext?: PermissionContext,
  ): PendingAction | null {
    const baseFields = {
      id: actionId,
      toolName,
      input,
      status: 'pending' as const,
      timestamp: Date.now(),
      ...(permissionInfo ? { permissionInfo } : {}),
      ...(permissionContext ? { permissionContext } : {}),
    };

    // Defense-in-depth: AskUserQuestion must always be routed through
    // handleAskUserQuestionRequest, never built as a generic permission
    // dialog. If we reach this point with AskUserQuestion the intercept
    // was bypassed — return null so the caller surfaces a clean error
    // instead of showing a misleading "Tool: AskUserQuestion" prompt.
    if (toolName === ASK_USER_QUESTION_TOOL) {
      logger.error('createPendingAction reached with AskUserQuestion — intercept was bypassed', {
        actionId,
      });
      return null;
    }

    switch (toolName) {
      case 'Edit':
        return {
          ...baseFields,
          type: 'file-edit' as const,
          description: `Edit file: ${input.file_path}`,
          details: {
            filePath: input.file_path as string,
            originalContent: input.old_string as string | undefined,
            newContent: input.new_string as string,
          },
        };

      case 'Write':
        return {
          ...baseFields,
          type: 'file-create' as const,
          description: `Write file: ${input.file_path}`,
          details: {
            filePath: input.file_path as string,
            content: input.content as string,
          },
        };

      case 'Bash': {
        const cmd = input.command as string;
        return {
          ...baseFields,
          type: 'bash-command' as const,
          description: `Run command: ${cmd.length > 50 ? cmd.slice(0, 50) + '...' : cmd}`,
          details: {
            command: cmd,
            workingDirectory: (input.cwd as string) || '',
          },
        };
      }

      case 'Read':
        return {
          ...baseFields,
          type: 'read-file' as const,
          description: `Read file: ${input.file_path}`,
          details: {
            filePath: input.file_path as string,
          },
        };

      case 'Glob':
        return {
          ...baseFields,
          type: 'read-file' as const,
          description: `Search files: ${input.pattern}`,
          details: {
            filePath: (input.path as string) || '.',
          },
        };

      case 'Grep':
        return {
          ...baseFields,
          type: 'read-file' as const,
          description: `Search content: ${input.pattern}`,
          details: {
            filePath: (input.path as string) || '.',
          },
        };

      default: {
        // Generic rendering for tools without a dedicated card (MCP tools,
        // Task, WebFetch, etc.). The old behaviour was to dump
        // `JSON.stringify(input)` into a bash-command card, which mangled
        // multi-line commands and buried the input.description.
        const details = parseGenericToolInput(input);
        return {
          ...baseFields,
          type: 'generic-tool' as const,
          description: buildGenericToolDescription(toolName, details),
          details,
        };
      }
    }
  }

  /**
   * Filter suggestions to those matching a chosen scope.
   * When a broader scope is chosen, also includes narrower scope suggestions
   * (e.g., choosing "project" also includes "session" suggestions, since
   * session permissions aren't persisted to disk by the SDK).
   */
  private filterSuggestionsByScope(
    suggestions: PermissionUpdate[],
    chosenScope: PermissionScope
  ): PermissionUpdate[] {
    const chosenPriority = SCOPE_PRIORITY[chosenScope];

    return suggestions.filter((s) => {
      const suggestionScope = this.mapDestinationToScope(s.destination);
      // Include suggestions at the chosen scope or narrower
      return SCOPE_PRIORITY[suggestionScope] <= chosenPriority;
    });
  }

  /**
   * Handle action response from renderer (approve/reject)
   */
  async handleActionResponse(response: ActionResponse): Promise<void> {
    const pending = this.pendingPermissions.get(response.actionId);
    if (!pending) {
      logger.warn('No pending permission found for action', { actionId: response.actionId });
      return;
    }

    this.pendingPermissions.delete(response.actionId);

    // Clean up the abort event listener to prevent memory leaks
    pending.cleanupAbortHandler?.();

    if (response.approved) {
      // An "always" on an ask the CLI said must not have one is an "once".
      if (pending.onceOnly && response.alwaysAllow) {
        logger.warn('"Always allow" on a once-only ask, allowed once', { actionId: response.actionId });
        response = { ...response, alwaysAllow: false };
      }
      logger.info('Action approved by user', {
        actionId: response.actionId,
        toolName: pending.toolName,
        alwaysAllow: response.alwaysAllow,
        chosenScope: response.chosenScope,
        // The project option's variant: the whole tool, or the CLI's narrower
        // rules — which decide whether the next call of the tool asks again.
        ...(response.chosenVariant !== undefined && { chosenVariant: response.chosenVariant }),
      });

      const result: PermissionResult = {
        behavior: 'allow',
        updatedInput: response.updatedInput || pending.input,
      };

      // Only an option the card offered grants anything: what it said it
      // grants (optionUpdates). Any other answer allows this once.
      const chosen = response.alwaysAllow
        ? pending.options?.find((o) => o.scope === (response.chosenScope ?? 'session') && o.variant === response.chosenVariant)
        : undefined;
      if (response.alwaysAllow && !chosen) {
        logger.warn('An "allow" for an option the card did not offer: allowed once', {
          actionId: response.actionId, chosenScope: response.chosenScope, chosenVariant: response.chosenVariant,
        });
      }
      const granted = chosen ? this.optionUpdates(pending.toolName, pending.offered ?? { suggestions: [] }, chosen) : [];
      // The session's allow rules are Philibert's to keep and the CLI's to
      // match: they go to the CLI's flag settings (SessionGrantHooks.sync),
      // where they can be taken back while the session runs. Given back with
      // the answer, the CLI kept them in its own session state, which nothing
      // can remove a rule from — revoking one in the app left it in force.
      // The rest — rules for a settings file, directories — goes back with
      // the answer, for the CLI to apply. Never a mode: optionUpdates grants
      // none ("edit without asking" is the discussion's own setting).
      const forwarded = granted.filter((u) => !isSessionAllowRule(u));
      if (forwarded.length > 0) result.updatedPermissions = forwarded;

      const wholeTools = this.wholeToolGrants(granted);
      const restart = pending.toolName === SANDBOX_NETWORK_TOOL
        ? networkRestartReason(String(pending.input.host), granted, chosen?.scope)
        : null;
      // "Any site" saved: the running sandbox does not read it before the
      // session starts again, and the CLI asked for the next host the same
      // command reached (rc.18). Given to the session meanwhile as a session
      // rule, which the CLI matches at once — under its own deny, ask and
      // managed-policy rules, never Philibert's reading of them.
      const savedAllSites = restart ? savedAllSitesRules(granted) : [];
      if (savedAllSites.length > 0) this.sessionGrants?.keepSavedRulesUntilRestart(savedAllSites);
      if (granted.length > 0 && this.sessionPermissionCache && this.conversationId) {
        const sandboxed = this.sessionGrants?.sandboxed() ?? false;
        this.sessionPermissionCache.addPermissions(this.conversationId, granted, { sandboxed });

        if (this.sessionGrants) {
          try {
            await this.sessionGrants.sync();
          } catch (error) {
            // The tool was approved and runs; the grant is kept and listed, and
            // the next call it should cover asks again rather than run unasked.
            logger.error('Could not give the session grants to the CLI', {
              conversationId: this.conversationId,
              actionId: response.actionId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      }

      if (restart) void this.sessionGrants?.restartWhenIdle(restart);

      pending.resolve(result);

      // The asks still open that this grant covers are answered by it too,
      // whatever its scope.
      if (response.alwaysAllow) {
        this.autoResolveCoveredPermissions(wholeTools);
      }
    } else {
      logger.info('Action rejected by user', {
        actionId: response.actionId,
        toolName: pending.toolName,
        reason: response.denyMessage,
      });

      // Denied is this call refused, and nothing more: Claude is told and
      // goes on. Interrupting stopped the whole turn — Claude quit what it
      // was doing, and the turn ended on an error_during_execution result
      // the window showed as an error.
      pending.resolve({
        behavior: 'deny',
        message: deniedMessage(response.denyMessage),
        interrupt: false,
      });
    }
  }

  /**
   * What an option grants, as the answer carries it and the card's label
   * says it (grant-label): one source for both.
   *
   * - `folder`: the option's folders, for the session (a project's is added
   *   to the project's list by the renderer, which then answers with this);
   * - `edit-mode`: nothing — the renderer switches the discussion's setting
   *   and allows the call once;
   * - `all-network`: every host, at the scope;
   * - `narrow`: the CLI's own rules — the project's along with the session's
   *   suggestions, the session's alone;
   * - the scope's whole option: the suggestions at that scope or narrower,
   *   and for the session the asking tool whole when the CLI suggested no
   *   rule for it ("Allow WebSearch" grants WebSearch).
   *
   * Never a mode: "edit without asking" is the discussion's own setting
   * (DiscussionSettings.editWithoutAsking), switched in the open.
   *
   * Never the same rule twice: a project or global option grants a rule at
   * its own scope only, not also as a copy for the session — the CLI has a
   * settings-file rule given back with an answer in force at once (measured,
   * CLI 2.1.332: the same command, and a WebFetch to the same host, ran
   * unasked next), and a copy made one permission two entries, each to be
   * removed apart. What a narrower scope grants besides — a folder for the
   * session — stays.
   */
  private optionUpdates(
    toolName: string,
    offered: OfferedGrants,
    option: { scope: PermissionScope; variant?: PermissionOptionVariant; folders?: string[] },
  ): PermissionUpdate[] {
    return this.withoutNarrowerCopies(this.optionGrants(toolName, offered, option), option.scope);
  }

  /** The allow rules an option grants at a narrower scope than its own that it grants at its own too, left out. */
  private withoutNarrowerCopies(updates: PermissionUpdate[], scope: PermissionScope): PermissionUpdate[] {
    const key = (r: { toolName: string; ruleContent?: string }) => `${r.toolName}(${r.ruleContent ?? ''})`;
    const isAllow = (u: PermissionUpdate): u is Extract<PermissionUpdate, { type: 'addRules' }> =>
      u.type === 'addRules' && u.behavior === 'allow';
    const atScope = new Set(updates
      .filter((u) => isAllow(u) && this.mapDestinationToScope(u.destination) === scope)
      .flatMap((u) => (isAllow(u) ? u.rules.map(key) : [])));
    return updates.flatMap((u): PermissionUpdate[] => {
      if (!isAllow(u) || SCOPE_PRIORITY[this.mapDestinationToScope(u.destination)] >= SCOPE_PRIORITY[scope]) return [u];
      const rules = u.rules.filter((r) => !atScope.has(key(r)));
      return rules.length > 0 ? [{ ...u, rules }] : [];
    });
  }

  /** What an option grants, before narrower copies are left out: see optionUpdates. */
  private optionGrants(
    toolName: string,
    offered: OfferedGrants,
    option: { scope: PermissionScope; variant?: PermissionOptionVariant; folders?: string[] },
  ): PermissionUpdate[] {
    const grants = (updates: PermissionUpdate[]) => updates.filter((u) => u.type !== 'setMode');
    switch (option.variant) {
      case 'folder':
        return option.folders && option.folders.length > 0
          ? [{ type: 'addDirectories', directories: option.folders, destination: 'session' }]
          : [];
      case 'edit-mode':
        return [];
      case 'all-network':
        return toolName === SANDBOX_NETWORK_TOOL
          ? this.filterSuggestionsByScope(networkSuggestions(ALL_NETWORK_RULE_CONTENT), option.scope)
          : [];
      case 'narrow':
        if (option.scope === 'project' && offered.narrowProject) {
          return grants([...this.filterSuggestionsByScope(offered.suggestions, 'session'), ...offered.narrowProject]);
        }
        return option.scope === 'session' && offered.narrowSession ? grants(offered.narrowSession) : [];
      default: {
        const updates = grants(this.filterSuggestionsByScope(offered.suggestions, option.scope));
        const ruleForTool = updates.some((u) => isSessionAllowRule(u) && u.rules.some((r) => r.toolName === toolName));
        return option.scope === 'session' && !ruleForTool && toolName !== SANDBOX_NETWORK_TOOL
          ? [...updates, { type: 'addRules', rules: [{ toolName }], behavior: 'allow', destination: 'session' }]
          : updates;
      }
    }
  }

  /**
   * The tools an "always allow" grants whole, whatever its scope: its allow
   * rules with no rule content. A rule with content ("Bash(npm test:*)")
   * allows only what the CLI matches against it, which is not worked out
   * here, so it covers no other ask.
   */
  private wholeToolGrants(updates: PermissionUpdate[]): Set<string> {
    const tools = new Set<string>();
    for (const update of updates) {
      if ((update.type === 'addRules' || update.type === 'replaceRules') && update.behavior === 'allow') {
        for (const rule of update.rules) {
          if (!rule.ruleContent) tools.add(rule.toolName);
        }
      }
    }
    return tools;
  }

  /**
   * Auto-resolve any pending permissions an "always allow" now covers: the
   * tools it granted whole, in any scope. A narrower grant covers only what
   * the CLI matches against it, and the CLI has already asked about these, so
   * they stay for the person to answer.
   */
  private autoResolveCoveredPermissions(grantedTools: ReadonlySet<string>): void {
    const toResolve: PendingPermission[] = [];

    for (const [actionId, pending] of this.pendingPermissions) {
      if (pending.manualApprovalRequired) continue;
      if (grantedTools.has(pending.toolName)) {
        toResolve.push(pending);
        this.pendingPermissions.delete(actionId);
      }
    }

    for (const pending of toResolve) {
      pending.cleanupAbortHandler?.();
      logger.info('Auto-resolved pending permission covered by an always-allow', {
        actionId: pending.actionId,
        toolName: pending.toolName,
      });
      pending.resolve({
        behavior: 'allow',
        updatedInput: pending.input,
      });
      this.emitToolAllowed?.(pending.actionId);
    }
  }

  /**
   * Answer the network asks still pending once no command is left that could
   * be waiting on them (RunningCommands): not allowed, so that the next
   * connection to the host asks again, anew — left pending, Claude Code would
   * hold it on this ask. Returns them, for the card and its notification to
   * be taken away and the user told.
   */
  expireNetworkAsks(): { actionId: string; host: string }[] {
    const expired: { actionId: string; host: string }[] = [];
    for (const [actionId, pending] of this.pendingPermissions) {
      if (pending.toolName !== SANDBOX_NETWORK_TOOL) continue;
      this.pendingPermissions.delete(actionId);
      pending.cleanupAbortHandler?.();
      pending.resolve({ behavior: 'deny', message: 'Not answered while a command was waiting for it.' });
      expired.push({ actionId, host: String(pending.input.host) });
    }
    if (expired.length > 0) logger.info('Network asks expired: no command left waiting', { expired });
    return expired;
  }

  /**
   * Answer every ask still open "cancelled", as the turn they belong to is
   * stopped or its session ends. Returns their action ids, for their cards to
   * be taken away.
   */
  clearPendingPermissions(): string[] {
    const withdrawn = [...this.pendingPermissions.keys(), ...this.pendingQuestions.keys()];
    for (const [, pending] of this.pendingPermissions) {
      pending.cleanupAbortHandler?.();
      pending.resolve({
        behavior: 'deny',
        message: 'Operation was cancelled',
        interrupt: true,
      });
    }
    this.pendingPermissions.clear();

    for (const [, pending] of this.pendingQuestions) {
      pending.cleanupAbortHandler?.();
      pending.resolve({
        behavior: 'deny',
        message: 'AskUserQuestion was cancelled.',
        interrupt: true,
      });
    }
    this.pendingQuestions.clear();
    return withdrawn;
  }

  /**
   * Get the number of pending permissions (questions + standard approvals)
   */
  getPendingCount(): number {
    return this.pendingPermissions.size + this.pendingQuestions.size;
  }
}

export default PermissionManager;

/**
 * Permission Manager for Claude Code SDK
 *
 * Handles tool permission requests and user approval flow.
 * Extracted from ClaudeCodeService for better separation of concerns.
 */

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
import { generateId, ID_PREFIXES } from '../../../shared/id';
import { ALL_NETWORK_RULE_CONTENT, networkRuleContent, SANDBOX_NETWORK_TOOL } from '../../../shared/sandbox';
import { SHELL_TOOLS } from '../../../shared/session-permissions';
import {
  PendingAction,
  ActionResponse,
  PermissionSuggestionInfo,
  PermissionScope,
  PermissionScopeOption,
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
import { parseGenericToolInput, buildGenericToolDescription } from './tool-input-parser';

/**
 * A path in one form, whichever form it came in: as a tool takes it
 * (`C:\Users\k\x`, `/home/k/x`) or as the CLI writes it in a rule
 * (`//c/Users/k/x/**`, `//home/k/x`) — slashes forward, a drive as `/c`, no
 * trailing glob or slash — so the two can be compared.
 */
export function comparablePath(path: string): string {
  return path
    .replace(/\\/g, '/')
    .replace(/^([a-zA-Z]):\//, (_, drive: string) => `/${drive.toLowerCase()}/`)
    .replace(/^\/\/+/, '/')
    .replace(/^\/([a-zA-Z])\//, (_, drive: string) => `/${drive.toLowerCase()}/`)
    .replace(/\/\*+$/, '')
    .replace(/\/+$/, '');
}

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

/**
 * A network ask's options, host first: `s` and `p` allow the host asked
 * for, and every host is its own option (`all-network`), confirmed on the
 * card before it is granted.
 */
function networkPermissionInfo(host: string): PermissionSuggestionInfo {
  const where = { session: 'for this session', project: 'in every discussion of this project' } as const;
  const scopeOptions: PermissionScopeOption[] = (['session', 'project'] as const).flatMap((scope) => {
    const at = scope === 'session' ? 'this session' : 'in project';
    return [
      { scope, label: `Allow ${host} ${at}`, description: `Let commands and web fetches reach ${host} ${where[scope]}` },
      {
        scope,
        variant: 'all-network' as const,
        label: `Allow all network access ${at}`,
        description: `Let commands and web fetches reach any host ${where[scope]}`,
      },
    ];
  });
  return {
    alwaysAllowLabel: `Allow ${host} in project`,
    description: scopeOptions.map((o) => o.description).join('; '),
    scope: 'project',
    scopeOptions,
  };
}

/** Prefix used by Claude Code for user messages that answer an AskUserQuestion */
export const ASK_USER_QUESTION_PREFIX = '[User answered AskUserQuestion]:';

/**
 * Internal representation of a pending permission request
 */
interface PendingPermission {
  actionId: string;
  toolName: string;
  input: Record<string, unknown>;
  resolve: (result: PermissionResult) => void;
  reject: (error: Error) => void;
  suggestions?: PermissionUpdate[];
  /** What the project's narrow option grants: see withProjectScopeSuggestions. */
  narrowProject?: PermissionUpdate[];
  /** What the session's narrow option grants: see withProjectScopeSuggestions. */
  narrowSession?: PermissionUpdate[];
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
 * Callback for emitting tool use events to the renderer
 */
type ToolUseEmitter = (action: PendingAction) => void;

/**
 * Callback for notifying the renderer that a tool execution started (auto-approved)
 */
type ToolExecutedEmitter = (actionId: string) => void;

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
  private emitToolExecuted?: ToolExecutedEmitter;
  private emitQuestionFollowUp?: AskUserQuestionFollowUpEmitter;

  constructor(
    configService: ConfigService,
    emitToolUse: ToolUseEmitter,
    private sessionPermissionCache?: SessionPermissionCache,
    private conversationId?: string,
    emitToolExecuted?: ToolExecutedEmitter,
    emitQuestionFollowUp?: AskUserQuestionFollowUpEmitter,
    private sessionGrants?: SessionGrantHooks,
  ) {
    this.configService = configService;
    this.emitToolUse = emitToolUse;
    this.emitToolExecuted = emitToolExecuted;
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
        return this.handleAskUserQuestionRequest(actionId, input, options.signal);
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
      const offered = onceOnly
        ? undefined
        : networkHost
          ? { suggestions: networkSuggestions(networkRuleContent(networkHost)) }
          : this.withProjectScopeSuggestions(toolName, options.suggestions);
      const suggestions = offered?.suggestions;
      const narrowProject = offered?.narrowProject;
      const narrowSession = offered?.narrowSession;
      const permissionInfo = !offered
        ? undefined
        : networkHost
          ? networkPermissionInfo(networkHost)
          : this.describePermissionSuggestions(toolName, offered.suggestions, input, offered.narrowProject, offered.narrowSession);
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
          suggestions,
          ...(narrowProject ? { narrowProject } : {}),
          ...(narrowSession ? { narrowSession } : {}),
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
   * A rule as the approval card names it: "this exact command" when its
   * content is the request's own command line — which can be any length, and
   * is shown above the buttons already — and otherwise the tool and content,
   * e.g. `Bash (npm run test:*)`.
   */
  private ruleText(rule: { toolName: string; ruleContent?: string }, input?: Record<string, unknown>): string {
    const detail = this.ruleDetail(rule, input);
    if (!detail) return rule.toolName;
    return detail === 'this exact command' ? detail : `${rule.toolName} (${detail})`;
  }

  /**
   * What a set of rules covers, short enough for a button. The CLI splits a
   * command line into one rule per command in it ("[ -s \"$f\" ]", a whole
   * grep with its path, "sleep 2", a whole cat with its path): those are
   * pieces of the line shown in full above the buttons, so they are counted,
   * not written out again — written out, they made a button three lines
   * long. A rule that says something the line does not — a prefix
   * ("npm run:*"), a domain, a path — is still named, as ruleText names it.
   */
  private rulesText(rules: { toolName: string; ruleContent?: string }[], input?: Record<string, unknown>): string {
    // By the rule, not by finding its text in the line: the CLI writes the
    // command with its variables filled in and its own quoting (the line's
    // `cat "$f"` came back as `cat 'C:\…\bjm82j1ga.output'`, main.log
    // 2026-11-05), so the text is not there to find.
    // A prefix is the CLI's `<prefix> *`, or `<prefix>:*` as it used to
    // write it: the star last, after a space or a colon (CLI 2.1.280, its
    // rule suggestions and matcher). A star anywhere else is the command's
    // own — a glob, a regex such as grep's `[^/]*\.md$` (main.log,
    // 2026-11-26 16:02:40) — and the rule is still a piece of the line.
    const isPiece = (rule: { toolName: string; ruleContent?: string }) => {
      const content = rule.ruleContent?.trim();
      return !!content && SHELL_TOOLS.has(rule.toolName) && !/[ :]\*$/.test(content);
    };
    const pieces = rules.filter(isPiece);
    if (pieces.length === 0 || (rules.length === 1 && this.ruleDetail(rules[0], input) === 'this exact command')) {
      return rules.map((r) => this.ruleText(r, input)).join(', ');
    }
    const counted = pieces.length === 1 ? 'this command of the line' : `these ${pieces.length} commands of the line`;
    const named = rules.filter((r) => !isPiece(r)).map((r) => this.ruleText(r, input));
    return [counted, ...named].join(', ');
  }

  /**
   * What a rule covers, short enough for a button: "this exact command" for
   * the request's own command line, "this file" / "this folder" for a path
   * that is the request's file or holds it, `…/<name>` for any other path,
   * and the rule as written otherwise (a prefix, a domain). The command and
   * the path are shown in full above the buttons already; repeating them
   * made buttons as wide as the path.
   */
  private ruleDetail(rule: { ruleContent?: string }, input?: Record<string, unknown>): string | null {
    const content = rule.ruleContent?.trim();
    if (!content) return null;
    if (typeof input?.command === 'string' && content === input.command.trim()) return 'this exact command';
    return this.pathDetail(content, input) ?? content;
  }

  /** A path as "this file", "this folder" or `…/<name>`; null when it is not a path. */
  private pathDetail(path: string, input?: Record<string, unknown>): string | null {
    if (!/^(\/|~|[a-zA-Z]:[\\/])/.test(path)) return null;
    const target = comparablePath(path);
    const requested = [input?.file_path, input?.notebook_path, input?.path]
      .find((p): p is string => typeof p === 'string' && p.length > 0);
    if (requested) {
      const file = comparablePath(requested);
      if (file === target && !/\*$/.test(path)) return 'this file';
      if (file.startsWith(`${target}/`) || file === target) return 'this folder';
    }
    const name = target.split('/').filter(Boolean).pop();
    return name ? `…/${name}` : path;
  }

  /**
   * Parse SDK permission suggestions into per-scope options
   * for display in the action approval UI.
   *
   * Groups suggestions by scope and creates a button option for each:
   * - 'session' → session scope (temporary, this session only)
   * - 'projectSettings' / 'localSettings' → project scope (stored per project)
   * - 'userSettings' → global scope (stored in user settings, applies everywhere)
   */
  private describePermissionSuggestions(
    toolName: string,
    suggestions: PermissionUpdate[],
    input?: Record<string, unknown>,
    narrowProject?: PermissionUpdate[],
    narrowSession?: PermissionUpdate[],
  ): PermissionSuggestionInfo | undefined {
    const SCOPE_PRIORITY: Record<PermissionScope, number> = { session: 0, project: 1, global: 2 };
    const SCOPE_LABELS: Record<PermissionScope, string> = {
      session: 'for this session',
      project: 'for this project',
      global: 'globally',
    };

    // Group suggestions by scope, collecting tool names, rule conditions, and directories per scope
    const scopeGroups: Record<PermissionScope, {
      toolNames: Set<string>;
      ruleDetails: string[];    // e.g., 'Bash: command contains "git"'
      directories: string[];    // e.g., '/home/user/project'
      descriptions: string[];   // Full human-readable descriptions
    }> = {
      session: { toolNames: new Set(), ruleDetails: [], directories: [], descriptions: [] },
      project: { toolNames: new Set(), ruleDetails: [], directories: [], descriptions: [] },
      global: { toolNames: new Set(), ruleDetails: [], directories: [], descriptions: [] },
    };

    // Also track globally for legacy fields
    const allToolNames = new Set<string>();
    let broadestScope: PermissionScope = 'session';

    for (const suggestion of suggestions) {
      const scope = this.mapDestinationToScope(suggestion.destination);
      const group = scopeGroups[scope];

      if (SCOPE_PRIORITY[scope] > SCOPE_PRIORITY[broadestScope]) {
        broadestScope = scope;
      }

      if (suggestion.type === 'addRules' || suggestion.type === 'replaceRules' || suggestion.type === 'removeRules') {
        for (const rule of suggestion.rules) {
          group.toolNames.add(rule.toolName);
          allToolNames.add(rule.toolName);
          if (rule.ruleContent) {
            group.ruleDetails.push(this.ruleDetail(rule, input) ?? rule.ruleContent);
          }
        }
        if (suggestion.type === 'addRules') {
          const ruleDescParts = suggestion.rules.map((r) => this.ruleText(r, input));
          group.descriptions.push(`Allow ${ruleDescParts.join(', ')} ${SCOPE_LABELS[scope]}`);
        }
      } else if (suggestion.type === 'addDirectories') {
        group.directories.push(...suggestion.directories);
        const dirs = suggestion.directories.map((d) => this.pathDetail(d, input) ?? d).join(', ');
        group.descriptions.push(`Add directories: ${dirs}`);
      } else if (suggestion.type === 'setMode') {
        group.descriptions.push(`Set mode: ${suggestion.mode}`);
      }
    }

    // If no tool names found in any rules, use the requesting tool name
    if (allToolNames.size === 0) {
      allToolNames.add(toolName);
      // Add to each non-empty scope group as well
      for (const scope of (['session', 'project', 'global'] as PermissionScope[])) {
        if (scopeGroups[scope].descriptions.length > 0) {
          scopeGroups[scope].toolNames.add(toolName);
        }
      }
    }

    // Build per-scope options (only for scopes that have suggestions)
    const scopeOptions: PermissionScopeOption[] = [];
    const SCOPE_ORDER: PermissionScope[] = ['session', 'project', 'global'];

    for (const scope of SCOPE_ORDER) {
      const group = scopeGroups[scope];
      // A scope has content if it has tool names or descriptions
      const hasSuggestions = suggestions.some(
        (s) => this.mapDestinationToScope(s.destination) === scope
      );

      if (!hasSuggestions) continue;

      const scopeToolNames = group.toolNames.size > 0 ? group.toolNames : allToolNames;
      const toolLabel = scopeToolNames.size === 1 ? [...scopeToolNames][0] : `${scopeToolNames.size} tools`;

      // Build label: include rule conditions and directory paths for clarity
      let label: string;
      const hasRuleDetails = group.ruleDetails.length > 0;
      const hasDirectories = group.directories.length > 0;

      // For button labels with conditions: "Allow Bash (command contains 'git') in project"
      let detailSuffix = '';
      if (hasRuleDetails && scopeToolNames.size === 1) {
        // Single tool with rule content — show the condition
        detailSuffix = ` (${group.ruleDetails[0]})`;
      }
      if (hasDirectories) {
        const dirList = group.directories.length <= 2
          ? group.directories.map((d) => this.pathDetail(d, input) ?? d).join(', ')
          : `${group.directories.length} directories`;
        detailSuffix += detailSuffix ? ` + ${dirList}` : ` (${dirList})`;
      }

      switch (scope) {
        case 'session':
          label = `Allow ${toolLabel}${detailSuffix} this session`;
          break;
        case 'project':
          label = `Allow ${toolLabel}${detailSuffix} in project`;
          break;
        case 'global':
          label = `Always allow ${toolLabel}${detailSuffix}`;
          break;
      }

      const description = group.descriptions.length > 0
        ? group.descriptions.join('; ')
        : `Allow ${toolLabel} (${scope} scope)`;

      scopeOptions.push({ scope, label, description });

      // The project's second option: only what the CLI itself suggested.
      if (scope === 'project' && narrowProject) {
        scopeOptions.push(this.narrowOption('project', narrowProject, input));
      }
    }

    // Ensure a session scope option always exists (for tools where SDK only provides project/global)
    if (!scopeOptions.some(o => o.scope === 'session')) {
      scopeOptions.unshift({
        scope: 'session',
        label: `Allow ${toolName} this session`,
        description: `Allow ${toolName} for this session`,
      });
    }

    // The session's second option, right after its first: the CLI's own
    // narrower rules, for this session only.
    if (narrowSession) {
      const at = scopeOptions.findIndex((o) => o.scope === 'session');
      scopeOptions.splice(at + 1, 0, this.narrowOption('session', narrowSession, input));
    }

    // Legacy fields: broadest scope label
    const globalToolLabel = allToolNames.size === 1 ? [...allToolNames][0] : `${allToolNames.size} tools`;
    let alwaysAllowLabel: string;
    switch (broadestScope) {
      case 'session':
        alwaysAllowLabel = `Allow ${globalToolLabel} this session`;
        break;
      case 'project':
        alwaysAllowLabel = `Allow ${globalToolLabel} in this project`;
        break;
      case 'global':
        alwaysAllowLabel = `Always allow ${globalToolLabel}`;
        break;
    }

    const allDescriptions = Object.values(scopeGroups).flatMap((g) => g.descriptions);
    const description = allDescriptions.length > 0
      ? allDescriptions.join('; ')
      : `Allow ${globalToolLabel} (${broadestScope} scope)`;

    return {
      alwaysAllowLabel,
      description,
      scope: broadestScope,
      scopeOptions,
    };
  }

  /** A scope's narrow option: only the rules the CLI itself suggested. */
  private narrowOption(
    scope: 'session' | 'project',
    narrow: PermissionUpdate[],
    input?: Record<string, unknown>,
  ): PermissionScopeOption {
    const what = this.rulesText(narrow.flatMap((s) => (s.type === 'addRules' ? s.rules : [])), input);
    return {
      scope,
      variant: 'narrow',
      label: scope === 'project' ? `Allow ${what} in project` : `Allow ${what} this session`,
      description: `Allow only ${what} ${scope === 'project' ? 'for this project' : 'for this session'}`,
    };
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
    const SCOPE_PRIORITY: Record<PermissionScope, number> = { session: 0, project: 1, global: 2 };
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

      const granted = response.alwaysAllow ? this.grantedUpdates(pending, response) : [];
      // The session's allow rules are Philibert's to keep and the CLI's to
      // match: they go to the CLI's flag settings (SessionGrantHooks.sync),
      // where they can be taken back while the session runs. Given back with
      // the answer, the CLI kept them in its own session state, which nothing
      // can remove a rule from — revoking one in the app left it in force.
      // The rest — rules for a settings file, directories — goes back with
      // the answer, for the CLI to apply. Never a mode: "edit without asking"
      // is the discussion's own setting, switched in the open
      // (DiscussionSettings.editWithoutAsking), not something an answer
      // turns on out of sight.
      const forwarded = granted.filter((u) => !isSessionAllowRule(u) && u.type !== 'setMode');
      if (forwarded.length > 0) result.updatedPermissions = forwarded;

      const wholeTools = this.wholeToolGrants(granted);
      if (response.alwaysAllow && this.sessionPermissionCache && this.conversationId) {
        const sandboxed = this.sessionGrants?.sandboxed() ?? false;
        this.sessionPermissionCache.addPermissions(this.conversationId, granted, { sandboxed });

        // "This session" with no rule for the tool from the CLI — WebSearch,
        // WebFetch, a request whose session suggestions are only a mode or
        // directories: the tool itself is what the option says it allows.
        const sessionRuleForTool = granted.some((u) => isSessionAllowRule(u)
          && u.rules.some((r) => r.toolName === pending.toolName));
        // Not for a network ask: a rule for SandboxNetworkAccess opens no host
        // (P15); its options grant a WebFetch domain rule (networkSuggestions).
        if (response.chosenScope === 'session' && response.chosenVariant !== 'narrow' && !sessionRuleForTool
          && pending.toolName !== SANDBOX_NETWORK_TOOL) {
          this.sessionPermissionCache.addRule(this.conversationId, pending.toolName, undefined, { sandboxed });
          wholeTools.add(pending.toolName);
        }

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
        message: response.denyMessage,
      });

      pending.resolve({
        behavior: 'deny',
        message: response.denyMessage || 'User rejected this action',
        interrupt: !response.denyMessage, // Interrupt if no guidance provided
      });
    }
  }

  /**
   * What an "always allow" answer grants: the suggestions of the scope chosen
   * and the narrower ones. A scope's narrow option grants the CLI's own rules
   * instead of the whole tool — the project's along with what any project
   * choice includes from the session, the session's alone.
   */
  private grantedUpdates(pending: PendingPermission, response: ActionResponse): PermissionUpdate[] {
    if (response.chosenVariant === 'all-network' && pending.toolName === SANDBOX_NETWORK_TOOL && response.chosenScope) {
      return this.filterSuggestionsByScope(networkSuggestions(ALL_NETWORK_RULE_CONTENT), response.chosenScope);
    }
    if (response.chosenVariant === 'narrow') {
      if (response.chosenScope === 'project' && pending.narrowProject) {
        return [...this.filterSuggestionsByScope(pending.suggestions ?? [], 'session'), ...pending.narrowProject];
      }
      if (response.chosenScope === 'session' && pending.narrowSession) {
        return pending.narrowSession;
      }
    }
    if (!pending.suggestions || pending.suggestions.length === 0) return [];
    return response.chosenScope
      ? this.filterSuggestionsByScope(pending.suggestions, response.chosenScope)
      : pending.suggestions;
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
      this.emitToolExecuted?.(pending.actionId);
    }
  }

  /**
   * Clear all pending permissions (e.g., on abort)
   */
  clearPendingPermissions(): void {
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
  }

  /**
   * Get the number of pending permissions (questions + standard approvals)
   */
  getPendingCount(): number {
    return this.pendingPermissions.size + this.pendingQuestions.size;
  }
}

export default PermissionManager;

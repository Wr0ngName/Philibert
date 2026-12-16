/**
 * Channel mode orchestrator — coordinates the bridge, PTY sessions,
 * and message flow for subscription-billed Claude Code execution.
 *
 * Produces the same IPC events as SDK mode (CLAUDE_CHUNK, CLAUDE_DONE,
 * CLAUDE_TOOL_USE, CLAUDE_USAGE_UPDATE) so the renderer needs minimal
 * changes.
 *
 * Turn boundary: Claude Code may call the reply tool multiple times per
 * turn. We accumulate replies and emit CLAUDE_DONE only after a quiet
 * period (no new replies for TURN_DONE_DELAY_MS), signaling the model
 * has finished its turn.
 */

import { ASK_USER_QUESTION_TOOL } from '../../../shared/ask-user-question';
import type { EffortResolver } from '../../../shared/effort';
import { cliSandboxSettings } from '../../../shared/sandbox';
import type { SystemPromptChoice } from '../../../shared/system-prompt';
import type {
  AskUserQuestionAction,
  AskUserQuestionDetails,
  AskUserQuestionEntry,
  AskUserQuestionResponse,
  ChannelUsageData,
  PendingAction,
  SessionUsage,
} from '../../../shared/types';
import { type DiscussionSettings, IPC_CHANNELS } from '../../../shared/types';
import { MAIN_CONSTANTS } from '../../constants/app';
import logger from '../../utils/logger';
import { ClaudeCliPaths, ChannelPaths } from '../../utils/resourcePaths';
import type ConfigService from '../ConfigService';
import type NotificationService from '../NotificationService';
import { AuthValidator, ASK_USER_QUESTION_PREFIX } from '../claude';
import { additionalFolders, allowedFolders } from '../claude/allowedFolders';
import { sandboxBlocker } from '../claude/sandboxDependencies';
import { parseGenericToolInput, buildGenericToolDescription } from '../claude/tool-input-parser';

import {
  ChannelBridge,
  type PermissionRequestPayload,
  type QuestionRequestPayload,
} from './ChannelBridge';
import { ChannelSession, type ChannelFolders } from './ChannelSession';

const TURN_DONE_DELAY_MS = 2000;
/**
 * Hard ceiling on a turn with no channel activity at all.
 *
 * The debounce below is armed by replies. A turn that never produces one —
 * tool-only work, a reply lost on the MCP channel, a silent failure — armed
 * nothing, so CLAUDE_DONE was never emitted and the renderer's spinner stayed
 * up forever with no way back. Deliberately far longer than the debounce: it
 * is a watchdog, not a turn-boundary detector, and must never cut short a turn
 * that is legitimately working in silence.
 */
const TURN_WATCHDOG_MS = 180_000;

interface ActiveChannelSession {
  session: ChannelSession;
  usageTimer: ReturnType<typeof setInterval> | null;
  healthTimer: ReturnType<typeof setInterval> | null;
  restartCount: number;
  turnDoneTimer: ReturnType<typeof setTimeout> | null;
  /** No-activity watchdog so a turn can never hang the spinner forever. */
  turnWatchdogTimer: ReturnType<typeof setTimeout> | null;
}

interface McpSignal {
  promise: Promise<boolean>;
  resolve: (emitted: boolean) => void;
}

export class ChannelService {
  private bridge: ChannelBridge | null = null;
  private sessions: Map<string, ActiveChannelSession> = new Map();
  private send: (channel: string, ...args: unknown[]) => boolean;
  private resolveEffort: EffortResolver;
  /** What a discussion in a folder is told before its first message: see @shared/system-prompt. */
  private resolveSystemPrompt: (workingDirectory: string) => Promise<SystemPromptChoice>;
  private notificationService: NotificationService;
  private authValidator: AuthValidator;
  private onTurnDone: ((conversationId: string) => void) | null = null;
  private onSystemPromptRecorded: ((conversationId: string, choice: SystemPromptChoice) => void) | null = null;

  // Per-tool signal: MCP resolves it when done. PTY awaits it
  // to decide whether to emit as fallback.
  private mcpSignals = new Map<string, McpSignal>();
  private readonly configService: ConfigService;

  constructor(
    configService: ConfigService,
    send: (channel: string, ...args: unknown[]) => boolean,
    notificationService: NotificationService,
    resolveEffort: EffortResolver,
    resolveSystemPrompt: (workingDirectory: string) => Promise<SystemPromptChoice>,
  ) {
    this.send = send;
    this.notificationService = notificationService;
    this.resolveEffort = resolveEffort;
    this.resolveSystemPrompt = resolveSystemPrompt;
    this.authValidator = new AuthValidator(configService);
    this.configService = configService;
  }

  setOnTurnDone(callback: (conversationId: string) => void): void {
    this.onTurnDone = callback;
  }

  /** Told the prompt a new discussion's session starts on, which its CLI records for good. */
  setOnSystemPromptRecorded(callback: (conversationId: string, choice: SystemPromptChoice) => void): void {
    this.onSystemPromptRecorded = callback;
  }

  private emitDone(conversationId: string): void {
    this.send(IPC_CHANNELS.CLAUDE_DONE, conversationId);
    this.onTurnDone?.(conversationId);
  }

  async ensureBridge(): Promise<ChannelBridge> {
    if (this.bridge) return this.bridge;

    this.bridge = new ChannelBridge();

    this.bridge.setReplyCallback((conversationId, text) => {
      this.handleReply(conversationId, text);
    });

    this.bridge.setPermissionRequestCallback((conversationId, request) => {
      this.handlePermissionRequestFromBridge(conversationId, request);
    });

    this.bridge.setPermissionFailedCallback((conversationId, toolName) => {
      this.handlePermissionFailed(conversationId, toolName);
    });

    this.bridge.setQuestionRequestCallback((conversationId, request) => {
      this.handleQuestionRequest(conversationId, request);
    });

    await this.bridge.start();
    logger.info('ChannelService bridge started', { port: this.bridge.getPort() });
    return this.bridge;
  }

  /**
   * @param settings the discussion's own model, effort and thinking mode
   *   (DiscussionSettings): what a session started for it runs. A channel
   *   session already running keeps what it started with, as it always has
   *   in this mode: they apply from the next session it starts. Its
   *   sandbox, folders, edit mode and reading anywhere are the exception: a session whose
   *   differ from the discussion's is started again, resuming, so it is
   *   never less or more confined, nor asks less or more, than the
   *   discussion says.
   */
  async sendMessage(
    conversationId: string,
    message: string,
    workingDirectory: string,
    settings: DiscussionSettings,
    resumeSessionId?: string,
  ): Promise<void> {
    try {
      const bridge = await this.ensureBridge();

      let active = this.sessions.get(conversationId);
      const app = await this.configService.getSandboxPreferences();
      const project = await this.configService.getProjectSandbox(workingDirectory);
      const sandbox = cliSandboxSettings(settings.sandboxed, app, project);
      const folders = this.channelFolders(workingDirectory, [...app.allowWrite, ...(project?.allowWrite ?? [])]);
      const startKey = (s: { sandbox: unknown; folders: ChannelFolders; editWithoutAsking: boolean; readAnywhere: boolean }) =>
        JSON.stringify([s.sandbox, s.folders.additional, s.folders.allowed, s.editWithoutAsking, s.readAnywhere]);
      if (active?.session.isRunning && startKey(active.session) !== startKey({ sandbox, folders, ...settings })) {
        const resumeFrom = resumeSessionId ?? active.session.sessionId ?? undefined;
        logger.info('Restarting channel session: its sandbox, folders, edit mode or reading anywhere changed', {
          conversationId, sandboxed: settings.sandboxed, resumeFrom: resumeFrom?.slice(0, 20) ?? null,
        });
        await this.cleanupActiveSession(conversationId);
        active = await this.createSession(conversationId, workingDirectory, bridge, settings, sandbox, folders, resumeFrom);
      } else if (!active || !active.session.isRunning) {
        if (active) {
          void this.cleanupActiveSession(conversationId);
        }
        active = await this.createSession(conversationId, workingDirectory, bridge, settings, sandbox, folders, resumeSessionId);
      }

      bridge.pushMessage(conversationId, message);

      // Arm the watchdog now. Until this, the only thing that could ever end a
      // turn was an incoming reply arming the debounce.
      this.armTurnWatchdog(conversationId);

      this.emitChannelStatus(conversationId, true, true);

      logger.info('Pushed message to channel bridge', {
        conversationId,
        messageLength: message.length,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error('ChannelService.sendMessage failed', { conversationId, error: msg });
      this.send(IPC_CHANNELS.CLAUDE_ERROR, conversationId, `Channel mode error: ${msg}`);
      this.emitDone(conversationId);
    }
  }

  /**
   * Deliver the user's answer to a pending AskUserQuestion back through the
   * bridge → channel-server. The channel-server side issues the deny verdict
   * and injects the `[User answered AskUserQuestion]:` user message.
   */
  handleQuestionAnswer(response: AskUserQuestionResponse): void {
    if (!this.bridge) {
      logger.warn('Cannot deliver question answer — bridge not running', {
        conversationId: response.conversationId,
        actionId: response.actionId,
      });
      return;
    }

    const followUpText = this.formatFollowUpMessage(response);

    const ok = this.bridge.submitQuestionAnswer(response.conversationId, {
      requestId: response.actionId,
      cancelled: response.cancelled,
      followUpText,
    });

    if (!ok) {
      logger.warn('Question answer not routed — no matching pending question', {
        conversationId: response.conversationId,
        actionId: response.actionId,
      });
    }
  }

  /**
   * Build the `[User answered AskUserQuestion]:` follow-up text from the
   * response — same shape produced in SDK mode so the model sees consistent
   * input regardless of execution mode.
   */
  private formatFollowUpMessage(response: AskUserQuestionResponse): string {
    if (response.cancelled || response.answers.length === 0) return '';

    const lines = response.answers.map((a) => {
      const note = a.notes ? ` (${a.notes})` : '';
      return `${a.question} ${a.answer}${note}`;
    });
    const body = lines.length === 1 ? lines[0] : lines.map((l) => `- ${l}`).join('\n');
    return `${ASK_USER_QUESTION_PREFIX} ${body}`;
  }

  handlePermissionResponse(
    conversationId: string,
    actionId: string,
    behavior: 'allow' | 'deny',
  ): void {
    this.mcpSignals.clear();

    // Try MCP bridge first (primary path)
    if (this.bridge && this.bridge.submitPermissionVerdict(conversationId, actionId, behavior)) {
      return;
    }

    // Fall back to PTY
    const active = this.sessions.get(conversationId);
    if (active?.session.submitPtyPermission(actionId, behavior)) {
      return;
    }

    logger.warn('Permission verdict not routed — no matching request', {
      conversationId, actionId, behavior,
    });
  }

  async abort(conversationId: string): Promise<void> {
    void this.endSession(conversationId);
  }

  /** End a deleted conversation's session for good. */
  endConversation(conversationId: string): void {
    void this.endSession(conversationId);
  }

  private endSession(conversationId: string): Promise<boolean> {
    const active = this.sessions.get(conversationId);
    if (active?.turnDoneTimer) {
      clearTimeout(active.turnDoneTimer);
      active.turnDoneTimer = null;
    }
    const stopped = this.cleanupActiveSession(conversationId);
    if (this.bridge) {
      this.bridge.removeConversation(conversationId);
    }
    return stopped;
  }

  async shutdown(): Promise<void> {
    for (const [conversationId, active] of this.sessions.entries()) {
      if (active.turnDoneTimer) {
        clearTimeout(active.turnDoneTimer);
        active.turnDoneTimer = null;
      }
      if (active.turnWatchdogTimer) {
        clearTimeout(active.turnWatchdogTimer);
        active.turnWatchdogTimer = null;
      }
      void this.cleanupActiveSession(conversationId);
    }
    this.sessions.clear();

    if (this.bridge) {
      await this.bridge.stop();
      this.bridge = null;
    }

    logger.info('ChannelService shut down');
  }

  isConversationActive(conversationId: string): boolean {
    const active = this.sessions.get(conversationId);
    return !!active && active.session.isRunning;
  }

  private getOrCreateMcpSignal(toolName: string): McpSignal {
    let signal = this.mcpSignals.get(toolName);
    if (!signal) {
      let resolve!: (emitted: boolean) => void;
      const promise = new Promise<boolean>((r) => { resolve = r; });
      signal = { promise, resolve };
      this.mcpSignals.set(toolName, signal);
    }
    return signal;
  }

  /**
   * The folders Claude may change in a channel session (ChannelFolders): its
   * folder and the listed ones; a channel session has no folders added from
   * an approval card. Fails when the protection hook's script is missing:
   * a session never starts without it.
   */
  private channelFolders(workingDirectory: string, listed: string[]): ChannelFolders {
    const hookScript = ChannelPaths.getFileProtectionHookScript();
    if (!hookScript) {
      throw new Error('File protection hook script not found. Please rebuild with: npm run build:file-protection-hook');
    }
    const sources = { workingDirectory, listed, added: [] };
    return { additional: additionalFolders(sources), allowed: allowedFolders(sources), hookScript };
  }

  private async createSession(
    conversationId: string,
    workingDirectory: string,
    bridge: ChannelBridge,
    settings: DiscussionSettings,
    sandbox: Record<string, unknown>,
    folders: ChannelFolders,
    resumeSessionId?: string,
  ): Promise<ActiveChannelSession> {
    const selectedModel = settings.model;
    const claudeCliPath = ClaudeCliPaths.findBundledCli();
    if (!claudeCliPath) {
      throw new Error(
        'Claude CLI not found. Channel mode requires the Claude CLI to be installed.',
      );
    }

    // A sandbox that cannot start: said in the app's words (sandboxDependencies).
    const blocker = settings.sandboxed ? await sandboxBlocker(process.platform, process.env.PATH ?? '') : null;
    if (blocker) throw new Error(blocker);

    const channelServerScript = ChannelPaths.getChannelServerScript();
    if (!channelServerScript) {
      throw new Error(
        'Channel server script not found. Please rebuild with: npm run build:channel-server',
      );
    }

    const thinkingMode = settings.thinkingMode;
    const effortLevel = await this.resolveEffort(selectedModel, settings.effortLevel);
    const authEnv = await this.authValidator.setupAuthEnv();
    const systemPrompt = await this.resolveSystemPrompt(workingDirectory);

    const session = new ChannelSession({
      conversationId,
      workingDirectory,
      claudeCliPath,
      bridgeUrl: bridge.getBridgeUrl(),
      bridgeToken: bridge.token,
      channelServerScript,
      model: selectedModel,
      authEnv,
      thinkingMode,
      effortLevel,
      systemPrompt,
      sandbox,
      folders,
      editWithoutAsking: settings.editWithoutAsking,
      readAnywhere: settings.readAnywhere,
      resumeSessionId,
      onSessionId: (convId, sessionId) => {
        this.send(IPC_CHANNELS.CLAUDE_SESSION_ID, convId, sessionId);
      },
      onFatalError: (convId, errorMsg) => {
        this.send(IPC_CHANNELS.CLAUDE_ERROR, convId, errorMsg);
        this.emitDone(convId);
        void this.cleanupActiveSession(convId);
      },
      onPtyError: (convId, errorMsg) => {
        this.send(IPC_CHANNELS.CLAUDE_ERROR, convId, errorMsg);
        this.emitDone(convId);
      },
      onPermissionRequest: (convId, requestId, toolName, description, inputPreview) => {
        this.handlePermissionRequestFromPty(convId, requestId, toolName, description, inputPreview);
      },
    });

    await session.start();

    const active: ActiveChannelSession = {
      session,
      usageTimer: null,
      healthTimer: null,
      restartCount: 0,
      turnDoneTimer: null,
      turnWatchdogTimer: null,
    };

    this.sessions.set(conversationId, active);
    // A new discussion: the CLI records the prompt it starts on.
    if (!resumeSessionId) this.onSystemPromptRecorded?.(conversationId, systemPrompt);

    active.usageTimer = setInterval(() => {
      this.pollUsage(conversationId);
    }, MAIN_CONSTANTS.CHANNEL.USAGE_POLL_INTERVAL_MS);

    active.healthTimer = setInterval(() => {
      this.checkHealth(conversationId);
    }, MAIN_CONSTANTS.CHANNEL.HEALTH_CHECK_INTERVAL_MS);

    logger.info('Channel session created', {
      conversationId,
      pid: session.pid,
      model: selectedModel || '(CLI default)',
    });

    return active;
  }

  /**
   * Handle a reply from the channel server. Uses a debounce timer to
   * detect turn boundaries: each reply resets the timer. CLAUDE_DONE
   * fires only after TURN_DONE_DELAY_MS of silence, so multi-reply
   * turns don't trigger spurious "done" events.
   */
  /**
   * Start (or restart) the no-activity watchdog for a turn. Cleared as soon as
   * the turn ends by any normal route.
   */
  private armTurnWatchdog(conversationId: string): void {
    const active = this.sessions.get(conversationId);
    if (!active) return;

    if (active.turnWatchdogTimer) clearTimeout(active.turnWatchdogTimer);
    active.turnWatchdogTimer = setTimeout(() => {
      active.turnWatchdogTimer = null;
      logger.warn('[turn] channel watchdog fired — no activity ended this turn', {
        conversationId,
        afterMs: TURN_WATCHDOG_MS,
      });
      this.emitDone(conversationId);
    }, TURN_WATCHDOG_MS);
  }

  private clearTurnWatchdog(conversationId: string): void {
    const active = this.sessions.get(conversationId);
    if (active?.turnWatchdogTimer) {
      clearTimeout(active.turnWatchdogTimer);
      active.turnWatchdogTimer = null;
    }
  }

  private handleReply(conversationId: string, text: string): void {
    this.send(IPC_CHANNELS.CLAUDE_CHUNK, conversationId, text);

    const active = this.sessions.get(conversationId);
    if (!active) {
      this.emitDone(conversationId);
      return;
    }

    // Activity: the turn is alive, so push the watchdog out and let the
    // debounce decide the real boundary.
    this.armTurnWatchdog(conversationId);

    if (active.turnDoneTimer) {
      clearTimeout(active.turnDoneTimer);
    }

    active.turnDoneTimer = setTimeout(() => {
      active.turnDoneTimer = null;
      this.clearTurnWatchdog(conversationId);
      this.emitDone(conversationId);
      // A channel session reports no background tasks, so none can be
      // counted as still running.
      void this.notificationService.showTurnEnded(conversationId, 0);
      this.pollUsage(conversationId);
    }, TURN_DONE_DELAY_MS);
  }

  private handleQuestionRequest(
    conversationId: string,
    request: QuestionRequestPayload,
  ): void {
    const questions: AskUserQuestionEntry[] = (request.questions || []).map((q) => ({
      question: q.question,
      header: q.header,
      multiSelect: q.multiSelect,
      options: q.options.map((o) => ({
        label: o.label,
        description: o.description,
        ...(o.preview ? { preview: o.preview } : {}),
      })),
    }));

    const details: AskUserQuestionDetails = {
      questions,
      truncated: request.truncated,
      ...(request.truncated && request.description
        ? { fallbackDescription: request.description }
        : {}),
    };

    const description = questions.length > 0
      ? questions[0].question
      : (request.description || 'Claude is asking a question');

    const action: AskUserQuestionAction = {
      id: request.requestId,
      type: 'ask-user-question',
      toolName: ASK_USER_QUESTION_TOOL,
      input: {},
      description,
      status: 'pending',
      timestamp: Date.now(),
      details,
    };

    logger.info('AskUserQuestion via channel', {
      conversationId,
      requestId: request.requestId,
      questionCount: questions.length,
      truncated: request.truncated,
    });

    this.emitAsk(conversationId, action);
  }

  /**
   * Put a card up, and announce it as a regular session does: without the
   * notification, a channel discussion waiting on the user went unnoticed
   * by anyone in another window.
   */
  private emitAsk(conversationId: string, action: PendingAction): void {
    this.send(IPC_CHANNELS.CLAUDE_TOOL_USE, conversationId, action);
    this.notificationService.showAsk(conversationId, action);
  }

  private handlePermissionRequestFromBridge(
    conversationId: string,
    request: PermissionRequestPayload,
  ): void {
    const action = this.buildPermissionAction(
      request.requestId, request.toolName, request.description, request.inputPreview,
    );

    logger.info('Permission request via MCP', {
      conversationId,
      requestId: request.requestId,
      toolName: request.toolName,
    });

    this.emitAsk(conversationId, action);
    this.getOrCreateMcpSignal(request.toolName).resolve(true);
  }

  private handlePermissionFailed(conversationId: string, toolName: string): void {
    logger.warn('MCP permission forwarding failed — PTY fallback will handle', {
      conversationId, toolName,
    });
    this.getOrCreateMcpSignal(toolName).resolve(false);
  }

  private handlePermissionRequestFromPty(
    conversationId: string,
    requestId: string,
    toolName: string,
    description: string,
    inputPreview: string,
  ): void {
    const signal = this.getOrCreateMcpSignal(toolName);

    signal.promise.then((mcpEmitted) => {
      if (mcpEmitted) {
        logger.debug('PTY permission suppressed — MCP handled it', {
          conversationId, toolName, requestId,
        });
        return;
      }

      logger.info('Permission request via PTY fallback', {
        conversationId, toolName, requestId,
      });
      this.emitPtyPermission(conversationId, requestId, toolName, description, inputPreview);
    });
  }

  private emitPtyPermission(
    conversationId: string,
    requestId: string,
    toolName: string,
    description: string,
    inputPreview: string,
  ): void {
    const action = this.buildPermissionAction(requestId, toolName, description, inputPreview);
    this.emitAsk(conversationId, action);
  }

  private buildPermissionAction(
    requestId: string,
    toolName: string,
    description: string,
    inputPreview: string,
  ): PendingAction {
    const base = {
      id: requestId,
      toolName,
      description,
      input: { command: inputPreview },
      status: 'pending' as const,
      timestamp: Date.now(),
      // Claude Code's terminal takes allow or deny only (handlePermissionResponse):
      // the card offers nothing it would not do — no other way to allow, no
      // reason to deny with.
      onceOnly: true,
      verdictOnly: true,
    };

    switch (toolName) {
      case 'Read':
      case 'Glob':
      case 'Grep':
        return { ...base, type: 'read-file', details: { filePath: inputPreview } };
      case 'Edit':
        return { ...base, type: 'file-edit', details: { filePath: inputPreview, originalContent: '', newContent: '', diff: '' } };
      case 'Write':
        return { ...base, type: 'file-create', details: { filePath: inputPreview, content: '' } };
      case 'Bash':
        return { ...base, type: 'bash-command', details: { command: inputPreview, workingDirectory: '' } };
      default: {
        // Channel mode receives a JSON-stringified preview truncated at 200
        // chars (Claude Code's St7). Try to parse it; mark truncated when
        // the parse fails or the suffix indicates clipping.
        const { parsed, truncated } = tryParseInputPreview(inputPreview);
        const details = parseGenericToolInput(parsed, truncated);
        return {
          ...base,
          type: 'generic-tool',
          input: details.rawInput,
          description: buildGenericToolDescription(toolName, details),
          details,
        };
      }
    }
  }

  private pollUsage(conversationId: string): void {
    const active = this.sessions.get(conversationId);
    if (!active) return;

    const usage = active.session.getUsage();
    if (!usage) return;

    const sessionUsage = this.convertToSessionUsage(usage);
    this.send(IPC_CHANNELS.CLAUDE_USAGE_UPDATE, conversationId, sessionUsage);
  }

  private convertToSessionUsage(data: ChannelUsageData): SessionUsage {
    const modelUsage: Record<string, {
      inputTokens: number;
      outputTokens: number;
      cacheReadInputTokens: number;
      cacheCreationInputTokens: number;
      webSearchRequests: number;
      costUSD: number;
      contextWindow: number;
      maxOutputTokens: number;
    }> = {};

    for (const [modelId, tokens] of Object.entries(data.models)) {
      modelUsage[modelId] = {
        inputTokens: tokens.inputTokens,
        outputTokens: tokens.outputTokens,
        cacheReadInputTokens: tokens.cacheReadInputTokens,
        cacheCreationInputTokens: tokens.cacheCreationInputTokens,
        webSearchRequests: 0,
        costUSD: tokens.costUsd,
        contextWindow: 0,
        maxOutputTokens: 0,
      };
    }

    return {
      totalCostUSD: data.totals.costUsd,
      usage: {
        inputTokens: data.totals.inputTokens,
        outputTokens: data.totals.outputTokens,
        cacheReadInputTokens: data.totals.cacheReadInputTokens,
        cacheCreationInputTokens: data.totals.cacheCreationInputTokens,
      },
      modelUsage,
      numTurns: 0,
      durationMs: 0,
    };
  }

  private checkHealth(conversationId: string): void {
    const active = this.sessions.get(conversationId);
    if (!active) return;

    if (!active.session.isRunning) {
      if (active.restartCount >= MAIN_CONSTANTS.CHANNEL.MAX_RESTART_ATTEMPTS) {
        logger.error('Channel session exceeded max restarts', {
          conversationId,
          restartCount: active.restartCount,
        });
        void this.cleanupActiveSession(conversationId);
        this.send(
          IPC_CHANNELS.CLAUDE_ERROR,
          conversationId,
          'Channel session crashed too many times. Please start a new conversation.',
        );
        this.emitDone(conversationId);
        return;
      }

      active.restartCount++;
      const delay = Math.min(
        MAIN_CONSTANTS.CHANNEL.RESTART_BASE_DELAY_MS *
          Math.pow(2, active.restartCount - 1),
        60000,
      );

      logger.warn('Channel session crashed, restarting', {
        conversationId,
        restartCount: active.restartCount,
        delayMs: delay,
      });

      setTimeout(async () => {
        try {
          await active.session.start();
          active.restartCount = 0;
          logger.info('Channel session restarted', {
            conversationId,
            pid: active.session.pid,
          });
        } catch (err) {
          logger.error('Channel session restart failed', {
            conversationId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }, delay);
    }
  }

  /**
   * Stop a conversation's session and forget it.
   *
   * @returns whether its process exited (ChannelSession.stop), for a caller
   * that must know — most do not wait.
   */
  private cleanupActiveSession(conversationId: string): Promise<boolean> {
    const active = this.sessions.get(conversationId);
    if (!active) return Promise.resolve(true);

    if (active.usageTimer) {
      clearInterval(active.usageTimer);
      active.usageTimer = null;
    }

    if (active.healthTimer) {
      clearInterval(active.healthTimer);
      active.healthTimer = null;
    }

    if (active.turnDoneTimer) {
      clearTimeout(active.turnDoneTimer);
      active.turnDoneTimer = null;
    }

    if (active.turnWatchdogTimer) {
      clearTimeout(active.turnWatchdogTimer);
      active.turnWatchdogTimer = null;
    }

    this.mcpSignals.clear();

    const stopped = active.session.stop().catch((err) => {
      logger.warn('Error stopping channel session', {
        conversationId,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    });

    active.session.cleanupSessionDir();
    this.sessions.delete(conversationId);
    return stopped;
  }

  private emitChannelStatus(
    conversationId: string,
    bridgeHealthy: boolean,
    sessionRunning: boolean,
  ): void {
    this.send(IPC_CHANNELS.CLAUDE_CHANNEL_STATUS, conversationId, {
      mode: 'channel' as const,
      bridgeHealthy,
      sessionRunning,
    });
  }
}

/**
 * Best-effort parse of the channel-mode `input_preview` string into a
 * structured object. Returns `{ parsed: null, truncated: true }` when the
 * payload is empty, clipped (suffix `…`/`...`), or not valid JSON.
 */
function tryParseInputPreview(
  inputPreview: string,
): { parsed: unknown; truncated: boolean } {
  if (!inputPreview) return { parsed: null, truncated: true };

  const isTruncated = inputPreview.endsWith('…') || inputPreview.endsWith('...');
  try {
    const parsed = JSON.parse(inputPreview);
    return { parsed, truncated: isTruncated };
  } catch {
    return { parsed: null, truncated: true };
  }
}

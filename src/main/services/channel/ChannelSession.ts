/**
 * Claude Code interactive session running in a pseudo-terminal (PTY).
 *
 * The PTY makes Claude Code detect an interactive terminal, which
 * triggers subscription billing instead of the SDK credit pool.
 * Communication with Claude Code happens via the MCP channel server
 * (a separate subprocess), not through the PTY.
 *
 * Usage tracking is provided by reading Claude Code's internal
 * session JSONL files (same approach as small-claw).
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import * as pty from 'node-pty';
import type { IPty } from 'node-pty';

import { ASK_USER_QUESTION_TOOL } from '../../../shared/ask-user-question';
import { toPersistedEffort } from '../../../shared/effort';
import type { TokenCounts } from '../../../shared/model-pricing';
import { costUsdForModel, roundUsd, tokenCountsFromApiUsage } from '../../../shared/model-pricing';
import { READ_ANYWHERE_RULES } from '../../../shared/session-permissions';
import type { SystemPromptChoice } from '../../../shared/system-prompt';
import type { ChannelUsageData, ChannelModelTokens, EffortLevel, ThinkingMode } from '../../../shared/types';
import { MAIN_CONSTANTS } from '../../constants/app';
import { stripAnsi } from '../../utils/ansi';
import logger from '../../utils/logger';
import { getChannelSessionsDir, WindowsPaths } from '../../utils/resourcePaths';
import { globalConfigFile } from '../claude/claude-files';
import { FILE_WRITE_TOOLS_MATCHER } from '../claude/file-protection';
import { cliSystemPromptArgs, describeSystemPrompt } from '../claude/system-prompt-options';
import { findSessionTranscript } from '../claude/transcript-files';

const CLAUDE_HOME = path.join(os.homedir(), '.claude');

/**
 * Aggregate the per-model usage recorded in a Claude Code session JSONL.
 *
 * Exported for tests: it is a pure function of the file's contents, and the
 * cost it derives is the only place channel mode has to compute one itself
 * (see the note on {@link costUsdForModel} for why the SDK cannot supply it
 * on this path).
 */
export function parseSessionUsage(jsonlPath: string): ChannelUsageData {
  const content = fs.readFileSync(jsonlPath, 'utf-8');
  const models: Record<string, TokenCounts> = {};

  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }

    if (entry.type !== 'assistant') continue;

    const message = entry.message;
    if (!message || typeof message !== 'object') continue;

    const msg = message as Record<string, unknown>;
    const usage = msg.usage;
    if (!usage || typeof usage !== 'object') continue;

    const u = usage as Record<string, unknown>;
    const modelId = typeof msg.model === 'string' ? msg.model : 'unknown';

    if (!models[modelId]) {
      models[modelId] = {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadInputTokens: 0,
        cacheCreation5mInputTokens: 0,
        cacheCreation1hInputTokens: 0,
      };
    }

    const entryTokens = tokenCountsFromApiUsage(u);
    const acc = models[modelId];
    acc.inputTokens += entryTokens.inputTokens;
    acc.outputTokens += entryTokens.outputTokens;
    acc.cacheReadInputTokens += entryTokens.cacheReadInputTokens;
    acc.cacheCreation5mInputTokens += entryTokens.cacheCreation5mInputTokens;
    acc.cacheCreation1hInputTokens += entryTokens.cacheCreation1hInputTokens;
  }

  const perModel: Record<string, ChannelModelTokens> = {};
  const totals: ChannelModelTokens = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    costUsd: 0,
  };

  for (const [modelId, acc] of Object.entries(models)) {
    const cacheCreationInputTokens = acc.cacheCreation5mInputTokens + acc.cacheCreation1hInputTokens;

    // Null means the ID names no priceable model — a CLI sentinel such as
    // `<synthetic>`, which the JSONL carries alongside real turns. Its tokens
    // are still reported; only its cost is left at zero, because charging it
    // at some other model's rates is how `<synthetic>` used to be billed as
    // if it were Sonnet.
    const modelCost = costUsdForModel(modelId, acc) ?? 0;

    perModel[modelId] = {
      inputTokens: acc.inputTokens,
      outputTokens: acc.outputTokens,
      cacheReadInputTokens: acc.cacheReadInputTokens,
      cacheCreationInputTokens,
      costUsd: roundUsd(modelCost),
    };

    totals.inputTokens += acc.inputTokens;
    totals.outputTokens += acc.outputTokens;
    totals.cacheReadInputTokens += acc.cacheReadInputTokens;
    totals.cacheCreationInputTokens += cacheCreationInputTokens;
    totals.costUsd += modelCost;
  }

  totals.costUsd = roundUsd(totals.costUsd);

  return { models: perModel, totals };
}

export type ChannelSessionErrorCallback = (conversationId: string, error: string) => void;
export type ChannelSessionPermissionCallback = (
  conversationId: string,
  requestId: string,
  toolName: string,
  description: string,
  inputPreview: string,
) => void;

export type ChannelSessionIdCallback = (conversationId: string, sessionId: string) => void;

/**
 * The folders Claude may change in a channel session (claude/allowedFolders):
 * those given to Claude Code besides its own (`--add-dir`), and all of them
 * as the file system has them, for the file protection hook, run as
 * `hookScript` (channel/file-protection-hook).
 */
export interface ChannelFolders {
  additional: string[];
  allowed: string[];
  hookScript: string;
}

export interface ChannelSessionOptions {
  conversationId: string;
  workingDirectory: string;
  claudeCliPath: string;
  bridgeUrl: string;
  bridgeToken: string;
  channelServerScript: string;
  model: string;
  authEnv: Record<string, string>;
  thinkingMode: ThinkingMode;
  /**
   * Requested reasoning effort, or null when the selected model takes none.
   * Written into the session's settings file rather than passed as a query
   * option, since this path drives the CLI through a PTY.
   */
  effortLevel: EffortLevel | null;
  /** Claude Code's prompt or not, and the instructions after it: see @shared/system-prompt. */
  systemPrompt: SystemPromptChoice;
  /** The CLI's `sandbox` settings the session runs under (cliSandboxSettings). */
  sandbox: Record<string, unknown>;
  /** The folders Claude may change: see ChannelFolders. */
  folders: ChannelFolders;
  /** Edit without asking in them (DiscussionSettings.editWithoutAsking): Claude Code's acceptEdits mode. */
  editWithoutAsking: boolean;
  /** Read anywhere without asking (DiscussionSettings.readAnywhere): READ_ANYWHERE_RULES, in its start settings. */
  readAnywhere: boolean;
  resumeSessionId?: string;
  onFatalError?: ChannelSessionErrorCallback;
  onPtyError?: ChannelSessionErrorCallback;
  onPermissionRequest?: ChannelSessionPermissionCallback;
  onSessionId?: ChannelSessionIdCallback;
}

export class ChannelSession {
  readonly conversationId: string;
  readonly workingDirectory: string;
  private claudeCliPath: string;
  private bridgeUrl: string;
  private bridgeToken: string;
  private channelServerScript: string;
  private model: string;
  private authEnv: Record<string, string>;
  private thinkingMode: ThinkingMode;
  private effortLevel: EffortLevel | null;
  private readonly systemPrompt: SystemPromptChoice;
  readonly sandbox: Record<string, unknown>;
  readonly folders: ChannelFolders;
  readonly editWithoutAsking: boolean;
  readonly readAnywhere: boolean;
  private onFatalError?: ChannelSessionErrorCallback;
  private onPtyError?: ChannelSessionErrorCallback;
  private onPermissionRequest?: ChannelSessionPermissionCallback;
  private onSessionId?: ChannelSessionIdCallback;

  private ptyProcess: IPty | null = null;
  /** The terminal's output, copied to a file in the temp folder; closed when the process ends. */
  private ptyLog: fs.WriteStream | null = null;
  private running = false;
  private startupDialogsAccepted = 0;
  private fatalErrorEmitted = false;
  private cachedSessionId: string | null = null;
  private resumeSessionId: string | null = null;
  private pendingPtyPermissions: Set<string> = new Set();
  private emittedPtyErrors: Set<string> = new Set();
  private sessionIdTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: ChannelSessionOptions) {
    this.conversationId = options.conversationId;
    this.workingDirectory = options.workingDirectory;
    this.claudeCliPath = options.claudeCliPath;
    this.bridgeUrl = options.bridgeUrl;
    this.bridgeToken = options.bridgeToken;
    this.channelServerScript = options.channelServerScript;
    this.model = options.model;
    this.authEnv = options.authEnv;
    this.thinkingMode = options.thinkingMode;
    this.effortLevel = options.effortLevel;
    this.systemPrompt = options.systemPrompt;
    this.sandbox = options.sandbox;
    this.folders = options.folders;
    this.editWithoutAsking = options.editWithoutAsking;
    this.readAnywhere = options.readAnywhere;
    this.resumeSessionId = options.resumeSessionId || null;
    this.onFatalError = options.onFatalError;
    this.onPtyError = options.onPtyError;
    this.onPermissionRequest = options.onPermissionRequest;
    this.onSessionId = options.onSessionId;
  }

  get isRunning(): boolean {
    return this.running && this.ptyProcess !== null;
  }

  get pid(): number | undefined {
    return this.ptyProcess?.pid;
  }

  private get sessionDir(): string {
    const dir = path.join(getChannelSessionsDir(), this.conversationId);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  async start(): Promise<void> {
    if (this.isRunning) {
      logger.warn('Channel session already running', { conversationId: this.conversationId });
      return;
    }

    this.running = false;
    this.startupDialogsAccepted = 0;
    // Preserve previously discovered session ID for crash recovery restarts
    if (this.cachedSessionId && !this.resumeSessionId) {
      this.resumeSessionId = this.cachedSessionId;
    }
    this.cachedSessionId = null;
    this.emittedPtyErrors.clear();
    if (this.sessionIdTimer) {
      clearInterval(this.sessionIdTimer);
      this.sessionIdTimer = null;
    }

    this.setupMcpJson();
    this.setupClaudeSettings();

    const mcpJsonPath = path.join(this.sessionDir, '.mcp.json');

    const args = [
      '--dangerously-load-development-channels',
      'server:philibert',
      '--allowedTools',
      'mcp__philibert__reply',
      // AskUserQuestion in channel mode renders an Ink picker directly in the
      // PTY with no MCP notification, leaving Philibert unable to surface or
      // answer the question. Disable it so the model falls back to plain-text
      // questions in its reply — the user can answer in chat. SDK mode keeps
      // the structured picker because the SDK exposes canUseTool as a hook.
      '--disallowedTools',
      ASK_USER_QUESTION_TOOL,
      '--mcp-config',
      mcpJsonPath,
      '--verbose',
      '--debug',
    ];

    // Only pin a model when the user actually selected one. Previously this
    // defaulted to a hardcoded 'sonnet', so a user on "Default" silently got
    // Sonnet in channel mode and the CLI's own default in SDK mode.
    if (this.model) {
      args.push('--model', this.model);
    }

    const systemPromptArgs = cliSystemPromptArgs(this.systemPrompt, path.join(this.sessionDir, 'system-prompt.md'));
    if (systemPromptArgs) {
      fs.writeFileSync(systemPromptArgs[1], this.systemPrompt.instructions);
      args.push(...systemPromptArgs);
    }

    // The sandbox, the file protection and reading anywhere, in the
    // flag-settings layer (--settings): above the user's own settings, as the
    // SDK's `sandbox` option is. Not in the settings.local.json above, which
    // a user's own settings outrank.
    const startSettingsPath = path.join(this.sessionDir, 'start-settings.json');
    fs.writeFileSync(startSettingsPath, JSON.stringify({
      sandbox: this.sandbox,
      ...(this.readAnywhere ? { permissions: { allow: [...READ_ANYWHERE_RULES] } } : {}),
      hooks: {
        PreToolUse: [{
          matcher: FILE_WRITE_TOOLS_MATCHER,
          hooks: [{ type: 'command', command: `"${this.nodeCommand()}" "${this.folders.hookScript}"` }],
        }],
      },
    }, null, 2) + '\n');
    args.push('--settings', startSettingsPath);
    // The folders Claude may change besides its own: see ChannelFolders.
    for (const folder of this.folders.additional) args.push('--add-dir', folder);
    if (this.editWithoutAsking) args.push('--permission-mode', 'acceptEdits');

    if (this.resumeSessionId) {
      args.push('--resume', this.resumeSessionId);
    }

    const env: Record<string, string> = {
      ...process.env as Record<string, string>,
      ...this.authEnv,
      TERM: 'xterm-256color',
      // Read by the file protection hook Claude Code runs: see ChannelFolders.
      PHILIBERT_ALLOWED_FOLDERS: JSON.stringify(this.folders.allowed),
    };

    // Prevent Claude Code from auto-opening a browser
    if (process.platform !== 'win32') {
      env.BROWSER = '/bin/false';
    }

    const cwd = this.workingDirectory;

    logger.info('Starting Claude Code channel session in PTY', {
      conversationId: this.conversationId,
      cwd,
      claudeCli: this.claudeCliPath,
      model: this.model,
      sandboxed: this.sandbox.enabled === true,
      resumeSessionId: this.resumeSessionId?.slice(0, 20) || null,
      ...describeSystemPrompt(this.systemPrompt),
    });

    this.ptyProcess = pty.spawn(this.claudeCliPath, args, {
      name: 'xterm-256color',
      cols: MAIN_CONSTANTS.CHANNEL.PTY_COLS,
      rows: MAIN_CONSTANTS.CHANNEL.PTY_ROWS,
      cwd,
      env,
    });

    this.running = true;

    logger.info('Claude Code channel session started', {
      conversationId: this.conversationId,
      pid: this.ptyProcess.pid,
    });

    this.startSessionIdPolling();

    let buffer = '';

    const ptyLogPath = path.join(os.tmpdir(), `philibert-pty-${this.conversationId}.log`);
    const ptyLogStream = fs.createWriteStream(ptyLogPath, { flags: 'a' });
    this.ptyLog = ptyLogStream;
    logger.info('PTY output will be logged to', { path: ptyLogPath });

    this.ptyProcess.onData((data: string) => {
      if (!ptyLogStream.writableEnded) ptyLogStream.write(data);
      buffer += data;
      const clean = stripAnsi(buffer);

      // Auto-accept startup dialogs (workspace trust, MCP server trust,
      // development channels warning, first-run theme picker).
      // All are menu selectors needing Enter.
      // Cap at 5 to prevent infinite loops on unexpected dialogs.
      const MAX_STARTUP_DIALOGS = 5;
      if (this.startupDialogsAccepted < MAX_STARTUP_DIALOGS) {
        const normalized = clean.replace(/\s+/g, '').toLowerCase();
        const isStartupDialog =
          // Workspace trust
          normalized.includes('trustthisfolder') ||
          normalized.includes('oneyoutrust') ||
          // MCP server trust
          (normalized.includes('mcpserver') && normalized.includes('philibert')) ||
          // Development channels warning
          normalized.includes('developmentchannels');

        // First-run dialogs without "enter to confirm" text — Enter
        // selects the currently highlighted menu option.
        const isFirstRunDialog =
          // Theme picker ("Choose the text style that looks best...")
          normalized.includes('choosethetextstyle') ||
          // Login method selector ("Select login method:")
          normalized.includes('selectloginmethod') ||
          // Post-login continuation ("Login successful. Press Enter to continue")
          normalized.includes('loginsuccessful');

        if ((isStartupDialog && normalized.includes('entertoconfirm')) || isFirstRunDialog) {
          setTimeout(() => {
            if (this.ptyProcess) {
              this.ptyProcess.write('\r');
              this.startupDialogsAccepted++;
              logger.info('Auto-accepted startup dialog', {
                conversationId: this.conversationId,
                count: this.startupDialogsAccepted,
              });
            }
          }, 300);
          buffer = '';
          return;
        }
      }

      // PTY permission dialog relay (fallback if MCP channel permission
      // protocol isn't used). Detects Claude Code's interactive tool approval
      // dialogs and surfaces them to the Philibert UI, or auto-accepts
      // philibert MCP tools that should already be pre-allowed.
      //
      // Tool section isolation: Claude Code uses ● (U+25CF) before tool call
      // names and ← (U+2190) before channel messages. To avoid false positives
      // from "philibert" appearing in channel message labels (←philibert:...),
      // we extract the text between the last ● and the dialog prompt and only
      // check THAT section for tool identity.
      {
        const normalized = clean.replace(/\s+/g, '').toLowerCase();
        const dialogPos = normalized.lastIndexOf('doyouwanttoproceed');
        if (dialogPos >= 0 && normalized.includes('yes', dialogPos)) {
          // Positional guard: dialog must be near the end of output
          if (normalized.length - dialogPos <= 500) {
            // Find the dialog position in clean text (with whitespace preserved)
            // for accurate tool name extraction
            const cleanLower = clean.toLowerCase();
            const dialogPosClean = cleanLower.lastIndexOf('do you want to proceed');
            const precedingClean = dialogPosClean >= 0 ? clean.slice(0, dialogPosClean) : clean;
            const lastToolMarker = precedingClean.lastIndexOf('●');
            const toolSection = lastToolMarker >= 0
              ? precedingClean.slice(lastToolMarker)
              : precedingClean.slice(-300);

            // Auto-accept philibert MCP tool dialogs (pre-allowed by settings)
            if (toolSection.toLowerCase().includes('philibert')) {
              setTimeout(() => {
                if (this.ptyProcess) {
                  this.ptyProcess.write('\r');
                  logger.info('Auto-accepted philibert MCP tool dialog', {
                    conversationId: this.conversationId,
                    toolSection: toolSection.slice(0, 200),
                  });
                }
              }, 300);
              buffer = '';
              return;
            }

            // Relay other tool permission dialogs to the UI
            if (this.onPermissionRequest) {
              const toolMatch = toolSection.match(/(\w+)\(([^)]*)\)/);
              if (toolMatch) {
                const requestId = `pty-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
                const toolName = toolMatch[1];
                const toolArgs = toolMatch[2];
                this.pendingPtyPermissions.add(requestId);
                this.onPermissionRequest(
                  this.conversationId,
                  requestId,
                  toolName,
                  `${toolName}(${toolArgs})`,
                  toolArgs,
                );
                logger.info('Relayed PTY permission dialog to UI', {
                  conversationId: this.conversationId,
                  requestId,
                  toolName,
                  toolArgs: toolArgs.slice(0, 100),
                });
                buffer = '';
                return;
              }
            }
          }
        }
      }

      // Detect CLI errors that indicate channel mode isn't supported.
      // Uses recent data only (not accumulated buffer) to avoid false positives.
      if (!this.fatalErrorEmitted) {
        const recentLowerFatal = stripAnsi(data).toLowerCase();
        if (
          recentLowerFatal.includes('unknown option') ||
          recentLowerFatal.includes('unrecognized option') ||
          recentLowerFatal.includes('error: command not found')
        ) {
          this.fatalErrorEmitted = true;
          logger.error('Claude CLI does not support channel mode flags', {
            conversationId: this.conversationId,
            output: recentLowerFatal.slice(0, 500),
          });
          if (this.onFatalError) {
            this.onFatalError(
              this.conversationId,
              'Your Claude CLI version does not support channel mode. Please update Claude Code or switch to SDK mode in Settings.',
            );
          }
        }
      }

      // Detect recoverable PTY errors by matching the exact error messages
      // that Claude Code CLI renders (from src/services/api/errors.ts).
      // Two guards against false positives:
      //   1. Phrases are CLI-specific (not generic keywords like "401").
      //   2. The match must appear near the END of the data chunk (within
      //      the last 300 chars). Real CLI errors are the last thing
      //      rendered; conversation text mentioning errors would have
      //      more content following.
      if (this.onPtyError) {
        const recentLower = stripAnsi(data).toLowerCase();
        const MAX_TRAILING = 300;
        const errorPatterns: Array<{ phrases: string[]; message: string }> = [
          {
            phrases: ["you've hit your", "you're out of extra usage", 'request rejected (429)', 'extra usage is required'],
            message: 'Rate limited by API. Claude Code will retry automatically.',
          },
          {
            phrases: ['please run /login', 'oauth token revoked', 'does not have access to claude code', 'failed to authenticate', 'invalid api key', 'authentication error'],
            message: 'Authentication error. Please check your credentials in Settings.',
          },
          {
            phrases: ['credit balance is too low', 'belongs to a disabled organization'],
            message: 'Usage quota exceeded. Check your subscription status.',
          },
          {
            phrases: ['prompt is too long', 'request too large'],
            message: 'Context window exceeded. Start a new conversation to continue.',
          },
        ];

        for (const pattern of errorPatterns) {
          if (this.emittedPtyErrors.has(pattern.message)) continue;
          const matched = pattern.phrases.find((p) => recentLower.includes(p));
          if (!matched) continue;
          const pos = recentLower.lastIndexOf(matched);
          if (recentLower.length - pos > MAX_TRAILING) continue;

          this.emittedPtyErrors.add(pattern.message);
          logger.warn('Channel PTY error detected', {
            conversationId: this.conversationId,
            error: pattern.message,
            matchedPhrase: matched,
            output: recentLower.slice(Math.max(0, pos - 50), pos + matched.length + 100),
          });
          this.onPtyError(this.conversationId, pattern.message);
          break;
        }
      }

      // Log meaningful output lines
      for (const line of stripAnsi(data).split('\n')) {
        const stripped = line.trim();
        if (stripped && stripped.length > 3) {
          logger.debug('claude-pty', {
            conversationId: this.conversationId,
            line: stripped.slice(0, 200),
          });
        }
      }

      // Prevent buffer from growing unbounded
      if (buffer.length > 16384) {
        buffer = buffer.slice(-8192);
      }
    });

    this.ptyProcess.onExit(({ exitCode, signal }) => {
      if (this.sessionIdTimer) {
        clearInterval(this.sessionIdTimer);
        this.sessionIdTimer = null;
      }

      logger.info('Claude Code channel session exited', {
        conversationId: this.conversationId,
        exitCode,
        signal,
      });

      // On abnormal exit, check the tail of the buffer for CLI error
      // phrases. The match must be near the end (last 500 chars) since
      // CLI errors are the final output before exit.
      if (exitCode && exitCode !== 0 && this.onPtyError) {
        const tail = stripAnsi(buffer.slice(-2000)).toLowerCase();
        const MAX_TRAILING = 500;
        const exitErrors: Array<{ phrases: string[]; message: string }> = [
          {
            phrases: ['please run /login', 'oauth token revoked', 'does not have access to claude code', 'failed to authenticate', 'invalid api key'],
            message: 'Authentication error. Please check your credentials in Settings.',
          },
          {
            phrases: ['credit balance is too low', 'belongs to a disabled organization'],
            message: 'Usage quota exceeded. Check your subscription status.',
          },
        ];
        for (const pattern of exitErrors) {
          if (this.emittedPtyErrors.has(pattern.message)) continue;
          const matched = pattern.phrases.find((p) => tail.includes(p));
          if (!matched) continue;
          const pos = tail.lastIndexOf(matched);
          if (tail.length - pos > MAX_TRAILING) continue;

          this.emittedPtyErrors.add(pattern.message);
          logger.warn('Channel PTY error detected on exit', {
            conversationId: this.conversationId,
            exitCode,
            error: pattern.message,
            matchedPhrase: matched,
            output: tail.slice(Math.max(0, pos - 50)),
          });
          this.onPtyError(this.conversationId, pattern.message);
          break;
        }
      }

      this.ptyProcess = null;
      void this.closePtyLog();
    });
  }

  /** Close the copy of the terminal's output, once what was written is flushed. */
  private closePtyLog(): Promise<void> {
    const log = this.ptyLog;
    this.ptyLog = null;
    if (!log || log.closed) return Promise.resolve();
    return new Promise((resolve) => {
      log.once('close', () => resolve());
      log.end();
    });
  }

  /**
   * Stop the session's process, waiting up to 10 s for it to exit.
   *
   * @returns whether it exited — or was not running.
   */
  async stop(): Promise<boolean> {
    this.running = false;

    if (this.sessionIdTimer) {
      clearInterval(this.sessionIdTimer);
      this.sessionIdTimer = null;
    }

    if (!this.ptyProcess) {
      await this.closePtyLog();
      return true;
    }

    const pid = this.ptyProcess.pid;
    logger.info('Stopping Claude Code channel session', {
      conversationId: this.conversationId,
      pid,
    });

    try {
      this.ptyProcess.kill();
    } catch (err) {
      logger.warn('Failed to kill channel session PTY', {
        conversationId: this.conversationId,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    // Wait briefly for exit
    const exited = await new Promise<boolean>((resolve) => {
      const timeout = setTimeout(() => {
        resolve(false);
      }, 10000);

      if (this.ptyProcess) {
        this.ptyProcess.onExit(() => {
          clearTimeout(timeout);
          resolve(true);
        });
      } else {
        clearTimeout(timeout);
        resolve(true);
      }
    });

    this.ptyProcess = null;
    await this.closePtyLog();
    return exited;
  }

  getUsage(): ChannelUsageData | null {
    try {
      const jsonlPath = this.findSessionJsonl();
      if (!jsonlPath) return null;
      return parseSessionUsage(jsonlPath);
    } catch (err) {
      logger.warn('Failed to read channel session usage', {
        conversationId: this.conversationId,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  cleanupSessionDir(): void {
    try {
      const dir = path.join(getChannelSessionsDir(), this.conversationId);
      if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    } catch (err) {
      logger.warn('Failed to cleanup channel session directory', {
        conversationId: this.conversationId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  submitPtyPermission(requestId: string, behavior: 'allow' | 'deny'): boolean {
    if (!this.pendingPtyPermissions.has(requestId)) return false;
    this.pendingPtyPermissions.delete(requestId);

    if (!this.ptyProcess) return false;

    if (behavior === 'allow') {
      this.ptyProcess.write('\r');
    } else {
      // Navigate to "No" (last option) with down arrows, then Enter.
      // Extra down presses are harmless — terminal selectors stop at last option.
      this.ptyProcess.write('\x1B[B\x1B[B\x1B[B\x1B[B\x1B[B\r');
    }

    logger.info('Submitted PTY permission verdict', {
      conversationId: this.conversationId,
      requestId,
      behavior,
    });
    return true;
  }

  private setupClaudeSettings(): void {
    const claudeDir = path.join(this.sessionDir, '.claude');
    fs.mkdirSync(claudeDir, { recursive: true });

    const settingsPath = path.join(claudeDir, 'settings.local.json');
    const localSettings: Record<string, unknown> = {
      enabledMcpjsonServers: ['philibert'],
      enableAllProjectMcpServers: true,
      permissions: {
        allow: ['mcp__philibert__reply'],
      },
      alwaysThinkingEnabled: this.thinkingMode !== 'disabled',
      // The CLI's own persisted key. `max` is session-only and is never
      // written to a settings file, so toPersistedEffort() yields `xhigh` for
      // it — the strongest level this path can express. Omitted entirely when
      // the selected model takes no effort, so the CLI keeps its own default.
      ...(this.effortLevel ? { effortLevel: toPersistedEffort(this.effortLevel) } : {}),
    };

    fs.writeFileSync(settingsPath, JSON.stringify(localSettings, null, 2) + '\n');
    if (process.platform !== 'win32') {
      fs.chmodSync(settingsPath, 0o600);
    }

    const claudeConfigDir = this.authEnv.CLAUDE_CONFIG_DIR || CLAUDE_HOME;
    fs.mkdirSync(claudeConfigDir, { recursive: true });

    // Found as Claude Code finds it: see globalConfigFile.
    const claudeJsonPath = globalConfigFile({ CLAUDE_CONFIG_DIR: this.authEnv.CLAUDE_CONFIG_DIR });

    let claudeJson: Record<string, unknown> = {};
    try {
      if (fs.existsSync(claudeJsonPath)) {
        claudeJson = JSON.parse(fs.readFileSync(claudeJsonPath, 'utf-8'));
      }
    } catch {
      logger.warn('Could not parse Claude config, will overwrite', { path: claudeJsonPath });
    }

    if (!claudeJson.hasCompletedOnboarding) {
      claudeJson.hasCompletedOnboarding = true;
      claudeJson.theme = claudeJson.theme || 'dark';
      fs.writeFileSync(claudeJsonPath, JSON.stringify(claudeJson, null, 2) + '\n');
      logger.info('Pre-wrote hasCompletedOnboarding to Claude config', { path: claudeJsonPath });
    }

    const globalSettingsPath = path.join(claudeConfigDir, 'settings.json');
    const projectKey = this.workingDirectory.replace(/\\/g, '/');

    let globalSettings: Record<string, unknown> = {};
    try {
      if (fs.existsSync(globalSettingsPath)) {
        globalSettings = JSON.parse(fs.readFileSync(globalSettingsPath, 'utf-8'));
      }
    } catch {
      logger.warn('Could not parse global Claude settings, will merge carefully');
    }

    const projects = (globalSettings.projects ?? {}) as Record<string, Record<string, unknown>>;
    projects[projectKey] = {
      ...(projects[projectKey] ?? {}),
      hasTrustDialogAccepted: true,
      allowedTools: ['mcp__philibert__reply'],
    };
    globalSettings.projects = projects;

    fs.writeFileSync(globalSettingsPath, JSON.stringify(globalSettings, null, 2) + '\n');

    logger.info('Pre-created Claude settings with tool permissions and workspace trust', {
      conversationId: this.conversationId,
      localSettings: settingsPath,
      projectKey,
    });
  }

  private setupMcpJson(): void {
    const mcpJsonPath = path.join(this.sessionDir, '.mcp.json');
    const nodeCmd = this.nodeCommand();

    const newConfig = {
      mcpServers: {
        philibert: {
          command: nodeCmd,
          args: [this.channelServerScript],
          env: {
            PHILIBERT_BRIDGE_URL: this.bridgeUrl,
            PHILIBERT_CONVERSATION_ID: this.conversationId,
            PHILIBERT_CHANNEL_TOKEN: this.bridgeToken,
          },
        },
      },
    };

    let existing: Record<string, unknown> = {};
    if (fs.existsSync(mcpJsonPath)) {
      try {
        existing = JSON.parse(fs.readFileSync(mcpJsonPath, 'utf-8'));
      } catch {
        logger.warn('Could not parse existing .mcp.json, overwriting');
      }
    }

    const merged = {
      ...existing,
      mcpServers: {
        ...(existing.mcpServers as Record<string, unknown> || {}),
        ...newConfig.mcpServers,
      },
    };

    fs.writeFileSync(mcpJsonPath, JSON.stringify(merged, null, 2) + '\n');
    if (process.platform !== 'win32') {
      fs.chmodSync(mcpJsonPath, 0o600);
    }

    logger.info('Updated .mcp.json with channel server config', {
      conversationId: this.conversationId,
      path: mcpJsonPath,
      channelServerScript: this.channelServerScript,
      bridgeUrl: this.bridgeUrl,
    });
  }

  /** The Node.js the channel server and the file protection hook run on: Windows' bundled one when it has it. */
  private nodeCommand(): string {
    if (process.platform !== 'win32') return 'node';
    const bundled = WindowsPaths.getBundledNodeExe();
    return fs.existsSync(bundled) ? bundled : 'node.exe';
  }

  private startSessionIdPolling(): void {
    let attempts = 0;
    const MAX_ATTEMPTS = 30;

    this.sessionIdTimer = setInterval(() => {
      attempts++;
      const sessionId = this.discoverSessionId();

      if (sessionId) {
        clearInterval(this.sessionIdTimer!);
        this.sessionIdTimer = null;
        this.resumeSessionId = sessionId;
        if (this.onSessionId) {
          this.onSessionId(this.conversationId, sessionId);
        }
        logger.info('Discovered channel session ID', {
          conversationId: this.conversationId,
          sessionId: sessionId.slice(0, 20) + '...',
        });
        return;
      }

      if (attempts >= MAX_ATTEMPTS) {
        clearInterval(this.sessionIdTimer!);
        this.sessionIdTimer = null;
        logger.warn('Failed to discover channel session ID after polling', {
          conversationId: this.conversationId,
          attempts,
        });
      }
    }, 1000);
  }

  /** The CLI session it runs, once known: what a session started in its place resumes. */
  get sessionId(): string | null {
    return this.discoverSessionId() ?? this.resumeSessionId;
  }

  private discoverSessionId(): string | null {
    if (this.cachedSessionId) return this.cachedSessionId;
    if (!this.ptyProcess) return null;

    const pidFile = path.join(CLAUDE_HOME, 'sessions', `${this.ptyProcess.pid}.json`);
    try {
      const data = JSON.parse(fs.readFileSync(pidFile, 'utf-8'));
      const sessionId = data.sessionId;
      if (typeof sessionId === 'string' && sessionId) {
        this.cachedSessionId = sessionId;
        return sessionId;
      }
    } catch {
      // File may not exist yet during startup
    }
    return null;
  }

  private findSessionJsonl(): string | null {
    const sessionId = this.discoverSessionId();
    if (!sessionId) return null;
    return findSessionTranscript(sessionId, CLAUDE_HOME);
  }
}

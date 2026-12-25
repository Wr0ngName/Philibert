/**
 * IPC (Inter-Process Communication) setup module.
 *
 * This module is the central registration point for all IPC handlers
 * that enable communication between the main process and renderer process.
 *
 * @module ipc
 *
 * IPC channels are organized by domain:
 * - auth: Authentication (OAuth, API keys)
 * - claude: Claude Code SDK integration
 * - config: Application configuration
 * - conversations: Chat history persistence
 * - files: File system operations and watching
 * - log: Renderer warnings and errors, written to main.log
 * - mcp: Project MCP server definitions and approvals
 * - update: Auto-update functionality
 * - window: Window management (minimize, maximize, close)
 */

import { BrowserWindow, ipcMain } from 'electron';

import { whisperModelsToKeep } from '../../shared/speech';
import { IPC_CHANNELS } from '../../shared/types';
import { ValidationError, ERROR_CODES } from '../errors';
import AuthService from '../services/AuthService';
import ClaudeCodeService from '../services/ClaudeCodeService';
import ConfigService from '../services/ConfigService';
import ConversationService from '../services/ConversationService';
import FileWatcherService from '../services/FileWatcherService';
import GitService from '../services/GitService';
import McpConfigService from '../services/McpConfigService';
import NotificationService from '../services/NotificationService';
import ProjectPermissionService from '../services/ProjectPermissionService';
import UpdateService from '../services/UpdateService';
import logger from '../utils/logger';

import { setupAuthHandlers } from './auth';
import { setupClaudeIPC } from './claude';
import { setupClaudeSessionsIPC } from './claudeSessions';
import { setupConfigIPC } from './config';
import { setupConversationIPC } from './conversations';
import { setupFilesIPC } from './files';
import { setupGitIPC } from './git';
import { setupLogIPC } from './log';
import { setupMcpIPC } from './mcp';
import { setupProjectPermissionsIPC } from './projectPermissions';
import { setupSandboxIPC } from './sandbox';
import { setupAboutIPC, setupSpeechIPC } from './speech';
import { setupUpdateIPC } from './update';
import { setupWindowIPC } from './window';

/**
 * All IPC channels registered by this module.
 * Used for targeted cleanup instead of removeAllListeners().
 *
 * Kept by hand, so it can fall behind the registrations — seventeen handlers
 * once had — and `__tests__/index.test.ts` runs the real setup and fails,
 * naming the channel, for any registration missing here.
 */
const REGISTERED_CHANNELS = {
  // Handlers (ipcMain.handle) - use removeHandler
  handlers: [
    IPC_CHANNELS.AUTH_GET_STATUS,
    IPC_CHANNELS.AUTH_GET_ACCOUNT,
    IPC_CHANNELS.AUTH_START_OAUTH,
    IPC_CHANNELS.AUTH_COMPLETE_OAUTH,
    IPC_CHANNELS.AUTH_CANCEL_OAUTH,
    IPC_CHANNELS.AUTH_LOGOUT,
    IPC_CHANNELS.CLAUDE_SEND,
    IPC_CHANNELS.CLAUDE_SEND_DURING_TURN,
    IPC_CHANNELS.CLAUDE_CANCEL_DURING_TURN,
    IPC_CHANNELS.CLAUDE_APPROVE,
    IPC_CHANNELS.CLAUDE_REJECT,
    IPC_CHANNELS.CLAUDE_ACTION_RESPONSE,
    IPC_CHANNELS.CLAUDE_ABORT,
    IPC_CHANNELS.CLAUDE_STOP_TASK,
    IPC_CHANNELS.CLAUDE_BACKGROUND_TASK,
    IPC_CHANNELS.CLAUDE_READ_TASK_OUTPUT,
    IPC_CHANNELS.CLAUDE_GET_AGENT_TRANSCRIPT,
    IPC_CHANNELS.CLAUDE_GET_COMMANDS,
    IPC_CHANNELS.CLAUDE_GET_AGENTS,
    IPC_CHANNELS.CLAUDE_REWIND_PREVIEW,
    IPC_CHANNELS.CLAUDE_REWIND_APPLY,
    IPC_CHANNELS.CLAUDE_GET_SESSION_PERMISSIONS,
    IPC_CHANNELS.CLAUDE_REVOKE_SESSION_PERMISSION,
    IPC_CHANNELS.CLAUDE_SET_EDIT_WITHOUT_ASKING,
    IPC_CHANNELS.CLAUDE_SET_READ_ANYWHERE,
    IPC_CHANNELS.CLAUDE_APPLY_PERMISSIONS_NOW,
    IPC_CHANNELS.CLAUDE_DISCUSSION_SETTINGS_CHANGED,
    IPC_CHANNELS.CLAUDE_CLEAR_SESSION_PERMISSIONS,
    IPC_CHANNELS.CLAUDE_SEED_SESSION_PERMISSIONS,
    IPC_CHANNELS.CLAUDE_GET_PROJECT_PERMISSIONS,
    IPC_CHANNELS.CLAUDE_REVOKE_PROJECT_PERMISSION,
    IPC_CHANNELS.CLAUDE_GET_CHANGE_GRANTS,
    IPC_CHANNELS.CLAUDE_SESSION_EXISTS,
    IPC_CHANNELS.CLAUDE_GET_SESSION_RETENTION,
    IPC_CHANNELS.CLAUDE_SET_SESSION_RETENTION,
    IPC_CHANNELS.CLAUDE_USER_QUESTION_ANSWER,
    IPC_CHANNELS.CLAUDE_GET_MODELS,
    IPC_CHANNELS.CLAUDE_GET_ACTIVE_QUERIES,
    IPC_CHANNELS.CONFIG_GET,
    IPC_CHANNELS.CONFIG_SET,
    IPC_CHANNELS.SANDBOX_WINDOWS_STATUS,
    IPC_CHANNELS.SANDBOX_WINDOWS_INSTALL,
    IPC_CHANNELS.SANDBOX_FOLDERS_KEPT_READ_ONLY,
    IPC_CHANNELS.MCP_LIST,
    IPC_CHANNELS.MCP_SAVE,
    IPC_CHANNELS.MCP_REMOVE,
    IPC_CHANNELS.MCP_SET_ENABLED,
    IPC_CHANNELS.MCP_CHECK_COMMAND,
    IPC_CHANNELS.MCP_GET_RUNTIME_INFO,
    IPC_CHANNELS.MCP_PICK_EXECUTABLE,
    IPC_CHANNELS.MCP_PICK_FILE,
    IPC_CHANNELS.MCP_GLOBAL_TOOLS,
    IPC_CHANNELS.MCP_SET_OFF_EVERYWHERE,
    IPC_CHANNELS.MCP_USER_SAVE,
    IPC_CHANNELS.MCP_USER_REMOVE,
    IPC_CHANNELS.MCP_PROJECT_TOOLS,
    IPC_CHANNELS.MCP_SET_ENABLED_IN_PROJECT,
    IPC_CHANNELS.MCP_CONNECTOR_AUTHORIZE,
    IPC_CHANNELS.CONVERSATION_LIST_PAGE,
    IPC_CHANNELS.CONVERSATION_ARCHIVED_COUNT,
    IPC_CHANNELS.CONVERSATION_PROJECT_FOLDERS,
    IPC_CHANNELS.CONVERSATION_SUMMARY,
    IPC_CHANNELS.CONVERSATION_SANDBOX_CHOICES,
    IPC_CHANNELS.CONVERSATION_SET_ARCHIVED,
    IPC_CHANNELS.CONVERSATION_SET_USAGE_LIMIT_WAIT,
    IPC_CHANNELS.CONVERSATION_RESTORE_USAGE_LIMIT_WAITS,
    IPC_CHANNELS.CONVERSATION_DELETE,
    IPC_CHANNELS.CONVERSATION_UPDATE,
    IPC_CHANNELS.CONVERSATION_RENAME,
    IPC_CHANNELS.CONVERSATION_SEARCH,
    IPC_CHANNELS.CONVERSATION_GET_WINDOW,
    IPC_CHANNELS.CONVERSATION_GET_OLDER,
    IPC_CHANNELS.CONVERSATION_GET_NEWER,
    IPC_CHANNELS.CONVERSATION_GET_AROUND,
    IPC_CHANNELS.CONVERSATION_FIND_TOOL_CALL,
    IPC_CHANNELS.IMAGE_SAVE,
    IPC_CHANNELS.IMAGE_READ,
    IPC_CHANNELS.FILES_SELECT_DIR,
    IPC_CHANNELS.FILES_LIST_DIRECTORY,
    IPC_CHANNELS.FILES_READ,
    IPC_CHANNELS.FILES_READ_IMAGE,
    IPC_CHANNELS.FILES_OPEN,
    IPC_CHANNELS.FILES_SHOW_IN_FOLDER,
    IPC_CHANNELS.GIT_STATUS,
    IPC_CHANNELS.GIT_FILE_CHANGES,
    IPC_CHANNELS.GIT_COMMIT,
    IPC_CHANNELS.GIT_PULL,
    IPC_CHANNELS.GIT_PUSH,
    IPC_CHANNELS.GIT_FETCH,
    IPC_CHANNELS.GIT_LIST_BRANCHES,
    IPC_CHANNELS.GIT_CHECKOUT,
    IPC_CHANNELS.GIT_CREATE_BRANCH,
    IPC_CHANNELS.GIT_GET_IDENTITY,
    IPC_CHANNELS.GIT_SET_IDENTITY,
    IPC_CHANNELS.GIT_CREDENTIAL_RESPOND,
    IPC_CHANNELS.UPDATE_CHECK,
    IPC_CHANNELS.UPDATE_DOWNLOAD,
    IPC_CHANNELS.UPDATE_INSTALL,
    IPC_CHANNELS.SPEECH_GET_AVAILABILITY,
    IPC_CHANNELS.SPEECH_TRANSCRIBE,
    IPC_CHANNELS.SPEECH_REMOVE_MODELS_EXCEPT,
    IPC_CHANNELS.SPEECH_PREPARE_MODEL,
    IPC_CHANNELS.ABOUT_GET_INFO,
    IPC_CHANNELS.CLIPBOARD_WRITE_TEXT,
  ] as const,
  // Listeners (ipcMain.on) - use removeAllListeners on specific channel
  listeners: [
    IPC_CHANNELS.WINDOW_MINIMIZE,
    IPC_CHANNELS.WINDOW_MAXIMIZE,
    IPC_CHANNELS.WINDOW_CLOSE,
    IPC_CHANNELS.WINDOW_ATTENTION,
    // Answered per close by requestRendererFlush with ipcMain.once, which
    // removes its own listener; listed so IPC teardown clears any stray one.
    IPC_CHANNELS.WINDOW_FLUSH_COMPLETE,
    IPC_CHANNELS.LOG_WRITE,
  ] as const,
};

/**
 * Service instances required for IPC handlers.
 * All services must be initialized before calling setupIPC.
 */
interface Services {
  /** OAuth and API key authentication */
  authService: AuthService;
  /** Application configuration persistence */
  configService: ConfigService;
  /** Claude Code SDK integration */
  claudeService: ClaudeCodeService;
  /** File system watching for the working directory */
  fileWatcher: FileWatcherService;
  /** Git repository operations */
  gitService: GitService;
  /** Project MCP server definitions and approvals */
  mcpService: McpConfigService;
  /** Project-scoped tool permissions in the project settings files */
  projectPermissionService: ProjectPermissionService;
  /** Conversation history storage */
  conversationService: ConversationService;
  /** Auto-update functionality */
  updateService: UpdateService;
  /** Native OS notifications */
  notificationService: NotificationService;
}

/**
 * Register all IPC handlers for main-renderer communication.
 *
 * This function must be called once during app initialization, after all
 * services are created but before the renderer process starts sending messages.
 *
 * @param services - All service instances required by the IPC handlers
 * @param getMainWindow - Function to get the current main BrowserWindow instance
 * @returns Cleanup function that removes all IPC handlers (call on app quit)
 * @throws {ValidationError} If any required service is missing
 *
 * @example
 * ```typescript
 * const cleanup = setupIPC(services, getMainWindow);
 * app.on('before-quit', cleanup);
 * ```
 */
export function setupIPC(
  services: Services,
  getMainWindow: () => BrowserWindow | null
): () => void {
  try {
    // Validate services
    if (!services) {
      throw new ValidationError('Services object is required', 'services', ERROR_CODES.VALIDATION_REQUIRED);
    }

    const {
      authService,
      configService,
      claudeService,
      fileWatcher,
      gitService,
      mcpService,
      projectPermissionService,
      conversationService,
      updateService,
      notificationService,
    } = services;

    if (!authService) {
      throw new ValidationError('AuthService is required', 'authService', ERROR_CODES.VALIDATION_REQUIRED);
    }
    if (!configService) {
      throw new ValidationError('ConfigService is required', 'configService', ERROR_CODES.VALIDATION_REQUIRED);
    }
    if (!claudeService) {
      throw new ValidationError('ClaudeCodeService is required', 'claudeService', ERROR_CODES.VALIDATION_REQUIRED);
    }
    if (!fileWatcher) {
      throw new ValidationError('FileWatcherService is required', 'fileWatcher', ERROR_CODES.VALIDATION_REQUIRED);
    }
    if (!gitService) {
      throw new ValidationError('GitService is required', 'gitService', ERROR_CODES.VALIDATION_REQUIRED);
    }
    if (!mcpService) {
      throw new ValidationError('McpConfigService is required', 'mcpService', ERROR_CODES.VALIDATION_REQUIRED);
    }
    if (!projectPermissionService) {
      throw new ValidationError('ProjectPermissionService is required', 'projectPermissionService', ERROR_CODES.VALIDATION_REQUIRED);
    }
    if (!conversationService) {
      throw new ValidationError('ConversationService is required', 'conversationService', ERROR_CODES.VALIDATION_REQUIRED);
    }
    if (!updateService) {
      throw new ValidationError('UpdateService is required', 'updateService', ERROR_CODES.VALIDATION_REQUIRED);
    }
    if (!notificationService) {
      throw new ValidationError('NotificationService is required', 'notificationService', ERROR_CODES.VALIDATION_REQUIRED);
    }
    if (typeof getMainWindow !== 'function') {
      throw new ValidationError('getMainWindow must be a function', 'getMainWindow', ERROR_CODES.VALIDATION_TYPE_MISMATCH);
    }

    setupAuthHandlers(authService, configService, getMainWindow, claudeService);
    setupClaudeIPC(claudeService);
    setupFilesIPC(fileWatcher, configService, getMainWindow);
    setupGitIPC(gitService, configService, fileWatcher, getMainWindow);
    setupConfigIPC(configService, getMainWindow, () => claudeService.settingsChanged());
    setupSandboxIPC();
    setupMcpIPC(mcpService, claudeService, getMainWindow);
    setupProjectPermissionsIPC(projectPermissionService, (project, kind, value, restore) => claudeService.projectPermissionRevoked(project, kind, value, restore));
    const stopSessionsWatch = setupClaudeSessionsIPC(getMainWindow, conversationService);
    setupConversationIPC(conversationService, claudeService, notificationService, configService);
    setupUpdateIPC(updateService);
    const speechService = setupSpeechIPC(getMainWindow);
    // Models downloaded before unused ones were deleted, or left by a
    // dictation turned off while the app was not running: gone at start.
    void configService.getConfig()
      .then((config) => speechService.removeModelsExcept(whisperModelsToKeep(config)))
      .catch((error) => logger.warn('Could not delete the unused whisper models', { error }));
    setupAboutIPC();
    setupWindowIPC();
    setupLogIPC();

    logger.info('All IPC handlers registered');

    // Return cleanup function that only removes handlers we registered
    return () => {
      try {
        logger.info('Cleaning up IPC handlers');
        stopSessionsWatch();

        // Remove handlers (registered with ipcMain.handle)
        for (const channel of REGISTERED_CHANNELS.handlers) {
          try {
            ipcMain.removeHandler(channel);
          } catch (err) {
            logger.debug(`Handler ${channel} already removed or not registered`, err);
          }
        }

        // Remove listeners (registered with ipcMain.on)
        for (const channel of REGISTERED_CHANNELS.listeners) {
          try {
            ipcMain.removeAllListeners(channel);
          } catch (err) {
            logger.debug(`Listener ${channel} already removed or not registered`, err);
          }
        }

        logger.info('IPC handlers cleaned up', {
          handlersRemoved: REGISTERED_CHANNELS.handlers.length,
          listenersRemoved: REGISTERED_CHANNELS.listeners.length,
        });
      } catch (error) {
        logger.error('Failed to cleanup IPC handlers', { error });
      }
    };
  } catch (error) {
    logger.error('Failed to setup IPC handlers', { error });
    throw new ValidationError(`Failed to setup IPC handlers: ${error instanceof Error ? error.message : String(error)}`, undefined, ERROR_CODES.IPC_HANDLER_FAILED, error);
  }
}

/**
 * IPC handlers for Claude Code SDK integration.
 *
 * This module handles all communication between the renderer process
 * and the Claude Code Agent SDK, including:
 * - Sending user messages to Claude
 * - Tool use approval/rejection
 * - Aborting ongoing requests
 * - Retrieving available slash commands
 *
 * @module ipc/claude
 */

import { ipcMain } from 'electron';

import { isEffortLevel } from '../../shared/effort';
import { IPC_CHANNELS, ActionResponse, AskUserQuestionResponse, PERMISSION_OPTION_VARIANTS, PermissionOptionVariant, PermissionScope, RewindScope, IMAGE_MEDIA_TYPES, type DiscussionSettings, type MessageImage } from '../../shared/types';
import { IpcError, ValidationError, AppError, ERROR_CODES } from '../errors';
import ClaudeCodeService from '../services/ClaudeCodeService';
import { validateString, validateObject, validateBoolean, formatErrorMessage, ensureService } from '../utils/ipc-helpers';
import logger from '../utils/logger';

/** A discussion's own settings, as a send carries them: every field there and known. */
function validateDiscussionSettings(settings: unknown): asserts settings is DiscussionSettings {
  validateObject(settings, 'Discussion settings');
  const { model, effortLevel, thinkingMode, sandboxed, editWithoutAsking, readAnywhere } = settings as Record<string, unknown>;
  validateString(model, 'Model', { allowEmpty: true });
  if (!isEffortLevel(effortLevel)) {
    throw new ValidationError(`Unknown effort level: ${String(effortLevel)}`, 'effortLevel', ERROR_CODES.VALIDATION_TYPE_MISMATCH);
  }
  if (thinkingMode !== 'auto' && thinkingMode !== 'disabled') {
    throw new ValidationError(`Unknown thinking mode: ${String(thinkingMode)}`, 'thinkingMode', ERROR_CODES.VALIDATION_TYPE_MISMATCH);
  }
  validateBoolean(sandboxed, 'Sandboxed');
  validateBoolean(editWithoutAsking, 'Edit without asking');
  validateBoolean(readAnywhere, 'Read anywhere without asking');
}

/**
 * Register IPC handlers for Claude Code operations.
 *
 * @param claudeService - The ClaudeCodeService instance to use for SDK operations
 */
/**
 * The attachments on a send, with anything malformed dropped.
 *
 * These come from the renderer, so the shape is checked rather than trusted —
 * an id reaches the filesystem when the bytes are read back, and a media type
 * reaches the API. Dropping a bad entry rather than refusing the whole send
 * keeps a mistyped attachment from costing the user their message.
 */
function validImages(images?: unknown): MessageImage[] | undefined {
  if (!Array.isArray(images) || images.length === 0) return undefined;

  const kept = images.filter((image): image is MessageImage => {
    if (typeof image !== 'object' || image === null) return false;
    const candidate = image as Partial<MessageImage>;
    return typeof candidate.id === 'string'
      && /^[A-Za-z0-9_-]+$/.test(candidate.id)
      && typeof candidate.mediaType === 'string'
      && (IMAGE_MEDIA_TYPES as readonly string[]).includes(candidate.mediaType);
  });

  if (kept.length !== images.length) {
    logger.warn('Dropped malformed image attachments from a send', {
      given: images.length, kept: kept.length,
    });
  }
  return kept.length > 0 ? kept : undefined;
}

export function setupClaudeIPC(claudeService: ClaudeCodeService): void {
  // Send message to Claude
  ipcMain.handle(IPC_CHANNELS.CLAUDE_SEND, async (_event, conversationId: string, message: string, workingDir: string, resumeSessionId: string | undefined, images: MessageImage[] | undefined, settings: DiscussionSettings) => {
    try {
      logger.debug('IPC: claude:send', {
        conversationId,
        messageLength: message?.length || 0,
        hasResumeSession: !!resumeSessionId,
        images: images?.length ?? 0,
      });

      // Validate service
      ensureService(claudeService, 'ClaudeCodeService');

      // Validate inputs
      validateString(conversationId, 'Conversation ID');
      validateString(message, 'Message', { allowEmpty: (images?.length ?? 0) > 0 });
      validateString(workingDir, 'Working directory');
      // The discussion's own settings, always given: nothing falls back to
      // another discussion's choices.
      validateDiscussionSettings(settings);

      // An empty message is normally refused, but a message that is only
      // images is a real thing to send: a screenshot with no question.
      // Resolves to the uuid the turn was sent under: its rewind target.
      return await claudeService.sendMessage(
        conversationId, message, workingDir, resumeSessionId, validImages(images), settings,
      );
    } catch (error) {
      logger.error('Failed to send message to Claude', { error, conversationId, messageLength: message?.length });
      throw new IpcError(formatErrorMessage('Failed to send message', error), IPC_CHANNELS.CLAUDE_SEND, ERROR_CODES.CLAUDE_SEND_FAILED, error);
    }
  });

  // Send a message into the running turn. Resolves to its uuid, or null when
  // no turn is running for it to join.
  ipcMain.handle(IPC_CHANNELS.CLAUDE_SEND_DURING_TURN, async (_event, conversationId: string, message: string, images?: MessageImage[]) => {
    try {
      ensureService(claudeService, 'ClaudeCodeService');
      validateString(conversationId, 'Conversation ID');
      validateString(message, 'Message', { allowEmpty: (images?.length ?? 0) > 0 });
      return await claudeService.sendDuringTurn(conversationId, message, validImages(images));
    } catch (error) {
      logger.error('Failed to send a message into the running turn', { error, conversationId, messageLength: message?.length });
      throw new IpcError(formatErrorMessage('Failed to send message', error), IPC_CHANNELS.CLAUDE_SEND_DURING_TURN, ERROR_CODES.CLAUDE_SEND_FAILED, error);
    }
  });

  // Take back a message sent into the running turn. Resolves to whether it
  // was taken back: false once Claude has read it.
  ipcMain.handle(IPC_CHANNELS.CLAUDE_CANCEL_DURING_TURN, async (_event, conversationId: string, uuid: string) => {
    try {
      ensureService(claudeService, 'ClaudeCodeService');
      validateString(conversationId, 'Conversation ID');
      validateString(uuid, 'Message ID');
      return await claudeService.cancelDuringTurn(conversationId, uuid);
    } catch (error) {
      logger.error('Failed to take back a message sent into the turn', { error, conversationId, uuid });
      throw new IpcError(formatErrorMessage('Failed to take the message back', error), IPC_CHANNELS.CLAUDE_CANCEL_DURING_TURN, ERROR_CODES.CLAUDE_SEND_FAILED, error);
    }
  });

  // Approve a pending action with optional parameters
  ipcMain.handle(
    IPC_CHANNELS.CLAUDE_APPROVE,
    async (
      _event,
      conversationId: string,
      actionId: string,
      updatedInput?: Record<string, unknown>,
      alwaysAllow?: boolean,
      chosenScope?: PermissionScope,
      chosenVariant?: PermissionOptionVariant
    ) => {
      try {
        logger.debug('IPC: claude:approve', { conversationId, actionId, alwaysAllow, chosenScope, chosenVariant });

        // Validate service
        ensureService(claudeService, 'ClaudeCodeService');

        // Validate inputs
        validateString(conversationId, 'Conversation ID');
        validateString(actionId, 'Action ID');

        if (updatedInput !== undefined) {
          validateObject(updatedInput, 'Updated input');
        }

        if (alwaysAllow !== undefined) {
          validateBoolean(alwaysAllow, 'alwaysAllow');
        }

        if (chosenScope !== undefined) {
          validateString(chosenScope, 'chosenScope');
        }

        if (chosenVariant !== undefined && !(PERMISSION_OPTION_VARIANTS as readonly unknown[]).includes(chosenVariant)) {
          throw new Error(`Invalid chosenVariant: ${String(chosenVariant)}`);
        }

        await claudeService.approveAction(conversationId, actionId, updatedInput, alwaysAllow, chosenScope, chosenVariant);
      } catch (error) {
        logger.error('Failed to approve action', { error, conversationId, actionId });
        throw new IpcError(formatErrorMessage('Failed to approve action', error), IPC_CHANNELS.CLAUDE_APPROVE, ERROR_CODES.IPC_HANDLER_FAILED, error);
      }
    }
  );

  // Reject a pending action with optional denial message
  ipcMain.handle(
    IPC_CHANNELS.CLAUDE_REJECT,
    async (_event, conversationId: string, actionId: string, message?: string) => {
      try {
        logger.debug('IPC: claude:reject', { conversationId, actionId, message });

        // Validate service
        ensureService(claudeService, 'ClaudeCodeService');

        // Validate inputs
        validateString(conversationId, 'Conversation ID');
        validateString(actionId, 'Action ID');

        if (message !== undefined && typeof message !== 'string') {
          throw new ValidationError('Invalid message type: must be a string', 'message', ERROR_CODES.VALIDATION_TYPE_MISMATCH);
        }

        await claudeService.rejectAction(conversationId, actionId, message);
      } catch (error) {
        logger.error('Failed to reject action', { error, conversationId, actionId });
        throw new IpcError(formatErrorMessage('Failed to reject action', error), IPC_CHANNELS.CLAUDE_REJECT, ERROR_CODES.IPC_HANDLER_FAILED, error);
      }
    }
  );

  // Deliver the user's answer (or cancellation) for a pending AskUserQuestion
  ipcMain.handle(
    IPC_CHANNELS.CLAUDE_USER_QUESTION_ANSWER,
    async (_event, response: AskUserQuestionResponse) => {
      try {
        logger.debug('IPC: claude:user-question-answer', {
          conversationId: response?.conversationId,
          actionId: response?.actionId,
          answerCount: response?.answers?.length ?? 0,
          cancelled: !!response?.cancelled,
        });

        ensureService(claudeService, 'ClaudeCodeService');
        validateObject(response, 'Response');

        if (typeof response.conversationId !== 'string' || !response.conversationId.trim()) {
          throw new ValidationError('Invalid conversation ID', 'conversationId', ERROR_CODES.VALIDATION_REQUIRED);
        }
        if (typeof response.actionId !== 'string' || !response.actionId.trim()) {
          throw new ValidationError('Invalid action ID', 'actionId', ERROR_CODES.VALIDATION_REQUIRED);
        }
        if (!Array.isArray(response.answers)) {
          throw new ValidationError('Invalid answers: must be an array', 'answers', ERROR_CODES.VALIDATION_TYPE_MISMATCH);
        }

        await claudeService.handleQuestionAnswer(response);
      } catch (error) {
        logger.error('Failed to handle question answer', { error });
        throw new IpcError(
          formatErrorMessage('Failed to handle question answer', error),
          IPC_CHANNELS.CLAUDE_USER_QUESTION_ANSWER,
          ERROR_CODES.IPC_HANDLER_FAILED,
          error,
        );
      }
    },
  );

  // Handle full action response (alternative to approve/reject)
  ipcMain.handle(
    IPC_CHANNELS.CLAUDE_ACTION_RESPONSE,
    async (_event, response: ActionResponse) => {
      try {
        logger.debug('IPC: claude:action-response', {
          conversationId: response?.conversationId,
          actionId: response?.actionId,
          approved: response?.approved,
        });

        // Validate service
        ensureService(claudeService, 'ClaudeCodeService');

        // Validate input
        validateObject(response, 'Response');

        if (typeof response.conversationId !== 'string' || !response.conversationId.trim()) {
          throw new ValidationError('Invalid conversation ID in response', 'conversationId', ERROR_CODES.VALIDATION_REQUIRED);
        }

        if (typeof response.actionId !== 'string' || !response.actionId.trim()) {
          throw new ValidationError('Invalid action ID in response', 'actionId', ERROR_CODES.VALIDATION_REQUIRED);
        }

        if (typeof response.approved !== 'boolean') {
          throw new ValidationError('Invalid approved status: must be a boolean', 'approved', ERROR_CODES.VALIDATION_TYPE_MISMATCH);
        }

        await claudeService.handleActionResponse(response.conversationId, response);
      } catch (error) {
        logger.error('Failed to handle action response', { error, response });
        throw new IpcError(formatErrorMessage('Failed to handle action response', error), IPC_CHANNELS.CLAUDE_ACTION_RESPONSE, ERROR_CODES.IPC_HANDLER_FAILED, error);
      }
    }
  );

  // Abort request for a specific conversation
  ipcMain.handle(IPC_CHANNELS.CLAUDE_ABORT, async (_event, conversationId: string) => {
    try {
      logger.debug('IPC: claude:abort', { conversationId });

      // Validate service
      ensureService(claudeService, 'ClaudeCodeService');

      // Validate input
      validateString(conversationId, 'Conversation ID');

      await claudeService.abort(conversationId);
    } catch (error) {
      logger.error('Failed to abort Claude request', { error, conversationId });
      throw new AppError(formatErrorMessage('Failed to abort request', error), ERROR_CODES.CLAUDE_ABORT_FAILED, error);
    }
  });

  // Stop a single background task, leaving the session running
  ipcMain.handle(
    IPC_CHANNELS.CLAUDE_STOP_TASK,
    async (_event, conversationId: string, taskId: string) => {
      try {
        logger.debug('IPC: claude:stop-task', { conversationId, taskId });

        ensureService(claudeService, 'ClaudeCodeService');
        validateString(conversationId, 'Conversation ID');
        validateString(taskId, 'Task ID');

        await claudeService.stopBackgroundTask(conversationId, taskId);
      } catch (error) {
        logger.error('Failed to stop background task', { error, conversationId, taskId });
        throw new Error(formatErrorMessage('Failed to stop task', error), { cause: error });
      }
    },
  );

  // Send a task running in the foreground to the background, by its call
  ipcMain.handle(
    IPC_CHANNELS.CLAUDE_BACKGROUND_TASK,
    async (_event, conversationId: string, toolUseId: string) => {
      try {
        logger.debug('IPC: claude:background-task', { conversationId, toolUseId });

        ensureService(claudeService, 'ClaudeCodeService');
        validateString(conversationId, 'Conversation ID');
        validateString(toolUseId, 'Tool use ID');

        await claudeService.backgroundTask(conversationId, toolUseId);
      } catch (error) {
        logger.error('Failed to send task to the background', { error, conversationId, toolUseId });
        throw new Error(formatErrorMessage('Failed to send the task to the background', error), { cause: error });
      }
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.CLAUDE_READ_TASK_OUTPUT,
    async (_event, conversationId: string, taskId: string, sdkSessionId: unknown, fromByte: unknown) => {
      try {
        ensureService(claudeService, 'ClaudeCodeService');
        validateString(conversationId, 'Conversation ID');
        validateString(taskId, 'Task ID');
        if (sdkSessionId !== undefined && sdkSessionId !== null) validateString(sdkSessionId, 'Session ID');
        const from = typeof fromByte === 'number' && Number.isInteger(fromByte) && fromByte >= 0 ? fromByte : 0;

        return await claudeService.readTaskOutput(
          conversationId,
          taskId,
          (sdkSessionId as string | null | undefined) ?? undefined,
          from,
        );
      } catch (error) {
        logger.error('Failed to read task output', { error, conversationId, taskId });
        throw new Error(formatErrorMessage('Failed to read task output', error), { cause: error });
      }
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.CLAUDE_GET_AGENT_TRANSCRIPT,
    async (_event, conversationId: string, agentId: string, sdkSessionId: unknown) => {
      try {
        ensureService(claudeService, 'ClaudeCodeService');
        validateString(conversationId, 'Conversation ID');
        validateString(agentId, 'Agent ID');
        if (sdkSessionId !== undefined && sdkSessionId !== null) validateString(sdkSessionId, 'Session ID');

        return await claudeService.getAgentTranscript(
          conversationId,
          agentId,
          (sdkSessionId as string | null | undefined) ?? undefined,
        );
      } catch (error) {
        logger.error('Failed to read agent transcript', { error, conversationId, agentId });
        throw new Error(formatErrorMessage('Failed to read agent transcript', error), { cause: error });
      }
    },
  );

  // Get available slash commands
  ipcMain.handle(IPC_CHANNELS.CLAUDE_GET_COMMANDS, async () => {
    try {
      logger.debug('IPC: claude:get-commands');

      // Validate service
      ensureService(claudeService, 'ClaudeCodeService');

      return await claudeService.getSlashCommands();
    } catch (error) {
      logger.error('Failed to get slash commands', { error });
      throw new IpcError(formatErrorMessage('Failed to get slash commands', error), IPC_CHANNELS.CLAUDE_GET_COMMANDS, ERROR_CODES.IPC_HANDLER_FAILED, error);
    }
  });

  // Subagents the session can delegate to.
  ipcMain.handle(IPC_CHANNELS.CLAUDE_GET_AGENTS, async () => {
    try {
      logger.debug('IPC: claude:get-agents');
      ensureService(claudeService, 'ClaudeCodeService');
      return await claudeService.getAgents();
    } catch (error) {
      logger.error('Failed to get agents', { error });
      throw new IpcError(
        formatErrorMessage('Failed to get agents', error),
        IPC_CHANNELS.CLAUDE_GET_AGENTS,
        ERROR_CODES.IPC_HANDLER_FAILED,
        error,
      );
    }
  });

  // What a rewind would restore, without restoring anything.
  ipcMain.handle(
    IPC_CHANNELS.CLAUDE_REWIND_PREVIEW,
    async (_event, conversationId: string, messageUuid: string) => {
      try {
        logger.debug('IPC: claude:rewind-preview', { conversationId, messageUuid });
        ensureService(claudeService, 'ClaudeCodeService');
        return await claudeService.previewRewind(conversationId, messageUuid);
      } catch (error) {
        logger.error('Failed to preview rewind', { error, conversationId, messageUuid });
        throw new IpcError(
          formatErrorMessage('Failed to preview rewind', error),
          IPC_CHANNELS.CLAUDE_REWIND_PREVIEW,
          ERROR_CODES.IPC_HANDLER_FAILED,
          error,
        );
      }
    },
  );

  // Perform a rewind.
  ipcMain.handle(
    IPC_CHANNELS.CLAUDE_REWIND_APPLY,
    async (_event, conversationId: string, messageUuid: string, scope: RewindScope, sdkSessionId?: string) => {
      try {
        logger.info('IPC: claude:rewind-apply', { conversationId, messageUuid, scope, hasSdkSessionId: !!sdkSessionId });
        ensureService(claudeService, 'ClaudeCodeService');
        if (sdkSessionId !== undefined && typeof sdkSessionId !== 'string') {
          throw new ValidationError('sdkSessionId must be a string', 'sdkSessionId', ERROR_CODES.VALIDATION_TYPE_MISMATCH);
        }
        return await claudeService.applyRewind(conversationId, messageUuid, scope, sdkSessionId);
      } catch (error) {
        logger.error('Failed to apply rewind', { error, conversationId, messageUuid, scope });
        throw new IpcError(
          formatErrorMessage('Failed to apply rewind', error),
          IPC_CHANNELS.CLAUDE_REWIND_APPLY,
          ERROR_CODES.IPC_HANDLER_FAILED,
          error,
        );
      }
    },
  );

  // Get available models from SDK
  ipcMain.handle(IPC_CHANNELS.CLAUDE_GET_MODELS, async () => {
    try {
      logger.debug('IPC: claude:get-models');

      // Validate service
      ensureService(claudeService, 'ClaudeCodeService');

      return await claudeService.getModels();
    } catch (error) {
      logger.error('Failed to get models', { error });
      throw new IpcError(formatErrorMessage('Failed to get models', error), IPC_CHANNELS.CLAUDE_GET_MODELS, ERROR_CODES.IPC_HANDLER_FAILED, error);
    }
  });

  // Get active query status
  ipcMain.handle(IPC_CHANNELS.CLAUDE_GET_ACTIVE_QUERIES, async () => {
    try {
      logger.debug('IPC: claude:get-active-queries');

      // Validate service
      ensureService(claudeService, 'ClaudeCodeService');

      return {
        count: claudeService.getActiveQueryCount(),
        maxCount: claudeService.getMaxConcurrentQueries(),
        processingCount: claudeService.getProcessingQueryCount(),
        activeConversationIds: claudeService.getActiveConversationIds(),
      };
    } catch (error) {
      logger.error('Failed to get active queries', { error });
      throw new IpcError(formatErrorMessage('Failed to get active queries', error), IPC_CHANNELS.CLAUDE_GET_ACTIVE_QUERIES, ERROR_CODES.IPC_HANDLER_FAILED, error);
    }
  });

  // Get session permissions for a conversation
  ipcMain.handle(IPC_CHANNELS.CLAUDE_GET_SESSION_PERMISSIONS, async (_event, conversationId: string) => {
    try {
      logger.debug('IPC: claude:get-session-permissions', { conversationId });
      ensureService(claudeService, 'ClaudeCodeService');
      validateString(conversationId, 'Conversation ID');
      return claudeService.getSessionPermissions(conversationId);
    } catch (error) {
      logger.error('Failed to get session permissions', { error, conversationId });
      throw new IpcError(formatErrorMessage('Failed to get session permissions', error), IPC_CHANNELS.CLAUDE_GET_SESSION_PERMISSIONS, ERROR_CODES.CLAUDE_PERMISSION_FAILED, error);
    }
  });

  // Revoke a session permission
  ipcMain.handle(IPC_CHANNELS.CLAUDE_REVOKE_SESSION_PERMISSION, async (_event, conversationId: string, permissionId: string) => {
    try {
      logger.debug('IPC: claude:revoke-session-permission', { conversationId, permissionId });
      ensureService(claudeService, 'ClaudeCodeService');
      validateString(conversationId, 'Conversation ID');
      validateString(permissionId, 'Permission ID');
      return await claudeService.revokeSessionPermission(conversationId, permissionId);
    } catch (error) {
      logger.error('Failed to revoke session permission', { error, conversationId, permissionId });
      throw new IpcError(formatErrorMessage('Failed to revoke session permission', error), IPC_CHANNELS.CLAUDE_REVOKE_SESSION_PERMISSION, ERROR_CODES.CLAUDE_PERMISSION_FAILED, error);
    }
  });

  // Edit without asking, or not, in a discussion's running session, now
  ipcMain.handle(IPC_CHANNELS.CLAUDE_SET_EDIT_WITHOUT_ASKING, async (_event, conversationId: string, on: boolean) => {
    try {
      ensureService(claudeService, 'ClaudeCodeService');
      validateString(conversationId, 'Conversation ID');
      validateBoolean(on, 'Edit without asking');
      await claudeService.setEditWithoutAsking(conversationId, on);
    } catch (error) {
      logger.error('Failed to change the edit mode', { error, conversationId, on });
      throw new IpcError(formatErrorMessage('Failed to change the edit mode', error), IPC_CHANNELS.CLAUDE_SET_EDIT_WITHOUT_ASKING, ERROR_CODES.CLAUDE_PERMISSION_FAILED, error);
    }
  });

  // Read anywhere without asking, or not, in a discussion's running session, now
  ipcMain.handle(IPC_CHANNELS.CLAUDE_SET_READ_ANYWHERE, async (_event, conversationId: string, on: boolean) => {
    try {
      ensureService(claudeService, 'ClaudeCodeService');
      validateString(conversationId, 'Conversation ID');
      validateBoolean(on, 'Read anywhere without asking');
      await claudeService.setReadAnywhere(conversationId, on);
    } catch (error) {
      logger.error('Failed to change reading anywhere', { error, conversationId, on });
      throw new IpcError(formatErrorMessage('Failed to change reading anywhere', error), IPC_CHANNELS.CLAUDE_SET_READ_ANYWHERE, ERROR_CODES.CLAUDE_PERMISSION_FAILED, error);
    }
  });

  ipcMain.handle(IPC_CHANNELS.CLAUDE_APPLY_PERMISSIONS_NOW, async (_event, conversationId: string) => {
    try {
      ensureService(claudeService, 'ClaudeCodeService');
      validateString(conversationId, 'Conversation ID');
      claudeService.applyPermissionsNow(conversationId);
    } catch (error) {
      logger.error('Failed to apply the permissions change', { error, conversationId });
      throw new IpcError(formatErrorMessage('Failed to apply the permissions change', error), IPC_CHANNELS.CLAUDE_APPLY_PERMISSIONS_NOW, ERROR_CODES.CLAUDE_PERMISSION_FAILED, error);
    }
  });

  ipcMain.handle(IPC_CHANNELS.CLAUDE_DISCUSSION_SETTINGS_CHANGED, async (_event, conversationId: string, settings: unknown) => {
    try {
      ensureService(claudeService, 'ClaudeCodeService');
      validateString(conversationId, 'Conversation ID');
      validateDiscussionSettings(settings);
      return await claudeService.discussionSettingsChanged(conversationId, settings);
    } catch (error) {
      logger.error('Failed to apply the discussion settings to its session', { error, conversationId });
      throw new IpcError(formatErrorMessage('Failed to apply the discussion settings', error), IPC_CHANNELS.CLAUDE_DISCUSSION_SETTINGS_CHANGED, ERROR_CODES.CLAUDE_PERMISSION_FAILED, error);
    }
  });

  // Clear all session permissions for a conversation
  ipcMain.handle(IPC_CHANNELS.CLAUDE_CLEAR_SESSION_PERMISSIONS, async (_event, conversationId: string) => {
    try {
      logger.debug('IPC: claude:clear-session-permissions', { conversationId });
      ensureService(claudeService, 'ClaudeCodeService');
      validateString(conversationId, 'Conversation ID');
      await claudeService.clearSessionPermissions(conversationId);
    } catch (error) {
      logger.error('Failed to clear session permissions', { error, conversationId });
      throw new IpcError(formatErrorMessage('Failed to clear session permissions', error), IPC_CHANNELS.CLAUDE_CLEAR_SESSION_PERMISSIONS, ERROR_CODES.CLAUDE_PERMISSION_FAILED, error);
    }
  });

  // Seed the main-process cache from persisted per-conversation permissions
  ipcMain.handle(
    IPC_CHANNELS.CLAUDE_SEED_SESSION_PERMISSIONS,
    async (_event, conversationId: string, entries: unknown) => {
      try {
        logger.debug('IPC: claude:seed-session-permissions', {
          conversationId,
          count: Array.isArray(entries) ? entries.length : 0,
        });
        ensureService(claudeService, 'ClaudeCodeService');
        validateString(conversationId, 'Conversation ID');
        if (!Array.isArray(entries)) {
          throw new Error('Entries must be an array');
        }
        await claudeService.seedSessionPermissions(conversationId, entries);
      } catch (error) {
        logger.error('Failed to seed session permissions', { error, conversationId });
        throw new IpcError(
          formatErrorMessage('Failed to seed session permissions', error),
          IPC_CHANNELS.CLAUDE_SEED_SESSION_PERMISSIONS,
          ERROR_CODES.CLAUDE_PERMISSION_FAILED,
          error,
        );
      }
    },
  );

  logger.info('Claude IPC handlers registered');
}

/**
 * Comprehensive tests for Claude IPC handlers.
 *
 * Tests cover:
 * - CLAUDE_SEND handler validation and error handling
 * - CLAUDE_APPROVE handler with parameter validation
 * - CLAUDE_REJECT handler
 * - CLAUDE_ABORT handler
 * - CLAUDE_ACTION_RESPONSE handler
 * - CLAUDE_GET_COMMANDS handler
 * - Input validation for all handlers
 * - Error propagation
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Use vi.hoisted to ensure mocks are available before vi.mock is called
const { mockIpcMainHandle, mockIpcMain } = vi.hoisted(() => {
  const mockIpcMainHandle = vi.fn();
  return {
    mockIpcMainHandle,
    mockIpcMain: {
      handle: mockIpcMainHandle,
      on: vi.fn(),
      removeHandler: vi.fn(),
      removeAllListeners: vi.fn(),
    },
  };
});

vi.mock('electron', () => ({
  ipcMain: mockIpcMain,
}));

vi.mock('../../utils/logger', () => ({
  default: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

const mockClaudeService = {
  sendMessage: vi.fn(),
  setReadAnywhere: vi.fn(),
  approveAction: vi.fn(),
  rejectAction: vi.fn(),
  abort: vi.fn(),
  backgroundTask: vi.fn(),
  handleActionResponse: vi.fn(),
  getSlashCommands: vi.fn(),
  getModels: vi.fn(),
  getActiveQueryCount: vi.fn(),
  getProcessingQueryCount: vi.fn(),
  getMaxConcurrentQueries: vi.fn(),
  getActiveConversationIds: vi.fn(),
};

// Import after mocks
import { type DiscussionSettings, IPC_CHANNELS } from '../../../shared/types';
import { IpcError, AppError } from '../../errors';
import { setupClaudeIPC } from '../claude';

// Test conversation ID used across tests
const TEST_CONV_ID = 'test-conv-123';
/** The discussion's own model, effort and thinking, which every send now says. */
const SETTINGS: DiscussionSettings = { model: 'claude-haiku-4-5-20251001', effortLevel: 'low', thinkingMode: 'disabled', sandboxed: true, editWithoutAsking: false, readAnywhere: false };

describe('Claude IPC handlers', () => {
  let handlers: Map<string, (...args: unknown[]) => unknown>;

  beforeEach(() => {
    vi.clearAllMocks();
    handlers = new Map();

    // Capture registered handlers
    mockIpcMainHandle.mockImplementation((channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler);
    });

    // Default mock implementations
    mockClaudeService.sendMessage.mockResolvedValue(undefined);
    mockClaudeService.approveAction.mockResolvedValue(undefined);
    mockClaudeService.rejectAction.mockResolvedValue(undefined);
    mockClaudeService.abort.mockResolvedValue(undefined);
    mockClaudeService.handleActionResponse.mockReturnValue(undefined);
    mockClaudeService.getSlashCommands.mockReturnValue([]);
    mockClaudeService.getModels.mockResolvedValue([]);
    mockClaudeService.getActiveQueryCount.mockReturnValue(0);
    mockClaudeService.getProcessingQueryCount.mockReturnValue(0);
    mockClaudeService.getMaxConcurrentQueries.mockReturnValue(5);
    mockClaudeService.getActiveConversationIds.mockReturnValue([]);

    // Register handlers
    setupClaudeIPC(mockClaudeService as any);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  // ===========================================================================
  // Handler Registration
  // ===========================================================================
  describe('handler registration', () => {
    it('should register all Claude handlers', () => {
      expect(handlers.has(IPC_CHANNELS.CLAUDE_SEND)).toBe(true);
      expect(handlers.has(IPC_CHANNELS.CLAUDE_APPROVE)).toBe(true);
      expect(handlers.has(IPC_CHANNELS.CLAUDE_REJECT)).toBe(true);
      expect(handlers.has(IPC_CHANNELS.CLAUDE_ABORT)).toBe(true);
      expect(handlers.has(IPC_CHANNELS.CLAUDE_ACTION_RESPONSE)).toBe(true);
      expect(handlers.has(IPC_CHANNELS.CLAUDE_GET_COMMANDS)).toBe(true);
      expect(handlers.has(IPC_CHANNELS.CLAUDE_GET_MODELS)).toBe(true);
      expect(handlers.has(IPC_CHANNELS.CLAUDE_GET_ACTIVE_QUERIES)).toBe(true);
    });
  });

  // ===========================================================================
  // CLAUDE_SEND
  // ===========================================================================
  describe('CLAUDE_SEND handler', () => {
    let handler: (...args: unknown[]) => unknown;

    beforeEach(() => {
      handler = handlers.get(IPC_CHANNELS.CLAUDE_SEND)!;
    });

    it('should call sendMessage with correct parameters', async () => {
      await handler({}, TEST_CONV_ID, 'Hello Claude', '/home/user/project', undefined, undefined, SETTINGS);

      expect(mockClaudeService.sendMessage).toHaveBeenCalledWith(
        TEST_CONV_ID,
        'Hello Claude',
        '/home/user/project',
        undefined, // resumeSessionId is optional
        undefined, // images, likewise
        SETTINGS,
      );
    });

    it("passes the discussion's own settings, '' as the model for Claude Code's default", async () => {
      const unpinned = { ...SETTINGS, model: '' };
      await handler({}, TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, unpinned);

      expect(mockClaudeService.sendMessage).toHaveBeenCalledWith(TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, unpinned);
    });

    it('refuses a send that does not say its settings — another discussion\'s must not stand in', async () => {
      await expect(handler({}, TEST_CONV_ID, 'Hello', '/home/user')).rejects.toThrow(IpcError);
      // A bare model, as the send said before, is not enough either.
      await expect(handler({}, TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, 'claude-haiku-4-5')).rejects.toThrow(IpcError);
      expect(mockClaudeService.sendMessage).not.toHaveBeenCalled();
    });

    it('refuses settings with an unknown effort or thinking mode', async () => {
      await expect(handler({}, TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, { ...SETTINGS, effortLevel: 'extreme' }))
        .rejects.toThrow(IpcError);
      await expect(handler({}, TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, { ...SETTINGS, thinkingMode: 'always' }))
        .rejects.toThrow(IpcError);
      await expect(handler({}, TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, { ...SETTINGS, model: undefined }))
        .rejects.toThrow(IpcError);
      expect(mockClaudeService.sendMessage).not.toHaveBeenCalled();
    });

    it('refuses settings that do not say whether the discussion is sandboxed', async () => {
      await expect(handler({}, TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, { ...SETTINGS, sandboxed: undefined }))
        .rejects.toThrow(IpcError);
      await expect(handler({}, TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, { ...SETTINGS, sandboxed: 'no' }))
        .rejects.toThrow(IpcError);
      expect(mockClaudeService.sendMessage).not.toHaveBeenCalled();
    });

    it('refuses settings that do not say whether the discussion reads anywhere without asking', async () => {
      await expect(handler({}, TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, { ...SETTINGS, readAnywhere: undefined }))
        .rejects.toThrow(IpcError);
      await expect(handler({}, TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, { ...SETTINGS, readAnywhere: 'no' }))
        .rejects.toThrow(IpcError);
      expect(mockClaudeService.sendMessage).not.toHaveBeenCalled();
    });

    it('should throw when conversationId is not a string', async () => {
      await expect(handler({}, 123, 'Hello', '/home/user')).rejects.toThrow(IpcError);
    });

    it('should throw when conversationId is empty', async () => {
      await expect(handler({}, '', 'Hello', '/home/user')).rejects.toThrow(IpcError);
    });

    it('should throw when message is not a string', async () => {
      await expect(handler({}, TEST_CONV_ID, 123, '/home/user')).rejects.toThrow(IpcError);
    });

    it('should throw when message is empty', async () => {
      await expect(handler({}, TEST_CONV_ID, '', '/home/user')).rejects.toThrow(IpcError);
    });

    it('should throw when message is only whitespace', async () => {
      await expect(handler({}, TEST_CONV_ID, '   ', '/home/user')).rejects.toThrow(IpcError);
    });

    it('should throw when workingDir is not a string', async () => {
      await expect(handler({}, TEST_CONV_ID, 'Hello', null)).rejects.toThrow(IpcError);
    });

    it('should throw when workingDir is empty', async () => {
      await expect(handler({}, TEST_CONV_ID, 'Hello', '')).rejects.toThrow(IpcError);
    });

    it('should throw when service is not initialized', async () => {
      handlers.clear();
      setupClaudeIPC(null as any);
      const nullHandler = handlers.get(IPC_CHANNELS.CLAUDE_SEND)!;

      await expect(nullHandler({}, TEST_CONV_ID, 'Hello', '/home')).rejects.toThrow(IpcError);
    });

    it('should propagate service errors', async () => {
      mockClaudeService.sendMessage.mockRejectedValue(new Error('SDK error'));

      await expect(handler({}, TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, SETTINGS)).rejects.toThrow(IpcError);
      expect(mockClaudeService.sendMessage).toHaveBeenCalled();
    });

    it('should handle very long messages', async () => {
      const longMessage = 'x'.repeat(10000);
      await handler({}, TEST_CONV_ID, longMessage, '/home/user', undefined, undefined, SETTINGS);

      expect(mockClaudeService.sendMessage).toHaveBeenCalledWith(TEST_CONV_ID, longMessage, '/home/user', undefined, undefined, SETTINGS);
    });

    it('should handle special characters in message', async () => {
      const specialMessage = 'Hello\n\t"quotes" <tags> & symbols™';
      await handler({}, TEST_CONV_ID, specialMessage, '/home/user', undefined, undefined, SETTINGS);

      expect(mockClaudeService.sendMessage).toHaveBeenCalledWith(TEST_CONV_ID, specialMessage, '/home/user', undefined, undefined, SETTINGS);
    });

    it('passes image attachments through to the service', async () => {
      const images = [{ id: 'img_1', mediaType: 'image/png', byteSize: 10, origin: 'user' }];

      await handler({}, TEST_CONV_ID, 'what is this?', '/home/user', undefined, images, SETTINGS);

      expect(mockClaudeService.sendMessage).toHaveBeenCalledWith(
        TEST_CONV_ID, 'what is this?', '/home/user', undefined, images, SETTINGS,
      );
    });

    it('sends a message that is only images', async () => {
      // A screenshot with no question is a real thing to send. Empty text is
      // normally refused, and refusing it here would make an attachment
      // useless on its own.
      const images = [{ id: 'img_1', mediaType: 'image/png', byteSize: 10, origin: 'user' }];

      await handler({}, TEST_CONV_ID, '', '/home/user', undefined, images, SETTINGS);

      expect(mockClaudeService.sendMessage).toHaveBeenCalledWith(
        TEST_CONV_ID, '', '/home/user', undefined, images, SETTINGS,
      );
    });

    it('still refuses an empty message with nothing attached', async () => {
      await expect(handler({}, TEST_CONV_ID, '   ', '/home/user')).rejects.toThrow();
      expect(mockClaudeService.sendMessage).not.toHaveBeenCalled();
    });

    it('drops attachments whose shape is wrong rather than losing the message', async () => {
      // These come from the renderer: an id reaches the filesystem when the
      // bytes are read back, and a media type reaches the API.
      await handler({}, TEST_CONV_ID, 'look', '/home/user', undefined, [
        { id: '../../etc/passwd', mediaType: 'image/png', byteSize: 1, origin: 'user' },
        { id: 'img_ok', mediaType: 'image/svg+xml', byteSize: 1, origin: 'user' },
        { id: 'img_ok', mediaType: 'image/png', byteSize: 1, origin: 'user' },
        null,
        'not an object',
      ], SETTINGS);

      expect(mockClaudeService.sendMessage).toHaveBeenCalledWith(
        TEST_CONV_ID, 'look', '/home/user', undefined,
        [{ id: 'img_ok', mediaType: 'image/png', byteSize: 1, origin: 'user' }],
        SETTINGS,
      );
    });

    it('treats a send with no usable attachment as a send with none', async () => {
      await handler({}, TEST_CONV_ID, 'look', '/home/user', undefined, [
        { id: 'bad id!', mediaType: 'image/png', byteSize: 1, origin: 'user' },
      ], SETTINGS);

      expect(mockClaudeService.sendMessage).toHaveBeenCalledWith(
        TEST_CONV_ID, 'look', '/home/user', undefined, undefined, SETTINGS,
      );
    });

    it('should pass resumeSessionId when provided', async () => {
      const sessionId = 'session-abc-123';
      await handler({}, TEST_CONV_ID, 'Hello', '/home/user', sessionId, undefined, SETTINGS);

      expect(mockClaudeService.sendMessage).toHaveBeenCalledWith(TEST_CONV_ID, 'Hello', '/home/user', sessionId, undefined, SETTINGS);
    });
  });

  // ===========================================================================
  // CLAUDE_APPROVE
  // ===========================================================================
  describe('CLAUDE_SET_READ_ANYWHERE handler', () => {
    const handler = () => handlers.get(IPC_CHANNELS.CLAUDE_SET_READ_ANYWHERE)!;

    it("switches the discussion's running session", async () => {
      mockClaudeService.setReadAnywhere.mockResolvedValue(undefined);
      await handler()({}, TEST_CONV_ID, true);
      await handler()({}, TEST_CONV_ID, false);
      expect(mockClaudeService.setReadAnywhere.mock.calls).toEqual([[TEST_CONV_ID, true], [TEST_CONV_ID, false]]);
    });

    it('refuses anything but on or off, and a missing discussion', async () => {
      await expect(handler()({}, TEST_CONV_ID, 'yes')).rejects.toThrow(IpcError);
      await expect(handler()({}, '', true)).rejects.toThrow(IpcError);
      expect(mockClaudeService.setReadAnywhere).not.toHaveBeenCalled();
    });
  });

  describe('CLAUDE_APPROVE handler', () => {
    let handler: (...args: unknown[]) => unknown;

    beforeEach(() => {
      handler = handlers.get(IPC_CHANNELS.CLAUDE_APPROVE)!;
    });

    it('should call approveAction with conversationId and actionId only', async () => {
      await handler({}, TEST_CONV_ID, 'action_123');

      expect(mockClaudeService.approveAction).toHaveBeenCalledWith(
        TEST_CONV_ID,
        'action_123',
        undefined,
        undefined,
        undefined,
        undefined
      );
    });

    it('should call approveAction with updatedInput', async () => {
      const updatedInput = { command: 'ls -la' };
      await handler({}, TEST_CONV_ID, 'action_123', updatedInput);

      expect(mockClaudeService.approveAction).toHaveBeenCalledWith(
        TEST_CONV_ID,
        'action_123',
        updatedInput,
        undefined,
        undefined,
        undefined
      );
    });

    it('should call approveAction with alwaysAllow', async () => {
      await handler({}, TEST_CONV_ID, 'action_123', undefined, true);

      expect(mockClaudeService.approveAction).toHaveBeenCalledWith(
        TEST_CONV_ID,
        'action_123',
        undefined,
        true,
        undefined,
        undefined
      );
    });

    it('should call approveAction with all parameters', async () => {
      const updatedInput = { file_path: '/new/path' };
      await handler({}, TEST_CONV_ID, 'action_123', updatedInput, true);

      expect(mockClaudeService.approveAction).toHaveBeenCalledWith(
        TEST_CONV_ID,
        'action_123',
        updatedInput,
        true,
        undefined,
        undefined
      );
    });

    it('passes on which of a scope\'s options was chosen, and refuses an unknown one', async () => {
      await handler({}, TEST_CONV_ID, 'action_123', undefined, true, 'project', 'narrow');

      expect(mockClaudeService.approveAction).toHaveBeenCalledWith(
        TEST_CONV_ID,
        'action_123',
        undefined,
        true,
        'project',
        'narrow'
      );
      await handler({}, TEST_CONV_ID, 'action_123', undefined, true, 'session', 'all-network');
      expect(mockClaudeService.approveAction).toHaveBeenLastCalledWith(TEST_CONV_ID, 'action_123', undefined, true, 'session', 'all-network');
      await expect(handler({}, TEST_CONV_ID, 'action_123', undefined, true, 'project', 'everything')).rejects.toThrow(IpcError);
    });

    it('should throw when conversationId is not a string', async () => {
      await expect(handler({}, 123, 'action_123')).rejects.toThrow(IpcError);
    });

    it('should throw when conversationId is empty', async () => {
      await expect(handler({}, '', 'action_123')).rejects.toThrow(IpcError);
    });

    it('should throw when actionId is not a string', async () => {
      await expect(handler({}, TEST_CONV_ID, 123)).rejects.toThrow(IpcError);
    });

    it('should throw when actionId is empty', async () => {
      await expect(handler({}, TEST_CONV_ID, '')).rejects.toThrow(IpcError);
    });

    it('should throw when updatedInput is not an object', async () => {
      await expect(handler({}, TEST_CONV_ID, 'action_123', 'not-an-object')).rejects.toThrow(IpcError);
    });

    it('should throw when alwaysAllow is not a boolean', async () => {
      await expect(handler({}, TEST_CONV_ID, 'action_123', undefined, 'true')).rejects.toThrow(IpcError);
    });

    it('should allow null updatedInput', async () => {
      // undefined is allowed, but explicit null might be passed
      await handler({}, TEST_CONV_ID, 'action_123', undefined, false);

      expect(mockClaudeService.approveAction).toHaveBeenCalled();
    });
  });

  // ===========================================================================
  // CLAUDE_REJECT
  // ===========================================================================
  describe('CLAUDE_REJECT handler', () => {
    let handler: (...args: unknown[]) => unknown;

    beforeEach(() => {
      handler = handlers.get(IPC_CHANNELS.CLAUDE_REJECT)!;
    });

    it('should call rejectAction with conversationId and actionId only', async () => {
      await handler({}, TEST_CONV_ID, 'action_456');

      expect(mockClaudeService.rejectAction).toHaveBeenCalledWith(TEST_CONV_ID, 'action_456', undefined);
    });

    it('should call rejectAction with message', async () => {
      await handler({}, TEST_CONV_ID, 'action_456', 'Too dangerous');

      expect(mockClaudeService.rejectAction).toHaveBeenCalledWith(TEST_CONV_ID, 'action_456', 'Too dangerous');
    });

    it('should throw when conversationId is not a string', async () => {
      await expect(handler({}, 123, 'action_456')).rejects.toThrow(IpcError);
    });

    it('should throw when conversationId is empty', async () => {
      await expect(handler({}, '', 'action_456')).rejects.toThrow(IpcError);
    });

    it('should throw when actionId is not a string', async () => {
      await expect(handler({}, TEST_CONV_ID, null)).rejects.toThrow(IpcError);
    });

    it('should throw when actionId is empty', async () => {
      await expect(handler({}, TEST_CONV_ID, '')).rejects.toThrow(IpcError);
    });

    it('should throw when message is not a string (if provided)', async () => {
      // ValidationError is caught and wrapped in IpcError by the handler
      await expect(handler({}, TEST_CONV_ID, 'action_456', 123)).rejects.toThrow(IpcError);
    });

    it('should allow empty message string', async () => {
      await handler({}, TEST_CONV_ID, 'action_456', '');

      expect(mockClaudeService.rejectAction).toHaveBeenCalledWith(TEST_CONV_ID, 'action_456', '');
    });
  });

  // ===========================================================================
  // CLAUDE_ACTION_RESPONSE
  // ===========================================================================
  describe('CLAUDE_ACTION_RESPONSE handler', () => {
    let handler: (...args: unknown[]) => unknown;

    beforeEach(() => {
      handler = handlers.get(IPC_CHANNELS.CLAUDE_ACTION_RESPONSE)!;
    });

    it('should call handleActionResponse with valid response', async () => {
      const response = {
        conversationId: TEST_CONV_ID,
        actionId: 'action_789',
        approved: true,
      };
      await handler({}, response);

      expect(mockClaudeService.handleActionResponse).toHaveBeenCalledWith(TEST_CONV_ID, response);
    });

    it('should handle rejection response', async () => {
      const response = {
        conversationId: TEST_CONV_ID,
        actionId: 'action_789',
        approved: false,
        denyMessage: 'Not allowed',
      };
      await handler({}, response);

      expect(mockClaudeService.handleActionResponse).toHaveBeenCalledWith(TEST_CONV_ID, response);
    });

    it('should handle response with updatedInput', async () => {
      const response = {
        conversationId: TEST_CONV_ID,
        actionId: 'action_789',
        approved: true,
        updatedInput: { command: 'safer command' },
      };
      await handler({}, response);

      expect(mockClaudeService.handleActionResponse).toHaveBeenCalledWith(TEST_CONV_ID, response);
    });

    it('should throw when response is not an object', async () => {
      await expect(handler({}, 'not-an-object')).rejects.toThrow(IpcError);
    });

    it('should throw when response is null', async () => {
      await expect(handler({}, null)).rejects.toThrow(IpcError);
    });

    it('should throw when conversationId is missing', async () => {
      await expect(handler({}, { actionId: 'action_789', approved: true })).rejects.toThrow(IpcError);
    });

    it('should throw when conversationId is empty', async () => {
      await expect(handler({}, { conversationId: '', actionId: 'action_789', approved: true })).rejects.toThrow(IpcError);
    });

    it('should throw when actionId is missing', async () => {
      // ValidationError is caught and wrapped in IpcError by the handler
      await expect(handler({}, { conversationId: TEST_CONV_ID, approved: true })).rejects.toThrow(IpcError);
    });

    it('should throw when actionId is empty', async () => {
      // ValidationError is caught and wrapped in IpcError by the handler
      await expect(handler({}, { conversationId: TEST_CONV_ID, actionId: '', approved: true })).rejects.toThrow(IpcError);
    });

    it('should throw when actionId is not a string', async () => {
      // ValidationError is caught and wrapped in IpcError by the handler
      await expect(handler({}, { conversationId: TEST_CONV_ID, actionId: 123, approved: true })).rejects.toThrow(IpcError);
    });

    it('should throw when approved is missing', async () => {
      // ValidationError is caught and wrapped in IpcError by the handler
      await expect(handler({}, { conversationId: TEST_CONV_ID, actionId: 'action_789' })).rejects.toThrow(IpcError);
    });

    it('should throw when approved is not a boolean', async () => {
      // ValidationError is caught and wrapped in IpcError by the handler
      await expect(handler({}, { conversationId: TEST_CONV_ID, actionId: 'action_789', approved: 'yes' })).rejects.toThrow(IpcError);
    });
  });

  // ===========================================================================
  // CLAUDE_ABORT
  // ===========================================================================
  describe('CLAUDE_ABORT handler', () => {
    let handler: (...args: unknown[]) => unknown;

    beforeEach(() => {
      handler = handlers.get(IPC_CHANNELS.CLAUDE_ABORT)!;
    });

    it('should call abort with conversationId', async () => {
      await handler({}, TEST_CONV_ID);

      expect(mockClaudeService.abort).toHaveBeenCalledWith(TEST_CONV_ID);
    });

    it('should throw when conversationId is not a string', async () => {
      await expect(handler({}, 123)).rejects.toThrow(AppError);
    });

    it('should throw when conversationId is empty', async () => {
      await expect(handler({}, '')).rejects.toThrow(AppError);
    });

    it('should throw when service is not initialized', async () => {
      handlers.clear();
      setupClaudeIPC(null as any);
      const nullHandler = handlers.get(IPC_CHANNELS.CLAUDE_ABORT)!;

      // IpcError is caught and wrapped in AppError by the handler's catch block
      await expect(nullHandler({}, TEST_CONV_ID)).rejects.toThrow(AppError);
    });

    it('should propagate abort errors', async () => {
      mockClaudeService.abort.mockRejectedValue(new Error('Abort failed'));

      await expect(handler({}, TEST_CONV_ID)).rejects.toThrow();
    });
  });

  // ===========================================================================
  // CLAUDE_BACKGROUND_TASK
  // ===========================================================================
  describe('CLAUDE_BACKGROUND_TASK handler', () => {
    let handler: (...args: unknown[]) => unknown;

    beforeEach(() => {
      mockClaudeService.backgroundTask.mockResolvedValue(undefined);
      handler = handlers.get(IPC_CHANNELS.CLAUDE_BACKGROUND_TASK)!;
    });

    it("sends the task of the call it names to the background", async () => {
      await handler({}, TEST_CONV_ID, 'toolu_wait');

      expect(mockClaudeService.backgroundTask).toHaveBeenCalledWith(TEST_CONV_ID, 'toolu_wait');
    });

    it.each([
      ['no conversation', '', 'toolu_wait'],
      ['no call', TEST_CONV_ID, ''],
      ['a call that is not an id', TEST_CONV_ID, 42],
    ])('refuses %s, asking nothing', async (_case, conversationId, toolUseId) => {
      await expect(handler({}, conversationId, toolUseId)).rejects.toThrow();
      expect(mockClaudeService.backgroundTask).not.toHaveBeenCalled();
    });

    it("passes on why the service could not, for the details to show", async () => {
      mockClaudeService.backgroundTask.mockRejectedValue(new Error('The task is no longer running in the foreground'));

      await expect(handler({}, TEST_CONV_ID, 'toolu_wait')).rejects.toThrow('The task is no longer running in the foreground');
    });
  });

  // ===========================================================================
  // CLAUDE_GET_COMMANDS
  // ===========================================================================
  describe('CLAUDE_GET_COMMANDS handler', () => {
    let handler: (...args: unknown[]) => unknown;

    beforeEach(() => {
      handler = handlers.get(IPC_CHANNELS.CLAUDE_GET_COMMANDS)!;
    });

    it('should return slash commands', async () => {
      const commands = [
        { name: '/help', description: 'Get help', argumentHint: '' },
        { name: '/clear', description: 'Clear history', argumentHint: '' },
      ];
      mockClaudeService.getSlashCommands.mockReturnValue(commands);

      const result = await handler({});

      expect(result).toEqual(commands);
    });

    it('should return empty array when no commands', async () => {
      mockClaudeService.getSlashCommands.mockReturnValue([]);

      const result = await handler({});

      expect(result).toEqual([]);
    });

    it('should throw when service is not initialized', async () => {
      handlers.clear();
      setupClaudeIPC(null as any);
      const nullHandler = handlers.get(IPC_CHANNELS.CLAUDE_GET_COMMANDS)!;

      await expect(nullHandler({})).rejects.toThrow(IpcError);
    });
  });

  // ===========================================================================
  // CLAUDE_GET_MODELS
  // ===========================================================================
  describe('CLAUDE_GET_MODELS handler', () => {
    let handler: (...args: unknown[]) => unknown;

    beforeEach(() => {
      handler = handlers.get(IPC_CHANNELS.CLAUDE_GET_MODELS)!;
    });

    it('should return models', async () => {
      const models = [
        { id: 'claude-3-opus', name: 'Claude 3 Opus' },
        { id: 'claude-3-sonnet', name: 'Claude 3 Sonnet' },
      ];
      mockClaudeService.getModels.mockResolvedValue(models);

      const result = await handler({});

      expect(result).toEqual(models);
    });

    it('should return empty array when no models', async () => {
      mockClaudeService.getModels.mockResolvedValue([]);

      const result = await handler({});

      expect(result).toEqual([]);
    });

    it('should throw when service is not initialized', async () => {
      handlers.clear();
      setupClaudeIPC(null as any);
      const nullHandler = handlers.get(IPC_CHANNELS.CLAUDE_GET_MODELS)!;

      await expect(nullHandler({})).rejects.toThrow(IpcError);
    });
  });

  // ===========================================================================
  // CLAUDE_GET_ACTIVE_QUERIES
  // ===========================================================================
  describe('CLAUDE_GET_ACTIVE_QUERIES handler', () => {
    let handler: (...args: unknown[]) => unknown;

    beforeEach(() => {
      handler = handlers.get(IPC_CHANNELS.CLAUDE_GET_ACTIVE_QUERIES)!;
    });

    it('should return active query status', async () => {
      mockClaudeService.getActiveQueryCount.mockReturnValue(2);
      mockClaudeService.getProcessingQueryCount.mockReturnValue(1);
      mockClaudeService.getMaxConcurrentQueries.mockReturnValue(5);
      mockClaudeService.getActiveConversationIds.mockReturnValue(['conv1', 'conv2']);

      const result = await handler({});

      expect(result).toEqual({
        count: 2,
        maxCount: 5,
        processingCount: 1,
        activeConversationIds: ['conv1', 'conv2'],
      });
    });

    it('should return zero counts when no active queries', async () => {
      mockClaudeService.getActiveQueryCount.mockReturnValue(0);
      mockClaudeService.getProcessingQueryCount.mockReturnValue(0);
      mockClaudeService.getMaxConcurrentQueries.mockReturnValue(5);
      mockClaudeService.getActiveConversationIds.mockReturnValue([]);

      const result = await handler({});

      expect(result).toEqual({
        count: 0,
        maxCount: 5,
        processingCount: 0,
        activeConversationIds: [],
      });
    });

    it('should throw when service is not initialized', async () => {
      handlers.clear();
      setupClaudeIPC(null as any);
      const nullHandler = handlers.get(IPC_CHANNELS.CLAUDE_GET_ACTIVE_QUERIES)!;

      await expect(nullHandler({})).rejects.toThrow(IpcError);
    });
  });

  // ===========================================================================
  // Error Message Formatting
  // ===========================================================================
  describe('error handling', () => {
    it('should include original error message in IpcError', async () => {
      const handler = handlers.get(IPC_CHANNELS.CLAUDE_SEND)!;
      mockClaudeService.sendMessage.mockRejectedValue(new Error('Network timeout'));

      try {
        await handler({}, TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, SETTINGS);
        expect.fail('Should have thrown');
      } catch (error) {
        expect(error).toBeInstanceOf(IpcError);
        expect((error as IpcError).message).toContain('Network timeout');
      }
    });

    it('should include channel name in IpcError', async () => {
      const handler = handlers.get(IPC_CHANNELS.CLAUDE_SEND)!;

      try {
        await handler({}, TEST_CONV_ID, null, '/home');
        expect.fail('Should have thrown');
      } catch (error) {
        expect(error).toBeInstanceOf(IpcError);
        expect((error as IpcError).channel).toBe(IPC_CHANNELS.CLAUDE_SEND);
      }
    });
  });
});

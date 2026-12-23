/**
 * Comprehensive tests for ClaudeCodeService.
 *
 * Uses real ConfigService with mocked external boundaries:
 * - electron safeStorage (OS keychain)
 * - electron-store (filesystem persistence)
 * - electron dialog (UI prompts)
 * - fs (filesystem operations)
 * - @anthropic-ai/claude-agent-sdk (SDK query)
 *
 * Tests cover:
 * - Message sending with SDK integration
 * - Tool permission handling (canUseTool callback)
 * - Action approval and rejection flows
 * - Streaming message handling
 * - Abort functionality
 * - Authentication validation
 * - Error handling and recovery
 * - Slash commands caching
 * - Multi-conversation support
 */

import * as fs from 'fs';
// Not mocked: the CLI's transcript files are read through node:fs, from a
// real folder laid out as the CLI lays it out.
import * as realFs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from 'vitest';

// Use vi.hoisted to ensure mocks are available before vi.mock is called
const { mockQuery, mockGetSubagentMessages, mockSend, mockSafeStorage, mockDialog, mockStoreData, mockNotificationService } = vi.hoisted(() => {
  const storeData: Record<string, unknown> = {};

  return {
    mockQuery: vi.fn(),
    mockGetSubagentMessages: vi.fn(),
    mockSend: vi.fn(),
    mockSafeStorage: {
      isEncryptionAvailable: vi.fn(() => true),
      encryptString: vi.fn((value: string) => Buffer.from(`encrypted:${value}`)),
      decryptString: vi.fn((buffer: Buffer) => {
        const str = buffer.toString();
        if (str.startsWith('encrypted:')) return str.slice('encrypted:'.length);
        throw new Error('decryption failed');
      }),
    },
    mockDialog: {
      showMessageBox: vi.fn(),
    },
    mockStoreData: storeData,
    mockNotificationService: {
      showPermissionRequest: vi.fn(), showAsk: vi.fn(),
      showNetworkRequest: vi.fn(),
      closeNetworkRequest: vi.fn(),
      showTurnEnded: vi.fn(),
      showTaskEnded: vi.fn(),
      showError: vi.fn(),
    },
  };
});

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn(), on: vi.fn(), removeHandler: vi.fn(), removeAllListeners: vi.fn() },
  BrowserWindow: vi.fn(),
  safeStorage: mockSafeStorage,
  dialog: mockDialog,
}));

vi.mock('electron-store', () => ({
  default: class MockStore {
    private data: Record<string, unknown>;
    constructor(opts?: { defaults?: Record<string, unknown> }) {
      Object.assign(mockStoreData, opts?.defaults || {});
      this.data = mockStoreData;
    }
    get(key: string, defaultValue?: unknown) {
      return key in this.data ? this.data[key] : defaultValue;
    }
    set(key: string, value: unknown) { this.data[key] = value; }
    delete(key: string) { delete this.data[key]; }
    clear() { for (const k of Object.keys(this.data)) delete this.data[k]; }
    get store() { return { ...this.data }; }
  },
}));

// Mock the SDK
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: mockQuery,
  getSubagentMessages: mockGetSubagentMessages,
}));

// Mock resourcePaths (uses electron's app which isn't available in tests)
vi.mock('../../utils/resourcePaths', () => ({
  ClaudeCliPaths: {
    findBundledCli: vi.fn(() => null),
  },
  WindowsPaths: {
    hasBundledGitBash: vi.fn(() => false),
    getBashExe: vi.fn(() => ''),
    buildEnhancedPath: vi.fn(() => ''),
  },
}));

// Mock logger
vi.mock('../../utils/logger', () => ({
  default: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
  setLogLevel: vi.fn(),
}));

/** Every project folder is there, unless a test says one is not (project-folder). Set again before each test. */
const { folderThere } = vi.hoisted(() => ({ folderThere: async () => ({ isDirectory: () => true }) }));

// Mock fs (used by handleAuthInvalidated for credentials file cleanup).
vi.mock('fs', () => ({
  existsSync: vi.fn(() => false),
  unlinkSync: vi.fn(),
  mkdirSync: vi.fn(),
  writeFileSync: vi.fn(),
  promises: { stat: vi.fn(folderThere) },
}));

/** What fs says of a folder that is not there. */
const ENOENT = Object.assign(new Error("ENOENT: no such file or directory, stat 'I:\\stand_alone'"), { code: 'ENOENT' });
/** What the app says of it (project-folder). */
const MISSING_FOLDER_NOTICE = 'The project folder I:\\stand_alone cannot be found. If it is on a drive or share that is not connected, connect it; if it was moved, open it from where it is now.';

// The app's own folders: Electron's app is not there in tests.
vi.mock('../../utils/paths', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/paths')>()),
  getUserDataPath: () => '/user-data',
}));

// Mock ipc-helpers
vi.mock('../../utils/ipc-helpers', () => ({
  createSender: vi.fn(() => mockSend),
}));

// Import after mocks
import { SESSION_GONE_NOTICE } from '../../../shared/conversation-list';
import { familyKeyOf, isSameModel, modelVersionRank } from '../../../shared/model-id';
import { type DiscussionSettings, type EffortLevel, IPC_CHANNELS } from '../../../shared/types';
import { useInstalledSandboxTools } from '../../../test-setup/sandbox-tools';
import { createMockBrowserWindow } from '../../__tests__/setup';
import ClaudeCodeService, { RESUME_FAILED_NOTICE } from '../ClaudeCodeService';
import ConfigService from '../ConfigService';
import { DENIED_MESSAGE } from '../claude/PermissionManager';
import agentSentMessageFixture from '../claude/__tests__/fixtures/agent-sent-message.jsonl?raw';
import { cliTempRoot } from '../claude/task-output';

import { openSession, type OpenSession } from './support/sdk-session';

// Test conversation ID for multi-conversation tests
const TEST_CONV_ID = 'test-conv-123';

describe('ClaudeCodeService', () => {
  let service: ClaudeCodeService;
  let configService: ConfigService;
  let mockWindow: ReturnType<typeof createMockBrowserWindow>;
  useInstalledSandboxTools();

  beforeEach(async () => {
    vi.clearAllMocks();
    // A folder one test said was not there stays its own, even one the test did not start in.
    vi.mocked(fs.promises.stat).mockReset().mockImplementation(folderThere as never);
    // Clear store data between tests
    for (const k of Object.keys(mockStoreData)) delete mockStoreData[k];

    mockWindow = createMockBrowserWindow();
    const getMainWindow = vi.fn().mockReturnValue(mockWindow);

    // Real ConfigService with mocked electron-store and safeStorage
    configService = new ConfigService();
    await configService.ensureInitialized();

    // Default state: authenticated with OAuth token
    await configService.setOAuthToken('sk-ant-oat01-test-token-that-is-long-enough-to-pass-validation-check');

    service = new ClaudeCodeService(configService, getMainWindow as any, mockNotificationService as any);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  // ===========================================================================
  // Constructor and Initialization
  // ===========================================================================
  describe('constructor', () => {
    it('should initialize with config service and window getter', () => {
      expect(service).toBeDefined();
    });

    it('should create sender using provided window getter', async () => {
      const { createSender } = vi.mocked(await import('../../utils/ipc-helpers'));
      expect(createSender).toHaveBeenCalled();
    });
  });

  // ===========================================================================
  // hasAuth
  // ===========================================================================
  describe('hasAuth', () => {
    it('should delegate to config service', async () => {
      const result = await service.hasAuth();

      expect(result).toBe(true);
    });

    it('should return false when not authenticated', async () => {
      await configService.logout();

      const result = await service.hasAuth();

      expect(result).toBe(false);
    });
  });

  // ===========================================================================
  // sendMessage - Authentication
  // ===========================================================================
  describe('sendMessage - authentication', () => {
    it('should emit error when not authenticated', async () => {
      await configService.logout();

      await service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user/project');

      expect(mockSend).toHaveBeenCalledWith(
        IPC_CHANNELS.CLAUDE_ERROR,
        TEST_CONV_ID,
        expect.stringContaining('Not authenticated')
      );
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('sends with a stored token whatever its format: Claude decides whether it is valid', async () => {
      const token = 'sk-ant-oat02-' + 'N'.repeat(95);
      await configService.setOAuthToken(token);
      mockQuery.mockReturnValue(createMockQueryIterator([]));

      await service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user');

      expect(mockSend).not.toHaveBeenCalledWith(IPC_CHANNELS.CLAUDE_ERROR, TEST_CONV_ID, expect.anything());
      expect(mockQuery.mock.calls[0]![0].options.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(token);
    });

    it('should validate API key format', async () => {
      await configService.setOAuthToken('');
      await configService.setApiKey('invalid-key');

      await service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user');

      expect(mockSend).toHaveBeenCalledWith(
        IPC_CHANNELS.CLAUDE_ERROR,
        TEST_CONV_ID,
        expect.stringContaining('Invalid API key')
      );
    });

    it('should accept valid API key', async () => {
      await configService.setOAuthToken('');
      await configService.setApiKey('sk-ant-api03-test-key-that-is-long-enough-to-pass');

      const mockIterator = createMockQueryIterator([]);
      mockQuery.mockReturnValue(mockIterator);

      await service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user');

      expect(mockQuery).toHaveBeenCalled();
    });
  });

  // ===========================================================================
  // sendMessage - SDK Integration
  // ===========================================================================
  describe('sendMessage - SDK integration', () => {
    beforeEach(async () => {
      await configService.setOAuthToken(
        'sk-ant-oat01-valid-token-that-is-long-enough-to-pass-validation-requirements'
      );
    });

    it('should call SDK query with correct parameters', async () => {
      const mockIterator = createMockQueryIterator([]);
      mockQuery.mockReturnValue(mockIterator);

      await service.sendMessage(TEST_CONV_ID, 'Hello Claude', '/home/user/project');

      expect(mockQuery).toHaveBeenCalledWith(
        expect.objectContaining({
          prompt: expect.objectContaining({
            [Symbol.asyncIterator]: expect.any(Function),
          }),
          options: expect.objectContaining({
            cwd: '/home/user/project',
            abortController: expect.any(AbortController),
            canUseTool: expect.any(Function),
            includePartialMessages: true,
          }),
        })
      );
    });

    it('asks for the task-list tools the CLI no longer offers by default', async () => {
      // The todo panel is built from TaskCreate/TaskUpdate calls, and those
      // tools left the CLI's base set: measured at 32 tools including them on
      // 2.1.220, and 28 without them on 2.1.280, which this app bundles.
      // Naming them in allowedTools is what adds them back.
      mockQuery.mockReturnValue(createMockQueryIterator([]));

      await service.sendMessage(TEST_CONV_ID, 'Hello Claude', '/home/user/project');

      const allowed = mockQuery.mock.calls[0][0].options.allowedTools as string[];
      expect(allowed).toEqual(
        expect.arrayContaining(['TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet']),
      );
    });

    it('does not auto-approve file-reading tools by the same route', async () => {
      // Grep and Glob are missing from the base set too and restorable the
      // same way, but a bare allowedTools entry auto-approves the tool before
      // canUseTool is consulted — the SDK warns about it. Reinstating file
      // access by a route that bypasses the permission prompt is a separate
      // decision, and this asserts it has not been made by accident.
      mockQuery.mockReturnValue(createMockQueryIterator([]));

      await service.sendMessage(TEST_CONV_ID, 'Hello Claude', '/home/user/project');

      const allowed = mockQuery.mock.calls[0][0].options.allowedTools as string[];
      expect(allowed).not.toContain('Grep');
      expect(allowed).not.toContain('Glob');
      expect(allowed).not.toContain('Bash');
    });

    it('extends the tool set rather than replacing it', async () => {
      // `tools` would replace the base set — the same list passed there left
      // the session with 14 tools and no Bash or Read. The permission
      // callback must also still be installed.
      mockQuery.mockReturnValue(createMockQueryIterator([]));

      await service.sendMessage(TEST_CONV_ID, 'Hello Claude', '/home/user/project');

      const options = mockQuery.mock.calls[0][0].options;
      expect(options.tools).toBeUndefined();
      expect(options.canUseTool).toEqual(expect.any(Function));
    });

    it("gives the CLI a temp root this app knows, so a running command's output can be found", async () => {
      // No message names a running command's output file; with the root known
      // it is found by its ids. Created first: the CLI refuses a root it
      // cannot verify as a directory.
      mockQuery.mockReturnValue(createMockQueryIterator([]));

      await service.sendMessage(TEST_CONV_ID, 'Hello Claude', '/home/user/project');

      const root = cliTempRoot();
      expect(mockQuery.mock.calls[0][0].options.env.CLAUDE_CODE_TMPDIR).toBe(root);
      expect(vi.mocked(fs.mkdirSync)).toHaveBeenCalledWith(root, { recursive: true, mode: 0o700 });
    });

    it('declares the per-task stop affordance, so Stop spares background tasks', async () => {
      // The CLI fails closed on absence: without this declaration an
      // interrupt kills running background tasks and agents, which made Stop
      // an all-or-nothing control. The whole of "Stop stops the turn only"
      // rests on this one option being passed, and nothing else in the app
      // would show its absence — so it is asserted directly.
      mockQuery.mockReturnValue(createMockQueryIterator([]));

      await service.sendMessage(TEST_CONV_ID, 'Hello Claude', '/home/user/project');

      expect(mockQuery).toHaveBeenCalledWith(
        expect.objectContaining({
          options: expect.objectContaining({ perTaskStopAffordance: true }),
        })
      );
    });

    it('stamps a uuid on the user message, which is the turn s join key', async () => {
      // The CLI echoes this on the result that ends THIS turn, which is how a
      // result is known to be ours rather than a background agent's. Without
      // it the only signal is the origin heuristic.
      let pushed: Record<string, unknown> | null = null;
      mockQuery.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
        // Read the first message the service pushes into the input channel.
        void (async () => {
          for await (const message of prompt) {
            pushed = message as Record<string, unknown>;
            break;
          }
        })();
        return createMockQueryIterator([]);
      });

      await service.sendMessage(TEST_CONV_ID, 'Hello Claude', '/home/user/project');
      await new Promise((resolve) => setImmediate(resolve));

      expect(pushed).not.toBeNull();
      expect(typeof pushed!.uuid).toBe('string');
      expect(pushed!.uuid as string).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
      );
    });

    it('gives two conversations different join keys', async () => {
      // Two conversations run as two sessions, so a result on one stream must
      // never be able to match the other's send. Verified against the real
      // CLI with two concurrent sessions; pinned here so it stays true.
      const pushedBy: Record<string, string> = {};
      mockQuery.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
        void (async () => {
          for await (const message of prompt) {
            const m = message as { uuid?: string; message?: { content?: string } };
            if (m.uuid && m.message?.content) pushedBy[m.message.content] = m.uuid;
            break;
          }
        })();
        return createMockQueryIterator([]);
      });

      await service.sendMessage('conv-one', 'first', '/home/user/project');
      await service.sendMessage('conv-two', 'second', '/home/user/project');
      await new Promise((resolve) => setImmediate(resolve));

      expect(pushedBy.first).toBeDefined();
      expect(pushedBy.second).toBeDefined();
      expect(pushedBy.first).not.toBe(pushedBy.second);
    });

    it('returns the uuid each turn was pushed under: its rewind target', async () => {
      // The CLI files a turn's file checkpoint under the uuid it was sent
      // with, and never echoes it back (no --replay-user-messages), so the
      // send is the only place the renderer can learn it. Measured against
      // the real CLI (2.1.280): rewindFiles(<that uuid>) finds a checkpoint;
      // any other uuid gets "No file checkpoint found for this message." —
      // the error a rewind showed while the app labelled turns with uuids of
      // messages the CLI had sent it, not ones it filed checkpoints under.
      const pushed: string[] = [];
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      mockQuery.mockImplementation(({ prompt }: { prompt: AsyncIterable<{ uuid: string }> }) => {
        void (async () => {
          for await (const message of prompt) pushed.push(message.uuid);
        })();
        return {
          ...createMockQueryIterator([]),
          [Symbol.asyncIterator]: async function* () {
            yield { type: 'system', subtype: 'init', session_id: 'sess-rewind', slash_commands: [] };
            await held;
          },
        };
      });

      const first = await service.sendMessage(TEST_CONV_ID, 'first', '/home/user/project');
      await new Promise((resolve) => setTimeout(resolve, 20));
      const second = await service.sendMessage(TEST_CONV_ID, 'second', '/home/user/project');
      await new Promise((resolve) => setImmediate(resolve));

      expect(mockQuery).toHaveBeenCalledTimes(1);
      expect(pushed).toHaveLength(2);
      expect(first).toBe(pushed[0]);
      expect(second).toBe(pushed[1]);
      release();
    });

    it('returns no rewind target for a slash command, which gets no checkpoint', async () => {
      // Measured against the real CLI (2.1.280): /cost and /compact are sent
      // and answered, but rewindFiles(<their uuid>) finds no checkpoint — the
      // CLI takes one only for a turn that queries the model.
      let pushed: string | null = null;
      mockQuery.mockImplementation(({ prompt }: { prompt: AsyncIterable<{ uuid: string }> }) => {
        void (async () => {
          for await (const message of prompt) {
            pushed = message.uuid;
            break;
          }
        })();
        return createMockQueryIterator([]);
      });

      const target = await service.sendMessage(TEST_CONV_ID, '/cost', '/home/user/project');
      await new Promise((resolve) => setImmediate(resolve));

      expect(pushed).not.toBeNull();
      expect(target).toBeNull();
    });

    it('declares it on an open-input session, which is what the SDK requires', async () => {
      // The declaration only has an effect on an interactive stream-json
      // session. Were the prompt ever changed to a plain string, the option
      // would be accepted and quietly do nothing.
      mockQuery.mockReturnValue(createMockQueryIterator([]));

      await service.sendMessage(TEST_CONV_ID, 'Hello Claude', '/home/user/project');

      const call = mockQuery.mock.calls[0][0];
      expect(call.options.perTaskStopAffordance).toBe(true);
      expect(typeof call.prompt[Symbol.asyncIterator]).toBe('function');
    });

    // The turn MUST end from the renderer's point of view. The spinner is only
    // cleared by CLAUDE_DONE, so any realistic message sequence that fails to
    // produce one leaves it spinning forever with no way back.
    // Measured against CLI 2.1.280: a message pushed during a command is
    // lifecycle 'queued' at once, 'started' when the command returns, and the
    // turn's one result lists both messages' uuids.
    describe('sending into the running turn', () => {
      /**
       * A session whose stream is scripted per step, reading what is pushed
       * into it. `query` adds methods to the query object.
       */
      function scriptedSession(
        script: (pushed: { uuid: string; text: string }[]) => AsyncGenerator<unknown>,
        query: Record<string, unknown> = {},
      ) {
        const pushed: { uuid: string; text: string }[] = [];
        mockQuery.mockImplementation(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
          void (async () => {
            for await (const message of prompt) {
              const m = message as { uuid: string; message: { content: string } };
              pushed.push({ uuid: m.uuid, text: m.message.content });
            }
          })();
          return { ...createMockQueryIterator([]), ...query, [Symbol.asyncIterator]: () => script(pushed) };
        });
        return pushed;
      }

      // Measured on CLI 2.1.280: taken back while still queued, the message
      // is lifecycle 'cancelled' — before cancelAsyncMessage resolves true —
      // and the turn's result lists only the first message.
      it('takes a message back before Claude reads it, and the turn still ends', async () => {
        const gates: (() => void)[] = [];
        const gate = () => new Promise<void>((resolve) => { gates.push(resolve); });
        let cancelledSeen = false;
        const cancelAsyncMessage = vi.fn(async () => {
          gates[1]();
          await vi.waitFor(() => expect(cancelledSeen).toBe(true));
          return true;
        });
        scriptedSession(async function* (seen) {
          yield { type: 'system', subtype: 'init', slash_commands: [], model: 'claude-3', session_id: 'sess-1' };
          await gate();
          await gate();
          yield { type: 'command_lifecycle', command_uuid: seen[1].uuid, state: 'cancelled' };
          cancelledSeen = true;
          await gate();
          yield { type: 'result', subtype: 'success', num_turns: 1, duration_ms: 10, user_message_uuid: seen[0].uuid, user_message_uuids: [seen[0].uuid] };
          await gate();
        }, { cancelAsyncMessage });

        await service.sendMessage(TEST_CONV_ID, 'Build the app', '/home/user');
        await vi.waitFor(() => expect(gates).toHaveLength(1));
        const uuid = await service.sendDuringTurn(TEST_CONV_ID, 'Also run the tests');
        gates[0]();
        await vi.waitFor(() => expect(gates).toHaveLength(2));

        expect(await service.cancelDuringTurn(TEST_CONV_ID, uuid!)).toBe(true);
        expect(cancelAsyncMessage).toHaveBeenCalledWith(uuid);
        // Taken back by the user: not a message to hand back to the queue.
        expect(sent(IPC_CHANNELS.CLAUDE_PROMPT_DELIVERY)).toEqual([]);

        await vi.waitFor(() => expect(gates).toHaveLength(3));
        gates[2]();
        await vi.waitFor(() => expect(gates).toHaveLength(4));
        expect(sent(IPC_CHANNELS.CLAUDE_DONE)).toHaveLength(1);
        expect(service.getProcessingQueryCount()).toBe(0);
        gates[3]();
      });

      it('says when it is too late to take back: Claude has it, and it is delivered', async () => {
        const gates: (() => void)[] = [];
        const gate = () => new Promise<void>((resolve) => { gates.push(resolve); });
        scriptedSession(async function* (seen) {
          yield { type: 'system', subtype: 'init', slash_commands: [], model: 'claude-3', session_id: 'sess-1' };
          await gate();
          yield { type: 'command_lifecycle', command_uuid: seen[1].uuid, state: 'started' };
          await gate();
        }, { cancelAsyncMessage: vi.fn(async () => false) });

        await service.sendMessage(TEST_CONV_ID, 'Build the app', '/home/user');
        await vi.waitFor(() => expect(gates).toHaveLength(1));
        const uuid = await service.sendDuringTurn(TEST_CONV_ID, 'Also run the tests');

        expect(await service.cancelDuringTurn(TEST_CONV_ID, uuid!)).toBe(false);
        gates[0]();
        await vi.waitFor(() => {
          expect(sent(IPC_CHANNELS.CLAUDE_PROMPT_DELIVERY)).toEqual([
            [IPC_CHANNELS.CLAUDE_PROMPT_DELIVERY, TEST_CONV_ID, uuid, 'started'],
          ]);
        });
        gates[1]();
      });

      const sent = (channel: string) => mockSend.mock.calls.filter((call) => call[0] === channel);

      it('pushes it into the live session, and the turn ends on the result that answers both', async () => {
        const gates: (() => void)[] = [];
        const gate = () => new Promise<void>((resolve) => { gates.push(resolve); });
        const pushed = scriptedSession(async function* (seen) {
          yield { type: 'system', subtype: 'init', slash_commands: [], model: 'claude-3', session_id: 'sess-1' };
          await gate();
          yield { type: 'command_lifecycle', command_uuid: seen[1].uuid, state: 'queued' };
          yield { type: 'command_lifecycle', command_uuid: seen[1].uuid, state: 'started' };
          yield {
            type: 'result', subtype: 'success', num_turns: 1, duration_ms: 10,
            user_message_uuid: seen[0].uuid, user_message_uuids: [seen[0].uuid, seen[1].uuid],
          };
          await gate();
        });

        await service.sendMessage(TEST_CONV_ID, 'Build the app', '/home/user');
        await vi.waitFor(() => expect(gates).toHaveLength(1));

        const uuid = await service.sendDuringTurn(TEST_CONV_ID, 'Also run the tests');

        await vi.waitFor(() => expect(pushed).toHaveLength(2));
        expect(pushed[1]).toEqual({ uuid, text: 'Also run the tests' });
        gates[0]();
        await vi.waitFor(() => expect(gates).toHaveLength(2));
        expect(sent(IPC_CHANNELS.CLAUDE_PROMPT_DELIVERY)).toEqual([
          [IPC_CHANNELS.CLAUDE_PROMPT_DELIVERY, TEST_CONV_ID, uuid, 'started'],
        ]);
        expect(sent(IPC_CHANNELS.CLAUDE_DONE)).toHaveLength(1);
        expect(service.getProcessingQueryCount()).toBe(0);
        gates[1]();
      });

      it('stays busy when the first turn ends without it, until the turn that answers it does', async () => {
        const gates: (() => void)[] = [];
        const gate = () => new Promise<void>((resolve) => { gates.push(resolve); });
        scriptedSession(async function* (seen) {
          yield { type: 'system', subtype: 'init', slash_commands: [], model: 'claude-3', session_id: 'sess-1' };
          await gate();
          yield { type: 'result', subtype: 'success', num_turns: 1, duration_ms: 10, user_message_uuid: seen[0].uuid };
          await gate();
          yield { type: 'command_lifecycle', command_uuid: seen[1].uuid, state: 'started' };
          yield { type: 'result', subtype: 'success', num_turns: 1, duration_ms: 10, user_message_uuid: seen[1].uuid };
          await gate();
        });

        await service.sendMessage(TEST_CONV_ID, 'Build the app', '/home/user');
        await vi.waitFor(() => expect(gates).toHaveLength(1));
        await service.sendDuringTurn(TEST_CONV_ID, 'Also run the tests');

        gates[0]();
        await vi.waitFor(() => expect(gates).toHaveLength(2));
        expect(sent(IPC_CHANNELS.CLAUDE_DONE)).toHaveLength(0);
        expect(service.getProcessingQueryCount()).toBe(1);

        gates[1]();
        await vi.waitFor(() => expect(gates).toHaveLength(3));
        expect(sent(IPC_CHANNELS.CLAUDE_DONE)).toHaveLength(1);
        gates[2]();
      });

      it('does not reset the running turn\'s message handling', async () => {
        const gates: (() => void)[] = [];
        const gate = () => new Promise<void>((resolve) => { gates.push(resolve); });
        scriptedSession(async function* () {
          yield { type: 'system', subtype: 'init', slash_commands: [], model: 'claude-3', session_id: 'sess-1' };
          await gate();
        });
        const { SDKMessageHandler } = await import('../claude/SDKMessageHandler');
        const reset = vi.spyOn(SDKMessageHandler.prototype, 'reset');

        await service.sendMessage(TEST_CONV_ID, 'Build the app', '/home/user');
        await vi.waitFor(() => expect(gates).toHaveLength(1));
        const before = reset.mock.calls.length;
        await service.sendDuringTurn(TEST_CONV_ID, 'Also run the tests');

        expect(reset.mock.calls.length).toBe(before);
        reset.mockRestore();
        gates[0]();
      });

      it('sends nothing, and says so, when no turn is running', async () => {
        expect(await service.sendDuringTurn(TEST_CONV_ID, 'hello')).toBeNull();

        mockQuery.mockReturnValue(createMockQueryIterator([
          { type: 'system', subtype: 'init', slash_commands: [], model: 'claude-3', session_id: 'sess-1' },
          { type: 'result', subtype: 'success', origin: { kind: 'human' }, num_turns: 1, duration_ms: 10 },
        ]));
        await service.sendMessage(TEST_CONV_ID, 'Build the app', '/home/user');
        await vi.waitFor(() => expect(sent(IPC_CHANNELS.CLAUDE_DONE)).toHaveLength(1));

        expect(await service.sendDuringTurn(TEST_CONV_ID, 'too late')).toBeNull();
      });

      it('says a message Claude never read will not be, when the session ends first', async () => {
        const gates: (() => void)[] = [];
        const gate = () => new Promise<void>((resolve) => { gates.push(resolve); });
        scriptedSession(async function* () {
          yield { type: 'system', subtype: 'init', slash_commands: [], model: 'claude-3', session_id: 'sess-1' };
          await gate();
          // The stream ends: the subprocess is gone.
        });

        await service.sendMessage(TEST_CONV_ID, 'Build the app', '/home/user');
        await vi.waitFor(() => expect(gates).toHaveLength(1));
        const uuid = await service.sendDuringTurn(TEST_CONV_ID, 'Also run the tests');
        gates[0]();

        await vi.waitFor(() => {
          expect(sent(IPC_CHANNELS.CLAUDE_PROMPT_DELIVERY)).toEqual([
            [IPC_CHANNELS.CLAUDE_PROMPT_DELIVERY, TEST_CONV_ID, uuid, 'cancelled'],
          ]);
        });
      });
    });

    describe('turn completion across realistic message sequences', () => {
      it('emits done when the result carries an explicit human origin', async () => {
        mockQuery.mockReturnValue(createMockQueryIterator([
          { type: 'result', subtype: 'success', origin: { kind: 'human' }, num_turns: 1, duration_ms: 10 },
        ]));

        await service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user');

        await vi.waitFor(() => {
          expect(mockSend).toHaveBeenCalledWith(IPC_CHANNELS.CLAUDE_DONE, TEST_CONV_ID);
        });
      });

      // A background agent finishing mid-turn emits its own result. That one
      // must not end the turn — but the user's own result, arriving after it,
      // still must.
      it('emits done for the user result even after a background result', async () => {
        mockQuery.mockReturnValue(createMockQueryIterator([
          { type: 'result', subtype: 'success', origin: { kind: 'task-notification' }, num_turns: 1, duration_ms: 10 },
          { type: 'result', subtype: 'success', origin: { kind: 'human' }, num_turns: 1, duration_ms: 10 },
        ]));

        await service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user');

        await vi.waitFor(() => {
          expect(mockSend).toHaveBeenCalledWith(IPC_CHANNELS.CLAUDE_DONE, TEST_CONV_ID);
        });
      });

      // The failure this whole investigation is about: if the ONLY result the
      // turn produces is background-origin, nothing ends the turn and the
      // spinner never stops. The session_state_changed idle backstop has to
      // catch it.
      it('emits done when the only result is background-origin and the session goes idle', async () => {
        mockQuery.mockReturnValue(createMockQueryIterator([
          { type: 'result', subtype: 'success', origin: { kind: 'task-notification' }, num_turns: 1, duration_ms: 10 },
          { type: 'system', subtype: 'session_state_changed', state: 'idle' },
        ]));

        await service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user');

        await vi.waitFor(() => {
          expect(mockSend).toHaveBeenCalledWith(IPC_CHANNELS.CLAUDE_DONE, TEST_CONV_ID);
        });
      });

      it('asks the CLI to report turns starting and ending', async () => {
        mockQuery.mockReturnValue(createMockQueryIterator([]));

        await service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user');

        expect(mockQuery.mock.calls[0][0].options.env.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS).toBe('1');
      });

      // Measured against the real CLI (2.1.280): a background command
      // finishing after the turn ended starts a turn of the CLI's own —
      // running, its output, a task-notification result, idle. It streamed
      // and ran tools with the conversation shown as not busy.
      // From a user's log (2026-11-12 11:49-12:50): the user's turn ends on its
      // result, and the CLI goes straight on to a turn of its own answering a
      // background task — never idle, so never `running` again. That turn
      // streamed with the conversation shown as not busy and no Stop.
      it('marks the conversation busy for a turn the CLI goes on to without going idle', async () => {
        const sends = () => mockSend.mock.calls.map((call) => call[0]);
        mockQuery.mockReturnValue(createMockQueryIterator([
          { type: 'system', subtype: 'session_state_changed', state: 'running' },
          { type: 'result', subtype: 'success', origin: { kind: 'human' }, num_turns: 1, duration_ms: 10 },
          // No idle, no running: straight into the CLI's own turn.
          { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'The build finished.' } }, parent_tool_use_id: null },
          { type: 'assistant', message: { content: [{ type: 'text', text: 'The build finished.' }] }, parent_tool_use_id: null },
          { type: 'result', subtype: 'success', origin: { kind: 'task-notification' }, num_turns: 1, duration_ms: 10 },
          { type: 'system', subtype: 'session_state_changed', state: 'idle' },
        ]));

        await service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user');

        await vi.waitFor(() => {
          expect(sends().filter((c) => c === IPC_CHANNELS.CLAUDE_DONE)).toHaveLength(2);
        });
        const firstDone = sends().indexOf(IPC_CHANNELS.CLAUDE_DONE);
        const started = sends().indexOf(IPC_CHANNELS.CLAUDE_TURN_STARTED);
        const output = sends().lastIndexOf(IPC_CHANNELS.CLAUDE_CHUNK);
        // Announced after the user's turn ended, and before its text is shown.
        expect(started).toBeGreaterThan(firstDone);
        expect(output).toBeGreaterThan(firstDone);
        expect(started).toBeLessThan(output);
        const runningSets = mockSend.mock.calls
          .slice(started, sends().lastIndexOf(IPC_CHANNELS.CLAUDE_DONE))
          .filter((call) => call[0] === IPC_CHANNELS.CLAUDE_ACTIVE_QUERIES)
          .map((call) => call[4]);
        expect(runningSets).toContainEqual([TEST_CONV_ID]);
        expect(service.getProcessingQueryCount()).toBe(0);
      });

      it("does not mark the conversation busy for a background agent's output while it is idle", async () => {
        const sends = () => mockSend.mock.calls.map((call) => call[0]);
        mockQuery.mockReturnValue(createMockQueryIterator([
          { type: 'system', subtype: 'session_state_changed', state: 'running' },
          { type: 'result', subtype: 'success', origin: { kind: 'human' }, num_turns: 1, duration_ms: 10 },
          { type: 'system', subtype: 'session_state_changed', state: 'idle' },
          { type: 'assistant', message: { content: [{ type: 'text', text: 'agent at work' }] }, parent_tool_use_id: 'toolu_agent' },
          { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'more' } }, parent_tool_use_id: 'toolu_agent' },
        ]));

        await service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user');

        await vi.waitFor(() => {
          expect(sends()).toContain(IPC_CHANNELS.CLAUDE_DONE);
        });
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(sends()).not.toContain(IPC_CHANNELS.CLAUDE_TURN_STARTED);
        expect(service.getProcessingQueryCount()).toBe(0);
      });

      it('marks the conversation busy for a turn the CLI starts by itself, and ends it on its result', async () => {
        const sends = () => mockSend.mock.calls.map((call) => call[0]);
        mockQuery.mockReturnValue(createMockQueryIterator([
          { type: 'system', subtype: 'session_state_changed', state: 'running' },
          { type: 'result', subtype: 'success', origin: { kind: 'human' }, num_turns: 1, duration_ms: 10 },
          { type: 'system', subtype: 'session_state_changed', state: 'idle' },
          { type: 'system', subtype: 'session_state_changed', state: 'running' },
          { type: 'result', subtype: 'success', origin: { kind: 'task-notification' }, num_turns: 1, duration_ms: 10 },
          { type: 'system', subtype: 'session_state_changed', state: 'idle' },
        ]));

        await service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user');

        await vi.waitFor(() => {
          expect(sends().filter((c) => c === IPC_CHANNELS.CLAUDE_DONE)).toHaveLength(2);
        });
        // Only the turn the user sent says so: its own running is no new turn.
        expect(sends().filter((c) => c === IPC_CHANNELS.CLAUDE_TURN_STARTED)).toHaveLength(1);
        const started = sends().indexOf(IPC_CHANNELS.CLAUDE_TURN_STARTED);
        const firstDone = sends().indexOf(IPC_CHANNELS.CLAUDE_DONE);
        const lastDone = sends().lastIndexOf(IPC_CHANNELS.CLAUDE_DONE);
        expect(firstDone).toBeLessThan(started);
        expect(started).toBeLessThan(lastDone);
        // Counted as running in between, which is what the renderer's busy
        // state is reconciled against.
        const runningSets = mockSend.mock.calls
          .slice(started, lastDone)
          .filter((call) => call[0] === IPC_CHANNELS.CLAUDE_ACTIVE_QUERIES)
          .map((call) => call[4]);
        expect(runningSets).toContainEqual([TEST_CONV_ID]);
        expect(service.getProcessingQueryCount()).toBe(0);
        // Both are turns ending, as far as notifying goes.
        expect(mockNotificationService.showTurnEnded.mock.calls).toEqual([[TEST_CONV_ID, 0], [TEST_CONV_ID, 0]]);
      });

      // The case notifications are decided on: the first turn ends with its
      // build still running, the CLI's own turn after the build ends with
      // nothing left. Live-set shapes as the SDK sends them.
      it('tells the notifier how many background tasks each turn ends with, and which task ended', async () => {
        const live = (tasks: { task_id: string; description: string; ambient?: boolean }[]) => ({
          type: 'system',
          subtype: 'background_tasks_changed',
          tasks: tasks.map((task) => ({ task_type: 'local_bash', ...task })),
        });
        mockQuery.mockReturnValue(createMockQueryIterator([
          live([
            { task_id: 'b-build', description: 'Build the app' },
            { task_id: 'b-watch', description: 'Watch the logs', ambient: true },
          ]),
          { type: 'result', subtype: 'success', origin: { kind: 'human' }, num_turns: 1, duration_ms: 10 },
          { type: 'system', subtype: 'session_state_changed', state: 'idle' },
          live([{ task_id: 'b-watch', description: 'Watch the logs', ambient: true }]),
          { type: 'system', subtype: 'session_state_changed', state: 'running' },
          { type: 'result', subtype: 'success', origin: { kind: 'task-notification' }, num_turns: 1, duration_ms: 10 },
          { type: 'system', subtype: 'session_state_changed', state: 'idle' },
        ]));

        await service.sendMessage(TEST_CONV_ID, 'Build it in the background', '/home/user');

        await vi.waitFor(() => {
          expect(mockNotificationService.showTurnEnded).toHaveBeenCalledTimes(2);
        });
        // The ambient watcher counts for neither.
        expect(mockNotificationService.showTurnEnded.mock.calls).toEqual([[TEST_CONV_ID, 1], [TEST_CONV_ID, 0]]);
        expect(mockNotificationService.showTaskEnded.mock.calls).toEqual([[TEST_CONV_ID, 'Build the app']]);
      });

      // A session that ends takes its tasks with it, and the CLI says nothing
      // of them: the renderer is told the live set is now empty, or their
      // rows say Running for good.
      it('tells the renderer no task is live once the session ends', async () => {
        mockQuery.mockReturnValue(createMockQueryIterator([
          {
            type: 'system',
            subtype: 'background_tasks_changed',
            tasks: [{ task_id: 'b-build', task_type: 'local_bash', description: 'Build the app' }],
          },
          { type: 'result', subtype: 'success', origin: { kind: 'human' }, num_turns: 1, duration_ms: 10 },
        ]));

        await service.sendMessage(TEST_CONV_ID, 'Build it in the background', '/home/user');

        const liveSets = () => mockSend.mock.calls
          .filter((call) => call[0] === IPC_CHANNELS.CLAUDE_BACKGROUND_TASKS_CHANGED)
          .map((call) => [call[1], (call[2] as { taskId: string }[]).map((task) => task.taskId)]);
        await vi.waitFor(() => {
          expect(liveSets()).toEqual([[TEST_CONV_ID, ['b-build']], [TEST_CONV_ID, []]]);
        });
      });

      // Reported: closing the app gave no warning while a task ran. A turn the
      // CLI starts by itself runs tools and agents like any other, and quitting
      // ends it, so the close guard has to count it.
      it('counts the turn the CLI starts by itself as work quitting would end', async () => {
        const gates: (() => void)[] = [];
        const gate = () => new Promise<void>((resolve) => { gates.push(resolve); });
        mockQuery.mockReturnValue({
          ...createMockQueryIterator([]),
          [Symbol.asyncIterator]: async function* () {
            yield { type: 'result', subtype: 'success', origin: { kind: 'human' }, num_turns: 1, duration_ms: 10 };
            await gate();
            yield { type: 'system', subtype: 'session_state_changed', state: 'running' };
            await gate();
            yield { type: 'result', subtype: 'success', origin: { kind: 'task-notification' }, num_turns: 1, duration_ms: 10 };
            await gate();
          },
        });

        await service.sendMessage(TEST_CONV_ID, 'Build it in the background', '/home/user');
        await vi.waitFor(() => expect(gates).toHaveLength(1));
        expect(service.getRunningWork().turns).toBe(0);

        gates[0]();
        await vi.waitFor(() => expect(gates).toHaveLength(2));
        expect(service.getRunningWork().turns).toBe(1);

        gates[1]();
        await vi.waitFor(() => expect(gates).toHaveLength(3));
        expect(service.getRunningWork().turns).toBe(0);
        gates[2]();
      });

      it('keeps the conversation busy when the user sent something during the turn the CLI started', async () => {
        const gates: (() => void)[] = [];
        const gate = () => new Promise<void>((resolve) => { gates.push(resolve); });
        mockQuery.mockReturnValue({
          ...createMockQueryIterator([]),
          [Symbol.asyncIterator]: async function* () {
            yield { type: 'system', subtype: 'init', slash_commands: [], model: 'claude-3', session_id: 'sess-unprompted' };
            yield { type: 'result', subtype: 'success', origin: { kind: 'human' }, num_turns: 1, duration_ms: 10 };
            yield { type: 'system', subtype: 'session_state_changed', state: 'running' };
            await gate();
            yield { type: 'result', subtype: 'success', origin: { kind: 'task-notification' }, num_turns: 1, duration_ms: 10 };
            await gate();
            yield { type: 'result', subtype: 'success', origin: { kind: 'human' }, num_turns: 1, duration_ms: 10 };
            await gate();
          },
        });
        const doneCount = () => mockSend.mock.calls.filter((call) => call[0] === IPC_CHANNELS.CLAUDE_DONE).length;

        await service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user');
        await vi.waitFor(() => expect(gates).toHaveLength(1));
        expect(doneCount()).toBe(1);

        await service.sendMessage(TEST_CONV_ID, 'Second', '/home/user');
        gates[0]();
        await vi.waitFor(() => expect(gates).toHaveLength(2));
        expect(doneCount()).toBe(1);
        expect(service.getProcessingQueryCount()).toBe(1);

        gates[1]();
        await vi.waitFor(() => expect(gates).toHaveLength(3));
        expect(doneCount()).toBe(2);
        expect(service.getProcessingQueryCount()).toBe(0);
        gates[2]();
      });

      // And the worst case: a background-origin result with no idle message at
      // all. The stream simply ends. Something must still end the turn.
      it('emits done when the stream ends without any turn-ending result', async () => {
        mockQuery.mockReturnValue(createMockQueryIterator([
          { type: 'result', subtype: 'success', origin: { kind: 'task-notification' }, num_turns: 1, duration_ms: 10 },
        ]));

        await service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user');

        await vi.waitFor(() => {
          expect(mockSend).toHaveBeenCalledWith(IPC_CHANNELS.CLAUDE_DONE, TEST_CONV_ID);
        });
      });
    });

    it('should emit CLAUDE_DONE on successful completion', async () => {
      const mockIterator = createMockQueryIterator([
        { type: 'result', subtype: 'success', num_turns: 1, duration_ms: 1000 },
      ]);
      mockQuery.mockReturnValue(mockIterator);

      await service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user');

      // Wait for the async message loop to complete
      await vi.waitFor(() => {
        expect(mockSend).toHaveBeenCalledWith(IPC_CHANNELS.CLAUDE_DONE, TEST_CONV_ID);
      });
    });

    it('should handle SDK throwing an error', async () => {
      mockQuery.mockImplementation(() => {
        throw new Error('SDK initialization failed');
      });

      await service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user');

      expect(mockSend).toHaveBeenCalledWith(
        IPC_CHANNELS.CLAUDE_ERROR,
        TEST_CONV_ID,
        expect.any(String)
      );
    });

    it('should handle iterator throwing during iteration', async () => {
      const mockIterator = createThrowingIterator(new Error('Stream error'));
      mockQuery.mockReturnValue(mockIterator);

      await service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user');

      expect(mockSend).toHaveBeenCalledWith(
        IPC_CHANNELS.CLAUDE_ERROR,
        TEST_CONV_ID,
        expect.any(String)
      );
    });
  });

  // ===========================================================================
  // Streaming Messages
  // ===========================================================================
  describe('streaming messages', () => {
    beforeEach(async () => {
      await configService.setOAuthToken(
        'sk-ant-oat01-valid-token-that-is-long-enough-to-pass-validation-requirements'
      );
    });

    it('should emit chunks for stream events', async () => {
      const mockIterator = createMockQueryIterator([
        {
          type: 'stream_event',
          event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hello ' } },
        },
        {
          type: 'stream_event',
          event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'World' } },
        },
        { type: 'result', subtype: 'success' },
      ]);
      mockQuery.mockReturnValue(mockIterator);

      await service.sendMessage(TEST_CONV_ID, 'Hi', '/home/user');

      // Wait for the async message loop to process all chunks
      await vi.waitFor(() => {
        expect(mockSend).toHaveBeenCalledWith(IPC_CHANNELS.CLAUDE_CHUNK, TEST_CONV_ID, 'Hello ');
        expect(mockSend).toHaveBeenCalledWith(IPC_CHANNELS.CLAUDE_CHUNK, TEST_CONV_ID, 'World');
      });
    });

    // The renderer shows a message left for a running agent until the agent
    // reads it; it learns of one from this field of the call's result.
    it("passes on which running agent a SendMessage left its message for", async () => {
      const agent = 'af63b7bc536371432';
      mockQuery.mockReturnValue(createMockQueryIterator([
        {
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_send', name: 'SendMessage', input: { to: agent, message: 'Also check X' } }] },
          parent_tool_use_id: null,
        },
        {
          type: 'user',
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_send', content: 'queued' }] },
          parent_tool_use_id: null,
          // As CLI 2.1.280 answers it (measured).
          tool_use_result: { success: true, message: `Message queued for delivery to ${agent} at its next tool round.`, pin: { id: agent, name: agent, ref: '535ebe' } },
        },
        { type: 'result', subtype: 'success' },
      ]));

      await service.sendMessage(TEST_CONV_ID, 'Hi', '/home/user');

      await vi.waitFor(() => {
        expect(mockSend).toHaveBeenCalledWith(
          IPC_CHANNELS.CLAUDE_TOOL_RESULT,
          TEST_CONV_ID,
          expect.objectContaining({ toolUseBlockId: 'toolu_send', queuedForAgent: agent }),
        );
      });
    });

    // An agent's calls and their results come through the discussion's stream,
    // tagged with the Agent call that started it (main.log: 36 such calls).
    // The renderer tells the discussion's own from the agent's by the tag.
    it("passes on the agent a call's result came from, and none for the discussion's own", async () => {
      mockQuery.mockReturnValue(createMockQueryIterator([
        {
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_inner', name: 'Read', input: { file_path: '/a' } }] },
          parent_tool_use_id: 'toolu_agent',
        },
        {
          type: 'user',
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_inner', content: 'alpha' }] },
          parent_tool_use_id: 'toolu_agent',
        },
        {
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_own', name: 'Read', input: { file_path: '/b' } }] },
          parent_tool_use_id: null,
        },
        {
          type: 'user',
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_own', content: 'beta' }] },
          parent_tool_use_id: null,
        },
        { type: 'result', subtype: 'success' },
      ]));

      await service.sendMessage(TEST_CONV_ID, 'Hi', '/home/user');

      const results = () => mockSend.mock.calls
        .filter(([channel]) => channel === IPC_CHANNELS.CLAUDE_TOOL_RESULT)
        .map(([, , result]) => result as { toolUseBlockId: string; parentToolUseId?: string });
      await vi.waitFor(() => expect(results()).toHaveLength(2));
      expect(results().find((r) => r.toolUseBlockId === 'toolu_inner')?.parentToolUseId).toBe('toolu_agent');
      expect(results().find((r) => r.toolUseBlockId === 'toolu_own')).not.toHaveProperty('parentToolUseId');
    });

    it('should handle system messages', async () => {
      const mockIterator = createMockQueryIterator([
        { type: 'system', subtype: 'status', status: 'Compacting context...' },
        { type: 'result', subtype: 'success' },
      ]);
      mockQuery.mockReturnValue(mockIterator);

      await service.sendMessage(TEST_CONV_ID, 'Hi', '/home/user');

      expect(mockSend).toHaveBeenCalledWith(
        IPC_CHANNELS.CLAUDE_SYSTEM_NOTE,
        TEST_CONV_ID,
        'Compacting context...'
      );
    });

    it('reports a usage-limit stop before the turn is done', async () => {
      // Before, so the renderer holds the queue before done would flush it.
      const mockIterator = createMockQueryIterator([
        {
          type: 'rate_limit_event',
          rate_limit_info: { status: 'rejected', resetsAt: 1_792_000_000, rateLimitType: 'five_hour' },
        },
        {
          type: 'assistant',
          message: { content: [{ type: 'text', text: "You've hit your limit" }] },
          parent_tool_use_id: null,
          error: 'rate_limit',
        },
        { type: 'result', subtype: 'success', is_error: true },
      ]);
      mockQuery.mockReturnValue(mockIterator);

      await service.sendMessage(TEST_CONV_ID, 'Hi', '/home/user');

      await vi.waitFor(() => {
        expect(mockSend).toHaveBeenCalledWith(IPC_CHANNELS.CLAUDE_DONE, TEST_CONV_ID);
      });
      const channels = mockSend.mock.calls.map((call) => call[0]);
      const limitAt = channels.indexOf(IPC_CHANNELS.CLAUDE_USAGE_LIMIT);
      expect(mockSend.mock.calls[limitAt]).toEqual([
        IPC_CHANNELS.CLAUDE_USAGE_LIMIT,
        TEST_CONV_ID,
        { resetsAt: 1_792_000_000_000, limitType: 'five_hour' },
      ]);
      expect(limitAt).toBeLessThan(channels.lastIndexOf(IPC_CHANNELS.CLAUDE_DONE));
    });

    // Reported: the limit was met overnight by a turn the CLI started by
    // itself (background agents reporting back), refused four times in a
    // row, and nothing was waited for or continued: the stop was only taken
    // for the user's turns, so it surfaced when the user wrote next morning.
    // The sequence below is the one the log recorded.
    describe('a turn the CLI started by itself, refused by a usage limit', () => {
      const refusal = [
        {
          type: 'rate_limit_event',
          rate_limit_info: { status: 'rejected', resetsAt: 1_794_949_200, rateLimitType: 'seven_day' },
        },
        {
          type: 'assistant',
          message: { content: [{ type: 'text', text: "You've hit your weekly limit · resets Nov 17, 10pm" }] },
          parent_tool_use_id: null,
          error: 'rate_limit',
        },
        { type: 'result', subtype: 'success', origin: { kind: 'task-notification' }, num_turns: 1, duration_ms: 10 },
      ];

      it('reports the stop before that turn is done', async () => {
        mockQuery.mockReturnValue(createMockQueryIterator([
          { type: 'result', subtype: 'success', origin: { kind: 'human' }, num_turns: 1, duration_ms: 10 },
          { type: 'system', subtype: 'session_state_changed', state: 'running' },
          ...refusal,
        ]));

        await service.sendMessage(TEST_CONV_ID, 'Run the agents', '/home/user');

        await vi.waitFor(() => {
          expect(mockSend.mock.calls.filter((call) => call[0] === IPC_CHANNELS.CLAUDE_DONE)).toHaveLength(2);
        });
        const channels = mockSend.mock.calls.map((call) => call[0]);
        const limitAt = channels.indexOf(IPC_CHANNELS.CLAUDE_USAGE_LIMIT);
        expect(mockSend.mock.calls[limitAt]).toEqual([
          IPC_CHANNELS.CLAUDE_USAGE_LIMIT,
          TEST_CONV_ID,
          { resetsAt: 1_794_949_200_000, limitType: 'seven_day' },
        ]);
        // After the user's turn ended, before the refused turn did.
        expect(limitAt).toBeGreaterThan(channels.indexOf(IPC_CHANNELS.CLAUDE_DONE));
        expect(limitAt).toBeLessThan(channels.lastIndexOf(IPC_CHANNELS.CLAUDE_DONE));
      });

      it('reports it once: the next turn, not refused, reports none', async () => {
        const gates: (() => void)[] = [];
        const gate = () => new Promise<void>((resolve) => { gates.push(resolve); });
        mockQuery.mockReturnValue({
          ...createMockQueryIterator([]),
          [Symbol.asyncIterator]: async function* () {
            yield { type: 'system', subtype: 'init', slash_commands: [], model: 'claude-3', session_id: 'sess-limit' };
            yield { type: 'result', subtype: 'success', origin: { kind: 'human' }, num_turns: 1, duration_ms: 10 };
            yield { type: 'system', subtype: 'session_state_changed', state: 'running' };
            for (const message of refusal) yield message;
            await gate();
            yield {
              type: 'rate_limit_event',
              rate_limit_info: { status: 'allowed', resetsAt: 1_795_000_000, rateLimitType: 'seven_day' },
            };
            yield { type: 'result', subtype: 'success', origin: { kind: 'human' }, num_turns: 1, duration_ms: 10 };
            await gate();
          },
        });
        const limits = () => mockSend.mock.calls.filter((call) => call[0] === IPC_CHANNELS.CLAUDE_USAGE_LIMIT).length;

        await service.sendMessage(TEST_CONV_ID, 'Run the agents', '/home/user');
        await vi.waitFor(() => expect(gates).toHaveLength(1));
        expect(limits()).toBe(1);

        await service.sendMessage(TEST_CONV_ID, 'Carry on', '/home/user');
        gates[0]();
        await vi.waitFor(() => expect(gates).toHaveLength(2));
        expect(limits()).toBe(1);
        gates[1]();
      });
    });

    it('reports no usage-limit stop for a turn that was not refused', async () => {
      const mockIterator = createMockQueryIterator([
        {
          type: 'rate_limit_event',
          rate_limit_info: { status: 'allowed_warning', resetsAt: 1_792_000_000, utilization: 0.9 },
        },
        { type: 'result', subtype: 'success' },
      ]);
      mockQuery.mockReturnValue(mockIterator);

      await service.sendMessage(TEST_CONV_ID, 'Hi', '/home/user');

      await vi.waitFor(() => {
        expect(mockSend).toHaveBeenCalledWith(IPC_CHANNELS.CLAUDE_DONE, TEST_CONV_ID);
      });
      expect(mockSend.mock.calls.map((call) => call[0])).not.toContain(IPC_CHANNELS.CLAUDE_USAGE_LIMIT);
    });

    it('should handle init message with slash commands', async () => {
      // Clear the initial emit from constructor
      mockSend.mockClear();

      const mockIterator = createMockQueryIterator([
        {
          type: 'system',
          subtype: 'init',
          slash_commands: ['custom-skill', 'another-skill'],
          model: 'claude-3-opus',
        },
        { type: 'result', subtype: 'success' },
      ]);
      mockQuery.mockReturnValue(mockIterator);

      await service.sendMessage(TEST_CONV_ID, 'Hi', '/home/user');

      // Emits exactly what the SDK named, with nothing added from a local
      // table — that merge is what used to hide commands the table lacked.
      expect(mockSend).toHaveBeenCalledWith(
        IPC_CHANNELS.CLAUDE_SLASH_COMMANDS,
        TEST_CONV_ID,
        [
          expect.objectContaining({ name: 'custom-skill' }),
          expect.objectContaining({ name: 'another-skill' }),
        ]
      );
    });
  });

  // ===========================================================================
  // Tool Permission Handling
  // ===========================================================================
  describe('tool permission handling', () => {
    let capturedCanUseTool: (...args: unknown[]) => unknown;
    let finishIterator: () => void;
    let sendMessagePromise: Promise<string | null>;

    beforeEach(async () => {
      await configService.setOAuthToken(
        'sk-ant-oat01-valid-token-that-is-long-enough-to-pass-validation-requirements'
      );

      // Create an iterator that waits for our signal before completing
      mockQuery.mockImplementation(({ options }) => {
        capturedCanUseTool = options.canUseTool;
        return createPendingIterator((resolve) => {
          finishIterator = resolve;
        });
      });
    });

    afterEach(async () => {
      // Ensure iterator completes after each test
      if (finishIterator) {
        finishIterator();
      }
      if (sendMessagePromise) {
        await sendMessagePromise;
      }
    });

    it('should emit tool use event for permission request', async () => {
      // Start sendMessage but don't await - it will wait for iterator to complete
      sendMessagePromise = service.sendMessage(TEST_CONV_ID, 'Hi', '/home/user');

      // Wait for all async operations to settle (auth check, query call, etc.)
      await new Promise(resolve => setImmediate(resolve));

      const mockAbortController = { signal: { aborted: false, addEventListener: vi.fn() } };

      // Trigger permission request (don't await - it waits for response)
      const permissionPromise = capturedCanUseTool(
        'Bash',
        { command: 'ls -la', cwd: '/home/user' },
        { signal: mockAbortController.signal, suggestions: [] }
      );

      // Wait for permission callback to progress
      await new Promise(resolve => setImmediate(resolve));

      // Should emit tool use event
      expect(mockSend).toHaveBeenCalledWith(
        IPC_CHANNELS.CLAUDE_TOOL_USE,
        TEST_CONV_ID,
        expect.objectContaining({
          toolName: 'Bash',
          type: 'bash-command',
        })
      );

      // Clean up by approving
      const action = mockSend.mock.calls.find(
        (call) => call[0] === IPC_CHANNELS.CLAUDE_TOOL_USE
      )?.[2];
      if (action) {
        service.handleActionResponse(TEST_CONV_ID, { conversationId: TEST_CONV_ID, actionId: action.id, approved: true });
      }
      await permissionPromise;

      // Finish the iterator and wait for sendMessage to complete
      finishIterator();
      await sendMessagePromise;
    });

    it('should deny when operation is aborted', async () => {
      // Start sendMessage but don't await
      sendMessagePromise = service.sendMessage(TEST_CONV_ID, 'Hi', '/home/user');
      await new Promise(resolve => setImmediate(resolve));

      const mockAbortController = { signal: { aborted: true, addEventListener: vi.fn() } };

      const result = await capturedCanUseTool(
        'Bash',
        { command: 'ls' },
        { signal: mockAbortController.signal, suggestions: [] }
      ) as { behavior: string; interrupt: boolean };

      expect(result.behavior).toBe('deny');
      expect(result.interrupt).toBe(true);

      finishIterator();
      await sendMessagePromise;
    });

    it('should generate unique action IDs', async () => {
      // Start sendMessage but don't await
      sendMessagePromise = service.sendMessage(TEST_CONV_ID, 'Hi', '/home/user');
      await new Promise(resolve => setImmediate(resolve));

      const mockAbortController = { signal: { aborted: false, addEventListener: vi.fn() } };

      // Request multiple permissions
      const promise1 = capturedCanUseTool('Bash', { command: 'ls' }, { signal: mockAbortController.signal, suggestions: [] });
      await new Promise(resolve => setImmediate(resolve));
      const promise2 = capturedCanUseTool('Bash', { command: 'pwd' }, { signal: mockAbortController.signal, suggestions: [] });
      await new Promise(resolve => setImmediate(resolve));

      const toolUseCalls = mockSend.mock.calls.filter(
        (call) => call[0] === IPC_CHANNELS.CLAUDE_TOOL_USE
      );

      expect(toolUseCalls.length).toBe(2);
      expect(toolUseCalls[0][2].id).not.toBe(toolUseCalls[1][2].id);

      // Clean up by approving both
      service.handleActionResponse(TEST_CONV_ID, { conversationId: TEST_CONV_ID, actionId: toolUseCalls[0][2].id, approved: true });
      service.handleActionResponse(TEST_CONV_ID, { conversationId: TEST_CONV_ID, actionId: toolUseCalls[1][2].id, approved: true });
      await Promise.all([promise1, promise2]);

      finishIterator();
      await sendMessagePromise;
    });

    it('should create correct action for Edit tool', async () => {
      // Start sendMessage but don't await
      sendMessagePromise = service.sendMessage(TEST_CONV_ID, 'Hi', '/home/user');
      await new Promise(resolve => setImmediate(resolve));

      const mockAbortController = { signal: { aborted: false, addEventListener: vi.fn() } };

      const promise = capturedCanUseTool(
        'Edit',
        { file_path: '/test.txt', old_string: 'foo', new_string: 'bar' },
        { signal: mockAbortController.signal, suggestions: [] }
      );
      await new Promise(resolve => setImmediate(resolve));

      expect(mockSend).toHaveBeenCalledWith(
        IPC_CHANNELS.CLAUDE_TOOL_USE,
        TEST_CONV_ID,
        expect.objectContaining({
          type: 'file-edit',
          toolName: 'Edit',
          description: expect.stringContaining('/test.txt'),
        })
      );

      // Clean up
      const action = mockSend.mock.calls.find(
        (call) => call[0] === IPC_CHANNELS.CLAUDE_TOOL_USE
      )?.[2];
      if (action) {
        service.handleActionResponse(TEST_CONV_ID, { conversationId: TEST_CONV_ID, actionId: action.id, approved: true });
      }
      await promise;

      finishIterator();
      await sendMessagePromise;
    });

    it('should create correct action for Write tool', async () => {
      // Start sendMessage but don't await
      sendMessagePromise = service.sendMessage(TEST_CONV_ID, 'Hi', '/home/user');
      await new Promise(resolve => setImmediate(resolve));

      const mockAbortController = { signal: { aborted: false, addEventListener: vi.fn() } };

      const promise = capturedCanUseTool(
        'Write',
        { file_path: '/new-file.txt', content: 'hello' },
        { signal: mockAbortController.signal, suggestions: [] }
      );
      await new Promise(resolve => setImmediate(resolve));

      expect(mockSend).toHaveBeenCalledWith(
        IPC_CHANNELS.CLAUDE_TOOL_USE,
        TEST_CONV_ID,
        expect.objectContaining({
          type: 'file-create',
          toolName: 'Write',
        })
      );

      // Clean up
      const action = mockSend.mock.calls.find(
        (call) => call[0] === IPC_CHANNELS.CLAUDE_TOOL_USE
      )?.[2];
      if (action) {
        service.handleActionResponse(TEST_CONV_ID, { conversationId: TEST_CONV_ID, actionId: action.id, approved: true });
      }
      await promise;

      finishIterator();
      await sendMessagePromise;
    });
  });

  // ===========================================================================
  // Action Response Handling
  // ===========================================================================
  describe('handleActionResponse', () => {
    let capturedCanUseTool: (...args: unknown[]) => unknown;
    let permissionPromise: ReturnType<typeof capturedCanUseTool>;
    let finishIterator: () => void;
    let sendMessagePromise: Promise<string | null>;

    beforeEach(async () => {
      await configService.setOAuthToken(
        'sk-ant-oat01-valid-token-that-is-long-enough-to-pass-validation-requirements'
      );

      // Create an iterator that waits for our signal before completing
      mockQuery.mockImplementation(({ options }) => {
        capturedCanUseTool = options.canUseTool;
        return createPendingIterator((resolve) => {
          finishIterator = resolve;
        });
      });

      // Start sendMessage but don't await - it will wait for iterator to complete
      sendMessagePromise = service.sendMessage(TEST_CONV_ID, 'Hi', '/home/user');
      await new Promise(resolve => setImmediate(resolve));

      const mockAbortController = { signal: { aborted: false, addEventListener: vi.fn() } };

      permissionPromise = capturedCanUseTool(
        'Bash',
        { command: 'rm -rf /important' },
        { signal: mockAbortController.signal, suggestions: [] }
      );
      await new Promise(resolve => setImmediate(resolve));
    });

    afterEach(async () => {
      // Ensure iterator completes after each test
      if (finishIterator) {
        finishIterator();
      }
      if (sendMessagePromise) {
        await sendMessagePromise;
      }
    });

    it('should approve action when approved is true', async () => {
      const action = mockSend.mock.calls.find(
        (call) => call[0] === IPC_CHANNELS.CLAUDE_TOOL_USE
      )?.[2];

      service.handleActionResponse(TEST_CONV_ID, {
        conversationId: TEST_CONV_ID,
        actionId: action.id,
        approved: true,
      });

      const result = await permissionPromise as { behavior: string };
      expect(result.behavior).toBe('allow');
    });

    it('should deny action when approved is false', async () => {
      const toolAction = mockSend.mock.calls.find(
        (call) => call[0] === IPC_CHANNELS.CLAUDE_TOOL_USE
      )?.[2];

      service.handleActionResponse(TEST_CONV_ID, {
        conversationId: TEST_CONV_ID,
        actionId: toolAction.id,
        approved: false,
      });

      // Denied is the call refused, and the turn goes on: no interrupt.
      const result = await permissionPromise as { behavior: string; message: string; interrupt: boolean };
      expect(result).toEqual({ behavior: 'deny', message: DENIED_MESSAGE, interrupt: false });
    });

    it('tells Claude the reason the user gave for denying, and lets the turn go on', async () => {
      const toolAction = mockSend.mock.calls.find(
        (call) => call[0] === IPC_CHANNELS.CLAUDE_TOOL_USE
      )?.[2];

      await service.rejectAction(TEST_CONV_ID, toolAction.id, '  Use the staging folder instead  ');

      const result = await permissionPromise as { behavior: string; message: string; interrupt: boolean };
      expect(result).toEqual({
        behavior: 'deny',
        message: `${DENIED_MESSAGE} To tell you how to proceed, the user said:\nUse the staging folder instead`,
        interrupt: false,
      });
    });

    it('should include updated input when provided', async () => {
      const action = mockSend.mock.calls.find(
        (call) => call[0] === IPC_CHANNELS.CLAUDE_TOOL_USE
      )?.[2];

      service.handleActionResponse(TEST_CONV_ID, {
        conversationId: TEST_CONV_ID,
        actionId: action.id,
        approved: true,
        updatedInput: { command: 'ls -la' }, // Modified command
      });

      const result = await permissionPromise as { updatedInput: Record<string, unknown> };
      expect(result.updatedInput).toEqual({ command: 'ls -la' });
    });

    it('should handle unknown action ID gracefully', () => {
      // Should not throw
      expect(() => {
        service.handleActionResponse(TEST_CONV_ID, {
          conversationId: TEST_CONV_ID,
          actionId: 'unknown-action-id',
          approved: true,
        });
      }).not.toThrow();
    });
  });

  // ===========================================================================
  // Abort Functionality
  // ===========================================================================
  describe('getRunningWork', () => {
    beforeEach(async () => {
      await configService.setOAuthToken(
        'sk-ant-oat01-valid-token-that-is-long-enough-to-pass-validation-requirements'
      );
    });

    it('reports nothing when nothing is running', () => {
      // What the close guard checks before deciding to warn: a quiet app must
      // not put a dialog in front of an ordinary close.
      expect(service.getRunningWork()).toEqual({ turns: 0, tasks: 0 });
    });

    it('counts a conversation that is mid-turn', async () => {
      let resolveIterator: (() => void) | undefined;
      let started = false;
      mockQuery.mockReturnValue({
        // eslint-disable-next-line require-yield
        [Symbol.asyncIterator]: async function* () {
          started = true;
          await new Promise<void>((resolve) => {
            resolveIterator = resolve;
          });
        },
        interrupt: vi.fn(() => resolveIterator?.()),
        supportedCommands: vi.fn().mockResolvedValue([]),
        close: vi.fn(),
      });

      const pending = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user');
      while (!started) await new Promise((resolve) => setImmediate(resolve));

      expect(service.getRunningWork().turns).toBe(1);

      await service.abort(TEST_CONV_ID);
      await pending;
    });

    it('ignores ambient tasks, which are not work the user started', async () => {
      // Watchers and the like. The SDK asks hosts to keep them out of activity
      // indicators, so warning about them would block every close with
      // something the user never asked for.
      let capturedOptions: { canUseTool?: unknown } | undefined;
      let resolveIterator: (() => void) | undefined;
      let started = false;
      mockQuery.mockImplementation((args: { options: Record<string, unknown> }) => {
        capturedOptions = args.options;
        return {
          // eslint-disable-next-line require-yield
          [Symbol.asyncIterator]: async function* () {
            started = true;
            await new Promise<void>((resolve) => {
              resolveIterator = resolve;
            });
          },
          interrupt: vi.fn(() => resolveIterator?.()),
          supportedCommands: vi.fn().mockResolvedValue([]),
          close: vi.fn(),
        };
      });

      const pending = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user');
      while (!started) await new Promise((resolve) => setImmediate(resolve));
      expect(capturedOptions).toBeDefined();

      // Deliver a live-task set the way the SDK does, through the handler the
      // service installed.
      const handler = (service as unknown as {
        activeSessions: Map<string, { messageHandler: { handleMessage: (m: unknown) => Promise<void> } }>;
      }).activeSessions.get(TEST_CONV_ID)?.messageHandler;
      expect(handler).toBeDefined();

      await handler!.handleMessage({
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: [
          { task_id: 't1', task_type: 'shell', description: 'real work', ambient: false },
          { task_id: 't2', task_type: 'monitor', description: 'a watcher', ambient: true },
        ],
      } as never);

      expect(service.getRunningWork().tasks).toBe(1);

      await service.abort(TEST_CONV_ID);
      await pending;
    });
  });

  describe('abort', () => {
    it('should abort the current query', async () => {
      const mockInterrupt = vi.fn();
      let iteratorStarted = false;
      let resolveIterator: (() => void) | undefined;

      // Create an iterator that hangs until interrupted
      const hangingIterator = {
        // eslint-disable-next-line require-yield
        [Symbol.asyncIterator]: async function* () {
          iteratorStarted = true;
          // Wait indefinitely until the iterator is "released"
          await new Promise<void>((resolve) => {
            resolveIterator = resolve;
          });
        },
        interrupt: mockInterrupt.mockImplementation(() => {
          // When interrupted, release the iterator
          resolveIterator?.();
        }),
        supportedCommands: vi.fn().mockResolvedValue([]),
        close: vi.fn(),
      };
      mockQuery.mockReturnValue(hangingIterator);

      // Start a message (don't await - it will hang)
      const messagePromise = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user');

      // Wait for the iterator to actually start (sendMessage has several awaits before query())
      while (!iteratorStarted) {
        await new Promise((resolve) => setImmediate(resolve));
      }

      // Abort
      await service.abort(TEST_CONV_ID);

      // Now the message should complete
      await messagePromise;

      expect(mockInterrupt).toHaveBeenCalled();
    });

    it('should clear pending permissions on abort', async () => {
      let capturedCanUseTool: ((...args: unknown[]) => unknown) | undefined;
      let resolveIterator: (() => void) | undefined;

      // Create an iterator that hangs until the permission request triggers it
      mockQuery.mockImplementation(({ options }) => {
        capturedCanUseTool = options.canUseTool;
        return {
          [Symbol.asyncIterator]: async function* () {
            // Wait until test signals to continue
            await new Promise<void>((resolve) => {
              resolveIterator = resolve;
            });
            yield { type: 'result', subtype: 'success' };
          },
          interrupt: vi.fn().mockImplementation(() => {
            resolveIterator?.();
          }),
          supportedCommands: vi.fn().mockResolvedValue([]),
          close: vi.fn(),
        };
      });

      // Start message (will hang in iterator)
      const messagePromise = service.sendMessage(TEST_CONV_ID, 'Hi', '/home/user');

      // Wait for query() to be called and canUseTool to be captured
      while (!capturedCanUseTool) {
        await new Promise((resolve) => setImmediate(resolve));
      }

      const mockAbortController = { signal: { aborted: false, addEventListener: vi.fn() } };

      // Create a pending permission
      const permissionPromise = capturedCanUseTool(
        'Bash',
        { command: 'ls' },
        { signal: mockAbortController.signal, suggestions: [] }
      );
      await new Promise((resolve) => setImmediate(resolve)); // Let callback progress

      // Abort should clear pending permissions and release the iterator
      await service.abort(TEST_CONV_ID);

      const result = await permissionPromise as { behavior: string; interrupt: boolean };
      expect(result.behavior).toBe('deny');
      expect(result.interrupt).toBe(true);

      // The window is told, for the ask's card to go: left up, its Allow answered nothing.
      const asked = mockSend.mock.calls.find((call) => call[0] === IPC_CHANNELS.CLAUDE_TOOL_USE)?.[2] as { id: string };
      const withdrawn = mockSend.mock.calls.filter((call) => call[0] === IPC_CHANNELS.CLAUDE_ASKS_WITHDRAWN);
      expect(withdrawn).toEqual([[IPC_CHANNELS.CLAUDE_ASKS_WITHDRAWN, TEST_CONV_ID, [asked.id]]]);

      // Clean up
      await messagePromise;
    });

    it('tells the window of no withdrawn ask when none was open', async () => {
      const messagePromise = service.sendMessage(TEST_CONV_ID, 'Hi', '/home/user');
      await new Promise((resolve) => setImmediate(resolve));
      await service.abort(TEST_CONV_ID);
      await messagePromise;

      expect(mockSend.mock.calls.filter((call) => call[0] === IPC_CHANNELS.CLAUDE_ASKS_WITHDRAWN)).toEqual([]);
    });

    it('should not throw when no active query', async () => {
      await expect(service.abort(TEST_CONV_ID)).resolves.not.toThrow();
    });

    it('tells the window no turn is running when there is nothing to stop', async () => {
      // No done will come, so the set of conversations at work is what
      // corrects a window that still shows this one busy.
      await service.abort(TEST_CONV_ID);

      expect(mockSend).toHaveBeenCalledWith(IPC_CHANNELS.CLAUDE_ACTIVE_QUERIES, 0, expect.any(Number), 0, []);
    });

    /**
     * A turn that ends on `error_during_execution` once interrupted, as the
     * bundled CLI does (stop-during-turn.cli.test.ts): stopped by `abort`, or
     * by `end` for a run that fails so without being stopped.
     */
    function interruptibleTurn() {
      let end!: () => void;
      const ended = new Promise<void>((resolve) => { end = resolve; });
      const iterator = {
        [Symbol.asyncIterator]: async function* () {
          yield { type: 'system', subtype: 'init', session_id: 'stoppable-session', slash_commands: [] };
          await ended;
          yield {
            type: 'result', subtype: 'error_during_execution', origin: { kind: 'human' }, num_turns: 1, duration_ms: 5, is_error: true,
            errors: ['[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null'],
          };
        },
        interrupt: vi.fn(async () => end()),
        supportedCommands: vi.fn().mockResolvedValue([]),
        supportedModels: vi.fn().mockResolvedValue([]),
        setModel: vi.fn().mockResolvedValue(undefined),
        close: vi.fn(),
      };
      mockQuery.mockReturnValue(iterator);
      return { end };
    }

    it('reports the result a stop causes as the end of the turn, not as an error', async () => {
      interruptibleTurn();
      await service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user');

      await service.abort(TEST_CONV_ID);

      await vi.waitFor(() => expect(mockSend).toHaveBeenCalledWith(IPC_CHANNELS.CLAUDE_DONE, TEST_CONV_ID));
      expect(mockSend).not.toHaveBeenCalledWith(IPC_CHANNELS.CLAUDE_ERROR, TEST_CONV_ID, expect.anything());
      expect(mockNotificationService.showError).not.toHaveBeenCalled();
    });

    it('still reports error_during_execution that no stop caused', async () => {
      const { end } = interruptibleTurn();
      await service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user');

      end();

      await vi.waitFor(() => expect(mockSend).toHaveBeenCalledWith(IPC_CHANNELS.CLAUDE_DONE, TEST_CONV_ID));
      expect(mockSend).toHaveBeenCalledWith(IPC_CHANNELS.CLAUDE_ERROR, TEST_CONV_ID, expect.any(String));
    });

    it('reports the next turn\'s error_during_execution after a stop', async () => {
      // The stop covers the one result it causes, not every later one.
      let endTurn!: () => void;
      let results = 0;
      const iterator = {
        [Symbol.asyncIterator]: async function* () {
          yield { type: 'system', subtype: 'init', session_id: 'stoppable-session', slash_commands: [] };
          for (;;) {
            await new Promise<void>((resolve) => { endTurn = resolve; });
            results += 1;
            yield { type: 'result', subtype: 'error_during_execution', origin: { kind: 'human' }, num_turns: 1, duration_ms: 5, is_error: true, errors: ['boom'] };
          }
        },
        interrupt: vi.fn(async () => endTurn()),
        supportedCommands: vi.fn().mockResolvedValue([]),
        supportedModels: vi.fn().mockResolvedValue([]),
        setModel: vi.fn().mockResolvedValue(undefined),
        close: vi.fn(),
      };
      mockQuery.mockReturnValue(iterator);
      await service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user');
      await service.abort(TEST_CONV_ID);
      await vi.waitFor(() => expect(results).toBe(1));
      await vi.waitFor(() => expect(mockSend).toHaveBeenCalledWith(IPC_CHANNELS.CLAUDE_DONE, TEST_CONV_ID));

      await service.sendMessage(TEST_CONV_ID, 'Again', '/home/user');
      endTurn();

      await vi.waitFor(() => expect(mockSend).toHaveBeenCalledWith(IPC_CHANNELS.CLAUDE_ERROR, TEST_CONV_ID, expect.any(String)));
    });

    it('should preserve session after interrupt (no --resume needed for next message)', async () => {
      let interruptResolve: (() => void) | undefined;
      let messageCount = 0;
      let finishSession: (() => void) | undefined;

      const mockIterator = {
        [Symbol.asyncIterator]: async function* () {
          // First turn: hang until interrupted, then yield result
          messageCount++;
          await new Promise<void>((resolve) => {
            interruptResolve = resolve;
          });
          yield {
            type: 'system',
            subtype: 'init',
            slash_commands: [],
            model: 'claude-3',
            session_id: 'test-session-preserved',
          };
          yield { type: 'result', subtype: 'success', num_turns: 0, duration_ms: 0 };

          // Second turn: wait for next message, then complete
          messageCount++;
          await new Promise<void>((resolve) => {
            finishSession = resolve;
          });
          yield { type: 'result', subtype: 'success', num_turns: 1, duration_ms: 100 };
        },
        interrupt: vi.fn().mockImplementation(() => {
          interruptResolve?.();
        }),
        supportedCommands: vi.fn().mockResolvedValue([]),
        supportedModels: vi.fn().mockResolvedValue([]),
        setModel: vi.fn().mockResolvedValue(undefined),
        close: vi.fn(),
      };
      mockQuery.mockReturnValue(mockIterator);

      // Send first message — starts the session
      service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user');
      await vi.waitFor(() => {
        expect(interruptResolve).toBeDefined();
      });

      // Interrupt the turn (user clicks Stop)
      await service.abort(TEST_CONV_ID);

      // Session should still be active after interrupt
      expect(service.isConversationActive(TEST_CONV_ID)).toBe(true);

      // Wait for the interrupted result to be processed
      await vi.waitFor(() => {
        expect(mockSend).toHaveBeenCalledWith(IPC_CHANNELS.CLAUDE_DONE, TEST_CONV_ID);
      });

      // query() should NOT have been called again (session reused, no --resume)
      expect(mockQuery).toHaveBeenCalledTimes(1);

      // Send second message — should reuse the existing session
      await service.sendMessage(TEST_CONV_ID, 'Second message', '/home/user');

      // Still only one query() call (same session reused)
      expect(mockQuery).toHaveBeenCalledTimes(1);
      expect(messageCount).toBe(2);

      // Clean up
      finishSession?.();
      await vi.waitFor(() => {
        expect(service.isConversationActive(TEST_CONV_ID)).toBe(false);
      });
    });

    it('should fall back to hard termination when interrupt fails', async () => {
      let iteratorStarted = false;
      let resolveIterator: (() => void) | undefined;

      const mockIterator = {
        // eslint-disable-next-line require-yield
        [Symbol.asyncIterator]: async function* () {
          iteratorStarted = true;
          await new Promise<void>((resolve) => {
            resolveIterator = resolve;
          });
        },
        interrupt: vi.fn().mockRejectedValue(new Error('interrupt failed')),
        supportedCommands: vi.fn().mockResolvedValue([]),
        supportedModels: vi.fn().mockResolvedValue([]),
        setModel: vi.fn().mockResolvedValue(undefined),
        close: vi.fn(),
      };
      mockQuery.mockReturnValue(mockIterator);

      service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user');
      while (!iteratorStarted) {
        await new Promise((resolve) => setImmediate(resolve));
      }

      // Abort — interrupt will fail, should fall back to hard termination
      await service.abort(TEST_CONV_ID);

      // Session should be cleaned up (hard kill fallback)
      expect(service.isConversationActive(TEST_CONV_ID)).toBe(false);

      // Should emit done via the termination path
      expect(mockSend).toHaveBeenCalledWith(IPC_CHANNELS.CLAUDE_DONE, TEST_CONV_ID);

      // Clean up the dangling iterator
      resolveIterator?.();
    });
  });

  // ===========================================================================
  // Error Handling
  // ===========================================================================
  describe('sending a task to the background', () => {
    /** A session held open on a turn, with the SDK's backgroundTasks answering `answer`. */
    async function sessionAnswering(answer: boolean) {
      let release!: () => void;
      const iterator = createPendingIterator((resolve) => { release = resolve; });
      const backgroundTasks = vi.fn().mockResolvedValue(answer);
      mockQuery.mockReturnValue({ ...iterator, backgroundTasks });
      const sent = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user');
      await vi.waitFor(() => expect(mockQuery).toHaveBeenCalled());
      return {
        backgroundTasks,
        async end() {
          release();
          await sent;
        },
      };
    }

    it('asks the SDK to background the task of that call, and that one only', async () => {
      const session = await sessionAnswering(true);

      await service.backgroundTask(TEST_CONV_ID, 'toolu_wait');

      expect(session.backgroundTasks).toHaveBeenCalledTimes(1);
      expect(session.backgroundTasks).toHaveBeenCalledWith('toolu_wait');
      await session.end();
    });

    it('says so when no task of that call was running in the foreground', async () => {
      const session = await sessionAnswering(false);

      await expect(service.backgroundTask(TEST_CONV_ID, 'toolu_wait')).rejects.toThrow('no longer running in the foreground');
      await session.end();
    });

    it('says so when the conversation has no session to ask', async () => {
      await expect(service.backgroundTask('conv-without-session', 'toolu_wait')).rejects.toThrow('no running session');
    });
  });

  describe('error handling', () => {
    beforeEach(async () => {
      await configService.setOAuthToken(
        'sk-ant-oat01-valid-token-that-is-long-enough-to-pass-validation-requirements'
      );
    });

    // Started in a folder that is not there, the CLI failed with ENOENT, which
    // the SDK words as its binary not matching the system's libc (a Windows
    // user's log, project on I:\ while that drive was gone).
    it('says a project folder that is not there in its own words, and starts no CLI in it', async () => {
      vi.mocked(fs.promises.stat).mockRejectedValueOnce(ENOENT);

      await service.sendMessage(TEST_CONV_ID, 'Hi', 'I:\\stand_alone');

      expect(mockSend).toHaveBeenCalledWith(IPC_CHANNELS.CLAUDE_ERROR, TEST_CONV_ID, MISSING_FOLDER_NOTICE);
      expect(mockQuery).not.toHaveBeenCalled();
      expect(service.isConversationActive(TEST_CONV_ID)).toBe(false);
    });

    it('starts the discussion once its folder is back', async () => {
      vi.mocked(fs.promises.stat).mockRejectedValueOnce(ENOENT);
      await service.sendMessage(TEST_CONV_ID, 'Hi', 'I:\\stand_alone');
      mockSend.mockClear();
      mockQuery.mockReturnValue(createMockQueryIterator([]));

      await service.sendMessage(TEST_CONV_ID, 'Hi again', 'I:\\stand_alone');

      expect(mockQuery).toHaveBeenCalledTimes(1);
      expect(mockQuery.mock.calls[0]![0].options.cwd).toBe('I:\\stand_alone');
      expect(mockSend).not.toHaveBeenCalledWith(IPC_CHANNELS.CLAUDE_ERROR, TEST_CONV_ID, expect.anything());
    });

    it('should auto-clear credentials and notify on 401 error', async () => {
      mockQuery.mockImplementation(() => {
        throw new Error('API returned 401 unauthorized');
      });

      await service.sendMessage(TEST_CONV_ID, 'Hi', '/home/user');

      // handleAuthInvalidated runs async fire-and-forget — wait for all effects
      await vi.waitFor(async () => {
        const token = await configService.getOAuthToken();
        expect(token).toBe('');
        expect(mockSend).toHaveBeenCalledWith(IPC_CHANNELS.AUTH_INVALIDATED);
      });
    });

    it('should convert 429 error to rate limit message', async () => {
      mockQuery.mockImplementation(() => {
        throw new Error('429 Too Many Requests');
      });

      await service.sendMessage(TEST_CONV_ID, 'Hi', '/home/user');

      expect(mockSend).toHaveBeenCalledWith(
        IPC_CHANNELS.CLAUDE_ERROR,
        TEST_CONV_ID,
        expect.stringContaining('Rate limit')
      );
    });

    it('should convert network error to user-friendly message', async () => {
      mockQuery.mockImplementation(() => {
        throw new Error('ECONNREFUSED');
      });

      await service.sendMessage(TEST_CONV_ID, 'Hi', '/home/user');

      expect(mockSend).toHaveBeenCalledWith(
        IPC_CHANNELS.CLAUDE_ERROR,
        TEST_CONV_ID,
        expect.stringContaining('Network error')
      );
    });

    it('should handle AbortError silently', async () => {
      const abortError = new Error('Aborted');
      abortError.name = 'AbortError';
      mockQuery.mockImplementation(() => {
        throw abortError;
      });

      await service.sendMessage(TEST_CONV_ID, 'Hi', '/home/user');

      // Should NOT emit error for abort
      const errorCalls = mockSend.mock.calls.filter(
        (call) => call[0] === IPC_CHANNELS.CLAUDE_ERROR
      );
      expect(errorCalls).toHaveLength(0);
    });

    it('should handle process exit error after successful query', async () => {
      // Iterator completes successfully
      mockQuery.mockImplementation(() => ({
        [Symbol.asyncIterator]: async function* () {
          yield { type: 'result', subtype: 'success', num_turns: 1 };
        },
        interrupt: vi.fn(),
        close: vi.fn(),
      }));

      await service.sendMessage(TEST_CONV_ID, 'Hi', '/home/user');

      // Wait for the async message loop to complete
      await vi.waitFor(() => {
        expect(mockSend).toHaveBeenCalledWith(IPC_CHANNELS.CLAUDE_DONE, TEST_CONV_ID);
      });
    });
  });

  // ===========================================================================
  // Whether a discussion's session runs: what keeps one in its first turn
  // out of the archive (ConversationService.setSessionRunning)
  // ===========================================================================
  describe('isSessionRunning', () => {
    it('is true from the send on — before Claude Code gives the session id — until the session ends', async () => {
      const session = openSession('session-1');
      // Not announced yet: the id comes with the first frame.
      const silent = { ...session.iterator, [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<unknown>>(() => {}) }) };
      mockQuery.mockReturnValueOnce(silent);
      expect(service.isSessionRunning(TEST_CONV_ID)).toBe(false);

      void service.sendMessage(TEST_CONV_ID, 'first', '/home/user/project');
      await vi.waitFor(() => expect(mockQuery).toHaveBeenCalled());

      expect(service.isSessionRunning(TEST_CONV_ID)).toBe(true);
      expect(service.isSessionRunning('another-conversation')).toBe(false);
      service.endConversation(TEST_CONV_ID);
      expect(service.isSessionRunning(TEST_CONV_ID)).toBe(false);
    });
  });

  // ===========================================================================
  // Rewinding the conversation
  // ===========================================================================
  describe('rewinding the conversation', () => {
    // The session's transcript, as the CLI chains it (2.1.280): each entry
    // names the one before it. "two" follows the attachment that closes the
    // first turn.
    const ENTRIES = [
      { type: 'user', uuid: 'prompt-one', parentUuid: null, message: { role: 'user', content: 'one' } },
      { type: 'assistant', uuid: 'answer-one', parentUuid: 'prompt-one', message: { role: 'assistant', content: [] } },
      { type: 'attachment', uuid: 'end-of-one', parentUuid: 'answer-one' },
      { type: 'user', uuid: 'prompt-two', parentUuid: 'end-of-one', message: { role: 'user', content: 'two' } },
      { type: 'assistant', uuid: 'answer-two', parentUuid: 'prompt-two', message: { role: 'assistant', content: [] } },
    ];
    let configDir: string;

    beforeEach(() => {
      configDir = realFs.mkdtempSync(path.join(os.tmpdir(), 'cli-config-'));
      const project = path.join(configDir, 'projects', 'some-project');
      realFs.mkdirSync(project, { recursive: true });
      realFs.writeFileSync(path.join(project, 'session-1.jsonl'), ENTRIES.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
      vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);
      mockQuery.mockReturnValue(createMockQueryIterator([]));
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      realFs.rmSync(configDir, { recursive: true, force: true });
    });

    /** The options of the session the next message starts. */
    async function nextSession(): Promise<{ resume?: string; resumeSessionAt?: string }> {
      mockQuery.mockClear();
      await service.sendMessage(TEST_CONV_ID, 'four', '/home/user/project', 'session-1');
      await vi.waitFor(() => expect(mockQuery).toHaveBeenCalled());
      return mockQuery.mock.calls[0][0].options;
    }

    it('resumes the next session before the prompt rewound to: the end of the turn kept', async () => {
      const outcome = await service.applyRewind(TEST_CONV_ID, 'prompt-two', 'conversation', 'session-1');

      expect(outcome).toMatchObject({ ok: true, conversationRewound: true });
      const options = await nextSession();
      expect(options.resume).toBe('session-1');
      expect(options.resumeSessionAt).toBe('end-of-one');
    });

    it('to the first prompt, starts the next session anew: nothing to keep', async () => {
      await service.applyRewind(TEST_CONV_ID, 'prompt-one', 'conversation', 'session-1');

      const options = await nextSession();
      expect(options.resume).toBeUndefined();
      expect(options.resumeSessionAt).toBeUndefined();
    });

    it('only once: the session after resumes as usual', async () => {
      await service.applyRewind(TEST_CONV_ID, 'prompt-two', 'conversation', 'session-1');
      await nextSession();
      // That session ends — the mock CLI says nothing and exits — and the next starts.
      await vi.waitFor(() => expect(service.getActiveQueryCount()).toBe(0));

      const options = await nextSession();
      expect(options.resume).toBe('session-1');
      expect(options.resumeSessionAt).toBeUndefined();
    });

    it('refuses a turn the session has no record of, before restoring any file', async () => {
      const session = openSession('session-1');
      const rewindFiles = vi.fn().mockResolvedValue({ canRewind: true, filesChanged: ['a.ts'], insertions: 1, deletions: 0 });
      mockQuery.mockReturnValue({ ...session.iterator, rewindFiles });
      await service.sendMessage(TEST_CONV_ID, 'three', '/home/user/project', 'session-1');
      await vi.waitFor(() => expect(mockSend).toHaveBeenCalledWith(IPC_CHANNELS.CLAUDE_SESSION_ID, TEST_CONV_ID, 'session-1'));

      const outcome = await service.applyRewind(TEST_CONV_ID, 'not-a-prompt-of-it', 'both');

      expect(outcome.ok).toBe(false);
      expect(outcome.error).toContain('cannot be rewound to it. Nothing was changed.');
      expect(rewindFiles).not.toHaveBeenCalled();
      // Nor armed: the next session resumes as usual.
      session.close();
      const options = await nextSession();
      expect(options.resumeSessionAt).toBeUndefined();
    });

    it('finds the turn in the session the discussion has on record when none is running', async () => {
      const outcome = await service.applyRewind(TEST_CONV_ID, 'prompt-two', 'conversation');

      expect(outcome.ok).toBe(false);
      expect((await service.applyRewind(TEST_CONV_ID, 'prompt-two', 'conversation', 'session-1')).ok).toBe(true);
    });
  });

  // ===========================================================================
  // An agent's transcript, for its detail view
  // ===========================================================================
  describe('getAgentTranscript', () => {
    // A real run (CLI 2.1.280): a background agent echoing five words, sent a
    // message by the main conversation while it worked, which it acted on.
    // The SDK's reader returns the user and assistant records only; the
    // message is an attachment record in the agent's file.
    const records = agentSentMessageFixture.trim().split('\n').map((line) => JSON.parse(line) as { type: string; uuid: string });
    let configDir: string;

    beforeEach(() => {
      // The CLI's own layout, in a folder of its own.
      configDir = realFs.mkdtempSync(path.join(os.tmpdir(), 'cli-config-'));
      const project = path.join(configDir, 'projects', 'some-project');
      realFs.mkdirSync(path.join(project, 'session-1', 'subagents'), { recursive: true });
      realFs.writeFileSync(path.join(project, 'session-1.jsonl'), '');
      realFs.writeFileSync(path.join(project, 'session-1', 'subagents', 'agent-a1.jsonl'), agentSentMessageFixture);
      vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);
      mockGetSubagentMessages.mockResolvedValue(records.filter((r) => r.type === 'user' || r.type === 'assistant'));
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      realFs.rmSync(configDir, { recursive: true, force: true });
    });

    it('shows a message the main conversation sent the agent, where the agent got it', async () => {
      const messages = await service.getAgentTranscript(TEST_CONV_ID, 'a1', 'session-1');

      expect(messages.map((m) => m.toolUse ? `call:${String(m.toolUse.input?.command)}` : `${m.role}:${m.content.slice(0, 30)}`)).toEqual([
        'user:Run these Bash commands one at',
        'call:echo one',
        'call:echo two',
        'user:PING-FROM-MAIN: when you are d',
        'call:echo three',
        'call:echo four',
        'call:echo five',
        "assistant:Now I'll run the additional co",
        'call:echo hello',
        'assistant:done',
      ]);
    });
  });

  // ===========================================================================
  // Slash Commands
  // ===========================================================================
  describe('getSlashCommands', () => {
    it('should return an array', async () => {
      const commands = await service.getSlashCommands();
      expect(Array.isArray(commands)).toBe(true);
    });

    it('should report exactly what the SDK reports, with nothing added locally', async () => {
      const mockIterator = createMockQueryIterator([
        {
          type: 'system',
          subtype: 'init',
          slash_commands: ['custom-skill', 'another-skill'],
        },
        { type: 'result', subtype: 'success' },
      ]);
      mockQuery.mockReturnValue(mockIterator);

      await service.sendMessage(TEST_CONV_ID, 'Hi', '/home/user');

      const commands = await service.getSlashCommands();
      expect(commands.map((c) => c.name)).toEqual(['custom-skill', 'another-skill']);

      // Nothing is injected from a local table any more. A hand-written list
      // of the CLI's commands is what hid /rewind: it did not have it, and the
      // merge made the stale table outrank the SDK's own rows.
      expect(commands.find((c) => c.name === 'help')).toBeUndefined();
      expect(commands.find((c) => c.name === 'clear')).toBeUndefined();
    });
  });

  // ===========================================================================
  // Multi-Conversation Support
  // ===========================================================================
  describe('multi-conversation support', () => {
    const CONV_ID_1 = 'conv-1';
    const CONV_ID_2 = 'conv-2';

    it('should track active queries per conversation', async () => {
      // Create iterators that hang
      const createHangingIterator = () => {
        let resolveIterator: (() => void) | undefined;
        return {
          iterator: {
            [Symbol.asyncIterator]: async function* () {
              await new Promise<void>((resolve) => {
                resolveIterator = resolve;
              });
              yield { type: 'result', subtype: 'success' };
            },
            interrupt: vi.fn().mockImplementation(() => {
              resolveIterator?.();
            }),
            supportedCommands: vi.fn().mockResolvedValue([]),
            close: vi.fn(),
          },
          resolve: () => resolveIterator?.(),
        };
      };

      const iter1 = createHangingIterator();
      const iter2 = createHangingIterator();

      let queryCallCount = 0;
      mockQuery.mockImplementation(() => {
        queryCallCount++;
        return queryCallCount === 1 ? iter1.iterator : iter2.iterator;
      });

      // Start two conversations
      const promise1 = service.sendMessage(CONV_ID_1, 'Hello', '/home/user');
      await new Promise(resolve => setImmediate(resolve)); // Let first query start

      const promise2 = service.sendMessage(CONV_ID_2, 'World', '/home/user');
      await new Promise(resolve => setImmediate(resolve)); // Let second query start

      // Both should be active
      expect(service.getActiveConversationIds()).toContain(CONV_ID_1);
      expect(service.getActiveConversationIds()).toContain(CONV_ID_2);

      // Clean up
      iter1.resolve();
      iter2.resolve();
      await Promise.all([promise1, promise2]);
    });

    it('should abort specific conversation without affecting others', async () => {
      const createHangingIterator = () => {
        let resolveIterator: (() => void) | undefined;
        const interrupt = vi.fn().mockImplementation(() => {
          resolveIterator?.();
        });
        return {
          iterator: {
            [Symbol.asyncIterator]: async function* () {
              await new Promise<void>((resolve) => {
                resolveIterator = resolve;
              });
              yield { type: 'result', subtype: 'success' };
            },
            interrupt,
            supportedCommands: vi.fn().mockResolvedValue([]),
            close: vi.fn(),
          },
          interrupt,
          resolve: () => resolveIterator?.(),
        };
      };

      const iter1 = createHangingIterator();
      const iter2 = createHangingIterator();

      let queryCallCount = 0;
      mockQuery.mockImplementation(() => {
        queryCallCount++;
        return queryCallCount === 1 ? iter1.iterator : iter2.iterator;
      });

      // Start two conversations
      const promise1 = service.sendMessage(CONV_ID_1, 'Hello', '/home/user');
      await new Promise(resolve => setImmediate(resolve));

      const promise2 = service.sendMessage(CONV_ID_2, 'World', '/home/user');
      await new Promise(resolve => setImmediate(resolve));

      // Abort only the first conversation
      await service.abort(CONV_ID_1);

      // First should be interrupted
      expect(iter1.interrupt).toHaveBeenCalled();
      // Second should NOT be interrupted
      expect(iter2.interrupt).not.toHaveBeenCalled();

      // Clean up
      iter2.resolve();
      await Promise.all([promise1, promise2]);
    });

    it('should respect resource limits', async () => {
      // Start max concurrent queries
      const iterators: Array<{ resolve: () => void }> = [];
      mockQuery.mockImplementation(() => {
        let resolveIterator: (() => void) | undefined;
        const iter = {
          [Symbol.asyncIterator]: async function* () {
            await new Promise<void>((resolve) => {
              resolveIterator = resolve;
            });
            yield { type: 'result', subtype: 'success' };
          },
          interrupt: vi.fn().mockImplementation(() => {
            resolveIterator?.();
          }),
          supportedCommands: vi.fn().mockResolvedValue([]),
          close: vi.fn(),
        };
        iterators.push({ resolve: () => resolveIterator?.() });
        return iter;
      });

      // Start 5 conversations (the max)
      const promises = [];
      for (let i = 0; i < 5; i++) {
        promises.push(service.sendMessage(`conv-${i}`, 'Hello', '/home/user'));
        await new Promise(resolve => setImmediate(resolve));
      }

      // Try to start a 6th - should emit error
      await service.sendMessage('conv-6', 'Hello', '/home/user');

      expect(mockSend).toHaveBeenCalledWith(
        IPC_CHANNELS.CLAUDE_ERROR,
        'conv-6',
        expect.stringContaining('Maximum concurrent runs')
      );

      // Clean up
      iterators.forEach(iter => iter.resolve());
      await Promise.all(promises);
    });
  });

  // ===========================================================================
  // Model Selection
  // ===========================================================================
  describe('sendMessage - model selection', () => {
    it('should pass selected model to SDK query options', async () => {
      await configService.setSelectedModel('claude-opus-4-7');
      const mockIterator = createMockQueryIterator([]);
      mockQuery.mockReturnValue(mockIterator);

      await service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user');

      expect(mockQuery).toHaveBeenCalledWith(
        expect.objectContaining({
          options: expect.objectContaining({
            model: 'claude-opus-4-7',
          }),
        })
      );
    });

    describe("a discussion's own settings", () => {
      const HAIKU: DiscussionSettings = { model: 'claude-haiku-4-5-20251001', effortLevel: 'low', thinkingMode: 'disabled', sandboxed: true, editWithoutAsking: false, readAnywhere: false };

      /** A session that stays open after its first frames — its init by default — as a persistent one does. */
      function openSession(frames: Record<string, unknown>[] = [{ type: 'system', subtype: 'init', session_id: 'session-a', slash_commands: [] }]) {
        let release!: () => void;
        const held = new Promise<void>((resolve) => { release = resolve; });
        const iterator = {
          [Symbol.asyncIterator]: async function* (): AsyncGenerator<Record<string, unknown>> {
            yield* frames;
            await held;
            yield { type: 'result', subtype: 'success' };
          },
          interrupt: vi.fn(),
          supportedCommands: vi.fn().mockResolvedValue([]),
          supportedModels: vi.fn().mockResolvedValue([]),
          setModel: vi.fn().mockResolvedValue(undefined),
          applyFlagSettings: vi.fn().mockResolvedValue(undefined),
          setMaxThinkingTokens: vi.fn().mockResolvedValue(undefined),
          close: vi.fn(),
        };
        mockQuery.mockReturnValue(iterator);
        return { iterator, release };
      }

      it('start its session, not the ones last picked in the app', async () => {
        await configService.setSelectedModel('claude-opus-4-7');
        await configService.setEffortLevel('max');
        await configService.setThinkingMode('auto');
        mockQuery.mockReturnValue(createMockQueryIterator([]));

        await service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, HAIKU);

        const options = mockQuery.mock.calls[0][0].options;
        expect(options.model).toBe('claude-haiku-4-5-20251001');
        expect(options.effort).toBe('low');
        expect(options.thinking).toEqual({ type: 'disabled' });
      });

      it('leave a running session alone when another discussion picks different ones', async () => {
        const { iterator, release } = openSession();
        const first = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, HAIKU);
        await new Promise((resolve) => setTimeout(resolve, 50));

        // Picked in another discussion: the app's settings follow them.
        await configService.setSelectedModel('claude-opus-4-7');
        await configService.setEffortLevel('max');
        await configService.setThinkingMode('auto');
        await service.sendMessage(TEST_CONV_ID, 'Second', '/home/user', undefined, undefined, HAIKU);

        expect(iterator.setModel).not.toHaveBeenCalled();
        expect(iterator.applyFlagSettings).not.toHaveBeenCalled();
        expect(iterator.setMaxThinkingTokens).not.toHaveBeenCalled();
        release();
        await first.catch(() => {});
      });

      it("are applied to its running session when they change — effort, then thinking on and off", async () => {
        const { iterator, release } = openSession();
        const first = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, HAIKU);
        await new Promise((resolve) => setTimeout(resolve, 50));

        await service.sendMessage(TEST_CONV_ID, 'harder', '/home/user', undefined, undefined, { ...HAIKU, effortLevel: 'high' });
        expect(iterator.applyFlagSettings).toHaveBeenCalledWith({ effortLevel: 'high' });
        expect(iterator.setMaxThinkingTokens).not.toHaveBeenCalled();

        await service.sendMessage(TEST_CONV_ID, 'think', '/home/user', undefined, undefined, { ...HAIKU, effortLevel: 'high', thinkingMode: 'auto' });
        expect(iterator.setMaxThinkingTokens).toHaveBeenLastCalledWith(31999);

        await service.sendMessage(TEST_CONV_ID, 'stop', '/home/user', undefined, undefined, { ...HAIKU, effortLevel: 'high' });
        expect(iterator.setMaxThinkingTokens).toHaveBeenLastCalledWith(0);
        expect(iterator.applyFlagSettings).toHaveBeenCalledTimes(1);
        expect(iterator.setModel).not.toHaveBeenCalled();
        release();
        await first.catch(() => {});
      });

      /**
       * A session whose init names the concrete model it runs, as the real
       * CLI's does (2.1.280: `"model":"claude-opus-5-5"`, also with no model
       * asked for or an alias), and stays open.
       */
      function sessionReporting(model: string, ...then: Record<string, unknown>[]) {
        return openSession([{ type: 'system', subtype: 'init', session_id: 'session-a', slash_commands: [], model }, ...then]);
      }

      const modelNotes = () => mockSend.mock.calls.filter((call) => call[0] === IPC_CHANNELS.CLAUDE_SYSTEM_NOTE && String(call[2]).startsWith('Model'));

      it("leave the model alone, and say once which it is, when the default runs under the model Claude Code chose", async () => {
        const session = sessionReporting('claude-opus-5-5');
        const first = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, { ...HAIKU, model: '' });
        await new Promise((resolve) => setTimeout(resolve, 50));

        await service.sendMessage(TEST_CONV_ID, 'Second', '/home/user', undefined, undefined, { ...HAIKU, model: '' });
        await service.sendMessage(TEST_CONV_ID, 'Third', '/home/user', undefined, undefined, { ...HAIKU, model: '' });

        expect(session.iterator.setModel).not.toHaveBeenCalled();
        expect(modelNotes().map((call) => call[2])).toEqual(['Model: Opus 5.5 (chosen by Claude Code — no model pinned)']);
        session.release();
        await first.catch(() => {});
      });

      it('leave the model alone when an alias runs under its concrete model', async () => {
        const session = sessionReporting('claude-opus-5-5');
        const first = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, { ...HAIKU, model: 'opus' });
        await new Promise((resolve) => setTimeout(resolve, 50));

        await service.sendMessage(TEST_CONV_ID, 'Second', '/home/user', undefined, undefined, { ...HAIKU, model: 'opus' });

        expect(session.iterator.setModel).not.toHaveBeenCalled();
        session.release();
        await first.catch(() => {});
      });

      it('apply the model again at the next message when Claude Code runs another one than selected', async () => {
        const session = sessionReporting('claude-opus-5-5');
        const first = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, HAIKU);
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(modelNotes().map((call) => call[2])).toEqual([expect.stringContaining('Model mismatch')]);

        await service.sendMessage(TEST_CONV_ID, 'Second', '/home/user', undefined, undefined, HAIKU);
        expect(session.iterator.setModel).toHaveBeenCalledWith(HAIKU.model);

        // Applied: the next message leaves it alone.
        await service.sendMessage(TEST_CONV_ID, 'Third', '/home/user', undefined, undefined, HAIKU);
        expect(session.iterator.setModel).toHaveBeenCalledTimes(1);
        session.release();
        await first.catch(() => {});
      });

      it('apply the model again at the next message after Claude Code swapped it on a refusal', async () => {
        const session = sessionReporting(HAIKU.model, {
          type: 'system', subtype: 'model_refusal_fallback', session_id: 'session-a',
          original_model: HAIKU.model, fallback_model: 'claude-opus-5-5', api_refusal_category: 'cyber',
        });
        const first = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, HAIKU);
        await new Promise((resolve) => setTimeout(resolve, 50));

        await service.sendMessage(TEST_CONV_ID, 'Second', '/home/user', undefined, undefined, HAIKU);

        expect(session.iterator.setModel).toHaveBeenCalledWith(HAIKU.model);
        session.release();
        await first.catch(() => {});
      });

      it("takes its running session back to Claude Code's default model when it is unpinned", async () => {
        const { iterator, release } = openSession();
        const first = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, HAIKU);
        await new Promise((resolve) => setTimeout(resolve, 50));

        await service.sendMessage(TEST_CONV_ID, 'any model', '/home/user', undefined, undefined, { ...HAIKU, model: '' });

        expect(iterator.setModel).toHaveBeenCalledWith(undefined);
        release();
        await first.catch(() => {});
      });
    });

    it('should NOT pass model when selectedModel is empty (use SDK default)', async () => {
      await configService.setSelectedModel('');
      const mockIterator = createMockQueryIterator([]);
      mockQuery.mockReturnValue(mockIterator);

      await service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user');

      const queryOptions = mockQuery.mock.calls[0][0].options;
      expect(queryOptions.model).toBeUndefined();
    });

    it('should pass the selected model AND call setModel when resuming', async () => {
      await configService.setSelectedModel('claude-opus-4-7');

      // Create an iterator that yields init with session_id so sessionReady resolves
      let resolveWait!: () => void;
      const waitPromise = new Promise<void>((resolve) => { resolveWait = resolve; });
      const mockIterator = {
        [Symbol.asyncIterator]: async function* () {
          yield { type: 'system', subtype: 'init', session_id: 'resumed-session-id', slash_commands: [] };
          await waitPromise;
          yield { type: 'result', subtype: 'success' };
        },
        interrupt: vi.fn(),
        supportedCommands: vi.fn().mockResolvedValue([]),
        supportedModels: vi.fn().mockResolvedValue([]),
        setModel: vi.fn().mockResolvedValue(undefined),
        close: vi.fn(),
      };
      mockQuery.mockReturnValue(mockIterator);

      const sendPromise = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user', 'old-session-id');
      // Let the message loop process the init message and setModel to be called
      await new Promise(resolve => setTimeout(resolve, 50));

      // The selection is passed even when resuming. `--model` is documented as
      // "Model for the current session" with no resume carve-out; withholding
      // it meant the whole first turn of every resumed conversation ran on
      // whatever model the old session used.
      const queryOptions = mockQuery.mock.calls[0][0].options;
      expect(queryOptions.resume).toBe('old-session-id');
      expect(queryOptions.model).toBe('claude-opus-4-7');

      // setModel still runs after init, so the session converges on the
      // selection even if a CLI build ignores --model while resuming.
      expect(mockIterator.setModel).toHaveBeenCalledWith('claude-opus-4-7');

      // Clean up
      resolveWait();
      await sendPromise.catch(() => {});
    });

    it('should use resume when no model is explicitly selected', async () => {
      await configService.setSelectedModel('');
      const mockIterator = createMockQueryIterator([]);
      mockQuery.mockReturnValue(mockIterator);

      await service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user', 'old-session-id');

      const queryOptions = mockQuery.mock.calls[0][0].options;
      expect(queryOptions.model).toBeUndefined();
      expect(queryOptions.resume).toBe('old-session-id');
    });

    it('should call setModel() on existing session when model changes', async () => {
      // Start session with default model — use iterator that yields init then waits
      await configService.setSelectedModel('');
      let resolveFirst!: () => void;
      const waitPromise = new Promise<void>((resolve) => { resolveFirst = resolve; });
      const firstIterator = {
        [Symbol.asyncIterator]: async function* () {
          yield { type: 'system', subtype: 'init', session_id: 'test-session-456', slash_commands: [] };
          await waitPromise;
          yield { type: 'result', subtype: 'success' };
        },
        interrupt: vi.fn(),
        supportedCommands: vi.fn().mockResolvedValue([]),
        supportedModels: vi.fn().mockResolvedValue([]),
        setModel: vi.fn().mockResolvedValue(undefined),
        close: vi.fn(),
      };
      mockQuery.mockReturnValue(firstIterator);

      const firstPromise = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user');
      // Let the message loop process the init message
      await new Promise(resolve => setTimeout(resolve, 50));

      expect(mockQuery).toHaveBeenCalledTimes(1);

      // Change model to Opus
      await configService.setSelectedModel('claude-opus-4-7');

      // Send second message — should call setModel() on existing session
      await service.sendMessage(TEST_CONV_ID, 'Second message', '/home/user');

      // Should NOT have created a second query — reused existing session with setModel()
      expect(mockQuery).toHaveBeenCalledTimes(1);

      // setModel should have been called with the new model
      expect(firstIterator.setModel).toHaveBeenCalledWith('claude-opus-4-7');

      // Clean up
      resolveFirst();
      await firstPromise.catch(() => {});
    });

    it('should reuse existing session when model has NOT changed', async () => {
      // Start session with default model — use an iterator that yields init then waits
      await configService.setSelectedModel('');
      let resolveFirst!: () => void;
      const waitPromise = new Promise<void>((resolve) => { resolveFirst = resolve; });
      const firstIterator = {
        [Symbol.asyncIterator]: async function* () {
          // Yield an init message so sessionReady resolves
          yield { type: 'system', subtype: 'init', session_id: 'test-session-123', slash_commands: [] };
          // Then wait for cleanup
          await waitPromise;
          yield { type: 'result', subtype: 'success' };
        },
        interrupt: vi.fn(),
        supportedCommands: vi.fn().mockResolvedValue([]),
        supportedModels: vi.fn().mockResolvedValue([]),
        close: vi.fn(),
      };
      mockQuery.mockReturnValue(firstIterator);

      const firstPromise = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user');
      // Let the message loop process the init message
      await new Promise(resolve => setTimeout(resolve, 50));

      // Send second message with same model (still empty/default)
      await service.sendMessage(TEST_CONV_ID, 'Follow-up', '/home/user');

      // Should NOT have created a second query — reused existing session
      expect(mockQuery).toHaveBeenCalledTimes(1);

      // Clean up
      resolveFirst();
      await firstPromise.catch(() => {});
    });
  });

  // ===========================================================================
  // Session Lifecycle — session ID robustness through the whole conversation
  // ===========================================================================
  describe('ending a deleted conversation', () => {
    it('ends its session for good, so no process stays for a discussion that is gone', async () => {
      let release: () => void = () => {};
      const close = vi.fn(() => release());
      mockQuery.mockReturnValue({
        // eslint-disable-next-line require-yield
        [Symbol.asyncIterator]: async function* () {
          await new Promise<void>((resolve) => { release = resolve; });
        },
        interrupt: vi.fn(),
        supportedCommands: vi.fn().mockResolvedValue([]),
        close,
      });
      const sending = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user');
      await vi.waitFor(() => expect(service.isConversationActive(TEST_CONV_ID)).toBe(true));

      service.endConversation(TEST_CONV_ID);

      expect(close).toHaveBeenCalled();
      expect(service.isConversationActive(TEST_CONV_ID)).toBe(false);
      await sending;
    });

    it('is nothing to do when no session runs for it', () => {
      expect(() => service.endConversation('conv-never-started')).not.toThrow();
    });
  });

  describe('session lifecycle', () => {
    it('should emit session ID from init message to renderer', async () => {
      const mockIterator = createMockQueryIterator([
        { type: 'system', subtype: 'init', session_id: 'init-session-42', slash_commands: [], model: 'claude-3' },
        { type: 'result', subtype: 'success', num_turns: 1, duration_ms: 100 },
      ]);
      mockQuery.mockReturnValue(mockIterator);

      await service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user');

      await vi.waitFor(() => {
        expect(mockSend).toHaveBeenCalledWith(
          IPC_CHANNELS.CLAUDE_SESSION_ID,
          TEST_CONV_ID,
          'init-session-42'
        );
      });
    });

    it('should NOT emit session ID from error result messages', async () => {
      const mockIterator = createMockQueryIterator([
        { type: 'system', subtype: 'init', session_id: 'good-session', slash_commands: [] },
        { type: 'result', subtype: 'error_during_execution', session_id: 'stale-error-session', num_turns: 0, duration_ms: 0, is_error: true },
      ]);
      mockQuery.mockReturnValue(mockIterator);

      await service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user');

      await vi.waitFor(() => {
        expect(mockSend).toHaveBeenCalledWith(IPC_CHANNELS.CLAUDE_DONE, TEST_CONV_ID);
      });

      // Should have emitted the init session ID
      const sessionIdCalls = mockSend.mock.calls.filter(
        (call: unknown[]) => call[0] === IPC_CHANNELS.CLAUDE_SESSION_ID
      );
      expect(sessionIdCalls).toHaveLength(1);
      expect(sessionIdCalls[0][2]).toBe('good-session');
    });

    it('should not need --resume when session is still alive (multi-turn within same session)', async () => {
      let turnIndex = 0;
      const turnResolvers: (() => void)[] = [];

      const mockIterator = {
        [Symbol.asyncIterator]: async function* () {
          yield { type: 'system', subtype: 'init', session_id: 'persistent-session-789', slash_commands: [] };

          // Turn 1
          await new Promise<void>((resolve) => { turnResolvers.push(resolve); });
          yield { type: 'result', subtype: 'success', num_turns: 1, duration_ms: 100 };
          turnIndex++;

          // Turn 2
          await new Promise<void>((resolve) => { turnResolvers.push(resolve); });
          yield { type: 'result', subtype: 'success', num_turns: 2, duration_ms: 200 };
          turnIndex++;
        },
        interrupt: vi.fn(),
        supportedCommands: vi.fn().mockResolvedValue([]),
        supportedModels: vi.fn().mockResolvedValue([]),
        setModel: vi.fn().mockResolvedValue(undefined),
        close: vi.fn(),
      };
      mockQuery.mockReturnValue(mockIterator);

      // First message — creates session
      service.sendMessage(TEST_CONV_ID, 'First', '/home/user');
      await vi.waitFor(() => { expect(turnResolvers).toHaveLength(1); });
      turnResolvers[0]();

      await vi.waitFor(() => { expect(turnIndex).toBe(1); });

      expect(mockQuery).toHaveBeenCalledTimes(1);
      expect(service.isConversationActive(TEST_CONV_ID)).toBe(true);

      // Second message — reuses the SAME session, no new query()
      await service.sendMessage(TEST_CONV_ID, 'Second', '/home/user');
      await vi.waitFor(() => { expect(turnResolvers).toHaveLength(2); });
      turnResolvers[1]();

      await vi.waitFor(() => { expect(turnIndex).toBe(2); });

      // Still only one query() call — session was reused, no --resume
      expect(mockQuery).toHaveBeenCalledTimes(1);

      const queryOptions = mockQuery.mock.calls[0][0].options;
      expect(queryOptions.resume).toBeUndefined();
    });

    it('should use --resume only when session is dead (e.g. after app restart)', async () => {
      // Simulate first session that completes and dies (iterator exhausted)
      const firstIterator = createMockQueryIterator([
        { type: 'system', subtype: 'init', session_id: 'original-session', slash_commands: [] },
        { type: 'result', subtype: 'success', num_turns: 1, duration_ms: 100 },
      ]);
      mockQuery.mockReturnValue(firstIterator);

      await service.sendMessage(TEST_CONV_ID, 'First', '/home/user');

      // Wait for session to complete and be cleaned up
      await vi.waitFor(() => {
        expect(service.isConversationActive(TEST_CONV_ID)).toBe(false);
      });

      // Now simulate sending a message with a stored session ID (as after app restart)
      const secondIterator = createMockQueryIterator([
        { type: 'system', subtype: 'init', session_id: 'resumed-session', slash_commands: [] },
        { type: 'result', subtype: 'success', num_turns: 2, duration_ms: 200 },
      ]);
      mockQuery.mockReturnValue(secondIterator);

      await service.sendMessage(TEST_CONV_ID, 'After restart', '/home/user', 'original-session');

      // Should have created a NEW query with --resume
      expect(mockQuery).toHaveBeenCalledTimes(2);
      const secondQueryOptions = mockQuery.mock.calls[1][0].options;
      expect(secondQueryOptions.resume).toBe('original-session');
    });

    describe('a --resume that fails', () => {
      let configDir: string;

      beforeEach(() => {
        configDir = realFs.mkdtempSync(path.join(os.tmpdir(), 'cli-config-'));
        vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);
        mockQuery.mockReturnValue(createMockQueryIterator([
          { type: 'result', subtype: 'error_during_execution', error: 'No conversation found with session ID abc123', num_turns: 0, duration_ms: 0, is_error: true, session_id: 'stale-id' },
        ]));
      });

      afterEach(() => {
        vi.unstubAllEnvs();
        realFs.rmSync(configDir, { recursive: true, force: true });
      });

      it('reports the session gone when its transcript is gone, and keeps its id', async () => {
        await service.sendMessage(TEST_CONV_ID, 'Resume attempt', '/home/user', 'abc123');

        await vi.waitFor(() => {
          expect(mockSend).toHaveBeenCalledWith(IPC_CHANNELS.CLAUDE_SESSION_GONE, TEST_CONV_ID);
          expect(mockSend).toHaveBeenCalledWith(IPC_CHANNELS.CLAUDE_ERROR, TEST_CONV_ID, SESSION_GONE_NOTICE);
        });
        // Kept: the discussion is still known as gone after a restart.
        expect(mockSend).not.toHaveBeenCalledWith(IPC_CHANNELS.CLAUDE_SESSION_ID, TEST_CONV_ID, '');
      });

      it('keeps the session id and says so when the transcript is still there — never a fresh start', async () => {
        // On disk, but the resume failed all the same.
        const project = path.join(configDir, 'projects', 'some-project');
        realFs.mkdirSync(project, { recursive: true });
        realFs.writeFileSync(path.join(project, 'abc123.jsonl'), '');

        await service.sendMessage(TEST_CONV_ID, 'Resume attempt', '/home/user', 'abc123');

        await vi.waitFor(() => {
          expect(mockSend).toHaveBeenCalledWith(IPC_CHANNELS.CLAUDE_ERROR, TEST_CONV_ID, RESUME_FAILED_NOTICE);
        });
        expect(mockSend).not.toHaveBeenCalledWith(IPC_CHANNELS.CLAUDE_SESSION_ID, TEST_CONV_ID, '');
        expect(mockSend).not.toHaveBeenCalledWith(IPC_CHANNELS.CLAUDE_SESSION_GONE, TEST_CONV_ID);
      });
    });

    it('should keep session alive across multiple interrupt cycles', async () => {
      let turnIndex = 0;
      const turnResolvers: (() => void)[] = [];

      const mockIterator = {
        [Symbol.asyncIterator]: async function* () {
          yield { type: 'system', subtype: 'init', session_id: 'durable-session', slash_commands: [] };

          // Turn 1: will be interrupted
          await new Promise<void>((resolve) => { turnResolvers.push(resolve); });
          yield { type: 'result', subtype: 'success', num_turns: 0, duration_ms: 50 };
          turnIndex++;

          // Turn 2: will also be interrupted
          await new Promise<void>((resolve) => { turnResolvers.push(resolve); });
          yield { type: 'result', subtype: 'success', num_turns: 0, duration_ms: 50 };
          turnIndex++;

          // Turn 3: completes normally
          await new Promise<void>((resolve) => { turnResolvers.push(resolve); });
          yield { type: 'result', subtype: 'success', num_turns: 1, duration_ms: 100 };
          turnIndex++;
        },
        interrupt: vi.fn().mockImplementation(() => {
          const latest = turnResolvers[turnResolvers.length - 1];
          latest?.();
        }),
        supportedCommands: vi.fn().mockResolvedValue([]),
        supportedModels: vi.fn().mockResolvedValue([]),
        setModel: vi.fn().mockResolvedValue(undefined),
        close: vi.fn(),
      };
      mockQuery.mockReturnValue(mockIterator);

      // Turn 1
      service.sendMessage(TEST_CONV_ID, 'Message 1', '/home/user');
      await vi.waitFor(() => { expect(turnResolvers).toHaveLength(1); });

      // Interrupt turn 1
      await service.abort(TEST_CONV_ID);
      await vi.waitFor(() => { expect(turnIndex).toBe(1); });
      expect(service.isConversationActive(TEST_CONV_ID)).toBe(true);

      // Turn 2 — still same session
      await service.sendMessage(TEST_CONV_ID, 'Message 2', '/home/user');
      await vi.waitFor(() => { expect(turnResolvers).toHaveLength(2); });

      // Interrupt turn 2
      await service.abort(TEST_CONV_ID);
      await vi.waitFor(() => { expect(turnIndex).toBe(2); });
      expect(service.isConversationActive(TEST_CONV_ID)).toBe(true);

      // Turn 3 — still same session, completes normally
      await service.sendMessage(TEST_CONV_ID, 'Message 3', '/home/user');
      await vi.waitFor(() => { expect(turnResolvers).toHaveLength(3); });
      turnResolvers[2]();
      await vi.waitFor(() => { expect(turnIndex).toBe(3); });

      // Only ONE query() call across all 3 turns + 2 interrupts
      expect(mockQuery).toHaveBeenCalledTimes(1);
    });
  });

  // =========================================================================
  // mergeWithKnownModels — pure static method
  // =========================================================================
  describe('mergeWithKnownModels', () => {
    it('should deduplicate SDK models with dated IDs against catalog aliases', () => {
      const sdkModels = [
        { value: 'claude-opus-4-7-20260101', displayName: 'Opus 4.7', description: '' },
        { value: 'claude-sonnet-4-6-20260201', displayName: 'Sonnet 4.6', description: '' },
      ];
      const result = ClaudeCodeService.mergeWithKnownModels(sdkModels);

      const opusEntries = result.filter(m => m.value.includes('opus-4-7'));
      expect(opusEntries).toHaveLength(1);

      const sonnetEntries = result.filter(m => m.value.includes('sonnet-4-6'));
      expect(sonnetEntries).toHaveLength(1);
    });

    it('should enrich SDK models with catalog display names and context descriptions', () => {
      const sdkModels = [
        { value: 'claude-opus-4-7-20260101', displayName: 'raw-sdk-name', description: '' },
      ];
      const result = ClaudeCodeService.mergeWithKnownModels(sdkModels);

      const opus = result.find(m => m.value.includes('opus-4-7'));
      expect(opus!.displayName).toBe('Claude Opus 4.7');
      expect(opus!.description).toBe('1M context');
    });

    // The catalog enriches SDK rows; it must never invent rows of its own.
    // supportedModels() reflects what the account is entitled to run, so
    // appending every known model listed models the user does not have —
    // selecting one made the CLI silently fall back to a different model.
    // Cross-family phantoms were the original complaint: listing models the
    // account cannot run, which the CLI then silently swapped away from.
    it('should NOT add catalog models for families the SDK did not offer', () => {
      const sdkModels = [
        { value: 'claude-sonnet-4-6-20260201', displayName: 'Sonnet', description: '' },
      ];
      const result = ClaudeCodeService.mergeWithKnownModels(sdkModels);

      expect(result.find(m => m.value === 'claude-haiku-4-5')).toBeUndefined();
      expect(result.find(m => m.value === 'claude-opus-5')).toBeUndefined();
      expect(result.find(m => m.value === 'claude-fable-5')).toBeUndefined();
    });

    // The opposite error: supportedModels() can return only bare family
    // aliases, which left the picker offering families and no way to pin a
    // specific version.
    it('should offer catalog versions for families the SDK did offer', () => {
      const result = ClaudeCodeService.mergeWithKnownModels([
        { value: 'opus', displayName: 'Opus', description: '' },
      ]);

      expect(result.find(m => m.value === 'opus')).toBeDefined();
      expect(result.find(m => m.value === 'claude-opus-4-8')).toBeDefined();
      expect(result.find(m => m.value === 'claude-opus-4-7')).toBeDefined();
      // ...but still nothing from a family that was never offered.
      expect(result.find(m => m.value === 'claude-sonnet-4-6')).toBeUndefined();
      expect(result.find(m => m.value === 'claude-haiku-4-5')).toBeUndefined();
    });

    // Opus 5.5 reintroduced the minor segment after the Claude 5 generation
    // dropped it, so `claude-opus-5-5` has to rank above `claude-opus-5`
    // rather than beside it. It is also the row that only the catalog can
    // supply: supportedModels() returns bare aliases, so without a catalog
    // entry the newest Opus is unpinnable whenever the alias resolves
    // elsewhere.
    it('should offer Opus 5.5 above Opus 5 once Opus is available', () => {
      const result = ClaudeCodeService.mergeWithKnownModels([
        { value: 'opus', resolvedModel: 'claude-opus-5', displayName: 'Opus', description: '' },
      ]);

      const newest = result.find(m => m.value === 'claude-opus-5-5');
      expect(newest).toBeDefined();
      expect(newest!.displayName).toBe('Claude Opus 5.5');
      expect(newest!.description).toBe('1M context');

      const opusValues = result
        .filter(m => m.value.startsWith('claude-opus-'))
        .map(m => m.value);
      expect(opusValues.indexOf('claude-opus-5-5')).toBeLessThan(
        opusValues.indexOf('claude-opus-5'),
      );
    });

    // The payload CLI 2.1.280 returns, captured by calling supportedModels()
    // against the bundled binary. Still alias-only — the SDK never enumerates
    // versions — but two shapes changed from 2.1.220: the `opus` alias now
    // resolves to a context-variant ID (`claude-opus-5-5[1m]`), and the Fable
    // row is a versioned ID carrying a variant (`claude-fable-5-1[1m]`).
    const REAL_SDK_PAYLOAD_2_1_280 = [
      { value: 'default', resolvedModel: 'claude-opus-5-5[1m]', displayName: 'Default (recommended)', description: 'Opus 5.5 with 1M context · Best for everyday, complex tasks' },
      { value: 'opus[1m]', resolvedModel: 'claude-opus-5-5[1m]', displayName: 'Opus (1M context)', description: 'Opus 5.5 with 1M context · Best for everyday, complex tasks' },
      { value: 'claude-fable-5-1[1m]', resolvedModel: 'claude-fable-5-1', displayName: 'Fable', description: 'Fable 5.1 · Most capable for your hardest and longest-running tasks' },
      { value: 'sonnet', resolvedModel: 'claude-sonnet-5', displayName: 'Sonnet', description: 'Sonnet 5 · Efficient for routine tasks' },
      { value: 'haiku', resolvedModel: 'claude-haiku-4-5-20251001', displayName: 'Haiku', description: 'Haiku 4.5 · Fastest for quick answers' },
    ];

    // A context variant is not part of the model's identity — `claude-opus-5-5`
    // and `claude-opus-5-5[1m]` are the same model. Leaving `[1m]` on the
    // dedup key made the catalog's own Opus 5.5 row look like a different
    // model from the one the alias resolved to, listing it twice.
    it('does not list a model twice when the alias carries a context variant', () => {
      const result = ClaudeCodeService.mergeWithKnownModels(REAL_SDK_PAYLOAD_2_1_280);

      const opus55 = result.filter(m => isSameModel(m.value, 'claude-opus-5-5'));
      expect(opus55).toHaveLength(1);
      // The variant stays on the selectable value — it is what gets passed to
      // the CLI — even though it is not part of the identity.
      expect(opus55[0].value).toBe('claude-opus-5-5[1m]');
    });

    // The SDK labels its versioned Fable row "Fable", a family name. Every
    // other version row reads "Claude <Family> <version>", so passing that
    // through put a family label in the version submenu.
    it('labels every versioned row with its version, whatever the SDK called it', () => {
      const result = ClaudeCodeService.mergeWithKnownModels(REAL_SDK_PAYLOAD_2_1_280);

      expect(result.find(m => m.value === 'claude-fable-5-1[1m]')?.displayName)
        .toBe('Claude Fable 5.1');
      expect(result.find(m => m.value === 'claude-opus-5-5[1m]')?.displayName)
        .toBe('Claude Opus 5.5');
      // Alias rows carry no version, so the SDK's own wording is kept.
      expect(result.find(m => m.value === 'sonnet')?.displayName).toBe('Sonnet');
      expect(result.find(m => m.value === 'haiku')?.displayName).toBe('Haiku');
      expect(result.find(m => m.value === 'default')?.displayName).toBe('Default (recommended)');
    });

    // The effort picker is driven entirely by what the SDK reports per model,
    // so these fields have to survive the merge. Dropping them would silently
    // turn the picker off for every model.
    it('preserves the capability fields the SDK reports', () => {
      const result = ClaudeCodeService.mergeWithKnownModels([
        {
          value: 'opus[1m]',
          resolvedModel: 'claude-opus-5-5[1m]',
          displayName: 'Opus (1M context)',
          description: 'Opus 5.5 with 1M context',
          supportsEffort: true,
          supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
        },
      ]);

      const alias = result.find(m => m.value === 'opus[1m]');
      expect(alias?.supportsEffort).toBe(true);
      expect(alias?.supportedEffortLevels).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    });

    // The SDK describes only the version each alias resolves to. Without the
    // catalog's levels, pinning an older one hid the effort picker.
    it('gives the versions only the catalog knows their effort levels', () => {
      const result = ClaudeCodeService.mergeWithKnownModels(
        ['opus', 'sonnet'].map((value) => ({ value, displayName: value, description: '' })),
      );
      const row = (value: string) => result.find(m => m.value === value);

      expect(row('claude-opus-5-5')).toMatchObject({
        supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      });
      expect(row('claude-opus-4-6')?.supportedEffortLevels).toEqual(['low', 'medium', 'high', 'max']);
      expect(row('claude-sonnet-4-5')).toMatchObject({ supportsEffort: false, supportedEffortLevels: [] });
    });

    it.each([
      ['on its own row', { value: 'claude-opus-5-5' }],
      ['on the alias resolving to it', { value: 'opus', resolvedModel: 'claude-opus-5-5' }],
    ])("takes the SDK's word over the catalog's on effort, %s", (_, ids) => {
      const result = ClaudeCodeService.mergeWithKnownModels([
        { ...ids, displayName: 'Opus', description: '', supportsEffort: false },
      ]);

      const row = result.find(m => m.value === 'claude-opus-5-5');
      expect(row?.supportsEffort).toBe(false);
      expect(row?.supportedEffortLevels).toBeUndefined();
    });

    // Pinning the version an alias resolves to is the same model: without the
    // alias's capabilities on that row, the picker lost its effort levels.
    it("gives the version an alias resolves to the alias's capabilities", () => {
      const capabilities = {
        supportsEffort: true,
        supportedEffortLevels: ['low', 'high', 'max'] as EffortLevel[],
        supportsThinkingOff: false,
      };
      const result = ClaudeCodeService.mergeWithKnownModels([
        { value: 'opus', resolvedModel: 'claude-opus-9-9', displayName: 'Opus', description: '', ...capabilities },
      ]);

      expect(result.find(m => m.value === 'claude-opus-9-9')).toMatchObject(capabilities);
    });

    it("takes the SDK's word over the catalog's on turning thinking off", () => {
      const result = ClaudeCodeService.mergeWithKnownModels([
        { value: 'claude-opus-5-5', displayName: 'Opus', description: '', supportsThinkingOff: true },
      ]);

      expect(result.find(m => m.value === 'claude-opus-5-5')?.supportsThinkingOff).toBe(true);
    });

    it('keeps every family the 2.1.280 payload offers', () => {
      const result = ClaudeCodeService.mergeWithKnownModels(REAL_SDK_PAYLOAD_2_1_280);
      const families = new Set(
        result.map(m => familyKeyOf(m.value)).filter((f): f is string => !!f),
      );
      expect([...families].sort()).toEqual(['fable', 'haiku', 'opus', 'sonnet']);
    });

    // The payload CLI 2.1.356 returns, captured by calling supportedModels()
    // against the bundled binary with an API key.
    const REAL_SDK_PAYLOAD_2_1_356 = [
      { value: 'default', resolvedModel: 'claude-opus-5-6', displayName: 'Default (recommended)', description: 'Use the default model (currently Opus 5.6) · $4/$20 per Mtok' },
      { value: 'opus', resolvedModel: 'claude-opus-5-6', displayName: 'Opus', description: 'Opus 5.6 · For complex work and everyday tasks · $4/$20 per Mtok' },
      { value: 'fable', resolvedModel: 'claude-fable-5-2', displayName: 'Fable', description: 'Fable 5.2 · For your toughest challenges · $8/$40 per Mtok' },
      { value: 'sonnet', resolvedModel: 'claude-sonnet-5-6', displayName: 'Sonnet', description: 'Sonnet 5.6 · Most efficient for simpler tasks · $2/$10 per Mtok' },
      { value: 'haiku', resolvedModel: 'claude-haiku-5-5', displayName: 'Haiku', description: 'Haiku 5.5 · Fastest for quick answers · $0.10/$0.50 per Mtok ($0.50/$2.50 for prompts over 100k)' },
    ];

    // An alias resolves to the newest version only, so each version it moved
    // on from stays selectable through the catalog alone.
    it('offers the 5.6 models and still the versions the aliases moved on from', () => {
      const result = ClaudeCodeService.mergeWithKnownModels(REAL_SDK_PAYLOAD_2_1_356);
      const versionsOf = (family: string) => result
        .filter(m => m.value.startsWith(`claude-${family}-`))
        .map(m => [m.displayName, m.description]);

      expect(versionsOf('opus').slice(0, 3)).toEqual([
        ['Claude Opus 5.6', '1M context'],
        ['Claude Opus 5.5', '1M context'],
        ['Claude Opus 5', '1M context'],
      ]);
      expect(versionsOf('fable')).toEqual([
        ['Claude Fable 5.2', '1M context'],
        ['Claude Fable 5.1', '1M context'],
        ['Claude Fable 5', '1M context'],
      ]);
      expect(versionsOf('sonnet').slice(0, 3)).toEqual([
        ['Claude Sonnet 5.6', '1M context'],
        ['Claude Sonnet 5.5', '1M context'],
        ['Claude Sonnet 5', '1M context'],
      ]);
      expect(versionsOf('haiku')).toEqual([
        ['Claude Haiku 5.5', '1M context'],
        ['Claude Haiku 4.5', '200K context'],
      ]);
    });

    it('annotates a version newer than the catalog with the current 1M context', () => {
      const result = ClaudeCodeService.mergeWithKnownModels([
        { value: 'haiku', resolvedModel: 'claude-haiku-9-9', displayName: 'Haiku', description: '' },
      ]);

      expect(result.find(m => m.value === 'claude-haiku-9-9')?.description).toBe('1M context');
    });

    it("should surface an alias's resolvedModel as a selectable version", () => {
      const result = ClaudeCodeService.mergeWithKnownModels([
        { value: 'opus', resolvedModel: 'claude-opus-4-8', displayName: 'Opus', description: '' },
      ]);

      const resolved = result.find(m => m.value === 'claude-opus-4-8');
      expect(resolved).toBeDefined();
      expect(resolved!.displayName).toBe('Claude Opus 4.8');
    });

    // The exact payload supportedModels() returns on CLI 2.1.220, captured by
    // querying it directly. Note it contains NO versioned rows — only family
    // aliases — which is why the picker offered families and nothing else.
    const REAL_SDK_PAYLOAD = [
      { value: 'default', resolvedModel: 'claude-opus-5[1m]', displayName: 'Default (recommended)', description: 'Opus 5 with 1M context' },
      { value: 'opus[1m]', resolvedModel: 'claude-opus-5[1m]', displayName: 'Opus (1M context)', description: 'Opus 5 with 1M context' },
      { value: 'claude-fable-5[1m]', resolvedModel: 'claude-fable-5', displayName: 'Fable', description: 'Fable 5' },
      { value: 'sonnet', resolvedModel: 'claude-sonnet-5', displayName: 'Sonnet', description: 'Sonnet 5' },
      { value: 'haiku', resolvedModel: 'claude-haiku-4-5-20251001', displayName: 'Haiku', description: 'Haiku 4.5' },
    ];

    it('offers selectable versions for the real supportedModels() payload', () => {
      const result = ClaudeCodeService.mergeWithKnownModels(REAL_SDK_PAYLOAD);
      const values = result.map(m => m.value);

      // Every family the SDK offered is still present...
      expect(values).toContain('opus[1m]');
      expect(values).toContain('sonnet');
      expect(values).toContain('haiku');

      // ...and each now has concrete versions to pin, which the payload alone
      // provides none of.
      expect(values).toContain('claude-opus-5[1m]');   // from resolvedModel
      expect(values).toContain('claude-opus-4-8');     // from catalog
      expect(values).toContain('claude-sonnet-5');
      // Haiku's alias resolves to the dated snapshot, which IS that model —
      // the catalog's undated row is correctly deduped against it.
      expect(values).toContain('claude-haiku-4-5-20251001');
      expect(values).not.toContain('claude-haiku-4-5');
      expect(values).toContain('claude-fable-5[1m]');
    });

    it('keeps every offered family and invents none', () => {
      const result = ClaudeCodeService.mergeWithKnownModels(REAL_SDK_PAYLOAD);
      const families = new Set(
        result.map(m => familyKeyOf(m.value)).filter((f): f is string => !!f),
      );
      expect([...families].sort()).toEqual(['fable', 'haiku', 'opus', 'sonnet']);
    });

    it('should return nothing when the SDK reports nothing', () => {
      expect(ClaudeCodeService.mergeWithKnownModels([])).toEqual([]);
    });

    it('should preserve resolvedModel so alias rows can be matched', () => {
      const result = ClaudeCodeService.mergeWithKnownModels([
        { value: 'opus', resolvedModel: 'claude-opus-4-8', displayName: 'Opus', description: '' },
        { value: 'claude-opus-4-8', resolvedModel: 'claude-opus-4-8', displayName: 'x', description: '' },
      ]);
      expect(result.find(m => m.value === 'opus')?.resolvedModel).toBe('claude-opus-4-8');
      expect(result.find(m => m.value === 'claude-opus-4-8')?.resolvedModel).toBe('claude-opus-4-8');
    });

    it('should sort by family (Opus, Sonnet, Haiku) then version descending', () => {
      const sdkModels = [
        { value: 'claude-haiku-4-5', displayName: 'Haiku', description: '' },
        { value: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6', description: '' },
        { value: 'claude-opus-4-6', displayName: 'Opus 4.6', description: '' },
      ];
      const result = ClaudeCodeService.mergeWithKnownModels(sdkModels);
      const families = result.map(m => {
        const match = m.value.match(/claude-(\w+)-/);
        return match ? match[1] : 'unknown';
      });

      const firstOpus = families.indexOf('opus');
      const firstSonnet = families.indexOf('sonnet');
      const firstHaiku = families.indexOf('haiku');
      expect(firstOpus).toBeLessThan(firstSonnet);
      expect(firstSonnet).toBeLessThan(firstHaiku);
    });

    it('should sort versions descending within the same family', () => {
      const result = ClaudeCodeService.mergeWithKnownModels([
        { value: 'claude-opus-4-6', displayName: '', description: '' },
        { value: 'claude-opus-5', displayName: '', description: '' },
        { value: 'claude-opus-4-8', displayName: '', description: '' },
      ]);

      const opusModels = result.filter(m => m.value.includes('opus'));
      // Use the shared rank helper rather than a local regex: a two-segment
      // pattern scores every Claude 5 ID as 0 and would fail on claude-opus-5.
      const opusVersions = opusModels.map(m => modelVersionRank(m.value));
      for (let i = 1; i < opusVersions.length; i++) {
        expect(opusVersions[i - 1]).toBeGreaterThan(opusVersions[i]);
      }
    });

    it('should preserve SDK value (dated ID) when enriching with catalog data', () => {
      const sdkModels = [
        { value: 'claude-sonnet-4-5-20250929', displayName: 'raw', description: '' },
      ];
      const result = ClaudeCodeService.mergeWithKnownModels(sdkModels);

      const sonnet45 = result.find(m => m.value === 'claude-sonnet-4-5-20250929');
      expect(sonnet45).toBeDefined();
      expect(sonnet45!.displayName).toBe('Claude Sonnet 4.5');
    });

    it('should pass through unknown SDK models that are not in the catalog', () => {
      const sdkModels = [
        { value: 'claude-mystery-9-9', displayName: 'Mystery', description: 'experimental' },
      ];
      const result = ClaudeCodeService.mergeWithKnownModels(sdkModels);

      const mystery = result.find(m => m.value === 'claude-mystery-9-9');
      expect(mystery).toBeDefined();
      // The row survives with its own description — an unknown model is never
      // dropped or reworded into something the SDK did not say about it.
      expect(mystery!.description).toBe('experimental');
      // Its label is still derived from the version in the ID, the same rule
      // the catalog path applies (see the Sonnet 4.5 case above, where the
      // SDK's "raw" is replaced). The SDK names versioned rows after their
      // family — it returns claude-fable-5-1[1m] as plain "Fable" — so
      // trusting that label puts a family name in the version submenu.
      expect(mystery!.displayName).toBe('Claude Mystery 9.9');
    });
  });

  // ===========================================================================
  // A login that happens while conversations are already open
  // ===========================================================================
  describe('invalidateSessionAuth', () => {
    /**
     * Credentials reach the CLI as environment variables of its subprocess,
     * read once when that process is spawned. Nothing outside a process can
     * change its environment, so a conversation that was already open went on
     * using the account it started with — for the rest of the app's run,
     * because sessions are deliberately long-lived. Reported as discussions
     * keeping the old login after signing in.
     */
    const OLD_TOKEN =
      'sk-ant-oat01-valid-token-that-is-long-enough-to-pass-validation-requirements';
    const NEW_TOKEN =
      'sk-ant-oat01-the-new-accounts-token-also-long-enough-to-pass-validation';

    /** Send a message, let the turn finish, and wait until it has. */
    async function sendAndSettle(
      session: OpenSession,
      conversationId: string,
      text: string,
      resumeSessionId?: string,
    ): Promise<void> {
      // The renderer passes the conversation's stored SDK session id on every
      // send (useClaudeChat reads it from the conversations store), which is
      // what lets a replaced session carry on where it left off.
      const sent = service.sendMessage(
        conversationId, text, '/home/user/project', resumeSessionId,
      );
      await vi.waitFor(() => {
        expect(service.isConversationActive(conversationId)).toBe(true);
      });
      session.endTurn();
      await sent;
      await vi.waitFor(() => {
        expect(mockSend).toHaveBeenCalledWith(IPC_CHANNELS.CLAUDE_DONE, conversationId);
      });
    }

    beforeEach(async () => {
      await configService.setOAuthToken(OLD_TOKEN);
    });

    it('reuses a session while the login has not changed', async () => {
      // The behaviour the fix must not break: replacing a live session costs
      // a process start, and an unchanged login is no reason to.
      const session = openSession();
      mockQuery.mockReturnValue(session.iterator);

      await sendAndSettle(session, TEST_CONV_ID, 'first');
      await sendAndSettle(session, TEST_CONV_ID, 'second');

      expect(mockQuery).toHaveBeenCalledTimes(1);
      session.close();
    });

    it('ends an idle session straight away', async () => {
      const session = openSession();
      mockQuery.mockReturnValue(session.iterator);
      await sendAndSettle(session, TEST_CONV_ID, 'first');

      const result = service.invalidateSessionAuth('login');

      expect(result).toEqual({ ended: 1, deferred: 0 });
      expect(service.isConversationActive(TEST_CONV_ID)).toBe(false);
      session.close();
    });

    it('starts a new CLI process for the next message, carrying the new credentials', async () => {
      const first = openSession('sdk-session-old');
      mockQuery.mockReturnValue(first.iterator);
      await sendAndSettle(first, TEST_CONV_ID, 'before logging in');

      service.invalidateSessionAuth('login');
      await configService.setOAuthToken(NEW_TOKEN);

      const second = openSession('sdk-session-old');
      mockQuery.mockReturnValue(second.iterator);
      await sendAndSettle(second, TEST_CONV_ID, 'after logging in', 'sdk-session-old');

      expect(mockQuery).toHaveBeenCalledTimes(2);
      const env = mockQuery.mock.calls[1][0].options.env as Record<string, string>;
      // Either auth route is acceptable — a token in the environment, or a
      // config dir whose credentials file was just rewritten. What must not
      // happen is this process carrying the first one's token.
      expect(env['CLAUDE_CODE_OAUTH_TOKEN'] ?? env['CLAUDE_CONFIG_DIR']).toBeTruthy();
      expect(env['CLAUDE_CODE_OAUTH_TOKEN']).not.toBe(OLD_TOKEN);
      // And it resumes the conversation rather than starting it over, so
      // nothing of the context is lost by the swap.
      expect(mockQuery.mock.calls[1][0].options.resume).toBe('sdk-session-old');
      first.close();
      second.close();
    });

    it('leaves a session alone while it is mid-turn, and replaces it afterwards', async () => {
      // Killing it would abort whatever the user is running, background
      // agents included, to deliver a credential change that can wait a turn.
      // That turn finishes on the old login — unavoidable, its environment is
      // already set.
      // Declared the way the other pending-iterator tests do: onReady runs
      // synchronously inside the Promise constructor, so it is assigned by
      // the time the test calls it.
      let release: () => void;
      mockQuery.mockReturnValue(createPendingIterator((resolve) => { release = resolve; }));

      const inFlight = service.sendMessage(TEST_CONV_ID, 'working', '/home/user/project');
      await vi.waitFor(() => {
        expect(service.isConversationActive(TEST_CONV_ID)).toBe(true);
      });

      const result = service.invalidateSessionAuth('login');
      expect(result).toEqual({ ended: 0, deferred: 1 });
      expect(service.isConversationActive(TEST_CONV_ID)).toBe(true);

      release!();
      await inFlight;

      const next = openSession('sdk-busy');
      mockQuery.mockReturnValue(next.iterator);
      await sendAndSettle(next, TEST_CONV_ID, 'next turn', 'sdk-busy');

      // Two processes: the one that was busy, and its replacement, which
      // resumes rather than starting over.
      expect(mockQuery).toHaveBeenCalledTimes(2);
      expect(mockQuery.mock.calls[1][0].options.resume).toBe('sdk-busy');
      next.close();
    });

    it('invalidates every open conversation, not just the one on screen', async () => {
      const one = openSession('sdk-one');
      mockQuery.mockReturnValue(one.iterator);
      await sendAndSettle(one, 'conv-one', 'hello');
      const two = openSession('sdk-two');
      mockQuery.mockReturnValue(two.iterator);
      await sendAndSettle(two, 'conv-two', 'hello');

      const result = service.invalidateSessionAuth('logout');

      expect(result).toEqual({ ended: 2, deferred: 0 });
      expect(service.isConversationActive('conv-one')).toBe(false);
      expect(service.isConversationActive('conv-two')).toBe(false);
      one.close();
      two.close();
    });

    it('is harmless when nothing is open', () => {
      expect(service.invalidateSessionAuth('logout')).toEqual({ ended: 0, deferred: 0 });
    });

    /**
     * The account shown in Settings, so the user can check which one the app
     * is using. Its whole value is being right about the CURRENT login: an
     * email left over from before a login change would tell the user the
     * wrong thing at exactly the moment they are checking.
     */
    describe('the account behind the login', () => {
      /** What the CLI answers its initialize handshake with, this account in it. */
      function handshake(account: Record<string, unknown>) {
        return { commands: [], agents: [], models: [], output_style: 'default', available_output_styles: [], account };
      }

      /** A throwaway query that only completes its handshake, as the CLI does with no prompt. */
      function accountQuery(info: Record<string, unknown>) {
        return {
          [Symbol.asyncIterator]: async function* () { /* no turn ever runs */ },
          initializationResult: vi.fn().mockResolvedValue(handshake(info)),
        };
      }

      it('reads the email, plan and organization from the CLI', async () => {
        mockQuery.mockReturnValue(accountQuery({
          email: 'someone@example.com', subscriptionType: 'Claude Max',
          organization: 'Example Org', apiProvider: 'firstParty', tokenSource: 'claude.ai',
        }));

        expect(await service.getAccountInfo()).toEqual({
          email: 'someone@example.com', subscriptionType: 'Claude Max', organization: 'Example Org',
        });
        // A throwaway query, with the same credentials a turn would get.
        const env = mockQuery.mock.calls[0][0].options.env as Record<string, string>;
        expect(env['CLAUDE_CODE_OAUTH_TOKEN'] ?? env['CLAUDE_CONFIG_DIR']).toBeTruthy();
      });

      it("says when the login is a bare token, which names no account", async () => {
        // What the CLI reports for a setup-token login (2.1.280): only where
        // the token came from. Not a failed read — nothing can be read.
        mockQuery.mockReturnValue(accountQuery({ tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN', apiProvider: 'firstParty' }));

        expect(await service.getAccountInfo()).toEqual({ tokenOnly: true });
      });

      it('asks once per login, however often it is asked', async () => {
        const first = accountQuery({ email: 'someone@example.com' });
        mockQuery.mockReturnValue(first);

        const [a, b] = await Promise.all([service.getAccountInfo(), service.getAccountInfo()]);
        const c = await service.getAccountInfo();

        expect([a, b, c].map((x) => x?.email)).toEqual(Array(3).fill('someone@example.com'));
        expect(mockQuery).toHaveBeenCalledTimes(1);
      });

      it('asks again after the login changes, and never shows the old account', async () => {
        mockQuery.mockReturnValue(accountQuery({ email: 'old@example.com' }));
        expect((await service.getAccountInfo())?.email).toBe('old@example.com');

        service.invalidateSessionAuth('login');
        await configService.setOAuthToken(NEW_TOKEN);
        mockQuery.mockReturnValue(accountQuery({ email: 'new@example.com' }));

        expect((await service.getAccountInfo())?.email).toBe('new@example.com');
      });

      it('does not keep an answer that arrived after the login changed', async () => {
        let answer!: (info: Record<string, unknown>) => void;
        mockQuery.mockReturnValue({
          [Symbol.asyncIterator]: async function* () { /* no turn ever runs */ },
          initializationResult: vi.fn(() => new Promise((resolve) => { answer = resolve; })),
        });
        const slow = service.getAccountInfo();
        await vi.waitFor(() => expect(answer).toBeDefined());

        service.invalidateSessionAuth('login');
        answer(handshake({ email: 'old@example.com' }));
        await slow;

        mockQuery.mockReturnValue(accountQuery({ email: 'new@example.com' }));
        expect((await service.getAccountInfo())?.email).toBe('new@example.com');
      });

      it('asks a session running under the current login rather than starting a process', async () => {
        const session = openSession();
        const initializationResult = vi.fn().mockResolvedValue(handshake({ email: 'someone@example.com' }));
        Object.assign(session.iterator, { initializationResult });
        mockQuery.mockReturnValue(session.iterator);
        await sendAndSettle(session, TEST_CONV_ID, 'hello');

        expect((await service.getAccountInfo())?.email).toBe('someone@example.com');
        expect(initializationResult).toHaveBeenCalledTimes(1);
        expect(mockQuery).toHaveBeenCalledTimes(1);
        session.close();
      });

      it('does not ask a session left over from the previous login', async () => {
        // Mid-turn when the login changed, so it was kept for that turn —
        // and it is still the old account.
        const session = openSession();
        const stale = vi.fn().mockResolvedValue(handshake({ email: 'old@example.com' }));
        Object.assign(session.iterator, { initializationResult: stale });
        mockQuery.mockReturnValue(session.iterator);
        const sent = service.sendMessage(TEST_CONV_ID, 'long job', '/home/user/project');
        await vi.waitFor(() => expect(service.isConversationActive(TEST_CONV_ID)).toBe(true));
        service.invalidateSessionAuth('login');

        mockQuery.mockReturnValue(accountQuery({ email: 'new@example.com' }));
        expect((await service.getAccountInfo())?.email).toBe('new@example.com');
        expect(stale).not.toHaveBeenCalled();

        session.endTurn();
        await sent;
        session.close();
      });

      it('answers null when the CLI cannot say, and asks again next time', async () => {
        mockQuery.mockReturnValue({
          [Symbol.asyncIterator]: async function* () { /* no turn ever runs */ },
          initializationResult: vi.fn().mockRejectedValue(new Error('not logged in')),
        });
        expect(await service.getAccountInfo()).toBeNull();

        mockQuery.mockReturnValue(accountQuery({ email: 'someone@example.com' }));
        expect((await service.getAccountInfo())?.email).toBe('someone@example.com');
      });

      it('passes on only text, and nothing blank', async () => {
        mockQuery.mockReturnValue(accountQuery({ email: '  ', organization: 42, subscriptionType: 'Claude Pro' }));

        expect(await service.getAccountInfo()).toEqual({ subscriptionType: 'Claude Pro' });
      });

      it('answers null without starting anything when there is no login', async () => {
        await configService.logout();

        expect(await service.getAccountInfo()).toBeNull();
        expect(mockQuery).not.toHaveBeenCalled();
      });

      it('reads models, commands, agents and account from one handshake — one process, not one each', async () => {
        const initializationResult = vi.fn().mockResolvedValue({
          ...handshake({ email: 'someone@example.com' }),
          models: [{ value: 'claude-opus-4-7', displayName: 'Opus', description: '' }],
          commands: [{ name: 'review', description: 'Review', argumentHint: '' }],
          agents: [{ name: 'Explore', description: 'Explores', model: 'inherit' }],
        });
        mockQuery.mockReturnValue({
          [Symbol.asyncIterator]: async function* () { /* no turn ever runs */ },
          initializationResult,
        });

        // Asked for together, as the renderer does at startup.
        const [models, commands, agents, account] = await Promise.all([
          service.getModels(), service.getSlashCommands(), service.getAgents(), service.getAccountInfo(),
        ]);

        expect(models.map((m) => m.value)).toContain('claude-opus-4-7');
        expect(commands.map((c) => c.name)).toEqual(['review']);
        expect(agents.map((a) => a.name)).toEqual(['Explore']);
        expect(account?.email).toBe('someone@example.com');
        expect(mockQuery).toHaveBeenCalledTimes(1);
        expect(initializationResult).toHaveBeenCalledTimes(1);

        // Kept: asking again starts nothing.
        await service.getModels();
        await service.getSlashCommands();
        expect(mockQuery).toHaveBeenCalledTimes(1);
      });
    });

    /**
     * The tools every project has, in Settings: the claude.ai connectors and
     * the user-wide servers — how each stands, authorising a connector on
     * claude.ai, and turning one off for a project. Statuses are shaped as
     * mcpServerStatus() gave them on CLI 2.1.280.
     */
    describe('the tools every project has', () => {
      const PROJECT = '/home/user/project';
      /** Where they are read when no project is in question. */
      const TOOLS_CHECK = '/user-data/tools-check';

      function connector(name: string, status: string, extra: Record<string, unknown> = {}) {
        return { name: `claude.ai ${name}`, status, scope: 'claudeai', source: 'claudeai', config: { type: 'claudeai-proxy' }, ...extra };
      }
      function userServer(name: string, status: string, extra: Record<string, unknown> = {}) {
        return { name, status, scope: 'user', source: 'user', config: { type: 'stdio' }, ...extra };
      }
      const projectServer = { name: 'gsc', status: 'connected', scope: 'project', source: 'project', config: { type: 'stdio' } };

      /** A throwaway query whose status reads go through `reads` in turn, the last one repeating. */
      function statusQuery(reads: unknown[][], extra: Record<string, unknown> = {}) {
        let read = 0;
        return {
          [Symbol.asyncIterator]: async function* () { /* no turn ever runs */ },
          mcpServerStatus: vi.fn(async () => reads[Math.min(read++, reads.length - 1)]),
          ...extra,
        };
      }

      it("lists the account's connectors once fetched and tried, and the user-wide servers — no other — in the app's own folder", async () => {
        mockQuery.mockReturnValue(statusQuery([
          [userServer('notes', 'pending')],
          [projectServer, userServer('notes', 'connected'), connector('Claude Docs', 'pending'), connector('Gmail', 'needs-auth')],
          [projectServer, userServer('notes', 'connected', { tools: [{ name: 'find' }] }),
            connector('Claude Docs', 'connected', { tools: [{ name: 'read' }, { name: 'create' }] }), connector('Gmail', 'needs-auth')],
        ]));

        expect(await service.getGlobalToolStatuses()).toEqual([
          { name: 'notes', kind: 'user', status: 'connected', toolCount: 1 },
          { name: 'claude.ai Claude Docs', kind: 'connector', status: 'connected', toolCount: 2 },
          { name: 'claude.ai Gmail', kind: 'connector', status: 'needs-auth' },
        ]);
        expect(mockQuery).toHaveBeenCalledWith(expect.objectContaining({
          options: expect.objectContaining({ cwd: TOOLS_CHECK }),
        }));
      });

      it('waits for no connector without a claude.ai sign-in: an API key has none', async () => {
        await configService.setApiKey('sk-ant-api03-' + 'x'.repeat(90));
        await configService.setConfig({ authMethod: 'api-key' });
        const query = statusQuery([[userServer('notes', 'connected')]]);
        mockQuery.mockReturnValue(query);

        expect(await service.getGlobalToolStatuses()).toEqual([{ name: 'notes', kind: 'user', status: 'connected' }]);
        // Settled at the first answer, rather than after waiting for connectors.
        expect(query.mcpServerStatus).toHaveBeenCalledTimes(1);
      });

      it('reads a project as a session in it has them', async () => {
        mockQuery.mockReturnValue(statusQuery([[userServer('notes', 'disabled'), connector('Gmail', 'needs-auth')]]));

        expect(await service.getProjectToolStatuses(PROJECT)).toEqual([
          { name: 'notes', kind: 'user', status: 'disabled' },
          { name: 'claude.ai Gmail', kind: 'connector', status: 'needs-auth' },
        ]);
        expect(mockQuery).toHaveBeenCalledWith(expect.objectContaining({
          options: expect.objectContaining({ cwd: PROJECT }),
        }));
      });

      it('reconnects a connector authorised since in the open conversations still waiting on it', async () => {
        const session = openSession();
        const reconnectMcpServer = vi.fn().mockResolvedValue(undefined);
        Object.assign(session.iterator, {
          mcpServerStatus: vi.fn().mockResolvedValue([connector('Gmail', 'needs-auth'), connector('Drive', 'needs-auth')]),
          reconnectMcpServer,
        });
        mockQuery.mockReturnValue(session.iterator);
        await sendAndSettle(session, TEST_CONV_ID, 'hello');

        mockQuery.mockReturnValue(statusQuery([[connector('Gmail', 'connected'), connector('Drive', 'needs-auth')]]));
        await service.getGlobalToolStatuses();

        expect(reconnectMcpServer.mock.calls).toEqual([['claude.ai Gmail']]);
        session.close();
      });

      it("opens nothing but claude.ai's own page to authorise one", async () => {
        const mcpAuthenticate = vi.fn().mockResolvedValue({
          authUrl: 'https://claude.ai/api/organizations/org-1/mcp/start-auth/mcpsrv_1?product_surface=x',
          requiresUserAction: true, callbackExpected: false,
        });
        mockQuery.mockReturnValue(statusQuery([[connector('Gmail', 'needs-auth')]], { mcpAuthenticate }));

        expect(await service.getConnectorAuthPage('claude.ai Gmail'))
          .toBe('https://claude.ai/api/organizations/org-1/mcp/start-auth/mcpsrv_1?product_surface=x');
        expect(mcpAuthenticate).toHaveBeenCalledWith('claude.ai Gmail');

        mockQuery.mockReturnValue(statusQuery([[connector('Gmail', 'needs-auth')]], {
          mcpAuthenticate: vi.fn().mockResolvedValue({ authUrl: 'https://claude.ai.example.com/start' }),
        }));
        await expect(service.getConnectorAuthPage('claude.ai Gmail'))
          .rejects.toThrow('Claude Code gave no claude.ai page to authorise claude.ai Gmail.');
      });

      it('turns one off for the project, and in the open conversations of that project only', async () => {
        const here = openSession('sdk-here');
        const toggleHere = vi.fn().mockResolvedValue(undefined);
        Object.assign(here.iterator, { toggleMcpServer: toggleHere });
        mockQuery.mockReturnValue(here.iterator);
        await sendAndSettle(here, 'conv-here', 'hello');

        const elsewhere = openSession('sdk-elsewhere');
        const toggleElsewhere = vi.fn().mockResolvedValue(undefined);
        Object.assign(elsewhere.iterator, { toggleMcpServer: toggleElsewhere });
        mockQuery.mockReturnValue(elsewhere.iterator);
        const sent = service.sendMessage('conv-elsewhere', 'hello', '/home/user/other');
        await vi.waitFor(() => expect(service.isConversationActive('conv-elsewhere')).toBe(true));
        elsewhere.endTurn();
        await sent;

        const toggleMcpServer = vi.fn().mockResolvedValue(undefined);
        mockQuery.mockReturnValue(statusQuery(
          // Read before the toggle, which needs the server listed, and after it.
          [[connector('Gmail', 'needs-auth'), userServer('notes', 'connected')],
            [connector('Gmail', 'disabled'), userServer('notes', 'connected')]],
          { toggleMcpServer },
        ));

        expect(await service.setToolEnabledInProject(PROJECT, 'claude.ai Gmail', false)).toEqual([
          { name: 'claude.ai Gmail', kind: 'connector', status: 'disabled' },
          { name: 'notes', kind: 'user', status: 'connected' },
        ]);
        expect(toggleMcpServer).toHaveBeenCalledWith('claude.ai Gmail', false);
        expect(toggleHere).toHaveBeenCalledWith('claude.ai Gmail', false);
        expect(toggleElsewhere).not.toHaveBeenCalled();
        here.close();
        elsewhere.close();
      });

      it("says a project folder that is not there, rather than the CLI's words for it", async () => {
        vi.mocked(fs.promises.stat).mockRejectedValueOnce(ENOENT);

        await expect(service.getProjectToolStatuses('I:\\stand_alone')).rejects.toThrow(MISSING_FOLDER_NOTICE);
        expect(mockQuery).not.toHaveBeenCalled();
      });

      it('says why an action failed, rather than that nothing could start', async () => {
        mockQuery.mockReturnValue(statusQuery([[userServer('notes', 'connected'), connector('Gmail', 'needs-auth')]], {
          toggleMcpServer: vi.fn().mockRejectedValue(new Error('Server not found: notes')),
        }));

        await expect(service.setToolEnabledInProject(PROJECT, 'notes', false))
          .rejects.toThrow('Server not found: notes');
      });

      // The SDK takes `env` as the child's whole environment: given only the
      // sign-in, the CLI ran without PATH, HOME or the user's
      // CLAUDE_CONFIG_DIR — another config than its sessions read (found by
      // running the app on a scratch config folder).
      it('checks them with the whole environment, as a conversation runs with it, plus the sign-in', async () => {
        const saved = process.env.CLAUDE_CONFIG_DIR;
        process.env.CLAUDE_CONFIG_DIR = '/scratch/claude';
        try {
          mockQuery.mockReturnValue(statusQuery([[userServer('notes', 'connected'), connector('Gmail', 'needs-auth')]]));
          await service.getGlobalToolStatuses();

          const env = mockQuery.mock.calls[0]![0].options.env as Record<string, string>;
          expect(env.CLAUDE_CONFIG_DIR).toBe('/scratch/claude');
          expect(env.PATH).toBe(process.env.PATH);
          expect(env.CLAUDE_CODE_OAUTH_TOKEN).toMatch(/^sk-ant-oat01-/);
        } finally {
          if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
          else process.env.CLAUDE_CONFIG_DIR = saved;
        }
      });

      it('answers null without starting anything when there is no login', async () => {
        await configService.logout();

        expect(await service.getGlobalToolStatuses()).toBeNull();
        expect(await service.getProjectToolStatuses(PROJECT)).toBeNull();
        expect(mockQuery).not.toHaveBeenCalled();
      });
    });
  });

  // ===========================================================================
  // Session grants: kept by the app, matched by the CLI
  // ===========================================================================
  describe('session grants in the running session', () => {
    /** A session held open after its init, as a persistent one is; its canUseTool captured. */
    /**
     * A session whose first turn runs until released. `staysOpen`: then idle,
     * as a real session is between turns, until closed — not ended with its
     * turn.
     */
    function heldSession({ staysOpen = false }: { staysOpen?: boolean } = {}) {
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      let shut!: () => void;
      const closed = new Promise<void>((resolve) => { shut = resolve; });
      const iterator = {
        [Symbol.asyncIterator]: async function* (): AsyncGenerator<Record<string, unknown>> {
          yield { type: 'system', subtype: 'init', session_id: 'session-a', slash_commands: [] };
          await held;
          yield { type: 'result', subtype: 'success' };
          if (staysOpen) await closed;
        },
        interrupt: vi.fn(),
        supportedCommands: vi.fn().mockResolvedValue([]),
        supportedModels: vi.fn().mockResolvedValue([]),
        setModel: vi.fn().mockResolvedValue(undefined),
        applyFlagSettings: vi.fn().mockResolvedValue(undefined),
        setMaxThinkingTokens: vi.fn().mockResolvedValue(undefined),
        setPermissionMode: vi.fn().mockResolvedValue(undefined),
        close: vi.fn(() => shut()),
      };
      const captured: { canUseTool?: (...args: unknown[]) => Promise<unknown>; options?: Record<string, unknown> } = {};
      mockQuery.mockImplementation(({ options }) => {
        captured.canUseTool = options.canUseTool;
        captured.options = options;
        return iterator;
      });
      return { iterator, release, captured };
    }

    const signal = () => ({ aborted: false, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    const toolUses = () => mockSend.mock.calls.filter((call) => call[0] === IPC_CHANNELS.CLAUDE_TOOL_USE).map((call) => call[2]);

    async function start() {
      const session = heldSession();
      const sent = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user');
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { ...session, sent };
    }

    describe('in the shell sandbox', () => {
      const SANDBOXED: DiscussionSettings = { model: '', effortLevel: 'high', thinkingMode: 'auto', sandboxed: true, editWithoutAsking: false, readAnywhere: false };
      const UNSANDBOXED: DiscussionSettings = { ...SANDBOXED, sandboxed: false };
      const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

      it('starts a sandboxed discussion confined, its escapes refused and its commands still asked', async () => {
        await configService.setConfig({ sandbox: { enabledByDefault: true, editWithoutAskingByDefault: false, readAnywhereByDefault: false, allowedDomains: ['example.com'], allowWrite: ['/srv/cache'] } });
        const { release, captured } = heldSession();
        const sent = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, SANDBOXED);
        await tick();

        expect(captured.options?.sandbox).toEqual({
          enabled: true,
          failIfUnavailable: true,
          allowUnsandboxedCommands: false,
          autoAllowBashIfSandboxed: false,
          network: { allowedDomains: ['example.com'] },
          filesystem: { allowWrite: ['/srv/cache'] },
        });
        // Over stdin: on the command line, any user of the machine could read it.
        expect(captured.options?.settingsDelivery).toBe('initialize');
        release();
        await sent;
      });

      it('gives Claude Code the folders listed in Settings, which "edit without asking" and the sandbox cover', async () => {
        await configService.setConfig({ sandbox: { enabledByDefault: true, editWithoutAskingByDefault: false, readAnywhereByDefault: false, allowedDomains: [], allowWrite: ['/srv/cache', '/home/user'] } });
        const { release, captured } = heldSession();
        const sent = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, UNSANDBOXED);
        await tick();

        // The discussion's own folder is Claude Code's already.
        expect(captured.options?.additionalDirectories).toEqual(['/srv/cache']);
        release();
        await sent;
      });

      it("starts with the file protection on Claude's file tools: asked outside the folders, left to the mode inside", async () => {
        await configService.setConfig({ sandbox: { enabledByDefault: true, editWithoutAskingByDefault: false, readAnywhereByDefault: false, allowedDomains: [], allowWrite: ['/srv/cache'] } });
        const { release, captured } = heldSession();
        const sent = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, SANDBOXED);
        await tick();

        const [protection] = ((captured.options?.hooks as Record<string, unknown> | undefined)?.PreToolUse ?? []) as Array<{ matcher: string; hooks: Array<(input: unknown, id: undefined, options: { signal: AbortSignal }) => Promise<unknown>> }>;
        expect(protection.matcher).toBe('Write|Edit|NotebookEdit');
        const verdict = (file: string) => protection.hooks[0]({ hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: file } }, undefined, { signal: new AbortController().signal });
        await expect(verdict('/etc/passwd')).resolves.toMatchObject({ hookSpecificOutput: { permissionDecision: 'ask' } });
        await expect(verdict('/srv/cache/a.txt')).resolves.toEqual({});
        await expect(verdict('/home/user/src/a.ts')).resolves.toEqual({});
        // The schedules' hooks are kept beside it.
        expect(captured.options?.hooks).toHaveProperty('Stop');
        release();
        await sent;
      });

      it('starts the session again, resuming, once the listed folders change, and not before', async () => {
        const first = heldSession({ staysOpen: true });
        const sent = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, UNSANDBOXED);
        await tick();
        first.release();
        await tick();
        const same = service.sendMessage(TEST_CONV_ID, 'Same folders', '/home/user', undefined, undefined, UNSANDBOXED);
        await tick();
        expect(mockQuery).toHaveBeenCalledTimes(1);

        await configService.setConfig({ sandbox: { enabledByDefault: true, editWithoutAskingByDefault: false, readAnywhereByDefault: false, allowedDomains: [], allowWrite: ['/srv/new'] } });
        const second = heldSession();
        const next = service.sendMessage(TEST_CONV_ID, 'Again', '/home/user', undefined, undefined, UNSANDBOXED);
        await tick();

        expect(mockQuery).toHaveBeenCalledTimes(2);
        expect(second.captured.options).toMatchObject({ resume: 'session-a', additionalDirectories: ['/srv/new'] });
        first.release();
        second.release();
        await Promise.all([sent, same, next]);
      });

      it('starts an unsandboxed discussion with the sandbox off, whatever the user\'s own settings say', async () => {
        const { release, captured } = heldSession();
        const sent = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, UNSANDBOXED);
        await tick();

        expect(captured.options?.sandbox).toEqual({ enabled: false });
        release();
        await sent;
      });

      it('starts a new discussion sandboxed by default on Linux, from the app setting', async () => {
        const { release, captured } = heldSession();
        const sent = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user');
        await tick();

        expect(captured.options?.sandbox).toMatchObject({ enabled: true });
        release();
        await sent;
      });

      it('does not start a sandboxed discussion whose sandbox cannot run, and says what to install', async () => {
        const noTools = realFs.mkdtempSync(path.join(os.tmpdir(), 'philibert-no-tools-'));
        onTestFinished(() => realFs.rmSync(noTools, { recursive: true, force: true }));
        process.env.PATH = noTools;

        await service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, SANDBOXED);

        expect(mockQuery).not.toHaveBeenCalled();
        const errors = mockSend.mock.calls.filter((call) => call[0] === IPC_CHANNELS.CLAUDE_ERROR).map((call) => call[2]);
        expect(errors).toEqual([expect.stringContaining('bwrap and socat are not installed')]);
        expect(errors[0]).toContain('turn the sandbox off for this discussion');
      });

      /** A sandboxed session running, then the next message sent with the settings given; the session that takes it. */
      /**
       * A first turn, over — nothing runs in its session that a new start
       * would stop — then the next message, sent with `settings`.
       */
      async function nextMessageWith(settings: DiscussionSettings) {
        const first = heldSession({ staysOpen: true });
        const sent = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, SANDBOXED);
        await tick();
        first.release();
        await tick();
        const second = heldSession();
        const again = service.sendMessage(TEST_CONV_ID, 'Next', '/home/user', undefined, undefined, settings);
        await tick();
        const done = async () => {
          first.release();
          second.release();
          await Promise.all([sent.catch(() => {}), again.catch(() => {})]);
        };
        return { first, second, done };
      }

      it('starts the session again, resuming it, when the discussion leaves the sandbox', async () => {
        const { first, second, done } = await nextMessageWith(UNSANDBOXED);

        // Its turn is the new session's, and still counted as running.
        const running = mockSend.mock.calls.filter((call) => call[0] === IPC_CHANNELS.CLAUDE_ACTIVE_QUERIES).at(-1);
        expect(running?.[4]).toEqual([TEST_CONV_ID]);
        expect(mockQuery).toHaveBeenCalledTimes(2);
        expect(first.iterator.close).toHaveBeenCalled();
        expect(second.captured.options).toMatchObject({ resume: 'session-a', sandbox: { enabled: false } });
        await done();
      });

      // Measured in the app: the replaced session's message loop ended as the
      // new one started, and cleaned up the new one — killing its CLI.
      it('leaves the new session running when the one it replaced winds down', async () => {
        const { first, second, done } = await nextMessageWith(UNSANDBOXED);
        const dones = () => mockSend.mock.calls.filter((call) => call[0] === IPC_CHANNELS.CLAUDE_DONE && call[1] === TEST_CONV_ID).length;
        const donesBefore = dones();

        first.release();
        await tick();

        expect(second.iterator.close).not.toHaveBeenCalled();
        // Nor is the new session's turn, still running, said to be over.
        expect(dones()).toBe(donesBefore);
        const running = mockSend.mock.calls.filter((call) => call[0] === IPC_CHANNELS.CLAUDE_ACTIVE_QUERIES).at(-1);
        expect(running?.[4]).toEqual([TEST_CONV_ID]);
        const third = heldSession();
        const after = service.sendMessage(TEST_CONV_ID, 'Third', '/home/user', undefined, undefined, UNSANDBOXED);
        await tick();
        expect(mockQuery).toHaveBeenCalledTimes(2);
        third.release();
        await done();
        await after.catch(() => {});
      });

      it('keeps the session when nothing of its sandbox changed', async () => {
        const { done } = await nextMessageWith(SANDBOXED);

        expect(mockQuery).toHaveBeenCalledTimes(1);
        await done();
      });

      it('starts it again too when the sites it may reach change', async () => {
        const first = heldSession({ staysOpen: true });
        const sent = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, SANDBOXED);
        await tick();
        first.release();
        await tick();

        await configService.setConfig({ sandbox: { enabledByDefault: true, editWithoutAskingByDefault: false, readAnywhereByDefault: false, allowedDomains: ['example.org'], allowWrite: [] } });
        const second = heldSession();
        const again = service.sendMessage(TEST_CONV_ID, 'Next', '/home/user', undefined, undefined, SANDBOXED);
        await tick();

        expect(mockQuery).toHaveBeenCalledTimes(2);
        expect(second.captured.options?.sandbox).toMatchObject({ network: { allowedDomains: ['example.org'] } });
        first.release();
        second.release();
        await Promise.all([sent.catch(() => {}), again.catch(() => {})]);
      });

      it('adds the project\'s own sites and folders to a discussion in that project, and not to one in another', async () => {
        await configService.setConfig({
          sandbox: { enabledByDefault: true, editWithoutAskingByDefault: false, readAnywhereByDefault: false, allowedDomains: ['example.com'], allowWrite: ['/srv/cache'] },
          projectSandboxes: { '/home/user/a': { allowedDomains: ['a.example', 'example.com'], allowWrite: ['/srv/a-data'] } },
        });
        const inA = heldSession();
        const sentA = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user/a', undefined, undefined, SANDBOXED);
        await tick();
        const inB = heldSession();
        const sentB = service.sendMessage('conv-in-b', 'Hello', '/home/user/b', undefined, undefined, SANDBOXED);
        await tick();

        expect(inA.captured.options?.sandbox).toMatchObject({
          network: { allowedDomains: ['example.com', 'a.example'] },
          filesystem: { allowWrite: ['/srv/cache', '/srv/a-data'] },
        });
        expect(inB.captured.options?.sandbox).toMatchObject({
          network: { allowedDomains: ['example.com'] },
          filesystem: { allowWrite: ['/srv/cache'] },
        });
        inA.release();
        inB.release();
        await Promise.all([sentA, sentB]);
      });

      it('starts a discussion again when its project\'s own folders change', async () => {
        const first = heldSession({ staysOpen: true });
        const sent = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user/a', undefined, undefined, SANDBOXED);
        await tick();
        first.release();
        await tick();

        await configService.setConfig({ projectSandboxes: { '/home/user/a': { allowedDomains: [], allowWrite: ['/srv/a-data'] } } });
        const second = heldSession();
        const again = service.sendMessage(TEST_CONV_ID, 'Next', '/home/user/a', undefined, undefined, SANDBOXED);
        await tick();

        expect(mockQuery).toHaveBeenCalledTimes(2);
        expect(second.captured.options?.sandbox).toMatchObject({ filesystem: { allowWrite: ['/srv/a-data'] } });
        first.release();
        second.release();
        await Promise.all([sent.catch(() => {}), again.catch(() => {})]);
      });

      it('approves a sandboxed command that asked to leave the sandbox without the request, and says so on its card', async () => {
        const { release, captured } = heldSession();
        const sent = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, SANDBOXED);
        await tick();

        const asked = captured.canUseTool!('Bash', { command: 'touch ~/x', dangerouslyDisableSandbox: true }, { signal: signal() });
        await new Promise((resolve) => setImmediate(resolve));
        const [action] = toolUses();
        expect(action.shell).toEqual({ sandboxed: true, escapeRefused: true });
        expect(action.input).toEqual({ command: 'touch ~/x' });

        await service.approveAction(TEST_CONV_ID, action.id);
        expect(await asked).toEqual({ behavior: 'allow', updatedInput: { command: 'touch ~/x' } });
        release();
        await sent;
      });

      // Reported: "any task shows Done instantly when still running" — the
      // call was said executed the moment it was allowed.
      it('says an allowed call is allowed, not done: its result ends it', async () => {
        const { release, captured } = heldSession();
        const sent = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, SANDBOXED);
        await tick();

        const asked = captured.canUseTool!('Bash', { command: 'sleep 45' }, { signal: signal() });
        await new Promise((resolve) => setImmediate(resolve));
        const [action] = toolUses();
        mockSend.mockClear();

        await service.approveAction(TEST_CONV_ID, action.id);
        await asked;
        expect(mockSend).toHaveBeenCalledWith(IPC_CHANNELS.CLAUDE_TOOL_ALLOWED, TEST_CONV_ID, action.id, 'approved');
        expect(mockSend).not.toHaveBeenCalledWith(IPC_CHANNELS.CLAUDE_TOOL_ALLOWED, TEST_CONV_ID, action.id, 'executed');
        release();
        await sent;
      });

      it('passes the request on, and says the command is unrestricted, in a discussion out of the sandbox', async () => {
        const { release, captured } = heldSession();
        const sent = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, UNSANDBOXED);
        await tick();

        const asked = captured.canUseTool!('Bash', { command: 'touch ~/x', dangerouslyDisableSandbox: true }, { signal: signal() });
        await new Promise((resolve) => setImmediate(resolve));
        const [action] = toolUses();
        expect(action.shell).toEqual({ sandboxed: false });

        await service.approveAction(TEST_CONV_ID, action.id);
        expect(await asked).toEqual({ behavior: 'allow', updatedInput: { command: 'touch ~/x', dangerouslyDisableSandbox: true } });
        release();
        await sent;
      });

      it('grants a host asked for by a sandboxed command as its WebFetch domain rule, every host only when chosen', async () => {
        const { iterator, release, captured } = heldSession();
        const sent = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, SANDBOXED);
        await tick();

        const asked = captured.canUseTool!('SandboxNetworkAccess', { host: 'example.com' }, {
          signal: signal(),
          suggestions: [{ type: 'addRules', rules: [{ toolName: 'WebFetch', ruleContent: 'domain:example.com' }], behavior: 'allow', destination: 'localSettings' }],
        });
        await new Promise((resolve) => setImmediate(resolve));
        const [action] = toolUses();
        expect(action.description).toBe('Network access: example.com');
        expect(action.networkHost).toBe('example.com');
        expect(action.permissionInfo.scopeOptions.map((o: { scope: string; variant?: string }) => [o.scope, o.variant ?? null]))
          .toEqual([['session', null], ['session', 'all-network'], ['project', null], ['project', 'all-network']]);
        expect(action.permissionInfo.scopeOptions.map((o: { label: string }) => o.label)).toEqual([
          'Allow example.com in this discussion',
          'Allow any site in this discussion',
          'Allow example.com in this project',
          'Allow any site in this project',
        ]);

        await service.approveAction(TEST_CONV_ID, action.id, undefined, true, 'session');
        expect(iterator.applyFlagSettings).toHaveBeenLastCalledWith({ permissions: { allow: ['WebFetch(domain:example.com)'] } });
        expect((await asked as { updatedPermissions?: unknown }).updatedPermissions).toBeUndefined();
        expect(service.getSessionPermissions(TEST_CONV_ID).map((e) => e.kind === 'rule' && e.toolName)).toEqual(['WebFetch']);
        release();
        await sent;
      });

      describe('every host saved for the project, until the session starts again', () => {
        async function savedAllSites() {
          const session = heldSession({ staysOpen: true });
          const sent = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, SANDBOXED);
          await tick();
          const asked = session.captured.canUseTool!('SandboxNetworkAccess', { host: 'example.com' }, { signal: signal() });
          await new Promise((resolve) => setImmediate(resolve));
          await service.approveAction(TEST_CONV_ID, toolUses()[0].id, undefined, true, 'project', 'all-network');
          await asked;
          return { ...session, sent };
        }

        it('is taken from the running session when it is removed from the project', async () => {
          const { iterator, release, sent } = await savedAllSites();
          mockDialog.showMessageBox.mockResolvedValue({ response: 1 });

          await service.projectPermissionRevoked('/home/user', 'rule', 'WebFetch(domain:*)', vi.fn());

          expect(iterator.applyFlagSettings).toHaveBeenLastCalledWith({ permissions: { allow: [] } });
          release();
          await sent;
        });

        it('is given back to it when the removal is kept', async () => {
          const { iterator, release, sent } = await savedAllSites();
          mockDialog.showMessageBox.mockResolvedValue({ response: 0 });
          const restore = vi.fn();

          await service.projectPermissionRevoked('/home/user', 'rule', 'WebFetch(domain:*)', restore);

          expect(restore).toHaveBeenCalledTimes(1);
          expect(iterator.applyFlagSettings).toHaveBeenLastCalledWith({ permissions: { allow: ['WebFetch(domain:*)'] } });
          release();
          await sent;
        });

        it('stays out of the session when another project permission is removed', async () => {
          const { iterator, release, sent } = await savedAllSites();
          mockDialog.showMessageBox.mockResolvedValue({ response: 1 });

          await service.projectPermissionRevoked('/home/user', 'rule', 'WebFetch(domain:example.com)', vi.fn());

          expect(iterator.applyFlagSettings).toHaveBeenLastCalledWith({ permissions: { allow: ['WebFetch(domain:*)'] } });
          release();
          await sent;
        });
      });

      it('grants every host for the session as a rule the CLI matches, and revoking it takes it back', async () => {
        const { iterator, release, captured } = heldSession();
        const sent = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, SANDBOXED);
        await tick();

        const asked = captured.canUseTool!('SandboxNetworkAccess', { host: 'example.com' }, { signal: signal() });
        await new Promise((resolve) => setImmediate(resolve));
        const [action] = toolUses();

        await service.approveAction(TEST_CONV_ID, action.id, undefined, true, 'session', 'all-network');
        expect(iterator.applyFlagSettings).toHaveBeenLastCalledWith({ permissions: { allow: ['WebFetch(domain:*)'] } });
        expect((await asked as { updatedPermissions?: unknown }).updatedPermissions).toBeUndefined();
        const [grant] = service.getSessionPermissions(TEST_CONV_ID);
        // Granted inside the sandbox, as all that is: leaving it asks again.
        expect(grant).toMatchObject({ kind: 'rule', toolName: 'WebFetch', ruleContent: 'domain:*', sandboxed: true });

        await service.revokeSessionPermission(TEST_CONV_ID, grant.id);
        expect(iterator.applyFlagSettings).toHaveBeenLastCalledWith({ permissions: { allow: [] } });
        release();
        await sent;
      });

      it('saves every host for the project as the rule alone, given back for the CLI to write, and in force from a new start once the turn is over', async () => {
        const { iterator, release, captured } = heldSession({ staysOpen: true });
        const sent = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, SANDBOXED);
        await tick();

        const asked = captured.canUseTool!('SandboxNetworkAccess', { host: 'example.com' }, { signal: signal() });
        await new Promise((resolve) => setImmediate(resolve));
        const [action] = toolUses();

        await service.approveAction(TEST_CONV_ID, action.id, undefined, true, 'project', 'all-network');
        expect((await asked as { updatedPermissions?: unknown }).updatedPermissions).toEqual([
          { type: 'addRules', rules: [{ toolName: 'WebFetch', ruleContent: 'domain:*' }], behavior: 'allow', destination: 'localSettings' },
        ]);
        // One permission, the project's: not listed for the session too.
        expect(service.getSessionPermissions(TEST_CONV_ID)).toEqual([]);
        // But given to the running session, which does not read the file
        // before its new start: the CLI asked for the next host the same
        // command reached (rc.18). A session rule, the CLI's to match under
        // its own deny, ask and managed-policy rules.
        expect(iterator.applyFlagSettings).toHaveBeenLastCalledWith({ permissions: { allow: ['WebFetch(domain:*)'] } });
        // The running sandbox does not take a settings-file rule in (measured):
        // the session starts again once its turn is over, and reads it.
        expect(iterator.close).not.toHaveBeenCalled();
        release();
        await tick();
        expect(iterator.close).toHaveBeenCalled();
        await sent;
      });

      it('saves a host for the project as the same rule, given back for the CLI to write', async () => {
        const { release, captured } = heldSession();
        const sent = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, SANDBOXED);
        await tick();

        const asked = captured.canUseTool!('SandboxNetworkAccess', { host: 'example.com' }, { signal: signal() });
        await new Promise((resolve) => setImmediate(resolve));
        const [action] = toolUses();

        await service.approveAction(TEST_CONV_ID, action.id, undefined, true, 'project');
        expect((await asked as { updatedPermissions?: unknown }).updatedPermissions).toEqual([
          { type: 'addRules', rules: [{ toolName: 'WebFetch', ruleContent: 'domain:example.com' }], behavior: 'allow', destination: 'localSettings' },
        ]);
        release();
        await sent;
      });

      /** A session whose messages the test hands it, one by one. */
      function fedSession() {
        const queue: Record<string, unknown>[] = [];
        let wake: (() => void) | null = null;
        let ended = false;
        const iterator = {
          [Symbol.asyncIterator]: async function* (): AsyncGenerator<Record<string, unknown>> {
            yield { type: 'system', subtype: 'init', session_id: 'session-a', slash_commands: [] };
            for (;;) {
              while (queue.length > 0) yield queue.shift()!;
              if (ended) return;
              await new Promise<void>((resolve) => { wake = resolve; });
            }
          },
          interrupt: vi.fn(), supportedCommands: vi.fn().mockResolvedValue([]), supportedModels: vi.fn().mockResolvedValue([]),
          setModel: vi.fn().mockResolvedValue(undefined), applyFlagSettings: vi.fn().mockResolvedValue(undefined),
          setMaxThinkingTokens: vi.fn().mockResolvedValue(undefined), setPermissionMode: vi.fn().mockResolvedValue(undefined), close: vi.fn(),
        };
        const captured: { canUseTool?: (...args: unknown[]) => Promise<unknown> } = {};
        mockQuery.mockImplementation(({ options }) => { captured.canUseTool = options.canUseTool; return iterator; });
        const feed = async (...messages: Record<string, unknown>[]) => {
          queue.push(...messages);
          wake?.();
          await tick();
        };
        const end = async () => { await feed({ type: 'result', subtype: 'success' }); ended = true; wake?.(); };
        return { feed, end, captured, iterator };
      }

      describe('a network ask, once no command is left waiting on it', () => {

        const command = (id: string, cmd = 'pip download falconpy') =>
          ({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command: cmd } }] } });
        const result = (id: string) =>
          ({ type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ProxyError: timed out' }] } });
        const liveTasks = (count: number) => ({
          type: 'system', subtype: 'background_tasks_changed',
          tasks: Array.from({ length: count }, (_, i) => ({ task_id: `b${i}`, task_type: 'local_bash', description: 'download' })),
        });
        const expired = () => mockSend.mock.calls.filter((call) => call[0] === IPC_CHANNELS.CLAUDE_ACTION_EXPIRED).map((call) => call[2]);
        const notes = () => mockSend.mock.calls.filter((call) => call[0] === IPC_CHANNELS.CLAUDE_SYSTEM_NOTE).map((call) => call[2]);

        async function asking() {
          const session = fedSession();
          const sent = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, SANDBOXED);
          await tick();
          await session.feed(command('toolu_pip'));
          const asked = session.captured.canUseTool!('SandboxNetworkAccess', { host: 'pypi.org' }, { signal: signal() });
          await tick();
          const [action] = toolUses();
          return { ...session, sent, asked, action };
        }

        it('is announced as a network ask (what that notification says: NotificationService.test)', async () => {
          const { end, sent, action } = await asking();

          expect(action.networkHost).toBe('pypi.org');
          expect(mockNotificationService.showAsk).toHaveBeenCalledWith(TEST_CONV_ID, action);
          await end();
          await sent;
        });

        it('is answered not allowed when the command that asked ends, its card and notification taken away, and the discussion told', async () => {
          const { feed, end, sent, asked, action } = await asking();

          await feed(result('toolu_pip'));

          expect(await asked).toEqual({ behavior: 'deny', message: 'Not answered while a command was waiting for it.' });
          expect(expired()).toEqual([action.id]);
          expect(mockNotificationService.closeNetworkRequest).toHaveBeenCalledWith(action.id);
          expect(notes()).toEqual([
            'Network access to pypi.org was not answered before the command that asked had finished, so it was not allowed. A command that tries again will ask again.',
          ]);
          await end();
          await sent;
        });

        it('stays while another command still runs, and goes when that one ends too', async () => {
          const { feed, end, sent, action } = await asking();
          await feed(command('toolu_other', 'npm test'));

          await feed(result('toolu_pip'));
          expect(expired()).toEqual([]);

          await feed(result('toolu_other'));
          expect(expired()).toEqual([action.id]);
          await end();
          await sent;
        });

        it('stays while the command runs on in the background, and goes when its task ends', async () => {
          const { feed, end, sent, action } = await asking();

          // Its task is live before its call's result says it went to the background (measured).
          await feed(liveTasks(1), result('toolu_pip'));
          expect(expired()).toEqual([]);

          await feed(liveTasks(0));
          expect(expired()).toEqual([action.id]);
          await end();
          await sent;
        });

        it('goes when the session goes idle with no task running: a call left open was interrupted', async () => {
          const { feed, end, sent, action } = await asking();

          await feed({ type: 'system', subtype: 'session_state_changed', state: 'idle' });

          expect(expired()).toEqual([action.id]);
          await end();
          await sent;
        });

        it('is not touched when answered in time, and its notification goes with the answer', async () => {
          const { feed, end, sent, asked, action } = await asking();

          await service.approveAction(TEST_CONV_ID, action.id);
          expect(mockNotificationService.closeNetworkRequest).toHaveBeenCalledWith(action.id);
          expect(await asked).toMatchObject({ behavior: 'allow' });

          await feed(result('toolu_pip'));
          expect(expired()).toEqual([]);
          expect(notes()).toEqual([]);
          await end();
          await sent;
        });

        it('leaves an ask by another tool pending', async () => {
          const { feed, end, sent, captured } = await asking();
          const write = captured.canUseTool!('Write', { file_path: '/tmp/x', content: '' }, { signal: signal() });
          await tick();
          let settled = false;
          void write.then(() => { settled = true; });

          await feed(result('toolu_pip'));
          await tick();

          expect(settled).toBe(false);
          expect(expired()).toHaveLength(1);
          await service.rejectAction(TEST_CONV_ID, toolUses()[1].id);
          await end();
          await sent;
        });
      });

      describe('a permissions change only a new start of the session takes in', () => {
        const NETWORK_GRANT = { id: 'net', kind: 'rule', toolName: 'WebFetch', ruleContent: 'domain:example.com', description: '', grantedAt: 1, sandboxed: true };
        const liveTasks = (count: number) => ({
          type: 'system', subtype: 'background_tasks_changed',
          tasks: Array.from({ length: count }, (_, i) => ({ task_id: `b${i}`, task_type: 'local_bash', description: 'download' })),
        });
        const turnOver = { type: 'result', subtype: 'success' };
        const pending = () => mockSend.mock.calls.filter((call) => call[0] === IPC_CHANNELS.CLAUDE_PERMISSIONS_PENDING).map((call) => call[2]);

        /** A session with the network grant, its first turn over: idle, as between messages. */
        async function idleWithNetworkGrant() {
          await service.seedSessionPermissions(TEST_CONV_ID, [NETWORK_GRANT]);
          const session = fedSession();
          const sent = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, SANDBOXED);
          await tick();
          await session.feed(turnOver);
          return { ...session, sent };
        }

        beforeEach(() => {
          mockDialog.showMessageBox.mockReset();
        });

        it('with nothing running, ends the session at once, unasked, and the window is told it is applied', async () => {
          const { iterator, end, sent } = await idleWithNetworkGrant();

          await service.revokeSessionPermission(TEST_CONV_ID, 'net');

          expect(iterator.close).toHaveBeenCalled();
          expect(mockDialog.showMessageBox).not.toHaveBeenCalled();
          expect(pending()).toEqual([null]);
          await end();
          await sent;
        });

        it('with a background task running, asks — as quitting does — and, kept waiting, ends the session once the task has ended', async () => {
          const { iterator, feed, end, sent } = await idleWithNetworkGrant();
          await feed(liveTasks(1));
          mockDialog.showMessageBox.mockResolvedValue({ response: 1 });

          await service.revokeSessionPermission(TEST_CONV_ID, 'net');

          expect(mockDialog.showMessageBox).toHaveBeenCalledTimes(1);
          const asked = mockDialog.showMessageBox.mock.calls[0]![1] as { buttons: string[]; message: string; detail: string; defaultId: number; cancelId: number };
          expect(asked.buttons).toEqual(['Keep the permission', 'Apply when done', 'Stop and apply now']);
          // Enter applies when done; closing the dialog keeps the permission.
          expect(asked.defaultId).toBe(1);
          expect(asked.cancelId).toBe(0);
          expect(asked.message).toBe('Apply the permission change now?');
          expect(asked.detail).toContain('1 background task still running');
          expect(asked.detail).toContain('the previous permissions stay in force');
          expect(iterator.close).not.toHaveBeenCalled();
          expect(pending()).toEqual(['1 background task still running']);

          await feed(liveTasks(0));
          expect(iterator.close).toHaveBeenCalled();
          expect(pending().at(-1)).toBeNull();
          await end();
          await sent;
        });

        it('stops the task and applies the change at once when the user says so', async () => {
          const { iterator, feed, end, sent } = await idleWithNetworkGrant();
          await feed(liveTasks(1));
          mockDialog.showMessageBox.mockResolvedValue({ response: 2 });

          await service.revokeSessionPermission(TEST_CONV_ID, 'net');

          expect(iterator.close).toHaveBeenCalled();
          expect(pending().at(-1)).toBeNull();
          await end();
          await sent;
        });

        it('applies a change left waiting when the window says "Stop and apply now"', async () => {
          const { iterator, feed, end, sent } = await idleWithNetworkGrant();
          await feed(liveTasks(1));
          mockDialog.showMessageBox.mockResolvedValue({ response: 1 });
          await service.revokeSessionPermission(TEST_CONV_ID, 'net');
          expect(iterator.close).not.toHaveBeenCalled();

          service.applyPermissionsNow(TEST_CONV_ID);

          expect(iterator.close).toHaveBeenCalled();
          expect(pending().at(-1)).toBeNull();
          await end();
          await sent;
        });

        it('asks once, and sends a message into the session as it is while the change waits', async () => {
          const { iterator, feed, end, sent } = await idleWithNetworkGrant();
          await feed(liveTasks(1));
          mockDialog.showMessageBox.mockResolvedValue({ response: 1 });
          await service.revokeSessionPermission(TEST_CONV_ID, 'net');

          const next = service.sendMessage(TEST_CONV_ID, 'Next', '/home/user', 'session-a', undefined, SANDBOXED);
          await tick();

          expect(mockDialog.showMessageBox).toHaveBeenCalledTimes(1);
          expect(mockQuery).toHaveBeenCalledTimes(1);
          expect(iterator.close).not.toHaveBeenCalled();
          await end();
          await Promise.all([sent, next]);
        });

        it('never stops a task for a host allowed once: unasked, it waits for the turn and the tasks to end', async () => {
          const session = fedSession();
          const sent = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, SANDBOXED);
          await tick();
          const asked = session.captured.canUseTool!('SandboxNetworkAccess', { host: 'pypi.org' }, { signal: signal() });
          await tick();
          await session.feed(liveTasks(1));

          await service.approveAction(TEST_CONV_ID, toolUses()[0].id);
          await asked;
          await session.feed(turnOver);

          expect(mockDialog.showMessageBox).not.toHaveBeenCalled();
          expect(session.iterator.close).not.toHaveBeenCalled();
          expect(pending()).toContain('1 background task still running');

          await session.feed(liveTasks(0));
          expect(session.iterator.close).toHaveBeenCalled();
          await session.end();
          await sent;
        });

        it('waits unasked for a task to end when the allowed folders change in Settings', async () => {
          const { iterator, feed, end, sent } = await idleWithNetworkGrant();
          await feed(liveTasks(1));

          await configService.setConfig({ sandbox: { enabledByDefault: true, editWithoutAskingByDefault: false, readAnywhereByDefault: false, allowedDomains: [], allowWrite: ['/srv/new'] } });
          await service.settingsChanged();

          expect(mockDialog.showMessageBox).not.toHaveBeenCalled();
          expect(pending()).toEqual(['1 background task still running']);
          await feed(liveTasks(0));
          expect(iterator.close).toHaveBeenCalled();
          await end();
          await sent;
        });

        it("starts the project's discussions again when a network permission is taken out of its settings file, and only for that", async () => {
          const { iterator, end, sent } = await idleWithNetworkGrant();

          await service.projectPermissionRevoked('/home/user', 'rule', 'Bash(npm test)', vi.fn());
          await service.projectPermissionRevoked('/elsewhere', 'rule', 'WebFetch(domain:example.com)', vi.fn());
          expect(iterator.close).not.toHaveBeenCalled();

          await service.projectPermissionRevoked('/home/user', 'rule', 'WebFetch(domain:example.com)', vi.fn());
          expect(iterator.close).toHaveBeenCalled();
          await end();
          await sent;
        });

        it('asks when the sandbox is switched while the turn runs', async () => {
          const session = fedSession();
          const sent = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, SANDBOXED);
          await tick();
          mockDialog.showMessageBox.mockResolvedValue({ response: 1 });

          await service.discussionSettingsChanged(TEST_CONV_ID, UNSANDBOXED);

          expect(mockDialog.showMessageBox).toHaveBeenCalledTimes(1);
          expect((mockDialog.showMessageBox.mock.calls[0]![1] as { detail: string }).detail).toContain('1 conversation still working');
          await session.feed(turnOver);
          expect(session.iterator.close).toHaveBeenCalled();
          await session.end();
          await sent;
        });

                it('puts the permission back when the user keeps it — closing the dialog too — and nothing waits any more', async () => {
          const { iterator, feed, end, sent } = await idleWithNetworkGrant();
          await feed(liveTasks(1));
          mockDialog.showMessageBox.mockResolvedValue({ response: 0 });

          await service.revokeSessionPermission(TEST_CONV_ID, 'net');

          expect(service.getSessionPermissions(TEST_CONV_ID).map((e) => e.id)).toEqual(['net']);
          expect(pending().at(-1)).toBeNull();
          await feed(liveTasks(0));
          expect(iterator.close).not.toHaveBeenCalled();
          await end();
          await sent;
        });

        it('leaves a change already waiting, unasked, waiting when the user keeps the next one', async () => {
          const { iterator, feed, end, sent } = await idleWithNetworkGrant();
          await feed(liveTasks(1));
          await configService.setConfig({ sandbox: { enabledByDefault: true, editWithoutAskingByDefault: false, readAnywhereByDefault: false, allowedDomains: [], allowWrite: ['/srv/new'] } });
          await service.settingsChanged();
          mockDialog.showMessageBox.mockResolvedValue({ response: 0 });

          await service.revokeSessionPermission(TEST_CONV_ID, 'net');

          expect(service.getSessionPermissions(TEST_CONV_ID).map((e) => e.id)).toEqual(['net']);
          expect(pending().at(-1)).toBe('1 background task still running');
          await feed(liveTasks(0));
          expect(iterator.close).toHaveBeenCalled();
          await end();
          await sent;
        });

        it("puts a project's permission back when the user keeps it, and the session goes on", async () => {
          const { iterator, feed, end, sent } = await idleWithNetworkGrant();
          await feed(liveTasks(1));
          mockDialog.showMessageBox.mockResolvedValue({ response: 0 });
          const restore = vi.fn();

          await service.projectPermissionRevoked('/home/user', 'rule', 'WebFetch(domain:example.com)', restore);

          expect((mockDialog.showMessageBox.mock.calls[0]![1] as { buttons: string[] }).buttons[0]).toBe('Keep the permission');
          expect(restore).toHaveBeenCalledTimes(1);
          await feed(liveTasks(0));
          expect(iterator.close).not.toHaveBeenCalled();
          await end();
          await sent;
        });

        it('takes nothing back when the dialog fails: the change applies once the task has ended', async () => {
          const { iterator, feed, end, sent } = await idleWithNetworkGrant();
          await feed(liveTasks(1));
          mockDialog.showMessageBox.mockRejectedValue(new Error('no dialog'));

          await service.revokeSessionPermission(TEST_CONV_ID, 'net');

          expect(service.getSessionPermissions(TEST_CONV_ID)).toEqual([]);
          await feed(liveTasks(0));
          expect(iterator.close).toHaveBeenCalled();
          await end();
          await sent;
        });

        it('says a sandbox switch was kept as it was, for the window to put its switch back', async () => {
          const session = fedSession();
          const sent = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, SANDBOXED);
          await tick();
          mockDialog.showMessageBox.mockResolvedValue({ response: 0 });

          const kept = await service.discussionSettingsChanged(TEST_CONV_ID, UNSANDBOXED);

          expect(kept).toBe(true);
          expect((mockDialog.showMessageBox.mock.calls[0]![1] as { buttons: string[] }).buttons[0]).toBe('Keep it as it was');
          await session.feed(turnOver);
          expect(session.iterator.close).not.toHaveBeenCalled();
          await session.end();
          await sent;
        });

it('takes nothing in for a sandbox switched back to what the session runs', async () => {
          const { iterator, end, sent } = await idleWithNetworkGrant();

          await service.discussionSettingsChanged(TEST_CONV_ID, SANDBOXED);

          expect(iterator.close).not.toHaveBeenCalled();
          expect(pending()).toEqual([]);
          await end();
          await sent;
        });
      });

      it('starts an unsandboxed session without the directories granted inside the sandbox', async () => {
        const grants = [
          { id: 'd', kind: 'directory', directory: '/home/user', description: '', grantedAt: 1, sandboxed: true },
        ];
        await service.seedSessionPermissions(TEST_CONV_ID, grants);
        const out = heldSession({ staysOpen: true });
        const sent = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user/project', undefined, undefined, UNSANDBOXED);
        await tick();
        expect(out.captured.options).not.toHaveProperty('additionalDirectories');
        out.release();
        await tick();

        // Back in the sandbox: started again, with them.
        const inside = heldSession();
        const again = service.sendMessage(TEST_CONV_ID, 'Next', '/home/user/project', undefined, undefined, SANDBOXED);
        await tick();
        expect(mockQuery).toHaveBeenCalledTimes(2);
        expect(inside.captured.options).toMatchObject({ additionalDirectories: ['/home/user'] });
        out.release();
        inside.release();
        await Promise.all([sent.catch(() => {}), again.catch(() => {})]);
      });

      it('gives the CLI the shell rules granted inside the sandbox only while the discussion runs in it', async () => {
        const first = heldSession({ staysOpen: true });
        const sent = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, SANDBOXED);
        await tick();
        const asked = first.captured.canUseTool!('Bash', { command: 'make' }, { signal: signal() });
        await new Promise((resolve) => setImmediate(resolve));
        const [action] = toolUses();
        await service.approveAction(TEST_CONV_ID, action.id, undefined, true, 'session');
        await asked;
        expect(first.iterator.applyFlagSettings).toHaveBeenLastCalledWith({ permissions: { allow: ['Bash'] } });
        expect(service.getSessionPermissions(TEST_CONV_ID)).toMatchObject([{ kind: 'rule', toolName: 'Bash', sandboxed: true }]);
        first.release();
        await tick();

        const second = heldSession();
        const again = service.sendMessage(TEST_CONV_ID, 'Next', '/home/user', undefined, undefined, UNSANDBOXED);
        await tick();

        expect(mockQuery).toHaveBeenCalledTimes(2);
        expect(second.iterator.applyFlagSettings).not.toHaveBeenCalled();
        first.release();
        second.release();
        await Promise.all([sent.catch(() => {}), again.catch(() => {})]);
      });
    });

    it('gives the CLI a rule allowed for the session before the tool runs, and only then lets it run', async () => {
      const { iterator, release, captured, sent } = await start();
      let finishApply!: () => void;
      iterator.applyFlagSettings.mockImplementationOnce(() => new Promise<void>((resolve) => { finishApply = resolve; }));

      const asked = captured.canUseTool!('Bash', { command: 'npm test' }, {
        signal: signal(),
        suggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm test *' }], behavior: 'allow', destination: 'localSettings' }],
      });
      await new Promise((resolve) => setImmediate(resolve));
      const [action] = toolUses();
      let settled = false;
      void asked.then(() => { settled = true; });

      const approved = service.approveAction(TEST_CONV_ID, action.id, undefined, true, 'session', 'narrow');
      await new Promise((resolve) => setImmediate(resolve));
      expect(iterator.applyFlagSettings).toHaveBeenCalledWith({ permissions: { allow: ['Bash(npm test *)'] } });
      expect(settled).toBe(false);

      finishApply();
      await approved;
      expect(await asked).toMatchObject({ behavior: 'allow' });
      expect((await asked as { updatedPermissions?: unknown }).updatedPermissions).toBeUndefined();
      release();
      await sent;
    });

    it('takes a revoked rule away from the running session at once', async () => {
      const { iterator, release, sent } = await start();
      service.seedSessionPermissions(TEST_CONV_ID, [
        { id: 'a', kind: 'rule', toolName: 'Bash', ruleContent: 'npm test *', description: '', grantedAt: 1 },
        { id: 'b', kind: 'rule', toolName: 'WebSearch', description: '', grantedAt: 2 },
      ]);
      await new Promise((resolve) => setImmediate(resolve));
      expect(iterator.applyFlagSettings).toHaveBeenLastCalledWith({ permissions: { allow: ['Bash(npm test *)', 'WebSearch'] } });

      expect(await service.revokeSessionPermission(TEST_CONV_ID, 'a')).toBe(true);
      expect(iterator.applyFlagSettings).toHaveBeenLastCalledWith({ permissions: { allow: ['WebSearch'] } });

      await service.clearSessionPermissions(TEST_CONV_ID);
      expect(iterator.applyFlagSettings).toHaveBeenLastCalledWith({ permissions: { allow: [] } });
      release();
      await sent;
    });

    describe('editing without asking', () => {
      const SETTINGS: DiscussionSettings = { model: '', effortLevel: 'high', thinkingMode: 'auto', sandboxed: false, editWithoutAsking: false, readAnywhere: false };
      const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

      it("starts a session in Claude Code's acceptEdits when the discussion edits without asking, and in its default mode otherwise", async () => {
        const editing = heldSession();
        const sent = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, { ...SETTINGS, editWithoutAsking: true });
        await tick();
        expect(editing.captured.options).toMatchObject({ permissionMode: 'acceptEdits' });
        expect(editing.captured.options).not.toHaveProperty('allowDangerouslySkipPermissions');
        editing.release();
        await sent;

        const asking = heldSession();
        const other = service.sendMessage('other-conversation', 'Hello', '/home/user', undefined, undefined, SETTINGS);
        await tick();
        expect(asking.captured.options).not.toHaveProperty('permissionMode');
        asking.release();
        await other;
      });

      it('switches the running session at once, while an approval waits too, and only when it changes', async () => {
        const { iterator, release } = heldSession();
        const sent = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, SETTINGS);
        await tick();

        await service.setEditWithoutAsking(TEST_CONV_ID, true);
        await service.setEditWithoutAsking(TEST_CONV_ID, true);
        await service.setEditWithoutAsking(TEST_CONV_ID, false);

        expect(iterator.setPermissionMode.mock.calls).toEqual([['acceptEdits'], ['default']]);
        release();
        await sent;
      });

      it("follows the discussion's setting at its next message", async () => {
        const { iterator, release } = heldSession();
        const sent = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, SETTINGS);
        await tick();
        const next = service.sendMessage(TEST_CONV_ID, 'Next', '/home/user', undefined, undefined, { ...SETTINGS, editWithoutAsking: true });
        await tick();

        expect(iterator.setPermissionMode).toHaveBeenCalledWith('acceptEdits');
        expect(mockQuery).toHaveBeenCalledTimes(1);
        release();
        await Promise.all([sent, next]);
      });

      it('tells the renderer the mode Claude Code reports', async () => {
        mockQuery.mockImplementation(() => ({
          [Symbol.asyncIterator]: async function* () {
            yield { type: 'system', subtype: 'init', session_id: 'session-a', slash_commands: [], permissionMode: 'default' };
            yield { type: 'system', subtype: 'status', status: null, permissionMode: 'acceptEdits', session_id: 'session-a' };
            yield { type: 'result', subtype: 'success' };
          },
          interrupt: vi.fn(), supportedCommands: vi.fn().mockResolvedValue([]), supportedModels: vi.fn().mockResolvedValue([]),
          setModel: vi.fn(), applyFlagSettings: vi.fn(), setMaxThinkingTokens: vi.fn(), setPermissionMode: vi.fn(), close: vi.fn(),
        }));
        await service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, SETTINGS);
        await tick();

        const reports = mockSend.mock.calls.filter((call) => call[0] === IPC_CHANNELS.CLAUDE_PERMISSION_MODE).map((call) => call.slice(1));
        expect(reports).toEqual([[TEST_CONV_ID, 'default'], [TEST_CONV_ID, 'acceptEdits']]);
      });
    });

    describe('reading anywhere without asking', () => {
      const SETTINGS: DiscussionSettings = { model: '', effortLevel: 'high', thinkingMode: 'auto', sandboxed: false, editWithoutAsking: false, readAnywhere: false };
      const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

      it('gives a session the read rule before its first message when the discussion reads anywhere, and none otherwise', async () => {
        const reading = heldSession();
        const sent = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, { ...SETTINGS, readAnywhere: true });
        await tick();
        expect(reading.iterator.applyFlagSettings).toHaveBeenCalledWith({ permissions: { allow: ['Read'] } });
        reading.release();
        await sent;

        const asking = heldSession();
        const other = service.sendMessage('other-conversation', 'Hello', '/home/user', undefined, undefined, SETTINGS);
        await tick();
        expect(asking.iterator.applyFlagSettings).not.toHaveBeenCalledWith({ permissions: expect.anything() });
        asking.release();
        await other;
      });

      it('switches the running session at once, keeping its session grants, and only when it changes', async () => {
        const { iterator, release } = heldSession();
        const sent = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, SETTINGS);
        await tick();
        await service.seedSessionPermissions(TEST_CONV_ID, [{ id: 'r', kind: 'rule', toolName: 'Bash', ruleContent: 'ls', description: '', grantedAt: 1 }]);
        iterator.applyFlagSettings.mockClear();

        await service.setReadAnywhere(TEST_CONV_ID, true);
        await service.setReadAnywhere(TEST_CONV_ID, true);
        await service.setReadAnywhere(TEST_CONV_ID, false);

        expect(iterator.applyFlagSettings.mock.calls).toEqual([
          [{ permissions: { allow: ['Bash(ls)', 'Read'] } }],
          [{ permissions: { allow: ['Bash(ls)'] } }],
        ]);
        release();
        await sent;
      });

      it("follows the discussion's setting at its next message", async () => {
        const { iterator, release } = heldSession();
        const sent = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user', undefined, undefined, SETTINGS);
        await tick();
        const next = service.sendMessage(TEST_CONV_ID, 'Next', '/home/user', undefined, undefined, { ...SETTINGS, readAnywhere: true });
        await tick();

        expect(iterator.applyFlagSettings).toHaveBeenCalledWith({ permissions: { allow: ['Read'] } });
        expect(mockQuery).toHaveBeenCalledTimes(1);
        release();
        await Promise.all([sent, next]);
      });
    });

    it('ends the session once its turn is over after a directory is revoked, and the next message resumes it without it', async () => {
      const first = heldSession({ staysOpen: true });
      const sent = service.sendMessage(TEST_CONV_ID, 'Hello', '/home/user');
      await new Promise((resolve) => setTimeout(resolve, 20));
      await service.seedSessionPermissions(TEST_CONV_ID, [{ id: 'd', kind: 'directory', directory: '/home/other', description: '', grantedAt: 1 }]);
      // The turn runs: not stopped unasked — the dialog's default keeps it.
      await service.revokeSessionPermission(TEST_CONV_ID, 'd');
      expect(first.iterator.close).not.toHaveBeenCalled();

      first.release();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(first.iterator.close).toHaveBeenCalled();

      // As the window sends it: with the discussion's session, to resume.
      const second = heldSession();
      const next = service.sendMessage(TEST_CONV_ID, 'Again', '/home/user', 'session-a');
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(mockQuery).toHaveBeenCalledTimes(2);
      expect(second.captured.options?.resume).toBe('session-a');
      expect(second.captured.options).not.toHaveProperty('additionalDirectories');
      second.release();
      await Promise.all([sent, next]);
    });

    it('starts a session with the grants the discussion holds: directories, then rules before the first message', async () => {
      await service.seedSessionPermissions(TEST_CONV_ID, [
        { id: 'r', kind: 'rule', toolName: 'Bash', ruleContent: 'touch "(x) y"', description: '', grantedAt: 1 },
        { id: 'd', kind: 'directory', directory: '/home/other', description: '', grantedAt: 3 },
      ]);
      const { iterator, release, captured, sent } = await start();

      expect(captured.options).toMatchObject({ additionalDirectories: ['/home/other'] });
      expect(captured.options).not.toHaveProperty('permissionMode');
      expect(captured.options).not.toHaveProperty('allowDangerouslySkipPermissions');
      // Never through the start's settings: a layer applyFlagSettings cannot clear.
      expect(captured.options).not.toHaveProperty('settings');
      expect(iterator.applyFlagSettings).toHaveBeenCalledWith({ permissions: { allow: ['Bash(touch "\\(x\\) y")'] } });
      release();
      await sent;
    });

    it('asks for a tool the session was granted another command of', async () => {
      const { release, captured, sent } = await start();
      await service.seedSessionPermissions(TEST_CONV_ID, [
        { id: 'r', kind: 'rule', toolName: 'Bash', ruleContent: 'npm test *', description: '', grantedAt: 1 },
      ]);

      void captured.canUseTool!('Bash', { command: 'rm -rf build' }, { signal: signal(), suggestions: [] });
      await new Promise((resolve) => setImmediate(resolve));

      expect(toolUses()).toMatchObject([{ toolName: 'Bash' }]);
      release();
      await sent;
    });
  });
});

// ===========================================================================
// Helper Functions
// ===========================================================================

/**
 * Create a mock async iterator for SDK query results
 */

function createMockQueryIterator(messages: any[]) {
  return {
    [Symbol.asyncIterator]: async function* () {
      for (const msg of messages) {
        yield msg;
      }
    },
    interrupt: vi.fn(),
    supportedCommands: vi.fn().mockResolvedValue([]),
    supportedModels: vi.fn().mockResolvedValue([]),
    setModel: vi.fn().mockResolvedValue(undefined),
    close: vi.fn(),
  };
}

/**
 * Create an iterator that waits for a signal before completing
 * Used for tests that need the query to stay active during permission handling
 */
function createPendingIterator(onReady: (resolve: () => void) => void) {
  const waitPromise = new Promise<void>((resolve) => {
    onReady(resolve);
  });

  return {
    [Symbol.asyncIterator]: async function* () {
      await waitPromise;
      yield { type: 'result', subtype: 'success' };
    },
    interrupt: vi.fn(),
    supportedCommands: vi.fn().mockResolvedValue([]),
    supportedModels: vi.fn().mockResolvedValue([]),
    setModel: vi.fn().mockResolvedValue(undefined),
    close: vi.fn(),
  };
}

/**
 * Create an iterator that throws an error
 */
function createThrowingIterator(error: Error) {
  return {
    // eslint-disable-next-line require-yield
    [Symbol.asyncIterator]: async function* () {
      throw error;
    },
    interrupt: vi.fn(),
    supportedCommands: vi.fn().mockResolvedValue([]),
    supportedModels: vi.fn().mockResolvedValue([]),
    setModel: vi.fn().mockResolvedValue(undefined),
    close: vi.fn(),
  };
}

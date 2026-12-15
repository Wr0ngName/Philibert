/**
 * The system prompt a channel-mode session starts the CLI with
 * (@shared/system-prompt): the instructions in a file of the session's
 * folder, named by the CLI's own flags. A file rather than the text as an
 * argument, which node-pty would split on Windows. What the CLI makes of
 * each flag is pinned against the real CLI in
 * claude/__tests__/system-prompt-options.cli.test.ts.
 *
 * Real: the session, writing its files in a temporary folder. Mocked, as
 * external boundaries: electron, the logger, resource paths, and node-pty —
 * a terminal that records how it was started.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { sessions, spawnPty } = vi.hoisted(() => ({
  sessions: { root: '' },
  // A terminal that exits when killed, telling whoever listens then or after.
  spawnPty: vi.fn(() => {
    const exits: (() => void)[] = [];
    let exited = false;
    return {
      pid: 4242,
      onData: () => ({ dispose() {} }),
      onExit: (callback: () => void) => {
        if (exited) callback();
        else exits.push(callback);
        return { dispose() {} };
      },
      write: vi.fn(),
      resize: vi.fn(),
      kill: () => {
        exited = true;
        exits.splice(0).forEach((exit) => exit());
      },
    };
  }),
}));

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/tmp/test'), getName: vi.fn(() => 'test') },
}));

vi.mock('../../../utils/logger', () => ({
  default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../../../utils/resourcePaths', () => ({
  getChannelSessionsDir: () => sessions.root,
  WindowsPaths: { getBundledNodeExe: () => '' },
}));

vi.mock('node-pty', () => ({ spawn: spawnPty }));

import { cliSandboxSettings, defaultSandboxPreferences } from '../../../../shared/sandbox';
import type { SystemPromptChoice } from '../../../../shared/system-prompt';
import { ChannelSession } from '../ChannelSession';

const CONVERSATION = 'conversation-1';
/** Where the session copies the terminal's output (ChannelSession). */
const PTY_LOG = path.join(os.tmpdir(), `philibert-pty-${CONVERSATION}.log`);
let root: string;
let session: ChannelSession | null = null;

beforeEach(() => {
  vi.useFakeTimers();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'philibert-channel-prompt-'));
  sessions.root = path.join(root, 'sessions');
  spawnPty.mockClear();
});

afterEach(async () => {
  await session?.stop();
  session = null;
  vi.useRealTimers();
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(PTY_LOG, { force: true });
});

/** The CLI's arguments for a session started with the choice. */
const FOLDERS = { additional: ['/srv/cache', '/home/user/notes'], allowed: ['/work', '/srv/cache', '/home/user/notes'], hookScript: '/res/file-protection-hook.cjs' };

async function startWith(
  systemPrompt: SystemPromptChoice,
  sandbox: Record<string, unknown> = cliSandboxSettings(false, defaultSandboxPreferences()),
  editWithoutAsking = false,
  readAnywhere = false,
): Promise<string[]> {
  session = new ChannelSession({
    conversationId: CONVERSATION,
    workingDirectory: root,
    claudeCliPath: '/bundled/claude',
    bridgeUrl: 'http://127.0.0.1:1',
    bridgeToken: 'token',
    channelServerScript: '/channel-server.cjs',
    model: '',
    // Its own config folder: never the user's.
    authEnv: { CLAUDE_CONFIG_DIR: path.join(root, 'claude-config') },
    thinkingMode: 'auto',
    effortLevel: null,
    systemPrompt,
    sandbox,
    folders: FOLDERS,
    editWithoutAsking,
    readAnywhere,
  });
  await session.start();
  expect(spawnPty).toHaveBeenCalledTimes(1);
  return (spawnPty.mock.calls[0] as unknown as [string, string[]])[1];
}

const promptFile = () => path.join(sessions.root, CONVERSATION, 'system-prompt.md');
const INSTRUCTIONS = '"Answer in French" and\nkeep it short.';

describe('a channel session starts the CLI', () => {
  /** The protection hook, as the flag-settings layer gives it: see file-protection-hook. */
  const PROTECTION = {
    PreToolUse: [{ matcher: 'Write|Edit|NotebookEdit', hooks: [{ type: 'command', command: `"node" "${FOLDERS.hookScript}"` }] }],
  };

  it('under the discussion\'s sandbox and the file protection, given in the flag-settings layer', async () => {
    const sandbox = cliSandboxSettings(true, { enabledByDefault: true, editWithoutAskingByDefault: false, readAnywhereByDefault: false, allowedDomains: ['example.com'], allowWrite: ['/srv/cache'] });
    const args = await startWith({ claudeCodePrompt: true, instructions: '' }, sandbox);

    const settingsFile = args[args.indexOf('--settings') + 1];
    expect(settingsFile).toBe(path.join(sessions.root, CONVERSATION, 'start-settings.json'));
    expect(JSON.parse(fs.readFileSync(settingsFile, 'utf-8'))).toEqual({
      hooks: PROTECTION,
      sandbox: {
        enabled: true,
        failIfUnavailable: true,
        allowUnsandboxedCommands: false,
        autoAllowBashIfSandboxed: false,
        network: { allowedDomains: ['example.com'] },
        filesystem: { allowWrite: ['/srv/cache'] },
      },
    });
  });

  it('unsandboxed, saying so rather than leaving it to the user\'s own settings', async () => {
    const args = await startWith({ claudeCodePrompt: true, instructions: '' });

    const settingsFile = args[args.indexOf('--settings') + 1];
    expect(JSON.parse(fs.readFileSync(settingsFile, 'utf-8'))).toEqual({ sandbox: { enabled: false }, hooks: PROTECTION });
  });

  it('editing without asking when the discussion does, and not otherwise', async () => {
    const editing = await startWith({ claudeCodePrompt: true, instructions: '' }, undefined, true);
    expect(editing.slice(editing.indexOf('--permission-mode'), editing.indexOf('--permission-mode') + 2)).toEqual(['--permission-mode', 'acceptEdits']);
    await session?.stop();
    spawnPty.mockClear();

    expect(await startWith({ claudeCodePrompt: true, instructions: '' })).not.toContain('--permission-mode');
  });

  it('reading anywhere without asking when the discussion does — the rule in the flag-settings layer — and not otherwise', async () => {
    const settingsOf = (args: string[]) => JSON.parse(fs.readFileSync(args[args.indexOf('--settings') + 1], 'utf-8'));
    const reading = await startWith({ claudeCodePrompt: true, instructions: '' }, undefined, false, true);
    expect(settingsOf(reading).permissions).toEqual({ allow: ['Read'] });
    await session?.stop();
    spawnPty.mockClear();

    expect(settingsOf(await startWith({ claudeCodePrompt: true, instructions: '' }))).not.toHaveProperty('permissions');
  });

  it('with the folders Claude may change besides its own, and all of them for the protection hook', async () => {
    const args = await startWith({ claudeCodePrompt: true, instructions: '' });

    expect(args.flatMap((arg, i) => (arg === '--add-dir' ? [args[i + 1]] : []))).toEqual(FOLDERS.additional);
    const env = (spawnPty.mock.calls[0] as unknown as [string, string[], { env: Record<string, string> }])[2].env;
    expect(JSON.parse(env.PHILIBERT_ALLOWED_FOLDERS)).toEqual(FOLDERS.allowed);
  });

  it("on its own prompt, with no flag, when it is Claude Code's and there are no instructions", async () => {
    const args = await startWith({ claudeCodePrompt: true, instructions: '' });

    expect(args.filter((arg) => arg.includes('system-prompt'))).toEqual([]);
    expect(fs.existsSync(promptFile())).toBe(false);
  });

  it("on its own prompt, then the instructions' file", async () => {
    const args = await startWith({ claudeCodePrompt: true, instructions: INSTRUCTIONS });

    expect(args.slice(args.indexOf('--append-system-prompt-file'), args.indexOf('--append-system-prompt-file') + 2))
      .toEqual(['--append-system-prompt-file', promptFile()]);
    expect(args).not.toContain('--system-prompt-file');
    expect(fs.readFileSync(promptFile(), 'utf-8')).toBe(INSTRUCTIONS);
  });

  it("without Claude Code's prompt, on the instructions' file in its place", async () => {
    const args = await startWith({ claudeCodePrompt: false, instructions: INSTRUCTIONS });

    expect(args.slice(args.indexOf('--system-prompt-file'), args.indexOf('--system-prompt-file') + 2))
      .toEqual(['--system-prompt-file', promptFile()]);
    expect(fs.readFileSync(promptFile(), 'utf-8')).toBe(INSTRUCTIONS);
  });

  it("without Claude Code's prompt nor instructions, on an empty file in its place", async () => {
    const args = await startWith({ claudeCodePrompt: false, instructions: '' });

    expect(args).toContain('--system-prompt-file');
    expect(fs.readFileSync(promptFile(), 'utf-8')).toBe('');
  });
});

describe("the copy of the terminal's output", () => {
  it('is closed once the session stops, so nothing writes the file after', async () => {
    const ended = vi.spyOn(fs.WriteStream.prototype, 'end');
    await startWith({ claudeCodePrompt: true, instructions: '' });

    await session!.stop();

    const logs = ended.mock.contexts.filter((stream) => (stream as fs.WriteStream).path === PTY_LOG) as fs.WriteStream[];
    expect(logs).toHaveLength(1);
    expect(logs[0]!.closed).toBe(true);
    ended.mockRestore();
  });
});

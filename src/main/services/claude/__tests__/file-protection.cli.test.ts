// @vitest-environment node
// The main process's: the SDK aborts through Node's AbortSignal, which
// happy-dom's, the default here, is not.

/**
 * The file protection, as the bundled Claude Code applies it: a write by
 * Claude's file tools outside the folders it may change is asked for, even
 * where a saved rule for the whole tool, or "edit without asking" with that
 * folder added, would let it through unasked; inside them, the mode decides
 * as it would. Both forms: the SDK sessions' hook (fileProtectionHook) and
 * channel mode's command hook (channel/file-protection-hook, bundled here as
 * the app's build bundles it).
 *
 * Real: the SDK and the app's bundled CLI binary. Fake: Anthropic's API only —
 * a local server that has Claude make the call, then end its turn. The CLI
 * gets a fake key and its own empty config folder, never the user's.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { query, type Options, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { buildSync } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../../utils/logger', () => ({
  default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { BUNDLED_CLI, cliEnvironment, startFakeAnthropic, type FakeAnthropic, type ToolCall } from '../../__tests__/support/fake-anthropic';
import { allowedFolders, fileProtectionHook } from '../allowedFolders';
import { FILE_WRITE_TOOLS_MATCHER } from '../file-protection';

const TEST_TIMEOUT_MS = 60_000;
/** Words only the agent's own requests carry: its prompt. */
const AGENT_PROMPT = 'AGENT-PROMPT write the file';

let api: FakeAnthropic;
let root: string;
let hookScript: string;
const scripts = new Map<string, { main: ToolCall; agent?: ToolCall }>();

beforeAll(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'philibert-file-protection-cli-')));
  hookScript = path.join(root, 'file-protection-hook.cjs');
  buildSync({
    entryPoints: [path.resolve(__dirname, '../../channel/file-protection-hook.ts')],
    bundle: true, platform: 'node', format: 'cjs', outfile: hookScript, logLevel: 'silent',
  });
  api = await startFakeAnthropic(({ run, body }) => {
    const script = scripts.get(run);
    const messages = JSON.stringify(body.messages);
    if (!script || !body.tools?.length) return [];
    const call = messages.includes(AGENT_PROMPT) && script.agent ? script.agent : script.main;
    return messages.includes(`"tool_use_id":"${call.id}"`) ? [] : [call];
  });
});

afterAll(async () => {
  await api.close();
  fs.rmSync(root, { recursive: true, force: true });
});

interface Outcome { asked: string[]; written: boolean }

/** Have Claude write `file` (or its agent, with `byAgent`) under `options`; the user denies whatever is asked. */
async function attempt(
  run: string,
  target: (work: string, outside: string) => string,
  options: (work: string, outside: string, env: Record<string, string>) => Partial<Options>,
  byAgent = false,
): Promise<Outcome> {
  const env = cliEnvironment(root, run, api.baseUrl);
  const work = path.join(env.HOME, 'work');
  const outside = path.join(env.HOME, 'outside');
  fs.mkdirSync(outside, { recursive: true });
  const file = target(work, outside);
  const write: ToolCall = { id: 'toolu_write', name: 'Write', input: { file_path: file, content: 'x\n' } };
  scripts.set(run, byAgent
    ? { main: { id: 'toolu_agent', name: 'Agent', input: { description: 'Writer', prompt: AGENT_PROMPT, subagent_type: 'general-purpose', run_in_background: false } }, agent: write }
    : { main: write });
  const asked: string[] = [];
  let close!: () => void;
  const closed = new Promise<void>((resolve) => { close = resolve; });
  async function* prompt(): AsyncGenerator<SDKUserMessage> {
    yield { type: 'user', message: { role: 'user', content: 'Go' }, parent_tool_use_id: null, session_id: '' };
    await closed;
  }
  const conversation = query({
    prompt: prompt(),
    options: {
      cwd: work,
      env,
      pathToClaudeCodeExecutable: BUNDLED_CLI,
      canUseTool: async (toolName) => {
        asked.push(toolName);
        return { behavior: 'deny', message: 'Denied by the test' };
      },
      ...options(work, outside, env),
    },
  });
  try {
    for await (const message of conversation) {
      if (message.type === 'result') break;
    }
  } finally {
    close();
    conversation.close();
  }
  return { asked, written: fs.existsSync(file) };
}

/** The SDK sessions' hook, over the discussion's folder and `added`. */
const sdkHook = (work: string, added: string[] = []): Partial<Options> => ({
  hooks: { PreToolUse: [{ matcher: FILE_WRITE_TOOLS_MATCHER, hooks: [fileProtectionHook(async () => ({ workingDirectory: work, listed: [], added }))] }] },
});

/** Channel mode's command hook, in the flag settings beside `settings`, over the discussion's folder. */
const commandHook = (work: string, env: Record<string, string>, settings: object): Partial<Options> => ({
  env: { ...env, PHILIBERT_ALLOWED_FOLDERS: JSON.stringify(allowedFolders({ workingDirectory: work, listed: [], added: [] }, path.join(root, 'none.json'))) },
  extraArgs: {
    settings: JSON.stringify({
      ...settings,
      hooks: { PreToolUse: [{ matcher: FILE_WRITE_TOOLS_MATCHER, hooks: [{ type: 'command', command: `"${process.execPath}" "${hookScript}"` }] }] },
    }),
  },
});

const ALLOW_WRITE = { permissions: { allow: ['Write'] } };

describe('the SDK sessions\' file protection', () => {
  it('asks for a write outside the folders that a saved rule for Write would let through', async () => {
    const outcome = await attempt('sdk-rule', (_w, o) => path.join(o, 'a.txt'), (w) => ({ ...sdkHook(w), extraArgs: { settings: JSON.stringify(ALLOW_WRITE) } }));
    expect(outcome).toEqual({ asked: ['Write'], written: false });
  }, TEST_TIMEOUT_MS);

  it('asks for a write outside the folders by one of Claude\'s agents, editing without asking', async () => {
    const outcome = await attempt('sdk-agent', (_w, o) => path.join(o, 'a.txt'), (w) => ({ ...sdkHook(w), permissionMode: 'acceptEdits' }), true);
    expect(outcome.asked).toContain('Write');
    expect(outcome.written).toBe(false);
  }, TEST_TIMEOUT_MS);

  it('lets "edit without asking" write inside the folders, an added one too, unasked', async () => {
    const inside = await attempt('sdk-inside', (w) => path.join(w, 'a.txt'), (w) => ({ ...sdkHook(w), permissionMode: 'acceptEdits' }));
    const added = await attempt('sdk-added', (_w, o) => path.join(o, 'a.txt'), (w, o) => ({ ...sdkHook(w, [o]), permissionMode: 'acceptEdits', additionalDirectories: [o] }));
    expect([inside, added]).toEqual([{ asked: [], written: true }, { asked: [], written: true }]);
  }, TEST_TIMEOUT_MS);
});

describe("channel mode's file protection", () => {
  it('asks for a write outside the folders that a saved rule for Write would let through', async () => {
    const outcome = await attempt('cmd-rule', (_w, o) => path.join(o, 'a.txt'), (w, _o, env) => commandHook(w, env, ALLOW_WRITE));
    expect(outcome).toEqual({ asked: ['Write'], written: false });
  }, TEST_TIMEOUT_MS);

  it('lets the rule write inside the folders unasked', async () => {
    const outcome = await attempt('cmd-inside', (w) => path.join(w, 'a.txt'), (w, _o, env) => commandHook(w, env, ALLOW_WRITE));
    expect(outcome).toEqual({ asked: [], written: true });
  }, TEST_TIMEOUT_MS);
});

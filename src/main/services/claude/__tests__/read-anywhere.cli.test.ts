// @vitest-environment node
// The main process's: the SDK aborts through Node's AbortSignal, which
// happy-dom's, the default here, is not.

/**
 * Reading anywhere without asking (DiscussionSettings.readAnywhere), as the
 * bundled Claude Code takes it: READ_ANYWHERE_RULES, given at start — as a
 * channel session's start settings give them — or mid-session, as
 * syncSessionGrants gives them, let a read outside the working folder run
 * without asking; taken back, it asks again. And the CLI reads files with no
 * tool the rules leave out: its tool list holds no other file reader.
 *
 * Real: the SDK and the app's bundled CLI binary. Fake: Anthropic's API
 * only. The CLI gets a fake key and its own empty config folder, never the
 * user's.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { query, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { READ_ANYWHERE_RULES } from '../../../../shared/session-permissions';
import {
  BUNDLED_CLI, cliEnvironment, startFakeAnthropic, type FakeAnthropic,
} from '../../__tests__/support/fake-anthropic';

const TEST_TIMEOUT_MS = 60_000;
const CALL_ID = 'toolu_read_outside';

let api: FakeAnthropic;
let root: string;
/** A file outside every run's working folder. */
let outsideFile: string;
/** The tools the CLI offered, by run. */
const offered = new Map<string, string[]>();
/** Each run's call result, as the CLI sent it back. */
const results = new Map<string, string>();

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'philibert-read-anywhere-'));
  outsideFile = path.join(root, 'outside', 'notes.txt');
  fs.mkdirSync(path.dirname(outsideFile));
  fs.writeFileSync(outsideFile, 'outside the project');
  api = await startFakeAnthropic(({ run, body }) => {
    if (!body.tools?.length) return [];
    offered.set(run, (body.tools as { name: string }[]).map((tool) => tool.name));
    const messages = JSON.stringify(body.messages);
    if (messages.includes(`"tool_use_id":"${CALL_ID}"`)) {
      results.set(run, messages);
      return [];
    }
    return [{ id: CALL_ID, name: 'Read', input: { file_path: outsideFile } }];
  });
});

afterAll(async () => {
  await api.close();
  fs.rmSync(root, { recursive: true, force: true });
});

/** One turn that reads the outside file; the tools that asked, allowed each time. */
async function readOutside(run: string, rules: { atStart?: readonly string[]; midSession?: readonly string[][] }) {
  const env = cliEnvironment(root, run, api.baseUrl);
  const asked: string[] = [];
  let close!: () => void;
  const closed = new Promise<void>((resolve) => { close = resolve; });
  let rulesGiven!: () => void;
  const given = new Promise<void>((resolve) => { rulesGiven = resolve; });
  async function* prompt(): AsyncGenerator<SDKUserMessage> {
    await given;
    yield { type: 'user', message: { role: 'user', content: 'Read the notes' }, parent_tool_use_id: null, session_id: '' };
    await closed;
  }
  const conversation = query({
    prompt: prompt(),
    options: {
      cwd: path.join(env.HOME, 'work'),
      env,
      pathToClaudeCodeExecutable: BUNDLED_CLI,
      settingsDelivery: 'initialize', // as the app's sessions
      ...(rules.atStart ? { settings: { permissions: { allow: [...rules.atStart] } } } : {}),
      canUseTool: async (toolName, input) => {
        asked.push(toolName);
        return { behavior: 'allow', updatedInput: input };
      },
    },
  });
  try {
    for (const allow of rules.midSession ?? []) await conversation.applyFlagSettings({ permissions: { allow } });
    rulesGiven();
    for await (const message of conversation) if (message.type === 'result') break;
  } finally {
    close();
    conversation.close();
  }
  return { asked, result: results.get(run) ?? '' };
}

it('asks for a read outside the working folder with no rule', async () => {
  const { asked, result } = await readOutside('none', {});

  expect(asked).toEqual(['Read']);
  expect(result).toContain('outside the project');
}, TEST_TIMEOUT_MS);

it('reads there without asking given the rules at start', async () => {
  const { asked, result } = await readOutside('at-start', { atStart: READ_ANYWHERE_RULES });

  expect(asked).toEqual([]);
  expect(result).toContain('outside the project');
}, TEST_TIMEOUT_MS);

it('reads there without asking given the rules mid-session, and asks again once they are taken back', async () => {
  expect((await readOutside('given', { midSession: [[...READ_ANYWHERE_RULES]] })).asked).toEqual([]);
  expect((await readOutside('taken-back', { midSession: [[...READ_ANYWHERE_RULES], []] })).asked).toEqual(['Read']);
}, TEST_TIMEOUT_MS);

it('offers no file reader besides the ones the rules allow', () => {
  const readers = ['Read', 'Glob', 'Grep', 'LS', 'NotebookRead'];
  expect(offered.get('none')?.filter((tool) => readers.includes(tool))).toEqual([...READ_ANYWHERE_RULES]);
});

// @vitest-environment node
// The main process's: the SDK aborts through Node's AbortSignal, which
// happy-dom's, the default here, is not.

/**
 * Stop pressed after a message was sent into the running turn, as the
 * bundled Claude Code handles it: what the app's turn-keeping relies on.
 *
 * The interrupt ends the turn on an `error_during_execution` result, which is
 * the stop and not a failure (ClaudeCodeService's stopRequested); and the
 * message sent into it is not dropped: the CLI answers it next, in a turn of
 * its own that ends on the result that names it (resultEndsOurTurn). Until
 * then the conversation is at work, whatever the Stop before.
 *
 * Real: the SDK, the app's bundled CLI binary, and the rule under test.
 * Fake: Anthropic's API only. The CLI gets a fake key and its own empty
 * config folder, never the user's.
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { query, type SDKResultMessage, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import {
  BUNDLED_CLI, cliEnvironment, startFakeAnthropic, type FakeAnthropic,
} from '../../__tests__/support/fake-anthropic';
import { resultEndsOurTurn } from '../SDKMessageHandler';

// Electron's, which writes under the app's folder: not there in tests. Hoisted
// above the imports, as every vi.mock is.
vi.mock('../../../utils/logger', () => ({
  default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const FIRST = 'FIRST run the long command';
const SENT_DURING = 'SENT-DURING the turn';
const TEST_TIMEOUT_MS = 60_000;

let api: FakeAnthropic;
let root: string;
/** What the API was asked for, by the last message in each request. */
const asked: string[] = [];

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'philibert-stop-during-turn-'));
  api = await startFakeAnthropic(({ body }) => {
    if (!body.tools?.length) return [];
    const messages = JSON.stringify(body.messages);
    asked.push(messages.includes(SENT_DURING) ? SENT_DURING : FIRST);
    // The first prompt runs a command long enough to be stopped in.
    if (!messages.includes(SENT_DURING) && !messages.includes('"toolu_long"')) {
      return [{ id: 'toolu_long', name: 'Bash', input: { command: 'bash -c "sleep 30"', description: 'Long command' } }];
    }
    return [];
  });
});

afterAll(async () => {
  await api.close();
  fs.rmSync(root, { recursive: true, force: true });
});

it('ends a stopped turn on error_during_execution, then answers what was sent into it', async () => {
  const env = cliEnvironment(root, 'stop-during-turn', api.baseUrl);
  const firstUuid = randomUUID();
  const sentUuid = randomUUID();
  let send!: () => void;
  const sendNow = new Promise<void>((resolve) => { send = resolve; });
  let close!: () => void;
  const closed = new Promise<void>((resolve) => { close = resolve; });
  async function* prompt(): AsyncGenerator<SDKUserMessage> {
    yield { uuid: firstUuid, type: 'user', message: { role: 'user', content: FIRST }, parent_tool_use_id: null, session_id: '' };
    await sendNow;
    yield { uuid: sentUuid, type: 'user', message: { role: 'user', content: SENT_DURING }, parent_tool_use_id: null, session_id: '' };
    await closed;
  }
  const conversation = query({
    prompt: prompt(),
    options: {
      cwd: path.join(env.HOME, 'work'),
      env,
      pathToClaudeCodeExecutable: BUNDLED_CLI,
      // The command runs without asking, as the app's sessions are allowed to.
      canUseTool: async (_name, input) => ({ behavior: 'allow', updatedInput: input }),
    },
  });

  const results: SDKResultMessage[] = [];
  let stopped = false;
  try {
    for await (const message of conversation) {
      // The command is running: send into the turn, then stop it, as the user did.
      if (!stopped && message.type === 'assistant'
        && message.message.content.some((block: { type?: string }) => block.type === 'tool_use')) {
        stopped = true;
        send();
        // As the app's own Stop: its answer before the result it causes.
        await new Promise((resolve) => setTimeout(resolve, 500));
        await conversation.interrupt();
      }
      if (message.type === 'result') {
        results.push(message);
        if (results.length === 2) break;
      }
    }
  } finally {
    close();
    conversation.close();
  }

  const [stoppedTurn, answered] = results;
  // The stop's own result: not a failure, and not the end of the turn the
  // message sent into it belongs to.
  expect(stoppedTurn.subtype).toBe('error_during_execution');
  expect(resultEndsOurTurn(stoppedTurn, sentUuid)).toBe(false);
  // The message is answered after the stop, and its result ends the turn.
  expect(answered.subtype).toBe('success');
  expect(resultEndsOurTurn(answered, sentUuid)).toBe(true);
  expect(asked.at(-1)).toBe(SENT_DURING);
}, TEST_TIMEOUT_MS);

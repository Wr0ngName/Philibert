// @vitest-environment node
// The main process's: the SDK aborts through Node's AbortSignal, which
// happy-dom's, the default here, is not.

/**
 * Deny, as the bundled Claude Code takes the app's answer: the call is
 * refused and nothing more. The command does not run, Claude is told it was
 * denied — and why, when the user said — and goes on, and the turn ends on a `success` result — not an
 * `error_during_execution`, which an interrupting deny caused and the
 * window showed as an error.
 *
 * Real: the SDK, the app's bundled CLI binary, and PermissionManager's
 * answer. Fake: Anthropic's API only. The CLI gets a fake key and its own
 * empty config folder, never the user's.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { query, type SDKResultMessage, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import type { PendingAction } from '../../../../shared/types';
import type ConfigService from '../../ConfigService';
import {
  BUNDLED_CLI, cliEnvironment, startFakeAnthropic, type FakeAnthropic,
} from '../../__tests__/support/fake-anthropic';
import { deniedMessage, PermissionManager } from '../PermissionManager';

// Electron's, which writes under the app's folder: not there in tests. Hoisted
// above the imports, as every vi.mock is.
vi.mock('../../../utils/logger', () => ({
  default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const TEST_TIMEOUT_MS = 60_000;
const CALL_ID = 'toolu_denied_touch';

let api: FakeAnthropic;
let root: string;
/** Each run's requests' messages, as the CLI sent them. */
const requests = new Map<string, string[]>();

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'philibert-deny-'));
  api = await startFakeAnthropic(({ run, body }) => {
    if (!body.tools?.length) return [];
    const messages = JSON.stringify(body.messages);
    requests.set(run, [...(requests.get(run) ?? []), messages]);
    // Claude asks to write a file once; with the call's result in, it ends its turn.
    return messages.includes(`"tool_use_id":"${CALL_ID}"`)
      ? []
      : [{ id: CALL_ID, name: 'Bash', input: { command: 'touch denied-file', description: 'Create a file' } }];
  });
});

afterAll(async () => {
  await api.close();
  fs.rmSync(root, { recursive: true, force: true });
});

async function denyOnce(run: string, reason?: string) {
  const env = cliEnvironment(root, run, api.baseUrl);
  const work = path.join(env.HOME, 'work');
  const config = { getConfig: async () => ({ autoApproveReads: false }) } as unknown as ConfigService;
  const asked: PendingAction[] = [];
  // Deny as the card's button does: once the ask is shown, never inside showing it.
  const manager: PermissionManager = new PermissionManager(config, (action) => {
    asked.push(action);
    setImmediate(() => {
      void manager.handleActionResponse({ conversationId: 'conv-deny', actionId: action.id, approved: false, denyMessage: reason });
    });
  });

  let close!: () => void;
  const closed = new Promise<void>((resolve) => { close = resolve; });
  async function* prompt(): AsyncGenerator<SDKUserMessage> {
    yield { type: 'user', message: { role: 'user', content: 'Create the file' }, parent_tool_use_id: null, session_id: '' };
    await closed;
  }
  const conversation = query({
    prompt: prompt(),
    options: { cwd: work, env, pathToClaudeCodeExecutable: BUNDLED_CLI, canUseTool: manager.createCanUseToolCallback() },
  });

  let result: SDKResultMessage | undefined;
  try {
    for await (const message of conversation) {
      if (message.type === 'result') {
        result = message;
        break;
      }
    }
  } finally {
    close();
    conversation.close();
  }
  return { asked, result, created: fs.existsSync(path.join(work, 'denied-file')), requests: requests.get(run) ?? [] };
}

for (const [what, reason] of [['no reason', undefined], ['a reason', 'Use the staging folder instead']] as const) {
  it(`refuses the call and lets the turn go on to a success result, given ${what}`, async () => {
    const run = `deny-${reason ? 'reason' : 'plain'}`;
    const { asked, result, created, requests: sent } = await denyOnce(run, reason);

    expect(asked.map((action) => action.toolUseBlockId)).toEqual([CALL_ID]);
    expect(created).toBe(false);
    // Claude was told, with the reason, and asked on: the call's result went back to the API.
    expect(sent).toHaveLength(2);
    const messages = JSON.parse(sent[1]) as { role: string; content: unknown }[];
    const toolResult = messages.flatMap((m) => (Array.isArray(m.content) ? m.content : []))
      .find((block: { type?: string; tool_use_id?: string }) => block.type === 'tool_result' && block.tool_use_id === CALL_ID) as
      { content: unknown; is_error?: boolean } | undefined;
    expect(JSON.stringify(toolResult?.content)).toContain(JSON.stringify(deniedMessage(reason)).slice(1, -1));
    expect(result?.subtype).toBe('success');
  }, TEST_TIMEOUT_MS);
}

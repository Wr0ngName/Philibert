// @vitest-environment node
// The main process's: the SDK aborts through Node's AbortSignal, which
// happy-dom's, the default here, is not.

/**
 * Whether thinking can be turned off, model by model, as the bundled Claude
 * Code decides it: asked for no thinking, it sends `disabled` for the models
 * that take it and quietly thinks anyway for the others. The picker's switch
 * goes by the app's model rows, so each has to say what the CLI does.
 *
 * Real: the SDK, the app's bundled CLI binary, and the app's model rows.
 * Fake: Anthropic's API only.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { query } from '@anthropic-ai/claude-agent-sdk';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { parseModelId } from '../../../shared/model-id';
import { ClaudeCodeService } from '../ClaudeCodeService';

import { BUNDLED_CLI, cliEnvironment, startFakeAnthropic, type FakeAnthropic } from './support/fake-anthropic';

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir(), isPackaged: false },
  BrowserWindow: {}, ipcMain: {}, safeStorage: {}, shell: {},
}));
vi.mock('../../utils/logger', () => ({
  default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const TEST_TIMEOUT_MS = 60_000;
/** Claude Codes run at once. */
const AT_ONCE = 4;

/** Every version the app lists, each family being offered under its alias alone. */
const VERSIONS = ClaudeCodeService
  .mergeWithKnownModels(['opus', 'fable', 'sonnet', 'haiku'].map((value) => ({ value, displayName: value })))
  .filter((row) => parseModelId(row.value));

let api: FakeAnthropic;
let root: string;
/** The thinking each run's request asked for. */
const thinking = new Map<string, string | undefined>();

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'philibert-thinking-'));
  api = await startFakeAnthropic(({ run, body }) => {
    if (body.tools?.length) thinking.set(run, (body as { thinking?: { type: string } }).thinking?.type);
    return [];
  });
});

afterAll(async () => {
  await api.close();
  fs.rmSync(root, { recursive: true, force: true });
});

async function askWithoutThinking(model: string): Promise<void> {
  const env = cliEnvironment(root, model, api.baseUrl);
  const conversation = query({
    prompt: 'Hello',
    options: {
      cwd: path.join(env.HOME, 'work'), env, model, thinking: { type: 'disabled' }, settingSources: [],
      pathToClaudeCodeExecutable: BUNDLED_CLI,
    },
  });
  for await (const message of conversation) if (message.type === 'result') break;
}

it('says of each version what Claude Code does when asked not to think', async () => {
  for (let i = 0; i < VERSIONS.length; i += AT_ONCE) {
    await Promise.all(VERSIONS.slice(i, i + AT_ONCE).map((row) => askWithoutThinking(row.value)));
  }

  const listed = Object.fromEntries(VERSIONS.map((row) => [row.value, row.supportsThinkingOff ? 'disabled' : 'adaptive']));
  expect(Object.fromEntries(thinking)).toEqual(listed);
  expect(new Set(Object.values(listed))).toEqual(new Set(['disabled', 'adaptive']));
}, TEST_TIMEOUT_MS);

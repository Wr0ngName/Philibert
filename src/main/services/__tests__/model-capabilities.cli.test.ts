// @vitest-environment node
// The main process's: the SDK aborts through Node's AbortSignal, which
// happy-dom's, the default here, is not.

/**
 * What each model lets the user choose, as the bundled Claude Code decides it.
 * Asked for no thinking, it sends `disabled` for the models that take it and
 * quietly thinks anyway for the others; asked for an effort level a model does
 * not take, it sends a lower one, or none. The picker goes by the app's model
 * rows, so each has to say what the CLI does.
 *
 * Real: the SDK, the app's bundled CLI binary, and the app's model rows.
 * Fake: Anthropic's API only.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { query, type Options } from '@anthropic-ai/claude-agent-sdk';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { EFFORT_LEVELS, effortLevelsFor } from '../../../shared/effort';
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
const AT_ONCE = 6;

/** Every version the app lists, each family being offered under its alias alone. */
const VERSIONS = ClaudeCodeService
  .mergeWithKnownModels(['opus', 'fable', 'sonnet', 'haiku'].map((value) => ({ value, displayName: value })))
  .filter((row) => parseModelId(row.value));

let api: FakeAnthropic;
let root: string;
/** What each run's request asked for. */
const asked = new Map<string, { thinking?: string; effort?: string }>();

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'philibert-capabilities-'));
  api = await startFakeAnthropic(({ run, body }) => {
    if (body.tools?.length) {
      const { thinking, output_config: output } = body as {
        thinking?: { type: string }; output_config?: { effort?: string };
      };
      asked.set(run, { thinking: thinking?.type, effort: output?.effort });
    }
    return [];
  });
});

afterAll(async () => {
  await api.close();
  // A CLI that has answered may still be writing its files as it exits.
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** What Claude Code asks the API for, on `model`, given these options. */
async function requestFor(model: string, options: Pick<Options, 'thinking' | 'effort'>) {
  const run = `${model} ${JSON.stringify(options)}`;
  const env = cliEnvironment(root, run, api.baseUrl);
  const conversation = query({
    prompt: 'Hello',
    options: {
      cwd: path.join(env.HOME, 'work'), env, model, ...options, settingSources: [],
      pathToClaudeCodeExecutable: BUNDLED_CLI,
    },
  });
  for await (const message of conversation) if (message.type === 'result') break;
  const request = asked.get(run);
  if (!request) throw new Error(`no request reached the API for ${run}`);
  return request;
}

/** Runs `job` on every item, AT_ONCE at a time. */
async function onEach<T>(items: readonly T[], job: (item: T) => Promise<void>): Promise<void> {
  const left = [...items];
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let item = left.shift(); item !== undefined; item = left.shift()) await job(item);
  }));
}

it('says of each version what Claude Code does when asked not to think', async () => {
  const sent: Record<string, string | undefined> = {};
  await onEach(VERSIONS, async ({ value }) => {
    sent[value] = (await requestFor(value, { thinking: { type: 'disabled' } })).thinking;
  });

  const listed = Object.fromEntries(VERSIONS.map((row) => [row.value, row.supportsThinkingOff ? 'disabled' : 'adaptive']));
  expect(sent).toEqual(listed);
  expect(new Set(Object.values(listed))).toEqual(new Set(['disabled', 'adaptive']));
}, TEST_TIMEOUT_MS);

it('lists for each version the effort levels Claude Code sends as asked', async () => {
  const taken = new Map<string, Set<string>>(VERSIONS.map(({ value }) => [value, new Set()]));
  const runs = VERSIONS.flatMap(({ value }) => EFFORT_LEVELS.map((effort) => ({ value, effort })));
  await onEach(runs, async ({ value, effort }) => {
    if ((await requestFor(value, { effort })).effort === effort) taken.get(value)?.add(effort);
  });

  const sent = Object.fromEntries([...taken].map(([value, levels]) => [value, EFFORT_LEVELS.filter((l) => levels.has(l))]));
  expect(Object.fromEntries(VERSIONS.map((row) => [row.value, effortLevelsFor(row)]))).toEqual(sent);
}, TEST_TIMEOUT_MS);

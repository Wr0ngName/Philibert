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

import { query, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { EFFORT_LEVELS, effortLevelsFor } from '../../../shared/effort';
import { parseModelId } from '../../../shared/model-id';
import type { EffortLevel } from '../../../shared/types';
import { AsyncChannel } from '../../utils/AsyncChannel';
import { ClaudeCodeService } from '../ClaudeCodeService';

import { BUNDLED_CLI, cliEnvironment, startFakeAnthropic, type FakeAnthropic } from './support/fake-anthropic';

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir(), isPackaged: false },
  BrowserWindow: {}, ipcMain: {}, safeStorage: {}, shell: {},
}));
vi.mock('../../utils/logger', () => ({
  default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const TEST_TIMEOUT_MS = 180_000;
/** Claude Codes run at once: few, for the CI runner's memory. */
const AT_ONCE = 3;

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

/** What the request of the run's last turn asked for. */
function requestOf(run: string) {
  const request = asked.get(run);
  if (!request) throw new Error(`no request reached the API for ${run}`);
  asked.delete(run);
  return request;
}

/** Options common to every run. */
function optionsFor(run: string, model: string) {
  const env = cliEnvironment(root, run, api.baseUrl);
  return { cwd: path.join(env.HOME, 'work'), env, model, settingSources: [], pathToClaudeCodeExecutable: BUNDLED_CLI };
}

/** The thinking Claude Code asks for on `model` when told not to think. */
async function thinkingWhenDisabled(model: string): Promise<string | undefined> {
  const run = `${model} thinking`;
  const conversation = query({ prompt: 'Hello', options: { ...optionsFor(run, model), thinking: { type: 'disabled' } } });
  for await (const message of conversation) if (message.type === 'result') break;
  return requestOf(run).thinking;
}

/**
 * The effort levels Claude Code sends as asked on `model`: one session, its
 * level changed before each turn as the app changes a running session's.
 */
async function levelsSentAsAsked(model: string): Promise<EffortLevel[]> {
  const run = `${model} effort`;
  const input = new AsyncChannel<SDKUserMessage>();
  const conversation = query({ prompt: input, options: optionsFor(run, model) });
  const sent: EffortLevel[] = [];
  try {
    for (const level of EFFORT_LEVELS) {
      await conversation.applyFlagSettings({ effortLevel: level });
      input.push({ type: 'user', message: { role: 'user', content: 'Hello' }, parent_tool_use_id: null });
      for (;;) {
        const { value, done } = await conversation.next();
        if (done) throw new Error(`the session of ${model} ended early`);
        if (value.type === 'result') break;
      }
      if (requestOf(run).effort === level) sent.push(level);
    }
  } finally {
    conversation.close();
  }
  return sent;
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
    sent[value] = await thinkingWhenDisabled(value);
  });

  const listed = Object.fromEntries(VERSIONS.map((row) => [row.value, row.supportsThinkingOff ? 'disabled' : 'adaptive']));
  expect(sent).toEqual(listed);
  expect(new Set(Object.values(listed))).toEqual(new Set(['disabled', 'adaptive']));
}, TEST_TIMEOUT_MS);

it('lists for each version the effort levels Claude Code sends as asked', async () => {
  const sent: Record<string, EffortLevel[]> = {};
  await onEach(VERSIONS, async ({ value }) => {
    sent[value] = await levelsSentAsAsked(value);
  });

  expect(Object.fromEntries(VERSIONS.map((row) => [row.value, effortLevelsFor(row)]))).toEqual(sent);
}, TEST_TIMEOUT_MS);

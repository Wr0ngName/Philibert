/**
 * The Windows sandbox's setup, run through Claude Code's `sandbox status` and
 * `sandbox install`. A real process each time: a stand-in CLI script printing
 * what CLI 2.1.280 prints on Windows (it cannot run its Windows setup here),
 * and the real bundled CLI for what it says on this platform.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const cli = vi.hoisted(() => ({ path: null as string | null }));

vi.mock('../../../utils/resourcePaths', () => ({
  ClaudeCliPaths: { findBundledCli: () => cli.path },
}));

vi.mock('../../../utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const REAL_CLI = path.resolve('node_modules/@anthropic-ai/claude-code/bin/claude.exe');

let dir: string;

/** A stand-in CLI answering `sandbox status` and `sandbox install` with these lines and exit codes; it logs each call. */
function standIn(answers: { status?: [string, number]; install?: [string, number] }): void {
  const status = answers.status ?? ['', 0];
  const install = answers.install ?? ['', 0];
  const script = [
    '#!/bin/sh',
    `echo "$@" >> '${dir}/calls'`,
    `if [ "$2" = status ]; then printf '%s\\n' '${status[0]}'; exit ${status[1]}; fi`,
    `if [ "$2" = install ]; then printf '%s\\n' '${install[0]}'; exit ${install[1]}; fi`,
    'exit 2',
  ].join('\n');
  cli.path = path.join(dir, 'claude.exe');
  fs.writeFileSync(cli.path, script, { mode: 0o755 });
}

const calls = () => (fs.existsSync(path.join(dir, 'calls')) ? fs.readFileSync(path.join(dir, 'calls'), 'utf8').trim().split('\n') : []);

const statusLine = (fields: Record<string, unknown>) => JSON.stringify({ statusVersion: 3, available: true, ...fields });

/** The module afresh: what it learnt about the setup is per app run. */
const load = async () => {
  vi.resetModules();
  return import('../windowsSandbox');
};

const configDir = process.env.CLAUDE_CONFIG_DIR;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'philibert-windows-sandbox-'));
  // The real CLI reads its settings: from a folder of the test's, never ~/.claude.
  process.env.CLAUDE_CONFIG_DIR = dir;
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  cli.path = null;
  if (configDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = configDir;
});

describe('windowsSandboxStatus', () => {
  it('reads whether it is set up, and what is missing, from the status line', async () => {
    standIn({ status: [statusLine({ installed: false, policyLocked: false, reasons: ['Sandbox user not provisioned'] }), 0] });
    const { windowsSandboxStatus } = await load();

    expect(await windowsSandboxStatus()).toEqual({ available: true, installed: false, policyLocked: false, reasons: ['Sandbox user not provisioned'] });
    expect(calls()).toEqual(['sandbox status']);
  });

  it('says when an administrator manages it', async () => {
    standIn({ status: [statusLine({ installed: false, policyLocked: true, reasons: [] }), 0] });
    const { windowsSandboxStatus } = await load();

    expect(await windowsSandboxStatus()).toEqual({ available: true, installed: false, policyLocked: true, reasons: [] });
  });

  it('cannot tell when the CLI prints no status, or is not there', async () => {
    standIn({ status: ['error: unknown command sandbox', 1] });
    const { windowsSandboxStatus } = await load();
    expect(await windowsSandboxStatus()).toEqual({ available: null, installed: null, policyLocked: false, reasons: [] });

    cli.path = null;
    expect(await windowsSandboxStatus()).toEqual({ available: null, installed: null, policyLocked: false, reasons: [] });
  });

  it('gets the real CLI\'s answer on this platform, where there is no Windows setup', async () => {
    cli.path = REAL_CLI;
    const { windowsSandboxStatus } = await load();

    expect(await windowsSandboxStatus()).toEqual({
      available: false,
      installed: false,
      policyLocked: false,
      reasons: ['Windows sandbox install is only available on native Windows.'],
    });
  }, 30_000);
});

describe('installWindowsSandbox', () => {
  it('runs the install, and reports it done', async () => {
    standIn({ install: [JSON.stringify({ status: 'ok', message: 'Sandbox user and network filters installed.' }), 0] });
    const { installWindowsSandbox } = await load();

    expect(await installWindowsSandbox()).toEqual({ status: 'ok', message: 'Sandbox user and network filters installed.' });
    expect(calls()).toEqual(['sandbox install']);
  });

  it('reports a declined Windows prompt, which exits non-zero with its result', async () => {
    standIn({ install: [JSON.stringify({ status: 'cancelled', message: 'Install was cancelled at the elevation prompt.' }), 1] });
    const { installWindowsSandbox } = await load();

    expect(await installWindowsSandbox()).toEqual({ status: 'cancelled', message: 'Install was cancelled at the elevation prompt.' });
  });

  it('reports an error when the CLI prints no result, or one it does not know', async () => {
    standIn({ install: ['Segmentation fault', 139] });
    const { installWindowsSandbox } = await load();
    expect(await installWindowsSandbox()).toEqual({ status: 'error', message: 'Claude Code did not report how the setup went.' });

    standIn({ install: [JSON.stringify({ status: 'maybe', message: '?' }), 1] });
    expect(await installWindowsSandbox()).toEqual({ status: 'error', message: 'Claude Code did not report how the setup went.' });
  });

  it('gets the real CLI\'s answer on this platform: unavailable', async () => {
    cli.path = REAL_CLI;
    const { installWindowsSandbox } = await load();

    expect(await installWindowsSandbox()).toEqual({
      status: 'unavailable',
      message: 'Windows sandbox install is only available on native Windows.',
    });
  }, 30_000);
});

describe('windowsSandboxState', () => {
  const NOT_SET_UP = statusLine({ installed: false, policyLocked: false, reasons: ['Sandbox user not provisioned'] });

  it('tells a sandbox not set up from one Claude Code does not offer, as on Windows without its experimental flag', async () => {
    standIn({ status: [NOT_SET_UP, 0] });
    const { windowsSandboxState } = await load();
    expect(await windowsSandboxState()).toBe('not-set-up');

    // What CLI 2.1.280 prints on Windows with the flag off.
    standIn({ status: [statusLine({ available: false, installed: false, policyLocked: false, reasons: ['The Windows sandbox is not enabled on this build.'] }), 0] });
    expect(await windowsSandboxState()).toBe('not-offered');

    standIn({ status: ['not json', 1] });
    expect(await windowsSandboxState()).toBe('unknown');
  });

  it('asks again while it is not set up, so a setup done meanwhile counts at once', async () => {
    standIn({ status: [NOT_SET_UP, 0] });
    const { windowsSandboxState } = await load();
    expect(await windowsSandboxState()).toBe('not-set-up');

    standIn({ status: [statusLine({ installed: true, policyLocked: false, reasons: [] }), 0] });
    expect(await windowsSandboxState()).toBe('ready');
    expect(calls()).toEqual(['sandbox status', 'sandbox status']);
  });

  it('asks no more once it is set up, by the install or found so', async () => {
    standIn({
      status: [NOT_SET_UP, 0],
      install: [JSON.stringify({ status: 'ok', message: 'done' }), 0],
    });
    const { installWindowsSandbox, windowsSandboxState } = await load();
    await installWindowsSandbox();

    expect(await windowsSandboxState()).toBe('ready');
    expect(calls()).toEqual(['sandbox install']);
  });
});

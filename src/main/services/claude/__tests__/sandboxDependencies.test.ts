/**
 * What a sandboxed discussion needs installed, found on the PATH as the CLI
 * finds it — real files in a scratch folder. On Windows, whether its setup is
 * done, as a stand-in CLI's `sandbox status` says (windowsSandbox.test.ts
 * covers that command).
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  WINDOWS_SANDBOX_NOT_SET_UP_NOTICE,
  missingSandboxTools,
  sandboxBlocker,
  sandboxUnavailableNotice,
} from '../sandboxDependencies';

const cli = vi.hoisted(() => ({ path: null as string | null }));

vi.mock('../../../utils/resourcePaths', () => ({
  ClaudeCliPaths: { findBundledCli: () => cli.path },
}));

vi.mock('../../../utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'philibert-path-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  cli.path = null;
});

function install(name: string, mode = 0o755): void {
  fs.writeFileSync(path.join(dir, name), '#!/bin/sh\n', { mode });
}

describe('missingSandboxTools', () => {
  it('finds bubblewrap and socat on the PATH on Linux', () => {
    install('bwrap');
    install('socat');

    expect(missingSandboxTools('linux', ['/nonexistent', dir].join(path.delimiter))).toEqual([]);
  });

  it('names each one that is not there', () => {
    install('socat');

    expect(missingSandboxTools('linux', dir)).toEqual(['bwrap']);
    expect(missingSandboxTools('linux', '')).toEqual(['bwrap', 'socat']);
  });

  it('does not count a file that cannot be run', () => {
    install('bwrap', 0o644);
    install('socat');

    expect(missingSandboxTools('linux', dir)).toEqual(['bwrap']);
  });

  it('needs nothing installed on macOS, nor on Windows, which is set up instead', () => {
    expect(missingSandboxTools('darwin', '')).toEqual([]);
    expect(missingSandboxTools('win32', '')).toEqual([]);
  });
});

describe('sandboxUnavailableNotice', () => {
  it('says what is missing, how to install it, and the way to go on without the sandbox', () => {
    expect(sandboxUnavailableNotice(['bwrap'])).toBe(
      'This discussion runs shell commands in a sandbox, and the sandbox cannot start: bwrap is not installed. '
      + 'Install it (for example: sudo apt install bubblewrap socat), or turn the sandbox off for this discussion '
      + 'in its permissions menu (the shield) — its commands then run unrestricted.',
    );
    expect(sandboxUnavailableNotice(['bwrap', 'socat'])).toContain('bwrap and socat are not installed. Install them');
  });
});

describe('sandboxBlocker', () => {
  /** A stand-in CLI whose `sandbox status` says the Windows setup is done or not. */
  function windowsSetUp(installed: boolean): void {
    cli.path = path.join(dir, 'claude.exe');
    const line = JSON.stringify({ statusVersion: 3, installed, policyLocked: false, reasons: [] });
    fs.writeFileSync(cli.path, `#!/bin/sh\nprintf '%s\\n' '${line}'\n`, { mode: 0o755 });
  }

  it('on Linux, says which tools are missing', async () => {
    expect(await sandboxBlocker('linux', '')).toBe(sandboxUnavailableNotice(['bwrap', 'socat']));
    install('bwrap');
    install('socat');
    expect(await sandboxBlocker('linux', dir)).toBeNull();
  });

  it('on Windows, says where to set it up until it is', async () => {
    windowsSetUp(false);
    expect(await sandboxBlocker('win32', '')).toBe(WINDOWS_SANDBOX_NOT_SET_UP_NOTICE);
    expect(WINDOWS_SANDBOX_NOT_SET_UP_NOTICE).toContain('Set it up from this discussion\'s permissions menu (the shield) or in Settings, Discussions tab');

    windowsSetUp(true);
    expect(await sandboxBlocker('win32', '')).toBeNull();
  });

  it('holds nothing back on macOS', async () => {
    windowsSetUp(false);
    expect(await sandboxBlocker('darwin', '')).toBeNull();
  });
});

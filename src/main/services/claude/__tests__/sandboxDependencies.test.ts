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
  WINDOWS_SANDBOX_NOT_OFFERED_NOTICE,
  WINDOWS_SANDBOX_NOT_SET_UP_NOTICE,
  missingSandboxTools,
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
  /** The module afresh: what it learns of the Windows setup is per app run. */
  const fresh = async () => {
    vi.resetModules();
    return import('../sandboxDependencies');
  };

  /** A stand-in CLI whose `sandbox status` says the Windows setup is done or not, and offered or not. */
  function windowsSetUp(installed: boolean, available = true): void {
    cli.path = path.join(dir, 'claude.exe');
    const line = JSON.stringify({ statusVersion: 3, available, installed, policyLocked: false, reasons: [] });
    fs.writeFileSync(cli.path, `#!/bin/sh\nprintf '%s\\n' '${line}'\n`, { mode: 0o755 });
  }

  it('on Linux, says which tools are missing', async () => {
    expect(await (await fresh()).sandboxBlocker('linux', '')).toBe(sandboxUnavailableNotice(['bwrap', 'socat']));
    install('bwrap');
    install('socat');
    expect(await (await fresh()).sandboxBlocker('linux', dir)).toBeNull();
  });

  it('on Windows, says where to set it up until it is', async () => {
    windowsSetUp(false);
    expect(await (await fresh()).sandboxBlocker('win32', '')).toBe(WINDOWS_SANDBOX_NOT_SET_UP_NOTICE);
    expect(WINDOWS_SANDBOX_NOT_SET_UP_NOTICE).toContain('Send it again: it runs unsandboxed');

    windowsSetUp(true);
    expect(await (await fresh()).sandboxBlocker('win32', '')).toBeNull();
  });

  it('on Windows where Claude Code does not offer the sandbox, says so and to send again, offering no setup', async () => {
    windowsSetUp(false, false);

    expect(await (await fresh()).sandboxBlocker('win32', '')).toBe(WINDOWS_SANDBOX_NOT_OFFERED_NOTICE);
    expect(WINDOWS_SANDBOX_NOT_OFFERED_NOTICE).toContain('does not offer its sandbox on this computer');
    expect(WINDOWS_SANDBOX_NOT_OFFERED_NOTICE).toContain('Send it again: it runs unsandboxed');
    expect(WINDOWS_SANDBOX_NOT_OFFERED_NOTICE).not.toContain('Set it up');
  });

  it('holds nothing back on macOS', async () => {
    windowsSetUp(false);
    expect(await (await fresh()).sandboxBlocker('darwin', '')).toBeNull();
  });

  it('lets a new discussion start sandboxed everywhere, on Windows only once the sandbox is set up', async () => {
    windowsSetUp(false, false);
    expect(await (await fresh()).sandboxUsable('win32')).toBe(false);
    expect(await (await fresh()).sandboxUsable('linux')).toBe(true);

    windowsSetUp(false, true);
    expect(await (await fresh()).sandboxUsable('win32')).toBe(false);

    windowsSetUp(true, true);
    expect(await (await fresh()).sandboxUsable('win32')).toBe(true);
  });
});

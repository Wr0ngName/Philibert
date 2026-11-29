/**
 * What the app knows of the Windows sandbox (useWindowsSandbox): whether it
 * can be used here, read from Claude Code through the preload API — the only
 * thing faked.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../utils/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { resetWindowsSandboxState, useWindowsSandbox } from '../useWindowsSandbox';

const NOT_OFFERED = { available: false, installed: false, policyLocked: false, reasons: [] };
const UNKNOWN = { available: null, installed: null, policyLocked: false, reasons: [] };

let windowsStatus: ReturnType<typeof vi.fn>;

function on(platform: string): void {
  (window as unknown as { electron: unknown }).electron = { platform, sandbox: { windowsStatus, installWindows: vi.fn() } };
}

beforeEach(() => {
  resetWindowsSandboxState();
  windowsStatus = vi.fn();
});

afterEach(resetWindowsSandboxState);

describe('useWindowsSandbox', () => {
  it('asks nothing off Windows, where the sandbox can always be used', async () => {
    on('linux');
    await useWindowsSandbox().known();

    expect(windowsStatus).not.toHaveBeenCalled();
    expect(useWindowsSandbox().offered()).toBe(true);
  });

  it('reads the status once on Windows, however many wait for it', async () => {
    on('win32');
    windowsStatus.mockResolvedValue(NOT_OFFERED);

    await Promise.all([useWindowsSandbox().known(), useWindowsSandbox().known()]);
    await useWindowsSandbox().known();

    expect(windowsStatus).toHaveBeenCalledTimes(1);
    expect(useWindowsSandbox().offered()).toBe(false);
  });

  it('reads it again while it could not be told, rather than going on a guess', async () => {
    on('win32');
    windowsStatus.mockResolvedValueOnce(UNKNOWN).mockResolvedValueOnce(NOT_OFFERED);

    await useWindowsSandbox().known();
    expect(useWindowsSandbox().offered()).toBe(true);
    await useWindowsSandbox().known();

    expect(windowsStatus).toHaveBeenCalledTimes(2);
    expect(useWindowsSandbox().offered()).toBe(false);
  });
});

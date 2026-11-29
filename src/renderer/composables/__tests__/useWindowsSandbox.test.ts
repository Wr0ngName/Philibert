/**
 * What the app knows of the Windows sandbox (useWindowsSandbox): whether it
 * can be used here — only once set up — and whether it can be set up, read
 * from Claude Code through the preload API, the only thing faked.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../utils/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { resetWindowsSandboxState, useWindowsSandbox } from '../useWindowsSandbox';

const NOT_OFFERED = { available: false, installed: false, policyLocked: false, reasons: [] };
const NOT_SET_UP = { available: true, installed: false, policyLocked: false, reasons: [] };
const MANAGED = { available: true, installed: false, policyLocked: true, reasons: [] };
const SET_UP = { available: true, installed: true, policyLocked: false, reasons: [] };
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
    expect(useWindowsSandbox().usable()).toBe(true);
    expect(useWindowsSandbox().settable()).toBe(false);
  });

  it.each([
    ['not offered', NOT_OFFERED, false, false],
    ['offered, not set up', NOT_SET_UP, false, true],
    ['not set up, an administrator managing it', MANAGED, false, false],
    ['set up', SET_UP, true, false],
  ])('on Windows, %s: usable %s, settable %s', async (_case, status, usable, settable) => {
    on('win32');
    windowsStatus.mockResolvedValue(status);
    await useWindowsSandbox().known();

    expect(useWindowsSandbox().usable()).toBe(usable);
    expect(useWindowsSandbox().settable()).toBe(settable);
  });

  it('reads the status once on Windows, however many wait for it', async () => {
    on('win32');
    windowsStatus.mockResolvedValue(NOT_OFFERED);

    await Promise.all([useWindowsSandbox().known(), useWindowsSandbox().known()]);
    await useWindowsSandbox().known();

    expect(windowsStatus).toHaveBeenCalledTimes(1);
  });

  it('takes it as not usable while it cannot be told, and reads it again rather than going on a guess', async () => {
    on('win32');
    windowsStatus.mockResolvedValueOnce(UNKNOWN).mockResolvedValueOnce(SET_UP);

    await useWindowsSandbox().known();
    expect(useWindowsSandbox().usable()).toBe(false);
    await useWindowsSandbox().known();

    expect(windowsStatus).toHaveBeenCalledTimes(2);
    expect(useWindowsSandbox().usable()).toBe(true);
  });
});

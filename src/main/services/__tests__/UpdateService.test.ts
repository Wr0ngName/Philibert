/**
 * Checking for an update: what the service says when the updater cannot
 * update this install, or the release has no feed for this platform.
 *
 * Reported: on Linux, updates never came, and nothing in the log said why —
 * electron-updater took the .deb install for an AppImage and switched itself
 * off, and the release had no latest-linux.yml, whose 404 was logged as "No
 * releases published". Electron and electron-updater are the boundaries
 * mocked; the logger is the real one, watched.
 */

import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import log from 'electron-log';
import { DownloadedUpdateHelper } from 'electron-updater/out/DownloadedUpdateHelper';
import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';

const { mockApp, mockNet, mockAutoUpdater } = vi.hoisted(() => {
  /** electron-updater's autoUpdater is an EventEmitter; its listeners are kept here. */
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const autoUpdater = {
    setFeedURL: vi.fn(),
    on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
    }),
    removeListener: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      listeners.set(event, (listeners.get(event) ?? []).filter((l) => l !== listener));
    }),
    emit(event: string, ...args: unknown[]) {
      for (const listener of listeners.get(event) ?? []) listener(...args);
    },
    reset() { listeners.clear(); },
    checkForUpdates: vi.fn(),
    downloadUpdate: vi.fn(),
    quitAndInstall: vi.fn(),
    /** Private in electron-updater: its cache of downloaded updates (update-cache.ts). */
    getOrCreateDownloadHelper: vi.fn(),
    requestHeaders: undefined as unknown,
    autoDownload: true,
    // electron-updater's default (AppUpdater).
    autoInstallOnAppQuit: true,
    logger: null as unknown,
  };
  return {
    mockApp: {
      getVersion: vi.fn(() => '0.25.11-rc.1'),
      getPath: vi.fn(() => '/mock/user/data'),
    },
    mockNet: { request: vi.fn() },
    mockAutoUpdater: autoUpdater,
  };
});

vi.mock('electron', () => ({ app: mockApp, net: mockNet, BrowserWindow: class {} }));
vi.mock('electron-updater', () => ({ autoUpdater: mockAutoUpdater }));

import logger from '../../utils/logger';
import type ConfigService from '../ConfigService';
import UpdateService, { FIRST_UPDATE_CHECK_DELAY_MS, UPDATE_CHECK_INTERVAL_MS, manualInstallCommand } from '../UpdateService';

/** The GitLab releases API answering with these tags. */
function releasesAre(tags: string[]): void {
  mockNet.request.mockImplementation(() => {
    const request = new EventEmitter() as EventEmitter & { setHeader: () => void; end: () => void };
    request.setHeader = () => undefined;
    request.end = () => {
      const response = new EventEmitter() as EventEmitter & { statusCode: number };
      response.statusCode = 200;
      request.emit('response', response);
      response.emit('data', Buffer.from(JSON.stringify(tags.map((tag_name) => ({ tag_name })))));
      response.emit('end');
    };
    return request;
  });
}

// main.log itself is not what these tests check: written, it would go to the
// mocked userData path, /mock/user/data/logs, which cannot be created.
log.transports.file.level = false;

/** The logger's `level`, silenced and watched: a test says what it expects logged. */
function watchLog(level: 'warn' | 'error') {
  return vi.spyOn(logger, level).mockImplementation(() => undefined);
}

function service(): UpdateService {
  const config = { getUpdateChannel: async () => 'rc' } as unknown as ConfigService;
  return new UpdateService(() => null, config);
}

/** electron-updater's cache of downloaded updates, real, in a folder of the test's: empty unless a test downloads into it. */
let updateCache: DownloadedUpdateHelper;
let cacheRoot: string;

beforeEach(() => {
  vi.clearAllMocks();
  mockAutoUpdater.reset();
  releasesAre(['v0.25.11-rc.1', 'v0.25.11-rc.2']);
  cacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'philibert-update-service-'));
  updateCache = new DownloadedUpdateHelper(cacheRoot);
  mockAutoUpdater.getOrCreateDownloadHelper.mockResolvedValue(updateCache);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(cacheRoot, { recursive: true, force: true });
});

describe('the updater', () => {
  // What it logs — the command an install runs and what it printed when it
  // failed — used to go to a console no installed app has.
  it('logs into main.log', () => {
    service();

    expect(mockAutoUpdater.logger).toBe(logger);
  });

  // Installed on quit, the update ran silently once the window closed, and
  // stopped every Philibert started while it worked.
  it('installs nothing when the app quits', () => {
    service();

    expect(mockAutoUpdater.autoInstallOnAppQuit).toBe(false);
  });
});

// Reported: on Linux, "Restart now" (now "Install update") did nothing. pkexec found no polkit
// agent for the app's process and exited 127; electron-updater reported it
// as an event, not a throw, so nothing reached the button.
describe('installing the downloaded update', () => {
  const DEB = '/home/u/.cache/Philibert/pending/philibert_0.25.12_amd64.deb';

  async function downloaded(): Promise<UpdateService> {
    const updates = service();
    mockAutoUpdater.checkForUpdates.mockResolvedValue({ updateInfo: { version: '0.25.11-rc.2' } });
    await updates.checkForUpdates();
    mockAutoUpdater.emit('update-downloaded', { version: '0.25.11-rc.2', downloadedFile: DEB });
    return updates;
  }

  it('says why it could not, with the file, a command to install it by hand and the release page', async () => {
    const updates = await downloaded();
    const error = watchLog('error');
    const failure = new Error('Command pkexec exited with code 127');
    mockAutoUpdater.quitAndInstall.mockImplementation(() => {
      mockAutoUpdater.emit('error', failure);
    });

    expect(await updates.installUpdate()).toEqual({
      installed: false,
      reason: 'failed',
      error: 'Command pkexec exited with code 127',
      downloadedFile: DEB,
      installCommand: `sudo apt install '${DEB}'`,
      releaseUrl: 'https://dev.web.wr0ng.name/wrongname/philibert/-/releases/v0.25.11-rc.2',
    });
    // Once as any error of the updater, once as this install's.
    expect(error.mock.calls).toEqual([
      ['Update error', failure],
      ['The update could not be installed', {
        error: 'Command pkexec exited with code 127', tag: 'v0.25.11-rc.2', downloadedFile: DEB,
      }],
    ]);
  });

  it('reports it installed when the installer raised nothing — the app then quits', async () => {
    const updates = await downloaded();
    mockAutoUpdater.quitAndInstall.mockImplementation(() => undefined);

    expect(await updates.installUpdate()).toEqual({ installed: true });
  });

  it('stops listening for errors once the install has been asked for', async () => {
    const updates = await downloaded();
    mockAutoUpdater.quitAndInstall.mockImplementation(() => undefined);
    await updates.installUpdate();

    // A later error, from another check, is not this install's.
    const error = watchLog('error');
    mockAutoUpdater.quitAndInstall.mockImplementation(() => undefined);
    mockAutoUpdater.emit('error', new Error('later'));
    expect(await updates.installUpdate()).toEqual({ installed: true });
    expect(error).toHaveBeenCalledExactlyOnceWith('Update error', new Error('later'));
  });

  describe('made ready to quit first (setBeforeInstall)', () => {
    it('installs only once ready: asked and saved before, as installing quits the app', async () => {
      const updates = await downloaded();
      const order: string[] = [];
      updates.setBeforeInstall(async () => { order.push('prepared'); return true; }, () => order.push('abandoned'));
      mockAutoUpdater.quitAndInstall.mockImplementation(() => { order.push('installed'); });

      expect(await updates.installUpdate()).toEqual({ installed: true });
      expect(order).toEqual(['prepared', 'installed']);
    });

    it('installs nothing when the user keeps working', async () => {
      const updates = await downloaded();
      updates.setBeforeInstall(async () => false, vi.fn());

      expect(await updates.installUpdate()).toEqual({ installed: false, reason: 'kept-working' });
      expect(mockAutoUpdater.quitAndInstall).not.toHaveBeenCalled();
    });

    it('says the quit was abandoned when the install failed and the app stays open', async () => {
      const updates = await downloaded();
      const abandoned = vi.fn();
      updates.setBeforeInstall(async () => true, abandoned);
      const error = watchLog('error');
      mockAutoUpdater.quitAndInstall.mockImplementation(() => {
        mockAutoUpdater.emit('error', new Error('Command pkexec exited with code 127'));
      });

      expect(await updates.installUpdate()).toMatchObject({ installed: false, reason: 'failed' });
      expect(abandoned).toHaveBeenCalledTimes(1);
      expect(error.mock.calls).toEqual([
        ['Update error', new Error('Command pkexec exited with code 127')],
        ['The update could not be installed', expect.objectContaining({ error: 'Command pkexec exited with code 127' })],
      ]);
    });

    it('does not say so when it installed', async () => {
      const updates = await downloaded();
      const abandoned = vi.fn();
      updates.setBeforeInstall(async () => true, abandoned);
      mockAutoUpdater.quitAndInstall.mockImplementation(() => undefined);

      await updates.installUpdate();

      expect(abandoned).not.toHaveBeenCalled();
    });
  });
});

describe('the command to install a package by hand', () => {
  it('installs a .deb with apt and an .rpm with dnf', () => {
    expect(manualInstallCommand('/tmp/p_1_amd64.deb')).toBe("sudo apt install '/tmp/p_1_amd64.deb'");
    expect(manualInstallCommand('/tmp/p-1.x86_64.rpm')).toBe("sudo dnf install '/tmp/p-1.x86_64.rpm'");
  });

  it('quotes the path, spaces, tildes and quotes included', () => {
    expect(manualInstallCommand("/home/o'neil/my files/p_0.1~rc.1_amd64.deb"))
      .toBe(`sudo apt install '/home/o'\\''neil/my files/p_0.1~rc.1_amd64.deb'`);
  });

  it('has none for anything else', () => {
    expect(manualInstallCommand('C:\\Temp\\Philibert-Setup.exe')).toBeNull();
  });
});

describe('checking for an update', () => {
  it('points the updater at the newest release of the channel and reports it', async () => {
    mockAutoUpdater.checkForUpdates.mockResolvedValue({ updateInfo: { version: '0.25.11-rc.2' } });

    const result = await service().checkForUpdates();

    expect(mockAutoUpdater.setFeedURL).toHaveBeenLastCalledWith({
      provider: 'generic',
      url: 'https://dev.web.wr0ng.name/api/v4/projects/wrongname%2Fphilibert/packages/generic/releases/0.25.11-rc.2',
    });
    expect(result).toEqual({ status: 'available', update: { version: '0.25.11-rc.2' } });
  });

  it('says so when the updater does not update this kind of install', async () => {
    const warn = watchLog('warn');
    mockAutoUpdater.checkForUpdates.mockResolvedValue(null);

    const result = await service().checkForUpdates();

    expect(result).toEqual({ status: 'failed', reason: 'unsupported-install', version: '0.25.11-rc.2' });
    expect(warn).toHaveBeenCalledExactlyOnceWith('The updater is not active for this install', {
      platform: process.platform,
      latestVersion: '0.25.11-rc.2',
    });
  });

  it("says the release has no feed for this platform, not that there is no release", async () => {
    const warn = watchLog('warn');
    const info = vi.spyOn(logger, 'info');
    mockAutoUpdater.checkForUpdates.mockRejectedValue(
      new Error('Cannot find latest-linux.yml in the latest release artifacts (…/latest-linux.yml): HttpError: 404'),
    );

    const result = await service().checkForUpdates();

    expect(result).toEqual({ status: 'failed', reason: 'no-feed', version: '0.25.11-rc.2' });
    expect(warn).toHaveBeenCalledExactlyOnceWith('The release has no update feed for this platform', expect.objectContaining({
      platform: process.platform,
    }));
    expect(info).not.toHaveBeenCalledWith('No releases published to package registry yet');
  });

  it('does not ask the updater when already on the newest release', async () => {
    releasesAre(['v0.25.10', 'v0.25.11-rc.1']);

    const result = await service().checkForUpdates();

    expect(result).toEqual({ status: 'up-to-date', latestVersion: '0.25.11-rc.1' });
    expect(mockAutoUpdater.checkForUpdates).not.toHaveBeenCalled();
  });

  it('says there is no release on the channel when there is none', async () => {
    releasesAre([]);

    expect(await service().checkForUpdates()).toEqual({ status: 'failed', reason: 'no-release' });
  });

  it('says why the check failed, with the release it found', async () => {
    mockAutoUpdater.checkForUpdates.mockRejectedValue(new Error('net::ERR_CONNECTION_RESET'));
    const error = watchLog('error');

    expect(await service().checkForUpdates())
      .toEqual({ status: 'failed', reason: 'error', version: '0.25.11-rc.2', message: 'net::ERR_CONNECTION_RESET' });
    expect(error).toHaveBeenCalledExactlyOnceWith('Failed to check for updates', new Error('net::ERR_CONNECTION_RESET'));
  });

  it('asked again while it checks, joins the check under way', async () => {
    let answer!: (value: unknown) => void;
    mockAutoUpdater.checkForUpdates.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    const updates = service();

    const first = updates.checkForUpdates();
    const second = updates.checkForUpdates();
    await vi.waitFor(() => expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalled());
    answer({ updateInfo: { version: '0.25.11-rc.2' } });

    expect(await second).toEqual(await first);
    expect(mockNet.request).toHaveBeenCalledTimes(1);
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
  });
});

describe('checking once an update is downloading or downloaded', () => {
  async function offered(): Promise<UpdateService> {
    mockAutoUpdater.checkForUpdates.mockResolvedValue({ updateInfo: { version: '0.25.11-rc.2' } });
    const updates = service();
    await updates.checkForUpdates();
    vi.clearAllMocks();
    return updates;
  }

  it('says it is downloading, without checking', async () => {
    const updates = await offered();
    mockAutoUpdater.downloadUpdate.mockReturnValue(new Promise(() => {}));
    void updates.downloadUpdate();

    expect(await updates.checkForUpdates()).toEqual({ status: 'pending', version: '0.25.11-rc.2', downloaded: false });
    expect(mockNet.request).not.toHaveBeenCalled();
  });

  it('says it is downloaded, without checking', async () => {
    const updates = await offered();
    mockAutoUpdater.emit('update-downloaded', { version: '0.25.11-rc.2', downloadedFile: '/tmp/philibert.deb' });

    expect(await updates.checkForUpdates()).toEqual({ status: 'pending', version: '0.25.11-rc.2', downloaded: true });
    expect(mockNet.request).not.toHaveBeenCalled();
  });

  it('checks again once a download failed', async () => {
    const updates = await offered();
    mockAutoUpdater.downloadUpdate.mockRejectedValue(new Error('net::ERR_CONNECTION_RESET'));
    const error = watchLog('error');
    await expect(updates.downloadUpdate()).rejects.toThrow();
    expect(error).toHaveBeenCalledExactlyOnceWith('Failed to download update', new Error('net::ERR_CONNECTION_RESET'));
    mockAutoUpdater.checkForUpdates.mockResolvedValue({ updateInfo: { version: '0.25.11-rc.2' } });

    expect(await updates.checkForUpdates()).toEqual({ status: 'available', update: { version: '0.25.11-rc.2' } });
  });
});

// Reported: closed without installing the update downloaded, the app
// offered it again to download at the next start, as if it never was.
describe('checking for an update an earlier launch downloaded', () => {
  const INSTALLER = 'Philibert-Setup-0.25.11-rc.2.exe';
  const sha512 = (content: string) => createHash('sha512').update(content).digest('base64');
  /** The release 0.25.11-rc.2, as electron-updater read its feed. */
  const release = (content: string) => ({
    version: '0.25.11-rc.2',
    files: [{ url: INSTALLER, sha512: sha512(content) }],
    path: INSTALLER,
    sha512: sha512(content),
    releaseDate: '2026-12-07T00:00:00Z',
  });
  const RELEASE = release('installer');

  /** What the window was sent, in order. */
  function windowWatched(): { updates: UpdateService; sent: string[] } {
    const sent: string[] = [];
    const window = { isDestroyed: () => false, webContents: { send: (channel: string) => sent.push(channel) } };
    const config = { getUpdateChannel: async () => 'rc' } as unknown as ConfigService;
    return { updates: new UpdateService(() => window as never, config), sent };
  }

  /** The installer, downloaded by a launch that then closed: what electron-updater leaves in its cache. */
  async function downloadedEarlier(content: string): Promise<string> {
    const file = path.join(updateCache.cacheDirForPendingUpdate, INSTALLER);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    const update = release(content);
    await updateCache.setDownloadedFile(file, null, update as never, { url: new URL(`https://example.test/${INSTALLER}`), info: update.files[0] }, INSTALLER, true);
    return file;
  }

  beforeEach(() => {
    mockAutoUpdater.checkForUpdates.mockResolvedValue({ updateInfo: RELEASE });
  });

  it('offers it ready to install: downloaded again from the file there, then offered', async () => {
    const file = await downloadedEarlier('installer');
    // electron-updater, finding the file whole, says it is downloaded and fetches nothing.
    mockAutoUpdater.downloadUpdate.mockImplementation(async () => {
      mockAutoUpdater.emit('update-downloaded', { version: '0.25.11-rc.2', downloadedFile: file });
      return [file];
    });
    const { updates, sent } = windowWatched();

    expect(await updates.checkForUpdates()).toEqual({ status: 'pending', version: '0.25.11-rc.2', downloaded: true });
    expect(mockAutoUpdater.downloadUpdate).toHaveBeenCalledOnce();
    // Downloaded first: the banner then shows the offer ready to install, never to download.
    expect(sent).toEqual(['update:downloaded', 'update:available']);
  });

  it('offers it to download when none was', async () => {
    const { updates, sent } = windowWatched();

    expect(await updates.checkForUpdates()).toEqual({ status: 'available', update: { version: '0.25.11-rc.2', releaseDate: RELEASE.releaseDate } });
    expect(mockAutoUpdater.downloadUpdate).not.toHaveBeenCalled();
    expect(sent).toEqual(['update:available']);
  });

  it('offers a newer release to download, the one downloaded being older', async () => {
    await downloadedEarlier('older installer');
    const { updates, sent } = windowWatched();

    expect(await updates.checkForUpdates()).toMatchObject({ status: 'available' });
    expect(mockAutoUpdater.downloadUpdate).not.toHaveBeenCalled();
    expect(sent).toEqual(['update:available']);
  });

  it('offers it to download when the file there is damaged', async () => {
    const file = await downloadedEarlier('installer');
    fs.writeFileSync(file, 'install');
    const warn = watchLog('warn');
    const { updates, sent } = windowWatched();

    expect(await updates.checkForUpdates()).toMatchObject({ status: 'available' });
    // electron-updater's, which then empties its cache.
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^Sha512 checksum doesn't match the latest available update/));
    expect(mockAutoUpdater.downloadUpdate).not.toHaveBeenCalled();
    expect(sent).toEqual(['update:available']);
  });

  it('offers it to download when reusing the file failed', async () => {
    await downloadedEarlier('installer');
    const failure = new Error('EACCES: permission denied');
    mockAutoUpdater.downloadUpdate.mockRejectedValue(failure);
    const error = watchLog('error');
    const { updates, sent } = windowWatched();

    expect(await updates.checkForUpdates()).toMatchObject({ status: 'available' });
    expect(error).toHaveBeenCalledExactlyOnceWith('Failed to download update', failure);
    expect(sent).toEqual(['update:available']);
  });

  it('offers it to download when the cache cannot be read, and says why', async () => {
    const failure = new TypeError('getOrCreateDownloadHelper is not a function');
    mockAutoUpdater.getOrCreateDownloadHelper.mockRejectedValue(failure);
    const warn = watchLog('warn');
    const { updates, sent } = windowWatched();

    expect(await updates.checkForUpdates()).toMatchObject({ status: 'available' });
    expect(warn).toHaveBeenCalledExactlyOnceWith('Could not tell whether the update was downloaded before', failure);
    expect(sent).toEqual(['update:available']);
  });
});

describe('checking by itself while the app runs', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockAutoUpdater.checkForUpdates.mockResolvedValue({ updateInfo: { version: '0.25.11-rc.2' } });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** The service, its checks watched: see `later`. */
  function watched(): UpdateService {
    const updates = service();
    vi.spyOn(updates, 'checkForUpdates');
    return updates;
  }

  /**
   * This much time on, and the checks it brought finished: each reads the
   * update cache on disk (update-cache.ts), which fake time does not wait
   * for, and a check still under way would be joined by the next.
   */
  async function later(updates: UpdateService, ms: number): Promise<void> {
    await vi.advanceTimersByTimeAsync(ms);
    await Promise.all(vi.mocked(updates.checkForUpdates).mock.results.map((result) => result.value));
  }

  it('checks shortly after starting, then every day', async () => {
    const updates = watched();
    updates.startPeriodicChecks();

    await later(updates, FIRST_UPDATE_CHECK_DELAY_MS - 1);
    expect(mockNet.request).not.toHaveBeenCalled();
    await later(updates, 1);
    expect(mockNet.request).toHaveBeenCalledTimes(1);

    await later(updates, UPDATE_CHECK_INTERVAL_MS);
    expect(mockNet.request).toHaveBeenCalledTimes(2);
    await later(updates, UPDATE_CHECK_INTERVAL_MS);
    expect(mockNet.request).toHaveBeenCalledTimes(3);
    updates.stopPeriodicChecks();
  });

  it('every day is 24 hours', () => {
    expect(UPDATE_CHECK_INTERVAL_MS).toBe(24 * 60 * 60 * 1000);
  });

  it('skips a day while an update is downloaded, waiting to be installed', async () => {
    const updates = watched();
    updates.startPeriodicChecks();
    await later(updates, FIRST_UPDATE_CHECK_DELAY_MS);
    mockAutoUpdater.emit('update-downloaded', { version: '0.25.11-rc.2', downloadedFile: '/tmp/philibert.deb' });

    await later(updates, UPDATE_CHECK_INTERVAL_MS);

    expect(mockNet.request).toHaveBeenCalledTimes(1);
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
    updates.stopPeriodicChecks();
  });

  it('stops checking once stopped, as the app quits', async () => {
    const updates = service();
    updates.startPeriodicChecks();

    updates.stopPeriodicChecks();
    await vi.advanceTimersByTimeAsync(FIRST_UPDATE_CHECK_DELAY_MS + 2 * UPDATE_CHECK_INTERVAL_MS);

    expect(mockNet.request).not.toHaveBeenCalled();
  });

  it('started again, keeps one schedule, not two', async () => {
    const updates = watched();
    updates.startPeriodicChecks();
    updates.startPeriodicChecks();

    await later(updates, FIRST_UPDATE_CHECK_DELAY_MS);
    await later(updates, UPDATE_CHECK_INTERVAL_MS);

    expect(mockNet.request).toHaveBeenCalledTimes(2);
    updates.stopPeriodicChecks();
  });
});

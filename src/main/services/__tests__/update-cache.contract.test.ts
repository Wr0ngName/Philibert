// @vitest-environment node
/**
 * alreadyDownloaded against the real electron-updater: the private parts it
 * reaches (the updater's getOrCreateDownloadHelper, and its helper's check
 * of a cached installer) and the cache a download leaves, written by
 * electron-updater's own code. An upgrade that changes either fails here.
 *
 * Real: electron-updater's NsisUpdater, DownloadedUpdateHelper and feed
 * parser, its app-update.yml reading, the feed the release job writes
 * (scripts/update-feed.mjs), the files on disk. Faked: Electron's app, which
 * the updater is handed as its own adapter (where the cache and the
 * app-update.yml are).
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { NsisUpdater, type UpdateInfo } from 'electron-updater';
import { DownloadedUpdateHelper } from 'electron-updater/out/DownloadedUpdateHelper';
import { getFileList, parseUpdateInfo } from 'electron-updater/out/providers/Provider';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { updateFeed } from '../../../../scripts/update-feed.mjs';
import { alreadyDownloaded } from '../update-cache';

const CACHE_DIR_NAME = 'philibert-updater';
const INSTALLER = 'Philibert-Setup-0.32.8.exe';

let root: string;
let logger: Record<'info' | 'warn' | 'error', Mock<(message?: unknown) => void>>;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'philibert-update-cache-'));
  // What electron-builder writes beside the installed app.
  fs.writeFileSync(path.join(root, 'app-update.yml'), `provider: generic\nurl: https://example.test\nupdaterCacheDirName: ${CACHE_DIR_NAME}\n`);
  logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/** The updater of an installed 0.32.7, as the app has it at startup. */
function updater(): NsisUpdater {
  const updater = new NsisUpdater(undefined, {
    version: '0.32.7',
    name: 'Philibert',
    isPackaged: true,
    appUpdateConfigPath: path.join(root, 'app-update.yml'),
    userDataPath: path.join(root, 'userData'),
    baseCachePath: root,
    whenReady: async () => undefined,
    quit: () => undefined,
    relaunch: () => undefined,
    onQuit: () => undefined,
  });
  // Its log, watched, rather than the console.
  updater.logger = logger;
  return updater;
}

/**
 * The release 0.32.8 as electron-updater reads it: its installer, with this
 * content, in the feed the release job writes (scripts/update-feed.mjs).
 */
function release(content: string): UpdateInfo {
  const dir = fs.mkdtempSync(path.join(root, 'release-'));
  const installer = path.join(dir, INSTALLER);
  fs.writeFileSync(installer, content);
  return parseUpdateInfo(updateFeed('0.32.8', [installer]), 'latest.yml', new URL('https://example.test/latest.yml'));
}

/** What electron-updater leaves in its cache once it downloaded this update. */
async function downloadedByAnEarlierLaunch(content: string, update = release(content)): Promise<string> {
  const helper = new DownloadedUpdateHelper(path.join(root, CACHE_DIR_NAME));
  const file = path.join(helper.cacheDirForPendingUpdate, INSTALLER);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  await helper.setDownloadedFile(file, null, update, fileInfo(update), INSTALLER, true);
  return file;
}

function fileInfo(update: UpdateInfo) {
  return { url: new URL(`https://example.test/${INSTALLER}`), info: getFileList(update)[0] };
}

/** What downloadUpdate asks before downloading (AppUpdater.executeDownload): the file it reuses, fetching nothing; null when it downloads again. */
function reusedByDownloading(file: string, update: UpdateInfo): Promise<string | null> {
  return new DownloadedUpdateHelper(path.join(root, CACHE_DIR_NAME)).validateDownloadedPath(file, update, fileInfo(update), logger);
}

describe('an update downloaded by an earlier launch', () => {
  it('is found, as the file downloading it again reuses', async () => {
    const file = await downloadedByAnEarlierLaunch('installer 0.32.8');
    const update = release('installer 0.32.8');

    expect(await alreadyDownloaded(updater(), update, logger)).toBe(true);
    expect(await reusedByDownloading(file, update)).toBe(file);
  });

  // Until 0.32.8-rc.2 the feeds' sha512 was hex: electron-updater checked
  // the cached installer in base64 against it, and downloaded it again.
  it('was never reused with a hex sha512 in the feed', async () => {
    const hex = createHash('sha512').update('installer 0.32.8').digest('hex');
    const update = parseUpdateInfo(
      `version: 0.32.8\npath: ${INSTALLER}\nsha512: ${hex}\nreleaseDate: 2026-12-06T22:45:26Z\n`,
      'latest.yml', new URL('https://example.test/latest.yml'),
    );
    const file = await downloadedByAnEarlierLaunch('installer 0.32.8', update);

    expect(await alreadyDownloaded(updater(), update, logger)).toBe(false);
    expect(await reusedByDownloading(file, update)).toBeNull();
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^Sha512 checksum doesn't match the latest available update/));
  });

  it('is not, for a newer release than the one downloaded', async () => {
    await downloadedByAnEarlierLaunch('installer 0.32.8');

    expect(await alreadyDownloaded(updater(), release('installer 0.32.9'), logger)).toBe(false);
  });

  it('is not, damaged: offered to download again', async () => {
    const file = await downloadedByAnEarlierLaunch('installer 0.32.8');
    fs.writeFileSync(file, 'installer 0.32.8, cut sho');

    expect(await alreadyDownloaded(updater(), release('installer 0.32.8'), logger)).toBe(false);
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^Sha512 checksum doesn't match the latest available update/));
  });
});

it('finds nothing when nothing was downloaded', async () => {
  expect(await alreadyDownloaded(updater(), release('installer 0.32.8'), logger)).toBe(false);
});

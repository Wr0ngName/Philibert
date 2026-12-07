/**
 * Whether the update offered was already downloaded, by a previous launch
 * that was closed without installing it.
 *
 * electron-updater keeps the installer it downloaded, with the checksum it
 * was downloaded for, and reuses it, whole, when asked to download the same
 * update again (AppUpdater.executeDownload). Its own check is asked here
 * (DownloadedUpdateHelper, from the updater's getOrCreateDownloadHelper):
 * the very one downloadUpdate makes before reusing the file, so a true here
 * means downloading it again fetches nothing.
 *
 * Both are private in electron-updater's types: update-cache.contract.test.ts
 * holds them against the real updater, so an upgrade that changes them fails
 * there rather than here, in an installed app.
 */

import fs from 'node:fs/promises';

import type { AppUpdater, Logger, UpdateFileInfo, UpdateInfo } from 'electron-updater';
import { getFileList } from 'electron-updater/out/providers/Provider';

/** electron-updater's DownloadedUpdateHelper, as far as used here. */
interface DownloadCache {
  /** pending/update-info.json: the name and checksum of the installer downloaded. */
  getUpdateInfoFile(): string;
  /** The installer, when its name is sound and its content has this file's checksum; null otherwise, the cache then emptied. */
  getValidCachedUpdateFile(fileInfo: { info: UpdateFileInfo }, logger: Logger): Promise<string | null>;
}

interface WithDownloadCache {
  getOrCreateDownloadHelper(): Promise<DownloadCache>;
}

export async function alreadyDownloaded(updater: AppUpdater, update: UpdateInfo, logger: Logger): Promise<boolean> {
  const cache = await (updater as unknown as WithDownloadCache).getOrCreateDownloadHelper();
  let cached: { sha512?: unknown };
  try {
    cached = JSON.parse(await fs.readFile(cache.getUpdateInfoFile(), 'utf8'));
  } catch {
    // Nothing downloaded: no file, or none electron-updater would reuse.
    return false;
  }
  // The update's own file among those of its release (`files`, or the older
  // single-file form, as electron-updater lists them): the one it was
  // downloaded for, by checksum.
  const file = getFileList(update).find((candidate) => candidate.sha512 === cached.sha512);
  if (!file) return false;
  return (await cache.getValidCachedUpdateFile({ info: file }, logger)) !== null;
}

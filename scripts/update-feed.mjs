/**
 * electron-updater's feed for a release, to stdout: latest.yml for Windows,
 * latest-linux.yml for Linux.
 *
 *   node scripts/update-feed.mjs <version> <file>... > latest.yml
 *
 * Windows: the installer. Linux: the .deb, then the .rpm; the updater
 * installs the file of its own kind from `files`, the .deb for an install
 * from the .deb, the .rpm for one from the .rpm. The top-level path and
 * sha512, the older single-file form it still reads, name the first file.
 *
 * Each URL is the file's name as the release job uploads it, spaces as
 * dashes, resolved against the release's package folder.
 *
 * sha512 is base64, as electron-builder writes it. electron-updater checks a
 * download against a hex one too, but checks the installer a previous launch
 * downloaded in base64 only (DownloadedUpdateHelper): with hex, that check
 * always failed, and an update downloaded but not installed was downloaded
 * again, whole.
 *
 * The release notes are appended by the release job (release-notes.mjs feed).
 *
 * Plain JavaScript, like the other scripts here: CI runs it with a bare
 * `node` and no build step.
 */

import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';

/** A file's name as the release job uploads it: spaces as dashes. */
export function uploadName(file) {
  return basename(file).replaceAll(' ', '-');
}

/** A file's sha512, in base64. */
export function sha512(file) {
  return createHash('sha512').update(readFileSync(file)).digest('base64');
}

/**
 * The feed, as YAML: strings JSON-quoted, which YAML reads as they are.
 * `releaseDate` to the second, as the release job wrote it before.
 */
export function updateFeed(version, files, releaseDate = new Date()) {
  if (files.length === 0) throw new Error('No file to update to');
  const entries = files.map((file) => ({ url: uploadName(file), sha512: sha512(file), size: statSync(file).size }));
  const quote = JSON.stringify;
  return [
    `version: ${quote(version)}`,
    'files:',
    ...entries.flatMap((entry) => [
      `  - url: ${quote(entry.url)}`,
      `    sha512: ${quote(entry.sha512)}`,
      `    size: ${entry.size}`,
    ]),
    `path: ${quote(entries[0].url)}`,
    `sha512: ${quote(entries[0].sha512)}`,
    `releaseDate: ${quote(releaseDate.toISOString().replace(/\.\d{3}Z$/, 'Z'))}`,
    '',
  ].join('\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [version, ...files] = process.argv.slice(2);
  try {
    if (!version) throw new Error('usage: update-feed.mjs <version> <file>...');
    process.stdout.write(updateFeed(version, files));
  } catch (error) {
    process.stderr.write(`update-feed: ${error.message}\n`);
    process.exit(1);
  }
}

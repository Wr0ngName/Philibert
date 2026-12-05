/**
 * A project folder that is not there: on a drive no longer connected, moved
 * or deleted since the discussion was opened.
 *
 * Claude Code starts in the project folder. Started in one that is missing,
 * the start fails with ENOENT, which the SDK reads as its binary being unable
 * to run and words as a libc mismatch ("native binary … exists but failed to
 * launch") — measured: a Windows user whose project was on I:\ got that
 * message for every tools check. So the folder is checked first, and said in
 * the app's words.
 */

import * as fs from 'fs';

/** Why Claude cannot start in this folder, or null when it can. Asynchronous: a share that went away can take seconds to answer. */
export async function missingProjectFolderNotice(folder: string): Promise<string | null> {
  try {
    if ((await fs.promises.stat(folder)).isDirectory()) return null;
  } catch (error) {
    // Only absence is this notice: another failure, such as no permission, is the CLI's to report.
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') return null;
  }
  return `The project folder ${folder} cannot be found. If it is on a drive or share that is not connected, connect it; if it was moved, open it from where it is now.`;
}

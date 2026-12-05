/**
 * The project folder checked before Claude Code starts in it: real folders
 * in a temp directory.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { missingProjectFolderNotice } from '../project-folder';

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'philibert-project-folder-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('missingProjectFolderNotice', () => {
  it('is null for a folder that is there', async () => {
    expect(await missingProjectFolderNotice(root)).toBeNull();
  });

  it('names a folder that is not there, and what to do', async () => {
    const gone = path.join(root, 'stand_alone');

    expect(await missingProjectFolderNotice(gone)).toBe(
      `The project folder ${gone} cannot be found. If it is on a drive or share that is not connected, connect it; if it was moved, open it from where it is now.`,
    );
  });

  it('names a path that is a file, not a folder', async () => {
    const file = path.join(root, 'notes.txt');
    fs.writeFileSync(file, '');

    expect(await missingProjectFolderNotice(file)).toContain(file);
    expect(await missingProjectFolderNotice(path.join(file, 'inside'))).toContain('inside');
  });
});

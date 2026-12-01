/**
 * Writing files so that stopping part-way never leaves a damaged one,
 * against a real folder.
 */

import fsDefault, * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { REAL_DISK_TEST_TIMEOUT_MS } from '../../services/__tests__/support/real-disk';
import { appendToFile, isTemporaryFile, replaceFile, replaceFileSync, temporaryFileOf } from '../durable-file';

vi.setConfig({ testTimeout: REAL_DISK_TEST_TIMEOUT_MS });

let dir: string;
let file: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'philibert-durable-'));
  file = path.join(dir, 'f.json');
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const busy = (code: string) => Object.assign(new Error(`${code}: operation not permitted, rename`), { code });

describe('replaceFile', () => {
  it('replaces the content, leaving nothing beside it', async () => {
    fs.writeFileSync(file, 'old');

    await replaceFile(file, 'new');

    expect(fs.readFileSync(file, 'utf-8')).toBe('new');
    expect(fs.readdirSync(dir)).toEqual(['f.json']);
  });

  it('creates a file that is not there', async () => {
    await replaceFile(file, 'first');

    expect(fs.readFileSync(file, 'utf-8')).toBe('first');
  });

  it('leaves the old content whole when it fails before its rename', async () => {
    // What ending the process before the rename leaves, short of a kill.
    fs.writeFileSync(file, 'old');
    vi.spyOn(fs.promises, 'rename').mockRejectedValue(busy('EIO'));

    await expect(replaceFile(file, 'new')).rejects.toThrow('EIO');

    expect(fs.readFileSync(file, 'utf-8')).toBe('old');
    expect(fs.readdirSync(dir)).toEqual(['f.json']);
  });

  it('retries a rename that another program blocked for a moment, as on Windows', async () => {
    const rename = fs.promises.rename.bind(fs.promises);
    let refused = 0;
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (refused < 2) {
        refused += 1;
        throw busy('EPERM');
      }
      return rename(from, to);
    });

    await replaceFile(file, 'new');

    expect(refused).toBe(2);
    expect(fs.readFileSync(file, 'utf-8')).toBe('new');
  });

  it('gives up on a rename that stays blocked', async () => {
    fs.writeFileSync(file, 'old');
    vi.spyOn(fs.promises, 'rename').mockRejectedValue(busy('EBUSY'));

    await expect(replaceFile(file, 'new')).rejects.toThrow('EBUSY');
    expect(fs.readFileSync(file, 'utf-8')).toBe('old');
  });
});

describe('replaceFileSync', () => {
  it('replaces the content and keeps the mode, leaving nothing beside it', () => {
    fs.writeFileSync(file, 'old');
    fs.chmodSync(file, 0o640);

    replaceFileSync(file, 'new');

    expect(fs.readFileSync(file, 'utf-8')).toBe('new');
    expect(fs.statSync(file).mode & 0o777).toBe(0o640);
    expect(fs.readdirSync(dir)).toEqual(['f.json']);
  });

  // A flush here held the main process as long as the disk took: CI's MCP
  // settings tests went from 1.8 s to 9–19 s, and one timed out (rc.21).
  it('does not wait for the disk', () => {
    const flush = vi.spyOn(fsDefault, 'fsyncSync');
    try {
      replaceFileSync(file, 'new');
      expect(flush).not.toHaveBeenCalled();
    } finally {
      flush.mockRestore();
    }
  });

  // Writing over a read-only file is refused, except to root (as in CI):
  // what holds for anyone is that the file is a new one renamed into place,
  // not the old one written over — its inode tells.
  it('replaces a read-only file with a new one, not writing over it', () => {
    fs.writeFileSync(file, 'old');
    fs.chmodSync(file, 0o444);
    const old = fs.statSync(file).ino;

    replaceFileSync(file, 'new');

    expect(fs.readFileSync(file, 'utf-8')).toBe('new');
    expect(fs.statSync(file).ino).not.toBe(old);
    expect(fs.statSync(file).mode & 0o777).toBe(0o444);
  });

  it('creates a file that is not there', () => {
    replaceFileSync(file, 'new');

    expect(fs.readFileSync(file, 'utf-8')).toBe('new');
    expect(fs.readdirSync(dir)).toEqual(['f.json']);
  });
});

describe('appendToFile', () => {
  it('adds to the end, creating the file when needed', async () => {
    await appendToFile(file, 'a\n');
    await appendToFile(file, 'b\n');

    expect(fs.readFileSync(file, 'utf-8')).toBe('a\nb\n');
  });
});

describe('temporary files', () => {
  it('are named so they are recognised as such', () => {
    expect(isTemporaryFile(path.basename(temporaryFileOf(file)))).toBe(true);
    expect(isTemporaryFile('f.json')).toBe(false);
    expect(isTemporaryFile('f.messages.jsonl')).toBe(false);
  });
});

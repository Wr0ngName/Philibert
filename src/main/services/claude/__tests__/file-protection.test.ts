/**
 * The file-protection check: which path a file tool writes to, as the file
 * system has it, and whether that is inside the folders Claude may change.
 * Run against a real temp folder: symbolic links and files not yet created
 * are what matter.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { canonicalPath, expandHome, isInside, protectionVerdict, writtenPath } from '../file-protection';

let root: string;
let work: string;
let outside: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'philibert-file-protection-')));
  work = path.join(root, 'work');
  outside = path.join(root, 'outside');
  fs.mkdirSync(work);
  fs.mkdirSync(outside);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('canonicalPath', () => {
  it('resolves .. and keeps the name of a file not created yet', () => {
    expect(canonicalPath(path.join(work, 'sub', '..', 'new.txt'))).toBe(path.join(work, 'new.txt'));
  });

  it('follows a symbolic link in the folders above a file not created yet', () => {
    fs.symlinkSync(outside, path.join(work, 'link'));
    expect(canonicalPath(path.join(work, 'link', 'deep', 'new.txt'))).toBe(path.join(outside, 'deep', 'new.txt'));
  });
});

describe('isInside', () => {
  it('takes the folder itself and what is under it, not a sibling whose name starts the same', () => {
    expect(isInside('/a/b', '/a/b', 'linux')).toBe(true);
    expect(isInside('/a/b/c.txt', '/a/b', 'linux')).toBe(true);
    expect(isInside('/a/bc/c.txt', '/a/b', 'linux')).toBe(false);
    expect(isInside('/a/c.txt', '/a/b', 'linux')).toBe(false);
  });

  it('minds case on Linux only', () => {
    expect(isInside('/A/b/c.txt', '/a/b', 'linux')).toBe(false);
    expect(isInside('/A/b/c.txt', '/a/b', 'darwin')).toBe(true);
  });
});

describe('expandHome', () => {
  it('reads ~/ as the home folder, and leaves anything else', () => {
    expect(expandHome('~/notes', '/home/u')).toBe('/home/u/notes');
    expect(expandHome('~', '/home/u')).toBe('/home/u');
    expect(expandHome('/srv/x', '/home/u')).toBe('/srv/x');
  });
});

describe('writtenPath', () => {
  it("takes each file tool's own field, relative to the discussion's folder", () => {
    expect(writtenPath('Write', { file_path: 'a.txt' }, work)).toBe(path.join(work, 'a.txt'));
    expect(writtenPath('Edit', { file_path: '/x/y' }, work)).toBe('/x/y');
    expect(writtenPath('NotebookEdit', { notebook_path: 'n.ipynb' }, work)).toBe(path.join(work, 'n.ipynb'));
    expect(writtenPath('Bash', { command: 'rm x' }, work)).toBeNull();
  });
});

describe('protectionVerdict', () => {
  const folders = () => [work];

  it('lets a write inside the folders through to the mode and rules', () => {
    expect(protectionVerdict('Write', { file_path: path.join(work, 'deep', 'a.txt') }, work, folders())).toBeNull();
  });

  it('asks for a write outside them, by .. or by a symbolic link too', () => {
    fs.symlinkSync(outside, path.join(work, 'link'));
    expect(protectionVerdict('Write', { file_path: path.join(outside, 'a.txt') }, work, folders())).toBe('ask');
    expect(protectionVerdict('Edit', { file_path: '../outside/a.txt' }, work, folders())).toBe('ask');
    expect(protectionVerdict('Write', { file_path: 'link/a.txt' }, work, folders())).toBe('ask');
  });

  it('asks for a file tool call with no path to look at, and decides nothing for another tool', () => {
    expect(protectionVerdict('Write', {}, work, folders())).toBe('ask');
    expect(protectionVerdict('Bash', { command: `rm ${outside}/a` }, work, folders())).toBeNull();
  });
});
